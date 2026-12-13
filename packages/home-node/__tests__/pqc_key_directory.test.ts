/**
 * Tests for PDS-direct `com.dinakernel.crypto.encryptionKey` publication,
 * verified peer resolution, PQ pinning, and anti-downgrade enforcement.
 */

import {
  PqcDowngradeError,
  deriveMlDsa65Keypair,
  deriveXWingKeypair,
  getPublicKey,
  isPeerPqPinned,
  isPeerPqSigningPinned,
  resetPqcState,
} from '@dina/core';
import { resetKVStore } from '@dina/core/kv';

import {
  publishNodeEncryptionKeyToPds,
  publishNodeSigningKeyToPds,
  resolvePeerEncryptionKey,
  resolvePeerSigningKey,
} from '../src/pqc_key_directory';

describe('@dina/home-node pqc_key_directory', () => {
  const peerSeed = new Uint8Array(32).fill(0x61);
  const peerEdPriv = new Uint8Array(32).fill(0x62);
  const peerEdPub = getPublicKey(peerEdPriv);
  const peerDID = 'did:plc:pdspeer0000000000000001';
  const didDoc = {
    service: [
      {
        id: '#atproto_pds',
        type: 'AtprotoPersonalDataServer',
        serviceEndpoint: 'https://pds.example.test',
      },
    ],
  };

  beforeEach(() => {
    resetPqcState();
    resetKVStore();
  });

  it('publishes, resolves, verifies, and pins a peer encryption key; fails closed on downgrade', async () => {
    const activeKey = deriveXWingKeypair(peerSeed, 0);
    let storedRecord: unknown = null;

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/xrpc/com.atproto.repo.putRecord')) {
        const payload = JSON.parse(String(init?.body)) as { record: unknown };
        storedRecord = payload.record;
        return new Response(
          JSON.stringify({
            uri: `at://${peerDID}/com.dinakernel.crypto.encryptionKey/self`,
            cid: 'bafyreipqtestcid',
          }),
          { status: 200 },
        );
      }
      if (url.includes('/xrpc/com.atproto.repo.getRecord')) {
        if (storedRecord === null) {
          return new Response(JSON.stringify({ error: 'RecordNotFound' }), { status: 400 });
        }
        return new Response(JSON.stringify({ value: storedRecord }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof globalThis.fetch;

    // 1. Legacy unpinned peer with no record → returns null (v1 fallback allowed)
    const beforePublish = await resolvePeerEncryptionKey({
      did: peerDID,
      didDocument: didDoc,
      signingPublicKey: peerEdPub,
      fetch: mockFetch,
    });
    expect(beforePublish).toBeNull();
    expect(isPeerPqPinned(peerDID)).toBe(false);

    // 2. Peer publishes signed encryptionKey record to its PDS
    const pubRes = await publishNodeEncryptionKeyToPds({
      pdsUrl: 'https://pds.example.test',
      accessJwt: 'jwt-test',
      did: peerDID,
      activeKey,
      ed25519PrivateKey: peerEdPriv,
      fetch: mockFetch,
    });
    expect(pubRes.cid).toBe('bafyreipqtestcid');

    // 3. Sender resolves, verifies dina_sig, and pins PQ
    const resolved = await resolvePeerEncryptionKey({
      did: peerDID,
      didDocument: didDoc,
      signingPublicKey: peerEdPub,
      fetch: mockFetch,
    });
    expect(resolved).not.toBeNull();
    expect(resolved?.publicKeyB64).toBe(activeKey.publicKeyB64);
    expect(isPeerPqPinned(peerDID)).toBe(true);

    // 4. Compromised PDS deletes the record → MUST throw PqcDowngradeError (fail closed!)
    storedRecord = null;
    await expect(
      resolvePeerEncryptionKey({
        did: peerDID,
        didDocument: didDoc,
        signingPublicKey: peerEdPub,
        fetch: mockFetch,
        fresh: true,
      }),
    ).rejects.toThrow(PqcDowngradeError);
  });

  it('publishes, resolves, verifies, and pins a peer ML-DSA-65 signing key; fails closed on downgrade', async () => {
    const activeSigKey = deriveMlDsa65Keypair(peerSeed, 0);
    let storedRecord: unknown = null;

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/xrpc/com.atproto.repo.putRecord')) {
        const payload = JSON.parse(String(init?.body)) as { record: unknown };
        storedRecord = payload.record;
        return new Response(
          JSON.stringify({
            uri: `at://${peerDID}/com.dinakernel.crypto.signingKey/self`,
            cid: 'bafyreipqsigcid',
          }),
          { status: 200 },
        );
      }
      if (url.includes('/xrpc/com.atproto.repo.getRecord')) {
        if (storedRecord === null) {
          return new Response(JSON.stringify({ error: 'RecordNotFound' }), { status: 400 });
        }
        return new Response(JSON.stringify({ value: storedRecord }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof globalThis.fetch;

    expect(
      await resolvePeerSigningKey({
        did: peerDID,
        didDocument: didDoc,
        signingPublicKey: peerEdPub,
        fetch: mockFetch,
      }),
    ).toBeNull();
    expect(isPeerPqSigningPinned(peerDID)).toBe(false);

    const pubRes = await publishNodeSigningKeyToPds({
      pdsUrl: 'https://pds.example.test',
      accessJwt: 'jwt-test',
      did: peerDID,
      activeKey: activeSigKey,
      ed25519PrivateKey: peerEdPriv,
      fetch: mockFetch,
    });
    expect(pubRes.cid).toBe('bafyreipqsigcid');

    const resolved = await resolvePeerSigningKey({
      did: peerDID,
      didDocument: didDoc,
      signingPublicKey: peerEdPub,
      fetch: mockFetch,
    });
    expect(resolved?.publicKeyB64).toBe(activeSigKey.publicKeyB64);
    expect(isPeerPqSigningPinned(peerDID)).toBe(true);

    storedRecord = null;
    await expect(
      resolvePeerSigningKey({
        did: peerDID,
        didDocument: didDoc,
        signingPublicKey: peerEdPub,
        fetch: mockFetch,
        fresh: true,
      }),
    ).rejects.toThrow(PqcDowngradeError);
  });
});
