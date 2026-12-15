import type net from 'node:net';
import { Agent, fetch } from 'undici';
import type { ClaimedJob } from '../db/jobsRepo.js';
import type { DnsLookupAll, SsrfGuard } from '../utils/ssrfGuard.js';
import {
  classifyDeliveryError,
  classifyHttpStatus,
  type DeliveryOutcome,
} from './classify.js';

export interface DeliveryClientOptions {
  guard: SsrfGuard;
  timeoutMs: number;
  maxErrorChars: number;
  dnsLookup?: DnsLookupAll;
}

export class DeliveryClient {
  private readonly agent: Agent;
  private readonly guard: SsrfGuard;
  private readonly timeoutMs: number;
  private readonly maxErrorChars: number;

  constructor(options: DeliveryClientOptions) {
    this.guard = options.guard;
    this.timeoutMs = options.timeoutMs;
    this.maxErrorChars = options.maxErrorChars;

    const lookup = options.guard.createLookup(options.dnsLookup);
    this.agent = new Agent({
      connect: {
        lookup: lookup as unknown as net.LookupFunction,
      },
    });
  }

  async send(
    job: ClaimedJob,
    attemptNumber: number,
    shutdownSignal?: AbortSignal,
  ): Promise<DeliveryOutcome> {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = shutdownSignal
      ? AbortSignal.any([timeoutSignal, shutdownSignal])
      : timeoutSignal;

    try {
      this.guard.validateUrlSync(job.destination_url);

      const res = await fetch(job.destination_url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Event-Id': job.event_id,
          'X-Job-Id': job.id,
          'X-Attempt': String(attemptNumber),
          'Idempotency-Key': job.event_id,
        },
        body: JSON.stringify(job.payload),
        redirect: 'manual',
        dispatcher: this.agent,
        signal,
      });

      const status = res.status;
      try {
        await res.body?.cancel();
      } catch {
      }

      return classifyHttpStatus(status, this.maxErrorChars);
    } catch (err) {
      return classifyDeliveryError(err, {
        shutdownAborted: Boolean(shutdownSignal?.aborted),
        timeoutAborted: timeoutSignal.aborted,
        maxErrorChars: this.maxErrorChars,
      });
    }
  }

  async close(): Promise<void> {
    await this.agent.close();
  }
}
