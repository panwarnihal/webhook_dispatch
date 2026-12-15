import type { AppConfig } from '../config.js';
import type { ClaimedJob, CompleteAttemptInput, JobsRepo } from '../db/jobsRepo.js';
import type { DomainRateLimiter } from '../utils/rateLimiter.js';
import type { DeliveryClient } from './deliveryClient.js';
import { decide } from './policy.js';

export type WorkerConfig = Pick<
  AppConfig,
  | 'MAX_CONCURRENCY'
  | 'CLAIM_BATCH'
  | 'POLL_INTERVAL_MS'
  | 'DELIVERY_TIMEOUT_MS'
  | 'MAX_ATTEMPTS'
  | 'RETRY_BASE_DELAY_MS'
  | 'LEASE_GRACE_MS'
  | 'REAPER_INTERVAL_MS'
  | 'SHUTDOWN_GRACE_MS'
  | 'DB_ERROR_BACKOFF_MAX_MS'
>;

export interface DispatcherDependencies {
  repo: JobsRepo;
  limiter: DomainRateLimiter;
  client: DeliveryClient;
  config: WorkerConfig;
}

const SWEEP_INTERVAL_MS = 60_000;
const COMPLETE_RETRY_DELAYS_MS = [100, 250, 500];
const POST_ABORT_DRAIN_MS = 5_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class WebhookDispatcher {
  private readonly repo: JobsRepo;
  private readonly limiter: DomainRateLimiter;
  private readonly client: DeliveryClient;
  private readonly config: WorkerConfig;

  private readonly inFlight = new Set<Promise<void>>();
  private readonly shutdownController = new AbortController();

  private pollTimer: NodeJS.Timeout | null = null;
  private reaperTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;

  private running = false;
  private shuttingDown = false;
  private polling = false;
  private consecutiveDbErrors = 0;

  private activeTick: Promise<void> | null = null;
  private activeReap: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;

  constructor(deps: DispatcherDependencies) {
    this.repo = deps.repo;
    this.limiter = deps.limiter;
    this.client = deps.client;
    this.config = deps.config;
  }

  start(): void {
    if (this.running || this.shuttingDown) return;
    this.running = true;

    this.schedulePoll(0);
    this.scheduleReaper(0);
    this.sweepTimer = setInterval(() => {
      this.limiter.sweepIdle();
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  wake(): void {
    if (!this.running || this.shuttingDown || this.polling) return;
    if (this.inFlight.size >= this.config.MAX_CONCURRENCY) return;
    this.schedulePoll(0);
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.performStop();
    return this.stopPromise;
  }

  private async performStop(): Promise<void> {
    this.shuttingDown = true;
    this.running = false;

    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.reaperTimer) {
      clearTimeout(this.reaperTimer);
      this.reaperTimer = null;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }

    await Promise.allSettled(
      [this.activeTick, this.activeReap].filter((p): p is Promise<void> => p !== null),
    );

    if (this.inFlight.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(this.inFlight)),
        sleep(this.config.SHUTDOWN_GRACE_MS),
      ]);
    }

    if (this.inFlight.size > 0) {
      this.shutdownController.abort();
      await Promise.race([
        Promise.allSettled(Array.from(this.inFlight)),
        sleep(POST_ABORT_DRAIN_MS),
      ]);
    }

    await this.client.close();
  }

  private schedulePoll(delayMs: number): void {
    if (this.shuttingDown) return;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      this.activeTick = this.tick().finally(() => {
        this.activeTick = null;
      });
    }, delayMs);
  }

  private scheduleReaper(delayMs: number): void {
    if (this.shuttingDown) return;
    if (this.reaperTimer) {
      clearTimeout(this.reaperTimer);
    }
    this.reaperTimer = setTimeout(() => {
      this.reaperTimer = null;
      this.activeReap = this.reapOnce().finally(() => {
        this.activeReap = null;
        if (!this.shuttingDown) {
          this.scheduleReaper(this.config.REAPER_INTERVAL_MS);
        }
      });
    }, delayMs);
  }

  private async reapOnce(): Promise<void> {
    const leaseMs = this.config.DELIVERY_TIMEOUT_MS + this.config.LEASE_GRACE_MS;
    try {
      const reaped = await this.repo.reapExpired(
        leaseMs,
        this.config.MAX_ATTEMPTS,
        this.config.RETRY_BASE_DELAY_MS,
      );
      if (reaped.length > 0) {
        console.log(`[reaper] recovered ${reaped.length} expired job(s)`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[reaper] db error: ${msg}`);
    }
  }

  private async tick(): Promise<void> {
    if (this.shuttingDown || this.polling) return;
    this.polling = true;

    let nextDelayMs = this.config.POLL_INTERVAL_MS;

    try {
      const available = Math.min(
        this.config.MAX_CONCURRENCY - this.inFlight.size,
        this.config.CLAIM_BATCH,
      );

      if (available > 0) {
        const excluded = this.limiter.saturatedDomains();
        const jobs = await this.repo.claimDueJobs(available, excluded);
        this.consecutiveDbErrors = 0;

        if (this.shuttingDown) {
          await Promise.allSettled(jobs.map((job) => this.deferSafely(job, 0)));
          return;
        }

        for (const job of jobs) {
          this.launchJob(job);
        }

        if (jobs.length > 0 && this.inFlight.size < this.config.MAX_CONCURRENCY) {
          nextDelayMs = 0;
        }
      }
    } catch (err) {
      this.consecutiveDbErrors += 1;
      const msg = err instanceof Error ? err.message : String(err);
      nextDelayMs = Math.min(
        this.config.POLL_INTERVAL_MS * 2 ** this.consecutiveDbErrors,
        this.config.DB_ERROR_BACKOFF_MAX_MS,
      );
      console.error(`[worker] poll db error (backing off ${nextDelayMs}ms): ${msg}`);
    } finally {
      this.polling = false;
      if (!this.shuttingDown) {
        this.schedulePoll(nextDelayMs);
      }
    }
  }

  private launchJob(job: ClaimedJob): void {
    const promise = this.runJob(job)
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[worker] unhandled error for job ${job.id} (${job.domain}): ${msg}`);
      })
      .finally(() => {
        this.inFlight.delete(promise);
      });

    this.inFlight.add(promise);
  }

  private async runJob(job: ClaimedJob): Promise<void> {
    const perm = this.limiter.tryAcquire(job.domain);
    if (!perm.ok) {
      await this.deferSafely(job, perm.waitMs);
      return;
    }

    if (this.shuttingDown) {
      this.limiter.release(job.domain);
      await this.deferSafely(job, 0);
      return;
    }

    let attemptNumber: number;
    let startedAt: number;
    let outcome;

    try {
      const reserved = await this.repo.reserveAttempt(
        job.id,
        job.lock_id,
        this.config.MAX_ATTEMPTS,
      );
      if (!reserved) {
        return;
      }

      attemptNumber = reserved.attemptNumber;
      startedAt = Date.now();
      outcome = await this.client.send(job, attemptNumber, this.shutdownController.signal);
    } finally {
      this.limiter.release(job.domain);
    }

    const durationMs = Date.now() - startedAt;
    const decision = decide(
      outcome,
      attemptNumber,
      this.config.MAX_ATTEMPTS,
      this.config.RETRY_BASE_DELAY_MS,
    );

    await this.completeWithRetry({
      jobId: job.id,
      lockId: job.lock_id,
      jobStatus: decision.jobStatus,
      delayMs: decision.delayMs,
      attemptStatus: decision.attemptStatus,
      responseCode: outcome.responseCode,
      errorMessage: outcome.errorMessage,
      durationMs,
    });
  }

  private async deferSafely(job: ClaimedJob, waitMs: number): Promise<void> {
    try {
      await this.repo.deferJob(job.id, job.lock_id, waitMs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[worker] defer error for job ${job.id} (${job.domain}): ${msg}`);
    }
  }

  private async completeWithRetry(input: CompleteAttemptInput): Promise<void> {
    const totalTries = COMPLETE_RETRY_DELAYS_MS.length + 1;

    for (let attempt = 0; attempt < totalTries; attempt += 1) {
      try {
        const applied = await this.repo.completeAttempt(input);
        if (!applied) {
          console.warn(`[worker] stale lease discarded for job ${input.jobId}`);
        }
        return;
      } catch (err) {
        const delayMs = COMPLETE_RETRY_DELAYS_MS[attempt];
        const msg = err instanceof Error ? err.message : String(err);
        if (delayMs === undefined) {
          console.error(
            `[worker] failed to record result for job ${input.jobId} after ${totalTries} tries: ${msg}`,
          );
          return;
        }
        console.warn(`[worker] transient db error recording job ${input.jobId}, retrying in ${delayMs}ms: ${msg}`);
        await sleep(delayMs);
      }
    }
  }
}
