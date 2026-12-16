import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import type { AppConfig } from '../config.js';
import type { JobsRepo } from '../db/jobsRepo.js';
import type { SsrfGuard } from '../utils/ssrfGuard.js';
import { createDispatchRouter } from './dispatchRoute.js';
import { createJobsRouter } from './jobsRoute.js';
import { createMockAndHealthRouter } from './mockReceiver.js';

export type ApiConfig = Pick<
  AppConfig,
  'BODY_LIMIT' | 'MAX_ATTEMPTS' | 'MOCK_MAX_DELAY_MS'
>;

export interface AppDependencies {
  repo: JobsRepo;
  guard: SsrfGuard;
  config: ApiConfig;
  onJobCreated?: () => void;
}

export function createApp(deps: AppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: deps.config.BODY_LIMIT }));

  app.get('/', (_req: Request, res: Response): void => {
    res.status(200).json({
      service: 'webhook-dispatcher',
      status: 'ok',
      endpoints: {
        health: 'GET /health',
        dispatch: 'POST /api/webhooks/dispatch',
        jobStatus: 'GET /api/webhooks/jobs/:jobId',
        mockReceiver: 'POST /api/mock-receiver',
      },
    });
  });

  app.use(
    createMockAndHealthRouter({
      repo: deps.repo,
      mockMaxDelayMs: deps.config.MOCK_MAX_DELAY_MS,
    }),
  );

  app.use(
    createDispatchRouter({
      repo: deps.repo,
      guard: deps.guard,
      onJobCreated: deps.onJobCreated,
    }),
  );

  app.use(
    createJobsRouter({
      repo: deps.repo,
      maxAttempts: deps.config.MAX_ATTEMPTS,
    }),
  );

  app.use((req: Request, res: Response): void => {
    res.status(404).json({
      error: 'not_found',
      message: `Cannot ${req.method} ${req.path}. Check GET / for available endpoints.`,
    });
  });

  app.use(
    (err: unknown, _req: Request, res: Response, _next: NextFunction): void => {
      if (typeof err === 'object' && err !== null) {
        const type = (err as { type?: string }).type;
        const status = (err as { status?: number }).status;
        if (type === 'entity.too.large' || status === 413) {
          res.status(413).json({ error: 'payload_too_large' });
          return;
        }
        if (type === 'entity.parse.failed' || err instanceof SyntaxError) {
          res.status(400).json({ error: 'invalid_json' });
          return;
        }
      }

      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[api] unhandled error: ${msg}`);
      res.status(500).json({ error: 'internal_server_error' });
    },
  );

  return app;
}
