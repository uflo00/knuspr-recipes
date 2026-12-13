import type { ServerConfig } from '../config.js';
import type {
  KnusprCart,
  KnusprCartItem,
  KnusprProduct,
  KnusprSessionStatus,
  LocationCoords,
} from '../../shared/types.js';

export class KnusprApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'KnusprApiError';
    this.status = status;
  }
}

export class KnusprEmailConfirmationError extends KnusprApiError {
  readonly pendingCookie: string;
  readonly email: string;

  constructor(pendingCookie: string, email: string, message?: string) {
    super(
      message ||
        `Knuspr sent a login confirmation email to ${email}. Open the link in your inbox, then tap Continue.`,
      202
    );
    this.name = 'KnusprEmailConfirmationError';
    this.pendingCookie = pendingCookie;
    this.email = email;
  }
}

/**
 * Extracts `name=value` cookie pairs from one or more Set-Cookie headers,
 * stripping cookie attributes like Path, HttpOnly, Secure, SameSite, Expires.
 */
export function extractCookieHeaderFromResponse(headers: Headers): string | null {
  const rawSetCookies: string[] =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : headers.get('set-cookie')
        ? [headers.get('set-cookie') as string]
        : [];

  if (rawSetCookies.length === 0) return null;

  const cookieMap = new Map<string, string>();
  for (const header of rawSetCookies) {
    // Some runtimes concatenate multiple Set-Cookie headers with commas outside Expires=Day, ...
    const segments = header.split(/,(?=\s*[^;=,\s]+=[^;,]*)/);
    for (const seg of segments) {
      const pair = seg.split(';')[0]?.trim();
      if (!pair || !pair.includes('=')) continue;
      const eqIdx = pair.indexOf('=');
      const name = pair.slice(0, eqIdx).trim();
      const value = pair.slice(eqIdx + 1).trim();
      if (name) {
        cookieMap.set(name, value);
      }
    }
  }

  if (cookieMap.size === 0) return null;
  return Array.from(cookieMap.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function resolveImageUrl(cdnBase: string, rawItem: Record<string, unknown> | unknown): string | null {
  let candidate: unknown = rawItem;
  if (rawItem && typeof rawItem === 'object') {
    const obj = rawItem as Record<string, unknown>;
    candidate =
      obj.imgPath ??
      obj.imageUrl ??
      obj.image ??
      (Array.isArray(obj.images) ? obj.images[0] : null);
  }
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  const trimmed = candidate.trim();
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed.replace('-1000', '-250');
  }
  const normalizedPath = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return `${cdnBase}${normalizedPath.replace('-1000', '-250')}`;
}

function resolveProductUrl(
  baseUrl: string,
  productId: number,
  rawItem: Record<string, unknown>
): string {
  if (typeof rawItem.link === 'string' && rawItem.link.trim()) {
    const popupMatch = rawItem.link.match(/productPopup=([^&#]+)/i);
    if (popupMatch?.[1]) {
      return `${baseUrl}/${decodeURIComponent(popupMatch[1])}`;
    }
    if (rawItem.link.startsWith('https://') || rawItem.link.startsWith('http://')) {
      return rawItem.link;
    }
    if (rawItem.link.startsWith('/')) {
      return `${baseUrl}${rawItem.link}`;
    }
  }
  if (typeof rawItem.slug === 'string' && rawItem.slug.trim()) {
    const slug = rawItem.slug.trim().replace(/^\/+/, '');
    if (slug.startsWith(`${productId}-`)) {
      return `${baseUrl}/${slug}`;
    }
    return `${baseUrl}/${productId}-${slug}`;
  }
  return `${baseUrl}/${productId}`;
}

function readNumericPrice(priceVal: unknown): number {
  if (typeof priceVal === 'number' && Number.isFinite(priceVal)) return priceVal;
  if (priceVal && typeof priceVal === 'object') {
    const obj = priceVal as Record<string, unknown>;
    if (typeof obj.full === 'number') return obj.full;
    if (typeof obj.amount === 'number') return obj.amount;
    if (typeof obj.value === 'number') return obj.value;
  }
  return 0;
}

export function normalizeKnusprProducts(
  rawData: unknown,
  baseUrl: string,
  cdnBase: string
): KnusprProduct[] {
  if (!rawData || typeof rawData !== 'object') return [];
  const root = rawData as Record<string, unknown>;
  const dataObj = root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : null;

  const rawList =
    (Array.isArray(dataObj?.productList) && dataObj.productList) ||
    (Array.isArray(root.productList) && root.productList) ||
    (Array.isArray(root.products) && root.products) ||
    (Array.isArray(dataObj?.products) && dataObj.products) ||
    [];

  const products: KnusprProduct[] = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object') continue;
    const p = entry as Record<string, unknown>;
    const productId = Number(p.productId ?? p.id);
    if (!Number.isFinite(productId) || productId <= 0) continue;

    const imgPath = typeof p.imgPath === 'string' ? p.imgPath : null;
    const pricePerUnit = p.pricePerUnit && typeof p.pricePerUnit === 'object'
      ? (p.pricePerUnit as Record<string, unknown>)
      : null;

    products.push({
      productId,
      productName: typeof p.productName === 'string'
        ? p.productName
        : typeof p.name === 'string'
          ? p.name
          : 'Unknown Product',
      imgPath,
      imageUrl: resolveImageUrl(cdnBase, p),
      price: readNumericPrice(p.price),
      unitPrice: pricePerUnit ? readNumericPrice(pricePerUnit) || null : null,
      unitPriceUnit: typeof p.unit === 'string' ? p.unit : null,
      textualAmount:
        typeof p.textualAmount === 'string'
          ? p.textualAmount
          : typeof p.unit === 'string'
            ? p.unit
            : '',
      inStock: p.inStock !== false,
      productUrl: resolveProductUrl(baseUrl, productId, p),
    });
  }

  return products;
}

export function normalizeKnusprCart(
  rawData: unknown,
  cdnBase: string,
  baseUrl = 'https://www.knuspr.de'
): KnusprCart {
  if (!rawData || typeof rawData !== 'object') {
    return { items: [], totalPrice: 0, totalItemCount: 0 };
  }

  const root = rawData as Record<string, unknown>;
  const dataObj = root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : null;
  const cartObj =
    dataObj?.cart && typeof dataObj.cart === 'object'
      ? (dataObj.cart as Record<string, unknown>)
      : dataObj ?? root;

  const rawItems = cartObj.items;
  const rawEntries: unknown[] = Array.isArray(rawItems)
    ? rawItems
    : rawItems && typeof rawItems === 'object'
      ? Object.values(rawItems as Record<string, unknown>)
      : [];

  const items: KnusprCartItem[] = [];
  for (const entry of rawEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const productId = Number(item.productId ?? item.id);
    if (!Number.isFinite(productId) || productId <= 0) continue;

    const quantity = Number(item.quantity ?? item.amount ?? 1);
    const orderFieldId = String(item.orderFieldId ?? productId);

    items.push({
      productId,
      orderFieldId,
      productName:
        typeof item.productName === 'string'
          ? item.productName
          : typeof item.name === 'string'
            ? item.name
            : 'Product',
      imageUrl: resolveImageUrl(cdnBase, item),
      price: readNumericPrice(item.price),
      quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : 1,
      textualAmount: typeof item.textualAmount === 'string' ? item.textualAmount : '',
      productUrl: resolveProductUrl(baseUrl, productId, item),
    });
  }

  const reportedTotal = readNumericPrice(cartObj.totalPrice);
  const computedTotal = items.reduce((sum, i) => sum + i.price, 0);
  const totalPrice = reportedTotal > 0 ? reportedTotal : computedTotal;
  const totalItemCount = items.reduce((sum, i) => sum + i.quantity, 0);

  return { items, totalPrice, totalItemCount };
}

export class KnusprClient {
  private readonly cfg: ServerConfig['knuspr'];
  private readonly fetchImpl: typeof fetch;

  constructor(cfg: ServerConfig['knuspr'], fetchImpl: typeof fetch = fetch) {
    this.cfg = cfg;
    this.fetchImpl = fetchImpl;
  }

  buildUrl(
    path: string,
    query: Record<string, string | number | undefined> = {},
    location?: Partial<LocationCoords>
  ): URL {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    const url = new URL(`${this.cfg.frontendServiceUrl}${cleanPath}`);

    const lat = location?.lat?.trim() || this.cfg.defaultLat;
    const lng = location?.lng?.trim() || this.cfg.defaultLng;

    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }

    if (!url.searchParams.has('tenantId')) url.searchParams.set('tenantId', this.cfg.tenantId);
    if (!url.searchParams.has('serviceId')) url.searchParams.set('serviceId', this.cfg.serviceId);
    if (!url.searchParams.has('companyId')) url.searchParams.set('companyId', this.cfg.companyId);
    if (!url.searchParams.has('lat')) url.searchParams.set('lat', lat);
    if (!url.searchParams.has('lng')) url.searchParams.set('lng', lng);

    return url;
  }

  private buildHeaders(cookie?: string | null, location?: Partial<LocationCoords>, jsonBody = false): Headers {
    const lat = location?.lat?.trim() || this.cfg.defaultLat;
    const lng = location?.lng?.trim() || this.cfg.defaultLng;
    const headers = new Headers({
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'de-DE,de;q=0.9,en;q=0.8',
      Origin: this.cfg.baseUrl,
      Referer: `${this.cfg.baseUrl}/`,
      'X-Tenant-Id': this.cfg.tenantId,
      'X-Client-Id': this.cfg.clientId,
      'X-Client-Version': this.cfg.clientVersion,
      'X-Gps-Coordinates': `${lat},${lng}`,
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"macOS"',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
    });

    if (jsonBody) {
      headers.set('Content-Type', 'application/json');
    }
    if (cookie) {
      headers.set('Cookie', cookie);
    }

    return headers;
  }

  async login(
    email: string,
    password: string,
    location?: Partial<LocationCoords>
  ): Promise<{ cookie: string; session: KnusprSessionStatus }> {
    const url = this.buildUrl('/login', {}, location);
    const res = await this.fetchImpl(url.toString(), {
      method: 'POST',
      headers: this.buildHeaders(null, location, true),
      body: JSON.stringify({ email, password, name: '' }),
      redirect: 'manual',
    });

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const cookie = extractCookieHeaderFromResponse(res.headers);
    const messages = Array.isArray(data.messages) ? data.messages : [];
    const firstMsg =
      messages[0] && typeof messages[0] === 'object'
        ? String((messages[0] as Record<string, unknown>).content ?? '')
        : '';

    const bodyStatus = typeof data.status === 'number' ? data.status : res.status;
    if (res.status !== 200 && res.status !== 202) {
      const errText = firstMsg || String(data.message || data.error || `Login failed (${res.status})`);
      throw new KnusprApiError(errText, res.status);
    }
    if (bodyStatus >= 400) {
      const errText = firstMsg || String(data.message || data.error || `Login failed (${bodyStatus})`);
      throw new KnusprApiError(errText, bodyStatus);
    }

    if (!cookie) {
      throw new KnusprApiError('Knuspr did not return a session cookie.', 502);
    }

    const nestedData = data.data && typeof data.data === 'object' ? (data.data as Record<string, unknown>) : null;
    const userObj =
      (nestedData?.user && typeof nestedData.user === 'object'
        ? (nestedData.user as Record<string, unknown>)
        : null) ??
      (data.user && typeof data.user === 'object' ? (data.user as Record<string, unknown>) : null);

    if (userObj?.id || nestedData?.isAuthenticated === true) {
      return {
        cookie,
        session: {
          isLoggedIn: true,
          userId: userObj?.id != null ? String(userObj.id) : null,
          userName: typeof userObj?.name === 'string' ? userObj.name : email,
        },
      };
    }

    // Check if the returned cookie is already active
    const session = await this.getSessionStatus(cookie, location);
    if (session.isLoggedIn) {
      return { cookie, session };
    }

    // Knuspr returns HTTP 202 (with data: null) when email confirmation / 2-step verification is required
    if (res.status === 202 || bodyStatus === 202) {
      console.info(
        `[knuspr/login] Received 202 email-confirmation challenge (x-rhl-auth=${res.headers.get('x-rhl-auth') ?? 'none'})`
      );
      throw new KnusprEmailConfirmationError(cookie, email, firstMsg || undefined);
    }

    console.warn(
      `[knuspr/login] Unexpected login response status=${res.status} bodyStatus=${bodyStatus} keys=${Object.keys(data).join(',')}`
    );
    throw new KnusprApiError(
      firstMsg || 'Login succeeded but Knuspr session could not be verified.',
      401
    );
  }

  async getSessionStatus(
    cookie: string | null,
    location?: Partial<LocationCoords>
  ): Promise<KnusprSessionStatus> {
    if (!cookie) {
      return { isLoggedIn: false, userName: null, userId: null };
    }
    const url = this.buildUrl('/v2/user-profile', {}, location);
    const res = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: this.buildHeaders(cookie, location),
      redirect: 'manual',
    });

    if (!res.ok) {
      return { isLoggedIn: false, userName: null, userId: null };
    }

    const rhlAuth = res.headers.get('x-rhl-auth');
    if (rhlAuth === 'anon') {
      return { isLoggedIn: false, userName: null, userId: null };
    }

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const profile =
      data.data && typeof data.data === 'object'
        ? (data.data as Record<string, unknown>)
        : data;
    const nestedUser =
      profile.user && typeof profile.user === 'object'
        ? (profile.user as Record<string, unknown>)
        : null;

    const userName =
      (typeof profile.name === 'string' && profile.name) ||
      (typeof profile.firstName === 'string' && profile.firstName) ||
      (typeof nestedUser?.name === 'string' && nestedUser.name) ||
      (typeof profile.email === 'string' && profile.email) ||
      null;
    const rawId = profile.id ?? profile.userId ?? nestedUser?.id;
    const userId = rawId != null ? String(rawId) : null;

    if (!userName && !userId) {
      return { isLoggedIn: false, userName: null, userId: null };
    }

    return { isLoggedIn: true, userName, userId };
  }

  async searchProducts(
    query: string,
    cookie?: string | null,
    location?: Partial<LocationCoords>,
    limit = 25
  ): Promise<KnusprProduct[]> {
    const url = this.buildUrl('/search-metadata', { search: query, limit }, location);
    const res = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: this.buildHeaders(cookie, location),
      redirect: 'manual',
    });

    if (!res.ok) {
      throw new KnusprApiError(`Knuspr search failed (${res.status})`, res.status);
    }

    const data: unknown = await res.json().catch(() => ({}));
    return normalizeKnusprProducts(data, this.cfg.baseUrl, this.cfg.cdnBaseUrl);
  }

  async searchBatch(
    terms: string[],
    cookie?: string | null,
    location?: Partial<LocationCoords>,
    concurrency = 5
  ): Promise<Array<{ term: string; products: KnusprProduct[]; error?: string }>> {
    const results: Array<{ term: string; products: KnusprProduct[]; error?: string }> = new Array(
      terms.length
    );
    let cursor = 0;

    const worker = async () => {
      while (cursor < terms.length) {
        const index = cursor++;
        const term = terms[index]!;
        try {
          const products = await this.searchProducts(term, cookie, location, 25);
          results[index] = { term, products };
        } catch (err) {
          results[index] = {
            term,
            products: [],
            error: err instanceof Error ? err.message : 'Search failed',
          };
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, terms.length) }, () => worker());
    await Promise.all(workers);
    return results;
  }

  async getCart(cookie: string, location?: Partial<LocationCoords>): Promise<KnusprCart> {
    const url = this.buildUrl('/v2/cart', {}, location);
    const res = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: this.buildHeaders(cookie, location),
      redirect: 'manual',
    });

    if (res.status === 401 || res.status === 403) {
      throw new KnusprApiError('Knuspr session expired. Please sign in again.', 401);
    }
    if (!res.ok) {
      throw new KnusprApiError(`Failed to load cart (${res.status})`, res.status);
    }

    const data: unknown = await res.json().catch(() => ({}));
    return normalizeKnusprCart(data, this.cfg.cdnBaseUrl, this.cfg.baseUrl);
  }

  async addToCart(
    cookie: string,
    productId: number,
    quantity: number,
    location?: Partial<LocationCoords>
  ): Promise<KnusprCart> {
    const url = this.buildUrl('/v2/cart', {}, location);
    const res = await this.fetchImpl(url.toString(), {
      method: 'POST',
      headers: this.buildHeaders(cookie, location, true),
      body: JSON.stringify({ productId, quantity }),
      redirect: 'manual',
    });

    if (res.status === 401 || res.status === 403) {
      throw new KnusprApiError('Knuspr session expired. Please sign in again.', 401);
    }
    if (!res.ok) {
      throw new KnusprApiError(`Failed to add item to cart (${res.status})`, res.status);
    }

    return this.getCart(cookie, location);
  }

  async updateCartItem(
    cookie: string,
    orderFieldId: string,
    productId: number,
    quantity: number,
    location?: Partial<LocationCoords>
  ): Promise<KnusprCart> {
    const url = this.buildUrl('/v2/cart', { orderFieldId }, location);
    const res = await this.fetchImpl(url.toString(), {
      method: 'PUT',
      headers: this.buildHeaders(cookie, location, true),
      body: JSON.stringify({ productId, quantity, amount: quantity, id: productId }),
      redirect: 'manual',
    });

    if (res.status === 401 || res.status === 403) {
      throw new KnusprApiError('Knuspr session expired. Please sign in again.', 401);
    }
    if (!res.ok) {
      throw new KnusprApiError(`Failed to update cart item (${res.status})`, res.status);
    }

    return this.getCart(cookie, location);
  }

  async removeCartItem(
    cookie: string,
    orderFieldId: string,
    location?: Partial<LocationCoords>
  ): Promise<KnusprCart> {
    const url = this.buildUrl('/v2/cart', { orderFieldId }, location);
    const res = await this.fetchImpl(url.toString(), {
      method: 'DELETE',
      headers: this.buildHeaders(cookie, location, true),
      redirect: 'manual',
    });

    if (res.status === 401 || res.status === 403) {
      throw new KnusprApiError('Knuspr session expired. Please sign in again.', 401);
    }
    if (!res.ok) {
      throw new KnusprApiError(`Failed to remove cart item (${res.status})`, res.status);
    }

    return this.getCart(cookie, location);
  }
}
