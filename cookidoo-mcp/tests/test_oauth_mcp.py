import base64
import hashlib
import re
import time
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from cookidoo_api import CookidooAuthData, CookidooLocalizationConfig

from cookidoo_service import CookidooService, ShoppingListSnapshot
from oauth_crypto import resolve_session_secret
from web import WebConfig, create_app

GEMINI_REDIRECT_URIS = [
    "https://oauth-redirect.googleusercontent.com/r/gemini-app",
    "https://oauth-redirect-sandbox.googleusercontent.com/r/gemini-app",
    "https://vertexaisearch.cloud.google.com/oauth-redirect",
]


def _pkce_pair() -> tuple[str, str]:
    verifier = "a" * 64
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest())
        .rstrip(b"=")
        .decode("ascii")
    )
    return verifier, challenge


@pytest.fixture
def oauth_app():
    auth_calls: list[tuple[str, str, str, str]] = []
    refresh_calls: list[CookidooAuthData] = []

    async def fake_auth(email: str, password: str, country: str, language: str):
        auth_calls.append((email, password, country, language))
        if password != "secret123":
            raise RuntimeError("Invalid credentials")
        return (
            CookidooAuthData(
                access_token="ck_access_1",
                refresh_token="ck_refresh_1",
                expires_at=time.time() + 3600,
            ),
            CookidooLocalizationConfig(
                country_code=country,
                language=language,
                url=f"https://cookidoo.{country}/foundation/{language}",
            ),
        )

    async def fake_refresh(auth_data: CookidooAuthData, localization: CookidooLocalizationConfig):
        refresh_calls.append(auth_data)
        return CookidooAuthData(
            access_token="ck_access_2",
            refresh_token="ck_refresh_2",
            expires_at=time.time() + 3600,
        )

    cfg = WebConfig(
        session_secret=resolve_session_secret("test-secret-key-for-unit-tests"),
        public_base_url="https://cookidoo-mcp.example.run.app",
        is_production=False,
    )
    app = create_app(cfg, auth_fn=fake_auth, refresh_fn=fake_refresh)
    return app, auth_calls, refresh_calls


async def test_health_and_discovery_endpoints(oauth_app):
    app, _, _ = oauth_app
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="https://cookidoo-mcp.example.run.app"
        ) as client:
            h = await client.get("/health")
            assert h.status_code == 200
            assert h.json()["status"] == "ok"

            prm_root = await client.get("/.well-known/oauth-protected-resource")
            prm_mcp = await client.get("/.well-known/oauth-protected-resource/mcp")
            assert prm_root.status_code == 200
            assert prm_root.json() == prm_mcp.json()
            assert prm_root.json()["resource"] == "https://cookidoo-mcp.example.run.app/mcp"
            assert prm_root.json()["authorization_servers"] == [
                "https://cookidoo-mcp.example.run.app"
            ]

            meta = await client.get("/.well-known/oauth-authorization-server")
            assert meta.status_code == 200
            body = meta.json()
            assert (
                body["registration_endpoint"]
                == "https://cookidoo-mcp.example.run.app/oauth/register"
            )
            assert body["code_challenge_methods_supported"] == ["S256"]


async def test_dcr_rejects_private_redirect_uri(oauth_app):
    app, _, _ = oauth_app
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="https://cookidoo-mcp.example.run.app"
        ) as client:
            bad = await client.post(
                "/oauth/register",
                json={"client_name": "Bad", "redirect_uris": ["https://169.254.169.254/cb"]},
            )
            assert bad.status_code == 400
            assert bad.json()["error"] == "invalid_redirect_uri"


async def test_full_gemini_oauth_mcp_refresh_and_revoke_flow(oauth_app, monkeypatch):
    app, auth_calls, refresh_calls = oauth_app

    async def fake_get_shopping_list(self):
        return ShoppingListSnapshot(
            recipes=[SimpleNamespace(id="r42", name="Tomatensuppe")],
            ingredients=[
                SimpleNamespace(
                    id="i1",
                    name="Tomaten",
                    description="500 g",
                    preparation=None,
                    is_owned=False,
                )
            ],
            additional_items=[],
        )

    monkeypatch.setattr(CookidooService, "get_shopping_list", fake_get_shopping_list)

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="https://cookidoo-mcp.example.run.app",
            follow_redirects=False,
        ) as client:
            # 1. Unauthenticated /mcp returns 401 with RFC 9728 WWW-Authenticate
            unauth = await client.post(
                "/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "initialize"}
            )
            assert unauth.status_code == 401
            assert (
                'resource_metadata="https://cookidoo-mcp.example.run.app/.well-known/oauth-protected-resource/mcp"'
                in unauth.headers["www-authenticate"]
            )

            # GET /mcp returns 405 Method Not Allowed (stateless Streamable HTTP)
            get_mcp = await client.get("/mcp")
            assert get_mcp.status_code == 405

            # 2. Dynamic Client Registration (Gemini redirect URIs)
            reg = await client.post(
                "/oauth/register",
                json={
                    "client_name": "Gemini",
                    "redirect_uris": GEMINI_REDIRECT_URIS,
                    "token_endpoint_auth_method": "none",
                },
            )
            assert reg.status_code == 201
            client_id = reg.json()["client_id"]

            # 3. GET /oauth/authorize -> CSRF cookie + HTML form
            verifier, challenge = _pkce_pair()
            auth_get = await client.get(
                "/oauth/authorize",
                params={
                    "response_type": "code",
                    "client_id": client_id,
                    "redirect_uri": GEMINI_REDIRECT_URIS[0],
                    "state": "xyz123",
                    "code_challenge": challenge,
                    "code_challenge_method": "S256",
                },
            )
            assert auth_get.status_code == 200
            csrf_match = re.search(r'name="csrf_token" value="([^"]+)"', auth_get.text)
            assert csrf_match is not None
            csrf_token = csrf_match.group(1)

            # 4. POST /oauth/authorize with wrong password -> 401 rerender
            bad_login = await client.post(
                "/oauth/authorize",
                data={
                    "csrf_token": csrf_token,
                    "client_id": client_id,
                    "redirect_uri": GEMINI_REDIRECT_URIS[0],
                    "state": "xyz123",
                    "code_challenge": challenge,
                    "code_challenge_method": "S256",
                    "decision": "approve",
                    "email": "user@example.com",
                    "password": "wrong",
                    "locale": "de|de-DE",
                    "device": "TM7",
                },
            )
            assert bad_login.status_code == 401
            csrf_match2 = re.search(r'name="csrf_token" value="([^"]+)"', bad_login.text)
            assert csrf_match2 is not None
            csrf_token2 = csrf_match2.group(1)

            # 5. POST /oauth/authorize with valid credentials -> 302 with code
            auth_post = await client.post(
                "/oauth/authorize",
                data={
                    "csrf_token": csrf_token2,
                    "client_id": client_id,
                    "redirect_uri": GEMINI_REDIRECT_URIS[0],
                    "state": "xyz123",
                    "code_challenge": challenge,
                    "code_challenge_method": "S256",
                    "decision": "approve",
                    "email": "user@example.com",
                    "password": "secret123",
                    "locale": "de|de-DE",
                    "device": "TM7",
                },
            )
            assert auth_post.status_code == 302
            loc = urlsplit(auth_post.headers["location"])
            qs = parse_qs(loc.query)
            assert qs["state"] == ["xyz123"]
            code = qs["code"][0]
            assert auth_calls[-1] == ("user@example.com", "secret123", "de", "de-DE")

            # 6. Token exchange rejects wrong PKCE verifier
            bad_tok = await client.post(
                "/oauth/token",
                data={
                    "grant_type": "authorization_code",
                    "client_id": client_id,
                    "redirect_uri": GEMINI_REDIRECT_URIS[0],
                    "code": code,
                    "code_verifier": "b" * 64,
                },
            )
            assert bad_tok.status_code == 400

            # Re-authorize for a fresh single-use code (since auth code was consumed)
            auth_get2 = await client.get(
                "/oauth/authorize",
                params={
                    "response_type": "code",
                    "client_id": client_id,
                    "redirect_uri": GEMINI_REDIRECT_URIS[0],
                    "state": "s2",
                    "code_challenge": challenge,
                    "code_challenge_method": "S256",
                },
            )
            csrf_token3 = re.search(r'name="csrf_token" value="([^"]+)"', auth_get2.text).group(1)
            auth_post2 = await client.post(
                "/oauth/authorize",
                data={
                    "csrf_token": csrf_token3,
                    "client_id": client_id,
                    "redirect_uri": GEMINI_REDIRECT_URIS[0],
                    "state": "s2",
                    "code_challenge": challenge,
                    "code_challenge_method": "S256",
                    "decision": "approve",
                    "email": "user@example.com",
                    "password": "secret123",
                    "locale": "de|de-DE",
                    "device": "TM7",
                },
            )
            code2 = parse_qs(urlsplit(auth_post2.headers["location"]).query)["code"][0]

            # 7. Token exchange succeeds with valid PKCE verifier
            tok = await client.post(
                "/oauth/token",
                data={
                    "grant_type": "authorization_code",
                    "client_id": client_id,
                    "redirect_uri": GEMINI_REDIRECT_URIS[0],
                    "code": code2,
                    "code_verifier": verifier,
                },
            )
            assert tok.status_code == 200
            tokens = tok.json()
            access_token = tokens["access_token"]
            refresh_token = tokens["refresh_token"]
            assert tokens["token_type"] == "Bearer"

            # 8. Authenticated MCP initialize + tools/list + tools/call (stateless HTTP)
            mcp_headers = {
                "Authorization": f"Bearer {access_token}",
                "Accept": "application/json, text/event-stream",
            }
            init_resp = await client.post(
                "/mcp",
                headers=mcp_headers,
                json={
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2025-03-26",
                        "capabilities": {},
                        "clientInfo": {"name": "gemini-test", "version": "1.0"},
                    },
                },
            )
            assert init_resp.status_code == 200
            assert init_resp.json()["result"]["serverInfo"]["name"] == "cookidoo-mcp-server"

            list_resp = await client.post(
                "/mcp",
                headers=mcp_headers,
                json={"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
            )
            assert list_resp.status_code == 200
            tool_names = {t["name"] for t in list_resp.json()["result"]["tools"]}
            assert "get_shopping_list" in tool_names
            assert "schedule_recipe" in tool_names
            assert "upload_custom_recipe" in tool_names
            assert len(tool_names) == 13

            call_resp = await client.post(
                "/mcp",
                headers=mcp_headers,
                json={
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": {"name": "get_shopping_list", "arguments": {}},
                },
            )
            assert call_resp.status_code == 200
            content_text = call_resp.json()["result"]["content"][0]["text"]
            assert "500 g Tomaten" in content_text
            assert "Tomatensuppe" in content_text

            # 9. Refresh token rotates Cookidoo & MCP tokens
            ref_resp = await client.post(
                "/oauth/token",
                data={
                    "grant_type": "refresh_token",
                    "client_id": client_id,
                    "refresh_token": refresh_token,
                },
            )
            assert ref_resp.status_code == 200
            assert len(refresh_calls) == 1
            new_access = ref_resp.json()["access_token"]
            assert new_access != access_token

            # Old refresh token cannot be reused
            replay_ref = await client.post(
                "/oauth/token",
                data={
                    "grant_type": "refresh_token",
                    "client_id": client_id,
                    "refresh_token": refresh_token,
                },
            )
            assert replay_ref.status_code == 400

            # 10. Revoke new access token -> /mcp returns 401
            rev = await client.post("/oauth/revoke", data={"token": new_access})
            assert rev.status_code == 200
            after_rev = await client.post(
                "/mcp",
                headers={
                    "Authorization": f"Bearer {new_access}",
                    "Accept": "application/json, text/event-stream",
                },
                json={"jsonrpc": "2.0", "id": 4, "method": "tools/list", "params": {}},
            )
            assert after_rev.status_code == 401
