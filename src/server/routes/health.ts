import { Hono } from 'hono';
import type { ServerConfig } from '../config.js';
import type { AppConfigResponse } from '../../shared/types.js';

export function createHealthRoutes(config: ServerConfig): Hono {
  const router = new Hono();

  router.get('/healthz', (c) => {
    return c.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  router.get('/api/config', (c) => {
    const payload: AppConfigResponse = {
      hasServerGeminiKey: Boolean(config.geminiApiKey),
      defaultLocation: {
        lat: config.knuspr.defaultLat,
        lng: config.knuspr.defaultLng,
      },
      geminiModel: config.geminiModel,
    };
    return c.json(payload);
  });

  return router;
}
