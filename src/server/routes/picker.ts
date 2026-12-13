import zlib from 'node:zlib';
import { Hono } from 'hono';
import type { ServerConfig } from '../config.js';
import { saveKnusprSessionCookie } from '../lib/session.js';
import { sealOAuthToken, unsealOAuthToken } from '../lib/oauthCrypto.js';
import { encodePickerListParam, type PickerListPayload } from '../../shared/pickerCodec.js';

const PICKER_SESSION_TTL_SECONDS = 60 * 30; // 30 minutes for automatic cart sign-in handoff
const PICKER_LINK_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days for the shopping list itself

interface PickerHandoffBlob {
  /** Deflated JSON containing list + optional Knuspr cookie & session expiry */
  z: string;
}

interface InnerPickerHandoff {
  list: PickerListPayload;
  knusprCookie?: string;
  sessionExp?: number;
}

/**
 * Seals a picker list + short-lived Knuspr session handoff into a compact AES-256-GCM token
 * for `/p/<token>`. Fully stateless (works across Cloud Run scale-to-zero and replicas).
 */
export function createPickerHandoffToken(
  list: PickerListPayload,
  knusprCookie: string | undefined,
  secret: Buffer
): string {
  const inner: InnerPickerHandoff = {
    list,
    ...(knusprCookie
      ? {
          knusprCookie,
          sessionExp: Math.floor(Date.now() / 1000) + PICKER_SESSION_TTL_SECONDS,
        }
      : {}),
  };
  const deflated = zlib.deflateRawSync(Buffer.from(JSON.stringify(inner), 'utf8')).toString('base64url');
  return sealOAuthToken<PickerHandoffBlob>(
    'picker_handoff',
    { z: deflated },
    secret,
    PICKER_LINK_TTL_SECONDS
  );
}

export function unsealPickerHandoffToken(
  token: string,
  secret: Buffer
): InnerPickerHandoff | null {
  const blob = unsealOAuthToken<PickerHandoffBlob>('picker_handoff', token, secret);
  if (!blob || typeof blob.z !== 'string') return null;
  try {
    const inflated = zlib.inflateRawSync(Buffer.from(blob.z, 'base64url')).toString('utf8');
    const parsed = JSON.parse(inflated) as Partial<InnerPickerHandoff>;
    if (!parsed || !parsed.list || !Array.isArray(parsed.list.items)) return null;
    return parsed as InnerPickerHandoff;
  } catch {
    return null;
  }
}

export function createPickerRoutes(config: ServerConfig): Hono {
  const router = new Hono();

  // GET /p/:token — exchanges sealed handoff token into HttpOnly session cookie (if within 30m)
  // and immediately 302-redirects to /?list=<encoded> so no secret ever stays in the URL bar.
  router.get('/p/:token', (c) => {
    const token = c.req.param('token');
    const handoff = unsealPickerHandoffToken(token, config.sessionSecret);

    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');

    if (!handoff) {
      return c.redirect('/', 302);
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (
      handoff.knusprCookie &&
      typeof handoff.sessionExp === 'number' &&
      handoff.sessionExp >= nowSec
    ) {
      saveKnusprSessionCookie(
        c,
        handoff.knusprCookie,
        config.sessionSecret,
        config.isProduction
      );
    }

    const listParam = encodePickerListParam(handoff.list);
    return c.redirect(`/?list=${encodeURIComponent(listParam)}`, 302);
  });

  return router;
}
