import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { ServerConfig } from '../config.js';
import type { KnusprClient } from '../services/knusprClient.js';
import { scrapeRecipeUrl } from '../services/scraper.js';
import {
  TokenGuardStore,
  unsealOAuthToken,
  type AccessTokenPayload,
} from '../lib/oauthCrypto.js';
import { resolvePublicOrigin } from './oauth.js';

export interface McpRouteDeps {
  scrapeUrl?: typeof scrapeRecipeUrl;
}

function buildKnusprMcpServer(
  auth: AccessTokenPayload,
  knusprClient: KnusprClient,
  scrape: typeof scrapeRecipeUrl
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
        'Search groceries available on Knuspr.de for the user\'s delivery area. Use concise German supermarket search terms (e.g. "Bio Eier", "Staudensellerie", "Hafermilch"). Returns productId, name, price in EUR, unit/weight, stock status, and Knuspr product URL.',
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
      const products = await knusprClient.searchProducts(
        query.trim(),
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
                query: query.trim(),
                count: products.length,
                products: products.map((p) => ({
                  productId: p.productId,
                  name: p.productName,
                  priceEur: p.price,
                  amount: p.textualAmount,
                  inStock: p.inStock,
                  url: p.productUrl,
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
    'search_ingredients_batch',
    {
      title: 'Search multiple recipe ingredients on Knuspr.de',
      description:
        'Search up to 25 grocery items on Knuspr.de in parallel. Ideal when matching an entire recipe\'s ingredient list at once. Pass concise German supermarket terms.',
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
                  error: entry.error,
                  products: entry.products.slice(0, perTerm).map((p) => ({
                    productId: p.productId,
                    name: p.productName,
                    priceEur: p.price,
                    amount: p.textualAmount,
                    inStock: p.inStock,
                    url: p.productUrl,
                  })),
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
        'Retrieve all items currently in the user\'s live Knuspr.de shopping cart, including productId, orderFieldId (needed for update/remove), quantity, price, and total cart value.',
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
                checkoutUrl: 'https://www.knuspr.de/bestellung/mein-warenkorb',
                totalItemCount: cart.totalItemCount,
                totalPriceEur: Number(cart.totalPrice.toFixed(2)),
                items: cart.items.map((item) => ({
                  productId: item.productId,
                  orderFieldId: item.orderFieldId,
                  name: item.productName,
                  quantity: item.quantity,
                  priceEur: item.price,
                  amount: item.textualAmount,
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
    'add_to_cart',
    {
      title: 'Add item to Knuspr.de cart',
      description:
        'Add a Knuspr.de product (by numeric productId from search_products) to the user\'s live Knuspr shopping cart and return the updated cart summary.',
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
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                status: 'added',
                productId,
                addedQuantity: quantity,
                totalItemCount: cart.totalItemCount,
                totalPriceEur: Number(cart.totalPrice.toFixed(2)),
                checkoutUrl: 'https://www.knuspr.de/bestellung/mein-warenkorb',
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
        'Set the exact quantity of an item already in the user\'s Knuspr.de cart. Requires orderFieldId and productId from get_cart.',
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
                totalItemCount: cart.totalItemCount,
                totalPriceEur: Number(cart.totalPrice.toFixed(2)),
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

    const mcpServer = buildKnusprMcpServer(payload, knusprClient, scrape);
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
