/**
 * D2D send pipeline — orchestrate the full message send flow.
 *
 * Pipeline:
 *   1. Build DinaMessage envelope (type, body, from, to, id, created_time)
 *   2. Egress 4-gate check (contact → scenario → sharing → audit)
 *   3. Sign plaintext JSON with sender's Ed25519 identity key
 *   4. Seal with recipient's X25519 public key (NaCl crypto_box_seal)
 *   5. Deliver to recipient's MsgBox /forward (or direct HTTPS)
 *   6. On delivery failure → queue in outbox for retry
 *   7. Audit log the send attempt
 *
 * Source: ARCHITECTURE.md Tasks 6.3–6.7
 */

import { randomBytes } from '@noble/ciphers/utils.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import { appendAudit } from '../audit/service';
import { isCommerceWireCapability } from '../commerce/capability_names';
import { getPeerPqKey, isPeerPqPinned } from '../crypto/pqc_store';
import {
  evaluateServiceEgressBypass,
  type ProviderServiceResolver,
  type ServiceBypassDecision,
} from '../service/bypass';
import { providerWindow, setRequesterWindow } from '../service/windows';
import { deliverMessage, getWSDeliverFn, type SenderIdentity } from '../transport/delivery';
import { enqueueD2D, deriveIdempotencyKey } from '../transport/outbox';

import { sealMessage, type DinaMessage } from './envelope';
import { isValidV1Type, MsgTypeServiceQuery, MsgTypeServiceResponse } from './families';
import { checkEgressGates } from './gates';

export interface SendRequest {
  recipientDID: string;
  messageType: string;
  body: string;
  senderDID: string;
  senderPrivateKey: Uint8Array;
  recipientPublicKey: Uint8Array;
  /** Optional recipient X-Wing (1,216 B) public key for DPQ2 hybrid encryption. */
  recipientXWingPublicKey?: Uint8Array;
  /** Optional recipient X-Wing key generation (default 0). */
  recipientXWingKeyId?: number;
  /** Recipient's MsgBox endpoint (the `serviceEndpoint` from their DID doc's `#dina_messaging`). */
  endpoint: string;
  dataCategories?: string[];
  /**
   * AppView resolver used ONLY for `service.query` egress: when the
   * recipient is a published public-service DID, the contact gate is
   * bypassed. Leave `undefined` to skip the check (existing behaviour for
   * all non-service traffic; service.query without a resolver is still
   * gated by the contact check).
   */
  providerServiceResolver?: ProviderServiceResolver;
  /**
   * Drainer-only flag (issues.txt §1). When the retry worker re-delivers
   * a queued message it owns the outbox row's retry state itself, so a
   * failed attempt must NOT re-enqueue a fresh row. With this set the
   * failure paths skip the outbox enqueue and just report the outcome.
   */
  suppressEnqueue?: boolean;
  /** Stable logical id used by a durable facade for idempotent retries. */
  messageId?: string;
  /**
   * When this message was first sent (Unix ms), on a re-delivery. A
   * `service.query` or `service.response` keeps it, so its TTL runs from the
   * first send and the recipient can tell how old it is (TT-08).
   */
  createdTime?: number;
}

/**
 * Seconds a windowed service message has left, or null for any other message
 * or a body with no TTL. Only a re-delivery has less than its full TTL. The
 * commerce lane is not bound by its transport TTL (`isCommerceWireCapability`);
 * its queued rows keep the 24 h default.
 */
function serviceTtlLeftSeconds(req: SendRequest): number | null {
  if (req.messageType !== MsgTypeServiceQuery && req.messageType !== MsgTypeServiceResponse) {
    return null;
  }
  const ttl = serviceTtlSeconds(req.body);
  if (ttl === null) return null;
  return req.createdTime === undefined ? ttl : ttl - (Date.now() - req.createdTime) / 1000;
}

function serviceTtlSeconds(bodyJson: string): number | null {
  try {
    const body = JSON.parse(bodyJson) as { ttl_seconds?: unknown; capability?: unknown };
    if (typeof body.capability === 'string' && isCommerceWireCapability(body.capability)) {
      return null;
    }
    const ttl = body.ttl_seconds;
    return typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0 ? ttl : null;
  } catch {
    return null;
  }
}

/** A `commerce.trade` body's kind and document ('' / null otherwise) — what the contact gate's waiver binds to. */
function tradeOf(req: SendRequest): { kind: string; document: unknown } {
  // COMMITMENT_KERNEL §6 step 6: a run's fallback notice is order-bound like a
  // trade document; its waiver binds to the order it names.
  if (req.messageType === 'commitment.option') {
    try {
      const body = JSON.parse(req.body) as { kind?: unknown };
      // §15 step 12: the buyer's exit is order-bound the same way.
      return body.kind === 'fallback' || body.kind === 'exit'
        ? { kind: `option_${body.kind}`, document: body }
        : { kind: '', document: null };
    } catch {
      return { kind: '', document: null };
    }
  }
  if (req.messageType !== 'commerce.trade') return { kind: '', document: null };
  try {
    const body = JSON.parse(req.body) as { kind?: unknown; document?: unknown };
    return {
      kind: typeof body.kind === 'string' ? body.kind : '',
      document: body.document ?? null,
    };
  } catch {
    return { kind: '', document: null };
  }
}

export interface SendResult {
  /**
   * True when the message left this node (delivered, or buffered at the
   * relay) or sits in the durable outbox for retry. False when it was
   * refused, or lost: not delivered and not queued.
   */
  sent: boolean;
  messageId: string;
  delivered: boolean;
  buffered: boolean;
  queued: boolean;
  deniedAt?: string;
  error?: string;
}

/**
 * Send a D2D message through the full pipeline.
 *
 * Never throws — all errors are returned in the result.
 */
export async function sendD2D(req: SendRequest): Promise<SendResult> {
  const messageId =
    req.messageId !== undefined && /^d2d-[A-Za-z0-9._:-]{1,120}$/.test(req.messageId)
      ? req.messageId
      : `d2d-${bytesToHex(randomBytes(8))}`;

  // 0. V1 type enforcement — reject non-V1 message types before any further processing.
  // Matches Go's Gate 3 (V1MessageFamilies check in SendMessage).
  if (!isValidV1Type(req.messageType)) {
    return {
      sent: false,
      messageId,
      delivered: false,
      buffered: false,
      queued: false,
      deniedAt: 'type_enforcement',
      error: `Unknown message type "${req.messageType}". Valid V1 types: presence.signal, coordination.request/response, social.update, safety.alert, peerlens.vouch.request/response`,
    };
  }

  // A re-delivery past its TTL goes nowhere: the asker has given up (TT-08). The
  // drainer's own expiry covers rows queued since; this covers older rows, whose
  // expiry was the 24 h default.
  const ttlLeft = serviceTtlLeftSeconds(req);
  if (ttlLeft !== null && ttlLeft <= 0) {
    appendAudit(
      req.senderDID,
      'd2d_send_denied',
      req.recipientDID,
      `type=${req.messageType} id=${messageId} denied_at=ttl_expired`,
    );
    return {
      sent: false,
      messageId,
      delivered: false,
      buffered: false,
      queued: false,
      deniedAt: 'ttl_expired',
      error: 'past ttl_seconds',
    };
  }

  // 1a. Public-service bypass (service.query / service.response).
  //
  // `bypass` is null for non-service traffic. For service traffic:
  //   - `allow`: skip the contact gate (recipient is a registered public
  //     service OR we're replying with a pre-reserved provider window).
  //   - `deny`: short-circuit with the audit detail; the caller sees a
  //     denied SendResult and the contact gate never runs.
  const bypass = await evaluateServiceBypass(req);
  if (bypass !== null && bypass.kind === 'deny') {
    appendAudit(
      req.senderDID,
      'd2d_send_denied',
      req.recipientDID,
      `type=${req.messageType} denied_at=service_bypass reason=${bypass.reason}`,
    );
    return {
      sent: false,
      messageId,
      delivered: false,
      buffered: false,
      queued: false,
      deniedAt: 'service_bypass',
      error: bypass.detail,
    };
  }
  const serviceAllowBypass = bypass !== null && bypass.kind === 'allow';

  // 1b. For `service.response` egress we must reserve the provider window
  //     BEFORE sending; otherwise two concurrent responses would both pass.
  let providerReservation: ProviderReservation | null = null;
  if (
    req.messageType === MsgTypeServiceResponse &&
    serviceAllowBypass &&
    bypass !== null &&
    bypass.kind === 'allow'
  ) {
    const body = bypass.body as { query_id: string; capability: string };
    const reserved = providerWindow().reserve(req.recipientDID, body.query_id, body.capability);
    // TT-12: the window lives in memory, so a restart loses it. A drainer re-send
    // goes ahead without one: the row exists only because this response passed
    // the reservation on its first send, and its TTL is the row's own deadline.
    if (!reserved && req.suppressEnqueue !== true) {
      appendAudit(
        req.senderDID,
        'd2d_send_denied',
        req.recipientDID,
        `type=${req.messageType} denied_at=service_bypass reason=no_window`,
      );
      return {
        sent: false,
        messageId,
        delivered: false,
        buffered: false,
        queued: false,
        deniedAt: 'service_bypass',
        error: 'no provider window to reserve',
      };
    }
    if (reserved) {
      providerReservation = {
        peerDID: req.recipientDID,
        queryID: body.query_id,
        capability: body.capability,
      };
    }
  }

  // 2. Egress 4-gate check (skipped when the service bypass allowed the send).
  if (!serviceAllowBypass) {
    const trade = tradeOf(req);
    const gateResult = checkEgressGates(
      req.recipientDID,
      req.messageType,
      req.dataCategories ?? [],
      trade.kind,
      trade.document,
    );

    if (!gateResult.allowed) {
      appendAudit(
        req.senderDID,
        'd2d_send_denied',
        req.recipientDID,
        `type=${req.messageType} denied_at=${gateResult.deniedAt}`,
      );
      return {
        sent: false,
        messageId,
        delivered: false,
        buffered: false,
        queued: false,
        deniedAt: gateResult.deniedAt,
      };
    }
  }

  // 1c. For `service.query` egress we open the requester-side window so
  //     that the eventual `service.response` is authorised on ingress.
  if (
    req.messageType === MsgTypeServiceQuery &&
    serviceAllowBypass &&
    bypass !== null &&
    bypass.kind === 'allow'
  ) {
    const body = bypass.body as { query_id: string; capability: string; ttl_seconds: number };
    // A re-send opens the window for what is left of the TTL, never a full one.
    setRequesterWindow(
      req.recipientDID,
      body.query_id,
      body.capability,
      ttlLeft === null ? body.ttl_seconds : Math.ceil(ttlLeft),
    );
  }

  // 2. Build message
  const message: DinaMessage = {
    id: messageId,
    type: req.messageType,
    from: req.senderDID,
    to: req.recipientDID,
    created_time: ttlLeft !== null && req.createdTime !== undefined ? req.createdTime : Date.now(),
    body: req.body,
  };

  // 3 + 4 + 5. Sign + seal + deliver — all inside the single try so a
  // crypto / encoding failure takes the same never-throws path as a
  // network failure (review #1). Previously `sealMessage` ran OUTSIDE
  // the try, so a bad recipient pubkey or encoding error threw past
  // the caller's "never throws" contract AND left the requester /
  // provider window reservation in place with no release.
  let payloadBytes: Uint8Array;
  try {
    const cachedPeerPq = getPeerPqKey(req.recipientDID);
    const recipientPqc =
      req.recipientXWingPublicKey !== undefined
        ? { publicKey: req.recipientXWingPublicKey, keyId: req.recipientXWingKeyId ?? 0 }
        : cachedPeerPq !== null
          ? { publicKey: cachedPeerPq.publicKey, keyId: cachedPeerPq.keyId }
          : null;

    // Anti-downgrade (PQC-I6): never silently drop to v1 for a PQ-pinned peer.
    if (recipientPqc === null && isPeerPqPinned(req.recipientDID)) {
      releaseProviderReservation(providerReservation);
      appendAudit(
        req.senderDID,
        'pq_downgrade_rejected',
        req.recipientDID,
        `type=${req.messageType} id=${messageId} direction=outbound`,
      );
      return {
        sent: false,
        messageId,
        delivered: false,
        buffered: false,
        queued: false,
        deniedAt: 'pq_downgrade_rejected',
        error: 'Recipient is PQ-pinned but no X-Wing public key is available',
      };
    }

    const payload = sealMessage(
      message,
      req.senderPrivateKey,
      req.recipientPublicKey,
      recipientPqc,
    );
    payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  } catch (err) {
    // Seal / encoding failed: release any reservation we opened above,
    // then return a denied result (nothing to queue — we can't even
    // ship the bytes downstream).
    releaseProviderReservation(providerReservation);
    appendAudit(
      req.senderDID,
      'd2d_send_denied',
      req.recipientDID,
      `type=${req.messageType} denied_at=seal_failed error=${err instanceof Error ? err.message : 'unknown'}`,
    );
    return {
      sent: false,
      messageId,
      delivered: false,
      buffered: false,
      queued: false,
      deniedAt: 'seal_failed',
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // 5. Deliver
  try {
    const senderIdentity: SenderIdentity = {
      did: req.senderDID,
      privateKey: req.senderPrivateKey,
    };
    // WS-first delivery (issue #14). When the home node holds an
    // authenticated WebSocket to MsgBox, push the envelope down that
    // connection — it avoids a fresh TLS handshake per message and
    // reuses the long-lived signed session. `sendD2DViaWS` takes
    // plaintext + recipient pub (it seals + signs internally, matching
    // the format POST /forward would have produced). On WS failure
    // (session down / backpressure) we fall through to the HTTP
    // `/forward` path in `deliverMessage`.
    const wsDeliverFn = getWSDeliverFn();
    if (
      wsDeliverFn !== null &&
      wsDeliverFn(
        req.recipientDID,
        req.recipientPublicKey,
        message as unknown as Record<string, unknown>,
      )
    ) {
      appendAudit(
        req.senderDID,
        'd2d_send',
        req.recipientDID,
        `type=${req.messageType} id=${messageId} delivered=true via=ws`,
      );
      commitProviderReservation(providerReservation);
      return {
        sent: true,
        messageId,
        delivered: true,
        buffered: false,
        queued: false,
      };
    }
    const delivery = await deliverMessage(
      req.recipientDID,
      payloadBytes,
      req.endpoint,
      senderIdentity,
    );

    // 7. Audit
    appendAudit(
      req.senderDID,
      'd2d_send',
      req.recipientDID,
      `type=${req.messageType} id=${messageId} delivered=${delivery.delivered}`,
    );

    if (delivery.delivered || delivery.buffered) {
      commitProviderReservation(providerReservation);
      return {
        sent: true,
        messageId,
        delivered: delivery.delivered,
        buffered: delivery.buffered,
        queued: false,
      };
    }

    // Delivery failed but didn't throw — queue for retry.
    releaseProviderReservation(providerReservation);
    if (req.suppressEnqueue) {
      // Drainer re-delivery: the outbox row already exists and the
      // worker owns its retry state. Report the failure, don't re-queue.
      appendAudit(
        req.senderDID,
        'd2d_redeliver_failed',
        req.recipientDID,
        `type=${req.messageType} id=${messageId} error=${delivery.error ?? 'delivery_failed'}`,
      );
      return {
        sent: false,
        messageId,
        delivered: false,
        buffered: false,
        queued: false,
        error: delivery.error ?? 'delivery_failed',
      };
    }
    const queueResult = tryEnqueue(req, messageId);
    const deliveryErrorMsg = delivery.error ?? 'delivery_failed';
    appendAudit(
      req.senderDID,
      'd2d_send_queued',
      req.recipientDID,
      `type=${req.messageType} id=${messageId} error=${deliveryErrorMsg} queued=${queueResult.queued}${queueResult.queued ? '' : ' queue_error=' + (queueResult.error ?? 'unknown')}`,
    );
    if (!queueResult.queued) {
      // Outbox full / write error: do NOT lie about queued status. The
      // caller needs to know the message was lost (review #2).
      return {
        sent: false,
        messageId,
        delivered: false,
        buffered: false,
        queued: false,
        error: `${deliveryErrorMsg}; queue_failed: ${queueResult.error ?? 'unknown'}`,
      };
    }
    return {
      sent: true,
      messageId,
      delivered: false,
      buffered: false,
      queued: true,
      error: delivery.error,
    };
  } catch (err) {
    // 6. Network failure → queue in outbox
    releaseProviderReservation(providerReservation);
    const errMsg = err instanceof Error ? err.message : String(err);
    if (req.suppressEnqueue) {
      appendAudit(
        req.senderDID,
        'd2d_redeliver_failed',
        req.recipientDID,
        `type=${req.messageType} id=${messageId} error=${errMsg}`,
      );
      return {
        sent: false,
        messageId,
        delivered: false,
        buffered: false,
        queued: false,
        error: errMsg,
      };
    }
    const queueResult = tryEnqueue(req, messageId);
    appendAudit(
      req.senderDID,
      'd2d_send_queued',
      req.recipientDID,
      `type=${req.messageType} id=${messageId} error=${errMsg} queued=${queueResult.queued}${queueResult.queued ? '' : ' queue_error=' + (queueResult.error ?? 'unknown')}`,
    );

    if (!queueResult.queued) {
      return {
        sent: false,
        messageId,
        delivered: false,
        buffered: false,
        queued: false,
        error: `${errMsg}; queue_failed: ${queueResult.error ?? 'unknown'}`,
      };
    }
    return {
      sent: true,
      messageId,
      delivered: false,
      buffered: false,
      queued: true,
      error: errMsg,
    };
  }
}

/**
 * Attempt to enqueue a message in the outbox. Never throws — returns
 * the actual outcome so the send path can propagate "queue full" as a
 * real failure instead of silently reporting `queued: true` (review
 * #2: both failure branches used to swallow `enqueueMessage` errors).
 */
function tryEnqueue(
  req: SendRequest,
  messageId: string,
): { queued: true } | { queued: false; error: string } {
  try {
    // Persist the SEMANTIC message (type + JSON body), not the sealed
    // bytes: the drainer re-resolves the recipient key + endpoint and
    // re-seals at retry time (issues.txt §1). The idempotency key
    // collapses a double-enqueue of the same logical message to one row.
    const ttl = serviceTtlLeftSeconds(req);
    enqueueD2D({
      id: messageId,
      targetDID: req.recipientDID,
      messageType: req.messageType,
      bodyJson: req.body,
      idempotencyKey: deriveIdempotencyKey(req.messageType, req.recipientDID, req.body, messageId),
      // A query or response is worth sending only within its own TTL (TT-08).
      ...(ttl !== null ? { ttlMs: Math.ceil(ttl * 1000) } : {}),
    });
    return { queued: true };
  } catch (err) {
    return {
      queued: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Narrow type for the `(peerDID, queryID, capability)` triple carried through the send pipeline. */
interface ProviderReservation {
  peerDID: string;
  queryID: string;
  capability: string;
}

/** Commit a provider-window reservation on successful delivery. No-op when unset. */
function commitProviderReservation(r: ProviderReservation | null): void {
  if (r === null) return;
  // Consume the one-shot authorisation exactly when we succeed.
  providerWindow().commit(r.peerDID, r.queryID, r.capability);
}

/** Release a provider-window reservation on any failure so a retry can re-reserve. */
function releaseProviderReservation(r: ProviderReservation | null): void {
  if (r === null) return;
  // Release (not commit) so the entry stays live for a retry / parallel
  // response. If we committed here, the next attempt would see no window.
  providerWindow().release(r.peerDID, r.queryID, r.capability);
}

/**
 * Run the service-bypass decision layer for service.* message types.
 *
 * Returns `null` for:
 *   - Non-service traffic (existing gate logic applies).
 *   - `service.query` without a resolver: absence of the resolver means the
 *     caller hasn't asked for public-service bypass, so the normal contact
 *     gate handles it. This prevents a missing-resolver footgun from
 *     silently bypassing the contact check.
 *
 * For `service.response` the bypass runs unconditionally — the authorisation
 * comes from the provider window, not from AppView.
 */
async function evaluateServiceBypass(req: SendRequest): Promise<ServiceBypassDecision | null> {
  if (req.messageType === MsgTypeServiceQuery) {
    if (req.providerServiceResolver === undefined) return null;
    const decision = await evaluateServiceEgressBypass(
      req.messageType,
      req.recipientDID,
      req.body,
      req.providerServiceResolver,
    );
    return decision.kind === 'not-service' ? null : decision;
  }
  if (req.messageType === MsgTypeServiceResponse) {
    const decision = await evaluateServiceEgressBypass(req.messageType, req.recipientDID, req.body);
    return decision.kind === 'not-service' ? null : decision;
  }
  return null;
}
