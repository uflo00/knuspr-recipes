import crypto from 'node:crypto';

export interface ServerConfig {
  port: number;
  isProduction: boolean;
  publicBaseUrl: string | null;
  geminiApiKey: string | null;
  geminiModel: string;
  sessionSecret: Buffer;
  oauth: {
    staticClientId: string | null;
    staticClientSecret: string | null;
  };
  knuspr: {
    baseUrl: string;
    frontendServiceUrl: string;
    cdnBaseUrl: string;
    tenantId: string;
    companyId: string;
    serviceId: string;
    defaultLat: string;
    defaultLng: string;
    clientId: string;
    clientVersion: string;
  };
}

let ephemeralSecret: Buffer | null = null;

function resolveSessionSecret(rawSecret: string | undefined, isProduction: boolean): Buffer {
  if (rawSecret && rawSecret.trim().length >= 16) {
    return crypto.createHash('sha256').update(rawSecret.trim()).digest();
  }
  if (!ephemeralSecret) {
    if (isProduction) {
      console.warn(
        '[config] SESSION_SECRET is not set or too short (<16 chars). Using an ephemeral secret — sessions and OAuth tokens will reset when the container restarts.'
      );
    }
    ephemeralSecret = crypto.randomBytes(32);
  }
  return ephemeralSecret;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const isProduction = env.NODE_ENV === 'production';
  const port = Number.parseInt(env.PORT || '8080', 10);
  const rawPublicUrl = env.PUBLIC_BASE_URL?.trim().replace(/\/+$/, '') || null;

  return {
    port: Number.isFinite(port) && port > 0 ? port : 8080,
    isProduction,
    publicBaseUrl: rawPublicUrl,
    geminiApiKey: env.GEMINI_API_KEY?.trim() || null,
    geminiModel: env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash',
    sessionSecret: resolveSessionSecret(env.SESSION_SECRET, isProduction),
    oauth: {
      staticClientId: env.OAUTH_CLIENT_ID?.trim() || null,
      staticClientSecret: env.OAUTH_CLIENT_SECRET?.trim() || null,
    },
    knuspr: {
      baseUrl: 'https://www.knuspr.de',
      frontendServiceUrl: 'https://www.knuspr.de/services/frontend-service',
      cdnBaseUrl: 'https://cdn.knuspr.de',
      tenantId: '5',
      companyId: '1',
      serviceId: '5',
      defaultLat: env.DEFAULT_LAT?.trim() || '48.156',
      defaultLng: env.DEFAULT_LNG?.trim() || '11.568',
      clientId: 'knuspr-web',
      clientVersion: 'web-1.0.0',
    },
  };
}
