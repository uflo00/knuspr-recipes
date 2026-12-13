import { describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app.js';
import { loadConfig } from '../src/server/config.js';
import { KnusprClient } from '../src/server/services/knusprClient.js';
import { SsrfError } from '../src/server/lib/ssrf.js';

describe('Hono API routes', () => {
  const config = loadConfig({
    GEMINI_API_KEY: 'test-server-key',
    SESSION_SECRET: 'super-secret-test-key-at-least-32-chars',
    GEMINI_MODEL: 'gemini-2.5-flash',
  });

  it('serves /healthz, /manifest.json, and /api/config without leaking secrets', async () => {
    const app = createApp(config);

    const healthRes = await app.request('/healthz');
    expect(healthRes.status).toBe(200);
    expect((await healthRes.json()).status).toBe('ok');

    const manifestRes = await app.request('/manifest.json');
    expect(manifestRes.status).toBe(200);
    const manifest = await manifestRes.json();
    expect(manifest.share_target.action).toBe('/');
    expect(manifest.icons[0].src).toBe('/icon.svg');

    const cfgRes = await app.request('/api/config');
    expect(cfgRes.status).toBe(200);
    const cfgBody = await cfgRes.json();
    expect(cfgBody.hasServerGeminiKey).toBe(true);
    expect(JSON.stringify(cfgBody)).not.toContain('test-server-key');
  });

  it('blocks unallowlisted legacy proxy paths', async () => {
    const app = createApp(config);
    const res = await app.request('/api/scrape?url=http://169.254.169.254');
    expect(res.status).toBe(404);

    const proxyRes = await app.request('/api/arbitrary-knuspr-endpoint');
    expect(proxyRes.status).toBe(404);
  });

  it('rejects SSRF URLs in POST /api/recipe/parse with 400', async () => {
    const app = createApp(config, {
      recipeDeps: {
        scrapeUrl: async () => {
          throw new SsrfError('Private or internal IP addresses are not permitted.');
        },
      },
    });

    const res = await app.request('/api/recipe/parse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: 'http://169.254.169.254/computeMetadata/v1/' }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('Private or internal IP');
  });

  it('stores Knuspr session in an HttpOnly cookie without leaking password headers', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({ data: { user: { id: 42, name: 'Max Mustermann' } } }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Set-Cookie': 'PHPSESSION=knuspr_secret_sid; Path=/; HttpOnly',
          },
        }
      );

    const app = createApp(config, {
      knusprClient: new KnusprClient(config.knuspr, mockFetch),
    });

    const res = await app.request('/api/knuspr/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'max@example.com', password: 'my-secret-password' }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('x-debug-fetch')).toBeNull();
    const setCookie = res.headers.get('set-cookie') || '';
    expect(setCookie).toContain('knuspr_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).not.toContain('knuspr_secret_sid');

    const body = await res.json();
    expect(body).toEqual({ isLoggedIn: true, userId: '42', userName: 'Max Mustermann' });
    expect(JSON.stringify(body)).not.toContain('my-secret-password');
  });
});
