import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decide } from '../../src/worker/policy.js';

describe('policy.decide', () => {
  it('marks 2xx as terminal success', () => {
    assert.deepEqual(
      decide({ kind: 'success', responseCode: 200, errorMessage: null }, 1),
      { jobStatus: 'success', attemptStatus: 'success', delayMs: 0 },
    );
  });

  it('marks permanent failures as terminal failed regardless of attempt number', () => {
    assert.deepEqual(
      decide({ kind: 'permanent', responseCode: 404, errorMessage: 'HTTP 404' }, 1),
      { jobStatus: 'failed', attemptStatus: 'failed', delayMs: 0 },
    );
  });

  it('schedules retries 1..3 and fails on attempt 4 for retryable outcomes', () => {
    const retryable = { kind: 'retryable' as const, responseCode: 500, errorMessage: 'HTTP 500' };
    assert.deepEqual(decide(retryable, 1), { jobStatus: 'retrying', attemptStatus: 'retrying', delayMs: 2000 });
    assert.deepEqual(decide(retryable, 2), { jobStatus: 'retrying', attemptStatus: 'retrying', delayMs: 4000 });
    assert.deepEqual(decide(retryable, 3), { jobStatus: 'retrying', attemptStatus: 'retrying', delayMs: 8000 });
    assert.deepEqual(decide(retryable, 4), { jobStatus: 'failed', attemptStatus: 'failed', delayMs: 0 });
  });

  it('keeps attemptStatus as interrupted while respecting maxAttempts on jobStatus', () => {
    const interrupted = { kind: 'interrupted' as const, responseCode: null, errorMessage: 'aborted' };
    assert.deepEqual(decide(interrupted, 2), { jobStatus: 'retrying', attemptStatus: 'interrupted', delayMs: 4000 });
    assert.deepEqual(decide(interrupted, 4), { jobStatus: 'failed', attemptStatus: 'interrupted', delayMs: 0 });
  });
});
