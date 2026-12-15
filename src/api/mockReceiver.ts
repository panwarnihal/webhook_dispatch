import { Router, type Request, type Response } from 'express';
import type { JobsRepo } from '../db/jobsRepo.js';

export interface MockReceiverDeps {
  repo: JobsRepo;
  mockMaxDelayMs: number;
}

function queryValue(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0];
  return undefined;
}

function parseNonNegInt(raw: string | undefined, fallback: number): number | null {
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function createMockAndHealthRouter(deps: MockReceiverDeps): Router {
  const router = Router();

  router.get('/health', async (_req: Request, res: Response): Promise<void> => {
    try {
      await deps.repo.ping();
      res.status(200).json({ ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[health] db check failed: ${msg}`);
      res.status(503).json({ ok: false });
    }
  });

  router.post('/api/mock-receiver', (req: Request, res: Response): void => {
    const parsedDelay = parseNonNegInt(queryValue(req.query['delay']), 0);
    const parsedStatus = parseNonNegInt(queryValue(req.query['status']), 200);
    const parsedFailFirst = parseNonNegInt(queryValue(req.query['failFirst']), 0);

    if (parsedDelay === null) {
      res.status(400).json({ error: 'invalid_delay_param' });
      return;
    }

    if (parsedStatus === null || parsedStatus < 200 || parsedStatus > 599) {
      res.status(400).json({ error: 'invalid_status_param' });
      return;
    }

    if (parsedFailFirst === null) {
      res.status(400).json({ error: 'invalid_failFirst_param' });
      return;
    }

    const delayMs = Math.min(parsedDelay, deps.mockMaxDelayMs);
    const attemptHeader = req.header('x-attempt');
    const parsedAttempt = parseNonNegInt(attemptHeader, 1);
    const attempt = parsedAttempt !== null && parsedAttempt > 0 ? parsedAttempt : 1;

    const finalStatus =
      parsedFailFirst > 0 && attempt <= parsedFailFirst ? 500 : parsedStatus;

    const sendResponse = (): void => {
      if (res.writableEnded) return;
      res.status(finalStatus).json({
        received: finalStatus >= 200 && finalStatus < 300,
        attempt,
        status: finalStatus,
        delayedMs: delayMs,
      });
    };

    if (delayMs === 0) {
      sendResponse();
      return;
    }

    const timer = setTimeout(sendResponse, delayMs);
    res.on('close', () => {
      clearTimeout(timer);
    });
  });

  return router;
}
