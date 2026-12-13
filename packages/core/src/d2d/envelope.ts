/**
 * D2D message envelope — sealed box (v2 DPQ2 X-Wing or legacy v1 NaCl)
 * wrapping a signed DinaMessage (Ed25519 + optional Phase 2 hybrid ML-DSA-65).
 *
 * Outbound: build JSON → Ed25519 sign plaintext → seal (DPQ2 if peer has X-Wing key, else v1 NaCl)
 *           → ML-DSA-65 hybrid sign (SHA-256(json) || SHA-256(sealed)) → D2DPayload
 * Inbound: unseal (DPQ2 or v1 NaCl with anti-downgrade) → parse JSON
 *          → return message + classical & PQ signatures for verification
 *
 * Source: core/internal/service/transport.go + docs/PQC_ARCHITECTURE.md
 */

import { sha256 } from '@noble/hashes/sha2.js';
import { base64 } from '@scure/base';

import {
  PQC_D2D_SIG_CONTEXT,
  buildD2dPqSigningInput,
  isDpq2Envelope,
  type D2DPayload,
} from '@dina/protocol';

import { sealEncrypt } from '../crypto/nacl';
import {
  sealDecryptAuto,
  sealDecryptV2,
  sealEncryptV2,
  signMlDsa65,
  type MlDsa65Keypair,
  type SealedScheme,
  type XWingKeyLookup,
} from '../crypto/pqc';
import {
  getActiveNodeMlDsa65Key,
  getNodeXWingKeyById,
  hasNodeXWingKeyring,
} from '../crypto/pqc_store';

import { signMessage } from './signature';
import { buildMessage, parseMessage, type DinaMessage } from './wire';

// Re-exported from `wire.ts` to keep the old import paths working
// (`buildMessage` / `parseMessage` / `DinaMessage` from './envelope').
// The implementations live in `wire.ts` because signature.ts also needs
// them and a direct envelope ↔ signature edge was a require cycle.
export { buildMessage, parseMessage };
export type { DinaMessage, D2DPayload };

export interface RecipientPqcKey {
  publicKey: Uint8Array;
  keyId?: number;
}

export interface UnsealMessageOptions {
  /** Override X-Wing keyring lookup (defaults to Home Node's RAM keyring when loaded). */
  xwingKeys?: XWingKeyLookup | null;
  /** Anti-downgrade pin (PQC-I6): reject v1 NaCl envelopes when true. */
  pqPinned?: boolean;
}

/**
 * Seal a DinaMessage for D2D transport.
 * Signs plaintext JSON with Ed25519, seals with DPQ2 (hybrid X-Wing + AES-256-GCM)
 * when `recipientPqc` is provided (or v1 NaCl otherwise), and attaches a Phase 2
 * hybrid ML-DSA-65 signature (`s_pq`) when a sender ML-DSA-65 key is available.
 */
export function sealMessage(
  msg: DinaMessage,
  senderPrivateKey: Uint8Array,
  recipientEd25519Pub: Uint8Array,
  recipientPqc?: RecipientPqcKey | null,
  senderPqSign?: Pick<MlDsa65Keypair, 'keyId' | 'secretKey'> | null,
): D2DPayload {
  const json = buildMessage(msg);
  const sig = signMessage(msg, senderPrivateKey);
  const plaintext = new TextEncoder().encode(json);

  const sealed = recipientPqc
    ? sealEncryptV2(plaintext, recipientPqc.publicKey, recipientPqc.keyId ?? 0)
    : sealEncrypt(plaintext, recipientEd25519Pub);

  const pqKey = senderPqSign === undefined ? getActiveNodeMlDsa65Key() : senderPqSign;
  let sPq: string | undefined;
  let sigKeyId: number | undefined;
  if (pqKey !== null) {
    const digestPair = buildD2dPqSigningInput(sha256(plaintext), sha256(sealed));
    sPq = base64.encode(signMlDsa65(digestPair, pqKey.secretKey, PQC_D2D_SIG_CONTEXT));
    sigKeyId = pqKey.keyId;
  }

  return {
    ...(recipientPqc ? { v: 2 as const } : {}),
    // `@scure/base` is pure-JS and works on both Node and RN Hermes
    // (Hermes has no `Buffer` unless polyfilled). Byte-for-byte
    // identical output to `Buffer.from(x).toString('base64')`.
    c: base64.encode(sealed),
    s: sig,
    ...(sPq !== undefined ? { s_pq: sPq, sig_key_id: sigKeyId } : {}),
  };
}

/**
 * Unseal a D2D payload. Returns message, classical & PQ signatures, raw
 * ciphertext bytes (needed to verify `s_pq`), and the envelope scheme used.
 * Enforces anti-downgrade when `options.pqPinned` is true or `payload.v === 2`.
 */
export function unsealMessage(
  payload: D2DPayload,
  recipientEd25519Pub: Uint8Array,
  recipientEd25519Priv: Uint8Array,
  options?: UnsealMessageOptions,
): {
  message: DinaMessage;
  signatureHex: string;
  scheme: SealedScheme;
  ciphertextBytes: Uint8Array;
  pqSignatureB64?: string;
  pqSigKeyId?: number;
} {
  const ciphertext = base64.decode(payload.c);
  const xwingKeys =
    options?.xwingKeys !== undefined
      ? options.xwingKeys
      : hasNodeXWingKeyring()
        ? getNodeXWingKeyById
        : null;

  let plaintext: Uint8Array;
  let scheme: SealedScheme;

  if (payload.v === 2) {
    if (!isDpq2Envelope(ciphertext)) {
      throw new Error('envelope: v=2 D2DPayload must carry a valid DPQ2 ciphertext');
    }
    if (!xwingKeys) {
      throw new Error('envelope: DPQ2 ciphertext received but node X-Wing keyring is not loaded');
    }
    plaintext = sealDecryptV2(ciphertext, xwingKeys).plaintext;
    scheme = 'v2-xwing';
  } else {
    const res = sealDecryptAuto(ciphertext, {
      recipientEd25519Pub,
      recipientEd25519Priv,
      xwingKeys,
      pqPinned: options?.pqPinned === true,
    });
    plaintext = res.plaintext;
    scheme = res.scheme;
  }

  const json = new TextDecoder().decode(plaintext);
  const message = parseMessage(json);

  return {
    message,
    signatureHex: payload.s,
    scheme,
    ciphertextBytes: ciphertext,
    ...(payload.s_pq !== undefined ? { pqSignatureB64: payload.s_pq } : {}),
    ...(payload.sig_key_id !== undefined ? { pqSigKeyId: payload.sig_key_id } : {}),
  };
}
