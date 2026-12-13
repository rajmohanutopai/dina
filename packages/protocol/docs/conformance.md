# `@dina/protocol` — Conformance Specification

**Status: v0 draft.** Pinned against `@dina/protocol` source in this
repo at commit time. Bumps follow protocol-major only; a flagged
release note accompanies every change.

This document defines what a non-reference Dina implementation must
reproduce byte-for-byte to be compatible with the TypeScript
reference (`@dina/core` / `@dina/brain`). It is the normative
counterpart to the README's narrative overview.

Readers: you are implementing a Dina in Go / Rust / Swift / Kotlin
/ C# / anything else, and you need a home node in that language to
be indistinguishable from the reference when seen from another peer.

If you only want to consume the package from TypeScript, this spec
is not required — the types compile and the tests are green.

## 1. Scope

In scope:

- Wire-format shapes and JSON key orders.
- String literals that appear on the wire.
- Canonical strings for signing.
- Validator input/output contracts.
- Constant values (ports, URIs, fragments, enums).

Out of scope (implementation choice, no conformance requirement):

- Crypto library.
- HTTP client, WebSocket client.
- Storage engine.
- State machines (pairing ceremony, gatekeeper, staging drain,
  reconnect logic).
- Logging format.

## 2. Normative references

| Artefact                                       | Path                                        |
| ---------------------------------------------- | ------------------------------------------- |
| Source of truth — constants                    | `packages/protocol/src/constants.ts`        |
| Source of truth — types (DID/d2d/RPC/auth/cap) | `packages/protocol/src/types/`              |
| Source of truth — canonical signing            | `packages/protocol/src/canonical_sign.ts`   |
| Source of truth — envelope builders            | `packages/protocol/src/envelope_builder.ts` |
| Source of truth — validators                   | `packages/protocol/src/validators.ts`       |
| JSON fixtures                                  | `packages/fixtures/`                        |
| Test vectors                                   | `packages/protocol/conformance/vectors/`    |

When the source and this document disagree, **the source is
authoritative**. Report the drift as a bug.

## 3. Conformance levels

Implementations are graded by the smallest level of conformance they
meet. Each level subsumes the previous.

| Level | Name              | Requirement                                                                                                                       |
| ----- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| L1    | Shape             | Emits + parses all wire types with correct field names + types.                                                                   |
| L2    | Byte-exact        | Assembled envelopes + canonical strings are byte-identical to the reference.                                                      |
| L3    | Signed round-trip | Can Ed25519-sign a canonical payload that the reference verifies — and can verify a reference-signed payload.                     |
| L4    | Full peer         | Completes a handshake over MsgBox + exchanges at least one `service.query` / `service.response` round-trip with a reference node. |

M1 ship of Home Node Lite targets L4 by definition (two Lite nodes
must talk to each other). External implementations don't need to
reach L4 to claim "Dina-protocol compatible" — L3 is the minimum
acceptable bar.

## 4. Canonical signing (L2 requirement)

### 4.1 Canonical payload shape

For every Ed25519-signed HTTP request, the string that gets signed
MUST be exactly:

```
{METHOD}\n{PATH}\n{QUERY}\n{TIMESTAMP}\n{NONCE}\n{BODY_HASH_HEX}
```

with the following pinned semantics:

| Field           | Format                                          | Example                                                                              |
| --------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------ |
| `METHOD`        | Uppercase HTTP method                           | `POST`                                                                               |
| `PATH`          | URL path, leading slash, no host                | `/v1/vault/query`                                                                    |
| `QUERY`         | Query string without leading `?`, empty if none | `persona=personal&limit=10`                                                          |
| `TIMESTAMP`     | RFC3339 UTC                                     | `2026-04-22T10:30:00Z`                                                               |
| `NONCE`         | Random hex string, ≥ 16 bytes of entropy        | `f0e8...7a2b`                                                                        |
| `BODY_HASH_HEX` | Lowercase hex of `SHA-256(body_bytes)`          | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` (empty-body case) |

Separators are ASCII newline (`0x0A`). No trailing newline. The
reference implementation is `buildCanonicalPayload` in
`canonical_sign.ts` — your port MUST produce byte-equal output for
the same inputs.

Verification: `conformance/vectors/canonical_request_string.json`
and `conformance/vectors/sha256_body_hash.json` (for the
`BODY_HASH_HEX` input).

### 4.2 Query serialisation

When you construct the canonical payload from parsed components,
`QUERY` MUST be emitted with **sorted keys**, lexicographic on the
UTF-8 byte sequence. Multi-value keys: repeat the key in sort
position, values in caller-supplied order.

`HttpCoreTransport` and `@dina/core`'s server side both sort before
signing and before verifying. A mismatch here surfaces as "invalid
signature" — the most common cause of handshake failure across
implementations.

### 4.3 Headers applied to the request

The sender MUST attach these four headers, computed from the
canonical payload + its private key:

| Header        | Source                                             |
| ------------- | -------------------------------------------------- |
| `X-DID`       | The sender's DID in `did:plc:...` form             |
| `X-Timestamp` | Same RFC3339 value used in the canonical payload   |
| `X-Nonce`     | Same hex nonce                                     |
| `X-Signature` | Base64url of `Ed25519.Sign(privateKey, canonical)` |

The receiver recomputes the canonical string from the request, hashes
the body bytes, and verifies `X-Signature` against `X-DID`'s
published signing key. Timestamp window: **±5 minutes** from the
receiver's clock.

## 5. DinaMessage envelope (L2 requirement)

`buildMessageJSON` is the load-bearing function — its output is what
gets signed for D2D messages.

### 5.1 Key order

Output JSON MUST have keys in this order:

```
id
type
from
to
created_time
body
```

Reference:

```json
{
  "id": "m-42",
  "type": "nudge",
  "from": "did:plc:a",
  "to": ["did:plc:b"],
  "created_time": 1745318400,
  "body": "PGJhc2U2NCBjb250ZW50Pg=="
}
```

Go-interop note: this order matches Go's declaration-order
`json.Marshal(DinaMessage)`. Any reordering breaks Ed25519
cross-runtime verification.

### 5.2 Normalisation rules

- `to` is **always** an array on the wire, even when a single
  recipient was supplied. Single-string input MUST be lifted to
  `[string]` before serialisation.
- `created_time` is Unix seconds, integer.
- `body` is base64 (standard alphabet, not URL-safe, padded).
- No whitespace, no trailing newline. `JSON.stringify(obj)`-style
  compact output.

Verification: `conformance/vectors/d2d_envelope_round_trip.json`.

## 6. Core RPC envelope (L2 requirement)

`buildRPCRequest` assembles a `CoreRPCRequest` — the shape that
tunnels a Core API call across MsgBox.

Required fields and their order in a compatible JSON serialisation:

```
type           (literal "core_rpc_request")
request_id     (caller-minted, typically "rpc-<hex>")
from           (sender DID)
method         (uppercase HTTP method)
path           (URL path)
query          (query string without leading ?)
headers        (map<string,string> — includes the X-Signature block)
body           (UTF-8 string, empty string if no body)
```

Response envelope:

```
type           (literal "core_rpc_response")
request_id     (echoed from the request)
status         (integer HTTP status)
headers        (map<string,string>)
body           (UTF-8 string)
```

The `type` literals come from `RPC_REQUEST_TYPE` (= `core_rpc_request`)
and `RPC_RESPONSE_TYPE` (= `core_rpc_response`) in `constants.ts` —
implementations MUST use those exact strings.

## 7. MsgBox auth handshake (L3 requirement)

On WebSocket connect, the flow is exactly three frames (shapes from
`types/auth_frames.ts`):

1. **Server → Client** — `{"type":"auth_challenge","nonce":"<hex>","ts":<unix_seconds>}`
2. **Client → Server** — `{"type":"auth_response","did":"did:plc:...","sig":"<hex>","pub":"<hex>"}`,
   optionally with `"features":["ack"]` (§7.1)
   where `sig = Ed25519.Sign(privateKey, buildAuthSignedPayload(nonce, ts))`.
   The signed payload is the literal string:

   ```
   AUTH_RELAY\n{nonce}\n{ts}
   ```

   `\n` is one ASCII newline (0x0A). `{nonce}` is the exact hex
   string the server sent; `{ts}` is the integer Unix-seconds value
   rendered as a decimal string.

3. **Server → Client** — `{"type":"auth_success"}` (introduced in
   msgbox 0.14, strict fail-closed), optionally with `"features":[…]`
   naming the features granted (§7.1).

Frame type literals come from `AUTH_CHALLENGE` / `AUTH_RESPONSE` /
`AUTH_SUCCESS`. Signature is hex-encoded (not base64); public key
is hex-encoded and corresponds to the signing key published in the
sender's `did:plc` document. Anything outside this schema is a
protocol violation; the relay MUST close with WebSocket code 1008.
The one exception is the optional `features` array in §7.1: a relay
MUST accept it and ignore feature names it does not know, and a
client MUST treat an `auth_success` without `features` as granting
none.

### 7.1 Relay features: delete-on-ack (`"ack"`)

A client lists the features it supports in `auth_response.features`; the
relay answers with the ones it grants in `auth_success.features` (always a
subset; unknown names are dropped). One feature is defined:

- **`ack` — delete-on-ack delivery.** Without it a relay deletes a message
  once it has written it to the recipient's socket (delete-on-write), so a
  socket that dies after the write loses the message. With it granted:
  - the relay keeps every message for the recipient until the recipient
    acknowledges it, writes it again on every later connect until then
    (subject to the message's own expiry and the relay's retention), and
    refuses (does not write) a message it cannot keep;
  - the recipient acknowledges an envelope once it has handled it, with a
    binary frame `{"type":"ack","id":"<envelope id>","from_did":"<envelope
from_did>"}`. The relay deletes only the recipient's own message with
    that sender and id; an unknown or repeated ack is a no-op;
  - a recipient SHOULD ack only after handling (not on receipt), SHOULD
    NOT ack an envelope nothing could take (so it is sent again), and MUST
    tolerate the same envelope arriving more than once — recognising one
    already handled, across restarts, and acking it again without
    re-running it;
  - a cancel for a message the recipient was never sent deletes it
    silently. A cancel for one already written is relayed to the recipient
    with an `id` of its own, so the recipient can ack the cancel too.

A client that does not ask for `ack`, or a relay that does not grant it,
keeps delete-on-write unchanged.

## 8. DID document (L1 requirement)

`types/plc_document.ts` defines:

- `@context` MUST contain `DID_V1_CONTEXT` and `MULTIKEY_CONTEXT`.
- `verificationMethod` entries MUST have `type: "Multikey"` when
  carrying Dina's signing key; `publicKeyMultibase` is the canonical
  form.
- The signing key's verification-method fragment is
  `DINA_SIGNING_FRAGMENT` (= `#dina_signing`). Readers MUST also
  accept the legacy `#dina-signing` form for backward compat.
- Messaging-service endpoint fragment is `DINA_MESSAGING_FRAGMENT`
  (= `#dina_messaging`), same backward-compat rule applies.
- Service-endpoint `type` is the literal `SERVICE_TYPE_MSGBOX`
  (= `"DinaMsgBox"`). The pre-0.16 `DinaDirectHTTPS` alternative was
  removed; no Home Node ever published it and direct delivery could
  not reach NAT'd peers.

## 9. Constants (L1 requirement)

Every string / number in `constants.ts` is on-the-wire. An
implementation MUST re-declare the same literal values. The
`@dina/protocol` CI has a test that compares the constants file
against the published fixtures — your port SHOULD have an
equivalent gate.

Default port numbers (`DEFAULT_CORE_PORT = 8100`,
`DEFAULT_BRAIN_PORT = 8200`, `DEFAULT_MSGBOX_PORT = 7700`) are
defaults only; operators may override via env vars. Your port must
default to the same values so unconfigured peers find each other.

### 9.1 D2D scenarios (L1 requirement)

`D2D_SCENARIOS` declares the six policy buckets every D2D message
type belongs to:

```
['presence', 'coordination', 'social', 'safety', 'trust', 'service']
```

Sharing policies are stored per-(contact, scenario), so partner
Home Nodes MUST agree on the namespace. Each language port mirrors
the list and the message-type → scenario mapping (Go:
`domain/message.go::MsgTypeToScenario`). Adding a scenario is a
wire break — bump the protocol minor and update §15.

Mapping (frozen):

| Message type            | Scenario       |
| ----------------------- | -------------- |
| `presence.signal`       | `presence`     |
| `coordination.request`  | `coordination` |
| `coordination.response` | `coordination` |
| `coordination.booked`   | `coordination` |
| `commitment.option`     | `coordination` |
| `commitment.consent`    | `coordination` |
| `social.update`         | `social`       |
| `safety.alert`          | `safety`       |
| `trust.vouch.request`   | `trust`        |
| `trust.vouch.response`  | `trust`        |
| `service.query`         | `service`      |
| `service.response`      | `service`      |

## 10. Validators (L2 requirement)

`validators.ts` exports the three structural validators:

- `validateDinaMessage(obj)` — returns `null` on pass, string on fail.
- `validateCoreRPCRequest(obj)` — same.
- `validateAuthResponse(obj)` — same.

Error strings are part of the public API surface. Your port's
equivalent MUST return the same literal messages when asked about
the same failure mode; log aggregators grep on them. See
`__tests__/validators.test.ts` for the frozen list.

Timestamp skew: `created_time` is valid in the window
`[now - 300, now + 300]` seconds. Outside → error string
`"created_time too old"` or `"created_time too far in future"`.

## 11. Sealed-box encryption (L2 + L3 requirement)

D2D ciphertexts use libsodium's `crypto_box_seal` scheme —
anonymous (no sender crypto-auth; sender auth comes from the
Ed25519 signature around the envelope) and deterministic in its
nonce so the recipient can recompute it.

Wire layout:

```
sealed = eph_pub (32 bytes) || XSalsa20-Poly1305(shared, nonce, plaintext)
```

- `eph_pub` — fresh ephemeral X25519 public key, one per sealed message.
- `shared` — `X25519(eph_priv, recipient_pub)` on the sender,
  `X25519(recipient_priv, eph_pub)` on the receiver.
- `nonce` — `BLAKE2b-24(eph_pub || recipient_pub)`. **Not**
  `SHA-512(input)[:24]` (pre-#9 Go regression). Every libsodium
  binding derives this nonce the same way; hand-rolled
  implementations that don't are non-conforming.
- Ciphertext overhead is 48 bytes = 32 (ephemeral pub) + 16 (Poly1305 MAC).

Verification:

- `conformance/vectors/blake2b_24_sealed_nonce.json` — nonce
  formula, L2 (hash re-derivation, no private key needed).
- `conformance/vectors/nacl_sealed_box.json` — full encrypt /
  decrypt L3 round-trip: decrypt shipped ciphertexts with the
  shipped recipient private key, match plaintexts, confirm
  Poly1305 fails on any byte tamper.

See [`features/sealed-box.md`](./features/sealed-box.md) for the
field-by-field walkthrough.

### 11.1 Post-quantum hybrid sealed-box (`DPQ2`, L2 + L3 requirement, additive in v0.3.0)

To eliminate Harvest-Now-Decrypt-Later (HNDL) against classical X25519,
v0.3.0 adds `DPQ2`: a self-describing hybrid sealed-box combining
**X-Wing** (`X25519 + ML-KEM-768`, CFRG draft / NIST FIPS 203) with
`HKDF-SHA256` and `AES-256-GCM`.

Wire layout (`N + 1144` bytes):

```
DPQ2 = "DPQ2" (4) || 0x01 (1) || 0x00 (1) || key_id (2, uint16be)
       || enc (1120: ct_MLKEM768[1088] || ct_X25519[32])
       || AES-256-GCM(key, nonce, plaintext, aad) (N + 16)
```

where `kdf_salt = SHA-256(enc || recipient_pk)`, `okm = HKDF-SHA256(ss, kdf_salt, "dina:seal:v2:xwing-aes256gcm", 44)` (`key = okm[0..32]`, `nonce = okm[32..44]`), and `aad = header(8) || enc(1120) || SHA-256(recipient_pk)(32)`.

Home Nodes publish their active X-Wing key at `at://<did>/com.dinakernel.crypto.encryptionKey/self` signed by `#dina_signing`. Once a verified PQ key is seen for a peer or paired device, nodes MUST pin PQ and reject classical v1 downgrades.

Verification:

- `conformance/vectors/pqc_sealed_box_v2_kdf_aad.json` — L2 seed derivation, X-Wing combiner, KDF, AAD, and AES-256-GCM.
- `conformance/vectors/pqc_xwing_sealed_box.json` — L3 full X-Wing `DPQ2` decrypt + tamper-fail round-trip.

See [`features/pqc-sealed-box.md`](./features/pqc-sealed-box.md) and `docs/PQC_ARCHITECTURE.md`.

## 12. Cross-runtime round-trip (L3 + L4 requirement)

L3 round-trip test (external implementers SHOULD reproduce):

1. Take the fixture in `conformance/vectors/d2d_envelope_round_trip.json`
   (reference-produced bytes) and the companion Ed25519 vector in
   `ed25519_sign_verify.json`.
2. Parse + verify an Ed25519 signature over the frozen JSON bytes
   against the accompanying public key.
3. Mutate one field; verify the signature now fails.

L4 round-trip test:

1. Start a reference `@dina/home-node-lite-core` on loopback with
   your test DID's public key registered.
2. Your implementation sends a signed `CoreRPCRequest` wrapped in a
   DinaMessage via MsgBox.
3. Assert the reference Core returns the expected RPC response.

## 13. Version + backward compatibility

- **Protocol major** changes mean wire-breaking changes (key order,
  fragment names, serialisation semantics). Flagged in the release
  notes + requires implementers to bump.
- **Protocol minor** changes are additive: new optional fields, new
  enum values that older implementations can treat as "unknown".
- **Patch** changes don't touch the wire.

The current protocol version is carried in `@dina/protocol`'s
`package.json`. There is no wire-carried version header yet —
compat is declared via the package's major; wire-incompatible
changes require a flagged major bump + a release note naming every
affected vector. Implementations SHOULD record the `@dina/protocol`
version they target in their own build metadata so drift is
attributable.

## 14. Test vectors

The companion directory `packages/protocol/conformance/vectors/` ships
signed example bytes for every assertion above (task 10.4). A port
MUST pass its L1–L3 subset against those vectors; L4 vectors
describe the network-level exchange but require a live loopback.

## 15. Changelog to this document

- **2026-12-13 (Phase 2)** — **Hybrid ML-DSA-65 signatures (FIPS 204, additive in v0.3.0).**
  Adds optional `D2DPayload.s_pq` / `sig_key_id` (context `dina:d2d:sig:v2` over `SHA-256(canonicalJson) || SHA-256(ciphertext)`), optional HTTP auth header `X-Signature-PQ` (base64url ML-DSA-65, context `dina:http:auth:v2` over canonical request string), sealed backup v3 (context `dina:backup:copy:v2`), and the signed ATProto singleton record `com.dinakernel.crypto.signingKey` (`rkey = "self"`). Frozen L3 vector `pqc_mldsa65_hybrid_sig.json` added. ADDITIVE: classical Ed25519 paths remain unchanged for legacy peers; once a peer/device presents a verified ML-DSA-65 key, hybrid verification is pinned and missing/invalid PQ signatures fail closed.
- **2026-12-13** — **`DPQ2` post-quantum hybrid sealed-box + protocol minor bump (0.2.0 → 0.3.0, additive).**
  §11.1 defines `DPQ2` (`X-Wing = X25519 + ML-KEM-768`, `HKDF-SHA256`, `AES-256-GCM`, 1,144-byte overhead), optional `D2DPayload.v?: 1 | 2`, and the signed ATProto singleton record `com.dinakernel.crypto.encryptionKey` (`rkey = "self"`). Frozen vectors `pqc_sealed_box_v2_kdf_aad.json` (L2) and `pqc_xwing_sealed_box.json` (L3) added. ADDITIVE: v1 NaCl sealed boxes and all 12 prior frozen vectors are byte-identical and continue to coexist during migration. See `docs/PQC_ARCHITECTURE.md` and `features/pqc-sealed-box.md`.

- **2026-10-16** — **`commitment.consent` (additive).** One owner tells the
  other whether they agree to a summary of the promises kept between them
  being shared as trust data: `{v: 1, on, rev, at}`. `rev` rises with
  every change of the sender's switch (the change's time in milliseconds, or
  one past the last, whichever is larger, so a restore never numbers backwards); a receiver keeps only a `rev`
  newer than the last it kept, so a delayed or replayed message never undoes
  a newer one. An optional `ask` (32 lowercase hex), sent after the sender
  restored from a backup and forgot the receiver's word, asks the receiver to
  send its own switch again with `reply_to` set to that challenge; until such
  a reply comes, the restored sender keeps no word of the receiver's (a
  delayed message from before the restore never stands in for it). A summary may leave either
  node only when both have said yes, and it is counts alone, never a deal's
  terms. Scenario `coordination`; contact-only on receipt; never vaulted.
  COMMITMENT_KERNEL §13, §15 step 8.
- **2026-10-16** — **`commitment.option` (additive).** Smaller deals beneath
  a larger one, between known partners (COMMITMENT_KERNEL §6, §15 step 7):
  `{v: 1, kind, ...}` with kind `request` (`request_id, service_at, crates`,
  and `postal_code` only under the buyer's onward-sharing grant), `option`
  (a firm option: `option_id, request_id, service_at, crates, fee_minor,
currency: INR, issued_at, hold_until, lead_time_s, model_version`; the fee is
  the shipper's own asking price), `decline` (`request_id, reason: no_run |
no_price | full | too_soon | closed`), `acceptance` (`option_id,
accepted_at`), `receipt` (`option_id, answer: admitted |
arrived_after_grace, at` — the shipper's one stored answer, the same to
  every resend), `status_query` (`option_id`), and `fallback` (seller to
  buyer: `purchase_order_id, quote_id, alternative_id, at` — the run the order
  took ended without fault, and the order stands on the quote's own terms;
  the buyer keeps it only for its own order that named that partner-run
  version, from that order's supplier). An acceptance arriving by the hold's
  end plus 48 hours is admitted; later, the option has ended without fault. Scenario `coordination`; contact-only on receipt; never
  vaulted. A node on an earlier build refuses the unknown type, and nothing
  else changes.
- **2026-10-16** — **`coordination.booked` (additive).** A group plan's
  organiser tells each confirmed guest what the two of them agreed:
  `{v: 1, record_id, seq, state: booked | cancelled, title, slot,
organiser_did, guest_did, issued_at}` — one pair only, never another
  guest; organiser and guest differ. `seq` rises by one each time the
  organiser's word for the pair changes; a receiver keeps the highest it has
  seen, a cancellation included, and ignores the rest. The receiver binds
  `guest_did` to the DID the message was delivered to, never the inner `to`.
  Scenario `coordination`; contact-only on receipt; never vaulted (the
  receiver keeps it with a reminder). A node on an earlier build refuses the unknown type,
  and nothing else changes. COMMITMENT_KERNEL §15 step 6.

- **2026-07-12** — **plugin `presentation_hash` now covers `icon`,
  `homepage`, and `source_url`** (5th plugin adversarial review, #9). These
  phishing-relevant branding + outbound-link fields previously sat OUTSIDE the
  presentation digest, so a release could swap its icon or redirect its
  homepage/source to a look-alike site without producing a presentation-change
  receipt in Activity. Regenerated the `golden_weather_runner_manifest`
  `presentation_hash` frozen vector (`f43f0dc0…` → `4eb20c60…`). Plugin lexicons
  are pre-release/unwired (no external implementations pin plugin digests yet),
  so this rides the existing pre-release plugin surface with no separate version
  bump. `install_scope_hash` / `behavior_hash` / per-capability hashes are
  unchanged.

- **2026-04-22** — initial draft accompanying the scaffold for task
  10.4. Content pinned against `@dina/protocol` at this repo's HEAD.
- **2026-04-22** — added §11 sealed-box section; renumbered §12–16;
  fixed vector-filename references (`canonical_sign.json` →
  `canonical_request_string.json`, `dina_message.json` →
  `d2d_envelope_round_trip.json`); removed stale claim that a
  wire-carried version header would land in task 10.14.

- **2026-05-31** — **public NSID namespace rename + protocol minor
  bump (0.0.1 → 0.1.0).** All ATProto record collections and xRPC
  method IDs moved from `com.dina.*` to `com.dinakernel.*` (the org
  segment only — the `peerlens` / `service` / `trust` / `identity`
  sub-namespaces and all field shapes are unchanged). Reason:
  ATProto NSIDs are reverse-DNS; `com.dina.*` implies control of
  `dina.com`, but the project controls `dinakernel.com`. This is a
  wire-format change (collection names are on the wire), hence the
  minor bump — done pre-release, so no compatibility aliases or
  migration are shipped. The frozen conformance vectors under
  `conformance/vectors/` are unaffected (none referenced a
  `com.dina.*` NSID).

- **2026-06-03** — **`service.offer` D2D message family added + protocol
  minor bump (0.1.0 → 0.2.0).** Adds a TENTH V1 message type,
  `service.offer` (`MSG_TYPE_SERVICE_OFFER`), with body `ServiceOfferBody`
  and validator `validateServiceOfferBody`. A provider proactively shares a
  `known_only` listing (never on PDS/AppView) with a single contact over the
  direct D2D relationship; the body is self-contained (capability + params/
  result schema + schema_hash + the listing's `service_uri`) so the recipient
  can call it later without any network lookup. Classified EPHEMERAL re: the
  vault (not staged as a vault item) — the recipient persists it as CONTACT
  metadata instead. ADDITIVE change: the nine existing families, all field
  shapes, and every frozen conformance vector under `conformance/vectors/`
  are unchanged (no vector referenced `service.offer`), hence a minor bump.
  Ports that do not implement `service.offer` simply never send/accept it;
  receiving an unknown type was already a drop, so forward-compat holds.

- **2026-06-03** — **grant-based authorization for `known_only` (within the
  v0.2.0 minor bump above; pre-release greenfield, no separate version).**
  `ServiceOfferBody.grant_id` (required) replaces the earlier `offer_id`: an
  offer DELIVERS a provider-issued grant, identified by `grant_id`.
  `ServiceQueryBody.grant_id` (optional) added: the requester echoes the grant
  it is exercising. `grant_id` is a SELECTOR, NOT a secret — provider-side
  authorization is `grant_id` AND the transport-authenticated caller DID (the
  grant must be granted to that DID, for the listing + capability, and active).
  A `known_only` listing executes ONLY against a matching active grant; public/
  unlisted authorize by listing/URI rules and ignore `grant_id`. ADDITIVE field
  changes only; frozen vectors unaffected (none reference `service.offer`/
  `grant_id`).

- **2026-08-18** — **`commerce.trade` D2D message family added
  (additive).** Adds a THIRTEENTH V1 message type, `commerce.trade`
  (`MSG_TYPE_COMMERCE_TRADE`), carrying one khata document
  (TRADE_FIRST_STRATEGY §4.2) as `{kind, document}` where `kind` ∈
  {`delivery_note`, `delivery_receipt`, `payment_note`, `payment_ack`}.
  Both trading directions use it; the receiver admits it only from an
  established contact and re-verifies the document against its own
  retained order/note before retaining it in the TRADE LEDGER — never the
  vault (classified EPHEMERAL re: the vault, the `service.offer`
  precedent). The document shapes and their `dina:commerce:trade:v1:`
  digest domains live in `@dina/commerce-protocol`, not here; this entry
  records only the envelope family. ADDITIVE: the twelve existing
  families, all field shapes, and every frozen conformance vector are
  unchanged. Ports that do not implement it never send it, and receiving
  an unknown type was already a drop, so forward-compat holds.

- **2026-10-02** — **MsgBox relay features + delete-on-ack (additive).**
  §7: `auth_response` and `auth_success` gain an optional `features`
  string array (`AuthResponseFrame.features`, `AuthSuccessFrame.features`);
  new §7.1 defines the `ack` feature, the client-to-relay `{"type":"ack",
"id","from_did"}` frame, and that a relayed cancel carries a relay-minted
  `id`. ADDITIVE: a client that sends no `features` and a relay that grants
  none behave exactly as before (delete-on-write), the three-frame
  handshake and its signed payload are unchanged, and no frozen
  conformance vector covers these frames. The strict "anything else closes
  with 1008" rule now explicitly excepts the optional `features` array.

- **2026-10-08** — **Service presence record (additive).** New AT-Proto
  collection `com.dinakernel.service.presence` (rkey `self`):
  `{v: 1, n, listings: [{rkey, cid}], complete}`, validated by
  `validateServicePresenceRecord`, plus `MAX_PUBLISHED_LISTINGS` (100). A
  node with published listings renews it about once a day; AppView judges
  liveness by when it received the renewals. ADDITIVE: no envelope, field or
  frozen vector changes; a port that never writes the record is treated as
  an older release.

## 16. See also

- [`README.md`](../README.md) — `@dina/protocol` implementer
  overview (narrative).
- [`../INVENTORY.md`](../INVENTORY.md) — per-file inventory with
  extraction provenance.
- [`../src/`](../src/) — the source of truth.
- [`../conformance/vectors/`](../conformance/vectors/) — frozen
  test vectors.
- Home Node Lite task plan: `docs/HOME_NODE_LITE_TASKS.md` Phase 10.
