import { describe, expect, it } from 'vitest';
import { assertSafePublicUrl, isBlockedIp, SsrfError } from '../src/server/lib/ssrf.js';

describe('SSRF protection', () => {
  it('blocks private, loopback, link-local, and cloud metadata IPs', () => {
    expect(isBlockedIp('127.0.0.1')).toBe(true);
    expect(isBlockedIp('169.254.169.254')).toBe(true); // GCP/AWS metadata
    expect(isBlockedIp('10.0.0.5')).toBe(true);
    expect(isBlockedIp('172.16.0.1')).toBe(true);
    expect(isBlockedIp('192.168.1.10')).toBe(true);
    expect(isBlockedIp('100.64.0.1')).toBe(true);
    expect(isBlockedIp('0.0.0.0')).toBe(true);
    expect(isBlockedIp('::1')).toBe(true);
    expect(isBlockedIp('fe80::1')).toBe(true);
    expect(isBlockedIp('fc00::1')).toBe(true);
    expect(isBlockedIp('::ffff:169.254.169.254')).toBe(true);
    expect(isBlockedIp('::ffff:127.0.0.1')).toBe(true);
  });

  it('allows public IPv4 and IPv6 addresses', () => {
    expect(isBlockedIp('93.184.216.34')).toBe(false);
    expect(isBlockedIp('1.1.1.1')).toBe(false);
    expect(isBlockedIp('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);
  });

  it('rejects non-http(s) protocols, credentials, and internal hostnames', async () => {
    const mockDns = async () => [{ address: '93.184.216.34' }];

    await expect(assertSafePublicUrl('file:///etc/passwd', mockDns)).rejects.toThrow(SsrfError);
    await expect(assertSafePublicUrl('http://user:pass@example.com', mockDns)).rejects.toThrow(
      SsrfError
    );
    await expect(
      assertSafePublicUrl('http://metadata.google.internal/computeMetadata/v1/', mockDns)
    ).rejects.toThrow(SsrfError);
    await expect(assertSafePublicUrl('http://localhost:8080/healthz', mockDns)).rejects.toThrow(
      SsrfError
    );
    await expect(
      assertSafePublicUrl('http://169.254.169.254/latest/meta-data/', mockDns)
    ).rejects.toThrow(SsrfError);
  });

  it('rejects hostnames that resolve to internal IPs via DNS rebinding', async () => {
    const evilDns = async () => [{ address: '169.254.169.254' }];
    await expect(assertSafePublicUrl('https://evil.example.com/recipe', evilDns)).rejects.toThrow(
      SsrfError
    );
  });

  it('allows valid public HTTPS recipe URLs', async () => {
    const publicDns = async () => [{ address: '93.184.216.34' }];
    const parsed = await assertSafePublicUrl(
      'https://cookidoo.de/recipes/recipe/de-DE/r47883',
      publicDns
    );
    expect(parsed.hostname).toBe('cookidoo.de');
  });
});
