import crypto from 'node:crypto';
import { Hono, type Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import type { ServerConfig } from '../config.js';
import { CITY_PRESETS } from '../../shared/types.js';
import { KnusprClient, KnusprEmailConfirmationError } from '../services/knusprClient.js';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTH_CODE_TTL_SECONDS,
  hashClientSecret,
  REFRESH_TOKEN_TTL_SECONDS,
  sealOAuthToken,
  timingSafeEqualStr,
  TokenGuardStore,
  unsealOAuthToken,
  validateRedirectUri,
  validateRedirectUriList,
  verifyPkceS256,
  type AccessTokenPayload,
  type AuthCodePayload,
  type CsrfPayload,
  type DcrClientPayload,
  type PendingLoginPayload,
  type RefreshTokenPayload,
} from '../lib/oauthCrypto.js';

const CSRF_COOKIE_NAME = 'knuspr_oauth_csrf';
const SUPPORTED_SCOPES = ['knuspr:read', 'knuspr:write'] as const;
const DEFAULT_SCOPE = SUPPORTED_SCOPES.join(' ');
const COORD_REGEX = /^-?\d{1,3}(\.\d+)?$/;

export function resolvePublicOrigin(c: Context, config: ServerConfig): string {
  if (config.publicBaseUrl) return config.publicBaseUrl;
  const reqUrl = new URL(c.req.url);
  const proto =
    c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() ||
    reqUrl.protocol.replace(':', '');
  const host =
    c.req.header('x-forwarded-host')?.split(',')[0]?.trim() ||
    c.req.header('host')?.trim() ||
    reqUrl.host;
  return `${proto}://${host}`;
}

function escapeHtml(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function appendQueryParams(baseUrl: string, params: Record<string, string | undefined>): string {
  const url = new URL(baseUrl);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) url.searchParams.set(k, v);
  }
  return url.toString();
}

interface ResolvedClient {
  clientId: string;
  clientName: string;
  redirectUris: string[] | 'any_https';
  tokenEndpointAuthMethod: 'none' | 'client_secret_post' | 'client_secret_basic';
  secretHash?: string;
}

function resolveClient(clientId: string, config: ServerConfig): ResolvedClient | null {
  // 1. Optional static client (useful for Gemini Enterprise or pre-registered clients)
  if (config.oauth.staticClientId && timingSafeEqualStr(clientId, config.oauth.staticClientId)) {
    return {
      clientId,
      clientName: 'Configured Gemini Client',
      redirectUris: 'any_https',
      tokenEndpointAuthMethod: config.oauth.staticClientSecret ? 'client_secret_post' : 'none',
      secretHash: config.oauth.staticClientSecret
        ? hashClientSecret(config.oauth.staticClientSecret)
        : undefined,
    };
  }

  // 2. Stateless DCR client sealed with SESSION_SECRET
  const dcr = unsealOAuthToken<DcrClientPayload>('dcr_client', clientId, config.sessionSecret);
  if (!dcr) return null;

  return {
    clientId,
    clientName: dcr.clientName,
    redirectUris: dcr.redirectUris,
    tokenEndpointAuthMethod: dcr.tokenEndpointAuthMethod,
    secretHash: dcr.secretHash,
  };
}

function isRedirectAllowed(client: ResolvedClient, redirectUri: string): boolean {
  const clean = validateRedirectUri(redirectUri);
  if (!clean) return false;
  if (client.redirectUris === 'any_https') return true;
  return client.redirectUris.includes(clean);
}

function extractClientCredentials(
  c: Context,
  body: Record<string, string>
): { clientId: string; clientSecret?: string } {
  const authHeader = c.req.header('authorization') || '';
  if (authHeader.toLowerCase().startsWith('basic ')) {
    try {
      const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
      const sep = decoded.indexOf(':');
      if (sep !== -1) {
        return {
          clientId: decodeURIComponent(decoded.slice(0, sep)),
          clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
        };
      }
    } catch {
      // Fall through to body credentials
    }
  }
  return {
    clientId: body.client_id || '',
    clientSecret: body.client_secret,
  };
}

function renderAuthorizePage(opts: {
  clientName: string;
  clientId: string;
  redirectUri: string;
  state: string;
  scope: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  resource: string;
  csrfToken: string;
  defaultLat: string;
  defaultLng: string;
  error?: string;
  info?: string;
  email?: string;
  pendingLoginToken?: string;
}): string {
  const cityOptions = CITY_PRESETS.map(
    (city) =>
      `<button type="button" class="city-btn" data-lat="${escapeHtml(city.lat)}" data-lng="${escapeHtml(city.lng)}">${escapeHtml(city.name)}</button>`
  ).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Connect Knuspr.de — Knuspr Recipes MCP</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100dvh;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #f7f8f4;
      color: #1b2418;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: #fff;
      border: 1px solid #e3e8dc;
      border-radius: 20px;
      padding: 28px 24px;
      box-shadow: 0 10px 30px rgba(27, 36, 24, 0.06);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
      margin-bottom: 18px;
    }
    .badge {
      width: 44px;
      height: 44px;
      border-radius: 12px;
      background: #498f2c;
      color: #fff;
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: 800;
      font-size: 20px;
      flex-shrink: 0;
    }
    h1 { font-size: 20px; margin: 0; line-height: 1.25; }
    .sub { font-size: 13px; color: #5a6656; margin: 4px 0 0; }
    .client-pill {
      background: #eef7ea;
      border: 1px solid #d8edd0;
      color: #285418;
      border-radius: 12px;
      padding: 10px 12px;
      font-size: 13px;
      margin-bottom: 18px;
      line-height: 1.45;
    }
    .error {
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: #991b1b;
      border-radius: 12px;
      padding: 10px 12px;
      font-size: 13px;
      margin-bottom: 16px;
    }
    label {
      display: block;
      font-size: 12px;
      font-weight: 600;
      color: #3f4b3c;
      margin-bottom: 6px;
    }
    input, textarea {
      width: 100%;
      padding: 10px 12px;
      border: 1px solid #d8dfd0;
      border-radius: 10px;
      font-size: 14px;
      background: #f9faf7;
      color: #1b2418;
      margin-bottom: 14px;
    }
    input:focus, textarea:focus {
      outline: none;
      border-color: #498f2c;
      background: #fff;
      box-shadow: 0 0 0 3px rgba(73, 143, 44, 0.14);
    }
    .cities {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 10px;
    }
    .city-btn {
      border: 1px solid #d8dfd0;
      background: #f0f3eb;
      color: #3f4b3c;
      border-radius: 999px;
      padding: 4px 10px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .city-btn.active {
      background: #498f2c;
      border-color: #498f2c;
      color: #fff;
    }
    .row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    details {
      margin: 4px 0 16px;
      font-size: 12px;
      color: #5a6656;
    }
    details summary { cursor: pointer; font-weight: 600; margin-bottom: 8px; }
    .actions { display: flex; gap: 10px; margin-top: 6px; }
    .btn {
      flex: 1;
      padding: 12px 14px;
      border-radius: 12px;
      font-size: 14px;
      font-weight: 700;
      cursor: pointer;
      border: 1px solid transparent;
    }
    .btn-primary { background: #498f2c; color: #fff; }
    .btn-primary:hover { background: #366f20; }
    .btn-secondary { background: #f0f3eb; color: #3f4b3c; border-color: #d8dfd0; flex: 0 0 auto; }
    .note {
      margin-top: 14px;
      font-size: 11px;
      color: #5a6656;
      line-height: 1.5;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <div class="badge">K</div>
      <div>
        <h1>Connect Knuspr.de</h1>
        <p class="sub">Authorize MCP access to your Knuspr cart</p>
      </div>
    </div>

    <div class="client-pill">
      <strong>${escapeHtml(opts.clientName)}</strong> requests access to search Knuspr.de products and manage your Knuspr shopping cart.
    </div>

    ${opts.error ? `<div class="error" role="alert">${escapeHtml(opts.error)}</div>` : ''}
    ${
      opts.info
        ? `<div class="client-pill" style="background:#fffbeb;border-color:#fde68a;color:#92400e;">${escapeHtml(opts.info)}</div>`
        : ''
    }

    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="csrf_token" value="${escapeHtml(opts.csrfToken)}" />
      <input type="hidden" name="client_id" value="${escapeHtml(opts.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(opts.redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(opts.state)}" />
      <input type="hidden" name="scope" value="${escapeHtml(opts.scope)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(opts.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(opts.codeChallengeMethod)}" />
      <input type="hidden" name="resource" value="${escapeHtml(opts.resource)}" />

      ${
        opts.pendingLoginToken
          ? `
      <input type="hidden" name="pending_login_token" value="${escapeHtml(opts.pendingLoginToken)}" />
      <input type="hidden" name="email" value="${escapeHtml(opts.email || '')}" />
      <input type="hidden" name="lat" value="${escapeHtml(opts.defaultLat)}" />
      <input type="hidden" name="lng" value="${escapeHtml(opts.defaultLng)}" />

      <div class="client-pill" style="background:#eef7ea;border-color:#b7dfb0;color:#1b2418;">
        <strong>Step 2: Confirm your email</strong><br />
        Knuspr sent a confirmation link to <strong>${escapeHtml(opts.email || 'your email')}</strong>.
        Open that email, tap the confirmation link, and then tap the green button below to finish connecting Gemini.
      </div>

      <div class="actions">
        <button type="submit" name="decision" value="reset" class="btn btn-secondary">Back</button>
        <button type="submit" name="decision" value="verify_pending" class="btn btn-primary">I confirmed my email &rarr;</button>
      </div>
      `
          : `
      <label for="email">Knuspr Email</label>
      <input id="email" name="email" type="email" autocomplete="email" value="${escapeHtml(opts.email || '')}" placeholder="you@example.com" />

      <label for="password">Knuspr Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" placeholder="Your Knuspr password" />

      <label>Delivery Area</label>
      <div class="cities">${cityOptions}</div>
      <div class="row">
        <div>
          <label for="lat">Latitude</label>
          <input id="lat" name="lat" value="${escapeHtml(opts.defaultLat)}" />
        </div>
        <div>
          <label for="lng">Longitude</label>
          <input id="lng" name="lng" value="${escapeHtml(opts.defaultLng)}" />
        </div>
      </div>

      <details>
        <summary>Advanced: Use a manual Knuspr cookie instead</summary>
        <textarea name="manual_cookie" rows="3" placeholder="Optional Cookie header string if email/password login is challenged..."></textarea>
      </details>

      <div class="actions">
        <button type="submit" name="decision" value="deny" class="btn btn-secondary">Cancel</button>
        <button type="submit" name="decision" value="approve" class="btn btn-primary">Sign in &amp; Authorize</button>
      </div>
      `
      }

      <p class="note">
        Your Knuspr password is used once to sign in and immediately discarded. Only the resulting Knuspr session cookie is sealed inside your encrypted OAuth token.
      </p>
    </form>
  </main>

  <script>
    const latInput = document.getElementById('lat');
    const lngInput = document.getElementById('lng');
    const buttons = document.querySelectorAll('.city-btn');
    function syncActive() {
      buttons.forEach(btn => {
        const match = btn.dataset.lat === latInput.value && btn.dataset.lng === lngInput.value;
        btn.classList.toggle('active', match);
      });
    }
    buttons.forEach(btn => {
      btn.addEventListener('click', () => {
        latInput.value = btn.dataset.lat;
        lngInput.value = btn.dataset.lng;
        syncActive();
      });
    });
    syncActive();
  </script>
</body>
</html>`;
}

async function parseTokenRequestBody(c: Context): Promise<Record<string, string>> {
  const ct = (c.req.header('content-type') || '').toLowerCase();
  if (ct.includes('application/json')) {
    const json = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(json)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  }
  const text = await c.req.text();
  const params = new URLSearchParams(text);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

export function createOAuthRoutes(
  config: ServerConfig,
  knusprClient: KnusprClient,
  tokenGuard: TokenGuardStore
): Hono {
  const router = new Hono();

  // CORS helper for OAuth metadata, DCR, and token endpoints
  const setOAuthCors = (c: Context) => {
    const origin = c.req.header('origin');
    c.header('Access-Control-Allow-Origin', origin || '*');
    c.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    c.header('Access-Control-Allow-Headers', 'Authorization, Content-Type, MCP-Protocol-Version');
  };

  router.options('/.well-known/*', (c) => {
    setOAuthCors(c);
    return c.body(null, 204);
  });
  router.options('/oauth/*', (c) => {
    setOAuthCors(c);
    return c.body(null, 204);
  });

  // RFC 9728 Protected Resource Metadata — served at BOTH root and path-scoped /mcp
  const protectedResourceHandler = (c: Context) => {
    setOAuthCors(c);
    const origin = resolvePublicOrigin(c, config);
    return c.json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      scopes_supported: [...SUPPORTED_SCOPES],
      bearer_methods_supported: ['header'],
    });
  };

  router.get('/.well-known/oauth-protected-resource', protectedResourceHandler);
  router.get('/.well-known/oauth-protected-resource/mcp', protectedResourceHandler);

  // RFC 8414 Authorization Server Metadata (+ OpenID discovery alias)
  const authServerMetadataHandler = (c: Context) => {
    setOAuthCors(c);
    const origin = resolvePublicOrigin(c, config);
    return c.json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: [...SUPPORTED_SCOPES],
    });
  };

  router.get('/.well-known/oauth-authorization-server', authServerMetadataHandler);
  router.get('/.well-known/openid-configuration', authServerMetadataHandler);

  // RFC 7591 Dynamic Client Registration (stateless, accepts Gemini's 6 redirect_uris)
  router.post('/oauth/register', async (c) => {
    setOAuthCors(c);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      return c.json({ error: 'invalid_client_metadata', error_description: 'Expected JSON body.' }, 400);
    }

    const redirectCheck = validateRedirectUriList(body.redirect_uris);
    if (!redirectCheck.ok) {
      return c.json(
        { error: 'invalid_redirect_uri', error_description: redirectCheck.error },
        400
      );
    }

    const rawAuthMethod = typeof body.token_endpoint_auth_method === 'string'
      ? body.token_endpoint_auth_method
      : 'none';
    const tokenEndpointAuthMethod =
      rawAuthMethod === 'client_secret_post' || rawAuthMethod === 'client_secret_basic'
        ? rawAuthMethod
        : 'none';

    const clientName =
      typeof body.client_name === 'string' && body.client_name.trim()
        ? body.client_name.trim().slice(0, 100)
        : 'AI Assistant';

    const issuedAt = Math.floor(Date.now() / 1000);
    const clientSecret =
      tokenEndpointAuthMethod === 'none'
        ? undefined
        : crypto.randomBytes(24).toString('base64url');

    const clientPayload: DcrClientPayload = {
      clientName,
      redirectUris: redirectCheck.uris,
      tokenEndpointAuthMethod,
      secretHash: clientSecret ? hashClientSecret(clientSecret) : undefined,
      iat: issuedAt,
    };

    const clientId = sealOAuthToken('dcr_client', clientPayload, config.sessionSecret);

    const responseBody: Record<string, unknown> = {
      client_id: clientId,
      client_id_issued_at: issuedAt,
      client_name: clientName,
      redirect_uris: redirectCheck.uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: tokenEndpointAuthMethod,
    };

    if (clientSecret) {
      responseBody.client_secret = clientSecret;
      responseBody.client_secret_expires_at = 0;
    }

    return c.json(responseBody, 201);
  });

  // OAuth 2.1 Authorization Endpoint (GET renders Knuspr sign-in & consent form)
  router.get('/oauth/authorize', (c) => {
    const responseType = c.req.query('response_type') || '';
    const clientId = c.req.query('client_id') || '';
    const redirectUri = c.req.query('redirect_uri') || '';
    const state = c.req.query('state') || '';
    const scope = c.req.query('scope') || DEFAULT_SCOPE;
    const codeChallenge = c.req.query('code_challenge') || '';
    const codeChallengeMethod = c.req.query('code_challenge_method') || '';
    const resource = c.req.query('resource') || '';

    const client = resolveClient(clientId, config);
    if (!client) {
      return c.text('Unknown or invalid client_id.', 400);
    }

    if (!isRedirectAllowed(client, redirectUri)) {
      return c.text('Invalid or unregistered redirect_uri.', 400);
    }

    if (responseType !== 'code') {
      return c.redirect(
        appendQueryParams(redirectUri, {
          error: 'unsupported_response_type',
          error_description: 'Only response_type=code is supported.',
          state: state || undefined,
        }),
        302
      );
    }

    if (!codeChallenge || codeChallengeMethod !== 'S256') {
      return c.redirect(
        appendQueryParams(redirectUri, {
          error: 'invalid_request',
          error_description: 'PKCE with code_challenge_method=S256 is required.',
          state: state || undefined,
        }),
        302
      );
    }

    const nonce = crypto.randomBytes(16).toString('base64url');
    const csrfToken = sealOAuthToken<CsrfPayload>(
      'csrf',
      { nonce, clientId, redirectUri },
      config.sessionSecret,
      600
    );

    setCookie(c, CSRF_COOKIE_NAME, nonce, {
      httpOnly: true,
      secure: config.isProduction,
      sameSite: 'Lax',
      path: '/oauth/authorize',
      maxAge: 600,
    });

    c.header('Cache-Control', 'no-store');
    return c.html(
      renderAuthorizePage({
        clientName: client.clientName,
        clientId,
        redirectUri,
        state,
        scope,
        codeChallenge,
        codeChallengeMethod,
        resource,
        csrfToken,
        defaultLat: config.knuspr.defaultLat,
        defaultLng: config.knuspr.defaultLng,
      })
    );
  });

  // OAuth 2.1 Authorization Endpoint (POST authenticates with Knuspr and issues auth code)
  router.post('/oauth/authorize', async (c) => {
    const form = await parseTokenRequestBody(c);
    const clientId = form.client_id || '';
    const redirectUri = form.redirect_uri || '';
    const state = form.state || '';
    const scope = form.scope || DEFAULT_SCOPE;
    const codeChallenge = form.code_challenge || '';
    const codeChallengeMethod = form.code_challenge_method || '';
    const resource = form.resource || '';
    const decision = form.decision || 'approve';

    const client = resolveClient(clientId, config);
    if (!client || !isRedirectAllowed(client, redirectUri)) {
      return c.text('Invalid client_id or redirect_uri.', 400);
    }

    const csrfCookie = getCookie(c, CSRF_COOKIE_NAME);
    const csrfData = unsealOAuthToken<CsrfPayload>(
      'csrf',
      form.csrf_token || '',
      config.sessionSecret
    );
    if (
      !csrfCookie ||
      !csrfData ||
      !timingSafeEqualStr(csrfCookie, csrfData.nonce) ||
      csrfData.clientId !== clientId ||
      csrfData.redirectUri !== redirectUri
    ) {
      return c.text('Authorization form expired or invalid CSRF token. Please retry from Gemini.', 400);
    }

    if (decision === 'deny') {
      return c.redirect(
        appendQueryParams(redirectUri, {
          error: 'access_denied',
          error_description: 'The user declined authorization.',
          state: state || undefined,
        }),
        302
      );
    }

    if (!codeChallenge || codeChallengeMethod !== 'S256') {
      return c.redirect(
        appendQueryParams(redirectUri, {
          error: 'invalid_request',
          error_description: 'PKCE S256 is required.',
          state: state || undefined,
        }),
        302
      );
    }

    const lat = form.lat && COORD_REGEX.test(form.lat.trim()) ? form.lat.trim() : config.knuspr.defaultLat;
    const lng = form.lng && COORD_REGEX.test(form.lng.trim()) ? form.lng.trim() : config.knuspr.defaultLng;
    const email = (form.email || '').trim();
    const password = form.password || '';
    const manualCookie = (form.manual_cookie || '').replace(/^cookie:\s*/i, '').trim();

    const rerenderPage = (
      extra: { error?: string; info?: string; pendingLoginToken?: string },
      statusCode: 200 | 401 = 401
    ) => {
      const nextNonce = crypto.randomBytes(16).toString('base64url');
      const nextCsrf = sealOAuthToken<CsrfPayload>(
        'csrf',
        { nonce: nextNonce, clientId, redirectUri },
        config.sessionSecret,
        900
      );
      setCookie(c, CSRF_COOKIE_NAME, nextNonce, {
        httpOnly: true,
        secure: config.isProduction,
        sameSite: 'Lax',
        path: '/oauth/authorize',
        maxAge: 900,
      });
      c.header('Cache-Control', 'no-store');
      return c.html(
        renderAuthorizePage({
          clientName: client.clientName,
          clientId,
          redirectUri,
          state,
          scope,
          codeChallenge,
          codeChallengeMethod,
          resource,
          csrfToken: nextCsrf,
          defaultLat: lat,
          defaultLng: lng,
          email,
          error: extra.error,
          info: extra.info,
          pendingLoginToken: extra.pendingLoginToken,
        }),
        statusCode
      );
    };

    if (decision === 'reset') {
      return rerenderPage({}, 200);
    }

    let knusprCookie: string;
    let userName: string | null = null;
    let finalLat = lat;
    let finalLng = lng;

    try {
      if (decision === 'verify_pending' && form.pending_login_token) {
        const pending = unsealOAuthToken<PendingLoginPayload>(
          'pending_login',
          form.pending_login_token,
          config.sessionSecret
        );
        if (!pending) {
          return rerenderPage({ error: 'Confirmation session expired. Please sign in again.' }, 401);
        }
        const session = await knusprClient.getSessionStatus(pending.knusprCookie, {
          lat: pending.lat,
          lng: pending.lng,
        });
        if (!session.isLoggedIn) {
          return rerenderPage(
            {
              info: 'Still waiting for Knuspr confirmation — make sure you tapped the link in Knuspr’s email, then tap Continue again.',
              pendingLoginToken: form.pending_login_token,
            },
            200
          );
        }
        knusprCookie = pending.knusprCookie;
        userName = session.userName || pending.email;
        finalLat = pending.lat;
        finalLng = pending.lng;
      } else if (manualCookie) {
        const session = await knusprClient.getSessionStatus(manualCookie, { lat, lng });
        if (!session.isLoggedIn) {
          return rerenderPage({ error: 'That Knuspr cookie does not appear to be signed in.' }, 401);
        }
        knusprCookie = manualCookie;
        userName = session.userName;
      } else if (email && password) {
        const result = await knusprClient.login(email, password, { lat, lng });
        knusprCookie = result.cookie;
        userName = result.session.userName;
      } else {
        return rerenderPage(
          { error: 'Enter your Knuspr email and password (or paste a manual cookie).' },
          401
        );
      }
    } catch (err) {
      if (err instanceof KnusprEmailConfirmationError) {
        const pendingToken = sealOAuthToken<PendingLoginPayload>(
          'pending_login',
          { knusprCookie: err.pendingCookie, email: err.email, lat, lng },
          config.sessionSecret,
          900
        );
        return rerenderPage({ pendingLoginToken: pendingToken }, 200);
      }
      return rerenderPage(
        { error: err instanceof Error ? err.message : 'Could not sign in to Knuspr.de.' },
        401
      );
    }

    const codePayload: AuthCodePayload = {
      jti: crypto.randomUUID(),
      clientId,
      redirectUri,
      codeChallenge,
      scope,
      resource: resource || undefined,
      knusprCookie,
      userName,
      lat: finalLat,
      lng: finalLng,
    };

    const code = sealOAuthToken('auth_code', codePayload, config.sessionSecret, AUTH_CODE_TTL_SECONDS);

    return c.redirect(
      appendQueryParams(redirectUri, {
        code,
        state: state || undefined,
      }),
      302
    );
  });

  // OAuth 2.1 Token Endpoint (authorization_code + refresh_token)
  router.post('/oauth/token', async (c) => {
    setOAuthCors(c);
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');

    const body = await parseTokenRequestBody(c);
    const grantType = body.grant_type || '';
    const { clientId, clientSecret } = extractClientCredentials(c, body);

    const client = resolveClient(clientId, config);
    if (!client) {
      return c.json({ error: 'invalid_client', error_description: 'Unknown client_id.' }, 401);
    }

    if (client.secretHash) {
      if (!clientSecret || !timingSafeEqualStr(hashClientSecret(clientSecret), client.secretHash)) {
        return c.json({ error: 'invalid_client', error_description: 'Invalid client_secret.' }, 401);
      }
    }

    if (grantType === 'authorization_code') {
      const code = body.code || '';
      const redirectUri = body.redirect_uri || '';
      const codeVerifier = body.code_verifier || '';

      const payload = unsealOAuthToken<AuthCodePayload>('auth_code', code, config.sessionSecret);
      if (!payload) {
        return c.json({ error: 'invalid_grant', error_description: 'Authorization code is invalid or expired.' }, 400);
      }

      if (!tokenGuard.consumeAuthCode(payload.jti)) {
        return c.json({ error: 'invalid_grant', error_description: 'Authorization code has already been used.' }, 400);
      }

      if (payload.clientId !== clientId || payload.redirectUri !== redirectUri) {
        return c.json({ error: 'invalid_grant', error_description: 'Client or redirect_uri mismatch.' }, 400);
      }

      if (!verifyPkceS256(codeVerifier, payload.codeChallenge)) {
        return c.json({ error: 'invalid_grant', error_description: 'PKCE code_verifier verification failed.' }, 400);
      }

      const accessToken = sealOAuthToken<AccessTokenPayload>(
        'access_token',
        {
          jti: crypto.randomUUID(),
          clientId,
          scope: payload.scope,
          knusprCookie: payload.knusprCookie,
          userName: payload.userName,
          lat: payload.lat,
          lng: payload.lng,
        },
        config.sessionSecret,
        ACCESS_TOKEN_TTL_SECONDS
      );

      const refreshToken = sealOAuthToken<RefreshTokenPayload>(
        'refresh_token',
        {
          jti: crypto.randomUUID(),
          clientId,
          scope: payload.scope,
          knusprCookie: payload.knusprCookie,
          userName: payload.userName,
          lat: payload.lat,
          lng: payload.lng,
        },
        config.sessionSecret,
        REFRESH_TOKEN_TTL_SECONDS
      );

      return c.json({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: ACCESS_TOKEN_TTL_SECONDS,
        refresh_token: refreshToken,
        scope: payload.scope,
      });
    }

    if (grantType === 'refresh_token') {
      const tokenStr = body.refresh_token || '';
      const payload = unsealOAuthToken<RefreshTokenPayload>(
        'refresh_token',
        tokenStr,
        config.sessionSecret
      );
      if (!payload || payload.clientId !== clientId || tokenGuard.isRevoked(payload.jti)) {
        return c.json({ error: 'invalid_grant', error_description: 'Refresh token is invalid or expired.' }, 400);
      }

      // Rotate refresh token and issue fresh access token
      tokenGuard.revokeToken(payload.jti);

      const accessToken = sealOAuthToken<AccessTokenPayload>(
        'access_token',
        {
          jti: crypto.randomUUID(),
          clientId,
          scope: payload.scope,
          knusprCookie: payload.knusprCookie,
          userName: payload.userName,
          lat: payload.lat,
          lng: payload.lng,
        },
        config.sessionSecret,
        ACCESS_TOKEN_TTL_SECONDS
      );

      const nextRefreshToken = sealOAuthToken<RefreshTokenPayload>(
        'refresh_token',
        {
          jti: crypto.randomUUID(),
          clientId,
          scope: payload.scope,
          knusprCookie: payload.knusprCookie,
          userName: payload.userName,
          lat: payload.lat,
          lng: payload.lng,
        },
        config.sessionSecret,
        REFRESH_TOKEN_TTL_SECONDS
      );

      return c.json({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: ACCESS_TOKEN_TTL_SECONDS,
        refresh_token: nextRefreshToken,
        scope: payload.scope,
      });
    }

    return c.json(
      { error: 'unsupported_grant_type', error_description: 'Supported grant types: authorization_code, refresh_token.' },
      400
    );
  });

  // RFC 7009 Token Revocation Endpoint (called by Gemini when unlinking an account)
  router.post('/oauth/revoke', async (c) => {
    setOAuthCors(c);
    const body = await parseTokenRequestBody(c);
    const rawToken = body.token || '';

    if (rawToken) {
      const access = unsealOAuthToken<AccessTokenPayload>('access_token', rawToken, config.sessionSecret);
      if (access) tokenGuard.revokeToken(access.jti);
      const refresh = unsealOAuthToken<RefreshTokenPayload>('refresh_token', rawToken, config.sessionSecret);
      if (refresh) tokenGuard.revokeToken(refresh.jti);
    }

    return c.json({ revoked: true }, 200);
  });

  return router;
}
