import 'dotenv/config';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { Pool } from 'pg';
import { fetch } from 'undici';
import { createApp } from '../../src/api/app.js';
import { JobsRepo, type JobStatus, type JobWithAttempts } from '../../src/db/jobsRepo.js';
import { createPool, initSchema } from '../../src/db/pool.js';
import { DomainRateLimiter } from '../../src/utils/rateLimiter.js';
import {
  createPermissiveSsrfGuard,
  createStrictSsrfGuard,
  type DnsLookupAll,
} from '../../src/utils/ssrfGuard.js';
import { DeliveryClient } from '../../src/worker/deliveryClient.js';
import { WebhookDispatcher, type WorkerConfig } from '../../src/worker/dispatcher.js';

const DATABASE_URL = process.env['DATABASE_URL'];
if (!DATABASE_URL) {
  throw new Error('DATABASE_URL must be set in .env to run integration tests');
}

const DATABASE_SSL = process.env['DATABASE_SSL'] === 'true';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve(addr.port);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function waitForStatus(
  repo: JobsRepo,
  jobId: string,
  expected: JobStatus[],
  timeoutMs = 10_000,
): Promise<JobWithAttempts> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const data = await repo.getJobWithAttempts(jobId);
    if (data && expected.includes(data.job.status)) {
      return data;
    }
    await sleep(30);
  }
  const latest = await repo.getJobWithAttempts(jobId);
  throw new Error(
    `Timed out waiting for job ${jobId} to reach [${expected.join(', ')}], got ${latest?.job.status ?? 'missing'}`,
  );
}

async function assertInvariants(
  repo: JobsRepo,
  jobId: string,
  maxAttempts = 4,
): Promise<JobWithAttempts> {
  const data = await repo.getJobWithAttempts(jobId);
  assert.ok(data, `expected job ${jobId} to exist`);
  const { job, attempts } = data;

  assert.ok(job.attempt_count <= maxAttempts, `attempt_count ${job.attempt_count} exceeded ${maxAttempts}`);
  assert.equal(attempts.length, job.attempt_count, 'delivery_logs count must equal attempt_count');

  for (let i = 0; i < attempts.length; i += 1) {
    assert.equal(attempts[i]?.attempt_number, i + 1);
  }

  if (job.status === 'success' || job.status === 'failed') {
    assert.equal(job.lock_id, null);
    assert.equal(job.locked_at, null);
    assert.equal(
      attempts.some((a) => a.status === 'in_progress'),
      false,
      'terminal job cannot have in_progress attempts',
    );
  } else if (job.status !== 'processing') {
    assert.equal(job.lock_id, null);
    assert.equal(job.locked_at, null);
    assert.equal(
      attempts.some((a) => a.status === 'in_progress'),
      false,
      'non-processing job cannot have in_progress attempts',
    );
  }

  return data;
}

const localAliasDns: DnsLookupAll = (hostname, options, cb) => {
  if (hostname === 'host-a.test' || hostname === 'host-b.test') {
    cb(null, [{ address: '127.0.0.1', family: 4 }]);
    return;
  }
  dns.lookup(hostname, options, cb);
};

function makeWorkerConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    MAX_CONCURRENCY: 10,
    CLAIM_BATCH: 10,
    POLL_INTERVAL_MS: 40,
    DELIVERY_TIMEOUT_MS: 600,
    MAX_ATTEMPTS: 4,
    RETRY_BASE_DELAY_MS: 60,
    LEASE_GRACE_MS: 500,
    REAPER_INTERVAL_MS: 100,
    SHUTDOWN_GRACE_MS: 300,
    DB_ERROR_BACKOFF_MAX_MS: 500,
    ...overrides,
  };
}

describe('Webhook Dispatcher integration suite', () => {
  let pool: Pool;
  let repo: JobsRepo;
  let apiServer: http.Server;
  let apiBaseUrl: string;
  let dispatcher: WebhookDispatcher;
  let stubServer: http.Server;
  let stubPort: number;

  let stubHandler: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  };

  before(async () => {
    pool = createPool({ DATABASE_URL, DATABASE_SSL, PG_POOL_MAX: 8 });
    await initSchema(pool);
    repo = new JobsRepo(pool);

    stubServer = http.createServer((req, res) => {
      stubHandler(req, res);
    });
    stubPort = await listenServer(stubServer);

    const permissiveGuard = createPermissiveSsrfGuard();
    const limiter = new DomainRateLimiter({
      capacity: 3,
      refillPerSec: 10,
      maxInFlight: 2,
      inFlightWaitMs: 60,
      jitterMaxMs: 10,
    });
    const client = new DeliveryClient({
      guard: permissiveGuard,
      timeoutMs: 600,
      maxErrorChars: 500,
      dnsLookup: localAliasDns,
    });

    dispatcher = new WebhookDispatcher({
      repo,
      limiter,
      client,
      config: makeWorkerConfig(),
    });
    dispatcher.start();

    const app = createApp({
      repo,
      guard: permissiveGuard,
      config: { BODY_LIMIT: '100kb', MAX_ATTEMPTS: 4, MOCK_MAX_DELAY_MS: 30_000 },
      onJobCreated: () => dispatcher.wake(),
    });

    apiServer = http.createServer(app);
    const apiPort = await listenServer(apiServer);
    apiBaseUrl = `http://127.0.0.1:${apiPort}`;
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE TABLE webhook_jobs CASCADE');
    stubHandler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    };
  });

  after(async () => {
    await closeServer(apiServer);
    await dispatcher.stop();
    await closeServer(stubServer);
    await pool.end();
  });

  async function dispatch(body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(`${apiBaseUrl}/api/webhooks/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, json };
  }

  it('rejects invalid payloads and enforces strict SSRF literal checks at ingestion', async () => {
    const bad = await dispatch({ destinationUrl: 'not-a-url', eventId: '', payload: {} });
    assert.equal(bad.status, 400);

    const strictApp = createApp({
      repo,
      guard: createStrictSsrfGuard(),
      config: { BODY_LIMIT: '100kb', MAX_ATTEMPTS: 4, MOCK_MAX_DELAY_MS: 30_000 },
    });
    const strictServer = http.createServer(strictApp);
    const strictPort = await listenServer(strictServer);

    try {
      const blockedRes = await fetch(`http://127.0.0.1:${strictPort}/api/webhooks/dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          destinationUrl: 'http://169.254.169.254/latest/meta-data',
          eventId: 'evt_ssrf',
          payload: { a: 1 },
        }),
      });
      assert.equal(blockedRes.status, 400);
      await blockedRes.body?.cancel();
    } finally {
      await closeServer(strictServer);
    }

    const countRes = await pool.query<{ count: string }>('SELECT count(*) FROM webhook_jobs');
    assert.equal(Number(countRes.rows[0]?.count), 0);
  });

  it('delivers 2xx webhooks and redacts query string and payload on GET /jobs/:jobId', async () => {
    let seenHeaders: http.IncomingHttpHeaders = {};
    stubHandler = (req, res) => {
      seenHeaders = req.headers;
      res.writeHead(200);
      res.end('ok');
    };

    const { status, json } = await dispatch({
      destinationUrl: `http://host-a.test:${stubPort}/hook?secret=topsecret`,
      eventId: 'evt_ok',
      payload: { event: 'user.signup', userId: 'usr_1' },
    });

    assert.equal(status, 202);
    const jobId = String(json['jobId']);
    const final = await waitForStatus(repo, jobId, ['success']);
    await assertInvariants(repo, jobId);

    assert.equal(final.attempts.length, 1);
    assert.equal(final.attempts[0]?.status, 'success');
    assert.equal(final.attempts[0]?.response_code, 200);
    assert.equal(seenHeaders['idempotency-key'], 'evt_ok');
    assert.equal(seenHeaders['x-attempt'], '1');

    const statusRes = await fetch(`${apiBaseUrl}/api/webhooks/jobs/${jobId}`);
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as Record<string, unknown>;
    assert.equal(statusJson['destination'], `host-a.test:${stubPort}/hook`);
    assert.equal('payload' in statusJson, false);
  });

  it('retries 500 and 429 up to 3 times (4 total attempts) with exponential backoff', async () => {
    for (const code of [500, 429]) {
      stubHandler = (_req, res) => {
        res.writeHead(code);
        res.end('err');
      };

      const { json } = await dispatch({
        destinationUrl: `http://host-a.test:${stubPort}/fail-${code}`,
        eventId: `evt_${code}`,
        payload: { code },
      });

      const jobId = String(json['jobId']);
      const final = await waitForStatus(repo, jobId, ['failed']);
      await assertInvariants(repo, jobId);

      assert.equal(final.job.attempt_count, 4);
      assert.deepEqual(
        final.attempts.map((a) => a.status),
        ['retrying', 'retrying', 'retrying', 'failed'],
      );
      assert.deepEqual(
        final.attempts.map((a) => a.response_code),
        [code, code, code, code],
      );

      const t0 = final.attempts[0]!.started_at.getTime();
      const t1 = final.attempts[1]!.started_at.getTime();
      const t2 = final.attempts[2]!.started_at.getTime();
      const t3 = final.attempts[3]!.started_at.getTime();
      assert.ok(t1 - t0 >= 100, `expected >=100ms before retry 1, got ${t1 - t0}`);
      assert.ok(t2 - t1 >= 200, `expected >=200ms before retry 2, got ${t2 - t1}`);
      assert.ok(t3 - t2 >= 400, `expected >=400ms before retry 3, got ${t3 - t2}`);
    }
  });

  it('transitions retrying -> retrying -> success when receiver recovers on attempt 3', async () => {
    stubHandler = (req, res) => {
      const attempt = Number(req.headers['x-attempt'] ?? '1');
      res.writeHead(attempt <= 2 ? 500 : 200);
      res.end('done');
    };

    const { json } = await dispatch({
      destinationUrl: `http://host-a.test:${stubPort}/flaky`,
      eventId: 'evt_flaky',
      payload: { flaky: true },
    });

    const jobId = String(json['jobId']);
    const final = await waitForStatus(repo, jobId, ['success']);
    await assertInvariants(repo, jobId);

    assert.deepEqual(
      final.attempts.map((a) => a.status),
      ['retrying', 'retrying', 'success'],
    );
  });

  it('fails permanently without retrying on 404 and 302 redirects', async () => {
    for (const code of [404, 302]) {
      stubHandler = (_req, res) => {
        const headers: Record<string, string> = code === 302 ? { Location: 'http://host-b.test/' } : {};
        res.writeHead(code, headers);
        res.end();
      };

      const { json } = await dispatch({
        destinationUrl: `http://host-a.test:${stubPort}/perm-${code}`,
        eventId: `evt_perm_${code}`,
        payload: { code },
      });

      const jobId = String(json['jobId']);
      const final = await waitForStatus(repo, jobId, ['failed']);
      await assertInvariants(repo, jobId);

      assert.equal(final.job.attempt_count, 1);
      assert.equal(final.attempts[0]?.status, 'failed');
      assert.equal(final.attempts[0]?.response_code, code);
    }
  });

  it('retries timeouts with NULL response_code and keeps 202 non-blocking for slow receivers', async () => {
    stubHandler = (_req, res) => {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('slow-ok');
        }
      }, 350);
      res.on('close', () => clearTimeout(timer));
    };

    const start = Date.now();
    const { status, json } = await dispatch({
      destinationUrl: `http://host-a.test:${stubPort}/slow`,
      eventId: 'evt_slow',
      payload: { slow: true },
    });
    const dispatchMs = Date.now() - start;

    assert.equal(status, 202);
    assert.ok(dispatchMs < 200, `expected instant 202, took ${dispatchMs}ms`);

    const slowJobId = String(json['jobId']);
    await waitForStatus(repo, slowJobId, ['success']);
    await assertInvariants(repo, slowJobId);

    stubHandler = (_req, _res) => {};
    const timeoutRes = await dispatch({
      destinationUrl: `http://host-a.test:${stubPort}/hang`,
      eventId: 'evt_hang',
      payload: { hang: true },
    });
    const hangJobId = String(timeoutRes.json['jobId']);
    const hangFinal = await waitForStatus(repo, hangJobId, ['failed'], 12_000);
    await assertInvariants(repo, hangJobId);

    assert.equal(hangFinal.job.attempt_count, 4);
    assert.equal(hangFinal.attempts[0]?.response_code, null);
    assert.match(hangFinal.attempts[0]?.error_message ?? '', /timeout/i);
  });

  it('enforces per-domain in-flight cap without starving a second host', async () => {
    let activeHostA = 0;
    let peakHostA = 0;
    let hostBCompletedAt = 0;
    let hostALastStartedAt = 0;

    stubHandler = (req, res) => {
      if (req.url === '/host-a') {
        activeHostA += 1;
        peakHostA = Math.max(peakHostA, activeHostA);
        hostALastStartedAt = Date.now();
        setTimeout(() => {
          activeHostA -= 1;
          res.writeHead(200);
          res.end('a');
        }, 180);
        return;
      }
      hostBCompletedAt = Date.now();
      res.writeHead(200);
      res.end('b');
    };

    const hostAIds: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const r = await dispatch({
        destinationUrl: `http://host-a.test:${stubPort}/host-a`,
        eventId: `evt_a_${i}`,
        payload: { i },
      });
      hostAIds.push(String(r.json['jobId']));
    }

    const hostBRes = await dispatch({
      destinationUrl: `http://host-b.test:${stubPort}/host-b`,
      eventId: 'evt_b',
      payload: { b: true },
    });
    const hostBId = String(hostBRes.json['jobId']);

    await waitForStatus(repo, hostBId, ['success']);
    for (const id of hostAIds) {
      await waitForStatus(repo, id, ['success']);
      await assertInvariants(repo, id);
    }

    assert.ok(peakHostA <= 2, `expected host-a concurrency <= 2, saw ${peakHostA}`);
    assert.ok(hostBCompletedAt <= hostALastStartedAt, 'host-b should not be starved behind host-a burst');
  });

  it('reaps expired leases, enforces fencing against stale workers, and caps crash loops at 4 attempts', async () => {
    const created = await repo.createJob({
      eventId: 'evt_crash_loop',
      destinationUrl: 'https://example.com/never-sent',
      domain: 'example.com',
      payload: { test: true },
    });

    await pool.query(`UPDATE webhook_jobs SET next_run_at = NOW() + INTERVAL '1 hour' WHERE id = $1`, [
      created.id,
    ]);

    let staleLockId = '';

    for (let cycle = 1; cycle <= 4; cycle += 1) {
      await pool.query(`UPDATE webhook_jobs SET next_run_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [
        created.id,
      ]);
      const claimed = await repo.claimDueJobs(1, []);
      assert.equal(claimed.length, 1);
      const job = claimed[0]!;
      if (cycle === 1) {
        staleLockId = job.lock_id;
      }

      const reserved = await repo.reserveAttempt(job.id, job.lock_id, 4);
      assert.equal(reserved?.attemptNumber, cycle);

      await pool.query(`UPDATE webhook_jobs SET locked_at = NOW() - INTERVAL '10 minutes' WHERE id = $1`, [
        job.id,
      ]);

      const reaped = await repo.reapExpired(1000, 4, 60);
      assert.equal(reaped.length, 1);
      assert.equal(reaped[0]?.status, cycle < 4 ? 'retrying' : 'failed');
    }

    const staleApplied = await repo.completeAttempt({
      jobId: created.id,
      lockId: staleLockId,
      jobStatus: 'success',
      delayMs: 0,
      attemptStatus: 'success',
      responseCode: 200,
      errorMessage: null,
      durationMs: 10,
    });
    assert.equal(staleApplied, false);

    const final = await assertInvariants(repo, created.id, 4);
    assert.equal(final.job.status, 'failed');
    assert.equal(final.job.attempt_count, 4);
    assert.deepEqual(
      final.attempts.map((a) => a.status),
      ['interrupted', 'interrupted', 'interrupted', 'interrupted'],
    );
  });

  it('permanently fails when DNS resolves to a private IP under strict SSRF guard', async () => {
    const privateDns: DnsLookupAll = (_host, _opts, cb) => {
      cb(null, [{ address: '10.0.0.5', family: 4 }]);
    };

    const strictClient = new DeliveryClient({
      guard: createStrictSsrfGuard(),
      timeoutMs: 500,
      maxErrorChars: 500,
      dnsLookup: privateDns,
    });

    const created = await repo.createJob({
      eventId: 'evt_rebind',
      destinationUrl: 'https://rebind.example.com/hook',
      domain: 'rebind.example.com',
      payload: { a: 1 },
    });

    await pool.query(`UPDATE webhook_jobs SET next_run_at = NOW() + INTERVAL '1 hour' WHERE id = $1`, [
      created.id,
    ]);

    try {
      await pool.query(`UPDATE webhook_jobs SET next_run_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [
        created.id,
      ]);
      const claimed = await repo.claimDueJobs(1, []);
      const job = claimed[0]!;
      const reserved = await repo.reserveAttempt(job.id, job.lock_id, 4);
      assert.equal(reserved?.attemptNumber, 1);

      const outcome = await strictClient.send(job, 1);
      assert.deepEqual(outcome, {
        kind: 'permanent',
        responseCode: null,
        errorMessage: 'destination_blocked',
      });

      await repo.completeAttempt({
        jobId: job.id,
        lockId: job.lock_id,
        jobStatus: 'failed',
        delayMs: 0,
        attemptStatus: 'failed',
        responseCode: outcome.responseCode,
        errorMessage: outcome.errorMessage,
        durationMs: 5,
      });

      const final = await assertInvariants(repo, job.id);
      assert.equal(final.job.status, 'failed');
      assert.equal(final.job.attempt_count, 1);
      assert.equal(final.attempts[0]?.error_message, 'destination_blocked');
    } finally {
      await strictClient.close();
    }
  });

  it('aborts hung deliveries on graceful shutdown and marks attempt interrupted without double-counting', async () => {
    const isolatedGuard = createPermissiveSsrfGuard();
    const isolatedClient = new DeliveryClient({
      guard: isolatedGuard,
      timeoutMs: 5000,
      maxErrorChars: 500,
      dnsLookup: localAliasDns,
    });
    const isolatedDispatcher = new WebhookDispatcher({
      repo,
      limiter: new DomainRateLimiter({ capacity: 5, refillPerSec: 2, maxInFlight: 3 }),
      client: isolatedClient,
      config: makeWorkerConfig({
        DELIVERY_TIMEOUT_MS: 5000,
        SHUTDOWN_GRACE_MS: 120,
      }),
    });

    stubHandler = (_req, _res) => {};

    await dispatcher.stop();

    const created = await repo.createJob({
      eventId: 'evt_shutdown',
      destinationUrl: `http://host-a.test:${stubPort}/hang-shutdown`,
      domain: 'host-a.test',
      payload: { shutdown: true },
    });

    isolatedDispatcher.start();

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const snap = await repo.getJobWithAttempts(created.id);
      if (snap && snap.attempts.length === 1 && snap.attempts[0]?.status === 'in_progress') {
        break;
      }
      await sleep(25);
    }

    await isolatedDispatcher.stop();

    const final = await assertInvariants(repo, created.id);
    assert.equal(final.job.status, 'retrying');
    assert.equal(final.job.attempt_count, 1);
    assert.equal(final.attempts[0]?.status, 'interrupted');
  });
});
