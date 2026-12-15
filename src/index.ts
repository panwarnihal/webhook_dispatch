import type { Server } from 'node:http';
import { createApp } from './api/app.js';
import { config } from './config.js';
import { JobsRepo } from './db/jobsRepo.js';
import { createPool, initSchema } from './db/pool.js';
import { DomainRateLimiter } from './utils/rateLimiter.js';
import { createStrictSsrfGuard } from './utils/ssrfGuard.js';
import { DeliveryClient } from './worker/deliveryClient.js';
import { WebhookDispatcher } from './worker/dispatcher.js';

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function main(): Promise<void> {
  const pool = createPool(config);
  await initSchema(pool);

  const repo = new JobsRepo(pool);
  const guard = createStrictSsrfGuard();

  let dispatcher: WebhookDispatcher | null = null;
  let server: Server | null = null;

  if (config.RUN_MODE === 'all' || config.RUN_MODE === 'worker') {
    const limiter = new DomainRateLimiter({
      capacity: config.RATE_LIMIT_CAPACITY,
      refillPerSec: config.RATE_LIMIT_REFILL_PER_SEC,
      maxInFlight: config.MAX_IN_FLIGHT_PER_DOMAIN,
    });

    const client = new DeliveryClient({
      guard,
      timeoutMs: config.DELIVERY_TIMEOUT_MS,
      maxErrorChars: config.ERROR_MESSAGE_MAX_CHARS,
    });

    dispatcher = new WebhookDispatcher({
      repo,
      limiter,
      client,
      config,
    });

    dispatcher.start();
    console.log('[boot] background worker started');
  }

  if (config.RUN_MODE === 'all' || config.RUN_MODE === 'api') {
    const app = createApp({
      repo,
      guard,
      config,
      onJobCreated: dispatcher ? () => dispatcher?.wake() : undefined,
    });

    server = app.listen(config.PORT, () => {
      console.log(`[boot] HTTP server listening on port ${config.PORT} (mode=${config.RUN_MODE})`);
    });
  }

  let shutdownPromise: Promise<void> | null = null;

  const shutdown = (reason: string, exitCode: number): void => {
    if (shutdownPromise) return;
    console.log(`[shutdown] received ${reason}, draining...`);

    shutdownPromise = (async () => {
      try {
        if (server) {
          await closeServer(server);
        }
        if (dispatcher) {
          await dispatcher.stop();
        }
        await pool.end();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[shutdown] error during teardown: ${msg}`);
        exitCode = 1;
      } finally {
        process.exit(exitCode);
      }
    })();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM', 0));
  process.on('SIGINT', () => shutdown('SIGINT', 0));

  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.stack ?? reason.message : String(reason);
    console.error(`[process] unhandledRejection: ${msg}`);
  });

  process.on('uncaughtException', (err) => {
    console.error(`[process] uncaughtException: ${err.stack ?? err.message}`);
    shutdown('uncaughtException', 1);
  });
}

main().catch((err) => {
  console.error('[boot] fatal startup error:', err);
  process.exit(1);
});
