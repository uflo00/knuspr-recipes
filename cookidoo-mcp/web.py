"""
Gemini-Compatible Remote MCP HTTP Server (OAuth 2.1 + PKCE + DCR)

Serves the Cookidoo / Thermomix TM7 FastMCP server over stateless Streamable HTTP
at POST /mcp, protected by a stateless AES-256-GCM OAuth 2.1 + Dynamic Client
Registration gateway designed for Google Gemini custom apps on Cloud Run.
"""

from __future__ import annotations

import base64
import html
import os
import secrets
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any
from urllib.parse import parse_qs, unquote, urlencode, urlsplit, urlunsplit

import uvicorn
from cookidoo_api import CookidooAuthData, CookidooLocalizationConfig
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import (
    HTMLResponse,
    JSONResponse,
    PlainTextResponse,
    RedirectResponse,
    Response,
)
from starlette.routing import Route

from cookidoo_service import (
    CookidooService,
    authenticate_cookidoo,
    parse_device,
    refresh_cookidoo_tokens,
)
from oauth_crypto import (
    ACCESS_TOKEN_TTL_SECONDS,
    AUTH_CODE_TTL_SECONDS,
    REFRESH_TOKEN_TTL_SECONDS,
    TokenGuardStore,
    hash_client_secret,
    resolve_session_secret,
    seal_oauth_token,
    timing_safe_equal,
    unseal_oauth_token,
    validate_redirect_uri,
    validate_redirect_uri_list,
    verify_pkce_s256,
)
from server import VERSION, _request_service, mcp

CSRF_COOKIE_NAME = "cookidoo_oauth_csrf"
SUPPORTED_SCOPES = ("cookidoo:read", "cookidoo:write")
DEFAULT_SCOPE = " ".join(SUPPORTED_SCOPES)

COUNTRY_PRESETS: tuple[tuple[str, str, str], ...] = (
    ("de", "de-DE", "Germany (de-DE)"),
    ("at", "de-AT", "Austria (de-AT)"),
    ("ch", "de-CH", "Switzerland (de-CH)"),
    ("gb", "en-GB", "United Kingdom (en-GB)"),
    ("us", "en-US", "United States (en-US)"),
    ("fr", "fr-FR", "France (fr-FR)"),
)


@dataclass(frozen=True)
class WebConfig:
    session_secret: bytes
    public_base_url: str | None = None
    is_production: bool = False
    static_client_id: str | None = None
    static_client_secret: str | None = None
    default_country: str = "de"
    default_language: str = "de-DE"
    default_device: str = "TM7"


@dataclass(frozen=True)
class ResolvedClient:
    client_id: str
    client_name: str
    redirect_uris: list[str] | str  # list[str] or "any_https"
    token_endpoint_auth_method: str
    secret_hash: str | None = None


def load_web_config() -> WebConfig:
    is_prod = os.getenv("NODE_ENV") == "production" or bool(os.getenv("K_SERVICE"))
    public_base = (os.getenv("PUBLIC_BASE_URL") or "").strip().rstrip("/") or None
    return WebConfig(
        session_secret=resolve_session_secret(os.getenv("SESSION_SECRET")),
        public_base_url=public_base,
        is_production=is_prod,
        static_client_id=(os.getenv("OAUTH_STATIC_CLIENT_ID") or "").strip() or None,
        static_client_secret=(os.getenv("OAUTH_STATIC_CLIENT_SECRET") or "").strip() or None,
        default_country=os.getenv("COOKIDOO_COUNTRY", "de").strip().lower() or "de",
        default_language=os.getenv("COOKIDOO_LANGUAGE", "de-DE").strip() or "de-DE",
        default_device=os.getenv("COOKIDOO_DEVICE", "TM7").strip().upper() or "TM7",
    )


def resolve_public_origin(request: Request, config: WebConfig) -> str:
    if config.public_base_url:
        return config.public_base_url
    proto = request.headers.get("x-forwarded-proto", "").split(",")[0].strip() or request.url.scheme
    host = (
        request.headers.get("x-forwarded-host", "").split(",")[0].strip()
        or request.headers.get("host", "").strip()
        or request.url.netloc
    )
    return f"{proto}://{host}"


def _append_query_params(base_url: str, params: dict[str, str | None]) -> str:
    split = urlsplit(base_url)
    existing = parse_qs(split.query, keep_blank_values=True)
    for key, value in params.items():
        if value is not None:
            existing[key] = [value]
    query = urlencode(existing, doseq=True)
    return urlunsplit((split.scheme, split.netloc, split.path, query, split.fragment))


def _set_cors(response: Response, request: Request, *, mcp_mode: bool = False) -> Response:
    origin = request.headers.get("origin") or "*"
    response.headers["Access-Control-Allow-Origin"] = origin
    if mcp_mode:
        response.headers["Access-Control-Allow-Methods"] = "POST, GET, DELETE, OPTIONS"
        response.headers["Access-Control-Allow-Headers"] = (
            "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id"
        )
        response.headers["Access-Control-Expose-Headers"] = "WWW-Authenticate, MCP-Protocol-Version"
    else:
        response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
        response.headers["Access-Control-Allow-Headers"] = (
            "Authorization, Content-Type, MCP-Protocol-Version"
        )
    return response


def _resolve_client(client_id: str, config: WebConfig) -> ResolvedClient | None:
    if config.static_client_id and timing_safe_equal(client_id, config.static_client_id):
        return ResolvedClient(
            client_id=client_id,
            client_name="Configured Gemini Client",
            redirect_uris="any_https",
            token_endpoint_auth_method=(
                "client_secret_post" if config.static_client_secret else "none"
            ),
            secret_hash=(
                hash_client_secret(config.static_client_secret)
                if config.static_client_secret
                else None
            ),
        )

    dcr = unseal_oauth_token("dcr_client", client_id, config.session_secret)
    if not dcr:
        return None
    return ResolvedClient(
        client_id=client_id,
        client_name=str(dcr.get("clientName") or "AI Assistant"),
        redirect_uris=list(dcr.get("redirectUris") or []),
        token_endpoint_auth_method=str(dcr.get("tokenEndpointAuthMethod") or "none"),
        secret_hash=dcr.get("secretHash"),
    )


def _is_redirect_allowed(client: ResolvedClient, redirect_uri: string_or_empty) -> bool:
    clean = validate_redirect_uri(redirect_uri)
    if not clean:
        return False
    if client.redirect_uris == "any_https":
        return True
    return clean in client.redirect_uris


string_or_empty = str


async def _parse_form_or_json(request: Request) -> dict[str, str]:
    ct = (request.headers.get("content-type") or "").lower()
    if "application/json" in ct:
        try:
            raw = await request.json()
        except Exception:
            return {}
        if isinstance(raw, dict):
            return {k: v for k, v in raw.items() if isinstance(v, str)}
        return {}
    body = (await request.body()).decode("utf-8", errors="replace")
    parsed = parse_qs(body, keep_blank_values=True)
    return {k: vals[0] for k, vals in parsed.items() if vals}


def _extract_client_credentials(request: Request, body: dict[str, str]) -> tuple[str, str | None]:
    auth = request.headers.get("authorization") or ""
    if auth.lower().startswith("basic "):
        try:
            decoded = base64.b64decode(auth[6:].strip()).decode("utf-8")
            if ":" in decoded:
                cid, csec = decoded.split(":", 1)
                return unquote(cid), unquote(csec)
        except Exception:
            pass
    return body.get("client_id", ""), body.get("client_secret")


def _compute_access_ttl(cookidoo_expires_at: float) -> int:
    """Clamp Gemini access_token TTL so Gemini refreshes before Cookidoo's token expires."""
    remaining = int(cookidoo_expires_at - time.time()) - 60
    return max(60, min(ACCESS_TOKEN_TTL_SECONDS, remaining))


def _render_authorize_page(
    *,
    client_name: str,
    client_id: str,
    redirect_uri: str,
    state: str,
    scope: str,
    code_challenge: str,
    code_challenge_method: str,
    resource: str,
    csrf_token: str,
    country: str,
    language: str,
    device: str,
    email: str = "",
    error: str | None = None,
) -> str:
    esc = html.escape
    preset_options = "".join(
        f'<option value="{esc(c)}|{esc(lang)}" '
        f"{'selected' if c == country and lang == language else ''}>"
        f"{esc(label)}</option>"
        for c, lang, label in COUNTRY_PRESETS
    )
    device_options = "".join(
        f'<option value="{d}" {"selected" if d == device else ""}>Thermomix {d}</option>'
        for d in ("TM7", "TM6", "TM5")
    )
    error_html = f'<div class="error" role="alert">{esc(error)}</div>' if error else ""

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Connect Thermomix / Cookidoo — Cookidoo MCP</title>
  <style>
    * {{ box-sizing: border-box; }}
    body {{
      margin: 0;
      min-height: 100dvh;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #f4f7f5;
      color: #16241b;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }}
    .card {{
      width: 100%;
      max-width: 430px;
      background: #fff;
      border: 1px solid #dce6df;
      border-radius: 20px;
      padding: 28px 24px;
      box-shadow: 0 10px 30px rgba(22, 36, 27, 0.06);
    }}
    .brand {{
      display: flex;
      align-items: center;
      gap: 12px;
      margin-bottom: 18px;
    }}
    .badge {{
      width: 44px;
      height: 44px;
      border-radius: 12px;
      background: #008248;
      color: #fff;
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: 800;
      font-size: 18px;
      flex-shrink: 0;
    }}
    h1 {{ font-size: 20px; margin: 0; line-height: 1.25; }}
    .sub {{ font-size: 13px; color: #52665a; margin: 4px 0 0; }}
    .client-pill {{
      background: #eaf6ef;
      border: 1px solid #cde9d8;
      color: #145234;
      border-radius: 12px;
      padding: 10px 12px;
      font-size: 13px;
      margin-bottom: 18px;
      line-height: 1.45;
    }}
    .error {{
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: #991b1b;
      border-radius: 12px;
      padding: 10px 12px;
      font-size: 13px;
      margin-bottom: 16px;
    }}
    label {{
      display: block;
      font-size: 12px;
      font-weight: 600;
      color: #35473c;
      margin-bottom: 6px;
    }}
    input, select {{
      width: 100%;
      padding: 10px 12px;
      border: 1px solid #d1ddd5;
      border-radius: 10px;
      font-size: 14px;
      background: #f8faf9;
      color: #16241b;
      margin-bottom: 14px;
    }}
    input:focus, select:focus {{
      outline: none;
      border-color: #008248;
      background: #fff;
      box-shadow: 0 0 0 3px rgba(0, 130, 72, 0.14);
    }}
    .row {{ display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }}
    .actions {{ display: flex; gap: 10px; margin-top: 6px; }}
    .btn {{
      flex: 1;
      padding: 12px 14px;
      border-radius: 12px;
      font-size: 14px;
      font-weight: 700;
      cursor: pointer;
      border: 1px solid transparent;
    }}
    .btn-primary {{ background: #008248; color: #fff; }}
    .btn-primary:hover {{ background: #006839; }}
    .btn-secondary {{ background: #eef3f0; color: #35473c; border-color: #d1ddd5; flex: 0 0 auto; }}
    .note {{
      margin-top: 14px;
      font-size: 11px;
      color: #52665a;
      line-height: 1.5;
    }}
  </style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <div class="badge">TM7</div>
      <div>
        <h1>Connect Cookidoo</h1>
        <p class="sub">Authorize MCP access to your Thermomix &amp; Cookidoo account</p>
      </div>
    </div>

    <div class="client-pill">
      <strong>{esc(client_name)}</strong> requests access to search Cookidoo recipes, read your
      shopping list &amp; My Week meal plan, and create Guided Cooking recipes for your Thermomix.
    </div>

    {error_html}

    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="csrf_token" value="{esc(csrf_token)}" />
      <input type="hidden" name="client_id" value="{esc(client_id)}" />
      <input type="hidden" name="redirect_uri" value="{esc(redirect_uri)}" />
      <input type="hidden" name="state" value="{esc(state)}" />
      <input type="hidden" name="scope" value="{esc(scope)}" />
      <input type="hidden" name="code_challenge" value="{esc(code_challenge)}" />
      <input type="hidden" name="code_challenge_method" value="{esc(code_challenge_method)}" />
      <input type="hidden" name="resource" value="{esc(resource)}" />

      <label for="email">Cookidoo Email</label>
      <input
        id="email" name="email" type="email" autocomplete="email"
        required value="{esc(email)}" placeholder="you@example.com"
      />

      <label for="password">Cookidoo Password</label>
      <input
        id="password" name="password" type="password" autocomplete="current-password"
        required placeholder="Your Cookidoo password"
      />

      <div class="row">
        <div>
          <label for="locale">Region</label>
          <select id="locale" name="locale">{preset_options}</select>
        </div>
        <div>
          <label for="device">Thermomix Model</label>
          <select id="device" name="device">{device_options}</select>
        </div>
      </div>

      <div class="actions">
        <button type="submit" name="decision" value="deny" class="btn btn-secondary">
          Cancel
        </button>
        <button type="submit" name="decision" value="approve" class="btn btn-primary">
          Sign in &amp; Authorize
        </button>
      </div>

      <p class="note">
        Your Cookidoo password is used once to sign in and immediately discarded. Only the
        resulting Cookidoo OAuth tokens are sealed inside your AES-256-GCM encrypted MCP token.
      </p>
    </form>
  </main>
</body>
</html>"""


AuthFn = Callable[
    [str, str, str, str], Awaitable[tuple[CookidooAuthData, CookidooLocalizationConfig]]
]
RefreshFn = Callable[[CookidooAuthData, CookidooLocalizationConfig], Awaitable[CookidooAuthData]]


def create_app(
    config: WebConfig | None = None,
    *,
    token_guard: TokenGuardStore | None = None,
    auth_fn: AuthFn = authenticate_cookidoo,
    refresh_fn: RefreshFn = refresh_cookidoo_tokens,
) -> Starlette:
    cfg = config or load_web_config()
    guard = token_guard or TokenGuardStore()

    # In-memory cache of rotated Cookidoo tokens within a warm instance (keyed by session sub)
    live_auth_cache: dict[str, CookidooAuthData] = {}

    mcp_asgi = mcp.http_app(path="/mcp", stateless_http=True, json_response=True)

    @asynccontextmanager
    async def app_lifespan(app: Starlette) -> AsyncIterator[None]:
        async with mcp_asgi.lifespan(app):
            yield

    async def health(request: Request) -> Response:
        return JSONResponse({"status": "ok", "service": "cookidoo-mcp", "version": VERSION})

    async def index(request: Request) -> Response:
        origin = resolve_public_origin(request, cfg)
        body_style = (
            "font-family:system-ui,sans-serif;max-width:560px;"
            "margin:48px auto;padding:0 20px;color:#16241b"
        )
        return HTMLResponse(
            f"""<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8" />
            <meta name="viewport" content="width=device-width, initial-scale=1.0" />
            <title>Cookidoo TM7 MCP Server</title></head>
            <body style="{body_style}">
            <h1>Thermomix TM7 &amp; Cookidoo MCP</h1>
            <p>Gemini-compatible Remote MCP Server (OAuth 2.1 + PKCE + DCR).</p>
            <p><strong>MCP Endpoint:</strong> <code>{html.escape(origin)}/mcp</code></p>
            <p>Add this URL in Gemini under <em>Settings → Connected Apps → Custom apps</em>
            and sign in with your Cookidoo account.</p>
            </body></html>"""
        )

    async def options_oauth(request: Request) -> Response:
        return _set_cors(Response(status_code=204), request)

    async def protected_resource(request: Request) -> Response:
        origin = resolve_public_origin(request, cfg)
        resp = JSONResponse(
            {
                "resource": f"{origin}/mcp",
                "authorization_servers": [origin],
                "scopes_supported": list(SUPPORTED_SCOPES),
                "bearer_methods_supported": ["header"],
            }
        )
        return _set_cors(resp, request)

    async def auth_server_metadata(request: Request) -> Response:
        origin = resolve_public_origin(request, cfg)
        resp = JSONResponse(
            {
                "issuer": origin,
                "authorization_endpoint": f"{origin}/oauth/authorize",
                "token_endpoint": f"{origin}/oauth/token",
                "registration_endpoint": f"{origin}/oauth/register",
                "revocation_endpoint": f"{origin}/oauth/revoke",
                "response_types_supported": ["code"],
                "grant_types_supported": ["authorization_code", "refresh_token"],
                "token_endpoint_auth_methods_supported": [
                    "none",
                    "client_secret_post",
                    "client_secret_basic",
                ],
                "code_challenge_methods_supported": ["S256"],
                "scopes_supported": list(SUPPORTED_SCOPES),
            }
        )
        return _set_cors(resp, request)

    async def oauth_register(request: Request) -> Response:
        try:
            body = await request.json()
        except Exception:
            body = None
        if not isinstance(body, dict):
            return _set_cors(
                JSONResponse(
                    {
                        "error": "invalid_client_metadata",
                        "error_description": "Expected JSON body.",
                    },
                    status_code=400,
                ),
                request,
            )

        ok, uris_or_err = validate_redirect_uri_list(body.get("redirect_uris"))
        if not ok:
            return _set_cors(
                JSONResponse(
                    {"error": "invalid_redirect_uri", "error_description": uris_or_err},
                    status_code=400,
                ),
                request,
            )
        redirect_uris = uris_or_err
        assert isinstance(redirect_uris, list)

        raw_auth = body.get("token_endpoint_auth_method")
        auth_method = (
            raw_auth if raw_auth in ("client_secret_post", "client_secret_basic") else "none"
        )
        raw_name = body.get("client_name")
        client_name = (
            raw_name.strip()[:100]
            if isinstance(raw_name, str) and raw_name.strip()
            else "AI Assistant"
        )
        issued_at = int(time.time())
        client_secret = None if auth_method == "none" else secrets.token_urlsafe(24)

        client_payload: dict[str, Any] = {
            "clientName": client_name,
            "redirectUris": redirect_uris,
            "tokenEndpointAuthMethod": auth_method,
            "secretHash": hash_client_secret(client_secret) if client_secret else None,
            "iat": issued_at,
        }
        client_id = seal_oauth_token("dcr_client", client_payload, cfg.session_secret)

        response_body: dict[str, Any] = {
            "client_id": client_id,
            "client_id_issued_at": issued_at,
            "client_name": client_name,
            "redirect_uris": redirect_uris,
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": auth_method,
        }
        if client_secret:
            response_body["client_secret"] = client_secret
            response_body["client_secret_expires_at"] = 0

        return _set_cors(JSONResponse(response_body, status_code=201), request)

    async def oauth_authorize_get(request: Request) -> Response:
        q = request.query_params
        response_type = q.get("response_type", "")
        client_id = q.get("client_id", "")
        redirect_uri = q.get("redirect_uri", "")
        state = q.get("state", "")
        scope = q.get("scope") or DEFAULT_SCOPE
        code_challenge = q.get("code_challenge", "")
        code_challenge_method = q.get("code_challenge_method", "")
        resource = q.get("resource", "")

        client = _resolve_client(client_id, cfg)
        if not client:
            return PlainTextResponse("Unknown or invalid client_id.", status_code=400)
        if not _is_redirect_allowed(client, redirect_uri):
            return PlainTextResponse("Invalid or unregistered redirect_uri.", status_code=400)

        if response_type != "code":
            return RedirectResponse(
                _append_query_params(
                    redirect_uri,
                    {
                        "error": "unsupported_response_type",
                        "error_description": "Only response_type=code is supported.",
                        "state": state or None,
                    },
                ),
                status_code=302,
            )

        if not code_challenge or code_challenge_method != "S256":
            return RedirectResponse(
                _append_query_params(
                    redirect_uri,
                    {
                        "error": "invalid_request",
                        "error_description": "PKCE with code_challenge_method=S256 is required.",
                        "state": state or None,
                    },
                ),
                status_code=302,
            )

        nonce = secrets.token_urlsafe(16)
        csrf_token = seal_oauth_token(
            "csrf",
            {"nonce": nonce, "clientId": client_id, "redirectUri": redirect_uri},
            cfg.session_secret,
            ttl_seconds=600,
        )
        page = _render_authorize_page(
            client_name=client.client_name,
            client_id=client_id,
            redirect_uri=redirect_uri,
            state=state,
            scope=scope,
            code_challenge=code_challenge,
            code_challenge_method=code_challenge_method,
            resource=resource,
            csrf_token=csrf_token,
            country=cfg.default_country,
            language=cfg.default_language,
            device=cfg.default_device,
        )
        resp = HTMLResponse(page, headers={"Cache-Control": "no-store"})
        resp.set_cookie(
            CSRF_COOKIE_NAME,
            nonce,
            httponly=True,
            secure=cfg.is_production,
            samesite="lax",
            path="/oauth/authorize",
            max_age=600,
        )
        return resp

    async def oauth_authorize_post(request: Request) -> Response:
        form = await _parse_form_or_json(request)
        client_id = form.get("client_id", "")
        redirect_uri = form.get("redirect_uri", "")
        state = form.get("state", "")
        scope = form.get("scope") or DEFAULT_SCOPE
        code_challenge = form.get("code_challenge", "")
        code_challenge_method = form.get("code_challenge_method", "")
        resource = form.get("resource", "")
        decision = form.get("decision", "approve")

        client = _resolve_client(client_id, cfg)
        if not client or not _is_redirect_allowed(client, redirect_uri):
            return PlainTextResponse("Invalid client_id or redirect_uri.", status_code=400)

        csrf_cookie = request.cookies.get(CSRF_COOKIE_NAME) or ""
        csrf_data = unseal_oauth_token("csrf", form.get("csrf_token", ""), cfg.session_secret)
        if (
            not csrf_cookie
            or not csrf_data
            or not timing_safe_equal(csrf_cookie, str(csrf_data.get("nonce", "")))
            or csrf_data.get("clientId") != client_id
            or csrf_data.get("redirectUri") != redirect_uri
        ):
            return PlainTextResponse(
                "Authorization form expired or invalid CSRF token. Please retry from Gemini.",
                status_code=400,
            )

        if decision == "deny":
            return RedirectResponse(
                _append_query_params(
                    redirect_uri,
                    {
                        "error": "access_denied",
                        "error_description": "The user declined authorization.",
                        "state": state or None,
                    },
                ),
                status_code=302,
            )

        if not code_challenge or code_challenge_method != "S256":
            return RedirectResponse(
                _append_query_params(
                    redirect_uri,
                    {
                        "error": "invalid_request",
                        "error_description": "PKCE S256 is required.",
                        "state": state or None,
                    },
                ),
                status_code=302,
            )

        email = form.get("email", "").strip()
        password = form.get("password", "")
        locale_raw = form.get("locale", f"{cfg.default_country}|{cfg.default_language}")
        if "|" in locale_raw:
            country, language = locale_raw.split("|", 1)
        else:
            country, language = cfg.default_country, cfg.default_language
        country = country.strip().lower() or cfg.default_country
        language = language.strip() or cfg.default_language
        device_raw = form.get("device", cfg.default_device).strip().upper() or cfg.default_device

        def rerender_error(error_msg: str) -> Response:
            next_nonce = secrets.token_urlsafe(16)
            next_csrf = seal_oauth_token(
                "csrf",
                {"nonce": next_nonce, "clientId": client_id, "redirectUri": redirect_uri},
                cfg.session_secret,
                ttl_seconds=600,
            )
            page = _render_authorize_page(
                client_name=client.client_name,
                client_id=client_id,
                redirect_uri=redirect_uri,
                state=state,
                scope=scope,
                code_challenge=code_challenge,
                code_challenge_method=code_challenge_method,
                resource=resource,
                csrf_token=next_csrf,
                country=country,
                language=language,
                device=device_raw,
                email=email,
                error=error_msg,
            )
            r = HTMLResponse(page, status_code=401, headers={"Cache-Control": "no-store"})
            r.set_cookie(
                CSRF_COOKIE_NAME,
                next_nonce,
                httponly=True,
                secure=cfg.is_production,
                samesite="lax",
                path="/oauth/authorize",
                max_age=600,
            )
            return r

        if not email or not password:
            return rerender_error("Enter your Cookidoo email and password.")

        try:
            device = parse_device(device_raw)
            auth_data, localization = await auth_fn(email, password, country, language)
        except Exception as err:
            return rerender_error(f"Could not sign in to Cookidoo: {err}")

        sub = str(uuid.uuid4())
        code_payload: dict[str, Any] = {
            "jti": str(uuid.uuid4()),
            "sub": sub,
            "clientId": client_id,
            "redirectUri": redirect_uri,
            "codeChallenge": code_challenge,
            "scope": scope,
            "resource": resource or None,
            "email": email,
            "device": device.value,
            "country": localization.country_code,
            "language": localization.language,
            "siteUrl": localization.url,
            "cookidooAccess": auth_data.access_token,
            "cookidooRefresh": auth_data.refresh_token,
            "cookidooExp": auth_data.expires_at,
        }
        code = seal_oauth_token(
            "auth_code", code_payload, cfg.session_secret, ttl_seconds=AUTH_CODE_TTL_SECONDS
        )
        return RedirectResponse(
            _append_query_params(redirect_uri, {"code": code, "state": state or None}),
            status_code=302,
        )

    async def oauth_token(request: Request) -> Response:
        body = await _parse_form_or_json(request)
        grant_type = body.get("grant_type", "")
        client_id, client_secret = _extract_client_credentials(request, body)

        def json_resp(data: dict[str, Any], status_code: int = 200) -> Response:
            resp = JSONResponse(
                data,
                status_code=status_code,
                headers={"Cache-Control": "no-store", "Pragma": "no-cache"},
            )
            return _set_cors(resp, request)

        client = _resolve_client(client_id, cfg)
        if not client:
            return json_resp(
                {"error": "invalid_client", "error_description": "Unknown client_id."}, 401
            )
        if client.secret_hash:
            if not client_secret or not timing_safe_equal(
                hash_client_secret(client_secret), client.secret_hash
            ):
                return json_resp(
                    {"error": "invalid_client", "error_description": "Invalid client_secret."}, 401
                )

        if grant_type == "authorization_code":
            code = body.get("code", "")
            redirect_uri = body.get("redirect_uri", "")
            code_verifier = body.get("code_verifier", "")

            payload = unseal_oauth_token("auth_code", code, cfg.session_secret)
            if not payload:
                return json_resp(
                    {
                        "error": "invalid_grant",
                        "error_description": "Authorization code is invalid or expired.",
                    },
                    400,
                )
            if not guard.consume_auth_code(str(payload["jti"])):
                return json_resp(
                    {
                        "error": "invalid_grant",
                        "error_description": "Authorization code has already been used.",
                    },
                    400,
                )
            if payload.get("clientId") != client_id or payload.get("redirectUri") != redirect_uri:
                return json_resp(
                    {
                        "error": "invalid_grant",
                        "error_description": "Client or redirect_uri mismatch.",
                    },
                    400,
                )
            if not verify_pkce_s256(code_verifier, str(payload.get("codeChallenge", ""))):
                return json_resp(
                    {
                        "error": "invalid_grant",
                        "error_description": "PKCE code_verifier verification failed.",
                    },
                    400,
                )

            access_ttl = _compute_access_ttl(float(payload["cookidooExp"]))
            shared_claims = {
                "sub": payload["sub"],
                "clientId": client_id,
                "scope": payload["scope"],
                "email": payload["email"],
                "device": payload["device"],
                "country": payload["country"],
                "language": payload["language"],
                "siteUrl": payload["siteUrl"],
                "cookidooAccess": payload["cookidooAccess"],
                "cookidooRefresh": payload["cookidooRefresh"],
                "cookidooExp": payload["cookidooExp"],
            }
            access_token = seal_oauth_token(
                "access_token",
                {"jti": str(uuid.uuid4()), **shared_claims},
                cfg.session_secret,
                ttl_seconds=access_ttl,
            )
            refresh_token = seal_oauth_token(
                "refresh_token",
                {"jti": str(uuid.uuid4()), **shared_claims},
                cfg.session_secret,
                ttl_seconds=REFRESH_TOKEN_TTL_SECONDS,
            )
            return json_resp(
                {
                    "access_token": access_token,
                    "token_type": "Bearer",
                    "expires_in": access_ttl,
                    "refresh_token": refresh_token,
                    "scope": payload["scope"],
                }
            )

        if grant_type == "refresh_token":
            token_str = body.get("refresh_token", "")
            payload = unseal_oauth_token("refresh_token", token_str, cfg.session_secret)
            if (
                not payload
                or payload.get("clientId") != client_id
                or guard.is_revoked(str(payload["jti"]))
            ):
                return json_resp(
                    {
                        "error": "invalid_grant",
                        "error_description": "Refresh token is invalid or expired.",
                    },
                    400,
                )

            sub = str(payload["sub"])
            cached = live_auth_cache.get(sub)
            current_auth = cached or CookidooAuthData(
                access_token=str(payload["cookidooAccess"]),
                refresh_token=str(payload["cookidooRefresh"]),
                expires_at=float(payload["cookidooExp"]),
            )
            localization = CookidooLocalizationConfig(
                country_code=str(payload["country"]),
                language=str(payload["language"]),
                url=str(payload["siteUrl"]),
            )

            try:
                refreshed_auth = await refresh_fn(current_auth, localization)
            except Exception:
                return json_resp(
                    {
                        "error": "invalid_grant",
                        "error_description": (
                            "Cookidoo session expired. Please reconnect your Cookidoo account."
                        ),
                    },
                    400,
                )

            live_auth_cache[sub] = refreshed_auth
            guard.revoke_token(str(payload["jti"]))

            access_ttl = _compute_access_ttl(refreshed_auth.expires_at)
            shared_claims = {
                "sub": sub,
                "clientId": client_id,
                "scope": payload["scope"],
                "email": payload["email"],
                "device": payload["device"],
                "country": payload["country"],
                "language": payload["language"],
                "siteUrl": payload["siteUrl"],
                "cookidooAccess": refreshed_auth.access_token,
                "cookidooRefresh": refreshed_auth.refresh_token,
                "cookidooExp": refreshed_auth.expires_at,
            }
            access_token = seal_oauth_token(
                "access_token",
                {"jti": str(uuid.uuid4()), **shared_claims},
                cfg.session_secret,
                ttl_seconds=access_ttl,
            )
            next_refresh = seal_oauth_token(
                "refresh_token",
                {"jti": str(uuid.uuid4()), **shared_claims},
                cfg.session_secret,
                ttl_seconds=REFRESH_TOKEN_TTL_SECONDS,
            )
            return json_resp(
                {
                    "access_token": access_token,
                    "token_type": "Bearer",
                    "expires_in": access_ttl,
                    "refresh_token": next_refresh,
                    "scope": payload["scope"],
                }
            )

        return json_resp(
            {
                "error": "unsupported_grant_type",
                "error_description": "Supported grant types: authorization_code, refresh_token.",
            },
            400,
        )

    async def oauth_revoke(request: Request) -> Response:
        body = await _parse_form_or_json(request)
        raw_token = body.get("token", "")
        if raw_token:
            access = unseal_oauth_token("access_token", raw_token, cfg.session_secret)
            if access:
                guard.revoke_token(str(access["jti"]))
                live_auth_cache.pop(str(access.get("sub", "")), None)
            refresh = unseal_oauth_token("refresh_token", raw_token, cfg.session_secret)
            if refresh:
                guard.revoke_token(str(refresh["jti"]))
                live_auth_cache.pop(str(refresh.get("sub", "")), None)
        return _set_cors(JSONResponse({"revoked": True}), request)

    def _unauthorized_mcp(request: Request, description: str) -> Response:
        origin = resolve_public_origin(request, cfg)
        resp = JSONResponse(
            {"error": "invalid_token", "error_description": description},
            status_code=401,
            headers={
                "WWW-Authenticate": (
                    f'Bearer realm="cookidoo-mcp", '
                    f'resource_metadata="{origin}/.well-known/oauth-protected-resource/mcp", '
                    f'error="invalid_token"'
                )
            },
        )
        return _set_cors(resp, request, mcp_mode=True)

    async def mcp_endpoint(scope: dict[str, Any], receive: Any, send: Any) -> None:
        request = Request(scope, receive=receive)
        method = request.method.upper()

        if method == "OPTIONS":
            resp = _set_cors(Response(status_code=204), request, mcp_mode=True)
            await resp(scope, receive, send)
            return

        if method == "GET":
            resp = _set_cors(
                JSONResponse(
                    {
                        "error": "Method Not Allowed",
                        "message": "Use POST /mcp for Streamable HTTP MCP requests.",
                    },
                    status_code=405,
                    headers={"Allow": "POST, DELETE, OPTIONS"},
                ),
                request,
                mcp_mode=True,
            )
            await resp(scope, receive, send)
            return

        if method == "DELETE":
            resp = _set_cors(Response(status_code=204), request, mcp_mode=True)
            await resp(scope, receive, send)
            return

        auth_header = request.headers.get("authorization") or ""
        if not auth_header.lower().startswith("bearer "):
            resp = _unauthorized_mcp(request, "Authentication required.")
            await resp(scope, receive, send)
            return

        token = auth_header[7:].strip()
        payload = unseal_oauth_token("access_token", token, cfg.session_secret)
        if not payload or guard.is_revoked(str(payload["jti"])):
            resp = _unauthorized_mcp(request, "Access token is invalid, expired, or revoked.")
            await resp(scope, receive, send)
            return

        sub = str(payload["sub"])
        auth_data = live_auth_cache.get(sub) or CookidooAuthData(
            access_token=str(payload["cookidooAccess"]),
            refresh_token=str(payload["cookidooRefresh"]),
            expires_at=float(payload["cookidooExp"]),
        )
        localization = CookidooLocalizationConfig(
            country_code=str(payload["country"]),
            language=str(payload["language"]),
            url=str(payload["siteUrl"]),
        )

        def on_auth_update(updated: CookidooAuthData) -> None:
            live_auth_cache[sub] = updated

        service = CookidooService.from_auth_data(
            email=str(payload["email"]),
            auth_data=auth_data,
            localization=localization,
            device=parse_device(str(payload.get("device", "TM7"))),
            on_auth_data_update=on_auth_update,
        )

        origin_hdr = request.headers.get("origin") or "*"

        async def send_with_cors(message: dict[str, Any]) -> None:
            if message["type"] == "http.response.start":
                headers = list(message.get("headers") or [])
                existing_keys = {k.lower() for k, _ in headers}
                if b"access-control-allow-origin" not in existing_keys:
                    headers.append((b"access-control-allow-origin", origin_hdr.encode("latin-1")))
                if b"access-control-expose-headers" not in existing_keys:
                    headers.append(
                        (
                            b"access-control-expose-headers",
                            b"WWW-Authenticate, MCP-Protocol-Version",
                        )
                    )
                message = {**message, "headers": headers}
            await send(message)

        ctx_token = _request_service.set(service)
        try:
            await mcp_asgi(scope, receive, send_with_cors)
        finally:
            _request_service.reset(ctx_token)
            await service.close()

    # Starlette Route treats a non-Request-taking callable only when passed via endpoint class/ASGI;
    # wrap mcp_endpoint cleanly using a lightweight ASGI app Route.
    class _McpAsgiApp:
        async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
            await mcp_endpoint(scope, receive, send)

    routes = [
        Route("/", index, methods=["GET"]),
        Route("/health", health, methods=["GET"]),
        Route("/.well-known/oauth-protected-resource", protected_resource, methods=["GET"]),
        Route("/.well-known/oauth-protected-resource/mcp", protected_resource, methods=["GET"]),
        Route("/.well-known/oauth-authorization-server", auth_server_metadata, methods=["GET"]),
        Route("/.well-known/openid-configuration", auth_server_metadata, methods=["GET"]),
        Route("/.well-known/{path:path}", options_oauth, methods=["OPTIONS"]),
        Route("/oauth/register", oauth_register, methods=["POST"]),
        Route("/oauth/authorize", oauth_authorize_get, methods=["GET"]),
        Route("/oauth/authorize", oauth_authorize_post, methods=["POST"]),
        Route("/oauth/token", oauth_token, methods=["POST"]),
        Route("/oauth/revoke", oauth_revoke, methods=["POST"]),
        Route("/oauth/{path:path}", options_oauth, methods=["OPTIONS"]),
        Route("/mcp", _McpAsgiApp(), methods=["POST", "GET", "DELETE", "OPTIONS"]),
    ]

    return Starlette(routes=routes, lifespan=app_lifespan)


def main() -> None:
    port = int(os.getenv("PORT", "8080"))
    app = create_app()
    uvicorn.run(app, host="0.0.0.0", port=port, proxy_headers=True, forwarded_allow_ips="*")


if __name__ == "__main__":
    main()
