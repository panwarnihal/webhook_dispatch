import { Router, type Request, type Response } from 'express';
import type { JobsRepo } from '../db/jobsRepo.js';

export interface JobsRouteDeps {
  repo: JobsRepo;
  maxAttempts: number;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function redactDestination(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return rawUrl;
  }
}

export function createJobsRouter(deps: JobsRouteDeps): Router {
  const router = Router();

  router.get('/api/webhooks/jobs/:jobId', async (req: Request, res: Response): Promise<void> => {
    const rawId = req.params['jobId'];
    const jobId = typeof rawId === 'string' ? rawId : '';

    if (!UUID_REGEX.test(jobId)) {
      res.status(400).json({ error: 'invalid_job_id' });
      return;
    }

    try {
      const record = await deps.repo.getJobWithAttempts(jobId);
      if (!record) {
        res.status(404).json({ error: 'job_not_found' });
        return;
      }

      const { job, attempts } = record;
      res.status(200).json({
        jobId: job.id,
        eventId: job.event_id,
        destination: redactDestination(job.destination_url),
        status: job.status,
        attemptCount: job.attempt_count,
        maxAttempts: deps.maxAttempts,
        nextRunAt: job.next_run_at,
        createdAt: job.created_at,
        updatedAt: job.updated_at,
        attempts: attempts.map((a) => ({
          attemptNumber: a.attempt_number,
          status: a.status,
          responseCode: a.response_code,
          error: a.error_message,
          startedAt: a.started_at,
          completedAt: a.completed_at,
          durationMs: a.duration_ms,
        })),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[api] failed to fetch job ${jobId}: ${msg}`);
      res.status(503).json({ error: 'service_unavailable' });
    }
  });

  return router;
}
