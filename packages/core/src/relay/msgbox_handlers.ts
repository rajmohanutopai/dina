/**
 * MsgBox envelope handlers — D2D inbound, RPC inbound, RPC response.
 *
 * Processes envelopes dispatched by the WebSocket read pump:
 *   - D2D: parse ciphertext → delegate to receive pipeline (decrypt + verify + stage)
 *   - RPC: decrypt → verify identity binding → paired-device check → verify inner auth → route → respond
 *   - Cancel: abort in-flight RPC handler via AbortController
 *
 * Source: MsgBox Protocol — Home Node Implementation Guide
 */

import { randomBytes } from '@noble/ciphers/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

import { PQC_HTTP_AUTH_CONTEXT } from '@dina/protocol';

import { appendAudit } from '../audit/service';
import { isDevice } from '../auth/caller_type';
import { sign, verify, getPublicKey } from '../crypto/ed25519';
import { sealEncrypt } from '../crypto/nacl';
import {
  PqcDowngradeError,
  decodeMlDsa65SignatureB64,
  sealDecryptAuto,
  sealEncryptV2,
  verifyMlDsa65,
  type SealedScheme,
} from '../crypto/pqc';
import {
  getDevicePqKey,
  getDevicePqSigningKey,
  getNodeXWingKeyById,
  hasNodeXWingKeyring,
  isDevicePqPinned,
} from '../crypto/pqc_store';
import { receiveD2D, type ReceivePipelineResult } from '../d2d/receive_pipeline';
import { extractPublicKey } from '../identity/did';
import { verifyPairingIdentityBinding } from '../pairing/ceremony';

import { sendEnvelope, getIdentity, type MsgBoxEnvelope } from './msgbox_ws';
import { buildSignedResponse } from './rpc_response';

import type { D2DPayload } from '../d2d/envelope';

/** Inner RPC paths that opt into pair-identity binding instead of the
 *  signed-RPC path. Mirrors main-dina's `optionalAuthPaths` at the
 *  CLI→MsgBox→Core ingress: pair traffic is gated by the code itself
 *  plus a self-cert `env.from_did === did:key:<body.public_key>`
 *  check, not by prior-pairing state. */
const PAIR_PATHS = new Set<string>(['/v1/pair/complete']);

/** Reset handler state (for testing). */
export function resetHandlerState(): void {
  rpcRouter = null;
  inFlightRequests.clear();
}

/** Get the unified identity from the WS module. Throws if not configured. */
function identity(): { did: string; privateKey: Uint8Array } {
  const id = getIdentity();
  if (!id) throw new Error('msgbox: identity not configured — call setIdentity() first');
  return id;
}

// ---------------------------------------------------------------
// Injectable RPC router (routes inner HTTP requests)
// ---------------------------------------------------------------

export type RPCRouterFn = (
  method: string,
  path: string,
  headers: Record<string, string>,
  body: string,
  signal?: AbortSignal,
) => Promise<{ status: number; headers: Record<string, string>; body: string }>;

let rpcRouter: RPCRouterFn | null = null;

/** Set the RPC router (routes decrypted RPC requests through the handler chain). */
export function setRPCRouter(router: RPCRouterFn): void {
  rpcRouter = router;
}

// ---------------------------------------------------------------
// In-flight RPC tracking (for cancel support)
// ---------------------------------------------------------------

/**
 * Keyed by SENDER and request id (`inFlightKey`). A request id alone is
 * chosen by its sender, so any relay-authenticated peer that learned (or
 * guessed) another caller's id could otherwise abort that caller's request.
 * The relay binds a cancel's `from_did` to its authenticated connection, so
 * keying on it limits a cancel to its own sender's requests.
 */
const inFlightRequests = new Map<string, AbortController>();

function inFlightKey(fromDid: string, requestId: string): string {
  return `${fromDid}\n${requestId}`;
}

// ---------------------------------------------------------------
// D2D Inbound Handler
// ---------------------------------------------------------------

/**
 * What `resolveSender` found. `unresolved` means it could not tell (the
 * directory is down, or gave a bad answer): the message cannot be verified yet,
 * which is different from a bad signature. `refresh`, present when the keys
 * came from a cache, asks the directory again after a signature fails, since
 * the sender may have rotated its key.
 */
export interface ResolvedSender {
  keys: Uint8Array[];
  trust: string;
  unresolved?: boolean;
  refresh?: () => Promise<ResolvedSender>;
}

export interface D2DInboundResult {
  success: boolean;
  /**
   * The message was not taken in and may yet be (TT-01, TT-03): its sender could
   * not be checked, or a store failed. The caller must not ack it. Parse and
   * validation faults are never retried; they would fail the same way.
   */
  retryLater?: boolean;
  /** Set when the caller asked to hold the replay key; see `holdBypassReplayKey`. */
  commitReplay?: () => void;
  messageType?: string;
  senderDID?: string;
  pipelineAction?: string;
  stagingId?: string;
  /**
   * Populated when `pipelineAction === 'quarantined'` — the quarantine
   * store id. Callers (MsgBox boot wiring → app) surface an "unknown
   * sender wants to message you" review card keyed by this id so the
   * user can accept (add as contact + release) or block.
   */
  quarantineId?: string;
  error?: string;
  /**
   * Populated when the receive pipeline returned `action: 'bypassed'` — the
   * parsed, validated body of a service.query or service.response that the
   * contact-gate bypass authorised. Callers (the MsgBox boot wiring) hand
   * this off to Brain's D2D dispatcher so the provider-side handler can run.
   */
  bypassedBody?: unknown;
  /**
   * Populated when `pipelineAction === 'staged'` or `'ephemeral'` — the
   * raw verified body string. Callers use this to fan the message out
   * to a live UI surface (chat thread for coordination.*) without
   * reading the message back from the vault.
   */
  stagedBody?: string;
  /**
   * The sender's `created_time` from the verified DinaMessage (Unix
   * milliseconds). Forwarded so chat-side fan-out can sort by sender
   * time instead of receive-time. MT-19-I2.
   */
  senderCreatedTime?: number;
}

/**
 * Handle an inbound D2D envelope from another Home Node.
 *
 * Routes through the full receive pipeline:
 *   1. Parse D2DPayload { c, s } from envelope ciphertext
 *   2. Resolve sender verification keys + trust level
 *   3. Delegate to receiveD2D (unseal → verify → replay check → trust → stage/quarantine)
 *   4. Return result
 *
 * @param resolveSender — callback to resolve sender's verification keys and trust level from DID
 */
export async function handleInboundD2D(
  env: MsgBoxEnvelope,
  resolveSender: (did: string) => Promise<ResolvedSender>,
  options: { holdBypassReplayKey?: boolean } = {},
): Promise<D2DInboundResult> {
  // Metadata-only diagnostic: identity fields are deliberately omitted because
  // contact DIDs reveal the owner's social graph in device logs.
  console.log(
    '[d2d:handleInboundD2D]',
    JSON.stringify({
      id: env.id.slice(0, 8),
      hasCiphertext: typeof env.ciphertext === 'string' && env.ciphertext.length > 0,
    }),
  );

  const { did: myDID, privateKey } = (() => {
    try {
      return identity();
    } catch {
      return { did: '', privateKey: null as Uint8Array | null };
    }
  })();
  if (!privateKey) {
    return { success: false, retryLater: true, error: 'Identity not configured' };
  }

  // 1. Parse D2DPayload from envelope ciphertext. A frame that fails here will
  // never parse: it is refused and acked, unlike a failure further on.
  let d2dPayload: D2DPayload;
  try {
    if (!env.ciphertext) {
      return { success: false, error: 'No ciphertext in D2D envelope' };
    }
    d2dPayload = JSON.parse(env.ciphertext);
    if (!d2dPayload?.c || !d2dPayload?.s) {
      return { success: false, error: 'Invalid D2D payload — missing c or s field' };
    }
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'D2D parse failed' };
  }

  try {
    // 2. Resolve sender
    const sender = await resolveSender(env.from_did);
    // Fail closed: nothing is accepted unverified, and nothing valid is lost
    // because the directory is down. The relay keeps it for a later try.
    if (sender.unresolved === true) {
      return {
        success: false,
        retryLater: true,
        senderDID: env.from_did,
        error: 'sender unresolved',
      };
    }
    const myPub = getPublicKey(privateKey);

    // 3. Route through receive pipeline. Bind the sealed inner `from` to the
    //    transport-authenticated `env.from_did` (the DID we resolved
    //    sender.keys/sender.trust against) so a peer can't sign with its own
    //    key while spoofing a trusted peer's DID in the message body.
    const pipelineOptions = {
      authenticatedFromDID: env.from_did,
      // The relay-authenticated DELIVERY recipient. The pipeline binds a
      // service.query's `service_uri` authority + inner recipient to THIS,
      // never to the sender-signed inner `message.to`.
      authenticatedToDID: env.to_did,
      ...(options.holdBypassReplayKey === true ? { holdBypassReplayKey: true } : {}),
    };
    let result: ReceivePipelineResult = receiveD2D(
      d2dPayload,
      myPub,
      privateKey,
      sender.keys,
      sender.trust,
      pipelineOptions,
    );

    // A signature that fails against a cached key may be a rotated key, not a
    // forgery: ask the directory once before calling it bad (`messageId` is set
    // only when the unseal worked and the signature was what failed).
    if (
      result.action === 'dropped' &&
      !result.signatureValid &&
      result.messageId !== undefined &&
      sender.refresh !== undefined
    ) {
      const fresh = await sender.refresh();
      if (fresh.unresolved === true) {
        return {
          success: false,
          retryLater: true,
          senderDID: env.from_did,
          error: 'sender unresolved',
        };
      }
      result = receiveD2D(d2dPayload, myPub, privateKey, fresh.keys, fresh.trust, pipelineOptions);
    }

    appendAudit(
      env.from_did,
      'd2d_recv',
      myDID,
      `type=${result.messageType ?? 'unknown'} id=${env.id} action=${result.action}`,
    );

    return {
      ...(result.commitReplay !== undefined ? { commitReplay: result.commitReplay } : {}),
      success:
        result.action === 'staged' || result.action === 'ephemeral' || result.action === 'bypassed',
      messageType: result.messageType,
      senderDID: env.from_did,
      pipelineAction: result.action,
      stagingId: result.stagingId,
      quarantineId: result.quarantineId,
      error: result.action === 'dropped' ? result.reason : undefined,
      bypassedBody: result.action === 'bypassed' ? result.bypassedBody : undefined,
      stagedBody:
        result.action === 'staged' || result.action === 'ephemeral' ? result.stagedBody : undefined,
      senderCreatedTime: result.senderCreatedTime,
    };
  } catch (err) {
    // Don't swallow inbound-D2D failures silently — a thrown resolveSender /
    // decrypt / pipeline error otherwise vanishes with no trace, making a
    // dropped message indistinguishable from "never arrived".
    console.error(
      `[d2d:handleInboundD2D] FAILED id=${env.id.slice(0, 8)}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    // The message parsed, so what failed is a store or the resolver. Not acked:
    // no replay key is held, and the relay's copy can still land.
    return {
      success: false,
      retryLater: true,
      error: err instanceof Error ? err.message : 'D2D processing failed',
    };
  }
}

// ---------------------------------------------------------------
// RPC Inbound Handler
// ---------------------------------------------------------------

/**
 * Whether an inbound RPC can be handled now: an identity to decrypt with and
 * a router to dispatch to. When not, the relay connection leaves the request
 * unacked, so an acking relay sends it again rather than it being dropped.
 */
export function rpcReady(): boolean {
  if (rpcRouter === null) return false;
  try {
    identity();
    return true;
  } catch {
    return false;
  }
}

/**
 * Handle an inbound RPC request over MsgBox.
 *
 * Two code paths share the decrypt + dispatch + response plumbing:
 *
 *   1. **Signed RPC (paired)** — the default. Caller must be a
 *      registered paired device; inner headers carry Ed25519
 *      `{X-DID, X-Timestamp, X-Nonce, X-Signature}` and the
 *      identity binding `env.from_did === inner.X-DID` holds. This
 *      is how every post-pairing call (workflow claim, etc.) flows.
 *
 *   2. **Pair RPC (self-cert)** — used during the initial
 *      `/v1/pair/complete` handshake. An un-paired agent has a
 *      fresh did:key keypair. We bypass `isDevice` + signature
 *      verification and instead check that the envelope's DID is
 *      literally `did:key:<body.public_key_multibase>` — the agent
 *      IS the key it's pairing. Main-dina calls this
 *      `VerifyPairingIdentityBinding`. The pair CODE itself
 *      (brute-force-limited, single-use, 5-min TTL) is the
 *      remaining credential enforced by the route handler.
 */
export async function handleInboundRPC(env: MsgBoxEnvelope): Promise<void> {
  const { did: myDID, privateKey } = (() => {
    try {
      return identity();
    } catch {
      return { did: '', privateKey: null as Uint8Array | null };
    }
  })();
  if (!privateKey || !rpcRouter) return;

  const controller = new AbortController();
  inFlightRequests.set(inFlightKey(env.from_did, env.id), controller);
  // Once the request decrypts, every response (including auth failures) must
  // use the sender's sealed-box scheme. PQ-capable clients use `v2-xwing`
  // (`DPQ2`); legacy dina-cli uses `v1-blake2b`; Go/mobile legacy uses `v1-sha512`.
  let replyScheme: SealedScheme = 'v1-sha512';

  try {
    if (!env.ciphertext) {
      await sendRPCError(env, myDID, privateKey, 400, 'No ciphertext', replyScheme);
      return;
    }

    console.log(`[RPC] recv id=${env.id.slice(0, 8)}`);
    // 1. Decrypt before any routing decision — auto-detect DPQ2 vs v1 NaCl
    //    and enforce anti-downgrade (PQC-I6) if this device is PQ-pinned.
    const ctBytes = base64ToBytes(env.ciphertext);
    const myPub = getPublicKey(privateKey);
    const devicePinned = isDevicePqPinned(env.from_did);
    let plaintext: Uint8Array;
    try {
      const decoded = sealDecryptAuto(ctBytes, {
        recipientEd25519Pub: myPub,
        recipientEd25519Priv: privateKey,
        xwingKeys: hasNodeXWingKeyring() ? getNodeXWingKeyById : null,
        pqPinned: devicePinned,
      });
      plaintext = decoded.plaintext;
      replyScheme = decoded.scheme;
    } catch (decErr) {
      if (decErr instanceof PqcDowngradeError) {
        appendAudit(
          env.from_did,
          'pq_downgrade_rejected',
          myDID,
          `id=${env.id} direction=inbound_rpc`,
        );
        await sendRPCError(
          env,
          myDID,
          privateKey,
          403,
          'PQ downgrade rejected: DPQ2 encryption required',
          'v2-xwing',
        );
        return;
      }
      console.error(`[RPC] decrypt FAILED: ${(decErr as Error).message}`);
      throw decErr;
    }

    console.log(`[RPC] decrypted ${plaintext.length} bytes (scheme=${replyScheme})`);
    const inner = JSON.parse(new TextDecoder().decode(plaintext));

    if (
      !inner ||
      typeof inner.method !== 'string' ||
      typeof inner.path !== 'string' ||
      !inner.headers
    ) {
      await sendRPCError(env, myDID, privateKey, 400, 'Malformed RPC inner payload', replyScheme);
      return;
    }

    const requestTarget = splitRequestTarget(inner.path);
    if (requestTarget === null) {
      await sendRPCError(env, myDID, privateKey, 400, 'Malformed RPC request target', replyScheme);
      return;
    }
    const isPairPath = inner.method.toUpperCase() === 'POST' && PAIR_PATHS.has(requestTarget.path);

    console.log(`[RPC] in path=${inner.path} pair=${isPairPath} method=${inner.method}`);
    if (isPairPath) {
      // Metadata only — never the inner body. (Pair bodies are lower
      // sensitivity than vault reads, but the same stdout-PII rule applies and
      // the body adds no debugging value over path + sender.)
      console.log(`[PAIR] inbound ${inner.path}`);
    }

    if (isPairPath) {
      // Pair path: skip isDevice (agent isn't registered yet) but
      // still verify the inner Ed25519 signature + self-cert binding.
      // Matches main-dina's `VerifyPairingIdentityBinding` — the
      // envelope's did:key must derive from the body's public key.
      const publicKeyMultibase = extractPairPublicKey(inner.body);

      console.log(`[RPC] pair body hasPublicKey=${publicKeyMultibase !== null}`);
      if (publicKeyMultibase === null) {
        console.error(`[RPC] pair reject: no public_key in body`);
        appendAudit(env.from_did, 'pair_identity_mismatch', myDID, `id=${env.id}`);
        await sendRPCError(
          env,
          myDID,
          privateKey,
          403,
          'Pair identity binding failed',
          replyScheme,
        );
        return;
      }
      if (!verifyPairingIdentityBinding(publicKeyMultibase, env.from_did)) {
        console.error('[RPC] pair reject: envelope DID does not match supplied public key');
        appendAudit(env.from_did, 'pair_identity_mismatch', myDID, `id=${env.id}`);
        await sendRPCError(
          env,
          myDID,
          privateKey,
          403,
          'Pair identity binding failed',
          replyScheme,
        );
        return;
      }
      // Inner signature verification — the CLI signs every inner
      // request, including pair calls, using the did:key's private
      // key. Since the binding above guarantees env.from_did
      // derives from the body's public key, we verify the signature
      // with that key.
      if (
        typeof inner.headers?.['X-Signature'] === 'string' &&
        typeof inner.headers?.['X-Timestamp'] === 'string' &&
        typeof inner.headers?.['X-Nonce'] === 'string'
      ) {
        try {
          const cliPub = extractPublicKey(env.from_did);
          const bodyStr =
            typeof inner.body === 'string' ? inner.body : JSON.stringify(inner.body ?? '');
          const bodyHash = bytesToHex(sha256(new TextEncoder().encode(bodyStr)));
          const canonical = `${inner.method}\n${requestTarget.path}\n${requestTarget.query}\n${inner.headers['X-Timestamp']}\n${inner.headers['X-Nonce']}\n${bodyHash}`;
          const sigBytes = hexToBytes(inner.headers['X-Signature']);
          if (!verify(cliPub, new TextEncoder().encode(canonical), sigBytes)) {
            appendAudit(env.from_did, 'pair_sig_invalid', myDID, `id=${env.id}`);
            await sendRPCError(env, myDID, privateKey, 401, 'Invalid pair signature', replyScheme);
            return;
          }
        } catch {
          // extractPublicKey throws only for non-did:key formats —
          // we've already confirmed the binding so this is very
          // unlikely, but treat as a rejection just in case.
          await sendRPCError(
            env,
            myDID,
            privateKey,
            401,
            'Pair signature check failed',
            replyScheme,
          );
          return;
        }
      }
      // Unsigned pair calls (test harness) are accepted because the
      // self-cert binding alone proves envelope ownership; the
      // route handler enforces the code's brute-force cap.
    } else {
      // Signed-RPC path: requires prior pairing + full auth.
      if (!isDevice(env.from_did)) {
        appendAudit(env.from_did, 'rpc_unregistered_device', myDID, `id=${env.id}`);
        await sendRPCError(env, myDID, privateKey, 403, 'Device not registered', replyScheme);
        return;
      }

      // Identity binding: envelope from_did must match inner X-DID.
      if (env.from_did !== inner.headers?.['X-DID']) {
        appendAudit(env.from_did, 'rpc_identity_mismatch', myDID, `id=${env.id}`);
        await sendRPCError(env, myDID, privateKey, 403, 'Identity binding failed', replyScheme);
        return;
      }

      // Inner Ed25519 signature.
      const cliPub = extractPublicKey(env.from_did);
      const bodyHash = bytesToHex(sha256(new TextEncoder().encode(inner.body ?? '')));
      const canonical = `${inner.method}\n${requestTarget.path}\n${requestTarget.query}\n${inner.headers['X-Timestamp']}\n${inner.headers['X-Nonce']}\n${bodyHash}`;
      const sigBytes = hexToBytes(inner.headers['X-Signature']);

      if (!verify(cliPub, new TextEncoder().encode(canonical), sigBytes)) {
        appendAudit(env.from_did, 'rpc_sig_invalid', myDID, `id=${env.id}`);
        await sendRPCError(env, myDID, privateKey, 401, 'Invalid signature', replyScheme);
        return;
      }

      // PQC Phase 2: if this device has a pinned ML-DSA-65 signing key,
      // require and verify X-Signature-PQ over the same canonical payload
      // (fail-closed anti-downgrade).
      const pinnedPqSig = getDevicePqSigningKey(env.from_did);
      if (pinnedPqSig !== null) {
        const pqSigB64 = inner.headers?.['X-Signature-PQ'] ?? inner.headers?.['x-signature-pq'];
        if (typeof pqSigB64 !== 'string' || pqSigB64 === '') {
          appendAudit(env.from_did, 'rpc_pq_sig_missing', myDID, `id=${env.id}`);
          await sendRPCError(
            env,
            myDID,
            privateKey,
            401,
            'Missing required PQ signature',
            replyScheme,
          );
          return;
        }
        const pqSigBytes = decodeMlDsa65SignatureB64(pqSigB64);
        const okPq =
          pqSigBytes !== null &&
          verifyMlDsa65(
            pqSigBytes,
            new TextEncoder().encode(canonical),
            pinnedPqSig.publicKey,
            PQC_HTTP_AUTH_CONTEXT,
          );
        if (!okPq) {
          appendAudit(env.from_did, 'rpc_pq_sig_invalid', myDID, `id=${env.id}`);
          await sendRPCError(env, myDID, privateKey, 401, 'Invalid PQ signature', replyScheme);
          return;
        }
      }
    }

    // Shared dispatch + response.
    if (controller.signal.aborted) return;

    const response = await rpcRouter(
      inner.method,
      inner.path,
      inner.headers,
      inner.body ?? '',
      controller.signal,
    );

    if (!controller.signal.aborted) {
      // Log metadata ONLY — never the response body. Inbound RPC dispatches
      // through the full CoreRouter, so `response.body` is raw decrypted vault
      // content for /v1/vault/* + /api/v1/ask (the routine paired-device read
      // path). Emitting it to stdout would leak PII outside the SQLCipher
      // boundary (CLAUDE.md: "PII must never reach stdout"). Status + path +
      // byte length preserve all the debugging value.
      console.log(
        `[RPC] out status=${response.status} scheme=${replyScheme} path=${inner.path} len=${response.body?.length ?? 0}`,
      );
      if (isPairPath) {
        console.log(
          `[PAIR] outbound ${inner.path} → status=${response.status} len=${response.body?.length ?? 0}`,
        );
      }
      await sendRPCResponse(env, myDID, privateKey, response, replyScheme);
      appendAudit(
        env.from_did,
        isPairPath ? 'pair_handled' : 'rpc_handled',
        myDID,
        `id=${env.id} path=${inner.path} status=${response.status}`,
      );
    }
  } catch (err) {
    await sendRPCError(
      env,
      myDID,
      privateKey,
      500,
      err instanceof Error ? err.message : 'Internal error',
      replyScheme,
    );
  } finally {
    inFlightRequests.delete(inFlightKey(env.from_did, env.id));
  }
}

/**
 * Split the origin-form request target used by RPC into the exact path/query
 * pair covered by the HTTP signature. The query remains byte-for-byte intact:
 * sorting or decoding it here would verify a different request than the caller
 * signed. Fragments and non-origin-form targets are never valid Core routes.
 */
function splitRequestTarget(target: string): { path: string; query: string } | null {
  if (!target.startsWith('/') || target.includes('#')) return null;
  const separator = target.indexOf('?');
  if (separator < 0) return { path: target, query: '' };
  return {
    path: target.slice(0, separator),
    query: target.slice(separator + 1),
  };
}

/**
 * Pull the `public_key` multibase string out of an RPC inner body.
 * Returns null on any parse / shape failure — callers treat that as
 * "reject the pair attempt." The pair-identity check itself lives in
 * `pairing/ceremony.ts::verifyPairingIdentityBinding`.
 */
function extractPairPublicKey(body: unknown): string | null {
  let parsed: unknown = body;
  if (typeof body === 'string') {
    if (body === '') return null;
    try {
      parsed = JSON.parse(body);
    } catch {
      return null;
    }
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const obj = parsed as Record<string, unknown>;
  // dina-cli uses `public_key_multibase` on the wire; accept
  // `public_key` as a test-harness alias.
  const pk =
    (typeof obj.public_key_multibase === 'string' ? obj.public_key_multibase : '') ||
    (typeof obj.public_key === 'string' ? obj.public_key : '');
  const trimmed = pk.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Handle an RPC cancel envelope — abort the in-flight handler.
 */
export function handleRPCCancel(env: MsgBoxEnvelope): void {
  const cancelId = env.cancel_of ?? env.id;
  const key = inFlightKey(env.from_did, cancelId);
  const controller = inFlightRequests.get(key);
  if (controller) {
    controller.abort();
    inFlightRequests.delete(key);
    const myDID = getIdentity()?.did ?? '';
    appendAudit(env.from_did, 'rpc_cancelled', myDID, `id=${cancelId}`);
  }
}

// ---------------------------------------------------------------
// D2D Outbound via WebSocket
// ---------------------------------------------------------------

/**
 * Send a D2D message to another Home Node via WebSocket envelope.
 *
 * Alternative to HTTP POST /forward — uses the persistent WS connection.
 */
export function sendD2DViaWS(
  recipientDID: string,
  recipientEd25519Pub: Uint8Array,
  plaintextMessage: Record<string, unknown>,
): boolean {
  const id = getIdentity();
  if (!id) return false;

  const plainBytes = new TextEncoder().encode(JSON.stringify(plaintextMessage));

  // Encrypt with recipient's Ed25519 key (sealEncrypt handles Ed25519→X25519)
  const sealed = sealEncrypt(plainBytes, recipientEd25519Pub);

  // Sign the plaintext
  const sig = sign(id.privateKey, plainBytes);

  // Build d2dPayload
  const d2dPayload = JSON.stringify({
    c: bytesToBase64(sealed),
    s: bytesToHex(sig),
  });

  // Send as envelope
  return sendEnvelope({
    type: 'd2d',
    id: `d2d-${bytesToHex(randomBytes(8))}`,
    from_did: id.did,
    to_did: recipientDID,
    expires_at: Math.floor(Date.now() / 1000) + 300,
    ciphertext: d2dPayload,
  });
}

// ---------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------

async function sendRPCResponse(
  requestEnv: MsgBoxEnvelope,
  myDID: string,
  privateKey: Uint8Array,
  response: { status: number; headers: Record<string, string>; body: string },
  replyScheme: SealedScheme = 'v1-sha512',
): Promise<void> {
  const signedResponse = buildSignedResponse(
    requestEnv.id,
    response.status,
    response.headers,
    response.body,
    myDID,
    privateKey,
  );
  const responseJSON = JSON.stringify(signedResponse);
  const responseBytes = new TextEncoder().encode(responseJSON);

  // Encrypt response with the device's X-Wing key (`DPQ2`) when the device has
  // registered a PQ key (including just registered during `/v1/pair/complete` or
  // `PUT /v1/devices/self/pq-key` if the request arrived in `v2-xwing`, or
  // whenever `replyScheme === 'v2-xwing'`). Otherwise mirror the legacy v1 scheme.
  const devicePq = getDevicePqKey(requestEnv.from_did);
  let sealed: Uint8Array;
  if (replyScheme === 'v2-xwing' && devicePq !== null) {
    sealed = sealEncryptV2(responseBytes, devicePq.publicKey, devicePq.keyId);
  } else {
    const cliPub = extractPublicKey(requestEnv.from_did);
    const v1Scheme: 'sha512' | 'blake2b' =
      replyScheme === 'v1-blake2b' || replyScheme === 'v2-xwing' ? 'blake2b' : 'sha512';
    sealed = sealEncrypt(responseBytes, cliPub, v1Scheme);
  }

  // `sendEnvelope` returns `false` when the WS is mid-reconnect /
  // unauthenticated; the response is silently dropped in that case
  // and the CLI eventually trips its 30 s recv timeout. If the send
  // would silently drop, queue the envelope and retry until the
  // socket is back, capped at the relay-side TTL (120 s) so we
  // don't pile up dead envelopes when the client has long
  // disconnected.
  const env: MsgBoxEnvelope = {
    type: 'rpc',
    id: requestEnv.id,
    from_did: myDID,
    to_did: requestEnv.from_did,
    direction: 'response',
    expires_at: Math.floor(Date.now() / 1000) + 120,
    ciphertext: bytesToBase64(sealed),
  };
  const ok = await sendOrRetryUntilExpired(env);

  console.log(
    `[RPC] sent rid=${requestEnv.id.slice(0, 8)} status=${response.status} delivered=${ok}`,
  );
}

/**
 * Send `env` over the relay WS, with a brief retry window so a
 * mid-reconnect race doesn't silently drop the response. Tries
 * once, then polls the connection state every 200 ms for up to
 * `MAX_SEND_RETRY_MS` total. Returns `true` on a successful WS
 * write, `false` after the budget is exhausted.
 *
 * The cap is intentionally short — the CLI's recv timeout is 30 s
 * by default, and a real reconnect either completes in <1 s (the
 * WS layer's `reconnect_attempt` schedule) or won't complete in
 * time anyway. Long retries also block tests that drive a never-
 * connected fake WS.
 */
const MAX_SEND_RETRY_MS = 2_000;
const SEND_RETRY_INTERVAL_MS = 200;

async function sendOrRetryUntilExpired(env: MsgBoxEnvelope): Promise<boolean> {
  if (sendEnvelope(env)) return true;
  const deadlineMs = Date.now() + MAX_SEND_RETRY_MS;
  while (Date.now() < deadlineMs) {
    await new Promise((resolve) => setTimeout(resolve, SEND_RETRY_INTERVAL_MS));
    if (sendEnvelope(env)) return true;
  }
  return false;
}

async function sendRPCError(
  requestEnv: MsgBoxEnvelope,
  myDID: string,
  privateKey: Uint8Array,
  status: number,
  message: string,
  replyScheme: SealedScheme = 'v1-sha512',
): Promise<void> {
  await sendRPCResponse(
    requestEnv,
    myDID,
    privateKey,
    {
      status,
      headers: {},
      body: JSON.stringify({ error: message }),
    },
    replyScheme,
  );
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
