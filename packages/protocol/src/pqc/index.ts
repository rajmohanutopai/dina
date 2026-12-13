/**
 * Post-Quantum Cryptography (`DPQ2`) wire-format contract.
 *
 * Pure, zero-runtime-dependency wire constants, header/AAD/salt builders,
 * and PDS encryption-key record validation. Cryptographic primitives
 * (X-Wing, SHA-256, HKDF-SHA256, AES-256-GCM, Ed25519) live in `@dina/core`
 * and platform adapters; verification helpers accept injected crypto callbacks.
 *
 * See `docs/PQC_ARCHITECTURE.md` and
 * `packages/protocol/docs/features/pqc-sealed-box.md`.
 */

import { canonicalJson } from '../plugins/digests';

import type { Ed25519VerifyFn } from '../validators';

// ─── Wire Constants ──────────────────────────────────────────────────────────

/** 4-byte ASCII prefix `"DPQ2"` (0x44 0x50 0x51 0x32). */
export const DPQ2_MAGIC: Readonly<Uint8Array> = new Uint8Array([0x44, 0x50, 0x51, 0x32]);

/** Suite ID 0x01: X-Wing (X25519 + ML-KEM-768) + HKDF-SHA256 + AES-256-GCM. */
export const DPQ2_SUITE_XWING_AES256GCM = 0x01 as const;

/** Human-readable suite name carried in PDS records and metadata. */
export const DPQ2_SUITE_NAME_XWING_AES256GCM = 'xwing-aes256gcm' as const;

/** Reserved flags byte; receivers MUST reject any non-zero value. */
export const DPQ2_FLAGS_NONE = 0x00 as const;

/** Header length: magic(4) || suite(1) || flags(1) || key_id(2). */
export const DPQ2_HEADER_BYTES = 8;

/** X-Wing component byte sizes (draft-connolly-cfrg-xwing-kem + FIPS 203). */
export const XWING_MLKEM768_PK_BYTES = 1184;
export const XWING_X25519_PK_BYTES = 32;
export const XWING_PUBLIC_KEY_BYTES = XWING_MLKEM768_PK_BYTES + XWING_X25519_PK_BYTES; // 1216

export const XWING_MLKEM768_CT_BYTES = 1088;
export const XWING_X25519_CT_BYTES = 32;
export const XWING_CIPHERTEXT_BYTES = XWING_MLKEM768_CT_BYTES + XWING_X25519_CT_BYTES; // 1120

export const XWING_SHARED_SECRET_BYTES = 32;
export const XWING_SEED_BYTES = 32;

/** 6-byte CFRG X-Wing combiner label (`\.//^\`). */
export const XWING_LABEL: Readonly<Uint8Array> = new Uint8Array([
  0x5c, 0x2e, 0x2f, 0x2f, 0x5e, 0x5c,
]);

/** AES-256-GCM key, nonce, and tag byte lengths. */
export const DPQ2_AEAD_KEY_BYTES = 32;
export const DPQ2_AEAD_NONCE_BYTES = 12;
export const DPQ2_OKM_BYTES = DPQ2_AEAD_KEY_BYTES + DPQ2_AEAD_NONCE_BYTES; // 44
export const DPQ2_TAG_BYTES = 16;

/** Total DPQ2 wire overhead: header(8) + X-Wing enc(1120) + GCM tag(16). */
export const DPQ2_OVERHEAD_BYTES =
  DPQ2_HEADER_BYTES + XWING_CIPHERTEXT_BYTES + DPQ2_TAG_BYTES; // 1144

/** HKDF info string for DPQ2 suite 0x01 key + nonce derivation. */
export const DPQ2_KDF_INFO = 'dina:seal:v2:xwing-aes256gcm' as const;

/** Fixed domain string hashed with SHA-256 to produce `PQ_SALT`. */
export const PQC_SALT_DOMAIN = 'dina:pq:salt:v1' as const;

/** HKDF info prefix for Home Node deterministic X-Wing seed derivation. */
export const PQC_XWING_SEED_PREFIX = 'dina:pq:xwing:v1:' as const;

/** HKDF info prefix for Home Node deterministic ML-DSA-65 seed derivation (Phase 2). */
export const PQC_MLDSA65_SEED_PREFIX = 'dina:pq:mldsa65:v1:' as const;

/** ATProto collection for a Home Node's published PQ encryption key. */
export const PQC_ENCRYPTION_KEY_COLLECTION = 'com.dinakernel.crypto.encryptionKey' as const;

/** Singleton rkey for the encryption key record. */
export const PQC_ENCRYPTION_KEY_RKEY = 'self' as const;

/** Domain prefix for the `#dina_signing` Ed25519 signature on `encryptionKey`. */
export const PQC_ENCRYPTION_KEY_SIG_DOMAIN = 'dina:crypto:encryptionKey:v1\n' as const;

/** Maximum number of retired previous keys kept in a published record. */
export const PQC_MAX_PREVIOUS_KEYS = 4;

// ─── Seed Info Helpers ───────────────────────────────────────────────────────

function assertKeyGen(gen: number): void {
  if (!Number.isInteger(gen) || gen < 0 || gen > 0xffff) {
    throw new Error(`pqc: key generation must be an integer in 0..65535, got ${gen}`);
  }
}

/** Build the HKDF info string for X-Wing key generation `gen`. */
export function pqcXWingSeedInfo(gen: number): string {
  assertKeyGen(gen);
  return `${PQC_XWING_SEED_PREFIX}${gen}`;
}

/** Build the HKDF info string for ML-DSA-65 key generation `gen` (Phase 2). */
export function pqcMlDsa65SeedInfo(gen: number): string {
  assertKeyGen(gen);
  return `${PQC_MLDSA65_SEED_PREFIX}${gen}`;
}

// ─── DPQ2 Binary Envelope Codecs ─────────────────────────────────────────────

export interface ParsedDpq2Envelope {
  header: Uint8Array;
  suite: number;
  flags: number;
  keyId: number;
  enc: Uint8Array;
  ctTag: Uint8Array;
}

/** Build the 8-byte DPQ2 header: `DPQ2 || suite || 0x00 || uint16be(keyId)`. */
export function buildDpq2Header(
  keyId = 0,
  suite: number = DPQ2_SUITE_XWING_AES256GCM,
): Uint8Array {
  assertKeyGen(keyId);
  if (suite !== DPQ2_SUITE_XWING_AES256GCM) {
    throw new Error(`pqc: unsupported DPQ2 suite 0x${suite.toString(16)}`);
  }
  const header = new Uint8Array(DPQ2_HEADER_BYTES);
  header.set(DPQ2_MAGIC, 0);
  header[4] = suite;
  header[5] = DPQ2_FLAGS_NONE;
  header[6] = (keyId >>> 8) & 0xff;
  header[7] = keyId & 0xff;
  return header;
}

/**
 * Cheap structural sniff: returns true iff `bytes` carries a valid DPQ2 v1
 * header (`"DPQ2" || 0x01 || 0x00`) and meets the 1,144-byte minimum length.
 */
export function isDpq2Envelope(bytes: Uint8Array): boolean {
  if (!bytes || bytes.length < DPQ2_OVERHEAD_BYTES) return false;
  return (
    bytes[0] === DPQ2_MAGIC[0] &&
    bytes[1] === DPQ2_MAGIC[1] &&
    bytes[2] === DPQ2_MAGIC[2] &&
    bytes[3] === DPQ2_MAGIC[3] &&
    bytes[4] === DPQ2_SUITE_XWING_AES256GCM &&
    bytes[5] === DPQ2_FLAGS_NONE
  );
}

/** Parse and validate a DPQ2 wire envelope into header, X-Wing enc, and AEAD ct_tag. */
export function parseDpq2Envelope(bytes: Uint8Array): ParsedDpq2Envelope {
  if (!bytes || bytes.length < DPQ2_OVERHEAD_BYTES) {
    throw new Error(
      `pqc: DPQ2 envelope too short (need >= ${DPQ2_OVERHEAD_BYTES} bytes, got ${bytes?.length ?? 0})`,
    );
  }
  if (
    bytes[0] !== DPQ2_MAGIC[0] ||
    bytes[1] !== DPQ2_MAGIC[1] ||
    bytes[2] !== DPQ2_MAGIC[2] ||
    bytes[3] !== DPQ2_MAGIC[3]
  ) {
    throw new Error('pqc: invalid DPQ2 magic');
  }
  const suite = bytes[4] ?? 0;
  if (suite !== DPQ2_SUITE_XWING_AES256GCM) {
    throw new Error(`pqc: unsupported DPQ2 suite 0x${suite.toString(16)}`);
  }
  const flags = bytes[5] ?? 0;
  if (flags !== DPQ2_FLAGS_NONE) {
    throw new Error(`pqc: unsupported DPQ2 flags 0x${flags.toString(16)}`);
  }
  const keyId = (((bytes[6] ?? 0) << 8) | (bytes[7] ?? 0)) >>> 0;
  const encEnd = DPQ2_HEADER_BYTES + XWING_CIPHERTEXT_BYTES;
  return {
    header: bytes.subarray(0, DPQ2_HEADER_BYTES),
    suite,
    flags,
    keyId,
    enc: bytes.subarray(DPQ2_HEADER_BYTES, encEnd),
    ctTag: bytes.subarray(encEnd),
  };
}

/** Assemble the 1,160-byte key-committing AAD: `header(8) || enc(1120) || pkHash(32)`. */
export function buildDpq2Aad(
  header: Uint8Array,
  enc: Uint8Array,
  recipientPkSha256: Uint8Array,
): Uint8Array {
  if (header.length !== DPQ2_HEADER_BYTES) {
    throw new Error(`pqc: header must be ${DPQ2_HEADER_BYTES} bytes`);
  }
  if (enc.length !== XWING_CIPHERTEXT_BYTES) {
    throw new Error(`pqc: enc must be ${XWING_CIPHERTEXT_BYTES} bytes`);
  }
  if (recipientPkSha256.length !== 32) {
    throw new Error('pqc: recipientPkSha256 must be 32 bytes');
  }
  const aad = new Uint8Array(DPQ2_HEADER_BYTES + XWING_CIPHERTEXT_BYTES + 32);
  aad.set(header, 0);
  aad.set(enc, DPQ2_HEADER_BYTES);
  aad.set(recipientPkSha256, DPQ2_HEADER_BYTES + XWING_CIPHERTEXT_BYTES);
  return aad;
}

/** Assemble the 2,336-byte HKDF salt pre-image: `enc(1120) || recipientPk(1216)`. */
export function buildDpq2SaltInput(enc: Uint8Array, recipientPk: Uint8Array): Uint8Array {
  if (enc.length !== XWING_CIPHERTEXT_BYTES) {
    throw new Error(`pqc: enc must be ${XWING_CIPHERTEXT_BYTES} bytes`);
  }
  if (recipientPk.length !== XWING_PUBLIC_KEY_BYTES) {
    throw new Error(`pqc: recipientPk must be ${XWING_PUBLIC_KEY_BYTES} bytes`);
  }
  const out = new Uint8Array(XWING_CIPHERTEXT_BYTES + XWING_PUBLIC_KEY_BYTES);
  out.set(enc, 0);
  out.set(recipientPk, XWING_CIPHERTEXT_BYTES);
  return out;
}

/** Assemble the 134-byte CFRG X-Wing SHA3-256 combiner input: `ssM || ssX || ctX || pkX || label`. */
export function buildXWingCombinerInput(
  ssM: Uint8Array,
  ssX: Uint8Array,
  ctX: Uint8Array,
  pkX: Uint8Array,
): Uint8Array {
  if (ssM.length !== 32 || ssX.length !== 32 || ctX.length !== 32 || pkX.length !== 32) {
    throw new Error('pqc: X-Wing combiner inputs (ssM, ssX, ctX, pkX) must each be 32 bytes');
  }
  const out = new Uint8Array(32 * 4 + XWING_LABEL.length);
  out.set(ssM, 0);
  out.set(ssX, 32);
  out.set(ctX, 64);
  out.set(pkX, 96);
  out.set(XWING_LABEL, 128);
  return out;
}

// ─── PDS Record: `com.dinakernel.crypto.encryptionKey` ───────────────────────

export type PqcEncryptionSuiteName = typeof DPQ2_SUITE_NAME_XWING_AES256GCM;

export interface PqcEncryptionKeyEntry {
  suite: PqcEncryptionSuiteName;
  key_id: number;
  /** Standard base64 of the 1,216-byte X-Wing public key (1,624 chars with `==` padding). */
  public_key_b64: string;
  /** ISO-8601 UTC timestamp. */
  created_at: string;
}

export interface PqcEncryptionKeyRetiredEntry {
  suite: PqcEncryptionSuiteName;
  key_id: number;
  public_key_b64: string;
  retired_at: string;
}

export interface PqcEncryptionKeyRecord {
  $type?: typeof PQC_ENCRYPTION_KEY_COLLECTION;
  v: 1;
  active: PqcEncryptionKeyEntry;
  previous: PqcEncryptionKeyRetiredEntry[];
  /** Lowercase hex Ed25519 signature by `#dina_signing` over `buildPqcEncryptionKeySignedPayload`. */
  dina_sig: string;
}

/**
 * Deterministic payload signed by `#dina_signing` to bind an encryption key
 * record to its owner DID (`did:plc:...`).
 */
export function buildPqcEncryptionKeySignedPayload(
  did: string,
  record: Pick<PqcEncryptionKeyRecord, 'v' | 'active' | 'previous'>,
): string {
  return (
    PQC_ENCRYPTION_KEY_SIG_DOMAIN +
    canonicalJson({
      v: record.v,
      did,
      active: record.active,
      previous: record.previous,
    })
  );
}

const STANDARD_B64_RE = /^[A-Za-z0-9+/]+=*$/;
const HEX_SIG_128_RE = /^[0-9a-f]{128}$/;

function isValidXWingPublicKeyB64(val: unknown): val is string {
  // 1,216 bytes in standard base64 = ceil(1216 / 3) * 4 = 406 * 4 = 1624 chars,
  // ending with "==" (since 1216 % 3 === 1).
  if (typeof val !== 'string' || val.length !== 1624 || !val.endsWith('==')) {
    return false;
  }
  return STANDARD_B64_RE.test(val);
}

function validateKeyIdField(val: unknown): boolean {
  return typeof val === 'number' && Number.isInteger(val) && val >= 0 && val <= 0xffff;
}

/**
 * Structural validator for `com.dinakernel.crypto.encryptionKey`.
 * Returns `null` on pass, or an error message string on failure.
 */
export function validatePqcEncryptionKeyRecord(obj: unknown): string | null {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return 'pqc encryption key record must be an object';
  }
  const r = obj as Record<string, unknown>;
  if (r.$type !== undefined && r.$type !== PQC_ENCRYPTION_KEY_COLLECTION) {
    return `unexpected $type "${String(r.$type)}"`;
  }
  if (r.v !== 1) {
    return `unsupported record version ${String(r.v)}`;
  }
  if (!r.active || typeof r.active !== 'object' || Array.isArray(r.active)) {
    return 'active key entry is required';
  }
  const active = r.active as Record<string, unknown>;
  if (active.suite !== DPQ2_SUITE_NAME_XWING_AES256GCM) {
    return `unsupported active suite "${String(active.suite)}"`;
  }
  if (!validateKeyIdField(active.key_id)) {
    return 'active.key_id must be an integer in 0..65535';
  }
  if (!isValidXWingPublicKeyB64(active.public_key_b64)) {
    return 'active.public_key_b64 must be standard base64 of 1216 bytes';
  }
  if (typeof active.created_at !== 'string' || active.created_at.length === 0) {
    return 'active.created_at is required';
  }

  if (!Array.isArray(r.previous)) {
    return 'previous must be an array';
  }
  if (r.previous.length > PQC_MAX_PREVIOUS_KEYS) {
    return `previous exceeds max length ${PQC_MAX_PREVIOUS_KEYS}`;
  }
  const seenKeyIds = new Set<number>([active.key_id as number]);
  for (let i = 0; i < r.previous.length; i++) {
    const prev = r.previous[i];
    if (!prev || typeof prev !== 'object' || Array.isArray(prev)) {
      return `previous[${i}] must be an object`;
    }
    const p = prev as Record<string, unknown>;
    if (p.suite !== DPQ2_SUITE_NAME_XWING_AES256GCM) {
      return `previous[${i}].suite unsupported`;
    }
    if (!validateKeyIdField(p.key_id)) {
      return `previous[${i}].key_id must be an integer in 0..65535`;
    }
    if (seenKeyIds.has(p.key_id as number)) {
      return `duplicate key_id ${String(p.key_id)}`;
    }
    seenKeyIds.add(p.key_id as number);
    if (!isValidXWingPublicKeyB64(p.public_key_b64)) {
      return `previous[${i}].public_key_b64 must be standard base64 of 1216 bytes`;
    }
    if (typeof p.retired_at !== 'string' || p.retired_at.length === 0) {
      return `previous[${i}].retired_at is required`;
    }
  }

  if (typeof r.dina_sig !== 'string' || !HEX_SIG_128_RE.test(r.dina_sig)) {
    return 'dina_sig must be a 128-char lowercase hex Ed25519 signature';
  }
  return null;
}

/**
 * Verify `record.dina_sig` against `did` and `signingPubKey` using an injected
 * Ed25519 verifier callback (zero crypto deps in `@dina/protocol`).
 */
export function verifyPqcEncryptionKeyRecord(
  did: string,
  record: PqcEncryptionKeyRecord,
  signingPubKey: Uint8Array,
  verifyFn: Ed25519VerifyFn,
): boolean {
  if (!did || !did.startsWith('did:')) return false;
  if (validatePqcEncryptionKeyRecord(record) !== null) return false;
  const payload = buildPqcEncryptionKeySignedPayload(did, record);
  const messageBytes = new TextEncoder().encode(payload);
  const sigBytes = hexToBytesLocal(record.dina_sig);
  if (!sigBytes) return false;
  try {
    return verifyFn(signingPubKey, messageBytes, sigBytes);
  } catch {
    return false;
  }
}

function hexToBytesLocal(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) return null;
    out[i] = byte;
  }
  return out;
}

// ─── Phase 2: Hybrid ML-DSA-65 Signatures (FIPS 204) ─────────────────────────

/** FIPS 204 ML-DSA-65 (NIST Level 3) byte lengths. */
export const MLDSA65_SEED_BYTES = 32;
export const MLDSA65_PUBLIC_KEY_BYTES = 1952;
export const MLDSA65_SECRET_KEY_BYTES = 4032;
export const MLDSA65_SIGNATURE_BYTES = 3309;

/** Human-readable suite name carried in `com.dinakernel.crypto.signingKey`. */
export const MLDSA65_SUITE_NAME = 'mldsa65' as const;

/** ATProto collection for a Home Node's published PQ signing key. */
export const PQC_SIGNING_KEY_COLLECTION = 'com.dinakernel.crypto.signingKey' as const;

/** Singleton rkey for the PQ signing key record. */
export const PQC_SIGNING_KEY_RKEY = 'self' as const;

/** Domain prefix for the `#dina_signing` Ed25519 signature on `signingKey`. */
export const PQC_SIGNING_KEY_SIG_DOMAIN = 'dina:crypto:signingKey:v1\n' as const;

/** FIPS 204 context string for D2D hybrid `s_pq` signatures. */
export const PQC_D2D_SIG_CONTEXT = 'dina:d2d:sig:v2' as const;

/** FIPS 204 context string for HTTP `X-Signature-PQ` request auth. */
export const PQC_HTTP_AUTH_CONTEXT = 'dina:http:auth:v2' as const;

/** FIPS 204 context string for `.dina` v3 sealed backup hybrid signatures. */
export const PQC_BACKUP_SIG_CONTEXT = 'dina:backup:copy:v2' as const;

/** HTTP header carrying standard-base64url ML-DSA-65 signature alongside `X-Signature`. */
export const PQC_HTTP_SIGNATURE_HEADER = 'X-Signature-PQ' as const;

/**
 * Assemble the 64-byte D2D hybrid PQ signing message:
 * `SHA-256(canonical_dina_message_json) || SHA-256(ciphertext_bytes)`.
 * Binds `s_pq` to both the plaintext message and the exact sealed ciphertext.
 */
export function buildD2dPqSigningInput(
  canonicalJsonSha256: Uint8Array,
  ciphertextSha256: Uint8Array,
): Uint8Array {
  if (canonicalJsonSha256.length !== 32 || ciphertextSha256.length !== 32) {
    throw new Error('pqc: D2D PQ signing input requires two 32-byte SHA-256 digests');
  }
  const out = new Uint8Array(64);
  out.set(canonicalJsonSha256, 0);
  out.set(ciphertextSha256, 32);
  return out;
}

export type PqcSigningSuiteName = typeof MLDSA65_SUITE_NAME;

export interface PqcSigningKeyEntry {
  suite: PqcSigningSuiteName;
  key_id: number;
  /** Standard base64 of the 1,952-byte ML-DSA-65 public key (2,604 chars, ending with `=`). */
  public_key_b64: string;
  created_at: string;
}

export interface PqcSigningKeyRetiredEntry {
  suite: PqcSigningSuiteName;
  key_id: number;
  public_key_b64: string;
  retired_at: string;
}

export interface PqcSigningKeyRecord {
  $type?: typeof PQC_SIGNING_KEY_COLLECTION;
  v: 1;
  active: PqcSigningKeyEntry;
  previous: PqcSigningKeyRetiredEntry[];
  /** Lowercase hex Ed25519 signature by `#dina_signing` over `buildPqcSigningKeySignedPayload`. */
  dina_sig: string;
}

/**
 * Deterministic payload signed by `#dina_signing` to bind an ML-DSA-65 signing
 * key record to its owner DID (`did:plc:...`).
 */
export function buildPqcSigningKeySignedPayload(
  did: string,
  record: Pick<PqcSigningKeyRecord, 'v' | 'active' | 'previous'>,
): string {
  return (
    PQC_SIGNING_KEY_SIG_DOMAIN +
    canonicalJson({
      v: record.v,
      did,
      active: record.active,
      previous: record.previous,
    })
  );
}

function isValidMlDsa65PublicKeyB64(val: unknown): val is string {
  // 1,952 bytes in standard base64 = ceil(1952 / 3) * 4 = 651 * 4 = 2604 chars,
  // ending with "=" (since 1952 % 3 === 2).
  if (typeof val !== 'string' || val.length !== 2604 || !val.endsWith('=')) {
    return false;
  }
  return STANDARD_B64_RE.test(val);
}

/**
 * Structural validator for `com.dinakernel.crypto.signingKey`.
 * Returns `null` on pass, or an error string on failure.
 */
export function validatePqcSigningKeyRecord(obj: unknown): string | null {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return 'pqc signing key record must be an object';
  }
  const r = obj as Record<string, unknown>;
  if (r.$type !== undefined && r.$type !== PQC_SIGNING_KEY_COLLECTION) {
    return `unexpected $type "${String(r.$type)}"`;
  }
  if (r.v !== 1) {
    return `unsupported record version ${String(r.v)}`;
  }
  if (!r.active || typeof r.active !== 'object' || Array.isArray(r.active)) {
    return 'active key entry is required';
  }
  const active = r.active as Record<string, unknown>;
  if (active.suite !== MLDSA65_SUITE_NAME) {
    return `unsupported active suite "${String(active.suite)}"`;
  }
  if (!validateKeyIdField(active.key_id)) {
    return 'active.key_id must be an integer in 0..65535';
  }
  if (!isValidMlDsa65PublicKeyB64(active.public_key_b64)) {
    return 'active.public_key_b64 must be standard base64 of 1952 bytes';
  }
  if (typeof active.created_at !== 'string' || active.created_at.length === 0) {
    return 'active.created_at is required';
  }

  if (!Array.isArray(r.previous)) {
    return 'previous must be an array';
  }
  if (r.previous.length > PQC_MAX_PREVIOUS_KEYS) {
    return `previous exceeds max length ${PQC_MAX_PREVIOUS_KEYS}`;
  }
  const seenKeyIds = new Set<number>([active.key_id as number]);
  for (let i = 0; i < r.previous.length; i++) {
    const prev = r.previous[i];
    if (!prev || typeof prev !== 'object' || Array.isArray(prev)) {
      return `previous[${i}] must be an object`;
    }
    const p = prev as Record<string, unknown>;
    if (p.suite !== MLDSA65_SUITE_NAME) {
      return `previous[${i}].suite unsupported`;
    }
    if (!validateKeyIdField(p.key_id)) {
      return `previous[${i}].key_id must be an integer in 0..65535`;
    }
    if (seenKeyIds.has(p.key_id as number)) {
      return `duplicate key_id ${String(p.key_id)}`;
    }
    seenKeyIds.add(p.key_id as number);
    if (!isValidMlDsa65PublicKeyB64(p.public_key_b64)) {
      return `previous[${i}].public_key_b64 must be standard base64 of 1952 bytes`;
    }
    if (typeof p.retired_at !== 'string' || p.retired_at.length === 0) {
      return `previous[${i}].retired_at is required`;
    }
  }

  if (typeof r.dina_sig !== 'string' || !HEX_SIG_128_RE.test(r.dina_sig)) {
    return 'dina_sig must be a 128-char lowercase hex Ed25519 signature';
  }
  return null;
}

/**
 * Verify `record.dina_sig` against `did` and `signingPubKey` using an injected
 * Ed25519 verifier callback (zero crypto deps in `@dina/protocol`).
 */
export function verifyPqcSigningKeyRecord(
  did: string,
  record: PqcSigningKeyRecord,
  signingPubKey: Uint8Array,
  verifyFn: Ed25519VerifyFn,
): boolean {
  if (!did || !did.startsWith('did:')) return false;
  if (validatePqcSigningKeyRecord(record) !== null) return false;
  const payload = buildPqcSigningKeySignedPayload(did, record);
  const messageBytes = new TextEncoder().encode(payload);
  const sigBytes = hexToBytesLocal(record.dina_sig);
  if (!sigBytes) return false;
  try {
    return verifyFn(signingPubKey, messageBytes, sigBytes);
  } catch {
    return false;
  }
}
