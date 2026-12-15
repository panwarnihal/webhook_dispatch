import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { backoffMs } from '../../src/worker/backoff.js';

describe('backoffMs', () => {
  it('schedules 2s, 4s, 8s for attempts 1 to 3 and null at attempt 4', () => {
    assert.equal(backoffMs(1, 1000, 4), 2000);
    assert.equal(backoffMs(2, 1000, 4), 4000);
    assert.equal(backoffMs(3, 1000, 4), 8000);
    assert.equal(backoffMs(4, 1000, 4), null);
  });

  it('rejects non-positive or non-integer attempt counts', () => {
    assert.throws(() => backoffMs(0), RangeError);
    assert.throws(() => backoffMs(-1), RangeError);
    assert.throws(() => backoffMs(1.5), RangeError);
  });
});
