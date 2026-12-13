/**
 * Unit tests for `@dina/protocol` PQC (`DPQ2`) wire contract.
 *
 * Exercises every zero-dep wire codec, header parser, AAD/salt/combiner
 * builder, and `com.dinakernel.crypto.encryptionKey` PDS record validator.
 */

import { generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';

import {
  DPQ2_FLAGS_NONE,
  DPQ2_HEADER_BYTES,
  DPQ2_MAGIC,
  DPQ2_OVERHEAD_BYTES,
  DPQ2_SUITE_NAME_XWING_AES256GCM,
  DPQ2_SUITE_XWING_AES256GCM,
  MLDSA65_PUBLIC_KEY_BYTES,
  MLDSA65_SUITE_NAME,
  PQC_ENCRYPTION_KEY_COLLECTION,
  PQC_SIGNING_KEY_COLLECTION,
  XWING_CIPHERTEXT_BYTES,
  XWING_PUBLIC_KEY_BYTES,
  buildD2dPqSigningInput,
  buildDpq2Aad,
  buildDpq2Header,
  buildDpq2SaltInput,
  buildPqcEncryptionKeySignedPayload,
  buildPqcSigningKeySignedPayload,
  buildXWingCombinerInput,
  isDpq2Envelope,
  parseDpq2Envelope,
  pqcMlDsa65SeedInfo,
  pqcXWingSeedInfo,
  validatePqcEncryptionKeyRecord,
  validatePqcSigningKeyRecord,
  verifyPqcEncryptionKeyRecord,
  verifyPqcSigningKeyRecord,
  type PqcEncryptionKeyRecord,
  type PqcSigningKeyRecord,
} from '../src/pqc';

function fakeXWingPubB64(): string {
  const bytes = new Uint8Array(XWING_PUBLIC_KEY_BYTES);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 13 + 7) & 0xff;
  return Buffer.from(bytes).toString('base64');
}

describe('@dina/protocol pqc — DPQ2 wire codecs', () => {
  it('builds and parses a valid DPQ2 header and envelope', () => {
    const hdr = buildDpq2Header(0x0102);
    expect(hdr.length).toBe(DPQ2_HEADER_BYTES);
    expect(Buffer.from(hdr.subarray(0, 4)).toString('ascii')).toBe('DPQ2');
    expect(hdr[4]).toBe(DPQ2_SUITE_XWING_AES256GCM);
    expect(hdr[5]).toBe(DPQ2_FLAGS_NONE);
    expect(hdr[6]).toBe(0x01);
    expect(hdr[7]).toBe(0x02);

    const enc = new Uint8Array(XWING_CIPHERTEXT_BYTES).fill(0xab);
    const ctTag = new Uint8Array(26).fill(0xcd);
    const wire = new Uint8Array(hdr.length + enc.length + ctTag.length);
    wire.set(hdr, 0);
    wire.set(enc, hdr.length);
    wire.set(ctTag, hdr.length + enc.length);

    expect(isDpq2Envelope(wire)).toBe(true);
    const parsed = parseDpq2Envelope(wire);
    expect(parsed.suite).toBe(DPQ2_SUITE_XWING_AES256GCM);
    expect(parsed.flags).toBe(0);
    expect(parsed.keyId).toBe(0x0102);
    expect(parsed.enc.length).toBe(XWING_CIPHERTEXT_BYTES);
    expect(parsed.ctTag.length).toBe(26);
  });

  it('rejects short envelopes, bad magic, unknown suite, and non-zero flags', () => {
    expect(isDpq2Envelope(new Uint8Array(10))).toBe(false);
    expect(() => parseDpq2Envelope(new Uint8Array(DPQ2_OVERHEAD_BYTES - 1))).toThrow(/too short/);

    const badMagic = new Uint8Array(DPQ2_OVERHEAD_BYTES);
    badMagic.set(DPQ2_MAGIC, 0);
    badMagic[0] = 0x00;
    expect(isDpq2Envelope(badMagic)).toBe(false);
    expect(() => parseDpq2Envelope(badMagic)).toThrow(/magic/);

    const badSuite = new Uint8Array(DPQ2_OVERHEAD_BYTES);
    badSuite.set(DPQ2_MAGIC, 0);
    badSuite[4] = 0x02;
    expect(isDpq2Envelope(badSuite)).toBe(false);
    expect(() => parseDpq2Envelope(badSuite)).toThrow(/suite/);

    const badFlags = new Uint8Array(DPQ2_OVERHEAD_BYTES);
    badFlags.set(DPQ2_MAGIC, 0);
    badFlags[4] = DPQ2_SUITE_XWING_AES256GCM;
    badFlags[5] = 0x01;
    expect(isDpq2Envelope(badFlags)).toBe(false);
    expect(() => parseDpq2Envelope(badFlags)).toThrow(/flags/);
  });

  it('validates seed info helpers and rejects out-of-range generations', () => {
    expect(pqcXWingSeedInfo(0)).toBe('dina:pq:xwing:v1:0');
    expect(pqcXWingSeedInfo(65535)).toBe('dina:pq:xwing:v1:65535');
    expect(pqcMlDsa65SeedInfo(0)).toBe('dina:pq:mldsa65:v1:0');
    expect(() => pqcXWingSeedInfo(-1)).toThrow();
    expect(() => pqcXWingSeedInfo(65536)).toThrow();
    expect(() => pqcXWingSeedInfo(1.5)).toThrow();
  });

  it('builds AAD, salt pre-image, and X-Wing combiner inputs with exact lengths', () => {
    const hdr = buildDpq2Header(0);
    const enc = new Uint8Array(XWING_CIPHERTEXT_BYTES).fill(1);
    const pk = new Uint8Array(XWING_PUBLIC_KEY_BYTES).fill(2);
    const pkHash = new Uint8Array(32).fill(3);

    expect(buildDpq2Aad(hdr, enc, pkHash).length).toBe(1160);
    expect(buildDpq2SaltInput(enc, pk).length).toBe(2336);
    expect(
      buildXWingCombinerInput(
        new Uint8Array(32),
        new Uint8Array(32),
        new Uint8Array(32),
        new Uint8Array(32),
      ).length,
    ).toBe(134);
  });
});

describe('@dina/protocol pqc — com.dinakernel.crypto.encryptionKey record', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = new Uint8Array(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
  const did = 'did:plc:pqtestnode00000000000001';

  function makeSignedRecord(): PqcEncryptionKeyRecord {
    const unsigned = {
      $type: PQC_ENCRYPTION_KEY_COLLECTION,
      v: 1 as const,
      active: {
        suite: DPQ2_SUITE_NAME_XWING_AES256GCM,
        key_id: 0,
        public_key_b64: fakeXWingPubB64(),
        created_at: '2026-12-13T00:00:00Z',
      },
      previous: [],
    };
    const payload = buildPqcEncryptionKeySignedPayload(did, unsigned);
    const sig = cryptoSign(null, Buffer.from(payload, 'utf8'), privateKey);
    return { ...unsigned, dina_sig: sig.toString('hex') };
  }

  const nodeVerify = (pub: Uint8Array, msg: Uint8Array, sig: Uint8Array): boolean => {
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const der = Buffer.concat([spkiPrefix, Buffer.from(pub)]);
    return cryptoVerify(
      null,
      Buffer.from(msg),
      { key: der, format: 'der', type: 'spki' },
      Buffer.from(sig),
    );
  };

  it('validates and verifies a properly signed encryptionKey record', () => {
    const rec = makeSignedRecord();
    expect(validatePqcEncryptionKeyRecord(rec)).toBeNull();
    expect(verifyPqcEncryptionKeyRecord(did, rec, rawPub, nodeVerify)).toBe(true);
  });

  it('rejects DID substitution and active key tampering', () => {
    const rec = makeSignedRecord();
    expect(
      verifyPqcEncryptionKeyRecord('did:plc:otherdid00000000000000', rec, rawPub, nodeVerify),
    ).toBe(false);

    const tampered: PqcEncryptionKeyRecord = {
      ...rec,
      active: { ...rec.active, key_id: 1 },
    };
    expect(verifyPqcEncryptionKeyRecord(did, tampered, rawPub, nodeVerify)).toBe(false);
  });

  it('rejects duplicate key_id across active and previous', () => {
    const rec = makeSignedRecord();
    const dup = {
      ...rec,
      previous: [
        {
          suite: DPQ2_SUITE_NAME_XWING_AES256GCM,
          key_id: 0,
          public_key_b64: fakeXWingPubB64(),
          retired_at: '2026-12-13T00:00:00Z',
        },
      ],
    };
    expect(validatePqcEncryptionKeyRecord(dup)).toMatch(/duplicate key_id/);
  });

  it('validates and verifies a signed com.dinakernel.crypto.signingKey record and D2D PQ digest input', () => {
    const mlBytes = new Uint8Array(MLDSA65_PUBLIC_KEY_BYTES);
    for (let i = 0; i < mlBytes.length; i++) mlBytes[i] = (i * 17 + 5) & 0xff;
    const unsigned = {
      $type: PQC_SIGNING_KEY_COLLECTION,
      v: 1 as const,
      active: {
        suite: MLDSA65_SUITE_NAME,
        key_id: 0,
        public_key_b64: Buffer.from(mlBytes).toString('base64'),
        created_at: '2026-12-13T00:00:00Z',
      },
      previous: [],
    };
    const payload = buildPqcSigningKeySignedPayload(did, unsigned);
    const sig = cryptoSign(null, Buffer.from(payload, 'utf8'), privateKey);
    const rec: PqcSigningKeyRecord = { ...unsigned, dina_sig: sig.toString('hex') };

    expect(validatePqcSigningKeyRecord(rec)).toBeNull();
    expect(verifyPqcSigningKeyRecord(did, rec, rawPub, nodeVerify)).toBe(true);
    expect(
      verifyPqcSigningKeyRecord('did:plc:wrong00000000000000000', rec, rawPub, nodeVerify),
    ).toBe(false);
    expect(
      buildD2dPqSigningInput(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)).length,
    ).toBe(64);
  });
});
