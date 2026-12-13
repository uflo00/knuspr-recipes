import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/server/config.js';
import {
  extractCookieHeaderFromResponse,
  KnusprClient,
  normalizeKnusprCart,
  normalizeKnusprProducts,
} from '../src/server/services/knusprClient.js';

describe('KnusprClient', () => {
  const cfg = loadConfig({}).knuspr;

  it('propagates context & GPS query parameters into the final URL', () => {
    const client = new KnusprClient(cfg);
    const url = client.buildUrl(
      '/search-metadata',
      { search: 'Staudensellerie', limit: 25 },
      { lat: '50.1109', lng: '8.6821' }
    );

    expect(url.origin).toBe('https://www.knuspr.de');
    expect(url.pathname).toBe('/services/frontend-service/search-metadata');
    expect(url.searchParams.get('search')).toBe('Staudensellerie');
    expect(url.searchParams.get('tenantId')).toBe('5');
    expect(url.searchParams.get('serviceId')).toBe('5');
    expect(url.searchParams.get('companyId')).toBe('1');
    expect(url.searchParams.get('lat')).toBe('50.1109');
    expect(url.searchParams.get('lng')).toBe('8.6821');
  });

  it('extracts clean cookie name=value pairs from multiple Set-Cookie headers', () => {
    const headers = new Headers();
    headers.append('set-cookie', 'PHPSESSION=abc123; Path=/; HttpOnly; Secure; SameSite=Lax');
    headers.append(
      'set-cookie',
      'remember_token=xyz789; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/'
    );

    const cookie = extractCookieHeaderFromResponse(headers);
    expect(cookie).toBe('PHPSESSION=abc123; remember_token=xyz789');
  });

  it('normalizes Knuspr product search responses cleanly including canonical slug links', () => {
    const products = normalizeKnusprProducts(
      {
        data: {
          productList: [
            {
              productId: 12345,
              productName: 'Bio Staudensellerie',
              link: '?productPopup=12345-bio-staudensellerie',
              imgPath: '/images/products/12345-1000.jpg',
              price: { full: 2.49 },
              textualAmount: '400 g',
              inStock: true,
            },
          ],
        },
      },
      cfg.baseUrl,
      cfg.cdnBaseUrl
    );

    expect(products).toHaveLength(1);
    expect(products[0]).toEqual({
      productId: 12345,
      productName: 'Bio Staudensellerie',
      imgPath: '/images/products/12345-1000.jpg',
      imageUrl: 'https://cdn.knuspr.de/images/products/12345-250.jpg',
      price: 2.49,
      unitPrice: null,
      unitPriceUnit: null,
      textualAmount: '400 g',
      inStock: true,
      productUrl: 'https://www.knuspr.de/12345-bio-staudensellerie',
    });
  });

  it('normalizes Knuspr cart items, links, images, and totals', () => {
    const cart = normalizeKnusprCart(
      {
        data: {
          cart: {
            items: {
              'of-1': {
                productId: 101,
                orderFieldId: 'of-1',
                productName: 'Bio Eier',
                imgPath: '/eier-1000.jpg',
                price: { amount: 3.99 },
                quantity: 2,
              },
              'of-2': {
                productId: 202,
                orderFieldId: 'of-2',
                productName: 'Butter',
                price: 2.29,
                amount: 1,
              },
            },
          },
        },
      },
      cfg.cdnBaseUrl,
      cfg.baseUrl
    );

    expect(cart.items).toHaveLength(2);
    expect(cart.items[0]?.productUrl).toBe('https://www.knuspr.de/101');
    expect(cart.items[0]?.imageUrl).toBe('https://cdn.knuspr.de/eier-250.jpg');
    expect(cart.totalItemCount).toBe(3);
    expect(cart.totalPrice).toBeCloseTo(6.28, 2);
  });

  it('runs batch searches concurrently and preserves order', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      const term = url.searchParams.get('search') || '';
      return new Response(
        JSON.stringify({
          data: {
            productList: [
              { productId: term.length, productName: `${term} Produkt`, price: { full: 1.99 } },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const client = new KnusprClient(cfg, mockFetch);
    const results = await client.searchBatch(['Tomaten', 'Eier', 'Basilikum']);
    expect(results.map((r) => r.term)).toEqual(['Tomaten', 'Eier', 'Basilikum']);
    expect(results[0]?.products[0]?.productName).toBe('Tomaten Produkt');
    expect(results[2]?.products[0]?.productName).toBe('Basilikum Produkt');
  });
});
