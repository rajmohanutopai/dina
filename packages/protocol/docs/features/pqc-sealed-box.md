# Feature: Post-Quantum Hybrid Sealed-Box (`DPQ2`)

> **Status: Normative (v0.3.0, PQC-1, 2026-12-13).** Accompanies `docs/PQC_ARCHITECTURE.md` and `packages/protocol/src/pqc/index.ts`.

**What it is.** Dina's version-2 sealed-box encryption scheme (`DPQ2`) for D2D envelopes and MsgBox RPC tunneling. It upgrades v1's classical-only NaCl `crypto_box_seal` (X25519 + XSalsa20-Poly1305) to a **hybrid post-quantum KEM** (**X-Wing** = X25519 + ML-KEM-768, per `draft-connolly-cfrg-xwing-kem` and NIST FIPS 203) paired with `HKDF-SHA256` and `AES-256-GCM`, eliminating Harvest-Now-Decrypt-Later (HNDL) exposure while preserving security if either primitive fails.

Anonymous (no sender authentication by the cipher; sender authentication comes from the Ed25519 signature — and in Phase 2, hybrid Ed25519 + ML-DSA-65 — plus MsgBox transport binding).

---

## 1. Constants (on-the-wire)

| Constant                        | Value                                        | Notes                                                 |
| ------------------------------- | -------------------------------------------- | ----------------------------------------------------- |
| `DPQ2_MAGIC`                    | `0x44 0x50 0x51 0x32` (`"DPQ2"`)             | 4-byte ASCII prefix                                   |
| `DPQ2_SUITE_XWING_AES256GCM`    | `0x01`                                       | X-Wing + HKDF-SHA256 + AES-256-GCM                    |
| `DPQ2_FLAGS_NONE`               | `0x00`                                       | Reserved; receivers MUST reject non-zero flags        |
| `DPQ2_HEADER_BYTES`             | `8`                                          | `magic(4) \|\| suite(1) \|\| flags(1) \|\| key_id(2)` |
| `XWING_PUBLIC_KEY_BYTES`        | `1216`                                       | `ek_MLKEM768(1184) \|\| pk_X25519(32)`                |
| `XWING_CIPHERTEXT_BYTES`        | `1120`                                       | `ct_MLKEM768(1088) \|\| ct_X25519(32)`                |
| `XWING_SHARED_SECRET_BYTES`     | `32`                                         | SHA3-256 combined output                              |
| `XWING_LABEL`                   | `0x5c 0x2e 0x2f 0x2f 0x5e 0x5c` (`"\.//^\"`) | 6-byte CFRG X-Wing combiner label                     |
| `DPQ2_TAG_BYTES`                | `16`                                         | AES-256-GCM authentication tag                        |
| `DPQ2_OVERHEAD_BYTES`           | `1144`                                       | `8 + 1120 + 16`                                       |
| `DPQ2_KDF_INFO`                 | `"dina:seal:v2:xwing-aes256gcm"`             | UTF-8 bytes                                           |
| `PQC_SALT_DOMAIN`               | `"dina:pq:salt:v1"`                          | `PQ_SALT = SHA-256(UTF8(PQC_SALT_DOMAIN))`            |
| `PQC_XWING_SEED_PREFIX`         | `"dina:pq:xwing:v1:"`                        | Appended with decimal `gen` (`"0"`, `"1"`, …)         |
| `PQC_ENCRYPTION_KEY_COLLECTION` | `"com.dinakernel.crypto.encryptionKey"`      | ATProto singleton record (`rkey = "self"`)            |
| `PQC_ENCRYPTION_KEY_SIG_DOMAIN` | `"dina:crypto:encryptionKey:v1\n"`           | Prefix for `#dina_signing` Ed25519 signature          |

---

## 2. Deterministic Seed Derivation (Home Nodes)

A Home Node derives its 32-byte X-Wing keypair seed for generation `gen` (`0 <= gen <= 65535`) from its 32-byte master seed without touching SLIP-0010 (`m/9999'`) or per-persona vault DEKs:

```text
PQ_SALT    = SHA-256(UTF8("dina:pq:salt:v1"))
xwing_seed = HKDF-SHA256(
               ikm  = master_seed_32,
               salt = PQ_SALT,
               info = UTF8("dina:pq:xwing:v1:" + decimal(gen)),
               len  = 32
             )
```

From `xwing_seed`, X-Wing `KeyGen_internal` expands `SHAKE256(xwing_seed, 96)` into:

- `d = expanded[0..32]`, `z = expanded[32..64]` → `ML-KEM-768.KeyGen_internal(d, z)` → `(ek_M[1184], dk_M[2400])`
- `sk_X = expanded[64..96]` → `pk_X = X25519(sk_X, basepoint)` (`32 B`)
- `recipient_pk = ek_M || pk_X` (`1216 B`)

Paired devices (e.g., `dina-agent` CLI) sample `xwing_seed` from OS CSPRNG and store it at mode `0600` beside their Ed25519 device key.

---

## 3. Wire Layout (`DPQ2`)

```text
Offset   Bytes   Field
──────   ─────   ──────────────────────────────────────────────────────────
0        4       magic    = 0x44 0x50 0x51 0x32  ("DPQ2")
4        1       suite    = 0x01                 (xwing-aes256gcm)
5        1       flags    = 0x00
6        2       key_id   = uint16be             (recipient key generation)
8        1120    enc      = ct_M (1088) || ct_X (32)
1128     N+16    ct_tag   = AES-256-GCM(key, nonce, plaintext, aad)
```

Total wire length for an `N`-byte plaintext is `N + 1144` bytes.

---

## 4. Encrypt / Decrypt Procedure

### 4.1 Seal (Sender)

Given `plaintext`, `recipient_pk` (1,216 bytes), and `key_id` (`0..65535`):

1. `header = "DPQ2" || 0x01 || 0x00 || uint16be(key_id)` (8 bytes).
2. `(enc [1120 B], ss [32 B]) = XWing.Encaps(recipient_pk)` where:
   - `ss = SHA3-256(ss_M || ss_X || ct_X || pk_X || 0x5c2e2f2f5e5c)`
   - Implementations MUST reject low-order X25519 points (`ss_X == 0^32`).
3. `pk_hash = SHA-256(recipient_pk)` (32 bytes).
4. `kdf_salt = SHA-256(enc || recipient_pk)` (32 bytes).
5. `okm = HKDF-SHA256(ikm = ss, salt = kdf_salt, info = UTF8("dina:seal:v2:xwing-aes256gcm"), len = 44)`.
6. `aead_key = okm[0..32]` (32 bytes), `aead_nonce = okm[32..44]` (12 bytes).
7. `aad = header || enc || pk_hash` (1,160 bytes).
8. `ct_tag = AES-256-GCM.Encrypt(aead_key, aead_nonce, plaintext, aad)`.
9. Return `header || enc || ct_tag`.

### 4.2 Unseal (Recipient)

Given `wire_bytes` and recipient key lookup `getKey(key_id) -> { pk, sk }`:

1. Verify `wire_bytes.length >= 1144`, `wire_bytes[0..4] == "DPQ2"`, `wire_bytes[4] == 0x01`, `wire_bytes[5] == 0x00`.
2. Parse `key_id = uint16be(wire_bytes[6..8])`, `enc = wire_bytes[8..1128]`, `ct_tag = wire_bytes[1128..]`.
3. Look up `(pk, sk)` for `key_id` (fail closed if unknown).
4. `ss = XWing.Decaps(sk, enc)`.
5. Recompute `pk_hash = SHA-256(pk)`, `kdf_salt = SHA-256(enc || pk)`, `okm` (44 B), `aead_key`, `aead_nonce`, and `aad = header || enc || pk_hash`.
6. Return `AES-256-GCM.Decrypt(aead_key, aead_nonce, ct_tag, aad)`. Any tag mismatch MUST throw/error (never return unauthenticated bytes).

---

## 5. Embedding in D2D and MsgBox RPC

- **D2D (`D2DPayload`):**
  ```json
  { "v": 2, "c": "<standard base64 of DPQ2 wire_bytes>", "s": "<hex Ed25519 sig>" }
  ```
  When `"v": 2` is present, receivers MUST require `c` to decode to a valid `DPQ2` envelope (never fall back to v1).
- **MsgBox RPC (`MsgBoxEnvelope.ciphertext`):**
  Standard base64 of `DPQ2` `wire_bytes` directly. No change to the outer MsgBox JSON envelope (`type`, `id`, `from_did`, `to_did`, `direction`, `expires_at`, `ciphertext`).

---

## 6. Key Discovery Record (`com.dinakernel.crypto.encryptionKey`)

Published as a singleton ATProto record at `at://<did>/com.dinakernel.crypto.encryptionKey/self`:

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
  "previous": [],
  "dina_sig": "<lowercase hex Ed25519 signature>"
}
```

`dina_sig` is `Ed25519.Sign(dina_signing_sk, UTF8("dina:crypto:encryptionKey:v1\n" + canonicalJson({ v, did, active, previous })))`, verified against the `#dina_signing` verification method in the owner's `did:plc` document.

---

## 7. Conformance Vectors

| Vector                                                         | File                                                                                         | Level | Status                                            |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ----- | ------------------------------------------------- |
| Seed derivation + X-Wing combiner + `DPQ2` KDF/AAD/AES-256-GCM | [`pqc_sealed_box_v2_kdf_aad.json`](../../conformance/vectors/pqc_sealed_box_v2_kdf_aad.json) | L2    | Frozen (`PQC-1`, cross-verified in Node + Python) |
| Full X-Wing (`X25519 + ML-KEM-768`) `DPQ2` decrypt round-trip  | [`pqc_xwing_sealed_box.json`](../../conformance/vectors/pqc_xwing_sealed_box.json)           | L3    | Frozen (`PQC-1`, `@noble/post-quantum` 0.8.0)     |

---

## 8. See Also

- Full migration architecture & threat model: [`../../../../docs/PQC_ARCHITECTURE.md`](../../../../docs/PQC_ARCHITECTURE.md).
- Legacy v1 sealed-box feature doc: [`./sealed-box.md`](./sealed-box.md).
- Conformance specification: [`../conformance.md`](../conformance.md).
