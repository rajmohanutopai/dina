/**
 * Unit tests for `@dina/core` Post-Quantum Cryptography (`DPQ2` / X-Wing)
 * and PQ keyring / anti-downgrade pin store.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { hexToBytes } from '@noble/hashes/utils.js';

import {
  DPQ2_OVERHEAD_BYTES,
  MLDSA65_PUBLIC_KEY_BYTES,
  MLDSA65_SIGNATURE_BYTES,
  PQC_D2D_SIG_CONTEXT,
  isDpq2Envelope,
  validatePqcEncryptionKeyRecord,
  validatePqcSigningKeyRecord,
  verifyPqcEncryptionKeyRecord,
  verifyPqcSigningKeyRecord,
} from '@dina/protocol';

import { deriveBackupIdentity } from '../../src/backup/keys';
import { openBackup, sealBackup } from '../../src/backup/sealed';
import { getPublicKey, verify } from '../../src/crypto/ed25519';
import { sealEncrypt } from '../../src/crypto/nacl';
import {
  PqcDowngradeError,
  buildSignedPqcEncryptionKeyRecord,
  buildSignedPqcSigningKeyRecord,
  deriveMlDsa65Keypair,
  deriveMlDsa65Seed,
  deriveXWingKeypair,
  deriveXWingSeed,
  generateRandomMlDsa65Keypair,
  generateRandomXWingKeypair,
  mldsa65KeypairFromSeed,
  sealDecryptAuto,
  sealDecryptV2,
  sealEncryptV2,
  signMlDsa65,
  verifyMlDsa65,
  xwingKeypairFromSeed,
} from '../../src/crypto/pqc';
import {
  clearNodeXWingKeyring,
  clearPeerPqPin,
  getActiveNodeMlDsa65Key,
  getActiveNodeXWingKey,
  getDevicePqKey,
  getDevicePqSigningKey,
  getNodeXWingKeyById,
  getPeerPqKey,
  getPeerPqSigningKey,
  hydrateDevicePqKeys,
  hydratePeerPqKeys,
  hydratePeerPqSigningKeys,
  initNodePqcFromMasterSeed,
  initNodeXWingFromMasterSeed,
  isDevicePqPinned,
  isDevicePqSigningPinned,
  isPeerPqPinned,
  isPeerPqSigningPinned,
  recordPeerPqKey,
  recordPeerPqSigningKey,
  registerDevicePqKey,
  registerDevicePqSigningKey,
  resetPqcState,
  revokeDevicePqKey,
  rotateNodeXWingKey,
} from '../../src/crypto/pqc_store';
import { resetKVStore } from '../../src/kv/store';

const encUtf8 = (s: string) => new TextEncoder().encode(s);
const decUtf8 = (b: Uint8Array) => new TextDecoder().decode(b);

describe('@dina/core crypto/pqc — DPQ2 X-Wing hybrid sealed-box', () => {
  const masterSeed = new Uint8Array(32).fill(0x5a);

  it('derives deterministic X-Wing keypairs from master seed across restarts', () => {
    const kpA = deriveXWingKeypair(masterSeed, 0);
    const kpB = deriveXWingKeypair(masterSeed, 0);
    const kpGen1 = deriveXWingKeypair(masterSeed, 1);

    expect(kpA.publicKey.length).toBe(1216);
    expect(kpA.publicKeyB64).toBe(kpB.publicKeyB64);
    expect(kpA.publicKeyHashHex).toBe(kpB.publicKeyHashHex);
    expect(kpGen1.publicKeyB64).not.toBe(kpA.publicKeyB64);
  });

  it('round-trips DPQ2 seal/unseal for empty, short, and large payloads', () => {
    const kp = deriveXWingKeypair(masterSeed, 0);
    for (const msg of ['', 'hello dina', 'x'.repeat(65_536)]) {
      const pt = encUtf8(msg);
      const wire = sealEncryptV2(pt, kp.publicKey, kp.keyId);
      expect(wire.length).toBe(pt.length + DPQ2_OVERHEAD_BYTES);
      expect(isDpq2Envelope(wire)).toBe(true);

      const res = sealDecryptV2(wire, kp);
      expect(res.keyId).toBe(0);
      expect(decUtf8(res.plaintext)).toBe(msg);
    }
  });

  it('fails closed on tamper in header, X-Wing ciphertext, GCM tag, or wrong recipient', () => {
    const kp = deriveXWingKeypair(masterSeed, 0);
    const other = generateRandomXWingKeypair(0);
    const wire = sealEncryptV2(encUtf8('secret vault response'), kp.publicKey, 0);

    for (const offset of [0, 4, 5, 7, 12, 1100, wire.length - 1]) {
      const tampered = new Uint8Array(wire);
      tampered[offset] = (tampered[offset] ?? 0) ^ 0x01;
      expect(() => sealDecryptV2(tampered, kp)).toThrow();
    }

    expect(() => sealDecryptV2(wire, other)).toThrow(/decryption failed/);
  });

  it('decrypts the frozen @dina/protocol L3 pqc_xwing_sealed_box vector', () => {
    const vecPath = path.resolve(
      __dirname,
      '../../../protocol/conformance/vectors/pqc_xwing_sealed_box.json',
    );
    const vec = JSON.parse(fs.readFileSync(vecPath, 'utf8')) as {
      recipient: {
        master_seed_hex: string;
        xwing_seed_hex: string;
        public_key_sha256_hex: string;
      };
      cases: {
        name: string;
        expected_plaintext_utf8: string;
        wire_ciphertext_hex: string;
      }[];
    };

    const derivedSeed = deriveXWingSeed(hexToBytes(vec.recipient.master_seed_hex), 0);
    expect(Buffer.from(derivedSeed).toString('hex')).toBe(vec.recipient.xwing_seed_hex);
    const kp = xwingKeypairFromSeed(derivedSeed, 0);
    expect(kp.publicKeyHashHex).toBe(vec.recipient.public_key_sha256_hex);

    for (const c of vec.cases) {
      const res = sealDecryptV2(hexToBytes(c.wire_ciphertext_hex), kp);
      expect(decUtf8(res.plaintext)).toBe(c.expected_plaintext_utf8);
    }
  });

  it('sealDecryptAuto supports v1/v2 coexistence and enforces anti-downgrade when pqPinned', () => {
    const edPriv = new Uint8Array(32).fill(0x22);
    const edPub = getPublicKey(edPriv);
    const xwingKp = deriveXWingKeypair(masterSeed, 0);

    const v1Cipher = sealEncrypt(encUtf8('legacy msg'), edPub, 'blake2b');
    const v2Cipher = sealEncryptV2(encUtf8('pq msg'), xwingKp.publicKey, 0);

    // Unpinned peer: both v1 and v2 succeed.
    const r1 = sealDecryptAuto(v1Cipher, {
      recipientEd25519Pub: edPub,
      recipientEd25519Priv: edPriv,
      xwingKeys: xwingKp,
      pqPinned: false,
    });
    expect(r1.scheme).toBe('v1-blake2b');
    expect(decUtf8(r1.plaintext)).toBe('legacy msg');

    const r2 = sealDecryptAuto(v2Cipher, {
      recipientEd25519Pub: edPub,
      recipientEd25519Priv: edPriv,
      xwingKeys: xwingKp,
      pqPinned: false,
    });
    expect(r2.scheme).toBe('v2-xwing');
    expect(decUtf8(r2.plaintext)).toBe('pq msg');

    // Pinned peer: v2 succeeds, v1 MUST fail closed with PqcDowngradeError.
    const r2Pinned = sealDecryptAuto(v2Cipher, {
      recipientEd25519Pub: edPub,
      recipientEd25519Priv: edPriv,
      xwingKeys: xwingKp,
      pqPinned: true,
    });
    expect(r2Pinned.scheme).toBe('v2-xwing');

    expect(() =>
      sealDecryptAuto(v1Cipher, {
        recipientEd25519Pub: edPub,
        recipientEd25519Priv: edPriv,
        xwingKeys: xwingKp,
        pqPinned: true,
      }),
    ).toThrow(PqcDowngradeError);
  });

  it('builds and verifies signed com.dinakernel.crypto.encryptionKey PDS records', () => {
    const edPriv = new Uint8Array(32).fill(0x42);
    const edPub = getPublicKey(edPriv);
    const xwingKp = deriveXWingKeypair(masterSeed, 0);
    const did = 'did:plc:pqnode000000000000000001';

    const rec = buildSignedPqcEncryptionKeyRecord(did, xwingKp, edPriv);
    expect(validatePqcEncryptionKeyRecord(rec)).toBeNull();
    expect(verifyPqcEncryptionKeyRecord(did, rec, edPub, verify)).toBe(true);
    expect(verifyPqcEncryptionKeyRecord('did:plc:other00000000000000002', rec, edPub, verify)).toBe(
      false,
    );
  });
});

describe('@dina/core crypto/pqc_store — keyring rotation and pin persistence', () => {
  const masterSeed = new Uint8Array(32).fill(0x7c);

  beforeEach(() => {
    resetPqcState();
    resetKVStore();
  });

  it('rotates Home Node X-Wing key while retaining previous key_id in RAM for in-flight decryption', async () => {
    const gen0 = await initNodeXWingFromMasterSeed(masterSeed);
    expect(gen0.keyId).toBe(0);
    const inFlight = sealEncryptV2(encUtf8('in-flight gen0'), gen0.publicKey, 0);

    const gen1 = await rotateNodeXWingKey(masterSeed);
    expect(gen1.keyId).toBe(1);
    expect(getActiveNodeXWingKey()?.keyId).toBe(1);
    const fresh = sealEncryptV2(encUtf8('fresh gen1'), gen1.publicKey, 1);

    // Both gen0 and gen1 decrypt via keyring lookup.
    expect(decUtf8(sealDecryptV2(inFlight, getNodeXWingKeyById).plaintext)).toBe('in-flight gen0');
    expect(decUtf8(sealDecryptV2(fresh, getNodeXWingKeyById).plaintext)).toBe('fresh gen1');

    clearNodeXWingKeyring();
    expect(getActiveNodeXWingKey()).toBeNull();
    expect(getNodeXWingKeyById(0)).toBeNull();
  });

  it('persists and hydrates peer and device PQ pins across restart', async () => {
    const peerKp = generateRandomXWingKeypair(0);
    const devKp = generateRandomXWingKeypair(0);

    await recordPeerPqKey('did:plc:peer00000000000000000001', {
      keyId: 0,
      publicKeyB64: peerKp.publicKeyB64,
    });
    await registerDevicePqKey('did:key:z6MkTestDevice000000000001', devKp.publicKeyB64, 0);

    expect(isPeerPqPinned('did:plc:peer00000000000000000001')).toBe(true);
    expect(isDevicePqPinned('did:key:z6MkTestDevice000000000001')).toBe(true);

    // Simulate restart (wipe RAM caches, rehydrate from KV).
    resetPqcState();
    expect(getPeerPqKey('did:plc:peer00000000000000000001')).toBeNull();
    expect(getDevicePqKey('did:key:z6MkTestDevice000000000001')).toBeNull();

    expect(await hydratePeerPqKeys()).toBe(1);
    expect(await hydrateDevicePqKeys()).toBe(1);
    expect(getPeerPqKey('did:plc:peer00000000000000000001')?.publicKeyB64).toBe(
      peerKp.publicKeyB64,
    );
    expect(getDevicePqKey('did:key:z6MkTestDevice000000000001')?.publicKeyB64).toBe(
      devKp.publicKeyB64,
    );

    await clearPeerPqPin('did:plc:peer00000000000000000001');
    await revokeDevicePqKey('did:key:z6MkTestDevice000000000001');
    expect(isPeerPqPinned('did:plc:peer00000000000000000001')).toBe(false);
    expect(isDevicePqPinned('did:key:z6MkTestDevice000000000001')).toBe(false);
  });

  it('persists and hydrates ML-DSA-65 peer/device signing pins and clears Home Node ML-DSA-65 on lock', async () => {
    const { mldsa65 } = await initNodePqcFromMasterSeed(masterSeed);
    expect(mldsa65.keyId).toBe(0);
    expect(mldsa65.publicKey.length).toBe(MLDSA65_PUBLIC_KEY_BYTES);
    expect(getActiveNodeMlDsa65Key()?.publicKeyB64).toBe(mldsa65.publicKeyB64);

    clearNodeXWingKeyring();
    expect(getActiveNodeXWingKey()).toBeNull();
    expect(getActiveNodeMlDsa65Key()).toBeNull();

    const peerSigKp = generateRandomMlDsa65Keypair(0);
    const devSigKp = generateRandomMlDsa65Keypair(0);
    await recordPeerPqSigningKey('did:plc:peer00000000000000000001', {
      keyId: 0,
      publicKeyB64: peerSigKp.publicKeyB64,
    });
    await registerDevicePqSigningKey(
      'did:key:z6MkTestDevice000000000001',
      devSigKp.publicKeyB64,
      0,
    );
    expect(isPeerPqSigningPinned('did:plc:peer00000000000000000001')).toBe(true);
    expect(isDevicePqSigningPinned('did:key:z6MkTestDevice000000000001')).toBe(true);

    resetPqcState();
    expect(await hydratePeerPqSigningKeys()).toBe(1);
    expect(await hydrateDevicePqKeys()).toBeGreaterThanOrEqual(0);
    expect(getPeerPqSigningKey('did:plc:peer00000000000000000001')?.publicKeyB64).toBe(
      peerSigKp.publicKeyB64,
    );
    expect(getDevicePqSigningKey('did:key:z6MkTestDevice000000000001')?.publicKeyB64).toBe(
      devSigKp.publicKeyB64,
    );

    await revokeDevicePqKey('did:key:z6MkTestDevice000000000001');
    expect(isDevicePqSigningPinned('did:key:z6MkTestDevice000000000001')).toBe(false);
  });
});

describe('@dina/core crypto/pqc Phase 2 — ML-DSA-65 hybrid signatures & .dina v3 backups', () => {
  const masterSeed = new Uint8Array(32).fill(0x5a);

  it('matches frozen @dina/protocol L3 pqc_mldsa65_hybrid_sig vector byte-for-byte', () => {
    const vecPath = path.resolve(
      __dirname,
      '../../../protocol/conformance/vectors/pqc_mldsa65_hybrid_sig.json',
    );
    const vec = JSON.parse(fs.readFileSync(vecPath, 'utf8')) as {
      signer: {
        master_seed_hex: string;
        mldsa65_seed_hex: string;
        key_id: number;
        public_key_hex: string;
        public_key_sha256_hex: string;
      };
      cases: {
        name: string;
        context_utf8: string;
        message_hex: string;
        expected_signature_hex: string;
      }[];
    };

    const derivedSeed = deriveMlDsa65Seed(
      hexToBytes(vec.signer.master_seed_hex),
      vec.signer.key_id,
    );
    expect(Buffer.from(derivedSeed).toString('hex')).toBe(vec.signer.mldsa65_seed_hex);
    const kp = mldsa65KeypairFromSeed(derivedSeed, vec.signer.key_id);
    expect(Buffer.from(kp.publicKey).toString('hex')).toBe(vec.signer.public_key_hex);
    expect(kp.publicKeyHashHex).toBe(vec.signer.public_key_sha256_hex);

    for (const c of vec.cases) {
      const msgBytes = hexToBytes(c.message_hex);
      const sig = signMlDsa65(msgBytes, kp.secretKey, c.context_utf8, { deterministic: true });
      expect(sig.length).toBe(MLDSA65_SIGNATURE_BYTES);
      expect(Buffer.from(sig).toString('hex')).toBe(c.expected_signature_hex);
      expect(verifyMlDsa65(sig, msgBytes, kp.publicKey, c.context_utf8)).toBe(true);
      expect(verifyMlDsa65(sig, msgBytes, kp.publicKey, 'dina:wrong:ctx:v1')).toBe(false);

      const flipped = new Uint8Array(sig);
      flipped[0] = (flipped[0] ?? 0) ^ 0x01;
      expect(verifyMlDsa65(flipped, msgBytes, kp.publicKey, c.context_utf8)).toBe(false);
    }
  });

  it('builds and verifies signed com.dinakernel.crypto.signingKey PDS records', () => {
    const edPriv = new Uint8Array(32).fill(0x43);
    const edPub = getPublicKey(edPriv);
    const mldsaKp = deriveMlDsa65Keypair(masterSeed, 0);
    const did = 'did:plc:pqsignode000000000000001';

    const rec = buildSignedPqcSigningKeyRecord(did, mldsaKp, edPriv);
    expect(validatePqcSigningKeyRecord(rec)).toBeNull();
    expect(verifyPqcSigningKeyRecord(did, rec, edPub, verify)).toBe(true);
    expect(verifyPqcSigningKeyRecord('did:plc:other00000000000000002', rec, edPub, verify)).toBe(
      false,
    );
    expect(
      verifyMlDsa65(
        signMlDsa65(encUtf8('hi'), mldsaKp.secretKey, PQC_D2D_SIG_CONTEXT),
        encUtf8('hi'),
        mldsaKp.publicKey,
        PQC_D2D_SIG_CONTEXT,
      ),
    ).toBe(true);
  });

  it('seals .dina backups as v3 with dual Ed25519 + ML-DSA-65 signatures and keeps v2 readable', () => {
    const identity = deriveBackupIdentity(masterSeed);
    expect(identity.pqSigningKey).toBeDefined();
    const payload = {
      header: {
        format: 'dina-archive-v1' as const,
        version: 1,
        created_at: 1760000000,
        app_version: '0.3.0',
        schema_versions: { identity: 1, persona: 1 },
        persona_count: 0,
        checksums: {},
      },
      identity: { tables: {} },
      personas: [],
    };
    const info = {
      did: 'did:plc:backupnode0000000000001',
      handle: 'alice.dina.test',
      counter: 1,
      createdAt: 1760000000,
    };

    const v3Bytes = sealBackup(payload, identity, info);
    expect(v3Bytes[4]).toBe(0x03);
    const openedV3 = openBackup(v3Bytes, identity);
    expect(openedV3.meta.did).toBe(info.did);

    // Mismatched ML-DSA-65 key must fail verification even with matching AEAD & Ed25519 keys.
    const wrongPqIdentity = {
      ...identity,
      pqSigningKey: generateRandomMlDsa65Keypair(0),
    };
    expect(() => openBackup(v3Bytes, wrongPqIdentity)).toThrow(/hybrid PQ signature/i);

    // Legacy v2 sealed backups (no pqSigningKey) remain readable.
    const legacyIdentity = {
      backupId: identity.backupId,
      key: identity.key,
      signSeed: identity.signSeed,
      publicKey: identity.publicKey,
    };
    const v2Bytes = sealBackup(payload, legacyIdentity, info);
    expect(v2Bytes[4]).toBe(0x02);
    expect(openBackup(v2Bytes, identity).meta.did).toBe(info.did);
  });
});
