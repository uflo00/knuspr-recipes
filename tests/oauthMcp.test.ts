import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app.js';
import { loadConfig } from '../src/server/config.js';
import { KnusprClient } from '../src/server/services/knusprClient.js';

const GEMINI_REDIRECT_URIS = [
  'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-123',
  'https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-123',
  'https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-123',
  'https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-123',
  'https://oauth-redirect-sandbox.googleusercontent.com/a/user_bound_custom-mcp-123',
  'https://oauth-redirect-test.googleusercontent.com/a/user_bound_custom-mcp-123',
];

function createPkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge };
}

function createMockKnusprFetch(): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method || 'GET';

    if (url.pathname.endsWith('/login') && method === 'POST') {
      return new Response(
        JSON.stringify({ data: { user: { id: 99, name: 'Anna Tester' } } }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Set-Cookie': 'PHPSESSION=knuspr_live_session_123; Path=/; HttpOnly',
          },
        }
      );
    }

    if (url.pathname.endsWith('/search-metadata')) {
      const term = url.searchParams.get('search') || '';
      return new Response(
        JSON.stringify({
          data: {
            productList: [
              {
                productId: 55501,
                productName: `Bio ${term}`,
                imgPath: '/bio-1000.jpg',
                price: { full: 3.49 },
                textualAmount: '6 Stück',
                inStock: true,
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.pathname.endsWith('/v2/cart')) {
      return new Response(
        JSON.stringify({
          data: {
            cart: {
              items: {
                'of-55501': {
                  productId: 55501,
                  orderFieldId: 'of-55501',
                  productName: 'Bio Eier',
                  price: { amount: 3.49 },
                  quantity: 1,
                  textualAmount: '6 Stück',
                },
              },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(JSON.stringify({ error: 'unexpected mock route' }), { status: 404 });
  };
}

describe('Gemini Consumer OAuth 2.1 + Streamable HTTP MCP', () => {
  const config = loadConfig({
    SESSION_SECRET: 'test-session-secret-with-more-than-32-characters',
    PUBLIC_BASE_URL: 'https://knuspr-recipes.example.run.app',
  });

  const makeApp = () =>
    createApp(config, {
      knusprClient: new KnusprClient(config.knuspr, createMockKnusprFetch()),
    });

  it('exposes RFC 9728 / RFC 8414 discovery metadata and challenges unauthenticated /mcp calls', async () => {
    const app = makeApp();

    const unauthRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get('www-authenticate')).toContain(
      'resource_metadata="https://knuspr-recipes.example.run.app/.well-known/oauth-protected-resource/mcp"'
    );

    const prmRoot = await app.request('/.well-known/oauth-protected-resource');
    const prmScoped = await app.request('/.well-known/oauth-protected-resource/mcp');
    expect(prmRoot.status).toBe(200);
    expect(prmScoped.status).toBe(200);
    const prmJson = await prmScoped.json();
    expect(prmJson.resource).toBe('https://knuspr-recipes.example.run.app/mcp');
    expect(prmJson.authorization_servers).toEqual(['https://knuspr-recipes.example.run.app']);

    const asMeta = await (await app.request('/.well-known/oauth-authorization-server')).json();
    expect(asMeta.registration_endpoint).toBe('https://knuspr-recipes.example.run.app/oauth/register');
    expect(asMeta.authorization_endpoint).toBe('https://knuspr-recipes.example.run.app/oauth/authorize');
    expect(asMeta.token_endpoint).toBe('https://knuspr-recipes.example.run.app/oauth/token');
    expect(asMeta.revocation_endpoint).toBe('https://knuspr-recipes.example.run.app/oauth/revoke');
    expect(asMeta.response_types_supported).toContain('code');
    expect(asMeta.code_challenge_methods_supported).toContain('S256');
  });

  it('completes full Gemini DCR -> PKCE OAuth -> MCP tools/list -> tools/call -> refresh -> revoke flow', async () => {
    const app = makeApp();

    // 1. Dynamic Client Registration with all 6 Google Gemini consumer redirect URIs
    const dcrRes = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Google Gemini',
        redirect_uris: GEMINI_REDIRECT_URIS,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });
    expect(dcrRes.status).toBe(201);
    const dcrBody = await dcrRes.json();
    expect(dcrBody.client_id).toBeTruthy();
    expect(dcrBody.redirect_uris).toHaveLength(6);

    const clientId: string = dcrBody.client_id;
    const redirectUri = GEMINI_REDIRECT_URIS[0]!;
    const { verifier, challenge } = createPkcePair();
    const state = 'gemini-state-xyz';

    // 2. GET /oauth/authorize renders login consent page & sets CSRF cookie
    const authGetUrl =
      `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&state=${encodeURIComponent(state)}` +
      `&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`;

    const authPageRes = await app.request(authGetUrl);
    expect(authPageRes.status).toBe(200);
    const html = await authPageRes.text();
    expect(html).toContain('Google Gemini');
    const csrfMatch = html.match(/name="csrf_token"\s+value="([^"]+)"/);
    expect(csrfMatch?.[1]).toBeTruthy();
    const csrfToken = csrfMatch![1]!;
    const csrfCookie = (authPageRes.headers.get('set-cookie') || '').split(';')[0]!;
    expect(csrfCookie).toContain('knuspr_oauth_csrf=');

    // 3. POST /oauth/authorize signs in to Knuspr & redirects with auth code
    const authForm = new URLSearchParams({
      csrf_token: csrfToken,
      client_id: clientId,
      redirect_uri: redirectUri,
      state,
      scope: 'knuspr:read knuspr:write',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: 'https://knuspr-recipes.example.run.app/mcp',
      email: 'anna@example.com',
      password: 'secret-knuspr-password',
      lat: '48.156',
      lng: '11.568',
      decision: 'approve',
    });

    const authPostRes = await app.request('/oauth/authorize', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: csrfCookie,
      },
      body: authForm.toString(),
    });
    expect(authPostRes.status).toBe(302);
    const callbackUrl = new URL(authPostRes.headers.get('location')!);
    expect(callbackUrl.origin + callbackUrl.pathname).toBe(redirectUri);
    expect(callbackUrl.searchParams.get('state')).toBe(state);
    const code = callbackUrl.searchParams.get('code')!;
    expect(code).toBeTruthy();

    // 4a. Reject wrong PKCE verifier
    const badTokenRes = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: 'wrong-verifier-that-is-definitely-at-least-43-characters-long',
      }).toString(),
    });
    expect(badTokenRes.status).toBe(400);

    // 4b. Because auth code is single-use, let's verify replay is also rejected!
    const replayRes = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      }).toString(),
    });
    expect(replayRes.status).toBe(400);

    // 4c. Mint a fresh auth code and exchange with the valid PKCE verifier
    const freshAuthRes = await app.request('/oauth/authorize', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: csrfCookie,
      },
      body: authForm.toString(),
    });
    const freshCode = new URL(freshAuthRes.headers.get('location')!).searchParams.get('code')!;

    const tokenRes = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: freshCode,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tokens = await tokenRes.json();
    expect(tokens.token_type).toBe('Bearer');
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();

    // 5. Call MCP initialize, tools/list, and tools/call over Streamable HTTP
    const mcpHeaders = {
      Authorization: `Bearer ${tokens.access_token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };

    const initRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'gemini-test', version: '1.0.0' },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const initJson = await initRes.json();
    expect(initJson.result.serverInfo.name).toBe('knuspr-recipes');

    const listRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    const toolNames = listJson.result.tools.map((t: { name: string }) => t.name);
    expect(toolNames).toContain('search_products');
    expect(toolNames).toContain('search_ingredients_batch');
    expect(toolNames).toContain('get_cart');
    expect(toolNames).toContain('add_to_cart');
    expect(toolNames).toContain('remove_from_cart');
    expect(toolNames).toContain('scrape_recipe_url');

    const searchTool = listJson.result.tools.find((t: { name: string }) => t.name === 'search_products');
    expect(searchTool.annotations.readOnlyHint).toBe(true);
    const removeTool = listJson.result.tools.find((t: { name: string }) => t.name === 'remove_from_cart');
    expect(removeTool.annotations.destructiveHint).toBe(true);

    const callRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'search_products', arguments: { query: 'Eier', limit: 5 } },
      }),
    });
    expect(callRes.status).toBe(200);
    const callJson = await callRes.json();
    const searchPayload = JSON.parse(callJson.result.content[0].text);
    expect(searchPayload.searchUrl).toBe('https://www.knuspr.de/suche?q=Eier');
    expect(searchPayload.products[0].name).toBe('Bio Eier');
    expect(searchPayload.products[0].productId).toBe(55501);
    expect(searchPayload.products[0].url).toBe('https://www.knuspr.de/55501');
    expect(searchPayload.products[0].imageUrl).toBe('https://cdn.knuspr.de/bio-250.jpg');

    const cartCallRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: { name: 'get_cart', arguments: {} },
      }),
    });
    expect(cartCallRes.status).toBe(200);
    const cartPayload = JSON.parse((await cartCallRes.json()).result.content[0].text);
    expect(cartPayload.items[0].url).toBe('https://www.knuspr.de/55501');
    expect(cartPayload.checkoutUrl).toBe('https://www.knuspr.de/bestellung/mein-warenkorb');

    // 6. Refresh token rotates and works
    const refreshRes = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      }).toString(),
    });
    expect(refreshRes.status).toBe(200);
    const refreshed = await refreshRes.json();
    expect(refreshed.access_token).toBeTruthy();

    // 7. Revoke access token and confirm subsequent /mcp call returns 401
    const revokeRes = await app.request('/oauth/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: refreshed.access_token }).toString(),
    });
    expect(revokeRes.status).toBe(200);

    const afterRevoke = await app.request('/mcp', {
      method: 'POST',
      headers: {
        ...mcpHeaders,
        Authorization: `Bearer ${refreshed.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }),
    });
    expect(afterRevoke.status).toBe(401);
  });

  it('handles Knuspr 202 email confirmation challenge cleanly in OAuth authorize', async () => {
    let emailConfirmed = false;
    const mock202Fetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/login')) {
        return new Response(JSON.stringify({ status: 202, messages: [], data: null }), {
          status: 202,
          headers: {
            'Content-Type': 'application/json',
            'Set-Cookie': 'PHPSESSION_de-production=pending_sid_777; Path=/; HttpOnly',
          },
        });
      }
      if (url.pathname.endsWith('/v2/user-profile')) {
        const sentCookie = new Headers(init?.headers).get('cookie') || '';
        if (emailConfirmed && sentCookie.includes('pending_sid_777')) {
          return new Response(
            JSON.stringify({ data: { id: 77, name: 'Miriam' } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ status: 401 }), { status: 401 });
      }
      return new Response('{}', { status: 404 });
    };

    const app = createApp(config, {
      knusprClient: new KnusprClient(config.knuspr, mock202Fetch),
    });

    const dcrRes = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Google',
        redirect_uris: [GEMINI_REDIRECT_URIS[0]!],
        token_endpoint_auth_method: 'none',
      }),
    });
    const { client_id: clientId } = await dcrRes.json();
    const { challenge } = createPkcePair();
    const redirectUri = GEMINI_REDIRECT_URIS[0]!;

    const getRes = await app.request(
      `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}&state=st1` +
        `&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`
    );
    const html1 = await getRes.text();
    const csrf1 = html1.match(/name="csrf_token"\s+value="([^"]+)"/)![1]!;
    const cookie1 = (getRes.headers.get('set-cookie') || '').split(';')[0]!;

    // Submit email + password -> Knuspr returns 202 -> renders Step 2 email confirmation screen
    const step1Res = await app.request('/oauth/authorize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie1 },
      body: new URLSearchParams({
        csrf_token: csrf1,
        client_id: clientId,
        redirect_uri: redirectUri,
        state: 'st1',
        scope: 'knuspr:read knuspr:write',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource: 'https://knuspr-recipes.example.run.app/mcp',
        email: 'miriam@example.com',
        password: 'pw',
        lat: '48.156',
        lng: '11.568',
        decision: 'approve',
      }).toString(),
    });
    expect(step1Res.status).toBe(200);
    const html2 = await step1Res.text();
    expect(html2).toContain('Step 2: Confirm your email');
    const pendingToken = html2.match(/name="pending_login_token"\s+value="([^"]+)"/)![1]!;
    const csrf2 = html2.match(/name="csrf_token"\s+value="([^"]+)"/)![1]!;
    const cookie2 = (step1Res.headers.get('set-cookie') || '').split(';')[0]!;

    // Simulate user clicking Knuspr confirmation email link
    emailConfirmed = true;

    const step2Res = await app.request('/oauth/authorize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie2 },
      body: new URLSearchParams({
        csrf_token: csrf2,
        client_id: clientId,
        redirect_uri: redirectUri,
        state: 'st1',
        scope: 'knuspr:read knuspr:write',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource: 'https://knuspr-recipes.example.run.app/mcp',
        pending_login_token: pendingToken,
        email: 'miriam@example.com',
        lat: '48.156',
        lng: '11.568',
        decision: 'verify_pending',
      }).toString(),
    });
    expect(step2Res.status).toBe(302);
    const loc = new URL(step2Res.headers.get('location')!);
    expect(loc.searchParams.get('code')).toBeTruthy();
    expect(loc.searchParams.get('state')).toBe('st1');
  });
});
