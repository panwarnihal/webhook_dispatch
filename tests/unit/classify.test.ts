import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DestinationBlockedError } from '../../src/utils/ssrfGuard.js';
import { classifyDeliveryError, classifyHttpStatus } from '../../src/worker/classify.js';

describe('classifyHttpStatus', () => {
  it('classifies 2xx as success', () => {
    assert.deepEqual(classifyHttpStatus(200), { kind: 'success', responseCode: 200, errorMessage: null });
    assert.deepEqual(classifyHttpStatus(204), { kind: 'success', responseCode: 204, errorMessage: null });
  });

  it('classifies 429 and 5xx as retryable', () => {
    assert.equal(classifyHttpStatus(429).kind, 'retryable');
    assert.equal(classifyHttpStatus(500).kind, 'retryable');
    assert.equal(classifyHttpStatus(503).kind, 'retryable');
  });

  it('classifies other 4xx and 3xx as permanent', () => {
    assert.equal(classifyHttpStatus(400).kind, 'permanent');
    assert.equal(classifyHttpStatus(401).kind, 'permanent');
    assert.equal(classifyHttpStatus(403).kind, 'permanent');
    assert.equal(classifyHttpStatus(404).kind, 'permanent');
    assert.equal(classifyHttpStatus(301).kind, 'permanent');
    assert.equal(classifyHttpStatus(302).kind, 'permanent');
  });
});

describe('classifyDeliveryError', () => {
  it('classifies direct or wrapped DestinationBlockedError as permanent', () => {
    const direct = classifyDeliveryError(new DestinationBlockedError('ip_blocked'), {
      shutdownAborted: false,
      timeoutAborted: false,
    });
    assert.deepEqual(direct, {
      kind: 'permanent',
      responseCode: null,
      errorMessage: 'destination_blocked',
    });

    const wrapped = classifyDeliveryError(
      new TypeError('fetch failed', { cause: new DestinationBlockedError('resolved_ip_blocked') }),
      { shutdownAborted: false, timeoutAborted: false },
    );
    assert.deepEqual(wrapped, {
      kind: 'permanent',
      responseCode: null,
      errorMessage: 'destination_blocked',
    });
  });

  it('classifies shutdown abort as interrupted', () => {
    const outcome = classifyDeliveryError(new DOMException('aborted', 'AbortError'), {
      shutdownAborted: true,
      timeoutAborted: false,
    });
    assert.equal(outcome.kind, 'interrupted');
    assert.equal(outcome.responseCode, null);
  });

  it('classifies timeout and network errors as retryable', () => {
    const timeout = classifyDeliveryError(new DOMException('timed out', 'TimeoutError'), {
      shutdownAborted: false,
      timeoutAborted: true,
    });
    assert.equal(timeout.kind, 'retryable');
    assert.equal(timeout.responseCode, null);

    const netErr = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const network = classifyDeliveryError(new TypeError('fetch failed', { cause: netErr }), {
      shutdownAborted: false,
      timeoutAborted: false,
    });
    assert.equal(network.kind, 'retryable');
    assert.equal(network.responseCode, null);
    assert.match(network.errorMessage ?? '', /ECONNREFUSED/);
  });
});
