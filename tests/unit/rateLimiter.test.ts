import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DomainRateLimiter } from '../../src/utils/rateLimiter.js';

describe('DomainRateLimiter', () => {
  it('enforces in-flight cap and releases cleanly', () => {
    let nowMs = 1000;
    const limiter = new DomainRateLimiter({
      capacity: 5,
      refillPerSec: 2,
      maxInFlight: 2,
      jitterMaxMs: 0,
      now: () => nowMs,
      random: () => 0,
    });

    assert.equal(limiter.tryAcquire('a.com').ok, true);
    assert.equal(limiter.tryAcquire('a.com').ok, true);

    const denied = limiter.tryAcquire('a.com');
    assert.equal(denied.ok, false);
    if (!denied.ok) {
      assert.equal(denied.reason, 'inflight');
    }
    assert.deepEqual(limiter.saturatedDomains(), ['a.com']);

    limiter.release('a.com');
    assert.deepEqual(limiter.saturatedDomains(), []);
    assert.equal(limiter.tryAcquire('a.com').ok, true);
  });

  it('enforces token bucket burst and refills lazily', () => {
    let nowMs = 0;
    const limiter = new DomainRateLimiter({
      capacity: 2,
      refillPerSec: 2,
      maxInFlight: 5,
      jitterMaxMs: 0,
      now: () => nowMs,
      random: () => 0,
    });

    assert.equal(limiter.tryAcquire('b.com').ok, true);
    limiter.release('b.com');
    assert.equal(limiter.tryAcquire('b.com').ok, true);
    limiter.release('b.com');

    const denied = limiter.tryAcquire('b.com');
    assert.equal(denied.ok, false);
    if (!denied.ok) {
      assert.equal(denied.reason, 'rate');
      assert.equal(denied.waitMs, 500);
    }
    assert.deepEqual(limiter.saturatedDomains(), ['b.com']);

    nowMs += 500;
    assert.deepEqual(limiter.saturatedDomains(), []);
    assert.equal(limiter.tryAcquire('b.com').ok, true);
  });

  it('sweeps idle full buckets without removing active ones', () => {
    let nowMs = 0;
    const limiter = new DomainRateLimiter({
      capacity: 2,
      refillPerSec: 2,
      maxInFlight: 2,
      jitterMaxMs: 0,
      now: () => nowMs,
    });

    limiter.tryAcquire('idle.com');
    limiter.release('idle.com');
    limiter.tryAcquire('active.com');

    assert.equal(limiter.sweepIdle(), 0);
    nowMs += 1000;
    assert.equal(limiter.sweepIdle(), 1);
    assert.equal(limiter.size, 1);
  });
});
