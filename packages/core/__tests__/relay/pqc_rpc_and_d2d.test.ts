/**
 * Integration tests for PQC Phase 1 (`DPQ2` / X-Wing) across:
 *   1. D2D envelope seal/unseal & receive pipeline anti-downgrade
 *   2. Device pairing (`/v1/pair/complete`) + `PUT /v1/devices/self/pq-key`
 *   3. MsgBox RPC inbound/outbound `DPQ2` round-trip & downgrade rejection
 */

import { bytesToHex } from '@noble/hashes/utils.js';
import { base64, base64urlnopad } from '@scure/base';

import { PQC_HTTP_AUTH_CONTEXT, isDpq2Envelope } from '@dina/protocol';

import { isAuthorized } from '../../src/auth/authz';
import { buildCanonicalPayload } from '../../src/auth/canonical';
import { NonceCache } from '../../src/auth/nonce';
import { checkRequestSignature } from '../../src/auth/signed_request';
import { getPublicKey, sign } from '../../src/crypto/ed25519';
import { sealEncrypt } from '../../src/crypto/nacl';
import {
  deriveMlDsa65Keypair,
  deriveXWingKeypair,
  generateRandomMlDsa65Keypair,
  generateRandomXWingKeypair,
  sealDecryptV2,
  sealEncryptV2,
  signMlDsa65,
} from '../../src/crypto/pqc';
import {
  getDevicePqKey,
  getDevicePqSigningKey,
  initNodePqcFromMasterSeed,
  recordPeerPqKey,
  recordPeerPqSigningKey,
  resetPqcState,
} from '../../src/crypto/pqc_store';
import { sealMessage, unsealMessage, type DinaMessage } from '../../src/d2d/envelope';
import { receiveD2D } from '../../src/d2d/receive_pipeline';
import { resetDeviceRegistry, type PairedDevice } from '../../src/devices/registry';
import { setDeviceRepository } from '../../src/devices/repository';
import { deriveDIDKey, publicKeyToMultibase } from '../../src/identity/did';
import { resetKVStore } from '../../src/kv/store';
import { clearPairingState, generatePairingCode, setNodeDID } from '../../src/pairing/ceremony';
import { handleInboundRPC, resetHandlerState, setRPCRouter } from '../../src/relay/msgbox_handlers';
import * as msgboxWs from '../../src/relay/msgbox_ws';
import { CoreRouter } from '../../src/server/router';
import { registerDevicesRoutes } from '../../src/server/routes/devices';
import { registerPairRoutes } from '../../src/server/routes/pair';

import type { MsgBoxEnvelope } from '../../src/relay/msgbox_ws';

const encUtf8 = (s: string) => new TextEncoder().encode(s);
const decUtf8 = (b: Uint8Array) => new TextDecoder().decode(b);

describe('PQC Phase 1 — D2D, pairing, /v1/devices/self/pq-key, and MsgBox RPC', () => {
  const nodeSeed = new Uint8Array(32).fill(0x5a);
  const nodeEdPriv = new Uint8Array(32).fill(0x11);
  const nodeEdPub = getPublicKey(nodeEdPriv);
  const nodeDID = 'did:plc:homenodepqtest000000001';

  const peerEdPriv = new Uint8Array(32).fill(0x22);
  const peerEdPub = getPublicKey(peerEdPriv);
  const peerDID = 'did:plc:peerpqtest0000000000002';

  beforeEach(async () => {
    resetPqcState();
    resetKVStore();
    resetDeviceRegistry();
    const memDevices = new Map<string, PairedDevice>();
    setDeviceRepository({
      async register(d) {
        memDevices.set(d.deviceId, { ...d });
      },
      async get(id) {
        return memDevices.get(id) ?? null;
      },
      async getByPublicKey(pk) {
        return [...memDevices.values()].find((d) => d.publicKeyMultibase === pk) ?? null;
      },
      async getByDID(did) {
        return [...memDevices.values()].find((d) => d.did === did) ?? null;
      },
      async list() {
        return [...memDevices.values()];
      },
      async revoke(id) {
        const d = memDevices.get(id);
        if (!d) return false;
        d.revoked = true;
        return true;
      },
      async touch(id, ts) {
        const d = memDevices.get(id);
        if (d) d.lastSeen = ts;
      },
    });
    clearPairingState();
    resetHandlerState();
    msgboxWs.resetConnectionState();
    setNodeDID(nodeDID);
    await initNodePqcFromMasterSeed(nodeSeed);
  });

  afterEach(() => {
    setDeviceRepository(null);
    jest.restoreAllMocks();
  });

  it('seals & unseals D2D messages in DPQ2 and rejects classical v1 downgrade from PQ-pinned sender', async () => {
    const nodeXWing = deriveXWingKeypair(nodeSeed, 0);
    const peerXWing = generateRandomXWingKeypair(0);

    const msg: DinaMessage = {
      id: 'd2d-pqc-001',
      type: 'presence.signal',
      from: peerDID,
      to: nodeDID,
      created_time: Date.now(),
      body: JSON.stringify({ status: 'arriving', eta_minutes: 10 }),
    };

    const pqPayload = sealMessage(msg, peerEdPriv, nodeEdPub, {
      publicKey: nodeXWing.publicKey,
      keyId: nodeXWing.keyId,
    });
    expect(pqPayload.v).toBe(2);
    expect(isDpq2Envelope(base64.decode(pqPayload.c))).toBe(true);

    const unsealed = unsealMessage(pqPayload, nodeEdPub, nodeEdPriv);
    expect(unsealed.scheme).toBe('v2-xwing');
    expect(unsealed.message.id).toBe('d2d-pqc-001');

    // Pin the peer to PQ; now classical v1 inbound D2D MUST be dropped.
    await recordPeerPqKey(peerDID, { keyId: 0, publicKeyB64: peerXWing.publicKeyB64 });

    const v1DowngradePayload = sealMessage(msg, peerEdPriv, nodeEdPub, null);
    expect(v1DowngradePayload.v).toBeUndefined();

    const result = receiveD2D(v1DowngradePayload, nodeEdPub, nodeEdPriv, [peerEdPub], 'trusted', {
      authenticatedFromDID: peerDID,
      authenticatedToDID: nodeDID,
    });
    expect(result.action).toBe('dropped');
    expect(result.reason).toMatch(/PQ-pinned|downgrade/i);
  });

  it('exchanges X-Wing keys on POST /v1/pair/complete and PUT /v1/devices/self/pq-key', async () => {
    const router = new CoreRouter();
    registerPairRoutes(router);
    registerDevicesRoutes(router);

    // Authorization matrix check
    expect(isAuthorized('agent', 'PUT', '/v1/devices/self/pq-key')).toBe(true);
    expect(isAuthorized('device', 'PUT', '/v1/devices/self/pq-key')).toBe(true);
    expect(isAuthorized('plugin', 'PUT', '/v1/devices/self/pq-key')).toBe(true);
    expect(isAuthorized('brain', 'PUT', '/v1/devices/self/pq-key')).toBe(false);

    const cliEdPriv = new Uint8Array(32).fill(0x33);
    const cliEdPub = getPublicKey(cliEdPriv);
    const cliMultibase = publicKeyToMultibase(cliEdPub);
    const cliDID = deriveDIDKey(cliEdPub);
    const cliXWing0 = generateRandomXWingKeypair(0);

    const { code } = generatePairingCode({ deviceName: 'pqc-agent', role: 'agent' });
    const pairResp = await router.handle({
      method: 'POST',
      path: '/v1/pair/complete',
      query: {},
      headers: {},
      rawBody: new Uint8Array(0),
      params: {},
      body: {
        code,
        public_key_multibase: cliMultibase,
        xwing_public_key_b64: cliXWing0.publicKeyB64,
        xwing_key_id: 0,
      },
      trustedInProcess: true,
    });
    expect(pairResp.status).toBe(201);
    const pairBody = pairResp.body as Record<string, unknown>;
    expect(pairBody.node_xwing_public_key_b64).toBe(deriveXWingKeypair(nodeSeed, 0).publicKeyB64);
    expect(pairBody.node_xwing_key_id).toBe(0);
    expect(getDevicePqKey(cliDID)?.publicKeyB64).toBe(cliXWing0.publicKeyB64);

    // Rotate device X-Wing key via PUT /v1/devices/self/pq-key
    const cliXWing1 = generateRandomXWingKeypair(1);
    const putResp = await router.handle({
      method: 'PUT',
      path: '/v1/devices/self/pq-key',
      query: {},
      headers: {},
      rawBody: new Uint8Array(0),
      params: {},
      body: {
        xwing_public_key_b64: cliXWing1.publicKeyB64,
        xwing_key_id: 1,
      },
      callerDID: cliDID,
      callerType: 'agent',
      trustedInProcess: true,
    });
    expect(putResp.status).toBe(200);
    expect(getDevicePqKey(cliDID)?.keyId).toBe(1);
    expect(getDevicePqKey(cliDID)?.publicKeyB64).toBe(cliXWing1.publicKeyB64);
  });

  it('handles MsgBox RPC end-to-end in DPQ2 and rejects v1 downgrade from PQ-pinned device', async () => {
    const router = new CoreRouter();
    registerPairRoutes(router);
    registerDevicesRoutes(router);

    const cliEdPriv = new Uint8Array(32).fill(0x44);
    const cliEdPub = getPublicKey(cliEdPriv);
    const cliMultibase = publicKeyToMultibase(cliEdPub);
    const cliDID = deriveDIDKey(cliEdPub);
    const cliXWing = generateRandomXWingKeypair(0);
    const nodeXWing = deriveXWingKeypair(nodeSeed, 0);

    // Pair the device with its X-Wing key
    const { code } = generatePairingCode({ deviceName: 'rpc-pqc-cli', role: 'agent' });
    const pairResp = await router.handle({
      method: 'POST',
      path: '/v1/pair/complete',
      query: {},
      headers: {},
      rawBody: new Uint8Array(0),
      params: {},
      body: {
        code,
        public_key_multibase: cliMultibase,
        xwing_public_key_b64: cliXWing.publicKeyB64,
        xwing_key_id: 0,
      },
      trustedInProcess: true,
    });
    expect(pairResp.status).toBe(201);

    msgboxWs.setIdentity(nodeDID, nodeEdPriv);
    setRPCRouter(async (_method, path) => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true, echoed_path: path }),
    }));

    const sentEnvelopes: MsgBoxEnvelope[] = [];
    jest.spyOn(msgboxWs, 'sendEnvelope').mockImplementation((env) => {
      sentEnvelopes.push(env);
      return true;
    });

    // Build signed inner RPC request encrypted with DPQ2
    const ts = new Date().toISOString();
    const nonce = '00112233445566778899aabbccddeeff';
    const bodyStr = '';
    const canonical = buildCanonicalPayload('GET', '/healthz', '', ts, nonce, encUtf8(bodyStr));
    const sigHex = bytesToHex(sign(cliEdPriv, encUtf8(canonical)));

    const innerJson = JSON.stringify({
      method: 'GET',
      path: '/healthz',
      headers: {
        'X-DID': cliDID,
        'X-Timestamp': ts,
        'X-Nonce': nonce,
        'X-Signature': sigHex,
      },
      body: bodyStr,
    });
    const sealedReq = sealEncryptV2(encUtf8(innerJson), nodeXWing.publicKey, 0);

    await handleInboundRPC({
      type: 'rpc',
      id: 'rpc-pqc-req-1',
      from_did: cliDID,
      to_did: nodeDID,
      direction: 'request',
      ciphertext: base64.encode(sealedReq),
    });

    expect(sentEnvelopes.length).toBe(1);
    const respCipher = sentEnvelopes[0]?.ciphertext ?? '';
    const respBytes = base64.decode(respCipher);
    expect(isDpq2Envelope(respBytes)).toBe(true);
    const decResp = JSON.parse(decUtf8(sealDecryptV2(respBytes, cliXWing).plaintext)) as {
      status: number;
      body: string;
    };
    expect(decResp.status).toBe(200);
    expect(JSON.parse(decResp.body)).toEqual({ ok: true, echoed_path: '/healthz' });

    // Now send a classical v1 NaCl request from the SAME PQ-pinned device → MUST reject 403 (DPQ2 encrypted error)!
    sentEnvelopes.length = 0;
    const v1Req = sealEncrypt(encUtf8(innerJson), nodeEdPub, 'blake2b');
    await handleInboundRPC({
      type: 'rpc',
      id: 'rpc-pqc-downgrade-2',
      from_did: cliDID,
      to_did: nodeDID,
      direction: 'request',
      ciphertext: base64.encode(v1Req),
    });

    expect(sentEnvelopes.length).toBe(1);
    const errCipher = sentEnvelopes[0]?.ciphertext ?? '';
    const errBytes = base64.decode(errCipher);
    expect(isDpq2Envelope(errBytes)).toBe(true);
    const decErr = JSON.parse(decUtf8(sealDecryptV2(errBytes, cliXWing).plaintext)) as {
      status: number;
      body: string;
    };
    expect(decErr.status).toBe(403);
    expect(decErr.body).toMatch(/downgrade/i);
  });

  it('Phase 2: verifies D2D hybrid ML-DSA-65 s_pq and drops missing or forged s_pq for pinned senders', async () => {
    const nodeXWing = deriveXWingKeypair(nodeSeed, 0);
    const peerXWing = generateRandomXWingKeypair(0);
    const peerMlDsa = generateRandomMlDsa65Keypair(0);

    await recordPeerPqKey(peerDID, { keyId: 0, publicKeyB64: peerXWing.publicKeyB64 });
    await recordPeerPqSigningKey(peerDID, { keyId: 0, publicKeyB64: peerMlDsa.publicKeyB64 });

    const msg: DinaMessage = {
      id: 'd2d-pqc-phase2-001',
      type: 'presence.signal',
      from: peerDID,
      to: nodeDID,
      created_time: Date.now(),
      body: JSON.stringify({ status: 'arriving', eta_minutes: 5 }),
    };

    // Valid hybrid Ed25519 + ML-DSA-65 D2D message → accepted (staged).
    const hybridPayload = sealMessage(
      msg,
      peerEdPriv,
      nodeEdPub,
      { publicKey: nodeXWing.publicKey, keyId: 0 },
      peerMlDsa,
    );
    expect(typeof hybridPayload.s_pq).toBe('string');
    expect(hybridPayload.sig_key_id).toBe(0);

    const okRes = receiveD2D(hybridPayload, nodeEdPub, nodeEdPriv, [peerEdPub], 'trusted', {
      authenticatedFromDID: peerDID,
      authenticatedToDID: nodeDID,
    });
    expect(okRes.action).not.toBe('dropped');

    // Stripped s_pq from PQ-signing-pinned sender → dropped (anti-downgrade).
    const stripped = { ...hybridPayload };
    delete stripped.s_pq;
    const strippedRes = receiveD2D(stripped, nodeEdPub, nodeEdPriv, [peerEdPub], 'trusted', {
      authenticatedFromDID: peerDID,
      authenticatedToDID: nodeDID,
    });
    expect(strippedRes.action).toBe('dropped');
    expect(strippedRes.reason).toMatch(/s_pq|PQ signature|ML-DSA-65/i);

    // Forged s_pq (signed with wrong key) → dropped.
    const wrongMlDsa = generateRandomMlDsa65Keypair(0);
    const forgedPayload = sealMessage(
      msg,
      peerEdPriv,
      nodeEdPub,
      { publicKey: nodeXWing.publicKey, keyId: 0 },
      wrongMlDsa,
    );
    const forgedRes = receiveD2D(forgedPayload, nodeEdPub, nodeEdPriv, [peerEdPub], 'trusted', {
      authenticatedFromDID: peerDID,
      authenticatedToDID: nodeDID,
    });
    expect(forgedRes.action).toBe('dropped');
    expect(forgedRes.reason).toMatch(/ML-DSA-65/i);
  });

  it('Phase 2: registers device ML-DSA-65 key on pairing + /pq-key, and enforces X-Signature-PQ on HTTP & MsgBox RPC', async () => {
    const router = new CoreRouter();
    registerPairRoutes(router);
    registerDevicesRoutes(router);

    const cliEdPriv = new Uint8Array(32).fill(0x55);
    const cliEdPub = getPublicKey(cliEdPriv);
    const cliMultibase = publicKeyToMultibase(cliEdPub);
    const cliDID = deriveDIDKey(cliEdPub);
    const cliXWing = generateRandomXWingKeypair(0);
    const cliMlDsa = generateRandomMlDsa65Keypair(0);
    const nodeXWing = deriveXWingKeypair(nodeSeed, 0);
    const nodeMlDsa = deriveMlDsa65Keypair(nodeSeed, 0);

    // 1. Pair device with both X-Wing and ML-DSA-65 public keys
    const { code } = generatePairingCode({ deviceName: 'phase2-cli', role: 'agent' });
    const pairResp = await router.handle({
      method: 'POST',
      path: '/v1/pair/complete',
      query: {},
      headers: {},
      rawBody: new Uint8Array(0),
      params: {},
      body: {
        code,
        public_key_multibase: cliMultibase,
        xwing_public_key_b64: cliXWing.publicKeyB64,
        xwing_key_id: 0,
        mldsa65_public_key_b64: cliMlDsa.publicKeyB64,
        mldsa65_key_id: 0,
      },
      trustedInProcess: true,
    });
    expect(pairResp.status).toBe(201);
    const pairBody = pairResp.body as Record<string, unknown>;
    expect(pairBody.node_mldsa65_public_key_b64).toBe(nodeMlDsa.publicKeyB64);
    expect(pairBody.node_mldsa65_key_id).toBe(0);
    expect(getDevicePqSigningKey(cliDID)?.publicKeyB64).toBe(cliMlDsa.publicKeyB64);

    // 2. Direct HTTP checkRequestSignature enforces X-Signature-PQ
    const ts = new Date().toISOString();
    const bodyBytes = encUtf8('{"query":"test"}');
    const canonical1 = buildCanonicalPayload('POST', '/v1/ask', '', ts, 'nonce-pq-1', bodyBytes);
    const edSig1 = bytesToHex(sign(cliEdPriv, encUtf8(canonical1)));
    const pqSig1 = base64urlnopad.encode(
      signMlDsa65(encUtf8(canonical1), cliMlDsa.secretKey, PQC_HTTP_AUTH_CONTEXT),
    );
    const nonces = new NonceCache();
    const okCheck = checkRequestSignature(
      {
        method: 'POST',
        path: '/v1/ask',
        query: '',
        body: bodyBytes,
        did: cliDID,
        timestamp: ts,
        nonce: 'nonce-pq-1',
        signature: edSig1,
        signaturePq: pqSig1,
      },
      {
        nonces,
        resolvePublicKey: (d) => (d === cliDID ? cliEdPub : null),
        resolvePqSigningKey: (d) => getDevicePqSigningKey(d)?.publicKey ?? null,
      },
    );
    expect(okCheck.ok).toBe(true);

    // Missing X-Signature-PQ → rejected at signature
    const missingCheck = checkRequestSignature(
      {
        method: 'POST',
        path: '/v1/ask',
        query: '',
        body: bodyBytes,
        did: cliDID,
        timestamp: ts,
        nonce: 'nonce-pq-2',
        signature: bytesToHex(
          sign(
            cliEdPriv,
            encUtf8(buildCanonicalPayload('POST', '/v1/ask', '', ts, 'nonce-pq-2', bodyBytes)),
          ),
        ),
      },
      {
        nonces,
        resolvePublicKey: (d) => (d === cliDID ? cliEdPub : null),
        resolvePqSigningKey: (d) => getDevicePqSigningKey(d)?.publicKey ?? null,
      },
    );
    expect(missingCheck.ok).toBe(false);
    if (!missingCheck.ok) {
      expect(missingCheck.rejectedAt).toBe('signature');
    }

    // 3. MsgBox RPC enforces X-Signature-PQ when device is ML-DSA-65 pinned
    msgboxWs.setIdentity(nodeDID, nodeEdPriv);
    setRPCRouter(async (_method, p) => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true, path: p }),
    }));
    const sentEnvelopes: MsgBoxEnvelope[] = [];
    jest.spyOn(msgboxWs, 'sendEnvelope').mockImplementation((env) => {
      sentEnvelopes.push(env);
      return true;
    });

    const rpcCanon = buildCanonicalPayload(
      'GET',
      '/healthz',
      '',
      ts,
      'rpc-pq-nonce-1',
      encUtf8(''),
    );
    const rpcEdSig = bytesToHex(sign(cliEdPriv, encUtf8(rpcCanon)));
    const rpcPqSig = base64urlnopad.encode(
      signMlDsa65(encUtf8(rpcCanon), cliMlDsa.secretKey, PQC_HTTP_AUTH_CONTEXT),
    );
    const rpcInnerOk = JSON.stringify({
      method: 'GET',
      path: '/healthz',
      headers: {
        'X-DID': cliDID,
        'X-Timestamp': ts,
        'X-Nonce': 'rpc-pq-nonce-1',
        'X-Signature': rpcEdSig,
        'X-Signature-PQ': rpcPqSig,
      },
      body: '',
    });
    await handleInboundRPC({
      type: 'rpc',
      id: 'rpc-phase2-ok',
      from_did: cliDID,
      to_did: nodeDID,
      direction: 'request',
      ciphertext: base64.encode(sealEncryptV2(encUtf8(rpcInnerOk), nodeXWing.publicKey, 0)),
    });
    expect(sentEnvelopes.length).toBe(1);
    const okResp = JSON.parse(
      decUtf8(sealDecryptV2(base64.decode(sentEnvelopes[0]?.ciphertext ?? ''), cliXWing).plaintext),
    ) as { status: number };
    expect(okResp.status).toBe(200);

    // Missing X-Signature-PQ over MsgBox RPC → 401
    sentEnvelopes.length = 0;
    const rpcInnerMissing = JSON.stringify({
      method: 'GET',
      path: '/healthz',
      headers: {
        'X-DID': cliDID,
        'X-Timestamp': ts,
        'X-Nonce': 'rpc-pq-nonce-1',
        'X-Signature': rpcEdSig,
      },
      body: '',
    });
    await handleInboundRPC({
      type: 'rpc',
      id: 'rpc-phase2-missing-sig',
      from_did: cliDID,
      to_did: nodeDID,
      direction: 'request',
      ciphertext: base64.encode(sealEncryptV2(encUtf8(rpcInnerMissing), nodeXWing.publicKey, 0)),
    });
    expect(sentEnvelopes.length).toBe(1);
    const missResp = JSON.parse(
      decUtf8(sealDecryptV2(base64.decode(sentEnvelopes[0]?.ciphertext ?? ''), cliXWing).plaintext),
    ) as { status: number; body: string };
    expect(missResp.status).toBe(401);
    expect(missResp.body).toMatch(/PQ signature/i);
  });
});
