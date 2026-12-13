import crypto from 'node:crypto';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';

export const SESSION_COOKIE_NAME = 'knuspr_session';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const MAX_COOKIE_AGE_SECONDS = 60 * 60 * 24 * 30; // 30 days

export interface SessionPayload {
  knusprCookie: string;
  updatedAt: number;
}

/**
 * Encrypts a JSON session payload using AES-256-GCM into a URL-safe base64 token.
 */
export function sealSession(payload: SessionPayload, secret: Buffer): string {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', secret, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, encrypted]).toString('base64url');
}

/**
 * Decrypts and authenticates an AES-256-GCM session token.
 * Returns null on invalid format, wrong key, or tampering.
 */
export function unsealSession(token: string, secret: Buffer): SessionPayload | null {
  try {
    const raw = Buffer.from(token, 'base64url');
    if (raw.length <= IV_LENGTH + AUTH_TAG_LENGTH) return null;

    const iv = raw.subarray(0, IV_LENGTH);
    const authTag = raw.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
    const ciphertext = raw.subarray(IV_LENGTH + AUTH_TAG_LENGTH);

    const decipher = crypto.createDecipheriv('aes-256-gcm', secret, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(decrypted) as Partial<SessionPayload>;

    if (typeof parsed.knusprCookie !== 'string' || !parsed.knusprCookie.trim()) {
      return null;
    }

    return {
      knusprCookie: parsed.knusprCookie,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function getKnusprCookieFromSession(c: Context, secret: Buffer): string | null {
  const token = getCookie(c, SESSION_COOKIE_NAME);
  if (!token) return null;
  const session = unsealSession(token, secret);
  return session?.knusprCookie ?? null;
}

export function saveKnusprSessionCookie(
  c: Context,
  knusprCookie: string,
  secret: Buffer,
  isProduction: boolean
): void {
  const token = sealSession({ knusprCookie, updatedAt: Date.now() }, secret);
  setCookie(c, SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'Lax',
    path: '/',
    maxAge: MAX_COOKIE_AGE_SECONDS,
  });
}

export function clearKnusprSessionCookie(c: Context, isProduction: boolean): void {
  deleteCookie(c, SESSION_COOKIE_NAME, {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'Lax',
    path: '/',
  });
}
