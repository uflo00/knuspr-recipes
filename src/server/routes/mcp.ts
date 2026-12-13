import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { ServerConfig } from '../config.js';
import type { KnusprCartItem, KnusprProduct } from '../../shared/types.js';
import type { KnusprClient } from '../services/knusprClient.js';
import { scrapeRecipeUrl } from '../services/scraper.js';
import {
  TokenGuardStore,
  unsealOAuthToken,
  type AccessTokenPayload,
} from '../lib/oauthCrypto.js';
import { resolvePublicOrigin } from './oauth.js';
import { createPickerHandoffToken } from './picker.js';
import { encodePickerListParam, type PickerListPayload } from '../../shared/pickerCodec.js';

export interface McpRouteDeps {
  scrapeUrl?: typeof scrapeRecipeUrl;
}

const CHECKOUT_URL = 'https://www.knuspr.de/bestellung/mein-warenkorb';

function formatProductForMcp(p: KnusprProduct) {
  return {
    productId: p.productId,
    name: p.productName,
    priceEur: p.price,
    amount: p.textualAmount,
    inStock: p.inStock,
    url: p.productUrl,
    imageUrl: p.imageUrl,
  };
}

function formatCartItemForMcp(item: KnusprCartItem) {
  return {
    productId: item.productId,
    orderFieldId: item.orderFieldId,
    name: item.productName,
    quantity: item.quantity,
    priceEur: item.price,
    amount: item.textualAmount,
    url: item.productUrl,
    imageUrl: item.imageUrl,
  };
}

function buildKnusprMcpServer(
  auth: AccessTokenPayload,
  knusprClient: KnusprClient,
  scrape: typeof scrapeRecipeUrl,
  publicOrigin: string,
  sessionSecret: Buffer
): McpServer {
  const server = new McpServer(
    {
      name: 'knuspr-recipes',
      version: '2.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  const location = { lat: auth.lat, lng: auth.lng };

  server.registerTool(
    'search_products',
    {
      title: 'Search Knuspr.de products',
      description:
        'Search groceries available on Knuspr.de for the user\'s delivery area. Use concise German supermarket search terms (e.g. "Bio Eier", "Staudensellerie", "Hafermilch"). Returns productId, name, priceEur, amount, inStock, clickable product url, and imageUrl. When presenting items to the user, include clickable markdown links ([name](url)) and product images (![name](imageUrl)) where helpful.',
      inputSchema: {
        query: z
          .string()
          .min(1)
          .max(120)
          .describe('German supermarket search query (e.g. "Bio Eier", "Rinderhackfleisch").'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .optional()
          .describe('Maximum number of matching products to return (default 10, max 25).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ query, limit }) => {
      const trimmed = query.trim();
      const products = await knusprClient.searchProducts(
        trimmed,
        auth.knusprCookie,
        location,
        limit ?? 10
      );
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                query: trimmed,
                searchUrl: `https://www.knuspr.de/suche?q=${encodeURIComponent(trimmed)}`,
                count: products.length,
                products: products.map(formatProductForMcp),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    'search_ingredients_batch',
    {
      title: 'Search multiple recipe ingredients on Knuspr.de',
      description:
        'Search up to 25 grocery items on Knuspr.de in parallel. Ideal when matching an entire recipe\'s ingredient list at once. Pass concise German supermarket terms. Every matched product includes its clickable Knuspr url and imageUrl — display product links and images when presenting options to the user.',
      inputSchema: {
        terms: z
          .array(z.string().min(1).max(120))
          .min(1)
          .max(25)
          .describe('List of German supermarket search terms (e.g. ["Spaghetti", "Guanciale", "Eier", "Pecorino"]).'),
        limitPerTerm: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .describe('Max products to include per ingredient (default 5, max 10).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ terms, limitPerTerm }) => {
      const perTerm = limitPerTerm ?? 5;
      const batch = await knusprClient.searchBatch(terms, auth.knusprCookie, location, 5);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                results: batch.map((entry) => ({
                  term: entry.term,
                  searchUrl: `https://www.knuspr.de/suche?q=${encodeURIComponent(entry.term)}`,
                  error: entry.error,
                  products: entry.products.slice(0, perTerm).map(formatProductForMcp),
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    'get_cart',
    {
      title: 'Get Knuspr.de shopping cart',
      description:
        'Retrieve all items currently in the user\'s live Knuspr.de shopping cart, including productId, orderFieldId (needed for update/remove), quantity, priceEur, clickable product url, imageUrl, and checkoutUrl. Include product links, images, and the checkout link when showing the cart.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () => {
      const cart = await knusprClient.getCart(auth.knusprCookie, location);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                checkoutUrl: CHECKOUT_URL,
                totalItemCount: cart.totalItemCount,
                totalPriceEur: Number(cart.totalPrice.toFixed(2)),
                items: cart.items.map(formatCartItemForMcp),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    'add_to_cart',
    {
      title: 'Add item to Knuspr.de cart',
      description:
        'Add a Knuspr.de product (by numeric productId from search_products) to the user\'s live Knuspr shopping cart and return the added item details (with url and imageUrl) plus the updated cart summary and checkoutUrl.',
      inputSchema: {
        productId: z.number().int().positive().describe('Knuspr numeric productId from search results.'),
        quantity: z.number().int().min(1).max(99).default(1).describe('Number of packs/units to add (default 1).'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ productId, quantity }) => {
      const cart = await knusprClient.addToCart(auth.knusprCookie, productId, quantity, location);
      const matched = cart.items.find((i) => i.productId === productId);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                status: 'added',
                productId,
                addedQuantity: quantity,
                item: matched
                  ? formatCartItemForMcp(matched)
                  : { productId, url: `https://www.knuspr.de/${productId}`, imageUrl: null },
                totalItemCount: cart.totalItemCount,
                totalPriceEur: Number(cart.totalPrice.toFixed(2)),
                checkoutUrl: CHECKOUT_URL,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    'update_cart_item',
    {
      title: 'Update Knuspr.de cart item quantity',
      description:
        'Set the exact quantity of an item already in the user\'s Knuspr.de cart. Requires orderFieldId and productId from get_cart. Returns updated item details (with url and imageUrl) and cart summary.',
      inputSchema: {
        orderFieldId: z.string().min(1).describe('The cart line item orderFieldId from get_cart.'),
        productId: z.number().int().positive().describe('The Knuspr productId of the item.'),
        quantity: z.number().int().min(1).max(99).describe('New absolute quantity (must be >= 1; use remove_from_cart to remove).'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ orderFieldId, productId, quantity }) => {
      const cart = await knusprClient.updateCartItem(
        auth.knusprCookie,
        orderFieldId,
        productId,
        quantity,
        location
      );
      const matched = cart.items.find(
        (i) => i.orderFieldId === orderFieldId || i.productId === productId
      );
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                status: 'updated',
                orderFieldId,
                productId,
                quantity,
                item: matched
                  ? formatCartItemForMcp(matched)
                  : { productId, url: `https://www.knuspr.de/${productId}`, imageUrl: null },
                totalItemCount: cart.totalItemCount,
                totalPriceEur: Number(cart.totalPrice.toFixed(2)),
                checkoutUrl: CHECKOUT_URL,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    'remove_from_cart',
    {
      title: 'Remove item from Knuspr.de cart',
      description:
        'Remove a line item from the user\'s Knuspr.de shopping cart using its orderFieldId from get_cart.',
      inputSchema: {
        orderFieldId: z.string().min(1).describe('The cart line item orderFieldId from get_cart.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ orderFieldId }) => {
      const cart = await knusprClient.removeCartItem(auth.knusprCookie, orderFieldId, location);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                status: 'removed',
                orderFieldId,
                totalItemCount: cart.totalItemCount,
                totalPriceEur: Number(cart.totalPrice.toFixed(2)),
                checkoutUrl: CHECKOUT_URL,
                remainingItems: cart.items.map(formatCartItemForMcp),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    'scrape_recipe_url',
    {
      title: 'Extract recipe ingredients from a URL',
      description:
        'Fetch a public recipe web page (e.g. Cookidoo, Chefkoch, EatSmarter) and extract its structured JSON-LD Recipe data or clean text so you can identify ingredients and search them on Knuspr.de.',
      inputSchema: {
        url: z.string().url().describe('Public HTTP(S) URL of the recipe page.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ url }) => {
      const scraped = await scrape(url);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                sourceUrl: scraped.sourceUrl,
                title: scraped.pageTitle,
                extractionMethod: scraped.extractionMethod,
                content: scraped.content.slice(0, 15_000),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    'create_product_picker',
    {
      title: 'Create interactive Knuspr product picker link',
      description:
        'Generate an interactive visual Knuspr.de product picker URL for a list of groceries or recipe ingredients. Opening the returned pickerUrl lets the user visually compare product photos, pack sizes, brands, and prices for every item side-by-side and tap + to add their best fit directly into their live Knuspr cart (auto-signed in for 30 minutes). Pass concise German supermarket search terms (e.g. "Bio Eier", "Staudensellerie", "Hafermilch"). Present the returned pickerUrl prominently as a clickable markdown link.',
      inputSchema: {
        title: z
          .string()
          .min(1)
          .max(120)
          .optional()
          .describe('Heading shown at the top of the picker page (e.g. "Spaghetti Carbonara" or "Weekly Groceries").'),
        servings: z
          .number()
          .int()
          .positive()
          .max(100)
          .optional()
          .describe('Optional number of servings (useful when creating a picker from a recipe).'),
        sourceUrl: z
          .string()
          .url()
          .optional()
          .describe('Optional original recipe URL to link in the picker header.'),
        items: z
          .array(
            z.object({
              searchTerm: z
                .string()
                .min(1)
                .max(120)
                .describe('German Knuspr.de supermarket search term (e.g. "Bio Eier", "Staudensellerie").'),
              amount: z
                .string()
                .max(80)
                .optional()
                .describe('Optional quantity/amount needed (e.g. "400 g", "2 Stück", "1 Packung").'),
              originalText: z
                .string()
                .max(200)
                .optional()
                .describe('Optional original item text or note (e.g. "2 Stangen Sellerie").'),
              category: z
                .enum(['main', 'pantry'])
                .optional()
                .describe('"main" for primary groceries (default) or "pantry" for household staples like salt/oil.'),
            })
          )
          .min(1)
          .max(40)
          .describe('List of products or recipe ingredients for the user to visually compare and pick.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ title, servings, sourceUrl, items }) => {
      const listPayload: PickerListPayload = {
        title: title?.trim() || 'Knuspr Grocery Picker',
        servings: servings ?? null,
        sourceUrl: sourceUrl ?? null,
        location,
        items: items.map((item) => ({
          searchTerm: item.searchTerm.trim(),
          amount: item.amount?.trim() || undefined,
          originalText: item.originalText?.trim() || undefined,
          category: item.category ?? 'main',
        })),
      };

      const handoffToken = createPickerHandoffToken(
        listPayload,
        auth.knusprCookie,
        sessionSecret
      );
      const pickerUrl = `${publicOrigin}/p/${handoffToken}`;
      const shareableListUrl = `${publicOrigin}/?list=${encodeURIComponent(
        encodePickerListParam(listPayload)
      )}`;

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                pickerUrl,
                shareableListUrl,
                title: listPayload.title,
                itemCount: listPayload.items.length,
                items: listPayload.items.map((i) =>
                  i.amount ? `${i.searchTerm} (${i.amount})` : i.searchTerm
                ),
                checkoutUrl: CHECKOUT_URL,
                note: 'Open pickerUrl to visually compare Knuspr.de products for each item and add your best fit directly to your live Knuspr cart (your Knuspr session is pre-connected for 30 minutes). Use shareableListUrl if you want to share the list without your session.',
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  return server;
}

export function createMcpRoutes(
  config: ServerConfig,
  knusprClient: KnusprClient,
  tokenGuard: TokenGuardStore,
  deps: McpRouteDeps = {}
): Hono {
  const router = new Hono();
  const scrape = deps.scrapeUrl ?? scrapeRecipeUrl;

  const setMcpCors = (c: Context) => {
    const origin = c.req.header('origin');
    c.header('Access-Control-Allow-Origin', origin || '*');
    c.header('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
    c.header(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id'
    );
    c.header('Access-Control-Expose-Headers', 'WWW-Authenticate, MCP-Protocol-Version');
  };

  const unauthorizedResponse = (c: Context, description: string) => {
    setMcpCors(c);
    const origin = resolvePublicOrigin(c, config);
    c.header(
      'WWW-Authenticate',
      `Bearer realm="knuspr-recipes", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", error="invalid_token"`
    );
    return c.json({ error: 'invalid_token', error_description: description }, 401);
  };

  router.options('/mcp', (c) => {
    setMcpCors(c);
    return c.body(null, 204);
  });

  // Stateless Streamable HTTP does not keep unsolicited server-push GET SSE streams open
  router.get('/mcp', (c) => {
    setMcpCors(c);
    c.header('Allow', 'POST, DELETE, OPTIONS');
    return c.json(
      { error: 'Method Not Allowed', message: 'Use POST /mcp for Streamable HTTP MCP requests.' },
      405
    );
  });

  router.delete('/mcp', (c) => {
    setMcpCors(c);
    return c.body(null, 204);
  });

  router.post('/mcp', async (c) => {
    setMcpCors(c);

    const authHeader = c.req.header('authorization') || '';
    if (!authHeader.toLowerCase().startsWith('bearer ')) {
      return unauthorizedResponse(c, 'Authentication required.');
    }

    const token = authHeader.slice(7).trim();
    const payload = unsealOAuthToken<AccessTokenPayload>(
      'access_token',
      token,
      config.sessionSecret
    );
    if (!payload || tokenGuard.isRevoked(payload.jti)) {
      return unauthorizedResponse(c, 'Access token is invalid, expired, or revoked.');
    }

    const publicOrigin = resolvePublicOrigin(c, config);
    const mcpServer = buildKnusprMcpServer(
      payload,
      knusprClient,
      scrape,
      publicOrigin,
      config.sessionSecret
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    try {
      await mcpServer.connect(transport);
      const response = await transport.handleRequest(c.req.raw);
      // Preserve CORS headers on the MCP SDK response
      const headers = new Headers(response.headers);
      const origin = c.req.header('origin');
      headers.set('Access-Control-Allow-Origin', origin || '*');
      headers.set('Access-Control-Expose-Headers', 'WWW-Authenticate, MCP-Protocol-Version');
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    } finally {
      await mcpServer.close().catch(() => {});
    }
  });

  return router;
}
