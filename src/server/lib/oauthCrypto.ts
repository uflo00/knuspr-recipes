import crypto from 'node:crypto';
import net from 'node:net';
import { isBlockedIp } from './ssrf.js';

const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

export const MAX_DCR_REDIRECT_URIS = 12;
export const AUTH_CODE_TTL_SECONDS = 300; // 5 minutes
export const ACCESS_TOKEN_TTL_SECONDS = 3600; // 1 hour
export const REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 90; // 90 days (persistent linking)

export type TokenPurpose =
  | 'dcr_client'
  | 'auth_code'
  | 'access_token'
  | 'refresh_token'
  | 'csrf'
  | 'pending_login'
  | 'picker_handoff';

export interface PendingLoginPayload {
  knusprCookie: string;
  email: string;
  lat: string;
  lng: string;
}

interface SealedEnvelope<T> {
  t: TokenPurpose;
  exp?: number;
  d: T;
}

export interface DcrClientPayload {
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: 'none' | 'client_secret_post' | 'client_secret_basic';
  secretHash?: string;
  iat: number;
}

export interface AuthCodePayload {
  jti: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource?: string;
  knusprCookie: string;
  userName: string | null;
  lat: string;
  lng: string;
}

export interface AccessTokenPayload {
  jti: string;
  clientId: string;
  scope: string;
  knusprCookie: string;
  userName: string | null;
  lat: string;
  lng: string;
}

export interface RefreshTokenPayload {
  jti: string;
  clientId: string;
  scope: string;
  knusprCookie: string;
  userName: string | null;
  lat: string;
  lng: string;
}

export interface CsrfPayload {
  nonce: string;
  clientId: string;
  redirectUri: string;
}

function deriveKey(secret: Buffer, purpose: TokenPurpose): Buffer {
  return crypto.createHmac('sha256', secret).update(`knuspr-oauth:${purpose}`).digest();
}

export function sealOAuthToken<T>(
  purpose: TokenPurpose,
  data: T,
  secret: Buffer,
  ttlSeconds?: number
): string {
  const key = deriveKey(secret, purpose);
  const iv = crypto.randomBytes(IV_LENGTH);
  const envelope: SealedEnvelope<T> = {
    t: purpose,
    exp: ttlSeconds ? Math.floor(Date.now() / 1000) + ttlSeconds : undefined,
    d: data,
  };
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(purpose, 'utf8'));
  const plaintext = Buffer.from(JSON.stringify(envelope), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, encrypted]).toString('base64url');
}

export function unsealOAuthToken<T>(
  purpose: TokenPurpose,
  token: string,
  secret: Buffer
): T | null {
  try {
    const raw = Buffer.from(token, 'base64url');
    if (raw.length <= IV_LENGTH + AUTH_TAG_LENGTH) return null;

    const iv = raw.subarray(0, IV_LENGTH);
    const authTag = raw.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
    const ciphertext = raw.subarray(IV_LENGTH + AUTH_TAG_LENGTH);

    const key = deriveKey(secret, purpose);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(purpose, 'utf8'));
    decipher.setAuthTag(authTag);

    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const envelope = JSON.parse(decrypted) as Partial<SealedEnvelope<T>>;

    if (envelope.t !== purpose || envelope.d === undefined) {
      return null;
    }

    if (typeof envelope.exp === 'number' && Math.floor(Date.now() / 1000) > envelope.exp) {
      return null;
    }

    return envelope.d;
  } catch {
    return null;
  }
}

export function hashClientSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('base64url');
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies OAuth 2.1 PKCE S256: BASE64URL(SHA256(code_verifier)) === code_challenge.
 */
export function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
  if (!codeVerifier || !codeChallenge) return false;
  if (codeVerifier.length < 43 || codeVerifier.length > 128) return false;
  const computed = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  return timingSafeEqualStr(computed, codeChallenge);
}

/**
 * Validates OAuth redirect URIs for Dynamic Client Registration.
 * Permits public HTTPS URLs (including Google's 6 oauth-redirect*.googleusercontent.com
 * URIs and vertexaisearch.cloud.google.com) as well as localhost/127.0.0.1 for local dev.
 */
export function validateRedirectUri(rawUri: string): string | null {
  if (typeof rawUri !== 'string' || rawUri.length > 2048) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password || parsed.hash) {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';

  if (parsed.protocol === 'http:') {
    return isLoopback ? parsed.toString() : null;
  }

  if (parsed.protocol !== 'https:') {
    return null;
  }

  const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (net.isIP(bareHost) && isBlockedIp(bareHost) && !isLoopback) {
    return null;
  }

  return parsed.toString();
}

export function validateRedirectUriList(uris: unknown): { ok: true; uris: string[] } | { ok: false; error: string } {
  if (!Array.isArray(uris) || uris.length === 0) {
    return { ok: false, error: 'redirect_uris must be a non-empty array.' };
  }
  if (uris.length > MAX_DCR_REDIRECT_URIS) {
    return { ok: false, error: `At most ${MAX_DCR_REDIRECT_URIS} redirect_uris are allowed.` };
  }

  const validated: string[] = [];
  for (const item of uris) {
    if (typeof item !== 'string') {
      return { ok: false, error: 'All redirect_uris must be strings.' };
    }
    const clean = validateRedirectUri(item);
    if (!clean) {
      return { ok: false, error: `Invalid or disallowed redirect_uri: ${item}` };
    }
    validated.push(clean);
  }

  return { ok: true, uris: Array.from(new Set(validated)) };
}

/**
 * Lightweight bounded in-memory store for single-use auth codes and revoked token JTIs
 * within a running Cloud Run instance.
 */
export class TokenGuardStore {
  private readonly usedCodes = new Map<string, number>();
  private readonly revokedTokens = new Map<string, number>();

  private prune(map: Map<string, number>): void {
    if (map.size < 200) return;
    const now = Date.now();
    for (const [k, expMs] of map) {
      if (expMs <= now) map.delete(k);
    }
  }

  consumeAuthCode(jti: string): boolean {
    this.prune(this.usedCodes);
    if (this.usedCodes.has(jti)) return false;
    this.usedCodes.set(jti, Date.now() + AUTH_CODE_TTL_SECONDS * 1000);
    return true;
  }

  revokeToken(jti: string): void {
    this.prune(this.revokedTokens);
    this.revokedTokens.set(jti, Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000);
  }

  isRevoked(jti: string): boolean {
    const exp = this.revokedTokens.get(jti);
    if (!exp) return false;
    if (exp <= Date.now()) {
      this.revokedTokens.delete(jti);
      return false;
    }
    return true;
  }
}
