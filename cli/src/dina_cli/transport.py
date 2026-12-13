"""Transport abstraction for CLI ↔ Core communication.

Supports three modes:
  - direct: HTTPS to Core (current, for LAN/Docker)
  - msgbox: WebSocket relay through MsgBox (for remote/NAT)
  - auto:   try direct first, fall back to msgbox
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import sys
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Protocol

import httpx
import nacl.public
import nacl.utils
import websockets.sync.client
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from .pqc import (
    PQC_ENCRYPTION_KEY_COLLECTION,
    PQC_ENCRYPTION_KEY_RKEY,
    PqcDowngradeError,
    PqcError,
    XWingKeypair,
    decode_xwing_public_key_b64,
    is_dpq2_envelope,
    load_or_generate_cli_xwing_keypair,
    seal_decrypt_v2,
    seal_encrypt_v2,
    verify_pqc_encryption_key_record,
    xwing_public_key_hash_hex,
)
from .signing import CLIIdentity


# Trace mode — set DINA_MSGBOX_TRACE=1 to emit per-step structured logs to
# stderr. The msgbox path is opaque when calls fail mid-flight (vague error
# messages like "MsgBox unreachable: timed out" don't say where it stalled);
# trace mode prints {rid, step, ms, ...} so you can identify the failing leg.
_TRACE = os.environ.get("DINA_MSGBOX_TRACE", "").lower() in ("1", "true", "yes")


def _dev_mode() -> bool:
    """True only in explicit dev/test runs.

    Read live (not cached at import) so a test can set the env var with
    `monkeypatch.setenv` before exercising a parse. Matches the repo-wide
    convention (`DINA_TEST_MODE` — see core/cmd/dina-core/main.go). Used to
    gate the plaintext-success fallback in `_parse_response`: outside
    dev/test a plaintext 2xx response is rejected (success must be
    encrypted); plaintext error responses always pass through.
    """
    return os.environ.get("DINA_TEST_MODE", "").lower() in ("1", "true", "yes")


def _trace(rid: str, step: str, **fields: object) -> None:
    """Emit a single structured trace line to stderr if trace mode is on.

    Prefixed `[msgbox]` so it sorts alongside `[agent-daemon]` lines. The
    line is single-line JSON-tail so a future grep+jq can crunch it.
    """
    if not _TRACE:
        return
    parts = " ".join(f"{k}={v}" for k, v in fields.items())
    print(f"[msgbox] rid={rid[:8]} step={step} {parts}", file=sys.stderr, flush=True)


class TransportError(Exception):
    """Raised when transport-level communication fails."""


@dataclass
class TransportResponse:
    """Response from a transport request."""
    status: int
    headers: dict[str, str]
    body: str


class Transport(Protocol):
    """Protocol for CLI transport implementations."""

    def request(
        self, method: str, path: str, headers: dict[str, str],
        body: str | None = None, request_id: str | None = None,
    ) -> TransportResponse:
        ...


class DirectTransport:
    """Direct HTTPS to Core. For local/Docker/LAN use."""

    transport_name: str = "direct"

    def __init__(self, core_url: str, timeout: float = 30.0) -> None:
        self._core_url = core_url.rstrip("/")
        self._timeout = timeout

    def request(
        self, method: str, path: str, headers: dict[str, str],
        body: str | None = None, request_id: str | None = None,
    ) -> TransportResponse:
        url = f"{self._core_url}{path}"
        try:
            resp = httpx.request(
                method, url, headers=headers,
                content=body.encode() if body else None,
                timeout=self._timeout,
            )
            return TransportResponse(
                status=resp.status_code,
                headers=dict(resp.headers),
                body=resp.text,
            )
        except httpx.ConnectError as e:
            raise TransportError(f"Core unreachable at {self._core_url}: {e}") from e
        except httpx.TimeoutException as e:
            raise TransportError(f"Core timeout at {self._core_url}: {e}") from e


class UnixSocketTransport:
    """HTTP to a hosted cell's Core over its Unix socket (HOSTED_DINA §3.1).

    Same machine only: the front door reaches each cell it hosts this way, and
    the socket's file mode decides who may connect. Requests are still signed
    by the caller's own key, as over MsgBox; Core checks them the same way.
    """

    transport_name: str = "unix"

    def __init__(self, socket_path: str, timeout: float = 30.0) -> None:
        self._socket_path = socket_path
        self._timeout = timeout
        self._client = httpx.Client(
            transport=httpx.HTTPTransport(uds=socket_path),
            base_url="http://cell",
            timeout=timeout,
        )

    def request(
        self, method: str, path: str, headers: dict[str, str],
        body: str | None = None, request_id: str | None = None,
    ) -> TransportResponse:
        try:
            resp = self._client.request(
                method, path, headers=headers,
                content=body.encode() if body else None,
            )
            return TransportResponse(
                status=resp.status_code,
                headers=dict(resp.headers),
                body=resp.text,
            )
        except (httpx.ConnectError, OSError) as e:
            raise TransportError(f"Core socket unreachable: {e}") from e
        except httpx.TimeoutException as e:
            raise TransportError(f"Core socket timeout: {e}") from e

    def close(self) -> None:
        self._client.close()


def _resolve_homenode_x25519_pub(homenode_did: str, plc_url: str = "https://plc.directory") -> bytes | None:
    """Resolve the Home Node's X25519 public key for NaCl sealed-box encryption.

    Two node identity shapes:

    - ``did:key`` — a self-hosted / offline Home Node with no PLC document. The
      Ed25519 public key is embedded in the DID itself (``did:key:z<base58btc(
      0xed01 + raw_pubkey)>``), so decode it and convert to X25519 with **no
      network lookup**. Core derives its unsealing X25519 from the SAME identity
      key, so a box sealed to this key opens on the node.
    - ``did:plc`` — fetch the PLC doc and convert its #dina_signing key.

    Returns None only if resolution genuinely fails.
    """
    import base58
    import nacl.bindings

    # did:key is self-certifying — the Ed25519 pubkey is in the DID, no PLC.
    if homenode_did.startswith("did:key:z"):
        try:
            raw = base58.b58decode(homenode_did[len("did:key:z"):])
            if len(raw) != 34 or raw[0] != 0xED or raw[1] != 0x01:
                return None
            return nacl.bindings.crypto_sign_ed25519_pk_to_curve25519(bytes(raw[2:]))
        except Exception:
            return None

    if not homenode_did.startswith("did:plc:"):
        return None  # unknown DID method — no resolution path

    try:
        resp = httpx.get(f"{plc_url}/{homenode_did}", timeout=10)
        if resp.status_code != 200:
            return None
        doc = resp.json()

        # Find #dina_signing or #key-1 verification method.
        # PLC ID format: "did:plc:abc123#dina_signing" — extract the fragment
        # after '#' and match exactly to avoid false positives from substring
        # matching (e.g., "#not_dina_signing" or "#dina_signing_v2").
        for vm in doc.get("verificationMethod", []):
            vm_id = vm.get("id", "")
            fragment = vm_id.rsplit("#", 1)[-1] if "#" in vm_id else vm_id
            if fragment == "dina_signing" or fragment == "key-1":
                multibase = vm.get("publicKeyMultibase", "")
                if not multibase.startswith("z"):
                    continue
                import base58
                raw = base58.b58decode(multibase[1:])
                if len(raw) != 34 or raw[0] != 0xed or raw[1] != 0x01:
                    continue
                ed25519_pub_bytes = bytes(raw[2:])
                # Convert Ed25519 public key to X25519 using cryptography library.
                ed25519_pub = Ed25519PublicKey.from_public_bytes(ed25519_pub_bytes)
                # The cryptography library doesn't expose Ed25519→X25519 directly.
                # Use nacl's crypto_sign_ed25519_pk_to_curve25519.
                import nacl.bindings
                x25519_pub_bytes = nacl.bindings.crypto_sign_ed25519_pk_to_curve25519(ed25519_pub_bytes)
                return x25519_pub_bytes
    except Exception:
        pass
    return None


def _resolve_homenode_xwing_key(
    homenode_did: str,
    plc_url: str = "https://plc.directory",
    expected_pub_hash: str | None = None,
) -> tuple[bytes, int] | None:
    """Resolve and verify the Home Node's X-Wing (`DPQ2`) public key from its PDS.

    1. Fetch the `did:plc` doc to extract `#dina_signing` (Ed25519 pubkey) and `#atproto_pds`.
    2. Fetch `com.dinakernel.crypto.encryptionKey` (`rkey=self`) from `#atproto_pds`.
    3. Verify `dina_sig` against `#dina_signing`.
    4. If `expected_pub_hash` was pinned (from `dina1:` setup code `node_pq_hash`),
       verify `SHA-256(pk) == expected_pub_hash` (fail closed on mismatch!).

    Returns `(public_key_bytes, key_id)` or `None` if the node publishes no PQ key yet.
    Raises `TransportError` if `expected_pub_hash` is set and does not match.
    """
    if not homenode_did.startswith("did:plc:"):
        return None
    try:
        import base58

        plc_resp = httpx.get(f"{plc_url.rstrip('/')}/{homenode_did}", timeout=10)
        if plc_resp.status_code != 200:
            return None
        doc = plc_resp.json()

        ed25519_pub: bytes | None = None
        for vm in doc.get("verificationMethod", []):
            vm_id = vm.get("id", "")
            fragment = vm_id.rsplit("#", 1)[-1] if "#" in vm_id else vm_id
            if fragment in ("dina_signing", "dina-signing", "key-1"):
                multibase = vm.get("publicKeyMultibase", "")
                if not multibase.startswith("z"):
                    continue
                raw = base58.b58decode(multibase[1:])
                if len(raw) == 34 and raw[0] == 0xED and raw[1] == 0x01:
                    ed25519_pub = bytes(raw[2:])
                    break
        if ed25519_pub is None:
            return None

        pds_url: str | None = None
        for svc in doc.get("service", []):
            svc_id = svc.get("id", "")
            if (
                svc_id == "#atproto_pds"
                or svc_id.endswith("#atproto_pds")
                or svc.get("type") == "AtprotoPersonalDataServer"
            ):
                ep = svc.get("serviceEndpoint", "")
                if isinstance(ep, str) and ep.strip():
                    pds_url = ep.strip().rstrip("/")
                    break
        if pds_url is None:
            return None

        rec_resp = httpx.get(
            f"{pds_url}/xrpc/com.atproto.repo.getRecord",
            params={
                "repo": homenode_did,
                "collection": PQC_ENCRYPTION_KEY_COLLECTION,
                "rkey": PQC_ENCRYPTION_KEY_RKEY,
            },
            timeout=10,
        )
        if rec_resp.status_code != 200:
            return None
        value = rec_resp.json().get("value")
        pk_bytes, key_id = verify_pqc_encryption_key_record(homenode_did, value, ed25519_pub)
        if expected_pub_hash is not None:
            actual_hash = xwing_public_key_hash_hex(pk_bytes)
            if actual_hash != expected_pub_hash.lower():
                raise TransportError(
                    "Home Node X-Wing public key hash mismatch against setup code pin"
                )
        return pk_bytes, key_id
    except TransportError:
        raise
    except Exception:
        return None


def _derive_cli_x25519_keys(identity: CLIIdentity) -> tuple[bytes, bytes]:
    """Derive X25519 keypair from CLI's Ed25519 signing key.

    Returns (x25519_private_bytes, x25519_public_bytes).
    Used for decrypting responses encrypted to the CLI's public key.
    """
    identity.ensure_loaded()
    ed25519_priv = identity._private_key
    # Get raw Ed25519 seed (first 32 bytes of private key).
    raw_priv = ed25519_priv.private_bytes_raw()
    # Convert Ed25519 private key to X25519 using NaCl bindings.
    import nacl.bindings
    x25519_priv_bytes = nacl.bindings.crypto_sign_ed25519_sk_to_curve25519(
        raw_priv + identity._raw_public_key()  # NaCl expects 64-byte ed25519 sk
    )
    x25519_pub_bytes = nacl.bindings.crypto_sign_ed25519_pk_to_curve25519(
        identity._raw_public_key()
    )
    return x25519_priv_bytes, x25519_pub_bytes


# Default expiry per operation type (seconds from now).
# Ordered longest-first to prevent substring false matches
# (e.g., "/v1/task" must NOT match "ask" before "task").
_EXPIRY_DEFAULTS = [
    # docs/DAILY_PLAN.md §4: a plan batch waits at MsgBox for a sleeping
    # phone. Core accepts its signature for 20 h on this route only.
    ("/v1/plan/inbox", 20 * 60 * 60),
    ("remember", 300),   # writes: 5 minutes
    ("task", 300),       # writes: 5 minutes (must be before "ask")
    ("status", 30),      # interactive reads: short
    ("ask", 30),         # interactive reads: short
    ("pair", 300),       # pairing: matches code TTL
]


def _expiry_for_path(path: str) -> int:
    """Return expires_at (unix timestamp) based on the API path."""
    for key, ttl in _EXPIRY_DEFAULTS:
        if key in path:
            return int(time.time()) + ttl
    return int(time.time()) + 300  # default: 5 minutes


class MsgBoxTransport:
    """Request via MsgBox WebSocket relay. For remote/NAT use.

    transport_name = "msgbox"  — readable in --verbose output so you can
    confirm every request is going through the relay, not direct HTTP.

    Each request():
    1. Connects to MsgBox WebSocket + Ed25519 challenge-response auth
    2. Drains any buffered responses
    3. Builds inner request JSON with Ed25519 signature headers
    4. Encrypts with Home Node's X25519 public key (NaCl sealed-box)
    5. Sends as binary-JSON RPC envelope
    6. Waits for response with matching id
    7. Decrypts and returns TransportResponse
    """

    transport_name: str = "msgbox"

    def __init__(
        self, msgbox_url: str, homenode_did: str,
        identity: CLIIdentity | None = None,
        homenode_x25519_pub: bytes | None = None,
        timeout: float = 30.0,
        *,
        homenode_xwing_pub: bytes | None = None,
        homenode_xwing_key_id: int = 0,
        homenode_xwing_pub_hash: str | None = None,
        pq_pinned: bool = False,
        cli_xwing: XWingKeypair | None = None,
    ) -> None:
        self._msgbox_url = msgbox_url
        self._homenode_did = homenode_did
        self._identity = identity or CLIIdentity()
        self._identity.ensure_loaded()
        self._timeout = timeout
        self._pending: dict[str, dict] = {}  # request_id → response envelope
        self._pq_pinned = pq_pinned
        self._homenode_xwing_pub: bytes | None = homenode_xwing_pub
        self._homenode_xwing_key_id: int = homenode_xwing_key_id
        self._cli_xwing: XWingKeypair | None = cli_xwing

        if self._cli_xwing is None:
            try:
                self._cli_xwing = load_or_generate_cli_xwing_keypair(self._identity._dir)
            except Exception as e:
                import logging
                logging.warning("MsgBoxTransport: CLI X-Wing key init failed: %s", e)
                self._cli_xwing = None

        # MT-24-I1 reliability fixes — the agent-daemon's main loop and
        # reconciler thread share one `MsgBoxTransport` instance and call
        # into it concurrently:
        #
        #   1. Serialise every `request()` call. Two threads opening WS
        #      handshakes from the same DID at once confused the relay's
        #      session tracking and produced spurious "auth_success
        #      timeout" errors that cascaded into a `mark_running`
        #      failure on the just-submitted task. RLock so re-entrant
        #      calls from the SAME thread (drain → request) are safe.
        #
        #   2. Bookkeeping for an implicit exponential backoff between
        #      attempts: after a failed connect/auth, the next call into
        #      `_connect_and_auth` waits `min(2**(n-1), 30)` seconds
        #      before opening a new socket. Resets on first success. Lets
        #      a transient relay flake recover without the daemon's
        #      poll loop tight-looping the relay during a brownout.
        self._lock = threading.RLock()
        self._consecutive_auth_failures = 0
        self._next_attempt_at = 0.0
        # Cap the backoff so a long-running daemon eventually retries on
        # a sane cadence even after extended outage. 30s aligns with
        # typical relay heartbeat windows.
        self._max_backoff_seconds = 30.0

        # Home Node's X25519 public key (legacy v1) and X-Wing key (DPQ2 v2).
        if homenode_x25519_pub is not None:
            self._homenode_x25519_pub = homenode_x25519_pub
        else:
            # Resolve from PLC document.
            self._homenode_x25519_pub = _resolve_homenode_x25519_pub(homenode_did)
            if self._homenode_xwing_pub is None:
                resolved_pq = _resolve_homenode_xwing_key(
                    homenode_did,
                    expected_pub_hash=homenode_xwing_pub_hash,
                )
                if resolved_pq is not None:
                    self._homenode_xwing_pub, self._homenode_xwing_key_id = resolved_pq
                    self._pq_pinned = True
            if self._homenode_x25519_pub is None and self._homenode_xwing_pub is None:
                import logging
                logging.warning(
                    "MsgBoxTransport: failed to resolve Home Node encryption key for %s. "
                    "Requests will be REJECTED (no plaintext fallback).", homenode_did
                )

        # CLI's own X25519 keys for decrypting responses.
        try:
            self._cli_x25519_priv, self._cli_x25519_pub = _derive_cli_x25519_keys(self._identity)
        except Exception as e:
            import logging
            logging.warning("MsgBoxTransport: X25519 key derivation failed: %s. "
                            "Response decryption will fail.", e)
            self._cli_x25519_priv = None
            self._cli_x25519_pub = None

    def request(
        self, method: str, path: str, headers: dict[str, str],
        body: str | None = None, request_id: str | None = None,
    ) -> TransportResponse:
        # MT-24-I1: serialise concurrent callers (the daemon's main loop
        # vs. the reconciler thread). Without this, two threads opening
        # WS handshakes from the same DID race each other on the relay
        # and the auth_success ack times out on at least one of them.
        # RLock so a re-entrant call from inside the same thread (e.g.
        # drain calling back into request mid-call) doesn't self-deadlock.
        with self._lock:
            return self._do_request(method, path, headers, body, request_id)

    def request_deferred(
        self, method: str, path: str, headers: dict[str, str],
        body: str | None = None, wait: float = 8.0,
    ) -> TransportResponse:
        """Send, wait up to ``wait`` seconds, and on silence leave the request
        with MsgBox for the Home Node to take when it wakes.

        No cancel is sent, so MsgBox keeps the envelope until its
        ``expires_at``. Returns the Home Node's answer when it came in time,
        else a 202 ``{"queued": true}``. Only for routes that refuse a second
        copy on their own (docs/DAILY_PLAN.md §4).
        """
        with self._lock:
            return self._do_request(
                method, path, headers, body, None, wait=wait, keep_on_timeout=True,
            )

    def _do_request(
        self, method: str, path: str, headers: dict[str, str],
        body: str | None = None, request_id: str | None = None,
        wait: float | None = None, keep_on_timeout: bool = False,
    ) -> TransportResponse:
        rid = request_id or uuid.uuid4().hex
        t_start = time.monotonic()
        _trace(rid, "request_begin", method=method, path=path, body_len=(len(body) if body else 0))

        # 1. Connect + authenticate.
        try:
            ws = self._connect_and_auth(rid)
        except TransportError as e:
            ms = int((time.monotonic() - t_start) * 1000)
            _trace(rid, "request_failed", leg="connect_auth", ms=ms, err=str(e))
            raise

        try:
            # 2. Drain buffered responses.
            self._drain_buffered(ws, rid=rid)

            # 3. Check if we already have the response (from drain).
            if rid in self._pending:
                env = self._pending.pop(rid)
                # Validate to_did matches our DID (from_did validated during drain).
                if env.get("to_did") == self._identity.did():
                    return self._parse_response(env)
                # Mismatched to_did — discard (possible injection attempt).

            # 4. Build inner request JSON with signed headers.
            query = ""
            if "?" in path:
                path, query = path.split("?", 1)
            body_bytes = body.encode() if body else b""

            # Pairing requests are NOT Ed25519-signed on the inner request.
            # /v1/pair/complete is in Core's optionalAuthPaths (the pairing
            # code is the auth); if we send X-DID + X-Signature the auth
            # middleware's Ed25519 branch runs first, tries to look up a
            # fresh did:key that isn't registered yet, and returns 401
            # "invalid signature" before the optionalAuthPaths bypass is
            # consulted. The envelope's from_did + body.public_key_multibase
            # give Core the binding it needs via VerifyPairingIdentityBinding.
            # See docs/designs/MSGBOX_TRANSPORT.md §"Pairing over MsgBox".
            is_pairing = path.startswith("/v1/pair/")
            if is_pairing:
                did = self._identity.did()  # still need did for envelope below
                inner_headers = dict(headers)
            else:
                # sign_request signature is (method, path, body, query) —
                # positional. Earlier code passed (method, path, query,
                # body_bytes) which swapped body/query into the wrong slots,
                # breaking signature validation.
                did, ts, nonce, sig = self._identity.sign_request(
                    method, path, body_bytes, query=query,
                )
                inner_headers = {
                    **headers,
                    "X-DID": did,
                    "X-Timestamp": ts,
                    "X-Nonce": nonce,
                    "X-Signature": sig,
                }
                pq_sig = self._identity.sign_request_pq(
                    method, path, ts, nonce, body_bytes, query=query,
                )
                if isinstance(pq_sig, str) and pq_sig:
                    inner_headers["X-Signature-PQ"] = pq_sig
                else:
                    inner_headers.pop("X-Signature-PQ", None)
            inner = json.dumps({
                "method": method,
                "path": f"{path}?{query}" if query else path,
                "headers": inner_headers,
                "body": body or "",
            })

            # 5. Encrypt inner JSON (NaCl sealed-box).
            t_enc = time.monotonic()
            ciphertext = self._encrypt(inner.encode())
            _trace(rid, "encrypted",
                   inner_len=len(inner), cipher_len=len(ciphertext),
                   ms=int((time.monotonic() - t_enc) * 1000))

            # 6. Build outer RPC envelope.
            env_data: dict = {
                "type": "rpc",
                "id": rid,
                "from_did": did,
                "to_did": self._homenode_did,
                "direction": "request",
                "expires_at": _expiry_for_path(path),
                "ciphertext": base64.b64encode(ciphertext).decode(),
            }
            # Emit subtype "pair" for pairing requests (MsgBox IP throttle).
            # Exact prefix match — avoids false positives from paths like /repair.
            if path.startswith("/v1/pair"):
                env_data["subtype"] = "pair"
            envelope = json.dumps(env_data).encode()

            # 7. Send as binary frame.
            t_send = time.monotonic()
            try:
                ws.send(envelope)
            except Exception as e:
                _trace(rid, "send_failed", err_type=type(e).__name__, err=str(e),
                       envelope_len=len(envelope))
                raise TransportError(
                    f"MsgBox send failed after {int((time.monotonic()-t_start)*1000)}ms "
                    f"(envelope={len(envelope)}B): {type(e).__name__}: {e}"
                ) from e
            _trace(rid, "sent", envelope_len=len(envelope),
                   ms=int((time.monotonic() - t_send) * 1000))

            # 8. Wait for response with matching id.
            #
            # `websockets.sync.client.ClientConnection.recv()` takes its own
            # `timeout=` argument; the underlying TCP `socket.settimeout()`
            # is NOT honoured by the library's protocol-aware recv loop. We
            # learnt that the hard way: passing only `ws.socket.settimeout()`
            # made `ws.recv()` block indefinitely so a missed response chip
            # showed up as a frozen CLI rather than a clean timeout.
            deadline = time.time() + (self._timeout if wait is None else wait)
            frames_seen = 0
            unmatched_ids: list[str] = []
            recv_err: Exception | None = None
            while time.time() < deadline:
                remaining = max(deadline - time.time(), 0.01)
                try:
                    data = ws.recv(timeout=remaining)
                except TimeoutError as e:
                    # websockets >= 12 raises TimeoutError when the per-recv
                    # deadline elapses without a frame. Treat as "no more
                    # frames inside the budget" and let the outer while-loop
                    # exit cleanly into the timeout-trace path below.
                    recv_err = e
                    _trace(rid, "recv_timeout",
                           frames_seen_before=frames_seen,
                           elapsed_ms=int((time.monotonic() - t_start) * 1000))
                    break
                except Exception as e:
                    recv_err = e
                    _trace(rid, "recv_exception",
                           err_type=type(e).__name__,
                           err=str(e)[:160],
                           frames_seen_before=frames_seen,
                           elapsed_ms=int((time.monotonic() - t_start) * 1000))
                    break
                frames_seen += 1
                if isinstance(data, (bytes, bytearray)):
                    data = data.decode("utf-8", errors="replace")
                try:
                    env = json.loads(data)
                except (json.JSONDecodeError, TypeError):
                    _trace(rid, "frame_unparseable", frame_no=frames_seen,
                           preview=str(data)[:80])
                    continue
                env_id = env.get("id", "")
                env_type = env.get("type", "")
                env_dir = env.get("direction", "")
                env_from = env.get("from_did", "")
                env_to = env.get("to_did", "")
                # Log every frame we see to expose mismatches between
                # what the Home Node sent and what we're matching against.
                _trace(rid, "frame_recv", frame_no=frames_seen,
                       type=env_type, dir=env_dir,
                       id8=env_id[:8],
                       from30=env_from[:30],
                       to30=env_to[:30],
                       expected_id8=rid[:8],
                       expected_from30=self._homenode_did[:30],
                       expected_to30=did[:30])
                if (env_type == "rpc" and env_dir == "response"
                        and env_id == rid
                        and env_from == self._homenode_did
                        and env.get("to_did") == did):
                    _trace(rid, "matched", frame_no=frames_seen,
                           total_ms=int((time.monotonic() - t_start) * 1000))
                    return self._parse_response(env)
                # Not our response — cache for later (with DID validation).
                if (env_type == "rpc" and env_dir == "response"
                        and env_from == self._homenode_did
                        and env.get("to_did") == did):
                    self._pending[env_id] = env
                    unmatched_ids.append(env_id[:8])
                else:
                    unmatched_ids.append(f"{env_type}:{env_id[:8]}")

            # 9. Timeout — send best-effort cancel so Core can abort in-progress work.
            total_ms = int((time.monotonic() - t_start) * 1000)
            _trace(rid, "timeout", frames_seen=frames_seen,
                   unmatched=",".join(unmatched_ids[:5]),
                   recv_err=type(recv_err).__name__ if recv_err else "",
                   total_ms=total_ms)
            if keep_on_timeout:
                # Leave the envelope at MsgBox: the Home Node takes it when it
                # reconnects, within the envelope's expires_at.
                _trace(rid, "queued", total_ms=total_ms)
                return TransportResponse(
                    status=202,
                    headers={"content-type": "application/json"},
                    body=json.dumps({"queued": True, "request_id": rid}),
                )
            self._send_cancel(ws, rid, did)
            raise TransportError(
                f"Home Node did not respond after {total_ms}ms "
                f"(frames_seen={frames_seen}, unmatched_ids={unmatched_ids[:3]}, "
                f"recv_err={type(recv_err).__name__ if recv_err else 'none'})"
            )
        finally:
            ws.close()

    def _connect_and_auth(self, rid: str = "") -> websockets.sync.client.ClientConnection:
        """Connect to MsgBox and perform Ed25519 challenge-response auth.

        MT-24-I1: implicit exponential backoff. After a failed connect or
        auth, the NEXT call here sleeps `min(2**(n-1), 30)` seconds before
        opening a fresh socket — caps tight-loop retries against a flaky
        relay. The counter resets on the first success.
        """
        # Implicit backoff window before retrying. We sleep here (not
        # before raising on the failing call) so a fresh transport never
        # introduces a phantom delay; the cost only kicks in on the
        # call AFTER a known-bad attempt.
        now = time.monotonic()
        if now < self._next_attempt_at:
            wait_s = self._next_attempt_at - now
            _trace(rid, "auth_backoff_wait",
                   wait_ms=int(wait_s * 1000),
                   consecutive_failures=self._consecutive_auth_failures)
            time.sleep(wait_s)

        t_connect = time.monotonic()
        try:
            # compression=None disables permessage-deflate. The MsgBox server
            # (Go coder/websocket) rejects compressed frames with RSV1 set as
            # "protocol error" and closes the socket. Must match server caps.
            ws = websockets.sync.client.connect(
                self._msgbox_url,
                open_timeout=5,
                close_timeout=2,
                compression=None,
            )
        except Exception as e:
            ms = int((time.monotonic() - t_connect) * 1000)
            _trace(rid, "ws_connect_failed", err_type=type(e).__name__, ms=ms)
            self._note_auth_failure()
            raise TransportError(
                f"MsgBox unreachable at {self._msgbox_url} (after {ms}ms): "
                f"{type(e).__name__}: {e}"
            ) from e
        _trace(rid, "ws_connected", ms=int((time.monotonic() - t_connect) * 1000))

        # Read challenge.
        t_chal = time.monotonic()
        try:
            chal_raw = ws.recv(timeout=5)
        except Exception as e:
            ws.close()
            ms = int((time.monotonic() - t_chal) * 1000)
            _trace(rid, "auth_challenge_failed", err_type=type(e).__name__, ms=ms)
            self._note_auth_failure()
            raise TransportError(
                f"MsgBox auth challenge timeout after {ms}ms: "
                f"{type(e).__name__}: {e}"
            ) from e

        chal = json.loads(chal_raw)
        if chal.get("type") != "auth_challenge":
            ws.close()
            self._note_auth_failure()
            raise TransportError(f"unexpected auth frame: {chal.get('type')}")

        # Sign challenge.
        payload = f"AUTH_RELAY\n{chal['nonce']}\n{chal['ts']}"
        self._identity.ensure_loaded()
        priv_key = self._identity._private_key
        sig = priv_key.sign(payload.encode())
        pub_raw = self._identity._raw_public_key()

        resp = json.dumps({
            "type": "auth_response",
            "did": self._identity.did(),
            "sig": sig.hex(),
            "pub": pub_raw.hex(),
        })
        ws.send(resp)

        # Wait for explicit {"type":"auth_success"} from the server. Without
        # this, the old code sent the first RPC request optimistically; under
        # slow links the server would reject the auth and close the socket
        # while the client was already writing, producing a spurious
        # "connection lost" error instead of a clean auth failure. The relay
        # is greenfield so there's no legacy server to be lenient with.
        t_ack = time.monotonic()
        try:
            ack_raw = ws.recv(timeout=5)
        except Exception as e:
            ws.close()
            ms = int((time.monotonic() - t_ack) * 1000)
            _trace(rid, "auth_success_timeout", err_type=type(e).__name__, ms=ms)
            self._note_auth_failure()
            raise TransportError(
                f"MsgBox auth_success timeout after {ms}ms: "
                f"{type(e).__name__}: {e}"
            ) from e
        try:
            ack = json.loads(ack_raw)
        except (json.JSONDecodeError, TypeError) as e:
            ws.close()
            self._note_auth_failure()
            raise TransportError(f"MsgBox auth_success parse error: {e}") from e
        if ack.get("type") != "auth_success":
            ws.close()
            self._note_auth_failure()
            raise TransportError(f"MsgBox auth rejected (got frame {ack.get('type')!r})")

        # Successful auth — reset the backoff window so the next call
        # connects immediately. Holding the failure counter past one
        # success would punish the daemon for transient flakes earlier
        # in its lifetime.
        self._consecutive_auth_failures = 0
        self._next_attempt_at = 0.0
        _trace(rid, "auth_done",
               total_ms=int((time.monotonic() - t_connect) * 1000))
        return ws

    def _note_auth_failure(self) -> None:
        """Record a connect/auth failure and arm the next-attempt backoff.

        Sequence is `1, 2, 4, 8, 16, 30, 30, …` seconds (capped). The
        wait is consumed at the *start* of the next `_connect_and_auth`
        call, so a fresh transport never sleeps and a stable relay
        never sees added latency.
        """
        self._consecutive_auth_failures += 1
        n = self._consecutive_auth_failures
        backoff = min(float(2 ** (n - 1)), self._max_backoff_seconds)
        self._next_attempt_at = time.monotonic() + backoff

    def _send_cancel(self, ws, request_id: str, from_did: str) -> None:
        """Send best-effort cancel envelope. Don't block on failure."""
        try:
            cancel = json.dumps({
                "type": "cancel",
                "cancel_of": request_id,
                "from_did": from_did,
                "to_did": self._homenode_did,
            }).encode()
            ws.send(cancel)
        except Exception:
            pass  # best-effort — connection may already be closed

    def _drain_buffered(self, ws, rid: str = "") -> None:
        """Consume any buffered envelopes sent immediately on connect."""
        import select
        drained = 0
        while True:
            # Non-blocking check for available data.
            ready = select.select([ws.socket], [], [], 0.1)
            if not ready[0]:
                break
            try:
                data = ws.recv(timeout=0.5)
            except Exception:
                break
            if isinstance(data, (bytes, bytearray)):
                data = data.decode("utf-8", errors="replace")
            try:
                env = json.loads(data)
            except (json.JSONDecodeError, TypeError):
                continue
            if (env.get("type") == "rpc"
                    and env.get("direction") == "response"
                    and env.get("from_did") == self._homenode_did
                    and env.get("to_did") == self._identity.did()):
                self._pending[env["id"]] = env
                drained += 1
        if drained > 0:
            _trace(rid, "drained", count=drained, pending_total=len(self._pending))

    @property
    def cli_xwing_keypair(self) -> XWingKeypair | None:
        return self._cli_xwing

    def _encrypt(self, plaintext: bytes) -> bytes:
        """Encrypt with Home Node's X-Wing key (DPQ2) if available, else v1 NaCl."""
        if self._homenode_xwing_pub is not None:
            return seal_encrypt_v2(
                plaintext,
                self._homenode_xwing_pub,
                key_id=self._homenode_xwing_key_id,
            )
        if self._pq_pinned:
            raise TransportError(
                "PQ downgrade rejected: Home Node is PQ-pinned but its X-Wing public key is unavailable"
            )
        if self._homenode_x25519_pub is None:
            raise TransportError(
                "Cannot send request: Home Node X25519 public key not available. "
                "PLC document lookup may have failed for " + self._homenode_did
            )
        recipient_pub = nacl.public.PublicKey(self._homenode_x25519_pub)
        sealed = nacl.public.SealedBox(recipient_pub).encrypt(plaintext)
        return sealed

    def _parse_response(self, env: dict) -> TransportResponse:
        """Parse a response envelope into TransportResponse."""
        ciphertext_raw = env.get("ciphertext", "{}")

        # Determine if the response is encrypted (base64) or plaintext JSON.
        is_encrypted = ciphertext_raw and not ciphertext_raw.startswith("{")

        inner_json = None
        if is_encrypted:
            # Encrypted response — auto-detect DPQ2 vs legacy v1 NaCl, with
            # anti-downgrade enforcement when PQ-pinned (PQC-I6).
            try:
                ct_bytes = base64.b64decode(ciphertext_raw)
            except Exception as e:
                raise TransportError(f"Response base64 decode failed: {e}") from e

            if is_dpq2_envelope(ct_bytes):
                if self._cli_xwing is None:
                    raise TransportError("Received DPQ2 response but CLI X-Wing key is unavailable")
                try:
                    plaintext = seal_decrypt_v2(ct_bytes, self._cli_xwing)
                    inner_json = json.loads(plaintext)
                except (PqcError, Exception) as e:
                    raise TransportError(f"DPQ2 response decryption failed: {e}") from e
            else:
                if self._pq_pinned:
                    raise TransportError(
                        str(PqcDowngradeError(
                            "PQ downgrade rejected: received classical v1 response from PQ-pinned Home Node"
                        ))
                    )
                if not self._cli_x25519_priv:
                    raise TransportError("Received encrypted response but CLI X25519 key is unavailable")
                try:
                    priv_key = nacl.public.PrivateKey(self._cli_x25519_priv)
                    unseal_box = nacl.public.SealedBox(priv_key)
                    plaintext = unseal_box.decrypt(ct_bytes)
                    inner_json = json.loads(plaintext)
                except Exception as e:
                    raise TransportError(f"Response decryption failed: {e}") from e
        else:
            # Plaintext JSON response. Core only ever sends plaintext for
            # ERROR responses (best-effort encryption, no user data — see
            # core msgbox_client.go "plaintext default (no user data in
            # errors)"). A SUCCESS payload must always be encrypted, so a
            # plaintext 2xx is illegitimate (a MITM-injected or
            # misconfigured success) and is rejected in production.
            #
            # CLI.2: gate the plaintext-success fallback to dev/test only.
            # Plaintext ERROR responses still pass through everywhere so the
            # user always sees a genuine failure; only plaintext SUCCESS is
            # blocked outside dev/test.
            try:
                inner_json = json.loads(ciphertext_raw)
            except (json.JSONDecodeError, TypeError):
                raise TransportError("Invalid response: not JSON and not encrypted")

            status = inner_json.get("status", 200)
            if 200 <= int(status) < 300 and not _dev_mode():
                raise TransportError(
                    "Refusing plaintext success response (status "
                    f"{status}): success payloads must be encrypted. Set "
                    "DINA_TEST_MODE=1 only in dev/test to allow plaintext."
                )

        return TransportResponse(
            status=inner_json.get("status", 200),
            headers=inner_json.get("headers", {}),
            body=inner_json.get("body", ""),
        )


def select_transport(
    mode: str,
    core_url: str | None,
    msgbox_url: str | None,
    homenode_did: str | None,
    timeout: float = 30.0,
    identity: CLIIdentity | None = None,
    *,
    homenode_xwing_pub_b64: str | None = None,
    homenode_xwing_key_id: int = 0,
    pq_pinned: bool = False,
) -> Transport:
    """Select transport based on mode.

    Args:
        mode: "direct", "msgbox", or "auto"
        core_url: Direct URL to Core (e.g., "http://localhost:18100")
        msgbox_url: MsgBox WebSocket URL (e.g., "wss://mailbox.dinakernel.com")
        homenode_did: Home Node DID for MsgBox addressing
        timeout: Request timeout in seconds
        identity: Key the MsgBox envelope is sealed under (default: the CLI's)

    Returns:
        A Transport instance.

    Raises:
        TransportError: If the selected transport cannot be created.
    """
    homenode_xwing_pub: bytes | None = None
    if homenode_xwing_pub_b64:
        try:
            homenode_xwing_pub = decode_xwing_public_key_b64(homenode_xwing_pub_b64)
        except PqcError as exc:
            raise TransportError(f"Invalid cached Home Node X-Wing public key: {exc}") from exc

    if mode == "direct":
        if not core_url:
            raise TransportError("transport=direct requires core_url")
        return DirectTransport(core_url, timeout)

    if mode == "msgbox":
        if not msgbox_url or not homenode_did:
            raise TransportError("transport=msgbox requires msgbox_url and homenode_did")
        return MsgBoxTransport(
            msgbox_url,
            homenode_did,
            identity=identity,
            timeout=timeout,
            homenode_xwing_pub=homenode_xwing_pub,
            homenode_xwing_key_id=homenode_xwing_key_id,
            pq_pinned=pq_pinned,
        )

    if mode == "auto":
        # Try direct first.
        if core_url:
            try:
                resp = httpx.get(f"{core_url.rstrip('/')}/healthz", timeout=2.0)
                if resp.status_code == 200:
                    return DirectTransport(core_url, timeout)
            except (httpx.ConnectError, httpx.TimeoutException):
                pass

        # Fall back to msgbox.
        if msgbox_url and homenode_did:
            return MsgBoxTransport(
                msgbox_url,
                homenode_did,
                identity=identity,
                timeout=timeout,
                homenode_xwing_pub=homenode_xwing_pub,
                homenode_xwing_key_id=homenode_xwing_key_id,
                pq_pinned=pq_pinned,
            )

        raise TransportError("Home Node unreachable")

    raise TransportError(f"unknown transport mode: {mode}")
