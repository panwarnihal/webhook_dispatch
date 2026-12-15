import dns from 'node:dns';
import net from 'node:net';
import { extractHostname } from './hostname.js';

export class DestinationBlockedError extends Error {
  readonly code = 'DESTINATION_BLOCKED';

  constructor(reason: string) {
    super(`destination_blocked: ${reason}`);
    this.name = 'DestinationBlockedError';
  }
}

export type DnsLookupAll = (
  hostname: string,
  options: { all: true; verbatim: true; family?: number },
  callback: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
) => void;

export type GuardedLookupFn = (
  hostname: string,
  options: dns.LookupOptions | number,
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | dns.LookupAddress[],
    family?: number,
  ) => void,
) => void;

export interface SsrfGuard {
  validateUrlSync(rawUrl: string): URL;
  isIpBlocked(rawIp: string): boolean;
  createLookup(dnsLookup?: DnsLookupAll): GuardedLookupFn;
}

const MAX_URL_LENGTH = 2048;

function buildBlockList(): net.BlockList {
  const bl = new net.BlockList();

  const ipv4Cidrs: Array<[string, number]> = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
    ['255.255.255.255', 32],
  ];

  for (const [ip, prefix] of ipv4Cidrs) {
    bl.addSubnet(ip, prefix, 'ipv4');
  }

  const ipv6Cidrs: Array<[string, number]> = [
    ['::', 128],
    ['::1', 128],
    ['fc00::', 7],
    ['fe80::', 10],
    ['ff00::', 8],
    ['2001:db8::', 32],
    ['64:ff9b::', 96],
  ];

  for (const [ip, prefix] of ipv6Cidrs) {
    bl.addSubnet(ip, prefix, 'ipv6');
  }

  return bl;
}

const BLOCK_LIST = buildBlockList();

function stripBracketsAndZone(rawIp: string): string {
  let ip = rawIp.trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1);
  }
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }
  return ip;
}

function extractMappedIpv4(ipv6: string): string | null {
  const dotted = ipv6.match(/^(?:::ffff:|0:0:0:0:0:ffff:)(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (dotted?.[1] && net.isIPv4(dotted[1])) {
    return dotted[1];
  }

  const hex = ipv6.match(/^(?:::ffff:|0:0:0:0:0:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (hex?.[1] && hex[2]) {
    const hi = Number.parseInt(hex[1], 16);
    const lo = Number.parseInt(hex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }

  return null;
}

export function isPrivateOrBlockedIp(rawIp: string): boolean {
  const ip = stripBracketsAndZone(rawIp);
  const ipType = net.isIP(ip);

  if (ipType === 4) {
    return BLOCK_LIST.check(ip, 'ipv4');
  }

  if (ipType === 6) {
    const mappedV4 = extractMappedIpv4(ip);
    if (mappedV4) {
      return BLOCK_LIST.check(mappedV4, 'ipv4');
    }
    return BLOCK_LIST.check(ip, 'ipv6');
  }

  return true;
}

function parseBaseUrl(rawUrl: string): URL {
  if (rawUrl.length === 0 || rawUrl.length > MAX_URL_LENGTH) {
    throw new DestinationBlockedError('url_length_invalid');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new DestinationBlockedError('url_malformed');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DestinationBlockedError('protocol_not_allowed');
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new DestinationBlockedError('credentials_not_allowed');
  }

  const host = extractHostname(parsed);
  if (host.length === 0) {
    throw new DestinationBlockedError('empty_hostname');
  }

  return parsed;
}

const defaultDnsLookup: DnsLookupAll = (hostname, options, callback) => {
  dns.lookup(hostname, options, callback);
};

export function createStrictSsrfGuard(): SsrfGuard {
  return {
    validateUrlSync(rawUrl: string): URL {
      const parsed = parseBaseUrl(rawUrl);
      const host = extractHostname(parsed);

      if (host === 'localhost' || host.endsWith('.localhost')) {
        throw new DestinationBlockedError('localhost_blocked');
      }

      if (net.isIP(host) !== 0 && isPrivateOrBlockedIp(host)) {
        throw new DestinationBlockedError('ip_blocked');
      }

      return parsed;
    },

    isIpBlocked(rawIp: string): boolean {
      return isPrivateOrBlockedIp(rawIp);
    },

    createLookup(dnsLookup: DnsLookupAll = defaultDnsLookup): GuardedLookupFn {
      return (hostname, options, callback) => {
        const opts = typeof options === 'number' ? { family: options } : (options ?? {});
        const wantsAll = Boolean(opts.all);
        const host = stripBracketsAndZone(hostname).replace(/\.+$/, '');

        if (host === 'localhost' || host.endsWith('.localhost')) {
          callback(new DestinationBlockedError('localhost_blocked') as NodeJS.ErrnoException, []);
          return;
        }

        const ipType = net.isIP(host);
        if (ipType !== 0) {
          if (isPrivateOrBlockedIp(host)) {
            callback(new DestinationBlockedError('ip_blocked') as NodeJS.ErrnoException, []);
            return;
          }
          if (wantsAll) {
            callback(null, [{ address: host, family: ipType }]);
          } else {
            callback(null, host, ipType);
          }
          return;
        }

        const lookupOptions: { all: true; verbatim: true; family?: number } = {
          all: true,
          verbatim: true,
        };
        if (opts.family === 4 || opts.family === 6) {
          lookupOptions.family = opts.family;
        }

        dnsLookup(host, lookupOptions, (err, addresses) => {
          if (err) {
            callback(err, []);
            return;
          }

          if (!addresses || addresses.length === 0) {
            const emptyErr = new Error(`ENOTFOUND ${host}`) as NodeJS.ErrnoException;
            emptyErr.code = 'ENOTFOUND';
            callback(emptyErr, []);
            return;
          }

          for (const entry of addresses) {
            if (isPrivateOrBlockedIp(entry.address)) {
              callback(new DestinationBlockedError('resolved_ip_blocked') as NodeJS.ErrnoException, []);
              return;
            }
          }

          if (wantsAll) {
            callback(null, addresses);
            return;
          }

          const first = addresses[0];
          if (!first) {
            callback(new DestinationBlockedError('no_addresses') as NodeJS.ErrnoException, []);
            return;
          }
          callback(null, first.address, first.family);
        });
      };
    },
  };
}

export function createPermissiveSsrfGuard(): SsrfGuard {
  return {
    validateUrlSync(rawUrl: string): URL {
      return parseBaseUrl(rawUrl);
    },

    isIpBlocked(): boolean {
      return false;
    },

    createLookup(dnsLookup: DnsLookupAll = defaultDnsLookup): GuardedLookupFn {
      return (hostname, options, callback) => {
        const opts = typeof options === 'number' ? { family: options } : (options ?? {});
        const wantsAll = Boolean(opts.all);
        const host = stripBracketsAndZone(hostname);

        const lookupOptions: { all: true; verbatim: true; family?: number } = {
          all: true,
          verbatim: true,
        };
        if (opts.family === 4 || opts.family === 6) {
          lookupOptions.family = opts.family;
        }

        dnsLookup(host, lookupOptions, (err, addresses) => {
          if (err) {
            callback(err, []);
            return;
          }
          if (wantsAll) {
            callback(null, addresses);
            return;
          }
          const first = addresses[0];
          if (!first) {
            const emptyErr = new Error(`ENOTFOUND ${host}`) as NodeJS.ErrnoException;
            emptyErr.code = 'ENOTFOUND';
            callback(emptyErr, []);
            return;
          }
          callback(null, first.address, first.family);
        });
      };
    },
  };
}
