/**
 * Post-Quantum Hybrid Cryptography (`DPQ2`: X-Wing + HKDF-SHA256 + AES-256-GCM).
 *
 * Implements Phase 1 of `docs/PQC_ARCHITECTURE.md`:
 *   - Deterministic Home Node X-Wing (`X25519 + ML-KEM-768`) key derivation from
 *     the existing 256-bit BIP-39 master seed via an independent HKDF-SHA256 branch.
 *   - `sealEncryptV2` / `sealDecryptV2` (`DPQ2` binary envelope, 1,144-byte overhead).
 *   - `sealDecryptAuto` with anti-downgrade enforcement (PQC-I6) for smooth v1/v2
 *     coexistence.
 *   - Signed `com.dinakernel.crypto.encryptionKey` ATProto record construction.
 *
 * Uses `@noble/post-quantum`, `@noble/hashes`, `@noble/ciphers`, and `@scure/base`
 * exclusively — pure JS, byte-identical across Node 22, Expo/Hermes mobile, and Web.
 */

import { gcm } from '@noble/ciphers/aes.js';
import { randomBytes } from '@noble/ciphers/utils.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { base64, base64urlnopad } from '@scure/base';

import {
  DPQ2_KDF_INFO,
  DPQ2_OKM_BYTES,
  DPQ2_SUITE_NAME_XWING_AES256GCM,
  DPQ2_SUITE_XWING_AES256GCM,
  MLDSA65_PUBLIC_KEY_BYTES,
  MLDSA65_SEED_BYTES,
  MLDSA65_SIGNATURE_BYTES,
  MLDSA65_SUITE_NAME,
  PQC_ENCRYPTION_KEY_COLLECTION,
  PQC_SALT_DOMAIN,
  PQC_SIGNING_KEY_COLLECTION,
  XWING_PUBLIC_KEY_BYTES,
  XWING_SEED_BYTES,
  buildDpq2Aad,
  buildDpq2Header,
  buildDpq2SaltInput,
  buildPqcEncryptionKeySignedPayload,
  buildPqcSigningKeySignedPayload,
  isDpq2Envelope,
  parseDpq2Envelope,
  pqcMlDsa65SeedInfo,
  pqcXWingSeedInfo,
  type PqcEncryptionKeyRecord,
  type PqcEncryptionKeyRetiredEntry,
  type PqcSigningKeyRecord,
  type PqcSigningKeyRetiredEntry,
} from '@dina/protocol';

import { sign } from './ed25519';
import { sealDecryptWithScheme } from './nacl';

const textEncoder = new TextEncoder();

/** Fixed 32-byte salt for Dina's PQ key-derivation branch (`SHA-256("dina:pq:salt:v1")`). */
export const PQ_SALT: Uint8Array = sha256(textEncoder.encode(PQC_SALT_DOMAIN));

export interface XWingKeypair {
  keyId: number;
  seed: Uint8Array;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  publicKeyB64: string;
  publicKeyHashHex: string;
}

export type SealedScheme = 'v2-xwing' | 'v1-blake2b' | 'v1-sha512';

export interface SealDecryptV2Result {
  plaintext: Uint8Array;
  keyId: number;
  suite: number;
}

export interface SealDecryptAutoResult {
  plaintext: Uint8Array;
  scheme: SealedScheme;
  keyId?: number;
}

/**
 * Raised when a PQ-pinned peer or paired device sends a classical v1 NaCl
 * ciphertext instead of `DPQ2` (anti-downgrade invariant PQC-I6).
 */
export class PqcDowngradeError extends Error {
  readonly code = 'pq_downgrade_rejected' as const;
  constructor(message = 'pqc: classical v1 ciphertext rejected for PQ-pinned counterparty') {
    super(message);
    this.name = 'PqcDowngradeError';
  }
}

/**
 * Derive a deterministic 32-byte X-Wing seed from the 32-byte master seed
 * for generation `gen` (`0..65535`).
 */
export function deriveXWingSeed(masterSeed: Uint8Array, gen = 0): Uint8Array {
  if (!masterSeed || masterSeed.length < 32) {
    throw new Error('pqc: master seed must be at least 32 bytes');
  }
  const ikm = masterSeed.length === 32 ? masterSeed : masterSeed.subarray(0, 32);
  const info = textEncoder.encode(pqcXWingSeedInfo(gen));
  return hkdf(sha256, ikm, PQ_SALT, info, XWING_SEED_BYTES);
}

/**
 * Derive a deterministic 32-byte ML-DSA-65 seed from the master seed (Phase 2).
 */
export function deriveMlDsa65Seed(masterSeed: Uint8Array, gen = 0): Uint8Array {
  if (!masterSeed || masterSeed.length < 32) {
    throw new Error('pqc: master seed must be at least 32 bytes');
  }
  const ikm = masterSeed.length === 32 ? masterSeed : masterSeed.subarray(0, 32);
  const info = textEncoder.encode(pqcMlDsa65SeedInfo(gen));
  return hkdf(sha256, ikm, PQ_SALT, info, 32);
}

/** SHA-256 hex digest of a 1,216-byte X-Wing public key (64 lowercase hex chars). */
export function xwingPublicKeyHashHex(publicKey: Uint8Array): string {
  if (!publicKey || publicKey.length !== XWING_PUBLIC_KEY_BYTES) {
    throw new Error(`pqc: X-Wing public key must be ${XWING_PUBLIC_KEY_BYTES} bytes`);
  }
  return bytesToHex(sha256(publicKey));
}

/** Expand a 32-byte X-Wing seed into a full keypair + metadata. */
export function xwingKeypairFromSeed(seed: Uint8Array, keyId = 0): XWingKeypair {
  if (!seed || seed.length !== XWING_SEED_BYTES) {
    throw new Error(`pqc: X-Wing seed must be ${XWING_SEED_BYTES} bytes`);
  }
  const seedCopy = new Uint8Array(seed);
  const { publicKey, secretKey } = ml_kem768_x25519.keygen(seedCopy);
  return {
    keyId,
    seed: seedCopy,
    publicKey,
    secretKey,
    publicKeyB64: base64.encode(publicKey),
    publicKeyHashHex: bytesToHex(sha256(publicKey)),
  };
}

/** Deterministically derive a Home Node's X-Wing keypair from its master seed. */
export function deriveXWingKeypair(masterSeed: Uint8Array, gen = 0): XWingKeypair {
  const seed = deriveXWingSeed(masterSeed, gen);
  return xwingKeypairFromSeed(seed, gen);
}

/** Generate a fresh random X-Wing keypair (for paired devices / CLI / tests). */
export function generateRandomXWingKeypair(keyId = 0): XWingKeypair {
  return xwingKeypairFromSeed(randomBytes(XWING_SEED_BYTES), keyId);
}

/** Decode and validate a standard base64-encoded 1,216-byte X-Wing public key. */
export function decodeXWingPublicKeyB64(b64: string): Uint8Array {
  if (typeof b64 !== 'string' || b64.trim() === '') {
    throw new Error('pqc: X-Wing public key base64 is empty');
  }
  const bytes = base64.decode(b64.trim());
  if (bytes.length !== XWING_PUBLIC_KEY_BYTES) {
    throw new Error(
      `pqc: decoded X-Wing public key must be ${XWING_PUBLIC_KEY_BYTES} bytes, got ${bytes.length}`,
    );
  }
  return bytes;
}

/**
 * Encrypt `plaintext` into a self-describing `DPQ2` hybrid sealed box
 * (`X-Wing = X25519 + ML-KEM-768` + `HKDF-SHA256` + `AES-256-GCM`).
 */
export function sealEncryptV2(
  plaintext: Uint8Array,
  recipientXWingPub: Uint8Array,
  keyId = 0,
): Uint8Array {
  if (!recipientXWingPub || recipientXWingPub.length !== XWING_PUBLIC_KEY_BYTES) {
    throw new Error(`pqc: recipient X-Wing public key must be ${XWING_PUBLIC_KEY_BYTES} bytes`);
  }

  const header = buildDpq2Header(keyId, DPQ2_SUITE_XWING_AES256GCM);
  const { cipherText: enc, sharedSecret: ss } = ml_kem768_x25519.encapsulate(recipientXWingPub);

  const pkHash = sha256(recipientXWingPub);
  const kdfSalt = sha256(buildDpq2SaltInput(enc, recipientXWingPub));
  const okm = hkdf(sha256, ss, kdfSalt, textEncoder.encode(DPQ2_KDF_INFO), DPQ2_OKM_BYTES);
  const aeadKey = okm.subarray(0, 32);
  const aeadNonce = okm.subarray(32, 44);
  const aad = buildDpq2Aad(header, enc, pkHash);

  let ctTag: Uint8Array;
  try {
    ctTag = gcm(aeadKey, aeadNonce, aad).encrypt(plaintext);
  } finally {
    ss.fill(0);
    okm.fill(0);
  }

  const wire = new Uint8Array(header.length + enc.length + ctTag.length);
  wire.set(header, 0);
  wire.set(enc, header.length);
  wire.set(ctTag, header.length + enc.length);
  return wire;
}

export type XWingKeyLookup =
  | XWingKeypair
  | readonly XWingKeypair[]
  | ((keyId: number) => Pick<XWingKeypair, 'publicKey' | 'secretKey'> | null | undefined);

function resolveKeyForId(
  lookup: XWingKeyLookup,
  keyId: number,
): Pick<XWingKeypair, 'publicKey' | 'secretKey'> | null {
  if (typeof lookup === 'function') {
    return lookup(keyId) ?? null;
  }
  if (Array.isArray(lookup)) {
    const exact = lookup.find((k) => k.keyId === keyId);
    return exact ?? null;
  }
  const single = lookup as XWingKeypair;
  return single.keyId === keyId ? single : null;
}

/**
 * Decrypt a `DPQ2` hybrid sealed box. Fail-closed on header mismatch, unknown
 * `key_id`, X-Wing decapsulation error, or AES-256-GCM tag failure.
 */
export function sealDecryptV2(
  ciphertext: Uint8Array,
  keyLookup: XWingKeyLookup,
): SealDecryptV2Result {
  const parsed = parseDpq2Envelope(ciphertext);
  const key = resolveKeyForId(keyLookup, parsed.keyId);
  if (!key) {
    throw new Error(`pqc: unknown DPQ2 key_id ${parsed.keyId}`);
  }

  const ss = ml_kem768_x25519.decapsulate(parsed.enc, key.secretKey);
  const pkHash = sha256(key.publicKey);
  const kdfSalt = sha256(buildDpq2SaltInput(parsed.enc, key.publicKey));
  const okm = hkdf(sha256, ss, kdfSalt, textEncoder.encode(DPQ2_KDF_INFO), DPQ2_OKM_BYTES);
  const aeadKey = okm.subarray(0, 32);
  const aeadNonce = okm.subarray(32, 44);
  const aad = buildDpq2Aad(parsed.header, parsed.enc, pkHash);

  try {
    const plaintext = gcm(aeadKey, aeadNonce, aad).decrypt(parsed.ctTag);
    return { plaintext, keyId: parsed.keyId, suite: parsed.suite };
  } catch {
    throw new Error('pqc: DPQ2 decryption failed — wrong key or corrupted ciphertext');
  } finally {
    ss.fill(0);
    okm.fill(0);
  }
}

export interface SealDecryptAutoOptions {
  /** Recipient's Ed25519 public key (32 B) for legacy v1 NaCl fallback. */
  recipientEd25519Pub: Uint8Array;
  /** Recipient's Ed25519 private key (32 B) for legacy v1 NaCl fallback. */
  recipientEd25519Priv: Uint8Array;
  /** Recipient's X-Wing keypair(s) or lookup callback for DPQ2 decryption. */
  xwingKeys?: XWingKeyLookup | null;
  /**
   * Anti-downgrade pin (PQC-I6): when true, any non-DPQ2 ciphertext is
   * immediately rejected with `PqcDowngradeError` (no v1 NaCl fallback).
   */
  pqPinned?: boolean;
}

/**
 * Auto-detect and decrypt either a `DPQ2` (v2 X-Wing) or legacy v1 NaCl
 * sealed box, enforcing anti-downgrade when `pqPinned` is true.
 */
export function sealDecryptAuto(
  ciphertext: Uint8Array,
  opts: SealDecryptAutoOptions,
): SealDecryptAutoResult {
  const looksV2 = isDpq2Envelope(ciphertext);
  if (looksV2 && opts.xwingKeys) {
    try {
      const res = sealDecryptV2(ciphertext, opts.xwingKeys);
      return { plaintext: res.plaintext, scheme: 'v2-xwing', keyId: res.keyId };
    } catch (err) {
      // If pinned to PQ, never fall back to v1 — surface the DPQ2 error.
      if (opts.pqPinned) {
        throw err;
      }
      // Otherwise fall through ONLY for the 2^-48 random-v1-magic collision case.
    }
  }

  if (opts.pqPinned) {
    throw new PqcDowngradeError();
  }

  const legacy = sealDecryptWithScheme(
    ciphertext,
    opts.recipientEd25519Pub,
    opts.recipientEd25519Priv,
  );
  return {
    plaintext: legacy.plaintext,
    scheme: legacy.scheme === 'blake2b' ? 'v1-blake2b' : 'v1-sha512',
  };
}

/**
 * Build and sign the Home Node's `com.dinakernel.crypto.encryptionKey` PDS
 * record using `#dina_signing` (`ed25519PrivateKey`).
 */
export function buildSignedPqcEncryptionKeyRecord(
  did: string,
  activeKey: Pick<XWingKeypair, 'keyId' | 'publicKeyB64'>,
  ed25519PrivateKey: Uint8Array,
  options?: {
    createdAt?: string;
    previous?: PqcEncryptionKeyRetiredEntry[];
  },
): PqcEncryptionKeyRecord {
  const unsigned = {
    $type: PQC_ENCRYPTION_KEY_COLLECTION,
    v: 1 as const,
    active: {
      suite: DPQ2_SUITE_NAME_XWING_AES256GCM,
      key_id: activeKey.keyId,
      public_key_b64: activeKey.publicKeyB64,
      created_at: options?.createdAt ?? new Date().toISOString(),
    },
    previous: options?.previous ?? [],
  };
  const payload = buildPqcEncryptionKeySignedPayload(did, unsigned);
  const sig = sign(ed25519PrivateKey, textEncoder.encode(payload));
  return {
    ...unsigned,
    dina_sig: bytesToHex(sig),
  };
}

// ─── Phase 2: Hybrid ML-DSA-65 Signatures (FIPS 204) ─────────────────────────

export interface MlDsa65Keypair {
  keyId: number;
  seed: Uint8Array;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  publicKeyB64: string;
  publicKeyHashHex: string;
}

/** Expand a 32-byte FIPS 204 seed into a full ML-DSA-65 signing keypair. */
export function mldsa65KeypairFromSeed(seed: Uint8Array, keyId = 0): MlDsa65Keypair {
  if (!seed || seed.length !== MLDSA65_SEED_BYTES) {
    throw new Error(`pqc: ML-DSA-65 seed must be ${MLDSA65_SEED_BYTES} bytes`);
  }
  const seedCopy = new Uint8Array(seed);
  const { publicKey, secretKey } = ml_dsa65.keygen(seedCopy);
  return {
    keyId,
    seed: seedCopy,
    publicKey,
    secretKey,
    publicKeyB64: base64.encode(publicKey),
    publicKeyHashHex: bytesToHex(sha256(publicKey)),
  };
}

/** Deterministically derive a Home Node's ML-DSA-65 signing keypair from its master seed. */
export function deriveMlDsa65Keypair(masterSeed: Uint8Array, gen = 0): MlDsa65Keypair {
  const seed = deriveMlDsa65Seed(masterSeed, gen);
  return mldsa65KeypairFromSeed(seed, gen);
}

/** Generate a fresh random ML-DSA-65 signing keypair (for paired devices / CLI / tests). */
export function generateRandomMlDsa65Keypair(keyId = 0): MlDsa65Keypair {
  return mldsa65KeypairFromSeed(randomBytes(MLDSA65_SEED_BYTES), keyId);
}

/** Decode and validate a standard base64-encoded 1,952-byte ML-DSA-65 public key. */
export function decodeMlDsa65PublicKeyB64(b64: string): Uint8Array {
  if (typeof b64 !== 'string' || b64.trim() === '') {
    throw new Error('pqc: ML-DSA-65 public key base64 is empty');
  }
  const bytes = base64.decode(b64.trim());
  if (bytes.length !== MLDSA65_PUBLIC_KEY_BYTES) {
    throw new Error(
      `pqc: decoded ML-DSA-65 public key must be ${MLDSA65_PUBLIC_KEY_BYTES} bytes, got ${bytes.length}`,
    );
  }
  return bytes;
}

/**
 * Decode a base64 or base64url-encoded 3,309-byte ML-DSA-65 signature.
 * Returns null if malformed or wrong length.
 */
export function decodeMlDsa65SignatureB64(raw: string): Uint8Array | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  try {
    const noPad = trimmed.replace(/=+$/, '');
    const bytes = /^[A-Za-z0-9_-]+$/.test(noPad)
      ? base64urlnopad.decode(noPad)
      : base64.decode(trimmed);
    return bytes.length === MLDSA65_SIGNATURE_BYTES ? bytes : null;
  } catch {
    return null;
  }
}

/** Sign `message` with FIPS 204 ML-DSA-65 using explicit domain context `context`. */
export function signMlDsa65(
  message: Uint8Array,
  secretKey: Uint8Array,
  context: string,
  options?: { deterministic?: boolean },
): Uint8Array {
  const ctx = textEncoder.encode(context);
  return ml_dsa65.sign(message, secretKey, {
    context: ctx,
    ...(options?.deterministic === true ? { extraEntropy: false } : {}),
  });
}

/** Verify a 3,309-byte FIPS 204 ML-DSA-65 signature with explicit domain context. */
export function verifyMlDsa65(
  signature: Uint8Array,
  message: Uint8Array,
  publicKey: Uint8Array,
  context: string,
): boolean {
  if (!signature || signature.length !== MLDSA65_SIGNATURE_BYTES) return false;
  if (!publicKey || publicKey.length !== MLDSA65_PUBLIC_KEY_BYTES) return false;
  try {
    return ml_dsa65.verify(signature, message, publicKey, {
      context: textEncoder.encode(context),
    });
  } catch {
    return false;
  }
}

/**
 * Build and sign the Home Node's `com.dinakernel.crypto.signingKey` PDS
 * record using `#dina_signing` (`ed25519PrivateKey`).
 */
export function buildSignedPqcSigningKeyRecord(
  did: string,
  activeKey: Pick<MlDsa65Keypair, 'keyId' | 'publicKeyB64'>,
  ed25519PrivateKey: Uint8Array,
  options?: {
    createdAt?: string;
    previous?: PqcSigningKeyRetiredEntry[];
  },
): PqcSigningKeyRecord {
  const unsigned = {
    $type: PQC_SIGNING_KEY_COLLECTION,
    v: 1 as const,
    active: {
      suite: MLDSA65_SUITE_NAME,
      key_id: activeKey.keyId,
      public_key_b64: activeKey.publicKeyB64,
      created_at: options?.createdAt ?? new Date().toISOString(),
    },
    previous: options?.previous ?? [],
  };
  const payload = buildPqcSigningKeySignedPayload(did, unsigned);
  const sig = sign(ed25519PrivateKey, textEncoder.encode(payload));
  return {
    ...unsigned,
    dina_sig: bytesToHex(sig),
  };
}
