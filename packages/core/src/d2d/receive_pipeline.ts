/**
 * D2D receive pipeline — orchestrate the full inbound message flow.
 *
 * Pipeline:
 *   1. Unseal NaCl-encrypted payload → plaintext DinaMessage JSON
 *   2. Verify Ed25519 signature against sender's verification keys
 *   3. Trust evaluation: blocked → drop, unknown → quarantine, known → proceed
 *   4. Scenario policy: check message type against per-contact deny list
 *   5. Stage to vault (map message type → vault item type) or quarantine
 *   6. Audit log the receive
 *
 * Source: ARCHITECTURE.md Tasks 6.8–6.12
 */

import { sha256 } from '@noble/hashes/sha2.js';
import { base64 } from '@scure/base';

import {
  PQC_D2D_SIG_CONTEXT,
  buildD2dPqSigningInput,
  parseServiceListingUri,
  validateServiceOfferBody,
  validateServiceGrantRequestBody,
  validateTalkMessageBody,
  type ServiceOfferBody,
  type ServiceGrantRequestBody,
  type ServiceResponseBody,
} from '@dina/protocol';

import { appendAudit, sanitizeAuditDetail } from '../audit/service';
import { applyInboundBuyerResponse } from '../commerce/buyer_response';
import { isCommerceCapability, isCommerceWireCapability } from '../commerce/capability_names';
import { getInviteService } from '../commerce/invite_compose';
import { getCommerceRuntime } from '../commerce/runtime';
import { handleConsentMessage } from '../commitment/evidence_handler';
import { handleOptionMessage } from '../commitment/option_handler';
import { getServiceOfferRepository } from '../contacts/service_offers_repository';
import {
  admitBooked,
  getBookingStore,
  reconcileBookingReminders,
} from '../coordination/group_booking';
import { PqcDowngradeError, verifyMlDsa65 } from '../crypto/pqc';
import { getPeerPqSigningKey, isPeerPqPinned } from '../crypto/pqc_store';
import { getNodeDID } from '../pairing/ceremony';
import {
  evaluateServiceIngressBypass,
  type ServiceBypassDecision,
  type LocalCapabilityChecker,
  type RequesterWindowView,
} from '../service/bypass';
import { recordProviderOutcome } from '../service/provider_outcomes';
import { isCapabilityConfigured, isKnownOnlyCapabilityConfigured } from '../service/service_config';
import { getServiceGrantRepository } from '../service/service_grant_repository';
import { requesterWindow, setProviderWindow } from '../service/windows';
import { answerWithStandingReply } from '../standing/standing_replies';
import {
  isPastTtl,
  isReplayedMessage,
  isStaleMessage,
  recordMessageId,
} from '../transport/adversarial';
import { oneLine } from '../util/one_line';
import { WorkflowConflictError } from '../workflow/repository';
import { getWorkflowService } from '../workflow/service';

import { buildMessage, unsealMessage, type D2DPayload, type DinaMessage } from './envelope';
import {
  alwaysPasses,
  isValidV1Type,
  validateMessageBody,
  MsgTypeServiceQuery,
  MsgTypeServiceResponse,
  MsgTypeServiceOffer,
  MsgTypeServiceGrantRequest,
  MsgTypeCommerceTrade,
  MsgTypeCommerceInvite,
  MsgTypeCoordinationBooked,
  MsgTypeCommitmentOption,
  MsgTypeCommitmentConsent,
  MsgTypeTalkMessageV1,
} from './families';
import { checkScenarioGate } from './gates';
import { handleServiceGrantRequest } from './grant_request_handler';
import { quarantineMessage } from './quarantine';
import { receiveAndStage } from './receive';
import { emitServiceOfferReceived } from './service_offer_events';
import { verifyMessage } from './signature';
import { applyInboundTradeDocumentVia, isTradeCounterparty } from './trade_ingress_seam';

export type ReceivePipelineAction = 'staged' | 'quarantined' | 'dropped' | 'ephemeral' | 'bypassed';

export interface ReceivePipelineResult {
  action: ReceivePipelineAction;
  messageId?: string;
  messageType?: string;
  senderDID?: string;
  signatureValid: boolean;
  stagingId?: string;
  quarantineId?: string;
  /**
   * Populated when `action === 'bypassed'`. The parsed, validated body —
   * caller (Brain D2D dispatcher) can route directly without re-parsing.
   */
  bypassedBody?: unknown;
  /**
   * Populated when `action === 'staged'` — the raw verified message
   * body string. The pipeline already wrote it into staging; exposing
   * it here saves callers a vault read when they want to fan the
   * same bytes out to a live UI surface (e.g. the chat thread for
   * coordination.request / coordination.response) without racing
   * against async persistence.
   */
  stagedBody?: string;
  /**
   * The sender's `created_time` from the verified DinaMessage envelope
   * (Unix milliseconds). Receivers use this for chronological ordering
   * in the chat thread instead of receive-time, so a multi-message
   * burst that arrives via MsgBox replay-on-reconnect renders in the
   * order the sender intended. Receive-time still sorts within the
   * same sender-clock millisecond. MT-19-I2.
   */
  senderCreatedTime?: number;
  reason: string;
  /**
   * Set when `holdBypassReplayKey` kept the replay key back. The caller runs it
   * once its dispatcher has had the message.
   */
  commitReplay?: () => void;
}

/** Optional overrides for tests and dependency injection. */
export interface ReceivePipelineOptions {
  /** Defaults to the live `isCapabilityConfigured` from service_config. */
  isCapabilityConfigured?: LocalCapabilityChecker;
  /**
   * The DID the TRANSPORT authenticated for this message — i.e. the MsgBox
   * envelope's `from_did`, the same DID against which `senderVerificationKeys`
   * and `senderTrust` were resolved. EVERY transport-facing caller MUST pass
   * this (the production `handleInboundD2D` does). When set, the pipeline
   * enforces `message.from === authenticatedFromDID` after signature
   * verification: the signature alone only proves "the owner of the verified
   * key signed these bytes", NOT that the sealed inner `from` matches the
   * authenticated peer — without this binding an attacker could sign with
   * their OWN key while claiming a trusted peer's DID in `from` and inherit
   * that peer's trust level + vault attribution. Mirrors the RPC path's
   * identity binding in relay/msgbox_handlers.ts. Pure-pipeline unit tests
   * omit it (there is no transport envelope to bind to).
   */
  authenticatedFromDID?: string;
  /**
   * The DID the TRANSPORT authenticated as the DELIVERY RECIPIENT — i.e. the
   * MsgBox envelope's `to_did` (the relay routed this frame to us). This is the
   * ONLY trustworthy "who is this addressed to" signal: the inner
   * `message.to` lives inside the sender-signed body and is entirely
   * sender-chosen, so it must NEVER be used as an authorization authority.
   * Used for the `service.query` chosen-listing bind (service_uri authority
   * must equal this) and the inner-recipient consistency check. EVERY
   * transport-facing caller MUST pass it (production `handleInboundD2D` passes
   * `env.to_did`). Omitted ⇒ those binds are skipped (pure-pipeline unit tests
   * with no transport envelope), mirroring `authenticatedFromDID`.
   */
  authenticatedToDID?: string;
  /**
   * Service traffic is taken in by the caller's dispatcher, so its durable home
   * comes after this function returns. With this set, the replay key of such a
   * message waits for `commitReplay`: a crash in the dispatcher then leaves the
   * relay's resend able to run, and the dispatcher dedups on the query id.
   */
  holdBypassReplayKey?: boolean;
}

/** Replay keys waiting on a dispatcher, so a second copy cannot run alongside. */
const replayKeysOnHold = new Set<string>();

/**
 * How far a sender's clock may lag before a `service.query` counts as past its
 * own TTL. Generous, because a false refusal costs a query its owner asked for.
 */
const QUERY_TTL_SLACK_SECONDS = 120;

/**
 * Process an incoming D2D payload through the full receive pipeline.
 *
 * @param payload — the sealed D2D payload { c: base64, s: hex }
 * @param recipientPub — recipient's Ed25519 public key
 * @param recipientPriv — recipient's Ed25519 private key
 * @param senderVerificationKeys — sender's verification public keys (from DID doc)
 * @param senderTrust — sender's trust level (from contact directory)
 */
export function receiveD2D(
  payload: D2DPayload,
  recipientPub: Uint8Array,
  recipientPriv: Uint8Array,
  senderVerificationKeys: Uint8Array[],
  senderTrust: string,
  options: ReceivePipelineOptions = {},
): ReceivePipelineResult {
  // 1. Unseal (auto-detect DPQ2 vs v1 NaCl; enforce anti-downgrade for PQ-pinned senders)
  let message;
  let signatureHex: string;
  let ciphertextBytes: Uint8Array;
  let pqSignatureB64: string | undefined;
  let pqSigKeyId: number | undefined;
  try {
    const senderPinned =
      options.authenticatedFromDID !== undefined && options.authenticatedFromDID !== ''
        ? isPeerPqPinned(options.authenticatedFromDID)
        : false;
    const unsealed = unsealMessage(payload, recipientPub, recipientPriv, {
      pqPinned: senderPinned,
    });
    message = unsealed.message;
    signatureHex = unsealed.signatureHex;
    ciphertextBytes = unsealed.ciphertextBytes;
    pqSignatureB64 = unsealed.pqSignatureB64;
    pqSigKeyId = unsealed.pqSigKeyId;
  } catch (err) {
    if (err instanceof PqcDowngradeError && options.authenticatedFromDID) {
      appendAudit(
        options.authenticatedFromDID,
        'pq_downgrade_rejected',
        options.authenticatedToDID ?? 'self',
        'direction=inbound_d2d',
      );
    }
    return {
      action: 'dropped',
      signatureValid: false,
      reason: `Unseal failed: ${err instanceof Error ? err.message : 'unknown'}`,
    };
  }

  // 2. Verify classical Ed25519 signature
  const signatureValid = verifyMessage(message, signatureHex, senderVerificationKeys);
  if (!signatureValid) {
    appendAudit(message.from, 'd2d_recv_bad_sig', message.to, `id=${message.id}`);
    return {
      action: 'dropped',
      messageId: message.id,
      messageType: message.type,
      senderDID: message.from,
      signatureValid: false,
      reason: 'Signature verification failed',
    };
  }

  // 2a. Phase 2 hybrid ML-DSA-65 signature verification (PQC-I1 & PQC-I6).
  //     When the transport-authenticated sender has a pinned ML-DSA-65 signing
  //     key, `s_pq` MUST be present and MUST verify over
  //     `SHA-256(canonicalJson) || SHA-256(ciphertextBytes)`.
  const sigPeerDid = options.authenticatedFromDID ?? message.from;
  const peerPqSig = sigPeerDid ? getPeerPqSigningKey(sigPeerDid) : null;
  if (peerPqSig !== null && peerPqSig.pqPinned) {
    if (typeof pqSignatureB64 !== 'string' || pqSignatureB64.trim() === '') {
      appendAudit(sigPeerDid, 'pq_sig_downgrade_rejected', message.to, `id=${message.id}`);
      return {
        action: 'dropped',
        messageId: message.id,
        messageType: message.type,
        senderDID: message.from,
        signatureValid: false,
        reason: 'Hybrid PQ signature (s_pq) required for PQ-signing-pinned sender',
      };
    }
    let pqSigOk = false;
    try {
      const pqSigBytes = base64.decode(pqSignatureB64.trim());
      const canonicalBytes = new TextEncoder().encode(buildMessage(message));
      const digestPair = buildD2dPqSigningInput(sha256(canonicalBytes), sha256(ciphertextBytes));
      const candidateKeys: Uint8Array[] = [];
      if (pqSigKeyId !== undefined && pqSigKeyId === peerPqSig.keyId) {
        candidateKeys.push(peerPqSig.publicKey);
      } else if (pqSigKeyId !== undefined && peerPqSig.previousKeys[pqSigKeyId] !== undefined) {
        candidateKeys.push(peerPqSig.previousKeys[pqSigKeyId]);
      } else {
        candidateKeys.push(peerPqSig.publicKey, ...Object.values(peerPqSig.previousKeys));
      }
      pqSigOk = candidateKeys.some((pk) =>
        verifyMlDsa65(pqSigBytes, digestPair, pk, PQC_D2D_SIG_CONTEXT),
      );
    } catch {
      pqSigOk = false;
    }
    if (!pqSigOk) {
      appendAudit(sigPeerDid, 'd2d_recv_bad_pq_sig', message.to, `id=${message.id}`);
      return {
        action: 'dropped',
        messageId: message.id,
        messageType: message.type,
        senderDID: message.from,
        signatureValid: false,
        reason: 'Hybrid ML-DSA-65 signature verification failed',
      };
    }
  }

  // 2b. Sender binding (transport authenticity). A valid signature only
  // proves the owner of `senderVerificationKeys` signed these bytes — it does
  // NOT prove the sealed inner `message.from` is the DID the transport
  // authenticated. The keys + trust were resolved from the envelope's
  // `from_did`, so require the inner `from` to equal it; otherwise an attacker
  // could sign with their OWN key while putting a trusted peer's DID in `from`
  // and inherit that peer's trust + vault attribution (origin_did/sender_did).
  // Drop + audit on mismatch, before the replay cache is touched. Mirrors the
  // RPC path's binding check in relay/msgbox_handlers.ts.
  const authedFrom = options.authenticatedFromDID;
  if (authedFrom !== undefined && authedFrom !== '' && message.from !== authedFrom) {
    appendAudit(
      authedFrom,
      'd2d_recv_sender_mismatch',
      message.to,
      `claimed_from=${message.from} id=${message.id}`,
    );
    return {
      action: 'dropped',
      messageId: message.id,
      messageType: message.type,
      senderDID: message.from,
      signatureValid: true,
      reason: 'Inner sender does not match the authenticated transport DID',
    };
  }

  // 3. Replay detection (SEC-HIGH-08) — reject already-seen message IDs.
  // Uses sender DID + message ID as the cache key to prevent cross-sender
  // ID collisions. Must come AFTER signature verification to prevent
  // unauthenticated messages from polluting the cache.
  // A message older than the replay window is refused too: the seen-key
  // store forgets keys after it, so an old message cannot be told apart
  // from a replay (it also caps what a restart could let through).
  if (isStaleMessage(message.created_time)) {
    appendAudit(message.from, 'd2d_recv_stale', message.to, `id=${message.id}`);
    return {
      action: 'dropped',
      messageId: message.id,
      messageType: message.type,
      senderDID: message.from,
      signatureValid: true,
      reason: 'Message older than the replay window',
    };
  }
  const replayKey = `${message.from}|${message.id}`;
  if (isReplayedMessage(replayKey) || replayKeysOnHold.has(replayKey)) {
    appendAudit(message.from, 'd2d_recv_replay', message.to, `id=${message.id}`);
    return {
      action: 'dropped',
      messageId: message.id,
      messageType: message.type,
      senderDID: message.from,
      signatureValid: true,
      reason: 'Replayed message (already processed)',
    };
  }

  // The key is recorded only AFTER the message has a home (TT-03). A throw below
  // (a staging or quarantine write that failed) leaves no key, so the relay's
  // next copy can land. A crash after the home and before the key lands that
  // copy on the same staging row or quarantine id, which dedup it.
  const result = admitVerifiedMessage(message, signatureHex, senderTrust, options);
  if (
    options.holdBypassReplayKey === true &&
    result.action === 'bypassed' &&
    result.bypassedBody !== undefined
  ) {
    replayKeysOnHold.add(replayKey);
    return {
      ...result,
      commitReplay: () => {
        replayKeysOnHold.delete(replayKey);
        recordMessageId(replayKey, message.created_time);
      },
    };
  }
  recordMessageId(replayKey, message.created_time);
  return result;
}

/** Everything after the replay check: decide what this verified message is, and store it. */
function admitVerifiedMessage(
  message: DinaMessage,
  signatureHex: string,
  senderTrust: string,
  options: ReceivePipelineOptions,
): ReceivePipelineResult {
  // 4. V1 type enforcement — silently drop non-V1 message types.
  // Matches Go's ProcessInbound which rejects non-V1 types (benign drop —
  // still returns 202 to prevent sender fingerprinting). Audit logged.
  if (!isValidV1Type(message.type)) {
    appendAudit(message.from, 'd2d_recv_type_rejected', message.to, `type=${message.type}`);
    return {
      action: 'dropped',
      messageId: message.id,
      messageType: message.type,
      senderDID: message.from,
      signatureValid: true,
      reason: `Non-V1 message type "${message.type}" rejected`,
    };
  }

  // 5. Body size validation — reject oversized message bodies after decryption.
  // Matches Go's ValidateBody() in ProcessInbound (256 KB max).
  const bodyValidationError = validateMessageBody(message.body);
  if (bodyValidationError) {
    appendAudit(message.from, 'd2d_recv_body_oversized', message.to, `id=${message.id}`);
    return {
      action: 'dropped',
      messageId: message.id,
      messageType: message.type,
      senderDID: message.from,
      signatureValid: true,
      reason: bodyValidationError,
    };
  }

  if (message.type === MsgTypeTalkMessageV1) {
    let parsedTalk: unknown;
    try {
      parsedTalk = JSON.parse(message.body);
    } catch {
      return {
        action: 'dropped',
        messageId: message.id,
        messageType: message.type,
        senderDID: message.from,
        signatureValid: true,
        reason: 'talk.message.v1 body must be valid JSON',
      };
    }
    const talkError = validateTalkMessageBody(parsedTalk);
    if (talkError !== null) {
      appendAudit(message.from, 'd2d_recv_talk_invalid', message.to, `id=${message.id}`);
      return {
        action: 'dropped',
        messageId: message.id,
        messageType: message.type,
        senderDID: message.from,
        signatureValid: true,
        reason: talkError,
      };
    }
  }

  // 5b. Pre-gate: blocked sender is ALWAYS dropped, even for service.* traffic.
  //     Service bypass must never resurrect a blocked sender.
  if (senderTrust === 'blocked') {
    appendAudit(
      message.from,
      'd2d_recv_blocked',
      message.to,
      `type=${message.type} id=${message.id}`,
    );
    return {
      action: 'dropped',
      messageId: message.id,
      messageType: message.type,
      senderDID: message.from,
      signatureValid: true,
      reason: 'Sender is blocked',
    };
  }

  // 5c. Public-service ingress bypass (service.query / service.response).
  //
  // Service traffic bypasses the contacts-only gate under these conditions:
  //   - service.query:    we publish the requested capability locally
  //   - service.response: we have an open requester window for the triple
  //
  // A denied bypass logs the reason and drops the message — the contact gate
  // is NEVER consulted as a fallback because the decision layer has already
  // validated the body and semantics; falling through would produce the
  // same drop with less specific audit.
  if (message.type === MsgTypeServiceQuery || message.type === MsgTypeServiceResponse) {
    const capabilityChecker = options.isCapabilityConfigured ?? isCapabilityConfigured;
    // SECURITY (the chosen-listing bind authority): use the TRANSPORT-
    // authenticated delivery recipient — the MsgBox envelope's `to_did`,
    // threaded in as `authenticatedToDID` — NOT the inner `message.to`. The
    // inner `to` lives in the sender-signed body and is entirely sender-chosen,
    // so binding `service_uri` to it is no bind at all: an attacker delivers an
    // envelope to US but sets inner `to` == `service_uri.did` (their own DID)
    // and it would pass (confused deputy). When `authenticatedToDID` is omitted
    // (pure-pipeline unit tests with no transport envelope) the binds below are
    // skipped, mirroring `authenticatedFromDID`.
    const authedTo = options.authenticatedToDID;

    // Inner-recipient consistency (service.query): an envelope the relay
    // delivered to US must carry an inner message addressed to exactly US —
    // a single recipient equal to `authedTo`. An inner `to` naming a different
    // (or additional) DID is a routing/spoof attempt → drop. Only enforced when
    // we actually know the authenticated delivery target.
    if (message.type === MsgTypeServiceQuery && authedTo !== undefined) {
      const innerTo = Array.isArray(message.to) ? message.to : [message.to];
      if (innerTo.length !== 1 || innerTo[0] !== authedTo) {
        appendAudit(
          message.from,
          'd2d_recv_service_denied',
          authedTo,
          `type=${message.type} reason=inner_to_mismatch id=${message.id}`,
        );
        return {
          action: 'dropped',
          messageId: message.id,
          messageType: message.type,
          senderDID: message.from,
          signatureValid: true,
          reason: `service.query inner recipient does not match authenticated delivery DID ${authedTo}`,
        };
      }
    }

    const bypass = evaluateServiceIngressBypass(message.type, message.from, message.body, {
      isCapabilityConfigured: capabilityChecker,
      // P1.2: durable-backed requester window. The in-memory window is the
      // fast path; on a miss (e.g. Core restarted between query and
      // response) `peek` falls back to the durable `service_query`
      // workflow task, so a legitimate response isn't denied just because
      // the process bounced. See `durableRequesterWindow`.
      requester: durableRequesterWindow(),
      // Bind a service.query's chosen listing to the AUTHENTICATED delivery
      // recipient — a direct peer must not send service_uri: at://<otherdid>/…
      // and have it pass. Same authority bind as the Core HTTP route's to_did.
      recipientDID: authedTo,
      // known_only path: detect a live known_only listing offering the cap, then
      // gate execution on a valid GRANT for the authenticated caller. `fromDID`
      // (message.from) is already bound === authenticatedFromDID above, so it IS
      // the transport-authenticated grantee identity (never an inner-body claim).
      knownOnlyCapabilityConfigured: isKnownOnlyCapabilityConfigured,
      isGrantAuthorized: (args) =>
        getServiceGrantRepository()?.isAuthorized({
          ...args,
          nowSec: Math.floor(Date.now() / 1000),
        }) ?? false,
    });
    return applyServiceIngressDecision(message.type, message, bypass, signatureHex);
  }

  // commerce.invite — one §8 ceremony message. NOT contact-gated: a
  // redemption arrives from a not-yet-contact by definition, and the
  // single-use nonce inside each document — checked against this node's
  // own retained exchange — is the admission credential (the pairing-code
  // pattern). Unknown nonce, wrong sender, wrong predecessor digest all
  // refuse inside the service; here only the shape is read.
  if (message.type === MsgTypeCommerceInvite) {
    const inviteService = getInviteService();
    if (inviteService === null) {
      return {
        action: 'dropped',
        messageId: message.id,
        messageType: message.type,
        senderDID: message.from,
        signatureValid: true,
        reason: 'commerce.invite unavailable: no invite service composed',
      };
    }
    let parsedInvite: unknown;
    try {
      parsedInvite = JSON.parse(message.body);
    } catch {
      parsedInvite = null;
    }
    const inviteBody = parsedInvite as { kind?: unknown; document?: unknown } | null;
    const inviteArgs = { senderDid: message.from, body: inviteBody?.document };
    const settle = async (): Promise<{ ok: boolean; refusal?: string }> => {
      switch (inviteBody?.kind) {
        case 'offer':
          // §8's COLD leg: a stranger's offer, held for a consent card —
          // never auto-redeemed. Policy, catalog-consent and throttles
          // all live in the service.
          return inviteService.applyInboundColdOffer(inviteArgs);
        case 'redemption':
          return inviteService.applyInboundRedemption(inviteArgs);
        case 'confirmation':
          return inviteService.applyInboundConfirmation(inviteArgs);
        case 'activation_ack':
          return inviteService.applyInboundActivationAck(inviteArgs);
        case 'ack_receipt':
          return inviteService.applyInboundAckReceipt(inviteArgs);
        case 'revocation':
          return inviteService.applyInboundRevocation(inviteArgs);
        default:
          return { ok: false, refusal: 'unknown invite message kind' };
      }
    };
    // The handlers are async only for their REPLY sends; settling them
    // inline keeps ingress ordered, and a reply that cannot leave is the
    // sweep's problem, not this message's.
    void settle()
      .then((outcome) => {
        appendAudit(
          message.from,
          outcome.ok ? 'd2d_recv_invite_applied' : 'd2d_recv_invite_refused',
          message.to,
          `kind=${String(inviteBody?.kind ?? '')} id=${message.id}` +
            (outcome.ok ? '' : ` refusal=${sanitizeAuditDetail(outcome.refusal ?? '', 96)}`),
        );
      })
      .catch((err: unknown) => {
        appendAudit(
          message.from,
          'd2d_recv_invite_refused',
          message.to,
          `kind=${String(inviteBody?.kind ?? '')} id=${message.id} error=${sanitizeAuditDetail(err instanceof Error ? err.message : String(err), 96)}`,
        );
      });
    return {
      action: 'bypassed',
      messageId: message.id,
      messageType: message.type,
      senderDID: message.from,
      signatureValid: true,
      reason: 'commerce.invite handed to the invite service',
    };
  }

  // §8's activation-proof rule: ANY authenticated inbound envelope from a
  // counterparty counts as proof the counterparty is alive and active.
  // Inert without a composed invite service; O(rows awaiting proof) ≈ 0.
  getInviteService()?.noteAuthenticatedInbound(message.from);

  // Determine if sender is an explicit contact with a positive trust level.
  // 'unknown' and '' mean "not a known contact" → quarantine.
  // Only explicit trust levels (verified, trusted, contact_ring1, etc.) proceed.
  // Fix: Codex #15 — 'unknown' was incorrectly treated as contact-equivalent.
  const CONTACT_TRUST_LEVELS = new Set([
    'verified',
    'trusted',
    'contact_ring1',
    'contact_ring2',
    'self',
  ]);
  const isContact = CONTACT_TRUST_LEVELS.has(senderTrust);

  // 6. Trust evaluation + 7. Scenario policy
  // Check scenario policy for known (non-blocked) senders
  if (isContact) {
    if (!alwaysPasses(message.type) && !checkScenarioGate(message.from, message.type)) {
      appendAudit(message.from, 'd2d_recv_scenario_denied', message.to, `type=${message.type}`);
      return {
        action: 'dropped',
        messageId: message.id,
        messageType: message.type,
        senderDID: message.from,
        signatureValid: true,
        reason: `Scenario policy denied message type "${message.type}"`,
      };
    }
  }

  // 7b. service.offer — a provider sharing a known_only listing directly.
  // Accepted ONLY from an established contact (known_only = "people I'm
  // connected to"), and only after the scenario gate above passed. Persisted
  // as CONTACT metadata via the injected handler — never staged to the vault.
  if (message.type === MsgTypeServiceOffer) {
    if (!isContact) {
      appendAudit(
        message.from,
        'd2d_recv_service_offer_denied',
        message.to,
        `reason=not_a_contact id=${message.id}`,
      );
      return {
        action: 'dropped',
        messageId: message.id,
        messageType: message.type,
        senderDID: message.from,
        signatureValid: true,
        reason: 'service.offer rejected: sender is not a known contact',
      };
    }
    // message.body is the JSON-encoded body string (same as the service.query
    // path, which parses via the bypass's parseBody). Parse + validate.
    let parsedOffer: unknown;
    try {
      parsedOffer = JSON.parse(message.body);
    } catch {
      parsedOffer = null;
    }
    const offerErr = validateServiceOfferBody(parsedOffer);
    if (offerErr !== null) {
      appendAudit(message.from, 'd2d_recv_service_offer_invalid', message.to, `id=${message.id}`);
      return {
        action: 'dropped',
        messageId: message.id,
        messageType: message.type,
        senderDID: message.from,
        signatureValid: true,
        reason: `service.offer invalid: ${offerErr}`,
      };
    }
    const offerBody = parsedOffer as ServiceOfferBody;
    // Authority bind: the offered listing's service_uri MUST belong to the
    // SENDER. The validator only checked structure; without this a provider
    // (or a misconfig) could push an offer pointing at SOMEONE ELSE'S listing
    // and have it land in our trusted contact-service surface. A query against
    // such a service_uri would be rejected later (authority != to_did), but the
    // misleading offer must not enter the surface at all.
    const offerListing = parseServiceListingUri(offerBody.service_uri);
    if (offerListing === null || offerListing.did !== message.from) {
      appendAudit(
        message.from,
        'd2d_recv_service_offer_denied',
        message.to,
        `reason=service_uri_authority_mismatch id=${message.id}`,
      );
      return {
        action: 'dropped',
        messageId: message.id,
        messageType: message.type,
        senderDID: message.from,
        signatureValid: true,
        reason: `service.offer rejected: service_uri authority ${offerListing?.did ?? '(unparseable)'} does not match sender ${message.from}`,
      };
    }
    // Persist as contact metadata, keyed by the sender DID (the resolver maps
    // a contact → DID → offers). Uses the global repo (consistent with the
    // pipeline's other singletons); when unwired the offer is dropped — a node
    // that doesn't implement offers simply ignores them (forward-compat).
    const offerRepo = getServiceOfferRepository();
    if (offerRepo === null) {
      appendAudit(
        message.from,
        'd2d_recv_service_offer_dropped',
        message.to,
        `cap=${offerBody.capability} reason=no_store id=${message.id}`,
      );
      return {
        action: 'dropped',
        messageId: message.id,
        messageType: message.type,
        senderDID: message.from,
        signatureValid: true,
        reason: 'service.offer not persisted (offer store not wired)',
      };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    offerRepo.upsert({
      grantId: offerBody.grant_id,
      providerDid: message.from,
      capability: offerBody.capability,
      serviceUri: offerBody.service_uri,
      serviceName: offerBody.service_name,
      schemaHash: offerBody.schema_hash ?? '',
      ...(offerBody.params_schema !== undefined ? { paramsSchema: offerBody.params_schema } : {}),
      ...(offerBody.result_schema !== undefined ? { resultSchema: offerBody.result_schema } : {}),
      ...(offerBody.default_ttl_seconds !== undefined
        ? { defaultTtlSeconds: offerBody.default_ttl_seconds }
        : {}),
      ...(offerBody.expires_at !== undefined ? { expiresAt: offerBody.expires_at } : {}),
      createdAt: nowSec,
      updatedAt: nowSec,
    });
    appendAudit(
      message.from,
      'd2d_recv_service_offer',
      message.to,
      `cap=${offerBody.capability} id=${message.id}`,
    );
    // Notify subscribers (mobile boot) that an offer landed, so a first-run
    // request that had no stored offer can be auto-replayed immediately. Carries
    // only the selectors a follow-up service.query needs; never blocks ingress.
    emitServiceOfferReceived({
      providerDID: message.from,
      capability: offerBody.capability,
      grantId: offerBody.grant_id,
      serviceUri: offerBody.service_uri,
      serviceName: offerBody.service_name,
      schemaHash: offerBody.schema_hash ?? '',
      ...(offerBody.default_ttl_seconds !== undefined
        ? { defaultTtlSeconds: offerBody.default_ttl_seconds }
        : {}),
      ...(offerBody.request_id !== undefined && offerBody.request_id !== ''
        ? { requestId: offerBody.request_id }
        : {}),
    });
    return {
      action: 'bypassed',
      messageId: message.id,
      messageType: message.type,
      senderDID: message.from,
      signatureValid: true,
      bypassedBody: offerBody,
      reason: 'service.offer stored as contact metadata',
    };
  }

  // coordination.booked — a group plan's organiser telling this node what the
  // two of them agreed (COMMITMENT_KERNEL §15 step 6). From a contact only,
  // naming this node as the guest and the sender as the organiser; kept in
  // `coordination_bookings` with a reminder, never vaulted. Data, never an
  // instruction.
  if (message.type === MsgTypeCoordinationBooked) {
    const store = getBookingStore();
    // The guest is the node this was delivered to — the transport's word, or
    // this node's own DID — never the sender-chosen inner `to`; an inner `to`
    // naming anyone else is a spoof.
    const self = options.authenticatedToDID ?? getNodeDID();
    const innerTo = Array.isArray(message.to) ? message.to : [message.to];
    let parsedBooking: unknown = null;
    try {
      parsedBooking = JSON.parse(message.body);
    } catch {
      parsedBooking = null;
    }
    const why = !isContact
      ? 'not_contact'
      : store === null || self === null
        ? 'not_wired'
        : innerTo.length !== 1 || innerTo[0] !== self
          ? 'inner_to_mismatch'
          : null;
    const admitted =
      why !== null || store === null || self === null
        ? null
        : admitBooked({
            store,
            fromDid: message.from,
            selfDid: self,
            body: parsedBooking,
            nowMs: Date.now(),
          });
    if (admitted === null || admitted.outcome === 'refused') {
      appendAudit(
        message.from,
        'd2d_recv_booking_refused',
        message.to,
        `reason=${why ?? (admitted?.outcome === 'refused' ? admitted.reason : '')}`,
      );
      return {
        action: 'dropped',
        messageId: message.id,
        messageType: message.type,
        senderDID: message.from,
        signatureValid: true,
        reason: 'coordination.booked not kept',
      };
    }
    // The record is stored; its reminder follows it, durably, off this path.
    if (store !== null) void reconcileBookingReminders(store, Date.now()).catch(() => undefined);
    return {
      action: 'bypassed',
      messageId: message.id,
      messageType: message.type,
      senderDID: message.from,
      signatureValid: true,
      reason:
        admitted.outcome === 'stale'
          ? 'coordination.booked older than the record held'
          : `coordination.booked kept (${admitted.state})`,
    };
  }

  // commitment.consent — the other owner's word on sharing a summary of the
  // promises kept between us (COMMITMENT_KERNEL §13, §15 step 8). From a
  // contact only; kept in `commitment_evidence_consent`, never vaulted.
  if (message.type === MsgTypeCommitmentConsent) {
    let parsedConsent: unknown = null;
    try {
      parsedConsent = JSON.parse(message.body);
    } catch {
      parsedConsent = null;
    }
    const kept = isContact
      ? handleConsentMessage(message.from, parsedConsent, Date.now())
      : 'refused';
    if (kept === 'refused')
      appendAudit(
        message.from,
        'd2d_recv_consent_refused',
        message.to,
        `contact=${String(isContact)}`,
      );
    return {
      action: kept === 'kept' ? 'bypassed' : 'dropped',
      messageId: message.id,
      messageType: message.type,
      senderDID: message.from,
      signatureValid: true,
      reason: `commitment.consent ${kept}`,
    };
  }

  // commitment.option — a smaller deal beneath a larger one (COMMITMENT_KERNEL
  // §6, §15 step 7): from a contact only; each kind checked against what this
  // node asked for or issued, kept in its own tables, never vaulted. The
  // handler answers on its own path (an option, a receipt).
  if (message.type === MsgTypeCommitmentOption) {
    let parsedOption: unknown = null;
    try {
      parsedOption = JSON.parse(message.body);
    } catch {
      parsedOption = null;
    }
    // A run's fallback notice may come from the supplier of an order this
    // node placed through the AppView, contact or not; the handler keeps it
    // only for this node's own order from that supplier.
    // So may a buyer's exit (§15 step 12): the handler keeps it only for an
    // order this node sold that holds the right and whose fallback it recorded.
    const optionKind =
      parsedOption !== null && typeof parsedOption === 'object'
        ? (parsedOption as { kind?: unknown }).kind
        : undefined;
    const orderBound = optionKind === 'fallback' || optionKind === 'exit';
    if (!isContact && !orderBound) {
      appendAudit(message.from, 'd2d_recv_option_refused', message.to, 'reason=not_contact');
      return {
        action: 'dropped',
        messageId: message.id,
        messageType: message.type,
        senderDID: message.from,
        signatureValid: true,
        reason: 'commitment.option from a stranger',
      };
    }
    void handleOptionMessage(message.from, parsedOption, Date.now()).catch(() => undefined);
    return {
      action: 'bypassed',
      messageId: message.id,
      messageType: message.type,
      senderDID: message.from,
      signatureValid: true,
      reason: 'commitment.option routed to the option handler',
    };
  }

  // commerce.trade — a khata document pushed by a trading counterparty
  // (TRADE_FIRST_STRATEGY §4.2/§4.3). Accepted ONLY from an established
  // contact: the receiving side publishes no listing and needs no execution
  // grant, because the verifiers bind every document to an order this node
  // already retained — a stranger's document binds to nothing and refuses.
  // Persisted in the TRADE LEDGER with its envelope evidence, never vaulted.
  if (message.type === MsgTypeCommerceTrade) {
    let parsedTrade: unknown;
    try {
      parsedTrade = JSON.parse(message.body);
    } catch {
      parsedTrade = null;
    }
    const tradeKind =
      parsedTrade !== null &&
      typeof parsedTrade === 'object' &&
      typeof (parsedTrade as { kind?: unknown }).kind === 'string'
        ? (parsedTrade as { kind: string }).kind
        : '';
    // A contact, or the counterparty of an order this node accepted or
    // placed, for an order-bound kind (item 8): an order found through
    // discovery is a trading relationship too.
    const tradeDocument =
      parsedTrade !== null && typeof parsedTrade === 'object'
        ? ((parsedTrade as { document?: unknown }).document ?? null)
        : null;
    if (
      !isContact &&
      !isTradeCounterparty(message.from, tradeKind, {
        document: tradeDocument,
        direction: 'inbound',
      })
    ) {
      appendAudit(
        message.from,
        'd2d_recv_trade_denied',
        message.to,
        `reason=not_a_contact_or_counterparty id=${message.id}`,
      );
      return {
        action: 'dropped',
        messageId: message.id,
        messageType: message.type,
        senderDID: message.from,
        signatureValid: true,
        reason:
          'commerce.trade rejected: sender is neither a known contact nor a trading counterparty',
      };
    }
    // §4.3's stored-verified rule: the retained evidence is the SIGNED
    // envelope in the six fields the signature covered, the same shape the
    // buyer-response leg retains — a record plus a hash of itself proves
    // nothing; the counterparty's signature over the exact bytes does.
    const tradeEvidence = JSON.stringify({
      envelopeId: message.id,
      signature: signatureHex,
      envelope: {
        id: message.id,
        type: message.type,
        from: message.from,
        to: [message.to],
        created_time: message.created_time,
        body: message.body,
      },
    });
    // §5.B1 — through the SEAM, not the money engine. Core's transport
    // decides what a message is; what a khata document means is the money
    // engine's, registered at boot. With none registered the answer is
    // `unavailable` and the document is dropped by name.
    const settled = applyInboundTradeDocumentVia({
      senderDid: message.from,
      body: parsedTrade,
      evidenceJson: tradeEvidence,
      nowMs: Date.now(),
    });
    // `held` (SHELF_SPACE_NEGOTIATION §5.3) is kept durably and answered with a
    // receipt, like a spooled document: the message was taken, not dropped.
    if (
      settled.outcome === 'applied' ||
      settled.outcome === 'duplicate' ||
      settled.outcome === 'spooled' ||
      settled.outcome === 'held'
    ) {
      appendAudit(
        message.from,
        settled.outcome === 'spooled' ? 'd2d_recv_trade_spooled' : 'd2d_recv_trade_applied',
        message.to,
        `outcome=${settled.outcome} kind=${settled.kind ?? ''} id=${message.id}`,
      );
      return {
        action: 'bypassed',
        messageId: message.id,
        messageType: message.type,
        senderDID: message.from,
        signatureValid: true,
        reason:
          settled.outcome === 'spooled'
            ? 'commerce.trade spooled for the Commerce Pack'
            : `commerce.trade ${settled.outcome} to the trade ledger`,
      };
    }
    // METADATA ONLY — outcome, kind and message id; never the document,
    // which is a counterparty's commercial content.
    // The refusal's reason is a verifier's fixed sentence (a field name, a
    // rule), never document content — kept on the audit row so a document
    // that binds to nothing this node holds can be diagnosed from the node.
    appendAudit(
      message.from,
      'd2d_recv_trade_refused',
      message.to,
      `outcome=${settled.outcome} kind=${settled.kind ?? ''} id=${message.id}${settled.detail !== undefined ? ` reason=${oneLine(settled.detail, 120)}` : ''}`,
    );
    return {
      action: 'dropped',
      messageId: message.id,
      messageType: message.type,
      senderDID: message.from,
      signatureValid: true,
      reason: `commerce.trade ${settled.outcome}${settled.detail !== undefined ? `: ${settled.detail}` : ''}`,
    };
  }

  // service.grant_request — a contact's requester-initiated preflight for a
  // relationship (talk-surface) service. Accepted ONLY from an established
  // contact (lazy-allow is contacts-only). The handler applies the
  // closeness/default-offerable policy and, on auto_grant, mints a grant +
  // replies with a service.offer. Ephemeral — never staged into the vault.
  if (message.type === MsgTypeServiceGrantRequest) {
    if (!isContact) {
      appendAudit(
        message.from,
        'd2d_recv_grant_request_denied',
        message.to,
        `reason=not_a_contact id=${message.id}`,
      );
      return {
        action: 'dropped',
        messageId: message.id,
        messageType: message.type,
        senderDID: message.from,
        signatureValid: true,
        reason: 'service.grant_request rejected: sender is not a known contact',
      };
    }
    let parsedReq: unknown;
    try {
      parsedReq = JSON.parse(message.body);
    } catch {
      parsedReq = null;
    }
    const reqErr = validateServiceGrantRequestBody(parsedReq);
    if (reqErr !== null) {
      appendAudit(message.from, 'd2d_recv_grant_request_invalid', message.to, `id=${message.id}`);
      return {
        action: 'dropped',
        messageId: message.id,
        messageType: message.type,
        senderDID: message.from,
        signatureValid: true,
        reason: `service.grant_request invalid: ${reqErr}`,
      };
    }
    const requestBody = parsedReq as ServiceGrantRequestBody;
    // Fire-and-forget: the preflight is ephemeral, the reply offer is sent
    // asynchronously, and the handler audits every outcome. The `.catch` is a
    // belt-and-braces guard so a transient/unwired-dependency throw can never
    // surface as an unhandled rejection back on the receive path.
    //
    // NOTE: we pass ONLY the transport-authenticated sender (`message.from`).
    // The provider identity is the node's own DID, derived inside the handler
    // via getNodeDID() — never the sender-chosen inner `message.to` (§10
    // confused-deputy rule).
    void handleServiceGrantRequest(message.from, requestBody).catch(() => {
      /* handler audits its own failures; the wire result is already returned */
    });
    return {
      action: 'bypassed',
      messageId: message.id,
      messageType: message.type,
      senderDID: message.from,
      signatureValid: true,
      bypassedBody: requestBody,
      reason: 'service.grant_request routed to grant-request handler',
    };
  }

  // 8. Stage / quarantine / drop via existing receive module
  const stageResult = receiveAndStage(
    message.type,
    message.from,
    senderTrust,
    message.body,
    message.id,
    isContact,
  );

  // REAL_LIFE_FIXES_2 §14: a contact's coordination request may have a
  // standing reply the owner set; the message is still staged as usual.
  if (
    stageResult.action !== 'quarantined' &&
    isContact &&
    message.type === 'coordination.request'
  ) {
    void answerWithStandingReply(message.from).catch(() => undefined);
  }

  // If quarantined, also store in quarantine management
  let quarantineId: string | undefined;
  if (stageResult.action === 'quarantined') {
    const q = quarantineMessage(message.from, message.type, message.body, undefined, message.id);
    quarantineId = q.id;
  }

  // 6. Audit log
  appendAudit(
    message.from,
    `d2d_recv_${stageResult.action}`,
    message.to,
    `type=${message.type} id=${message.id}`,
  );

  return {
    action: stageResult.action,
    messageId: message.id,
    messageType: message.type,
    senderDID: message.from,
    signatureValid: true,
    stagingId: stageResult.stagingId,
    quarantineId,
    reason: stageResult.reason,
    // Only expose the body when the message actually landed (staged or
    // ephemeral). Quarantined bodies must not leak to live-UI callers
    // without a review decision first.
    stagedBody:
      stageResult.action === 'staged' || stageResult.action === 'ephemeral'
        ? message.body
        : undefined,
    // Forward the verified sender's wire timestamp so chat-side
    // surfaces can order messages chronologically instead of by
    // receive-time. Only meaningful when the action carried a body.
    senderCreatedTime:
      stageResult.action === 'staged' || stageResult.action === 'ephemeral'
        ? message.created_time
        : undefined,
  };
}

/**
 * Apply the ingress bypass decision for `service.query` / `service.response`.
 *
 * Allow side-effects (ordered):
 *   - `service.query`:    open a provider window so our reply is authorised.
 *   - `service.response`: consume the requester window (one-shot).
 *
 * The parsed + validated body is returned in `bypassedBody` so the caller
 * (Brain D2D dispatcher) can route without re-parsing. The pipeline never
 * stores service.* traffic — returning `action: 'bypassed'` is the signal
 * for "hand this off to Brain, don't persist".
 */
function applyServiceIngressDecision(
  messageType: string,
  message: {
    id: string;
    type: string;
    from: string;
    to: string;
    created_time: number;
    body: string;
  },
  bypass: ServiceBypassDecision,
  /**
   * The sender's signature over this envelope, ALREADY VERIFIED by the caller
   * against their registered keys.
   *
   * Passed down rather than re-derived: this function has the message but not
   * the key set, and a second verification here would be a second place the
   * rule could drift from the first. §12.7's buyer seam retains it as the
   * evidence that a supplier authenticated a record it may later deny.
   */
  envelopeSignature: string,
): ReceivePipelineResult {
  if (bypass.kind === 'deny') {
    appendAudit(
      message.from,
      'd2d_recv_service_denied',
      message.to,
      `type=${messageType} reason=${bypass.reason}`,
    );
    return {
      action: 'dropped',
      messageId: message.id,
      messageType,
      senderDID: message.from,
      signatureValid: true,
      reason: bypass.detail,
    };
  }

  if (bypass.kind === 'not-service') {
    // Defensive branch — the caller only dispatches to this helper for
    // service.* types. If we somehow reached here with a non-service type,
    // fall through to a drop rather than leaking the message.
    return {
      action: 'dropped',
      messageId: message.id,
      messageType,
      senderDID: message.from,
      signatureValid: true,
      reason: 'service bypass returned not-service for service.* traffic',
    };
  }

  // bypass.kind === 'allow'
  const body = bypass.body as {
    query_id: string;
    capability: string;
    ttl_seconds: number;
  };

  if (messageType === MsgTypeServiceQuery) {
    // TT-08: the asker gave up at its own TTL. Acting now could book something
    // the owner was told had got no response. (A relay can hold a query for hours.)
    if (
      !isCommerceWireCapability(body.capability) &&
      isPastTtl(message.created_time, body.ttl_seconds, QUERY_TTL_SLACK_SECONDS)
    ) {
      appendAudit(
        message.from,
        'd2d_recv_service_denied',
        message.to,
        `type=${messageType} reason=past_ttl id=${message.id}`,
      );
      return {
        action: 'dropped',
        messageId: message.id,
        messageType,
        senderDID: message.from,
        signatureValid: true,
        reason: 'service.query is past its own ttl_seconds',
      };
    }
    // Open the provider window so our `service.response` is authorised on
    // egress. TTL echoes the requester's window so both sides agree on
    // freshness.
    setProviderWindow(message.from, body.query_id, body.capability, body.ttl_seconds);
    appendAudit(
      message.from,
      'd2d_recv_service_accepted',
      message.to,
      `type=${messageType} id=${message.id} capability=${body.capability}`,
    );
  } else {
    // service.response — consume the requester window. `peek` in the
    // decision layer confirmed authorization (in-memory window OR a live
    // durable service_query task); `checkAndConsume` makes the in-memory
    // window one-shot. Racing consumers lose here.
    const consumed = requesterWindow().checkAndConsume(
      message.from,
      body.query_id,
      body.capability,
    );
    if (!consumed) {
      // No in-memory window to consume. Two cases:
      //   (a) Core restarted between query and response — the window was
      //       lost but a live DURABLE service_query task still authorizes
      //       this response (P1.2). The one-shot guard then becomes the
      //       durable completion below: `completeMatchingServiceQueryTask`
      //       transitions the task to terminal, so a replayed response
      //       finds no live task on the next pass.
      //   (b) A genuine race / no live task → deny (fail-closed).
      const service = getWorkflowService();
      let durableLive = false;
      if (service !== null) {
        const nowSec = Math.floor(Date.now() / 1000);
        try {
          durableLive =
            service
              .store()
              .findServiceQueryTask(body.query_id, message.from, body.capability, nowSec) !== null;
        } catch {
          durableLive = false; // conflict / fault → do not authorize on doubt
        }
      }
      const lateQuote =
        !durableLive && isLateQuoteForRetainedRequest(message.from, body.query_id, body.capability);
      if (!durableLive && !lateQuote) {
        appendAudit(
          message.from,
          'd2d_recv_service_denied',
          message.to,
          `type=${messageType} reason=no_window_after_peek`,
        );
        return {
          action: 'dropped',
          messageId: message.id,
          messageType,
          senderDID: message.from,
          signatureValid: true,
          reason: 'requester window consumed by another handler',
        };
      }
      appendAudit(
        message.from,
        'd2d_recv_service_accepted_durable',
        message.to,
        `type=${messageType} id=${message.id} capability=${body.capability} via=${lateQuote ? 'retained_request' : 'durable_task'}`,
      );
    }

    // If there's an outstanding `service_query` workflow task, complete it
    // with the response body. Completion emits a `completed` workflow_event
    // whose details Brain consumes via the delivery scheduler. It also
    // transitions the durable task to terminal, which is the one-shot
    // guard for the restart-recovery path above (a replay finds no live
    // task).
    //
    // Failures here are NON-FATAL for the bypass: the response has already
    // been delivered in the ingress sense, and Brain will still observe it
    // via the dispatcher. Logging lets operators diagnose stuck tasks.
    completeMatchingServiceQueryTask(message, body);

    // §12.7 — the BUYER's inbound seam. The buyer lane sends its orders and
    // reconcile questions on this same lane and had nowhere for the answers to
    // land: a supplier could accept an order, sign the acknowledgement, answer
    // the reconcile, and the buyer would keep asking for ever.
    //
    // CALLED DIRECTLY rather than through an injectable the roots install,
    // and deliberately. The injectable version of this exact seam on the
    // SUPPLIER side (`ingressResultTransformer`) shipped wired on the server
    // and unwired on the phone, and the phone is the product — a defence each
    // composition root must remember to pass is one a root eventually forgets.
    // The function is inert without a commerce runtime, so a node that does no
    // commerce pays a capability-name comparison.
    //
    // The SUPPLIER is `message.from`, which the pipeline has already bound to
    // the transport-authenticated sender above; the body's own fields are
    // never an authority here.
    try {
      // BOUND, not discarded — and that was a real gap, not a tidy-up.
      //
      // Every refusal in here returns NORMALLY, so the `catch` below never
      // sees one, and the unconditional `d2d_recv_service_accepted` a few
      // lines down was the only trace left: a supplier's answer refused for a
      // stale epoch, a forked chain or an unreadable payload was recorded as
      // accepted, and a buyer whose commerce answers were being dropped had
      // nothing to look at.
      //
      // It also made a distinction this lane had just gained worthless.
      // Separating `foreign_supplier` (a peer naming a third party, which is
      // the watermark-poisoning attempt) from `stale_epoch` (an honest
      // supplier that restored) buys an operator exactly nothing while
      // neither reaches a log. §22's decision log is the thing that gives the
      // split a point.
      const outcome = applyInboundBuyerResponse({
        supplierDid: message.from,
        // §12.7/§16.2 — the evidence that makes a `never_received` answer
        // ILLEGAL later. The signature was verified above against the
        // sender's registered keys; passing it on is what lets the buyer
        // retain proof this supplier authenticated the record, rather than a
        // record plus a hash of itself that anyone could have produced.
        envelope: {
          envelopeId: message.id,
          signature: envelopeSignature,
          // The WHOLE message, in the six fields the signature covered. A
          // signature alone is checkable against nothing: the supplier
          // verifying it later has to rebuild the exact bytes it signed, and
          // only the message it sent contains them.
          envelope: {
            id: message.id,
            type: message.type,
            from: message.from,
            // `[to]`, not `to`: the wire builder wraps a single recipient in
            // an array before signing, so the array is what the signature
            // covers. Storing the bare string would rebuild different bytes.
            to: [message.to],
            created_time: message.created_time,
            body: message.body,
          },
        },
        // The body the bypass already parsed AND validated against
        // `validateServiceResponseBody`. The cast reflects a check that has
        // run, not an assumption; re-reading the raw string here would be a
        // second reading of the same bytes.
        response: bypass.body as ServiceResponseBody,
        nowMs: Date.now(),
      });
      // The three quiet outcomes stay quiet. `not_commerce` is very nearly
      // every service response that crosses this lane, and logging it would
      // bury the ones that matter under itself; `applied` and `no_change` are
      // successes the acceptance line already covers.
      //
      // METADATA ONLY — the outcome name, the capability and the query id.
      // Never the payload: this is a counterparty's commercial content and it
      // must not reach a log.
      if (outcome !== 'applied' && outcome !== 'no_change' && outcome !== 'not_commerce') {
        // OUTCOME FIRST, and the order is the guard rather than a style. Both
        // other fields are variable-length, so putting the fixed one at the
        // front means no value can push it past the sink's cap — which is
        // what the per-field bounds were previously doing the job of, in the
        // direction that discarded the identifier instead.
        //
        // `query_id` IS the purchase-order id on this lane, and a commerce id
        // may be MAX_ID_LENGTH (128). Capping it at 64 halved exactly the
        // value an operator needs to match the refusal back to a row in
        // `commerce_order_refs` — the entry would say something was dropped
        // but not which order. Capability names are short, so 64 is generous
        // there. `appendAudit` bounds the whole detail regardless.
        appendAudit(
          message.from,
          'd2d_recv_service_buyer_unsettled',
          message.to,
          `outcome=${outcome} query_id=${sanitizeAuditDetail(body.query_id, 128)} ` +
            `capability=${sanitizeAuditDetail(body.capability, 64)}`,
        );
      }
    } catch (err) {
      // NON-FATAL, like the workflow completion above: the response was
      // delivered in the ingress sense and the order simply stays parked for
      // the re-poll. Losing the whole bypass over a buyer-side settle would
      // deny a response that was legitimately authorized.
      appendAudit(
        message.from,
        'd2d_recv_service_buyer_settle_failed',
        message.to,
        `query_id=${body.query_id} error=${err instanceof Error ? err.message : String(err)}`,
      );
    }

    appendAudit(
      message.from,
      'd2d_recv_service_accepted',
      message.to,
      `type=${messageType} id=${message.id} capability=${body.capability}`,
    );
  }

  return {
    action: 'bypassed',
    messageId: message.id,
    messageType,
    senderDID: message.from,
    signatureValid: true,
    bypassedBody: body,
    reason: 'service bypass accepted',
  };
}

/**
 * P1.2 — durable-backed requester window for `service.response` ingress.
 *
 * The in-memory `requesterWindow()` authorizes a response by remembering
 * the `(peerDID, queryID, capability)` triple of an outbound query. That
 * memory is lost on restart, so a legitimate response that arrives after a
 * crash/reboot was being denied (`no_window`) — an availability bug, not a
 * security one: nothing leaked, the reply was just dropped.
 *
 * The fix: the SAME triple is also recorded DURABLY as a `service_query`
 * workflow task (written by `/v1/service/query` before send, survives
 * restart). `peek` consults the in-memory window first (fast path), then
 * falls back to `findServiceQueryTask`, which only matches a task that is
 * still LIVE (kind=service_query, status created/running, not expired, and
 * the payload's `to_did`+`capability` match the triple) — i.e. exactly the
 * same authorization scope as the window, just persisted.
 *
 * One-shot semantics are preserved by the EXISTING durable completion:
 * after the response is accepted, `completeMatchingServiceQueryTask`
 * transitions the task to a terminal status, so a second (replayed)
 * response no longer finds a live task. The durable fallback never relaxes
 * the gate — an unknown/expired/terminal query still yields `no_window`.
 */
/**
 * A quote that missed the query's window (`ttl_seconds`, at most 300) but
 * answers a quote request this node retained, from the supplier it was sent
 * to, while that request is still valid (24 h). A supplier whose owner takes
 * ten minutes to price an order used to be dropped as `no_window`, and the
 * buyer never saw the quote.
 *
 * Safe to admit: the buyer bridge accepts only a signed quote that matches
 * the retained request's digest, and takes a repeat as a duplicate. Nothing
 * but a quote request opens this path.
 */
const REQUEST_QUOTE_LANE: ReadonlySet<string> = new Set(['request_quote']);

function isLateQuoteForRetainedRequest(
  peerDID: string,
  queryID: string,
  capability: string,
): boolean {
  if (!isCommerceCapability(REQUEST_QUOTE_LANE, capability)) return false;
  const runtime = getCommerceRuntime();
  if (runtime === null) return false;
  try {
    const request = runtime.buyerQuoteRequests.get(queryID);
    if (request === null || request.supplier_did !== peerDID) return false;
    const expiresAt = Date.parse(request.expires_at);
    return Number.isFinite(expiresAt) && expiresAt > Date.now();
  } catch {
    return false; // unreadable store: do not admit on doubt
  }
}

function durableRequesterWindow(): RequesterWindowView {
  return {
    peek(peerDID: string, queryID: string, capability: string): boolean {
      // Fast path: live in-memory window (same process, no restart).
      if (requesterWindow().peek(peerDID, queryID, capability)) {
        return true;
      }
      // Durable fallback: an outstanding, non-expired service_query task
      // for this exact triple. Returns false on no workflow service
      // (tests / minimal stacks) or any storage error — fail-closed.
      if (isLateQuoteForRetainedRequest(peerDID, queryID, capability)) return true;
      const service = getWorkflowService();
      if (service === null) return false;
      const nowSec = Math.floor(Date.now() / 1000);
      try {
        return service.store().findServiceQueryTask(queryID, peerDID, capability, nowSec) !== null;
      } catch {
        // >1 live match (WorkflowConflictError) or storage fault → do not
        // authorize on doubt. The contact gate stays closed; the
        // legitimate caller can retry once the integrity issue clears.
        return false;
      }
    },
  };
}

/**
 * CORE-P2-I03/I04 — find the outstanding `service_query` task matching the
 * `(peerDID, queryId, capability)` triple and complete it with the response
 * body. Emits a `completed` event with the structured `details` Brain
 * expects (`response_status`, `capability`, `service_name`).
 *
 * Silently no-ops when:
 *   - No workflow service is wired (tests that don't need completion).
 *   - No matching live task exists (race: task expired, or was completed
 *     by a parallel response that landed first).
 *
 * Logs via audit on `duplicate_correlation` (data-integrity violation).
 */
function completeMatchingServiceQueryTask(
  raw: { id: string; from: string; to: string; body: string },
  body: { query_id: string; capability: string; ttl_seconds: number },
): void {
  const service = getWorkflowService();
  if (service === null) return;

  const nowSec = Math.floor(Date.now() / 1000);
  let task;
  try {
    task = service.store().findServiceQueryTask(body.query_id, raw.from, body.capability, nowSec);
  } catch (err) {
    if (err instanceof WorkflowConflictError) {
      // >1 live match — audit it and bail. The response has already been
      // bypass-authorised; Brain will still see it via the dispatcher, so
      // we don't reject the bypass over a storage-layer integrity issue.
      appendAudit(
        raw.from,
        'd2d_recv_service_duplicate_correlation',
        raw.to,
        `query_id=${body.query_id} capability=${body.capability}`,
      );
      return;
    }
    throw err;
  }
  if (task === null) return;

  // Parse the payload so we can surface service_name in the event details
  // — consumers (chat/notification formatters) use it to render "Bus 42 —
  // 45 minutes away". The payload is trusted (our own Core wrote it).
  let serviceName = '';
  try {
    const payload = JSON.parse(task.payload) as { service_name?: string };
    if (typeof payload.service_name === 'string') {
      serviceName = payload.service_name;
    }
  } catch {
    /* malformed payload — tolerate; serviceName defaults to '' */
  }

  // Parse the body JSON for `response_status`, `error`, and the full
  // result. The body was already validated by the ingress-bypass decision
  // layer, so a second parse here is cheap + safe.
  let responseStatus = 'success';
  let errorText: string | undefined;
  try {
    const parsed = JSON.parse(raw.body) as { status?: string; error?: string };
    if (typeof parsed.status === 'string') responseStatus = parsed.status;
    if (typeof parsed.error === 'string') errorText = parsed.error;
  } catch {
    /* body shouldn't be unparseable at this point; default response_status */
  }

  // Carry `error` on event details so the consumer-side formatter can
  // surface a meaningful message instead of a generic fallback (issue #12).
  const eventDetails = JSON.stringify({
    response_status: responseStatus,
    capability: body.capability,
    service_name: serviceName,
    error: errorText,
  });
  service.store().completeWithDetails(
    task.id,
    '',
    'received',
    raw.body, // full service.response JSON as the task result
    eventDetails,
    Date.now(),
  );
  // REAL_LIFE_FIXES §9: the provider answered (an error reply is still a
  // reply), so it is alive.
  recordProviderOutcome(raw.from, responseStatus === 'success' ? 'answered' : 'error', {
    handedOff: true,
  });
}
