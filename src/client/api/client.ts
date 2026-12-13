import type {
  AppConfigResponse,
  KnusprCart,
  KnusprProduct,
  KnusprSessionStatus,
  LocationCoords,
  ParsedRecipe,
  RecipeParseRequest,
} from '../../shared/types';

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  location?: LocationCoords;
  geminiKey?: string;
}

async function apiRequest<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (opts.location?.lat && opts.location?.lng) {
    headers['X-User-Lat'] = opts.location.lat;
    headers['X-User-Lng'] = opts.location.lng;
  }
  if (opts.geminiKey?.trim()) {
    headers['X-Gemini-Api-Key'] = opts.geminiKey.trim();
  }

  const res = await fetch(path, {
    method: opts.method ?? 'GET',
    credentials: 'include',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });

  const payload = (await res.json().catch(() => ({}))) as {
    error?: string;
    code?: string;
  };

  if (!res.ok) {
    throw new ApiError(
      payload.error || `Request failed (${res.status})`,
      res.status,
      payload.code
    );
  }

  return payload as T;
}

export const api = {
  getConfig: () => apiRequest<AppConfigResponse>('/api/config'),

  getSession: (location?: LocationCoords) =>
    apiRequest<KnusprSessionStatus>('/api/knuspr/session', { location }),

  login: (email: string, password: string, location?: LocationCoords) =>
    apiRequest<KnusprSessionStatus>('/api/knuspr/login', {
      method: 'POST',
      body: { email, password },
      location,
    }),

  saveManualCookie: (cookie: string, location?: LocationCoords) =>
    apiRequest<KnusprSessionStatus>('/api/knuspr/cookie', {
      method: 'POST',
      body: { cookie },
      location,
    }),

  logout: () => apiRequest<{ ok: boolean }>('/api/knuspr/logout', { method: 'POST' }),

  parseRecipe: (req: RecipeParseRequest, geminiKey?: string) =>
    apiRequest<ParsedRecipe>('/api/recipe/parse', {
      method: 'POST',
      body: req,
      geminiKey,
    }),

  searchSingle: (term: string, location?: LocationCoords) =>
    apiRequest<{ term: string; products: KnusprProduct[] }>(
      `/api/knuspr/search?q=${encodeURIComponent(term)}`,
      { location }
    ),

  searchBatch: (terms: string[], location?: LocationCoords) =>
    apiRequest<{ results: Array<{ term: string; products: KnusprProduct[]; error?: string }> }>(
      '/api/knuspr/search-batch',
      {
        method: 'POST',
        body: { terms },
        location,
      }
    ),

  getCart: (location?: LocationCoords) =>
    apiRequest<KnusprCart>('/api/knuspr/cart', { location }),

  addToCart: (productId: number, quantity: number, location?: LocationCoords) =>
    apiRequest<KnusprCart>('/api/knuspr/cart', {
      method: 'POST',
      body: { productId, quantity },
      location,
    }),

  updateCartItem: (
    orderFieldId: string,
    productId: number,
    quantity: number,
    location?: LocationCoords
  ) =>
    apiRequest<KnusprCart>('/api/knuspr/cart', {
      method: 'PUT',
      body: { orderFieldId, productId, quantity },
      location,
    }),

  removeCartItem: (orderFieldId: string, location?: LocationCoords) =>
    apiRequest<KnusprCart>(`/api/knuspr/cart/${encodeURIComponent(orderFieldId)}`, {
      method: 'DELETE',
      location,
    }),
};
