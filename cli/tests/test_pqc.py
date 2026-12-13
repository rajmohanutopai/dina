"""Tests for dina-agent Post-Quantum Cryptography (`DPQ2` / X-Wing) + cross-language conformance."""

from __future__ import annotations

import base64
import hashlib
import json
from pathlib import Path

import nacl.public
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from dina_cli.pqc import (
    DPQ2_KDF_INFO,
    DPQ2_OVERHEAD_BYTES,
    DPQ2_SUITE_NAME_XWING_AES256GCM,
    MLDSA65_PUBLIC_KEY_BYTES,
    MLDSA65_SIGNATURE_BYTES,
    MLDSA65_SUITE_NAME,
    PQ_SALT,
    PQC_ENCRYPTION_KEY_COLLECTION,
    PQC_ENCRYPTION_KEY_SIG_DOMAIN,
    PQC_HTTP_AUTH_CONTEXT,
    PQC_SIGNING_KEY_COLLECTION,
    PQC_SIGNING_KEY_SIG_DOMAIN,
    PqcError,
    XWING_LABEL,
    _canonical_json,
    _hkdf_sha256,
    derive_mldsa65_seed,
    derive_xwing_seed,
    generate_mldsa65_keypair,
    generate_xwing_keypair,
    is_dpq2_envelope,
    load_cli_mldsa65_keypair_if_present,
    load_or_generate_cli_mldsa65_keypair,
    load_or_generate_cli_xwing_keypair,
    mldsa65_keypair_from_seed,
    seal_decrypt_v2,
    seal_encrypt_v2,
    sign_mldsa65,
    verify_mldsa65,
    verify_pqc_encryption_key_record,
    verify_pqc_signing_key_record,
    xwing_keypair_from_seed,
    xwing_public_key_hash_hex,
)
from dina_cli.setup_code import parse_setup_code
from dina_cli.signing import CLIIdentity
from dina_cli.transport import MsgBoxTransport, TransportError

REPO_ROOT = Path(__file__).resolve().parents[2]
VECTORS_DIR = REPO_ROOT / "packages" / "protocol" / "conformance" / "vectors"


def test_frozen_l2_pqc_kdf_aad_vector() -> None:
    vec = json.loads((VECTORS_DIR / "pqc_sealed_box_v2_kdf_aad.json").read_text())

    # 1. Seed derivation
    sd = vec["seed_derivation"]
    assert PQ_SALT.hex() == sd["expected_pq_salt_hex"]
    master_seed = bytes.fromhex(sd["master_seed_hex"])
    assert derive_xwing_seed(master_seed, 0).hex() == sd["cases"][0]["expected_seed_hex"]
    assert derive_xwing_seed(master_seed, 1).hex() == sd["cases"][1]["expected_seed_hex"]

    # 2. X-Wing combiner
    xc = vec["xwing_combiner"]
    combined = hashlib.sha3_256(
        bytes.fromhex(xc["ss_m_hex"])
        + bytes.fromhex(xc["ss_x_hex"])
        + bytes.fromhex(xc["ct_x_hex"])
        + bytes.fromhex(xc["pk_x_hex"])
        + XWING_LABEL
    ).digest()
    assert combined.hex() == xc["expected_ss_hex"]

    # 3. KDF salt + key/nonce schedule
    ka = vec["dpq2_kdf_aead"]
    recipient_pk = bytes([(i * 13 + 7) & 0xFF for i in range(1216)])
    enc = bytes([(i * 29 + 3) & 0xFF for i in range(1120)])
    assert hashlib.sha256(recipient_pk).hexdigest() == ka["expected_recipient_pk_sha256_hex"]
    kdf_salt = hashlib.sha256(enc + recipient_pk).digest()
    assert kdf_salt.hex() == ka["expected_kdf_salt_hex"]
    okm = _hkdf_sha256(bytes.fromhex(ka["shared_secret_hex"]), kdf_salt, DPQ2_KDF_INFO, 44)
    assert okm[:32].hex() == ka["expected_aead_key_hex"]
    assert okm[32:44].hex() == ka["expected_aead_nonce_hex"]


def test_frozen_l3_xwing_sealed_box_vector() -> None:
    vec = json.loads((VECTORS_DIR / "pqc_xwing_sealed_box.json").read_text())
    rec = vec["recipient"]
    derived_seed = derive_xwing_seed(bytes.fromhex(rec["master_seed_hex"]), rec["key_id"])
    assert derived_seed.hex() == rec["xwing_seed_hex"]

    kp = xwing_keypair_from_seed(derived_seed, key_id=rec["key_id"])
    assert kp.public_key.hex() == rec["public_key_hex"]
    assert kp.public_key_hash_hex == rec["public_key_sha256_hex"]

    for case in vec["cases"]:
        wire = bytes.fromhex(case["wire_ciphertext_hex"])
        assert len(wire) == case["wire_byte_count"]
        assert is_dpq2_envelope(wire)
        pt = seal_decrypt_v2(wire, kp)
        assert pt.decode("utf-8") == case["expected_plaintext_utf8"]

        # Tamper-fail across header, enc, and GCM tag
        for offset in (7, 20, len(wire) - 1):
            bad = bytearray(wire)
            bad[offset] ^= 0x01
            with pytest.raises(PqcError):
                seal_decrypt_v2(bytes(bad), kp)


def test_dpq2_roundtrip_and_cli_seed_persistence(tmp_path: Path) -> None:
    kp1 = load_or_generate_cli_xwing_keypair(tmp_path)
    kp2 = load_or_generate_cli_xwing_keypair(tmp_path)
    assert kp1.public_key == kp2.public_key
    assert (tmp_path / "xwing_seed.bin").stat().st_mode & 0o777 == 0o600

    for msg in (b"", b"hello dina", b"vault payload " * 1000):
        wire = seal_encrypt_v2(msg, kp1.public_key, key_id=kp1.key_id)
        assert len(wire) == len(msg) + DPQ2_OVERHEAD_BYTES
        assert seal_decrypt_v2(wire, kp1) == msg


def test_verify_pqc_encryption_key_record() -> None:
    ed_priv = Ed25519PrivateKey.generate()
    ed_pub = ed_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    kp = generate_xwing_keypair(key_id=0)
    did = "did:plc:pypqtest0000000000000001"

    unsigned = {
        "v": 1,
        "did": did,
        "active": {
            "suite": DPQ2_SUITE_NAME_XWING_AES256GCM,
            "key_id": 0,
            "public_key_b64": kp.public_key_b64,
            "created_at": "2026-12-13T00:00:00Z",
        },
        "previous": [],
    }
    sig = ed_priv.sign((PQC_ENCRYPTION_KEY_SIG_DOMAIN + _canonical_json(unsigned)).encode("utf-8"))
    record = {
        "$type": PQC_ENCRYPTION_KEY_COLLECTION,
        "v": 1,
        "active": unsigned["active"],
        "previous": [],
        "dina_sig": sig.hex(),
    }

    pk_out, key_id = verify_pqc_encryption_key_record(did, record, ed_pub)
    assert pk_out == kp.public_key
    assert key_id == 0

    # Tampered DID must fail
    with pytest.raises(PqcError):
        verify_pqc_encryption_key_record("did:plc:other00000000000000002", record, ed_pub)


def test_setup_code_parses_node_pq_hash() -> None:
    kp = generate_xwing_keypair()
    pq_hash = xwing_public_key_hash_hex(kp.public_key)
    payload = {
        "v": 1,
        "msgbox_url": "wss://mailbox.dinakernel.com/ws",
        "homenode_did": "did:plc:node000000000000000001",
        "transport": "msgbox",
        "device_name": "pqc-agent",
        "code": "ABCD2EFG",
        "node_pq_hash": pq_hash,
    }
    raw = "dina1:" + base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=")
    parsed = parse_setup_code(raw)
    assert parsed.node_xwing_pub_hash == pq_hash


def test_msgbox_transport_dpq2_and_anti_downgrade(tmp_path: Path) -> None:
    ident = CLIIdentity(identity_dir=tmp_path)
    ident.generate()
    ident.load()

    node_kp = generate_xwing_keypair(key_id=0)
    cli_kp = load_or_generate_cli_xwing_keypair(tmp_path)

    transport = MsgBoxTransport(
        msgbox_url="wss://mailbox.example/ws",
        homenode_did="did:plc:node000000000000000001",
        identity=ident,
        homenode_x25519_pub=b"\x01" * 32,
        homenode_xwing_pub=node_kp.public_key,
        homenode_xwing_key_id=0,
        pq_pinned=True,
        cli_xwing=cli_kp,
    )

    # Outbound encryption MUST use DPQ2
    ct = transport._encrypt(b'{"method":"GET","path":"/healthz"}')
    assert is_dpq2_envelope(ct)
    assert seal_decrypt_v2(ct, node_kp) == b'{"method":"GET","path":"/healthz"}'

    # Inbound DPQ2 response decrypts cleanly
    resp_inner = json.dumps({"status": 200, "headers": {}, "body": '{"ok":true}'}).encode()
    dpq2_resp = seal_encrypt_v2(resp_inner, cli_kp.public_key, key_id=0)
    parsed = transport._parse_response({"ciphertext": base64.b64encode(dpq2_resp).decode()})
    assert parsed.status == 200
    assert parsed.body == '{"ok":true}'

    # Inbound classical v1 response MUST be rejected when pq_pinned=True
    v1_pub = nacl.public.PublicKey(transport._cli_x25519_pub)
    v1_resp = nacl.public.SealedBox(v1_pub).encrypt(resp_inner)
    with pytest.raises(TransportError, match="PQ downgrade rejected"):
        transport._parse_response({"ciphertext": base64.b64encode(v1_resp).decode()})


def test_frozen_l3_mldsa65_hybrid_sig_vector() -> None:
    vec = json.loads((VECTORS_DIR / "pqc_mldsa65_hybrid_sig.json").read_text())
    signer = vec["signer"]
    derived_seed = derive_mldsa65_seed(
        bytes.fromhex(signer["master_seed_hex"]), signer["key_id"]
    )
    assert derived_seed.hex() == signer["mldsa65_seed_hex"]

    kp = mldsa65_keypair_from_seed(derived_seed, key_id=signer["key_id"])
    assert len(kp.public_key) == MLDSA65_PUBLIC_KEY_BYTES
    assert kp.public_key.hex() == signer["public_key_hex"]
    assert kp.public_key_hash_hex == signer["public_key_sha256_hex"]

    for case in vec["cases"]:
        msg = bytes.fromhex(case["message_hex"])
        ctx = case["context_utf8"].encode("utf-8")
        sig = sign_mldsa65(msg, kp.secret_key, ctx, deterministic=True)
        assert len(sig) == MLDSA65_SIGNATURE_BYTES
        assert sig.hex() == case["expected_signature_hex"]
        assert verify_mldsa65(sig, msg, kp.public_key, ctx)
        assert not verify_mldsa65(sig, msg, kp.public_key, b"dina:wrong:ctx:v1")

        bad = bytearray(sig)
        bad[0] ^= 0x01
        assert not verify_mldsa65(bytes(bad), msg, kp.public_key, ctx)


def test_verify_pqc_signing_key_record() -> None:
    ed_priv = Ed25519PrivateKey.generate()
    ed_pub = ed_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    kp = generate_mldsa65_keypair(key_id=0)
    did = "did:plc:pypqsigtest00000000000001"

    unsigned = {
        "v": 1,
        "did": did,
        "active": {
            "suite": MLDSA65_SUITE_NAME,
            "key_id": 0,
            "public_key_b64": kp.public_key_b64,
            "created_at": "2026-12-13T00:00:00Z",
        },
        "previous": [],
    }
    sig = ed_priv.sign(
        (PQC_SIGNING_KEY_SIG_DOMAIN + _canonical_json(unsigned)).encode("utf-8")
    )
    record = {
        "$type": PQC_SIGNING_KEY_COLLECTION,
        "v": 1,
        "active": unsigned["active"],
        "previous": [],
        "dina_sig": sig.hex(),
    }

    pk_out, key_id = verify_pqc_signing_key_record(did, record, ed_pub)
    assert pk_out == kp.public_key
    assert key_id == 0

    with pytest.raises(PqcError):
        verify_pqc_signing_key_record("did:plc:other00000000000000002", record, ed_pub)


def test_cli_mldsa65_persistence_and_sign_request_pq(tmp_path: Path) -> None:
    ident = CLIIdentity(identity_dir=tmp_path)
    ident.generate()
    ident.load()

    # Before provisioning mldsa65_seed.bin, sign_request_pq returns None (legacy compat)
    assert load_cli_mldsa65_keypair_if_present(tmp_path) is None
    _did, ts, nonce, _ed_sig = ident.sign_request("POST", "/v1/ask", b'{"q":"hi"}')
    assert ident.sign_request_pq("POST", "/v1/ask", ts, nonce, b'{"q":"hi"}') is None

    # After provisioning, seed persists with 0600 and sign_request_pq produces valid sig
    kp1 = load_or_generate_cli_mldsa65_keypair(tmp_path)
    kp2 = load_or_generate_cli_mldsa65_keypair(tmp_path)
    assert kp1.public_key == kp2.public_key
    assert (tmp_path / "mldsa65_seed.bin").stat().st_mode & 0o777 == 0o600

    pq_sig_b64url = ident.sign_request_pq("POST", "/v1/ask", ts, nonce, b'{"q":"hi"}', query="a=1")
    assert pq_sig_b64url is not None
    pad = "=" * (-len(pq_sig_b64url) % 4)
    pq_sig_bytes = base64.urlsafe_b64decode(pq_sig_b64url + pad)
    body_hash = hashlib.sha256(b'{"q":"hi"}').hexdigest()
    canonical = f"POST\n/v1/ask\na=1\n{ts}\n{nonce}\n{body_hash}".encode("utf-8")
    assert verify_mldsa65(pq_sig_bytes, canonical, kp1.public_key, PQC_HTTP_AUTH_CONTEXT)
