"""Post-Quantum Cryptography (`DPQ2`: X-Wing + HKDF-SHA256 + AES-256-GCM) for dina-agent.

Byte-for-byte compatible with `@dina/protocol` v0.3.0 (`packages/protocol/src/pqc/index.ts`)
and `@dina/core` (`packages/core/src/crypto/pqc.ts`).

Pluggable ML-KEM-768 backend (`docs/PQC_ARCHITECTURE.md` §4.6 Q3): currently backed
by pure-Python `kyber-py` (zero native build deps for `pip install dina-agent`),
swappable to `pyca/cryptography` native ML-KEM once bundled OpenSSL 3.5+ lands.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.asymmetric.x25519 import (
    X25519PrivateKey,
    X25519PublicKey,
)
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from dilithium_py.ml_dsa import ML_DSA_65
from kyber_py.ml_kem import ML_KEM_768

# ── Wire Constants (byte-identical to @dina/protocol/src/pqc/index.ts) ──────

DPQ2_MAGIC = b"DPQ2"
DPQ2_SUITE_XWING_AES256GCM = 0x01
DPQ2_SUITE_NAME_XWING_AES256GCM = "xwing-aes256gcm"
DPQ2_FLAGS_NONE = 0x00
DPQ2_HEADER_BYTES = 8

XWING_MLKEM768_PK_BYTES = 1184
XWING_X25519_PK_BYTES = 32
XWING_PUBLIC_KEY_BYTES = 1216

XWING_MLKEM768_CT_BYTES = 1088
XWING_X25519_CT_BYTES = 32
XWING_CIPHERTEXT_BYTES = 1120

XWING_SEED_BYTES = 32
XWING_LABEL = bytes.fromhex("5c2e2f2f5e5c")  # "\.//^\"

DPQ2_TAG_BYTES = 16
DPQ2_OVERHEAD_BYTES = DPQ2_HEADER_BYTES + XWING_CIPHERTEXT_BYTES + DPQ2_TAG_BYTES  # 1144
DPQ2_KDF_INFO = b"dina:seal:v2:xwing-aes256gcm"

PQC_SALT_DOMAIN = b"dina:pq:salt:v1"
PQ_SALT = hashlib.sha256(PQC_SALT_DOMAIN).digest()
PQC_ENCRYPTION_KEY_COLLECTION = "com.dinakernel.crypto.encryptionKey"
PQC_ENCRYPTION_KEY_RKEY = "self"
PQC_ENCRYPTION_KEY_SIG_DOMAIN = "dina:crypto:encryptionKey:v1\n"

# ── Phase 2: Hybrid ML-DSA-65 Signatures (FIPS 204) ─────────────────────────

MLDSA65_SEED_BYTES = 32
MLDSA65_PUBLIC_KEY_BYTES = 1952
MLDSA65_SECRET_KEY_BYTES = 4032
MLDSA65_SIGNATURE_BYTES = 3309
MLDSA65_SUITE_NAME = "mldsa65"

PQC_SIGNING_KEY_COLLECTION = "com.dinakernel.crypto.signingKey"
PQC_SIGNING_KEY_RKEY = "self"
PQC_SIGNING_KEY_SIG_DOMAIN = "dina:crypto:signingKey:v1\n"

PQC_D2D_SIG_CONTEXT = b"dina:d2d:sig:v2"
PQC_HTTP_AUTH_CONTEXT = b"dina:http:auth:v2"
PQC_BACKUP_SIG_CONTEXT = b"dina:backup:copy:v2"
PQC_HTTP_SIG_HEADER = "X-Signature-PQ"


class PqcError(Exception):
    """Base error for DPQ2 post-quantum operations."""


class PqcDowngradeError(PqcError):
    """Raised when a classical v1 ciphertext is received from a PQ-pinned node (PQC-I6)."""


@dataclass(frozen=True)
class XWingKeypair:
    """Expanded X-Wing (X25519 + ML-KEM-768) keypair."""

    key_id: int
    seed: bytes
    public_key: bytes  # 1,216 bytes = ek_MLKEM768(1184) || pk_X25519(32)
    dk_m: bytes  # 2,400-byte ML-KEM-768 decapsulation key
    sk_x: X25519PrivateKey
    pk_x: bytes  # 32-byte raw X25519 public key

    @property
    def public_key_b64(self) -> str:
        return base64.b64encode(self.public_key).decode("ascii")

    @property
    def public_key_hash_hex(self) -> str:
        return hashlib.sha256(self.public_key).hexdigest()


def _hkdf_sha256(ikm: bytes, salt: bytes, info: bytes, length: int) -> bytes:
    return HKDF(
        algorithm=hashes.SHA256(),
        length=length,
        salt=salt,
        info=info,
    ).derive(ikm)


def derive_xwing_seed(master_seed: bytes, gen: int = 0) -> bytes:
    """Deterministically derive a 32-byte X-Wing seed from a 32-byte master seed."""
    if len(master_seed) < 32:
        raise PqcError("master_seed must be at least 32 bytes")
    if not (0 <= gen <= 0xFFFF):
        raise PqcError(f"key generation must be in 0..65535, got {gen}")
    return _hkdf_sha256(master_seed[:32], PQ_SALT, f"dina:pq:xwing:v1:{gen}".encode("utf-8"), 32)


def xwing_keypair_from_seed(seed: bytes, key_id: int = 0) -> XWingKeypair:
    """Expand a 32-byte CFRG X-Wing seed into an X-Wing keypair."""
    if len(seed) != XWING_SEED_BYTES:
        raise PqcError(f"X-Wing seed must be {XWING_SEED_BYTES} bytes, got {len(seed)}")
    if not (0 <= key_id <= 0xFFFF):
        raise PqcError(f"key_id must be in 0..65535, got {key_id}")
    expanded = hashlib.shake_256(seed).digest(96)
    d, z, sk_x_bytes = expanded[:32], expanded[32:64], expanded[64:96]
    ek_m, dk_m = ML_KEM_768._keygen_internal(d, z)
    sk_x = X25519PrivateKey.from_private_bytes(sk_x_bytes)
    pk_x = sk_x.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    public_key = ek_m + pk_x
    return XWingKeypair(
        key_id=key_id,
        seed=seed,
        public_key=public_key,
        dk_m=dk_m,
        sk_x=sk_x,
        pk_x=pk_x,
    )


def generate_xwing_keypair(key_id: int = 0) -> XWingKeypair:
    """Generate a fresh random X-Wing keypair using OS CSPRNG."""
    return xwing_keypair_from_seed(secrets.token_bytes(XWING_SEED_BYTES), key_id=key_id)


def decode_xwing_public_key_b64(b64_str: str) -> bytes:
    """Decode and validate a standard base64 1,216-byte X-Wing public key."""
    raw = base64.b64decode(b64_str.strip(), validate=True)
    if len(raw) != XWING_PUBLIC_KEY_BYTES:
        raise PqcError(
            f"decoded X-Wing public key must be {XWING_PUBLIC_KEY_BYTES} bytes, got {len(raw)}"
        )
    return raw


def xwing_public_key_hash_hex(public_key: bytes) -> str:
    """Return 64-char lowercase hex SHA-256 digest of a 1,216-byte X-Wing public key."""
    if len(public_key) != XWING_PUBLIC_KEY_BYTES:
        raise PqcError(f"X-Wing public key must be {XWING_PUBLIC_KEY_BYTES} bytes")
    return hashlib.sha256(public_key).hexdigest()


def is_dpq2_envelope(data: bytes) -> bool:
    """Return True iff `data` has a valid DPQ2 header and minimum length."""
    return (
        len(data) >= DPQ2_OVERHEAD_BYTES
        and data[:4] == DPQ2_MAGIC
        and data[4] == DPQ2_SUITE_XWING_AES256GCM
        and data[5] == DPQ2_FLAGS_NONE
    )


def _xwing_encaps(recipient_pk: bytes) -> tuple[bytes, bytes]:
    if len(recipient_pk) != XWING_PUBLIC_KEY_BYTES:
        raise PqcError(f"recipient X-Wing public key must be {XWING_PUBLIC_KEY_BYTES} bytes")
    ek_m = recipient_pk[:XWING_MLKEM768_PK_BYTES]
    pk_x = recipient_pk[XWING_MLKEM768_PK_BYTES:]

    # ML-KEM-768 encapsulation
    ss_m, ct_m = ML_KEM_768.encaps(ek_m)

    # X25519 ephemeral encapsulation (reject all-zero shared secret)
    eph_sk_x = X25519PrivateKey.generate()
    ct_x = eph_sk_x.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    ss_x = eph_sk_x.exchange(X25519PublicKey.from_public_bytes(pk_x))
    if ss_x == b"\x00" * 32:
        raise PqcError("X25519 low-order public key rejected")

    ss = hashlib.sha3_256(ss_m + ss_x + ct_x + pk_x + XWING_LABEL).digest()
    return ct_m + ct_x, ss


def _xwing_decaps(enc: bytes, keypair: XWingKeypair) -> bytes:
    if len(enc) != XWING_CIPHERTEXT_BYTES:
        raise PqcError(f"X-Wing ciphertext must be {XWING_CIPHERTEXT_BYTES} bytes")
    ct_m = enc[:XWING_MLKEM768_CT_BYTES]
    ct_x = enc[XWING_MLKEM768_CT_BYTES:]

    ss_m = ML_KEM_768.decaps(keypair.dk_m, ct_m)
    ss_x = keypair.sk_x.exchange(X25519PublicKey.from_public_bytes(ct_x))
    if ss_x == b"\x00" * 32:
        raise PqcError("X25519 low-order ciphertext rejected")

    return hashlib.sha3_256(ss_m + ss_x + ct_x + keypair.pk_x + XWING_LABEL).digest()


def seal_encrypt_v2(plaintext: bytes, recipient_pk: bytes, key_id: int = 0) -> bytes:
    """Encrypt `plaintext` into a `DPQ2` hybrid X-Wing + AES-256-GCM sealed box."""
    if not (0 <= key_id <= 0xFFFF):
        raise PqcError(f"key_id must be in 0..65535, got {key_id}")
    header = DPQ2_MAGIC + bytes([DPQ2_SUITE_XWING_AES256GCM, DPQ2_FLAGS_NONE]) + key_id.to_bytes(2, "big")
    enc, ss = _xwing_encaps(recipient_pk)
    pk_hash = hashlib.sha256(recipient_pk).digest()
    kdf_salt = hashlib.sha256(enc + recipient_pk).digest()
    okm = _hkdf_sha256(ss, kdf_salt, DPQ2_KDF_INFO, 44)
    aead_key, aead_nonce = okm[:32], okm[32:44]
    aad = header + enc + pk_hash
    ct_tag = AESGCM(aead_key).encrypt(aead_nonce, plaintext, aad)
    return header + enc + ct_tag


def seal_decrypt_v2(wire: bytes, keypair: XWingKeypair) -> bytes:
    """Decrypt a `DPQ2` hybrid sealed box. Fail-closed on any header/key/tag mismatch."""
    if len(wire) < DPQ2_OVERHEAD_BYTES:
        raise PqcError(f"DPQ2 envelope too short ({len(wire)} < {DPQ2_OVERHEAD_BYTES})")
    if wire[:4] != DPQ2_MAGIC:
        raise PqcError("invalid DPQ2 magic")
    if wire[4] != DPQ2_SUITE_XWING_AES256GCM:
        raise PqcError(f"unsupported DPQ2 suite 0x{wire[4]:02x}")
    if wire[5] != DPQ2_FLAGS_NONE:
        raise PqcError(f"unsupported DPQ2 flags 0x{wire[5]:02x}")
    key_id = int.from_bytes(wire[6:8], "big")
    if key_id != keypair.key_id:
        raise PqcError(f"DPQ2 key_id mismatch (got {key_id}, have {keypair.key_id})")

    header = wire[:8]
    enc = wire[8 : 8 + XWING_CIPHERTEXT_BYTES]
    ct_tag = wire[8 + XWING_CIPHERTEXT_BYTES :]

    ss = _xwing_decaps(enc, keypair)
    pk_hash = hashlib.sha256(keypair.public_key).digest()
    kdf_salt = hashlib.sha256(enc + keypair.public_key).digest()
    okm = _hkdf_sha256(ss, kdf_salt, DPQ2_KDF_INFO, 44)
    aead_key, aead_nonce = okm[:32], okm[32:44]
    aad = header + enc + pk_hash
    try:
        return AESGCM(aead_key).decrypt(aead_nonce, ct_tag, aad)
    except Exception as exc:
        raise PqcError("DPQ2 decryption failed — wrong key or corrupted ciphertext") from exc


def _canonical_json(value: Any) -> str:
    """Deterministic key-sorted compact JSON matching `@dina/protocol` `canonicalJson`."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def verify_pqc_encryption_key_record(
    did: str,
    record: dict[str, Any],
    signing_pub_bytes: bytes,
) -> tuple[bytes, int]:
    """Validate and verify `com.dinakernel.crypto.encryptionKey` record's `dina_sig`.

    Returns `(xwing_public_key_bytes, key_id)` on success; raises `PqcError` on failure.
    """
    if not isinstance(record, dict):
        raise PqcError("encryptionKey record must be a JSON object")
    if record.get("v") != 1:
        raise PqcError(f"unsupported encryptionKey record version {record.get('v')!r}")
    active = record.get("active")
    previous = record.get("previous")
    sig_hex = record.get("dina_sig")
    if not isinstance(active, dict) or not isinstance(previous, list):
        raise PqcError("encryptionKey record missing active or previous")
    if active.get("suite") != DPQ2_SUITE_NAME_XWING_AES256GCM:
        raise PqcError(f"unsupported suite {active.get('suite')!r}")
    key_id = active.get("key_id")
    if not isinstance(key_id, int) or isinstance(key_id, bool) or not (0 <= key_id <= 0xFFFF):
        raise PqcError("invalid active.key_id")
    pub_b64 = active.get("public_key_b64")
    if not isinstance(pub_b64, str):
        raise PqcError("missing active.public_key_b64")
    pk_bytes = decode_xwing_public_key_b64(pub_b64)
    if not isinstance(sig_hex, str) or len(sig_hex) != 128:
        raise PqcError("invalid dina_sig")

    payload = (
        PQC_ENCRYPTION_KEY_SIG_DOMAIN
        + _canonical_json(
            {
                "v": record["v"],
                "did": did,
                "active": active,
                "previous": previous,
            }
        )
    ).encode("utf-8")
    try:
        Ed25519PublicKey.from_public_bytes(signing_pub_bytes).verify(
            bytes.fromhex(sig_hex),
            payload,
        )
    except Exception as exc:
        raise PqcError("encryptionKey dina_sig verification failed") from exc

    return pk_bytes, key_id


def load_or_generate_cli_xwing_keypair(identity_dir: Path, key_id: int = 0) -> XWingKeypair:
    """Load or create the CLI device's local X-Wing seed at `identity_dir/xwing_seed.bin` (0600)."""
    seed_path = identity_dir / "xwing_seed.bin"
    if os.path.lexists(seed_path):
        st = seed_path.lstat()
        if not stat.S_ISREG(st.st_mode):
            raise PermissionError("xwing_seed.bin must be a regular file")
        raw = seed_path.read_bytes()
        return xwing_keypair_from_seed(raw, key_id=key_id)

    identity_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(identity_dir, 0o700)
    kp = generate_xwing_keypair(key_id=key_id)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    fd = os.open(seed_path, flags, 0o600)
    try:
        os.write(fd, kp.seed)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.chmod(seed_path, 0o600)
    return kp


# ── Phase 2: ML-DSA-65 Signing Helpers ──────────────────────────────────────


@dataclass(frozen=True)
class MlDsa65Keypair:
    """Expanded FIPS 204 ML-DSA-65 signing keypair."""

    key_id: int
    seed: bytes
    public_key: bytes  # 1,952 bytes
    secret_key: bytes  # 4,032 bytes

    @property
    def public_key_b64(self) -> str:
        return base64.b64encode(self.public_key).decode("ascii")

    @property
    def public_key_hash_hex(self) -> str:
        return hashlib.sha256(self.public_key).hexdigest()


def derive_mldsa65_seed(master_seed: bytes, gen: int = 0) -> bytes:
    """Deterministically derive a 32-byte ML-DSA-65 seed from a 32-byte master seed."""
    if len(master_seed) < 32:
        raise PqcError("master_seed must be at least 32 bytes")
    if not (0 <= gen <= 0xFFFF):
        raise PqcError(f"key generation must be in 0..65535, got {gen}")
    return _hkdf_sha256(
        master_seed[:32], PQ_SALT, f"dina:pq:mldsa65:v1:{gen}".encode("utf-8"), 32
    )


def mldsa65_keypair_from_seed(seed: bytes, key_id: int = 0) -> MlDsa65Keypair:
    """Expand a 32-byte FIPS 204 seed into an ML-DSA-65 signing keypair."""
    if len(seed) != MLDSA65_SEED_BYTES:
        raise PqcError(
            f"ML-DSA-65 seed must be {MLDSA65_SEED_BYTES} bytes, got {len(seed)}"
        )
    if not (0 <= key_id <= 0xFFFF):
        raise PqcError(f"key_id must be in 0..65535, got {key_id}")
    pk, sk = ML_DSA_65._keygen_internal(seed)
    return MlDsa65Keypair(
        key_id=key_id,
        seed=seed,
        public_key=pk,
        secret_key=sk,
    )


def generate_mldsa65_keypair(key_id: int = 0) -> MlDsa65Keypair:
    """Generate a fresh random ML-DSA-65 signing keypair using OS CSPRNG."""
    return mldsa65_keypair_from_seed(
        secrets.token_bytes(MLDSA65_SEED_BYTES), key_id=key_id
    )


def decode_mldsa65_public_key_b64(b64_str: str) -> bytes:
    """Decode and validate a standard base64 1,952-byte ML-DSA-65 public key."""
    raw = base64.b64decode(b64_str.strip(), validate=True)
    if len(raw) != MLDSA65_PUBLIC_KEY_BYTES:
        raise PqcError(
            f"decoded ML-DSA-65 public key must be {MLDSA65_PUBLIC_KEY_BYTES} bytes, got {len(raw)}"
        )
    return raw


def sign_mldsa65(
    message: bytes,
    secret_key: bytes,
    ctx: bytes,
    deterministic: bool = False,
) -> bytes:
    """Sign `message` with FIPS 204 ML-DSA-65 using explicit domain context `ctx`."""
    if len(secret_key) != MLDSA65_SECRET_KEY_BYTES:
        raise PqcError(f"ML-DSA-65 secret key must be {MLDSA65_SECRET_KEY_BYTES} bytes")
    return ML_DSA_65.sign(secret_key, message, ctx=ctx, deterministic=deterministic)


def verify_mldsa65(
    signature: bytes,
    message: bytes,
    public_key: bytes,
    ctx: bytes,
) -> bool:
    """Verify a 3,309-byte FIPS 204 ML-DSA-65 signature with explicit domain context."""
    if len(signature) != MLDSA65_SIGNATURE_BYTES:
        return False
    if len(public_key) != MLDSA65_PUBLIC_KEY_BYTES:
        return False
    try:
        return bool(ML_DSA_65.verify(public_key, message, signature, ctx=ctx))
    except Exception:
        return False


def verify_pqc_signing_key_record(
    did: str,
    record: dict[str, Any],
    signing_pub_bytes: bytes,
) -> tuple[bytes, int]:
    """Validate and verify `com.dinakernel.crypto.signingKey` record's `dina_sig`.

    Returns `(mldsa65_public_key_bytes, key_id)` on success; raises `PqcError` on failure.
    """
    if not isinstance(record, dict):
        raise PqcError("signingKey record must be a JSON object")
    if record.get("v") != 1:
        raise PqcError(f"unsupported signingKey record version {record.get('v')!r}")
    active = record.get("active")
    previous = record.get("previous")
    sig_hex = record.get("dina_sig")
    if not isinstance(active, dict) or not isinstance(previous, list):
        raise PqcError("signingKey record missing active or previous")
    if active.get("suite") != MLDSA65_SUITE_NAME:
        raise PqcError(f"unsupported suite {active.get('suite')!r}")
    key_id = active.get("key_id")
    if not isinstance(key_id, int) or isinstance(key_id, bool) or not (0 <= key_id <= 0xFFFF):
        raise PqcError("invalid active.key_id")
    pub_b64 = active.get("public_key_b64")
    if not isinstance(pub_b64, str):
        raise PqcError("missing active.public_key_b64")
    pk_bytes = decode_mldsa65_public_key_b64(pub_b64)
    if not isinstance(sig_hex, str) or len(sig_hex) != 128:
        raise PqcError("invalid dina_sig")

    payload = (
        PQC_SIGNING_KEY_SIG_DOMAIN
        + _canonical_json(
            {
                "v": record["v"],
                "did": did,
                "active": active,
                "previous": previous,
            }
        )
    ).encode("utf-8")
    try:
        Ed25519PublicKey.from_public_bytes(signing_pub_bytes).verify(
            bytes.fromhex(sig_hex),
            payload,
        )
    except Exception as exc:
        raise PqcError("signingKey dina_sig verification failed") from exc

    return pk_bytes, key_id


def load_cli_mldsa65_keypair_if_present(
    identity_dir: Path, key_id: int = 0
) -> MlDsa65Keypair | None:
    """Load `identity_dir/mldsa65_seed.bin` if it exists; return None otherwise."""
    seed_path = identity_dir / "mldsa65_seed.bin"
    if not os.path.lexists(seed_path):
        return None
    st = seed_path.lstat()
    if not stat.S_ISREG(st.st_mode):
        raise PermissionError("mldsa65_seed.bin must be a regular file")
    raw = seed_path.read_bytes()
    return mldsa65_keypair_from_seed(raw, key_id=key_id)


def load_or_generate_cli_mldsa65_keypair(
    identity_dir: Path, key_id: int = 0
) -> MlDsa65Keypair:
    """Load or create the CLI device's ML-DSA-65 seed at `identity_dir/mldsa65_seed.bin` (0600)."""
    existing = load_cli_mldsa65_keypair_if_present(identity_dir, key_id=key_id)
    if existing is not None:
        return existing

    identity_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(identity_dir, 0o700)
    kp = generate_mldsa65_keypair(key_id=key_id)
    seed_path = identity_dir / "mldsa65_seed.bin"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    fd = os.open(seed_path, flags, 0o600)
    try:
        os.write(fd, kp.seed)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.chmod(seed_path, 0o600)
    return kp
