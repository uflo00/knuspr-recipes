import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sealSession, unsealSession } from '../src/server/lib/session.js';

describe('Encrypted session cookies', () => {
  const secret = crypto.randomBytes(32);

  it('seals and unseals a Knuspr cookie round-trip', () => {
    const token = sealSession(
      { knusprCookie: 'PHPSESSION=abc123; remember=xyz', updatedAt: 1700000000000 },
      secret
    );

    expect(token).not.toContain('PHPSESSION');
    const decoded = unsealSession(token, secret);
    expect(decoded).toEqual({
      knusprCookie: 'PHPSESSION=abc123; remember=xyz',
      updatedAt: 1700000000000,
    });
  });

  it('rejects tampered tokens or wrong secrets', () => {
    const token = sealSession({ knusprCookie: 'sid=secret', updatedAt: Date.now() }, secret);
    const otherSecret = crypto.randomBytes(32);

    expect(unsealSession(token, otherSecret)).toBeNull();
    expect(unsealSession(`${token.slice(0, -4)}AAAA`, secret)).toBeNull();
    expect(unsealSession('not-a-valid-token', secret)).toBeNull();
  });
});
