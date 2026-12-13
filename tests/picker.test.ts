import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app.js';
import { loadConfig } from '../src/server/config.js';
import { KnusprClient } from '../src/server/services/knusprClient.js';
import { sealOAuthToken, type AccessTokenPayload } from '../src/server/lib/oauthCrypto.js';
import { decodePickerListParam, encodePickerListParam } from '../src/shared/pickerCodec.js';

describe('Product Picker codec, /p/:token handoff, and create_product_picker MCP tool', () => {
  const config = loadConfig({
    SESSION_SECRET: 'picker-test-secret-with-at-least-32-characters',
    PUBLIC_BASE_URL: 'https://knuspr-recipes.example.run.app',
  });

  it('round-trips compact picker list URL parameters cleanly', () => {
    const encoded = encodePickerListParam({
      title: 'Weekend Pasta',
      servings: 4,
      sourceUrl: 'https://cookidoo.de/recipes/recipe/de-DE/r47883',
      location: { lat: '48.156', lng: '11.568' },
      items: [
        { searchTerm: 'Spaghetti', amount: '500 g', category: 'main' },
        {
          searchTerm: 'Staudensellerie',
          amount: '2 Stangen',
          originalText: '2 Stangen Sellerie',
          category: 'main',
        },
        { searchTerm: 'Olivenöl', amount: '2 EL', category: 'pantry' },
      ],
    });

    const decoded = decodePickerListParam(encoded);
    expect(decoded).not.toBeNull();
    expect(decoded?.recipe.title).toBe('Weekend Pasta');
    expect(decoded?.recipe.servings).toBe(4);
    expect(decoded?.recipe.sourceUrl).toBe('https://cookidoo.de/recipes/recipe/de-DE/r47883');
    expect(decoded?.location).toEqual({ lat: '48.156', lng: '11.568' });
    expect(decoded?.recipe.ingredients).toHaveLength(3);
    expect(decoded?.recipe.ingredients[1]?.originalText).toBe('2 Stangen Sellerie');
    expect(decoded?.recipe.ingredients[2]?.category).toBe('pantry');
  });

  it('returns a working /p/:token pickerUrl from MCP create_product_picker that auto-sets HttpOnly session cookie and redirects to /?list=', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ data: { productList: [] } }), { status: 200 });

    const app = createApp(config, {
      knusprClient: new KnusprClient(config.knuspr, mockFetch),
    });

    const accessToken = sealOAuthToken<AccessTokenPayload>(
      'access_token',
      {
        jti: crypto.randomUUID(),
        clientId: 'test-client',
        scope: 'knuspr:read knuspr:write',
        knusprCookie: 'PHPSESSION_de-production=live_mcp_cookie_xyz',
        userName: 'Miriam',
        lat: '48.156',
        lng: '11.568',
      },
      config.sessionSecret,
      3600
    );

    const mcpRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'create_product_picker',
          arguments: {
            title: 'Weekly Groceries',
            items: [
              { searchTerm: 'Bio Eier', amount: '10 Stück' },
              { searchTerm: 'Hafermilch', amount: '2 L' },
              { searchTerm: 'Salz', category: 'pantry' },
            ],
          },
        },
      }),
    });

    expect(mcpRes.status).toBe(200);
    const mcpJson = await mcpRes.json();
    const result = JSON.parse(mcpJson.result.content[0].text);
    expect(result.pickerUrl).toMatch(/^https:\/\/knuspr-recipes\.example\.run\.app\/p\/[A-Za-z0-9_-]+$/);
    expect(result.shareableListUrl).toContain('/?list=');
    expect(result.itemCount).toBe(3);

    // Follow /p/:token handoff -> should set HttpOnly knuspr_session cookie and 302 to /?list=...
    const pickerPath = new URL(result.pickerUrl).pathname;
    const handoffRes = await app.request(pickerPath);
    expect(handoffRes.status).toBe(302);
    expect(handoffRes.headers.get('referrer-policy')).toBe('no-referrer');
    const setCookie = handoffRes.headers.get('set-cookie') || '';
    expect(setCookie).toContain('knuspr_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).not.toContain('live_mcp_cookie_xyz');

    const redirectLocation = handoffRes.headers.get('location') || '';
    expect(redirectLocation.startsWith('/?list=')).toBe(true);
    const listParam = new URL(`https://knuspr-recipes.example.run.app${redirectLocation}`).searchParams.get('list')!;
    const decoded = decodePickerListParam(listParam);
    expect(decoded?.recipe.title).toBe('Weekly Groceries');
    expect(decoded?.recipe.ingredients.map((i) => i.searchTerm)).toEqual([
      'Bio Eier',
      'Hafermilch',
      'Salz',
    ]);
  });
});
