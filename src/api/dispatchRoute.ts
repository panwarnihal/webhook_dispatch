import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { JobsRepo } from '../db/jobsRepo.js';
import { extractHostname } from '../utils/hostname.js';
import { DestinationBlockedError, type SsrfGuard } from '../utils/ssrfGuard.js';

export interface DispatchRouteDeps {
  repo: JobsRepo;
  guard: SsrfGuard;
  onJobCreated?: () => void;
}

const dispatchBodySchema = z.object({
  destinationUrl: z.string().trim().min(1).max(2048),
  eventId: z.string().trim().min(1).max(256),
  payload: z.record(z.string(), z.unknown()),
});

export function createDispatchRouter(deps: DispatchRouteDeps): Router {
  const router = Router();

  router.post('/api/webhooks/dispatch', async (req: Request, res: Response): Promise<void> => {
    const parsed = dispatchBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'validation_error',
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path,
          message: issue.message,
        })),
      });
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = deps.guard.validateUrlSync(parsed.data.destinationUrl);
    } catch (err) {
      const message =
        err instanceof DestinationBlockedError ? err.message : 'invalid destinationUrl';
      res.status(400).json({
        error: 'validation_error',
        issues: [{ path: ['destinationUrl'], message }],
      });
      return;
    }

    const domain = extractHostname(parsedUrl);

    try {
      const job = await deps.repo.createJob({
        eventId: parsed.data.eventId,
        destinationUrl: parsedUrl.toString(),
        domain,
        payload: parsed.data.payload,
      });

      deps.onJobCreated?.();

      res.status(202).json({
        status: 'queued',
        jobId: job.id,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[api] failed to enqueue webhook job: ${msg}`);
      res.status(503).json({ error: 'service_unavailable' });
    }
  });

  return router;
}
