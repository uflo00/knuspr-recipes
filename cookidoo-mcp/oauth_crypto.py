"""
Stateless OAuth 2.1 + PKCE S256 + DCR Cryptography Helpers

Mirrors knuspr-recipes' stateless AES-256-GCM token design so Cloud Run can
scale to zero without a database while remaining fully compatible with Gemini's
Remote MCP OAuth 2.1 + Dynamic Client Registration flow.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import json
import os
import secrets
import time
from typing import Any, Literal
from urllib.parse import urlparse

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

IV_LENGTH = 12
MAX_DCR_REDIRECT_URIS = 12
AUTH_CODE_TTL_SECONDS = 300  # 5 minutes
ACCESS_TOKEN_TTL_SECONDS = 3600  # 1 hour max (clamped to Cookidoo access token expiry)
REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 90  # 90 days (persistent linking)

TokenPurpose = Literal["dcr_client", "auth_code", "access_token", "refresh_token", "csrf"]


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64url_decode(data: str) -> bytes:
    padding = "=" * (-len(data) % 4)
    return base64.urlsafe_b64decode(data + padding)


def derive_key(secret: bytes, purpose: TokenPurpose) -> bytes:
    return hmac.new(secret, f"cookidoo-oauth:{purpose}".encode(), hashlib.sha256).digest()


def resolve_session_secret(raw: str | None) -> bytes:
    """Derive a 32-byte key from SESSION_SECRET (or an ephemeral dev key if unset)."""
    if raw and raw.strip():
        return hashlib.sha256(raw.strip().encode("utf-8")).digest()
    if os.getenv("NODE_ENV") == "production" or os.getenv("K_SERVICE"):
        raise RuntimeError(
            "SESSION_SECRET environment variable must be set in production / Cloud Run."
        )
    return secrets.token_bytes(32)


def seal_oauth_token(
    purpose: TokenPurpose,
    data: dict[str, Any],
    secret: bytes,
    ttl_seconds: int | None = None,
) -> str:
    key = derive_key(secret, purpose)
    iv = os.urandom(IV_LENGTH)
    envelope: dict[str, Any] = {"t": purpose, "d": data}
    if ttl_seconds is not None:
        envelope["exp"] = int(time.time()) + ttl_seconds
    plaintext = json.dumps(envelope, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    ciphertext = AESGCM(key).encrypt(iv, plaintext, purpose.encode("utf-8"))
    return _b64url_encode(iv + ciphertext)


def unseal_oauth_token(
    purpose: TokenPurpose,
    token: str,
    secret: bytes,
) -> dict[str, Any] | None:
    try:
        raw = _b64url_decode(token)
        if len(raw) <= IV_LENGTH + 16:
            return None
        iv = raw[:IV_LENGTH]
        ciphertext = raw[IV_LENGTH:]
        key = derive_key(secret, purpose)
        plaintext = AESGCM(key).decrypt(iv, ciphertext, purpose.encode("utf-8"))
        envelope = json.loads(plaintext.decode("utf-8"))
        if not isinstance(envelope, dict) or envelope.get("t") != purpose:
            return None
        exp = envelope.get("exp")
        if isinstance(exp, (int, float)) and time.time() > exp:
            return None
        data = envelope.get("d")
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def hash_client_secret(secret: str) -> str:
    return _b64url_encode(hashlib.sha256(secret.encode("utf-8")).digest())


def timing_safe_equal(a: str, b: str) -> bool:
    return hmac.compare_digest(a.encode("utf-8"), b.encode("utf-8"))


def verify_pkce_s256(code_verifier: str, code_challenge: str) -> bool:
    """Verify OAuth 2.1 PKCE S256: BASE64URL(SHA256(code_verifier)) == code_challenge."""
    if not code_verifier or not code_challenge:
        return False
    if not (43 <= len(code_verifier) <= 128):
        return False
    try:
        verifier_bytes = code_verifier.encode("ascii")
    except UnicodeEncodeError:
        return False
    computed = _b64url_encode(hashlib.sha256(verifier_bytes).digest())
    return timing_safe_equal(computed, code_challenge)


def _is_blocked_ip(host: str) -> bool:
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return False
    return (
        addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_reserved
        or addr.is_unspecified
    )


def validate_redirect_uri(raw_uri: str) -> str | None:
    """Validate OAuth redirect URIs for Dynamic Client Registration.

    Permits public HTTPS URLs (including Google's oauth-redirect*.googleusercontent.com
    and vertexaisearch.cloud.google.com) as well as localhost/127.0.0.1 for local dev.
    """
    if not isinstance(raw_uri, str) or len(raw_uri) > 2048:
        return None
    try:
        parsed = urlparse(raw_uri)
    except ValueError:
        return None

    if (
        not parsed.scheme
        or not parsed.netloc
        or parsed.username
        or parsed.password
        or parsed.fragment
    ):
        return None

    host = (parsed.hostname or "").lower()
    if not host:
        return None
    is_loopback = host in ("localhost", "127.0.0.1", "::1")

    if parsed.scheme == "http":
        return raw_uri if is_loopback else None
    if parsed.scheme != "https":
        return None
    if _is_blocked_ip(host) and not is_loopback:
        return None
    return raw_uri


def validate_redirect_uri_list(uris: Any) -> tuple[bool, list[str] | str]:
    if not isinstance(uris, list) or len(uris) == 0:
        return False, "redirect_uris must be a non-empty array."
    if len(uris) > MAX_DCR_REDIRECT_URIS:
        return False, f"At most {MAX_DCR_REDIRECT_URIS} redirect_uris are allowed."

    validated: list[str] = []
    seen: set[str] = set()
    for item in uris:
        if not isinstance(item, str):
            return False, "All redirect_uris must be strings."
        clean = validate_redirect_uri(item)
        if not clean:
            return False, f"Invalid or disallowed redirect_uri: {item}"
        if clean not in seen:
            seen.add(clean)
            validated.append(clean)
    return True, validated


class TokenGuardStore:
    """Bounded in-memory store for single-use auth codes and revoked token JTIs."""

    def __init__(self) -> None:
        self._used_codes: dict[str, float] = {}
        self._revoked_tokens: dict[str, float] = {}

    @staticmethod
    def _prune(store: dict[str, float]) -> None:
        if len(store) < 200:
            return
        now = time.time()
        expired = [k for k, exp in store.items() if exp <= now]
        for k in expired:
            store.pop(k, None)

    def consume_auth_code(self, jti: str) -> bool:
        self._prune(self._used_codes)
        if jti in self._used_codes:
            return False
        self._used_codes[jti] = time.time() + AUTH_CODE_TTL_SECONDS
        return True

    def revoke_token(self, jti: str) -> None:
        self._prune(self._revoked_tokens)
        self._revoked_tokens[jti] = time.time() + REFRESH_TOKEN_TTL_SECONDS

    def is_revoked(self, jti: str) -> bool:
        exp = self._revoked_tokens.get(jti)
        if exp is None:
            return False
        if exp <= time.time():
            self._revoked_tokens.pop(jti, None)
            return False
        return True
