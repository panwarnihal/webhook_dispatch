import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractHostname, normalizeHostname } from '../../src/utils/hostname.js';

describe('hostname normalization', () => {
  it('lowercases and strips trailing dots and ports', () => {
    assert.equal(normalizeHostname('Example.COM.'), 'example.com');
    assert.equal(normalizeHostname('API.Target.io:8443'), 'api.target.io');
    assert.equal(normalizeHostname('sub.domain.org..'), 'sub.domain.org');
  });

  it('strips IPv6 brackets and ports', () => {
    assert.equal(normalizeHostname('[::1]:3000'), '::1');
    assert.equal(normalizeHostname('[2001:DB8::1]'), '2001:db8::1');
  });

  it('extracts normalized hostname from URL objects', () => {
    assert.equal(extractHostname(new URL('https://Hooks.Example.COM.:8080/a?b=1')), 'hooks.example.com');
    assert.equal(extractHostname(new URL('http://[::1]:3000/test')), '::1');
  });
});
