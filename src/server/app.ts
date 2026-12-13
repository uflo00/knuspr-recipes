import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import type { ServerConfig } from './config.js';
import { KnusprClient } from './services/knusprClient.js';
import { TokenGuardStore } from './lib/oauthCrypto.js';
import { createHealthRoutes } from './routes/health.js';
import { createManifestRoutes } from './routes/manifest.js';
import { createRecipeRoutes, type RecipeRouteDeps } from './routes/recipe.js';
import { createKnusprRoutes } from './routes/knuspr.js';
import { createOAuthRoutes } from './routes/oauth.js';
import { createMcpRoutes, type McpRouteDeps } from './routes/mcp.js';
import { createPickerRoutes } from './routes/picker.js';

export interface AppDependencies {
  knusprClient?: KnusprClient;
  recipeDeps?: RecipeRouteDeps;
  mcpDeps?: McpRouteDeps;
  tokenGuard?: TokenGuardStore;
}

export function createApp(config: ServerConfig, deps: AppDependencies = {}): Hono {
  const app = new Hono();

  app.use(
    '*',
    secureHeaders({
      crossOriginEmbedderPolicy: false,
    })
  );

  const knusprClient = deps.knusprClient ?? new KnusprClient(config.knuspr);
  const tokenGuard = deps.tokenGuard ?? new TokenGuardStore();

  app.route('/', createHealthRoutes(config));
  app.route('/', createManifestRoutes());
  app.route('/', createPickerRoutes(config));
  app.route('/', createOAuthRoutes(config, knusprClient, tokenGuard));
  app.route('/', createMcpRoutes(config, knusprClient, tokenGuard, deps.mcpDeps));
  app.route('/', createRecipeRoutes(config, deps.recipeDeps));
  app.route('/', createKnusprRoutes(config, knusprClient));

  app.notFound((c) => {
    if (c.req.path.startsWith('/api/')) {
      return c.json({ error: 'API endpoint not found.' }, 404);
    }
    return c.text('Not Found', 404);
  });

  app.onError((err, c) => {
    console.error('[server] Unhandled error:', err);
    return c.json({ error: 'Internal server error.' }, 500);
  });

  return app;
}
