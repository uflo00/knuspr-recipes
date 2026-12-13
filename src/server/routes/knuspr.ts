import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { ServerConfig } from '../config.js';
import type { LocationCoords } from '../../shared/types.js';
import {
  clearKnusprSessionCookie,
  getKnusprCookieFromSession,
  saveKnusprSessionCookie,
} from '../lib/session.js';
import {
  KnusprApiError,
  KnusprClient,
  KnusprEmailConfirmationError,
} from '../services/knusprClient.js';

const LoginSchema = z.object({
  email: z.string().email('Please enter a valid email address.'),
  password: z.string().min(1, 'Password is required.'),
});

const ManualCookieSchema = z.object({
  cookie: z.string().min(8, 'Cookie string looks too short.').max(16_000),
});

const CartAddSchema = z.object({
  productId: z.number().int().positive(),
  quantity: z.number().int().min(1).max(99).default(1),
});

const CartUpdateSchema = z.object({
  orderFieldId: z.string().min(1),
  productId: z.number().int().positive(),
  quantity: z.number().int().min(1).max(99),
});

const BatchSearchSchema = z.object({
  terms: z.array(z.string().trim().min(1).max(120)).min(1).max(60),
});

const COORD_REGEX = /^-?\d{1,3}(\.\d+)?$/;

function readLocation(c: Context): Partial<LocationCoords> {
  const lat = c.req.header('x-user-lat')?.trim();
  const lng = c.req.header('x-user-lng')?.trim();
  return {
    lat: lat && COORD_REGEX.test(lat) ? lat : undefined,
    lng: lng && COORD_REGEX.test(lng) ? lng : undefined,
  };
}

function handleKnusprError(c: Context, err: unknown, isProduction: boolean) {
  if (err instanceof KnusprApiError) {
    if (err.status === 401) {
      clearKnusprSessionCookie(c, isProduction);
    }
    const status = err.status >= 400 && err.status < 600 ? err.status : 502;
    return c.json({ error: err.message }, status as 400 | 401 | 403 | 404 | 502);
  }
  const message = err instanceof Error ? err.message : 'Unexpected Knuspr API error.';
  return c.json({ error: message }, 502);
}

export function createKnusprRoutes(config: ServerConfig, client: KnusprClient): Hono {
  const router = new Hono();

  router.get('/api/knuspr/session', async (c) => {
    const cookie = getKnusprCookieFromSession(c, config.sessionSecret);
    if (!cookie) {
      return c.json({ isLoggedIn: false, userName: null, userId: null });
    }
    try {
      const status = await client.getSessionStatus(cookie, readLocation(c));
      if (!status.isLoggedIn) {
        clearKnusprSessionCookie(c, config.isProduction);
      }
      return c.json(status);
    } catch {
      return c.json({ isLoggedIn: false, userName: null, userId: null });
    }
  });

  router.post('/api/knuspr/login', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const parsed = LoginSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || 'Invalid credentials.' }, 400);
    }

    try {
      const { cookie, session } = await client.login(
        parsed.data.email,
        parsed.data.password,
        readLocation(c)
      );
      saveKnusprSessionCookie(c, cookie, config.sessionSecret, config.isProduction);
      return c.json(session);
    } catch (err) {
      if (err instanceof KnusprEmailConfirmationError) {
        saveKnusprSessionCookie(c, err.pendingCookie, config.sessionSecret, config.isProduction);
        return c.json(
          {
            error:
              'Knuspr sent a confirmation email. Open the link in your inbox, then refresh the page to finish signing in.',
            code: 'EMAIL_CONFIRMATION_REQUIRED',
          },
          401
        );
      }
      return handleKnusprError(c, err, config.isProduction);
    }
  });

  router.post('/api/knuspr/cookie', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const parsed = ManualCookieSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || 'Invalid cookie.' }, 400);
    }

    const cleanedCookie = parsed.data.cookie.replace(/^cookie:\s*/i, '').trim();
    try {
      const session = await client.getSessionStatus(cleanedCookie, readLocation(c));
      if (!session.isLoggedIn) {
        return c.json(
          { error: 'That cookie does not appear to be signed in to Knuspr.de.' },
          401
        );
      }
      saveKnusprSessionCookie(c, cleanedCookie, config.sessionSecret, config.isProduction);
      return c.json(session);
    } catch (err) {
      return handleKnusprError(c, err, config.isProduction);
    }
  });

  router.post('/api/knuspr/logout', (c) => {
    clearKnusprSessionCookie(c, config.isProduction);
    return c.json({ ok: true });
  });

  router.get('/api/knuspr/search', async (c) => {
    const q = c.req.query('q')?.trim();
    if (!q || q.length > 120) {
      return c.json({ error: 'Provide a search query (1-120 characters).' }, 400);
    }
    const cookie = getKnusprCookieFromSession(c, config.sessionSecret);
    try {
      const products = await client.searchProducts(q, cookie, readLocation(c));
      return c.json({ term: q, products });
    } catch (err) {
      return handleKnusprError(c, err, config.isProduction);
    }
  });

  router.post('/api/knuspr/search-batch', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const parsed = BatchSearchSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Provide a list of 1-60 search terms.' }, 400);
    }

    const cookie = getKnusprCookieFromSession(c, config.sessionSecret);
    try {
      const results = await client.searchBatch(parsed.data.terms, cookie, readLocation(c));
      return c.json({ results });
    } catch (err) {
      return handleKnusprError(c, err, config.isProduction);
    }
  });

  router.get('/api/knuspr/cart', async (c) => {
    const cookie = getKnusprCookieFromSession(c, config.sessionSecret);
    if (!cookie) {
      return c.json({ error: 'Not signed in to Knuspr.' }, 401);
    }
    try {
      const cart = await client.getCart(cookie, readLocation(c));
      return c.json(cart);
    } catch (err) {
      return handleKnusprError(c, err, config.isProduction);
    }
  });

  router.post('/api/knuspr/cart', async (c) => {
    const cookie = getKnusprCookieFromSession(c, config.sessionSecret);
    if (!cookie) {
      return c.json({ error: 'Sign in to Knuspr to add items to your cart.' }, 401);
    }

    const body: unknown = await c.req.json().catch(() => null);
    const parsed = CartAddSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid productId or quantity.' }, 400);
    }

    try {
      const cart = await client.addToCart(
        cookie,
        parsed.data.productId,
        parsed.data.quantity,
        readLocation(c)
      );
      return c.json(cart);
    } catch (err) {
      return handleKnusprError(c, err, config.isProduction);
    }
  });

  router.put('/api/knuspr/cart', async (c) => {
    const cookie = getKnusprCookieFromSession(c, config.sessionSecret);
    if (!cookie) {
      return c.json({ error: 'Sign in to Knuspr to update your cart.' }, 401);
    }

    const body: unknown = await c.req.json().catch(() => null);
    const parsed = CartUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid cart update payload.' }, 400);
    }

    try {
      const cart = await client.updateCartItem(
        cookie,
        parsed.data.orderFieldId,
        parsed.data.productId,
        parsed.data.quantity,
        readLocation(c)
      );
      return c.json(cart);
    } catch (err) {
      return handleKnusprError(c, err, config.isProduction);
    }
  });

  router.delete('/api/knuspr/cart/:orderFieldId', async (c) => {
    const cookie = getKnusprCookieFromSession(c, config.sessionSecret);
    if (!cookie) {
      return c.json({ error: 'Sign in to Knuspr to update your cart.' }, 401);
    }

    const orderFieldId = c.req.param('orderFieldId')?.trim();
    if (!orderFieldId) {
      return c.json({ error: 'Missing orderFieldId.' }, 400);
    }

    try {
      const cart = await client.removeCartItem(cookie, orderFieldId, readLocation(c));
      return c.json(cart);
    } catch (err) {
      return handleKnusprError(c, err, config.isProduction);
    }
  });

  return router;
}
