# Post-Quantum Cryptography (PQC) Migration Architecture

> **Status:** Implemented (2026-12-13) — Phase 1 (Hybrid X-Wing `DPQ2` encryption) and Phase 2 (Hybrid FIPS 204 ML-DSA-65 signatures) implemented on branch `feature/post-quantum-crypto` across `@dina/protocol`, `@dina/core`, `@dina/home-node`, `apps/home-node-lite`, `apps/mobile`, and Python `cli/` (`dina-agent`).
>
> **Scope:** Full Dina TypeScript stack (`@dina/protocol`, `@dina/core`, `@dina/home-node`, `@dina/crypto-node`, `@dina/crypto-expo`, `apps/mobile`, `apps/home-node-lite`, `appview/`), Go relay (`msgbox/`), and Python external agent CLI (`cli/` / `dina-agent`).
>
> **Normative language:** `MUST`, `MUST NOT`, `SHOULD`, and `MAY` have their RFC 2119 meanings.
>
> **Standards pinned:**
> - **NIST FIPS 203** (ML-KEM-768)
> - **IETF CFRG X-Wing** (`draft-connolly-cfrg-xwing-kem`: hybrid X25519 + ML-KEM-768 KEM)
> - **NIST FIPS 204** (ML-DSA-65) — Phase 2 hybrid signatures
> - **NIST SP 800-38D** (AES-256-GCM) & **RFC 5869** (HKDF-SHA256)
>
> **Order of authority:** `README.md`, `ARCHITECTURE.md`, `SECURITY.md`, `packages/protocol/docs/conformance.md`, then this document.

---

## 1. Executive Summary

Dina's security thesis is **Absolute Loyalty enforced by math**: the human holds the master seed, and no intermediary — not MsgBox, not AppView, not a PDS, not a network observer — can read private messages or vaults.

An audit of Dina's shipping cryptographic surface shows a sharp asymmetry in quantum exposure:

1. **Data at rest is already post-quantum safe.** Vault encryption (`SQLCipher AES-256`), per-persona key derivation (`HKDF-SHA256`), master seed wrapping (`Argon2id` + `AES-256-GCM`), sealed backup encryption (`AES-256-GCM`), and the 256-bit BIP-39 master seed all retain ≥ 128 bits of post-quantum security against Grover's algorithm. **None of these need to change.**
2. **Confidentiality in transit has an immediate Harvest-Now-Decrypt-Later (HNDL) gap.** Both **D2D messaging** (`packages/core/src/d2d/envelope.ts`) and **MsgBox RPC tunneling** (`packages/core/src/relay/rpc_envelope.ts`, `cli/src/dina_cli/transport.py`) currently use classical-only **X25519** (`crypto_box_seal`). Any adversary recording ciphertext on MsgBox or the wire today can decrypt those D2D messages and RPC vault responses years later once a Cryptographically Relevant Quantum Computer (CRQC) exists.
3. **Signatures are not vulnerable to HNDL**, only to real-time forgery once a CRQC exists. Dina-internal signatures (D2D inner signatures, Core↔Brain & device HTTP auth, sealed backups, commerce trade documents) can migrate to **hybrid Ed25519 + ML-DSA-65** in Phase 2. External ecosystem boundaries (`did:plc` / `plc.directory`, AT Protocol PDS repo commits, UCP `ES256`, A2A external cards, and browser WebCrypto non-extractable owner keys) are constrained by upstream standards and must remain classical until those ecosystems adopt PQC.

### Design Choices at a Glance

| Decision | Choice | Why |
|---|---|---|
| **Posture** | **Hybrid PQC** (classical + NIST PQ), never PQ-only | If either primitive breaks (implementation bug or quantum advance), the other holds. Matches NIST, CFRG, Signal PQ3/PQXDH, Apple PQ3, and TLS `X25519MLKEM768`. |
| **Phase 1 KEM** | **X-Wing** (`X25519 + ML-KEM-768`) + `HKDF-SHA256` + `AES-256-GCM` (`DPQ2` wire format) | IETF CFRG standard combiner (no bespoke KEM glue); dedicated encryption-only X25519 key (eliminates Ed25519↔X25519 key reuse); pure-JS support in `@noble/post-quantum`; +1,144 B overhead fits easily inside MsgBox's 1 MiB cap. |
| **Seed compatibility** | **Deterministic HKDF branch** from existing 256-bit BIP-39 master seed | Zero mnemonic breakage; existing 24 words recover all PQ keys; cryptographically independent of SLIP-0010 signing keys and per-persona SQLCipher DEKs. |
| **Key publication** | Signed ATProto PDS record `com.dinakernel.crypto.encryptionKey` (rkey `self`) + setup-code / pairing exchange for devices | `plc.directory` enforces strict `did:key` codecs and op-size limits and cannot safely carry a 1,216-byte X-Wing key today. PDS records are signed by the user's repo and repo-proof verifiable via `@dina/home-node/repo_proof_chain`. |
| **Rollout & safety** | Self-describing `DPQ2` binary envelope, automatic v1/v2 coexistence, **TOFU-style PQ pinning (anti-downgrade)** | Zero flag-day break for older nodes or CLI versions, while preventing an active MITM or compromised relay/PDS from silently downgrading a PQ-capable peer back to classical v1. |
| **MsgBox relay** | **Zero binary changes required** | MsgBox forwards `raw` envelope bytes verbatim (`msgbox/internal/handler.go:134-160`) with `MaxPayloadSize = 1 MiB` (`handler.go:22`). |
| **Phase 2 Signatures** | **Hybrid Ed25519 + ML-DSA-65** (FIPS 204) on Dina-controlled paths | Additive fields/headers (`s_pq`, `X-Signature-PQ`, `.dina` v3) after Phase 1 lands cleanly. |

---

## 2. Cryptographic Inventory of Dina Today

Every cryptographic primitive currently in the shipping codebase, mapped to its quantum status:

| # | Surface | Current Algorithm | Code Reference | Quantum Exposure | Migration Phase |
|---|---|---|---|---|---|
| 1 | Master Seed | 256-bit BIP-39 (24 words) | `packages/core/src/crypto/bip39.ts` | Safe (128-bit PQ entropy) | None (root for new HKDF PQ branch) |
| 2 | Seed wrapping at rest | Argon2id (128 MB, t=3, p=4) + AES-256-GCM | `packages/core/src/crypto/argon2id.ts`, `aesgcm.ts` | Safe (symmetric 256-bit) | None |
| 3 | Per-persona SQLCipher vaults | HKDF-SHA256 → 256-bit DEK → SQLCipher AES-256 | `packages/core/src/crypto/hkdf.ts` | Safe (symmetric 256-bit) | None |
| 4 | Interactive-run AEAD store | AES-256-GCM | `packages/core/src/crypto/aead.ts` | Safe (symmetric 256-bit) | None |
| 5 | Sealed backups (confidentiality) | HKDF-SHA256 → AES-256-GCM | `packages/core/src/backup/keys.ts`, `sealed.ts` | Safe (confidentiality) | Phase 2 (inner sig) |
| 6 | **D2D message encryption** | NaCl `crypto_box_seal` (X25519 + XSalsa20-Poly1305, BLAKE2b-24 nonce) | `packages/core/src/crypto/nacl.ts`, `packages/core/src/d2d/envelope.ts` | **CRITICAL — HNDL vulnerable** | **Phase 1 (X-Wing `DPQ2`)** |
| 7 | **MsgBox RPC encryption** (CLI/agent/plugin ↔ Core) | NaCl `crypto_box_seal` (X25519 + XSalsa20-Poly1305) | `packages/core/src/relay/rpc_envelope.ts`, `msgbox_handlers.ts`, `cli/src/dina_cli/transport.py` | **CRITICAL — HNDL vulnerable** | **Phase 1 (X-Wing `DPQ2`)** |
| 8 | Transport TLS (Caddy ↔ clients/peers) | TLS 1.3 (Caddy / Go / Node / OS) | `deploy/managed/infra/` | **HNDL if classical ECDHE only** | **Phase 1 (enable `X25519MLKEM768` at Caddy edge)** |
| 9 | D2D inner signatures | Ed25519 over canonical `DinaMessage` JSON | `packages/core/src/d2d/signature.ts` | Live forgery only (not HNDL) | Phase 2 (hybrid ML-DSA-65) |
| 10 | Core↔Brain / Device / CLI HTTP auth | Ed25519 over canonical request string (`X-Signature`) | `packages/core/src/auth/`, `packages/protocol/src/canonical_sign.ts`, `cli/src/dina_cli/signing.py` | Live forgery only | Phase 2 (hybrid `X-Signature-PQ`) |
| 11 | MsgBox WebSocket auth handshake | Ed25519 over `AUTH_RELAY\n{nonce}\n{ts}` | `msgbox/internal/auth.go`, `packages/protocol/src/types/auth_frames.ts` | Live forgery only (short-lived challenge) | Phase 2b (optional negotiated feature `"pq-auth"`) |
| 12 | Sealed backup inner signature | Ed25519 (`dina:backup:copy:v1\n`) | `packages/core/src/backup/sealed.ts` | Live forgery only (long-lived artifact) | Phase 2 (`.dina` v3 hybrid sig) |
| 13 | Commerce trade docs & invites | Ed25519 (`dina:commerce:trade:v1:`) | `packages/commerce-protocol/` | Live forgery only | Phase 2 (additive PQ sig field) |
| 14 | `did:plc` genesis/rotation & ATProto repo | secp256k1 (`m/9999'/2'/0'`) + ATProto PDS | `packages/core/src/identity/plc_update.ts` | **Upstream-constrained** | Phase 3 (track ATProto/PLC PQC spec) |
| 15 | UCP / A2A external interop | ES256 (P-256, RFC 9421) / Ed25519 JWS | `packages/ucp/`, `packages/a2a/` | **Upstream-constrained** | Phase 3 (track UCP / A2A PQC spec) |
| 16 | Browser WebCrypto owner device | Non-extractable WebCrypto Ed25519 | `apps/home-node-lite/` (`/app/`) | **Upstream-constrained** (WebCrypto lacks ML-DSA) | Phase 3 (track W3C WebCrypto PQC) |

---

## 3. Threat Model & Invariants

### 3.1 Threats In Scope
- **T1 — Passive Harvest-Now-Decrypt-Later (HNDL):** A network observer or compromised MsgBox relay records encrypted D2D envelopes and MsgBox RPC request/response pairs today and stores them until a CRQC can break X25519.
- **T2 — Active Downgrade Attack:** An attacker (network MITM, compromised MsgBox, or compromised/stale PDS mirror) strips or suppresses a peer's PQ public key so the sender falls back to classical v1 `crypto_box_seal` (X25519).
- **T3 — Key Substitution / Unknown-Key-Share / Header Tampering:** An attacker splices a different header, suite ID, key generation, or recipient key into a sealed-box envelope.
- **T4 — Cross-Branch Key Leakage:** Compromise of a PQ decapsulation key must not leak any Ed25519 signing key, secp256k1 PLC rotation key, backup key, or SQLCipher vault DEK (and vice versa).
- **T5 — Future Real-Time Forgery (Phase 2):** Once a CRQC can forge Ed25519 in real time, an attacker attempts to spoof D2D messages, paired-device RPC calls, or backup archives.

### 3.2 Normative Invariants

- **PQC-I1 — Hybrid security floor.** Every PQ encryption scheme MUST combine a classical primitive (`X25519`) and a NIST-standardized PQ primitive (`ML-KEM-768`) via a recognized combiner (`X-Wing`). Every Phase 2 PQ signature MUST verify BOTH Ed25519 AND ML-DSA-65; failure of either fails verification.
- **PQC-I2 — Independent derivation branch.** PQ keys derive from the 256-bit master seed via `HKDF-SHA256` with a dedicated fixed salt (`PQ_SALT`) and domain-separated info strings — strictly independent of SLIP-0010 (`m/9999'`) and per-persona vault DEKs (`dina:vault:*`).
- **PQC-I3 — Separate encryption and signing keys.** `DPQ2` uses X-Wing's dedicated encryption-only X25519 + ML-KEM-768 keypair, never a birationally converted Ed25519 signing key.
- **PQC-I4 — Key-committing, context-bound AEAD.** Every `DPQ2` envelope binds its 8-byte header, full 1,120-byte X-Wing ciphertext `enc`, and `SHA-256(recipient_xwing_pk)` into BOTH the HKDF salt and the AES-256-GCM AAD. Any single-bit mutation in header, `enc`, or `ct_tag` MUST fail AEAD decryption.
- **PQC-I5 — Zero runtime dependencies in `@dina/protocol`.** `@dina/protocol` remains strictly dependency-free (`__tests__/dep_hygiene.test.ts`). Wire codecs, header parsers, constants, and validators live in `@dina/protocol`; cryptographic operations are injected via callbacks and implemented in `@dina/core` / platform adapters / `cli/`.
- **PQC-I6 — No silent downgrade once PQ-pinned.** Once a Home Node or CLI observes a verified PQ public key for a peer DID or paired device, it pins `pq_required = true` for that peer/device. Subsequent key lookups that omit the PQ key MUST fail closed (never silently fall back to v1 NaCl) unless the owner explicitly resets the pin.
- **PQC-I7 — Single-mnemonic recovery.** Restoring a Home Node from its 24-word BIP-39 mnemonic MUST deterministically regenerate the exact same X-Wing (and Phase 2 ML-DSA-65) keypair for every generation `gen` without requiring any extra backup material.
- **PQC-I8 — No PII in logs, no private keys on wire.** Audit/debug logs record only metadata (`suite`, `key_id`, `version`, `byte_len`, `downgrade_blocked`), never plaintext, shared secrets, or raw decapsulation keys.
- **PQC-I9 — MsgBox stays zero-knowledge and unchanged.** MsgBox never parses `DPQ2` ciphertext or holds PQ keys; `DPQ2` envelopes fit well within MsgBox's 1 MiB `MaxPayloadSize`.
- **PQC-I10 — Frozen cross-language conformance vectors.** Every byte-level derivation (HKDF schedule, AAD, X-Wing encaps/decaps, full `DPQ2` round-trip, and Phase 2 hybrid signatures) MUST be pinned in `packages/protocol/conformance/vectors/` and verified by both the TypeScript Jest suite and the Python `cli/` pytest suite.

---

## 4. Phase 1 — Hybrid Post-Quantum Encryption (`DPQ2` / X-Wing)

Phase 1 eliminates the Harvest-Now-Decrypt-Later threat across **all D2D messaging** and **all MsgBox RPC traffic** (CLI, external agents, runner plugins, staff devices).

### 4.1 Key Derivation

#### Home Node Keys (deterministic from Master Seed)

Beside Dina's three existing seed branches (SLIP-0010 signing tree, HKDF vault DEKs, and HKDF backup keys in `packages/core/src/crypto/hkdf.ts`), we add a **fourth independent HKDF-SHA256 branch** using a fixed salt (matching `BACKUP_SALT`'s single-mnemonic recovery property in `packages/core/src/backup/keys.ts`):

```text
PQ_SALT = SHA-256(UTF8("dina:pq:salt:v1"))          // 32 bytes, fixed constant

xwing_seed(gen) = HKDF-SHA256(
  ikm  = masterSeed,                                 // 32 bytes (first 32 bytes of BIP-39 seed, same as vault/backup)
  salt = PQ_SALT,                                    // 32 bytes
  info = UTF8("dina:pq:xwing:v1:" + gen),            // gen is decimal uint16: "0", "1", ...
  len  = 32                                          // 32-byte X-Wing seed per CFRG X-Wing §5.2
)
```

From `xwing_seed(gen)` (32 bytes), X-Wing `KeyGen_internal(seed)` (per `draft-connolly-cfrg-xwing-kem`) expands via `SHAKE256(seed, 96)`:
- `mlkem_d = expanded[0..32]`, `mlkem_z = expanded[32..64]` → `ML-KEM-768.KeyGen_internal(d, z)` → `(ek_M [1184 B], dk_M [2400 B])`
- `sk_X = expanded[64..96]` → `pk_X = X25519(sk_X, basepoint)` (`32 B`)
- **X-Wing public key (`pk`):** `ek_M (1184 B) || pk_X (32 B)` = **1,216 bytes**
- **X-Wing secret key (`sk`):** kept as the 32-byte `xwing_seed(gen)` (expanded on unlock into RAM and zeroed on lock)

Key rotation increments `gen` (`0 → 1 → 2`, stored in `identity.sqlite` `kv_store` as `pq_xwing_gen`). During a rotation grace window, Core keeps decapsulation keys for `{gen, gen - 1}` in RAM and selects the exact key in O(1) via the `key_id` field in the `DPQ2` header.

#### Paired Device Keys (`dina-agent` CLI, runner plugins, staff devices)

Paired devices do not hold the Home Node's master seed; each generates its own random 32-byte `xwing_seed` locally via OS CSPRNG at `dina configure` (stored at mode `0600` beside `cli_identity.pem` in `~/.dina/cli/`), with `key_id = 0` (incremented if the device rotates its local encryption key).

### 4.2 Wire Format: `DPQ2` Hybrid Sealed Box

Every `DPQ2` sealed box is a self-describing binary blob:

```text
Offset   Len    Field
──────   ────   ──────────────────────────────────────────────────────────────────
0        4      MAGIC   = 0x44 0x50 0x51 0x32  (ASCII "DPQ2")
4        1      SUITE   = 0x01                 (X-Wing + HKDF-SHA256 + AES-256-GCM)
5        1      FLAGS   = 0x00                 (reserved; receivers MUST reject != 0x00)
6        2      KEY_ID  = uint16be             (recipient PQ key generation; default 0x0000)
8        1120   ENC     = X-Wing ciphertext    (ct_M[1088] || ct_X[32])
1128     N+16   CT_TAG  = AES-256-GCM(key, nonce, plaintext, aad)  (ciphertext || 16-byte GCM tag)
──────   ────   ──────────────────────────────────────────────────────────────────
Total overhead = 1,144 bytes (vs 48 bytes for v1 NaCl). Minimum valid length = 1,144 bytes (empty plaintext).
```

#### Encryption Algorithm (`sealEncryptV2`)

Inputs: `plaintext: Uint8Array`, `recipientPk: Uint8Array (1216 B)`, `keyId: uint16 (default 0)`.

1. Validate `recipientPk.length === 1216` and `0 <= keyId <= 0xFFFF`.
2. Build 8-byte `header`: `[0x44, 0x50, 0x51, 0x32, 0x01, 0x00, (keyId >> 8) & 0xff, keyId & 0xff]`.
3. Run X-Wing encapsulation: `(enc [1120 B], ss [32 B]) = XWing.Encaps(recipientPk)`.
   - Internally, per CFRG X-Wing:
     - `(ct_M, ss_M) = ML-KEM-768.Encaps(pk_M)`
     - `eph_X ← random(32)`, `ct_X = X25519(eph_X, pk_X)`, `ss_X = X25519(eph_X, pk_X)` (rejecting all-zero `ss_X` / low-order points per RFC 7748!)
     - `ss = SHA3-256(ss_M || ss_X || ct_X || pk_X || 0x5c2e2f2f5e5c)`
4. Compute recipient key commitment:
   - `pk_hash = SHA-256(recipientPk)` (32 bytes)
5. Derive key and deterministic single-use nonce (HPKE Base-mode pattern):
   - `kdf_salt = SHA-256(enc || recipientPk)` (32 bytes)
   - `okm = HKDF-SHA256(ikm = ss, salt = kdf_salt, info = UTF8("dina:seal:v2:xwing-aes256gcm"), len = 44)`
   - `aead_key = okm[0..32]` (32 bytes)
   - `aead_nonce = okm[32..44]` (12 bytes)
6. Build key-committing AAD:
   - `aad = header (8 B) || enc (1120 B) || pk_hash (32 B)` (1,160 bytes)
7. Encrypt:
   - `ct_tag = AES-256-GCM.Encrypt(aead_key, aead_nonce, plaintext, aad)`
8. Output: `header || enc || ct_tag`.

#### Decryption Algorithm (`sealDecryptV2` & `sealDecryptAuto`)

1. Check if `ciphertext.length >= 1144` AND `ciphertext[0..4] === "DPQ2"` AND `ciphertext[4] === 0x01` AND `ciphertext[5] === 0x00`.
   - If YES → parse `keyId = uint16be(ciphertext[6..8])`, look up matching recipient X-Wing keypair `(pk, sk)` for `keyId`, run `ss = XWing.Decaps(sk, enc)`, recompute `pk_hash`, `kdf_salt`, `okm`, `aad`, and decrypt `AES-256-GCM`.
   - Note on `DPQ2` magic collision: a random v1 NaCl ciphertext starts with a 32-byte random X25519 public key; matching 6 fixed bytes (`"DPQ2" || 0x01 || 0x00`) happens with probability `2^-48`. If `DPQ2` decryption fails AND legacy v1 is permitted for this peer/device (not PQ-pinned), fallback to v1 NaCl decryption is allowed; if PQ-pinned, **fail closed**.
   - If NO (not `DPQ2` header):
     - If peer/device is **PQ-pinned** (or global policy is `pq_only`), **reject immediately** with `DowngradeRejectedError` and audit log `pq_downgrade_rejected`.
     - Otherwise decrypt via legacy v1 `sealDecryptWithScheme` (`nacl.ts`) and return `{ plaintext, scheme: 'v1-blake2b' | 'v1-sha512' }`.
2. **Response mirroring (MsgBox RPC):** Extending `sealDecryptWithScheme` in `packages/core/src/relay/msgbox_handlers.ts`:
   - If the inbound RPC request arrived as `v2-xwing`, Core MUST encrypt the RPC response using `v2-xwing` to the device's registered `xwing_public_key`.
   - If the inbound RPC request arrived as `v1-blake2b` / `v1-sha512` (legacy CLI) and the device is NOT PQ-pinned, Core mirrors v1 as today.

### 4.3 Impact on D2D & MsgBox RPC Envelopes

#### D2D Envelope (`packages/core/src/d2d/envelope.ts`)

Current `D2DPayload`:
```json
{ "c": "<base64(sealed_bytes)>", "s": "<hex(ed25519_sig)>" }
```

Phase 1 `D2DPayload` (fully backward-compatible additive change):
```json
{ "v": 2, "c": "<base64(DPQ2_sealed_bytes)>", "s": "<hex(ed25519_sig)>" }
```
- `c` carries the self-describing `DPQ2` blob; `v: 2` is an explicit hint (ignored by v1 parsers, validated against `c`'s header by v2 parsers: if `v === 2` then `c` MUST be `DPQ2`).
- `s` continues to carry the Ed25519 signature over `buildMessageJSON(msg)` in Phase 1 so `d2d_envelope_round_trip.json` stays untouched.
- **Outer MsgBox frame** (`type: "d2d"`, `ciphertext: JSON.stringify(D2DPayload)`): unchanged. Overhead grows by ~1.5 KB base64 (~0.15% of MsgBox's 1 MiB limit).

#### MsgBox RPC Envelope (`packages/core/src/relay/rpc_envelope.ts`, `cli/src/dina_cli/transport.py`)

Current outer MsgBox RPC envelope:
```json
{
  "type": "rpc",
  "id": "<rid>",
  "from_did": "<did>",
  "to_did": "<did>",
  "direction": "request|response",
  "expires_at": 1760000000,
  "ciphertext": "<base64(sealed_bytes)>"
}
```
- **Zero outer envelope schema change!** `ciphertext` is simply `base64(DPQ2_sealed_bytes)`.
- `msgbox/internal/handler.go` does not inspect `ciphertext` and forwards the raw WebSocket frame untouched.

### 4.4 Public-Key Publication & Discovery

#### Why NOT `plc.directory` `verificationMethods`?
`plc.directory` validates `verificationMethods` against AT Protocol's supported `did:key` multicodec allowlist (`secp256k1` `0xe7`, `P-256` `0x1200`, `Ed25519` `0xed`) and enforces strict PLC operation size limits. Publishing a 1,216-byte X-Wing key inside a `did:plc` operation would be rejected by `plc.directory` today.

#### Solution A — Home Node D2D Discovery: Signed ATProto PDS Record

Every Home Node with a PDS publishes a singleton record in its own ATProto repository (mirroring `com.dinakernel.service.presence` / `self` from `conformance.md` §15):

- **Collection:** `com.dinakernel.crypto.encryptionKey`
- **Record key (`rkey`):** `self`
- **Schema:**
```json
{
  "$type": "com.dinakernel.crypto.encryptionKey",
  "v": 1,
  "active": {
    "suite": "xwing-aes256gcm",
    "key_id": 0,
    "public_key_b64": "<standard base64 of 1216-byte X-Wing pk>",
    "created_at": "2026-12-13T00:00:00Z"
  },
  "previous": [
    {
      "suite": "xwing-aes256gcm",
      "key_id": 0,
      "public_key_b64": "...",
      "retired_at": "..."
    }
  ],
  "dina_sig": "<hex Ed25519 signature by #dina_signing over canonical JSON of {v, did, active, previous}>"
}
```

**Why `dina_sig` + repo proof (defense in depth)?**
1. The record lives in the peer's signed ATProto MST repo (`com.atproto.sync.getRecord` Merkle proof verified by `@dina/home-node/repo_proof_chain` against the peer's `did:plc` `#atproto` key — **a compromised PDS or AppView cannot forge it**).
2. In addition, `dina_sig` signs `UTF8("dina:crypto:encryptionKey:v1\n" + canonicalJson({ v, did, active, previous }))` with the peer's `#dina_signing` Ed25519 key (from their `did:plc` doc). This allows lightweight clients like Python `cli/` (which may fetch the record via `com.atproto.repo.getRecord` or AppView without a full CAR/MST parser) to **cryptographically verify** that the `did:plc` owner authorized that exact X-Wing public key!
3. **AppView indexing (optional fast path):** AppView can index `com.dinakernel.crypto.encryptionKey` from Jetstream and serve it via `com.dinakernel.crypto.getEncryptionKey?did=...`, returning the verbatim record (including `dina_sig`). Clients MUST ALWAYS verify `dina_sig` against the peer's `#dina_signing` key from `plc.directory` — AppView is untrusted relay metadata only (same rule as A2A-I13).
4. **Offline / `did:key`-only Home Nodes (no PDS):** Exchange X-Wing public keys out-of-band via the setup code / pairing ceremony (below) or D2D contact invite.

#### Solution B — Paired Devices & `dina-agent` CLI (`setup_code.py` + `pairing/ceremony.ts`)

1. **Setup code (`dina1:` → additive optional field or `dina2:`):**
   - Look at `cli/src/dina_cli/setup_code.py:82`: `parse_setup_code` currently rejects `version != 1`, and ignores unknown fields in `v: 1`!
   - **Recommended:** Keep `dina1:` with `"v": 1` and add optional `"homenode_xwing_pub": "<base64url of 1216 B>"` (or `"homenode_xwing_key_id": 0`).
     - Wait — size check! A 1,216-byte key in base64url is **1,622 characters**. That is trivial for copy-paste (`dina configure`), slightly dense for a small QR code (QR Version 29–32 at L/M ECC — scannable, though denser than today's ~220-char QR).
     - **Alternative for QR compactness (see Open Question Q2):** Carry a 32-byte `homenode_xwing_pk_hash` (43 chars base64url) in the `dina1:` setup code! Then during `dina configure`:
       - If the Home Node has a `did:plc`, CLI fetches `com.dinakernel.crypto.encryptionKey`, verifies `dina_sig` AND `SHA-256(pk) === homenode_xwing_pk_hash`.
       - If `did:key`-only (no PDS), the Home Node returns its full `homenode_xwing_pub` in the signed pairing response (or embeds it in copy-paste setup code) and CLI verifies `SHA-256(pk) === homenode_xwing_pk_hash`!
       - **First pairing message (`/v1/pair/complete`)**: If `homenode_xwing_pub` is fetched via PDS (or embedded), even the pairing code itself is PQ-encrypted on the very first packet!
2. **Pairing completion (`POST /v1/pair/complete`):**
   - Device includes optional `"xwing_public_key_b64": "<base64(1216 B)>"` and `"xwing_key_id": 0` in the signed body.
   - Core stores `xwingPublicKey` and `xwingKeyId` on the `PairedDevice` row (`packages/core/src/devices/registry.ts` + SQLite `paired_devices` migration) and sets `pqPinned = true`.
   - Core returns its own `homenode_xwing_public_key_b64` and `homenode_xwing_key_id` in the pairing response (signed inside the RPC response by Core's `#dina_signing` key).
3. **Upgrade path for already-paired CLIs (no re-pairing required!):**
   - Add an authenticated Core endpoint `PUT /v1/devices/self/pq-key` (body `{ xwing_public_key_b64, xwing_key_id }`, signed by the device's existing Ed25519 key) that registers the device's X-Wing key and returns Core's active X-Wing public key (signed by Core's `#dina_signing` key).
   - When an upgraded `dina-agent` runs its first command against an upgraded Home Node, it checks if it has a cached `homenode_xwing_pub` — if not, it fetches/verifies it (from PDS or `PUT /v1/devices/self/pq-key`), registers its own X-Wing key, pins PQ locally, and uses `DPQ2` for every call thereafter.

### 4.5 Anti-Downgrade Policy (PQC-I6)

A hybrid rollout fails its security goal if an attacker can force peers back to classical v1:

| Peer / Device State | Outbound Encryption | Inbound `DPQ2` | Inbound v1 NaCl |
|---|---|---|---|
| **Unknown / Legacy** (no verified PQ key ever seen) | v1 NaCl (compat) | Accept + auto-upgrade pin | Accept |
| **PQ-Pinned** (verified PQ key observed at least once) | **MUST use `DPQ2`** (fail closed if key fetch fails) | Accept | **REJECT** (`pq_downgrade_rejected` audit event) |
| **Strict PQ-Only Mode** (opt-in setting, future default) | **MUST use `DPQ2`** | Accept | **REJECT** |

- **Contacts / D2D:** `contacts` table (and a `peer_pq_keys` cache in `identity.sqlite`) stores `{ did, suite, key_id, public_key_b64, pinned_at }` once a peer's signed `com.dinakernel.crypto.encryptionKey` record is verified.
- **Paired devices:** `paired_devices` stores `xwing_public_key_b64` + `pq_pinned = 1`.
- **Escape hatch:** Owner can explicitly clear a peer's PQ pin (with presence/confirmation) only in the extreme case where a contact intentionally downgrades software.

### 4.6 Library Selection & Runtime Footprint

#### TypeScript Stack (Node 22 + Expo/Hermes iOS & Android + RN-Web)
- **Package:** `@noble/post-quantum` (Paul Miller / Cure53-audited `@noble/*` family, matching `@noble/curves`, `@noble/ciphers`, `@noble/hashes` already in root `package.json`).
- **Module:** `@noble/post-quantum/hybrid.js` (`xwing`) and `@noble/post-quantum/ml-dsa.js` (`ml_dsa65` for Phase 2).
- **Zero native code:** Runs identically on Node 22, React Native Hermes (iOS & Android, no Podfile/NDK changes), and RN-Web.
- **Expected performance (ML-KEM-768 / X-Wing in pure JS):**
  - Node 22 (V8): ~0.3–1 ms per `keygen` / `encaps` / `decaps`.
  - Mobile Hermes (no JIT, AOT bytecode): ~5–15 ms per `encaps` / `decaps` — well under interactive latency budgets (D2D and RPC happen per message, not per frame), and MUST be benchmarked on a real iOS/Android device in `PQC-4`.
- **Bundle size:** `@noble/post-quantum` tree-shakes to ~25–35 KB minified for `xwing` (`ml_kem768` + `x25519` + `sha3`).

#### Python `dina-agent` CLI (`cli/pyproject.toml`)
Local check confirmed `cryptography==46.0.6` does **not** yet expose `mlkem` or `mldsa` (only classical `x25519`/`ed25519`/`ec`/`dh`/`dsa`/`rsa`), and system OpenSSL versions vary widely across macOS/Linux (e.g., macOS ships OpenSSL 1.1.1 / LibreSSL). Options for `cli/`:

| Option | Pros | Cons |
|---|---|---|
| **A (Recommended for Phase 1): `kyber-py`** (pure-Python FIPS 203 ML-KEM-768) + `cryptography` (`X25519`, `AESGCM`, `HKDF`) + stdlib `hashlib.sha3_256` | Zero native build deps (`pip install dina-agent` works on every OS/arch immediately); exact FIPS 203 compliance; ~2–5 ms per encaps/decaps in Python; tiny codebase easy to audit & pin against our frozen conformance vectors. | Not constant-time C/Rust (acceptable for CLI single-user local process? Needs explicit side-channel note in `SECURITY.md` — CLI runs on user's trusted machine, not a shared multi-tenant server). |
| **B: Rust-compiled wheel** (e.g. `pyo3` wrapper over RustCrypto `ml-kem` / `libcrux` or `pqcrypto`) | Constant-time, sub-millisecond. | Requires shipping prebuilt wheels for every OS/arch/Python version or requiring Rust toolchain at `pip install`. |
| **C: `liboqs-python`** | Broad NIST coverage. | Requires native `liboqs` shared library installed on host — breaks frictionless `pip install dina-agent`. |

**Recommendation:** Use a clean adapter boundary `cli/src/dina_cli/pqc.py` behind an interface (`xwing_keygen`, `xwing_encaps`, `xwing_decaps`) backed by **Option A (`kyber-py`)** initially (verified against all frozen `@dina/protocol` conformance vectors in `pytest`), and swap to `pyca/cryptography` native ML-KEM as soon as `cryptography` ships bundled OpenSSL 3.5+ ML-KEM support!

---

## 5. Phase 2 — Hybrid Post-Quantum Signatures (Ed25519 + ML-DSA-65)

Phase 2 protects Dina-controlled authentication and long-lived signed artifacts against future real-time quantum forgery, **without** breaking external ATProto/UCP/A2A compatibility.

### 5.1 Key Derivation

Reusing `PQ_SALT = SHA-256(UTF8("dina:pq:salt:v1"))`:

```text
mldsa65_seed(gen) = HKDF-SHA256(
  ikm  = masterSeed,
  salt = PQ_SALT,
  info = UTF8("dina:pq:mldsa65:v1:" + gen),
  len  = 32                                          // 32-byte ξ seed per FIPS 204 ML-DSA.KeyGen_internal
)
```

- **ML-DSA-65 (FIPS 204, NIST Level 3) sizes:**
  - Public key: **1,952 bytes**
  - Secret key: **4,032 bytes** (derived in RAM from 32-byte `mldsa65_seed(gen)`)
  - Signature: **3,309 bytes** (4,412 chars base64)
- **Publication:** Added as a sibling singleton PDS record `com.dinakernel.crypto.signingKey` (rkey `self`, signed by `#dina_signing` + ATProto repo proof), and exchanged on paired devices alongside `xwing_public_key_b64`.

### 5.2 Surfaces Migrated in Phase 2

1. **D2D Envelopes (`D2DPayload`):**
   - Add `"s_pq": "<base64(mldsa65_sig)>"` alongside `"s"` (Ed25519).
   - **Signing input for `s_pq`:** FIPS 204 `ML-DSA.Sign(sk, M, ctx)` with context `ctx = UTF8("dina:d2d:sig:v2")` over `M = SHA-256(canonical_dina_message_json) || SHA-256(DPQ2_ciphertext_bytes)`.
     - Binding `SHA-256(DPQ2_ciphertext_bytes)` closes a subtle classical weakness where `s` sits outside `c` without binding to the ciphertext, while still allowing `s` (Ed25519) to remain backward-compatible for `v1` receivers.
   - Verification rule: When a peer has a pinned `com.dinakernel.crypto.signingKey`, Core MUST verify **both** `s` (Ed25519) **and** `s_pq` (ML-DSA-65).
2. **Signed HTTP Requests (Core↔Brain, paired devices, CLI):**
   - Add header `X-Signature-PQ: <base64url(mldsa65_sig)>` alongside `X-Signature`.
   - Signed payload: exact same canonical string `{METHOD}\n{PATH}\n{QUERY}\n{TIMESTAMP}\n{NONCE}\n{SHA256_HEX(BODY)}` with FIPS 204 context `ctx = UTF8("dina:http:auth:v2")`.
   - Note on HTTP header size: 4,412-byte base64url header is well below Node/Fastify's default 16 KB `maxHeaderSize` and Caddy's limits.
3. **Sealed Backups (`.dina` Version 3):**
   - Bump `SEALED_BACKUP_VERSION` (`packages/core/src/backup/sealed.ts`) from `2` to `3`: keeps AES-256-GCM confidentiality (already PQ-safe), appends a 3,309-byte ML-DSA-65 signature beside the 64-byte Ed25519 signature over `dina:backup:copy:v2\n || canonicalJson(meta)`, derived from `HKDF-SHA256(masterSeed, BACKUP_SALT, "dina:backup:sign:mldsa65:v1", 32)`. Version 2 restores remain readable indefinitely.
4. **Commerce Trade Documents & Invites (`@dina/commerce-protocol`):**
   - Additive optional `signature_pq_b64` field on signed quotes, orders, delivery notes, payment acks, and term agreements, using domain `dina:commerce:trade:v2:`.
5. **MsgBox WebSocket Auth (Optional Phase 2b):**
   - Negotiated via `auth_response.features: ["ack", "pq-auth"]` (additive per `conformance.md` §7.1); low urgency since the challenge is ephemeral (seconds) and rides inside TLS 1.3.

### 5.3 Surfaces Intentionally Deferred (Upstream-Blocked)

These surfaces are **outside Dina's unilateral wire control** and stay classical until their respective ecosystems ratify PQC:
- **`did:plc` (`plc.directory`) & ATProto PDS repo commits** (`secp256k1` / `P-256`) — Dina will adopt ATProto's PQC key codec as soon as Bluesky/ATProto specifies it.
- **UCP merchant checkout** (`packages/ucp/`, RFC 9421 `ES256`) — controlled by the UCP council.
- **A2A external Agent Cards** (`packages/a2a/`, JWS `EdDSA`/`ES256`) — controlled by Linux Foundation A2A spec; Dina-to-Dina A2A directory records already have PDS repo proofs.
- **Web Owner Device key** (`apps/home-node-lite` `/app/`) — browser `SubtleCrypto` does not yet standardize non-extractable ML-DSA keys. (The web UI already connects over loopback / SSH tunnel / Tailscale.)

---

## 6. Phase 3 — Transport TLS, Agility & v1 Deprecation

1. **Edge TLS 1.3 Hybrid Key Exchange (`deploy/managed/infra/`):**
   - Ensure Caddy (built with Go ≥ 1.24, which enables `X25519MLKEM768` by default in `crypto/tls`) advertises `X25519MLKEM768` on `pds.*`, `mailbox.*`, `appview.*`, and `grants.*`. This protects PDS reads/writes, AppView queries, and MsgBox WebSocket metadata against HNDL at the transport layer as well.
2. **Algorithm Agility (`SUITE` registry in `DPQ2`):**
   - `0x01` = `xwing-aes256gcm` (X-Wing = X25519 + ML-KEM-768, HKDF-SHA256, AES-256-GCM)
   - `0x02` = reserved for future `xwing-xchacha20poly1305` or `mlkem1024-x448-aes256gcm` if NIST Level 5 is ever required.
3. **v1 Classical-Only Deprecation:**
   - Once mobile (iOS + Android), `home-node-lite`, and `dina-agent` have shipped Phase 1 for ≥ 2 release cycles and telemetry/audit confirms >99% `DPQ2` traffic, flip default policy for new pairings to `pq_required` and schedule removal of legacy `sha512` and `v1-blake2b` fallbacks in a major protocol bump.

---

## 7. Codebase Impact Map

| Package / App | Files Affected (Phase 1) | Summary of Changes |
|---|---|---|
| `packages/protocol/` | `src/constants.ts`, `src/pqc/` (new, zero-dep), `docs/conformance.md`, `docs/features/pqc-sealed-box.md`, `conformance/vectors/` | Wire constants (`DPQ2_MAGIC`, `DPQ2_SUITE_XWING_AES256GCM`, `PQC_ENCRYPTION_KEY_COLLECTION`), header parser/builder, AAD & KDF input builders, PDS record validator, frozen conformance vectors (L2 + L3). |
| `packages/core/` | `src/crypto/pqc.ts` (new), `src/crypto/nacl.ts`, `src/crypto/index.ts`, `src/d2d/envelope.ts`, `src/d2d/send.ts`, `src/d2d/receive_pipeline.ts`, `src/d2d/resolver.ts`, `src/relay/rpc_envelope.ts`, `src/relay/msgbox_handlers.ts`, `src/devices/registry.ts`, `src/pairing/ceremony.ts`, `src/server/routes/` | X-Wing keygen/encaps/decaps (`@noble/post-quantum`), `sealEncryptV2` / `sealDecryptV2` / `sealDecryptAuto`, PQ pin enforcement & audit events, device PQ key persistence & `PUT /v1/devices/self/pq-key`. |
| `packages/home-node/` | `src/send_d2d.ts`, `src/pqc_key_publish.ts` (new), `src/resolve_sender.ts` | Publish & renew `com.dinakernel.crypto.encryptionKey` (`self`) on boot/rotation; resolve + repo-proof/sig-verify peer PQ keys on outbound D2D and outbox redelivery. |
| `packages/crypto-expo/` | `src/polyfills.ts` | Verify `@noble/post-quantum` runs cleanly on Hermes (uses `crypto.getRandomValues`, already polyfilled). |
| `apps/mobile/` | `src/services/bootstrap.ts`, `src/services/agent_setup_code.ts`, Settings/Security diagnostics | Derive X-Wing key on unlock, publish PDS record, include PQ key hash/key in setup code, show PQ encryption status badge on contacts & paired devices. |
| `apps/home-node-lite/` | `core-server/` boot wiring | Same Home Node boot wiring via `@dina/home-node`. |
| `cli/` (`dina-agent`) | `pyproject.toml`, `src/dina_cli/pqc.py` (new), `src/dina_cli/signing.py`, `src/dina_cli/setup_code.py`, `src/dina_cli/transport.py`, `src/dina_cli/main.py` | Local X-Wing keypair generation/storage, `DPQ2` seal/unseal, PDS/pairing Home Node PQ key verification + pinning, automatic upgrade handshake for existing paired CLIs. |
| `appview/` | `src/ingester/`, `src/db/`, `src/web/` (optional accelerator) | Index `com.dinakernel.crypto.encryptionKey` from Jetstream and serve verbatim record via xRPC `com.dinakernel.crypto.getEncryptionKey`. |
| `msgbox/` | **None** | Verified: `MaxPayloadSize = 1 MiB` (`handler.go:22`); raw JSON frames forwarded verbatim. Add one unit test confirming 100 KB `DPQ2` frames pass through unchanged. |

---

## 8. Phased Implementation & Verification Plan

### Milestones

- **PQC-0 (This PR / Review Gate):** Design spec (`docs/PQC_ARCHITECTURE.md`), `@dina/protocol` feature spec (`packages/protocol/docs/features/pqc-sealed-box.md`), and cross-verified L2 KDF/AAD draft conformance vector. **Wait for owner sign-off before coding.**
- **PQC-1 — Protocol Contract & Frozen Vectors:** Add `@noble/post-quantum` to root/core dev+runtime deps; implement zero-dep `packages/protocol/src/pqc/` codecs/validators; freeze L2 (`pqc_kdf_aad_v2.json`) and L3 (`pqc_xwing_sealed_box.json`) vectors in `conformance/vectors/index.json` + `conformance/suite.ts`; bump `@dina/protocol` minor (`0.2.0 → 0.3.0`, additive).
- **PQC-2 — Core Crypto & Storage:** Implement `packages/core/src/crypto/pqc.ts`, `sealEncryptV2` / `sealDecryptAuto`, `peer_pq_keys` & `paired_devices` schema migrations, `PUT /v1/devices/self/pq-key`, and anti-downgrade enforcement.
- **PQC-3 — D2D & PDS Publication:** Publish `com.dinakernel.crypto.encryptionKey` via `@dina/home-node`, resolve & verify peer PQ keys in `makeSendD2D` / `makeOutboxRedeliver`, enforce PQ pinning in `receive_pipeline.ts`.
- **PQC-4 — Mobile & Server Wiring + Hermes Benchmark:** Wire unlock/boot in `apps/mobile` and `apps/home-node-lite`; benchmark X-Wing encaps/decaps on Hermes (iOS simulator + device); verify `expo export` bundle.
- **PQC-5 — Python `dina-agent` CLI End-to-End:** Implement `cli/src/dina_cli/pqc.py` + `transport.py` + `setup_code.py`; cross-language conformance test (Python pytest verifies the exact same `@dina/protocol` vectors + live CLI ↔ `home-node-lite` MsgBox RPC round-trip in `DPQ2`).
- **PQC-6 — Phase 2 Hybrid Signatures (ML-DSA-65):** Separate PR after PQC-1..5 ship and bake in production.

### Test Matrix (Required Before Merge)
1. **Protocol conformance (L2 + L3):** Byte-exact HKDF/AAD vector, X-Wing encaps/decaps decrypt vector, tamper-every-region (magic, suite, flags, key_id, ct_M, ct_X, ct_tag, wrong recipient pk → all fail).
2. **Cross-language interop:** TS seals → Python unseals; Python seals → TS unseals; both pass the exact same frozen vectors.
3. **Coexistence & downgrade resistance:** Legacy v1 peer ↔ v2 node works; once PQ key is verified & pinned, an injected v1 ciphertext is **rejected** and logged as `pq_downgrade_rejected`.
4. **Key rotation & recovery:** Rotate `gen: 0 → 1`, verify in-flight `key_id=0` and new `key_id=1` both decrypt; restore from 24-word mnemonic on a fresh node and verify exact same `pk` bytes.
5. **No PII leakage & dep hygiene:** `packages/protocol/__tests__/dep_hygiene.test.ts` stays green; no plaintext/secret bytes appear in logs.

---

## 9. Open Decisions for Owner Review

Please confirm or override these 5 decisions before we start `PQC-1`:

- **Q1 — Phase scope on this branch:** Implement **Phase 1 (Hybrid X-Wing encryption for D2D + MsgBox RPC, TS + Python CLI)** first as its own clean PR, then do **Phase 2 (Hybrid ML-DSA-65 signatures)** in a follow-up PR? *(Recommended: yes — keeps the blast radius focused and ships HNDL protection immediately.)*
- **Q2 — Setup code (`dina1:`) PQ key delivery:**
  - *(Recommended)* Carry the 32-byte `homenode_xwing_pk_hash` (43 chars) in `dina1:` so QR codes stay compact, and fetch the full 1,216-byte key from the node's signed PDS record (or signed pairing response for `did:key`-only nodes), verifying `SHA-256(pk) === homenode_xwing_pk_hash`.
  - *Alternative:* Embed the full 1,622-char base64url `homenode_xwing_pub` directly in `dina1:` (simplifies offline pairing, makes QR codes denser).
- **Q3 — Python `dina-agent` ML-KEM backend:** Start with pure-Python `kyber-py` behind a pluggable `pqc.py` adapter (zero native install friction for `pip install dina-agent`, pinned to frozen conformance vectors), or require a native/Rust wheel? *(Recommended: `kyber-py` behind an adapter, ready to swap to `pyca/cryptography` once it ships bundled OpenSSL 3.5+ ML-KEM.)*
- **Q4 — AppView indexing of `com.dinakernel.crypto.encryptionKey`:** Include an AppView Jetstream handler + `com.dinakernel.crypto.getEncryptionKey` xRPC endpoint in Phase 1 (faster lookup with PDS fallback), or fetch directly from the peer's PDS (`com.atproto.repo.getRecord` via `#atproto_pds` in their DID doc) with no AppView deployment required? *(Recommended: PDS-direct first so Phase 1 has zero AppView deployment dependency, with AppView indexing as an optional optimization.)*
- **Q5 — `@dina/protocol` versioning:** Ship `DPQ2` as an **additive minor bump (`0.2.0 → 0.3.0`)** since v1 envelopes and all 12 existing frozen vectors remain byte-identical and valid during coexistence? *(Recommended: yes — reserve a major bump for when v1 is eventually removed.)*
