import assert from 'node:assert/strict';
import type dns from 'node:dns';
import { describe, it } from 'node:test';
import {
  createStrictSsrfGuard,
  DestinationBlockedError,
  isPrivateOrBlockedIp,
  type DnsLookupAll,
} from '../../src/utils/ssrfGuard.js';

describe('isPrivateOrBlockedIp', () => {
  it('blocks loopback, private, link-local, CGNAT, and mapped IPv4 ranges', () => {
    const blocked = [
      '127.0.0.1',
      '10.0.0.5',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '::1',
      'fc00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
    ];
    for (const ip of blocked) {
      assert.equal(isPrivateOrBlockedIp(ip), true, `expected ${ip} to be blocked`);
    }
  });

  it('allows public IPv4 and IPv6 addresses', () => {
    const allowed = ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'];
    for (const ip of allowed) {
      assert.equal(isPrivateOrBlockedIp(ip), false, `expected ${ip} to be allowed`);
    }
  });
});

describe('createStrictSsrfGuard', () => {
  const guard = createStrictSsrfGuard();

  it('rejects non-http protocols, credentials, localhost, and blocked IP literals', () => {
    const invalid = [
      'ftp://example.com/hook',
      'https://user:pass@example.com/hook',
      'http://localhost:3000/hook',
      'http://sub.localhost/hook',
      'http://127.0.0.1/hook',
      'http://169.254.169.254/latest/meta-data',
      'http://[::ffff:127.0.0.1]/hook',
    ];
    for (const url of invalid) {
      assert.throws(() => guard.validateUrlSync(url), DestinationBlockedError, url);
    }
  });

  it('accepts valid public URLs', () => {
    const parsed = guard.validateUrlSync('https://hooks.example.com/webhook?token=abc');
    assert.equal(parsed.hostname, 'hooks.example.com');
  });

  it('rejects hostnames whose DNS resolves to any private IP', async () => {
    const fakeDns: DnsLookupAll = (_host, _opts, cb) => {
      cb(null, [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.2', family: 4 },
      ]);
    };
    const lookup = guard.createLookup(fakeDns);

    await assert.rejects(
      () =>
        new Promise<dns.LookupAddress[]>((resolve, reject) => {
          lookup('rebind.example.com', { all: true }, (err, addresses) => {
            if (err) reject(err);
            else resolve(addresses as dns.LookupAddress[]);
          });
        }),
      DestinationBlockedError,
    );
  });

  it('returns validated addresses when DNS resolves strictly to public IPs', async () => {
    const fakeDns: DnsLookupAll = (_host, _opts, cb) => {
      cb(null, [{ address: '93.184.216.34', family: 4 }]);
    };
    const lookup = guard.createLookup(fakeDns);

    const allResult = await new Promise<dns.LookupAddress[]>((resolve, reject) => {
      lookup('public.example.com', { all: true }, (err, addresses) => {
        if (err) reject(err);
        else resolve(addresses as dns.LookupAddress[]);
      });
    });
    assert.deepEqual(allResult, [{ address: '93.184.216.34', family: 4 }]);

    const singleResult = await new Promise<[string, number | undefined]>((resolve, reject) => {
      lookup('public.example.com', {}, (err, address, family) => {
        if (err) reject(err);
        else resolve([address as string, family]);
      });
    });
    assert.deepEqual(singleResult, ['93.184.216.34', 4]);
  });
});
