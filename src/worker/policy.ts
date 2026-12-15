import type { AttemptStatus, JobStatus } from '../db/jobsRepo.js';
import { backoffMs } from './backoff.js';
import type { DeliveryOutcome } from './classify.js';

export interface DeliveryDecision {
  jobStatus: Extract<JobStatus, 'success' | 'retrying' | 'failed'>;
  attemptStatus: Exclude<AttemptStatus, 'in_progress'>;
  delayMs: number;
}

export function decide(
  outcome: DeliveryOutcome,
  attemptNumber: number,
  maxAttempts = 4,
  baseDelayMs = 1000,
): DeliveryDecision {
  switch (outcome.kind) {
    case 'success':
      return {
        jobStatus: 'success',
        attemptStatus: 'success',
        delayMs: 0,
      };

    case 'permanent':
      return {
        jobStatus: 'failed',
        attemptStatus: 'failed',
        delayMs: 0,
      };

    case 'retryable': {
      const delay = backoffMs(attemptNumber, baseDelayMs, maxAttempts);
      if (delay !== null) {
        return {
          jobStatus: 'retrying',
          attemptStatus: 'retrying',
          delayMs: delay,
        };
      }
      return {
        jobStatus: 'failed',
        attemptStatus: 'failed',
        delayMs: 0,
      };
    }

    case 'interrupted': {
      const delay = backoffMs(attemptNumber, baseDelayMs, maxAttempts);
      if (delay !== null) {
        return {
          jobStatus: 'retrying',
          attemptStatus: 'interrupted',
          delayMs: delay,
        };
      }
      return {
        jobStatus: 'failed',
        attemptStatus: 'interrupted',
        delayMs: 0,
      };
    }
  }
}
