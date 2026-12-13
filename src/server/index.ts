import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { loadConfig } from './config.js';
import { createApp } from './app.js';

const config = loadConfig();
const app = createApp(config);

// In production (Cloud Run container), serve the built Vite SPA from dist/client
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const candidateClientDirs = [
  path.resolve(process.cwd(), 'dist/client'),
  path.resolve(__dirname, '../../../dist/client'),
  path.resolve(__dirname, '../../dist/client'),
];
const clientDistDir = candidateClientDirs.find((dir) => fs.existsSync(path.join(dir, 'index.html')));

if (clientDistDir) {
  const relRoot = path.relative(process.cwd(), clientDistDir) || '.';
  app.use('/*', serveStatic({ root: relRoot }));

  // SPA fallback for client-side routes (never intercept API, OAuth, or MCP paths)
  const indexHtml = fs.readFileSync(path.join(clientDistDir, 'index.html'), 'utf8');
  app.get('*', (c) => {
    const p = c.req.path;
    if (
      p.startsWith('/api/') ||
      p.startsWith('/oauth/') ||
      p.startsWith('/p/') ||
      p.startsWith('/.well-known/') ||
      p === '/mcp'
    ) {
      return c.json({ error: 'Endpoint not found.' }, 404);
    }
    return c.html(indexHtml);
  });
}

const server = serve(
  {
    fetch: app.fetch,
    port: config.port,
    hostname: '0.0.0.0',
  },
  (info) => {
    console.log(
      `[knuspr-recipes] listening on http://${info.address}:${info.port} (env=${config.isProduction ? 'production' : 'development'}, geminiKey=${config.geminiApiKey ? 'server' : 'byok'})`
    );
  }
);

const shutdown = () => {
  server.close(() => {
    process.exit(0);
  });
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
