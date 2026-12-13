import dns from 'node:dns/promises';
import net from 'node:net';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
  'metadata.goog',
]);

export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfError';
  }
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    result = (result << 8) | num;
  }
  return result >>> 0;
}

function inCidrV4(ipInt: number, baseIp: string, prefixLen: number): boolean {
  const baseInt = ipv4ToInt(baseIp);
  if (baseInt === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

/**
 * Returns true if an IPv4 or IPv6 address belongs to a private, loopback,
 * link-local (including GCP/AWS metadata 169.254.169.254), multicast,
 * carrier-grade NAT, or otherwise non-public range.
 */
export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase();
  const version = net.isIP(ip);

  if (version === 4) {
    const ipInt = ipv4ToInt(ip);
    if (ipInt === null) return true;
    return (
      inCidrV4(ipInt, '0.0.0.0', 8) || // Current network
      inCidrV4(ipInt, '10.0.0.0', 8) || // RFC 1918 private
      inCidrV4(ipInt, '100.64.0.0', 10) || // Carrier-grade NAT
      inCidrV4(ipInt, '127.0.0.0', 8) || // Loopback
      inCidrV4(ipInt, '169.254.0.0', 16) || // Link-local & Cloud Metadata
      inCidrV4(ipInt, '172.16.0.0', 12) || // RFC 1918 private
      inCidrV4(ipInt, '192.0.0.0', 24) || // IETF protocol assignments
      inCidrV4(ipInt, '192.0.2.0', 24) || // TEST-NET-1
      inCidrV4(ipInt, '192.168.0.0', 16) || // RFC 1918 private
      inCidrV4(ipInt, '198.18.0.0', 15) || // Benchmarking
      inCidrV4(ipInt, '224.0.0.0', 4) || // Multicast
      inCidrV4(ipInt, '240.0.0.0', 4) // Reserved / broadcast
    );
  }

  if (version === 6) {
    // Handle IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1 or ::ffff:169.254.169.254)
    if (ip.startsWith('::ffff:')) {
      const mapped = ip.slice(7);
      if (net.isIP(mapped) === 4) {
        return isBlockedIp(mapped);
      }
      // Hex form like ::ffff:7f00:1
      const hexParts = mapped.split(':');
      if (hexParts.length === 2) {
        const hi = Number.parseInt(hexParts[0] || '', 16);
        const lo = Number.parseInt(hexParts[1] || '', 16);
        if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
          const ipv4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
          return isBlockedIp(ipv4);
        }
      }
      return true;
    }

    if (ip === '::' || ip === '::1') return true;
    // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
    const firstHextet = Number.parseInt(ip.split(':')[0] || '0', 16);
    if (Number.isNaN(firstHextet)) return true;
    if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((firstHextet & 0xff00) === 0xff00) return true; // ff00::/8
    return false;
  }

  return true;
}

export type DnsResolver = (hostname: string) => Promise<Array<{ address: string }>>;

const defaultDnsResolver: DnsResolver = async (hostname) => {
  return dns.lookup(hostname, { all: true, verbatim: true });
};

/**
 * Validates that a target URL is a safe public HTTP(S) destination.
 * Checks protocol, credentials, blocked hostnames, literal IPs, and DNS records.
 */
export async function assertSafePublicUrl(
  rawUrl: string,
  resolveDns: DnsResolver = defaultDnsResolver
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfError('Invalid URL format.');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SsrfError('Only http and https URLs are allowed.');
  }

  if (parsed.username || parsed.password) {
    throw new SsrfError('URLs with embedded credentials are not allowed.');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname) {
    throw new SsrfError('URL must contain a valid hostname.');
  }

  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.localhost')
  ) {
    throw new SsrfError('Target host is not permitted.');
  }

  // Strip IPv6 brackets if present
  const bareHost = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;

  if (net.isIP(bareHost)) {
    if (isBlockedIp(bareHost)) {
      throw new SsrfError('Private or internal IP addresses are not permitted.');
    }
    return parsed;
  }

  let records: Array<{ address: string }>;
  try {
    records = await resolveDns(bareHost);
  } catch {
    throw new SsrfError('Could not resolve target hostname.');
  }

  if (records.length === 0) {
    throw new SsrfError('Target hostname resolved to no IP addresses.');
  }

  for (const record of records) {
    if (isBlockedIp(record.address)) {
      throw new SsrfError('Target host resolves to a private or internal IP address.');
    }
  }

  return parsed;
}
