import type { Pool } from 'pg';

export type JobStatus = 'queued' | 'processing' | 'retrying' | 'success' | 'failed';
export type AttemptStatus = 'in_progress' | 'success' | 'retrying' | 'failed' | 'interrupted';

export interface WebhookJobRow {
  id: string;
  event_id: string;
  destination_url: string;
  domain: string;
  payload: Record<string, unknown>;
  status: JobStatus;
  attempt_count: number;
  next_run_at: Date;
  locked_at: Date | null;
  lock_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ClaimedJob extends WebhookJobRow {
  lock_id: string;
  locked_at: Date;
}

export interface DeliveryLogRow {
  id: string;
  job_id: string;
  attempt_number: number;
  status: AttemptStatus;
  response_code: number | null;
  error_message: string | null;
  started_at: Date;
  completed_at: Date | null;
  duration_ms: number | null;
}

export interface CreateJobInput {
  eventId: string;
  destinationUrl: string;
  domain: string;
  payload: Record<string, unknown>;
}

export interface CompleteAttemptInput {
  jobId: string;
  lockId: string;
  jobStatus: Extract<JobStatus, 'success' | 'retrying' | 'failed'>;
  delayMs: number;
  attemptStatus: Exclude<AttemptStatus, 'in_progress'>;
  responseCode: number | null;
  errorMessage: string | null;
  durationMs: number;
}

export interface JobWithAttempts {
  job: WebhookJobRow;
  attempts: DeliveryLogRow[];
}

export class JobsRepo {
  constructor(private readonly pool: Pool) {}

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  async createJob(input: CreateJobInput): Promise<{ id: string; status: JobStatus }> {
    const res = await this.pool.query<{ id: string; status: JobStatus }>(
      `INSERT INTO webhook_jobs (event_id, destination_url, domain, payload)
       VALUES ($1, $2, $3, $4::jsonb)
       RETURNING id, status`,
      [input.eventId, input.destinationUrl, input.domain, JSON.stringify(input.payload)],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error('Failed to create webhook job');
    }
    return row;
  }

  async claimDueJobs(limit: number, excludedDomains: string[]): Promise<ClaimedJob[]> {
    if (limit <= 0) return [];
    const res = await this.pool.query<ClaimedJob>(
      `WITH claimed AS (
         SELECT id
         FROM webhook_jobs
         WHERE status IN ('queued', 'retrying')
           AND next_run_at <= NOW()
           AND domain <> ALL($2::text[])
         ORDER BY next_run_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE webhook_jobs j
       SET status = 'processing',
           locked_at = NOW(),
           lock_id = gen_random_uuid(),
           updated_at = NOW()
       FROM claimed
       WHERE j.id = claimed.id
       RETURNING j.*`,
      [limit, excludedDomains],
    );
    return res.rows;
  }

  async reserveAttempt(
    jobId: string,
    lockId: string,
    maxAttempts: number,
  ): Promise<{ attemptNumber: number } | null> {
    const res = await this.pool.query<{ attempt_number: number }>(
      `WITH r AS (
         UPDATE webhook_jobs
         SET attempt_count = attempt_count + 1,
             updated_at = NOW()
         WHERE id = $1
           AND lock_id = $2
           AND status = 'processing'
           AND attempt_count < $3
         RETURNING attempt_count
       )
       INSERT INTO delivery_logs (job_id, attempt_number, status)
       SELECT $1, attempt_count, 'in_progress'
       FROM r
       RETURNING attempt_number`,
      [jobId, lockId, maxAttempts],
    );
    const row = res.rows[0];
    return row ? { attemptNumber: row.attempt_number } : null;
  }

  async completeAttempt(input: CompleteAttemptInput): Promise<boolean> {
    const res = await this.pool.query<{ job_rows: number }>(
      `WITH j AS (
         UPDATE webhook_jobs
         SET status = $3,
             next_run_at = CASE
               WHEN $3 = 'retrying' THEN NOW() + ($4::int * INTERVAL '1 millisecond')
               ELSE next_run_at
             END,
             locked_at = NULL,
             lock_id = NULL,
             updated_at = NOW()
         WHERE id = $1
           AND lock_id = $2
           AND status = 'processing'
         RETURNING id, attempt_count
       ),
       l AS (
         UPDATE delivery_logs d
         SET status = $5,
             response_code = $6,
             error_message = $7,
             completed_at = NOW(),
             duration_ms = $8
         FROM j
         WHERE d.job_id = j.id
           AND d.attempt_number = j.attempt_count
           AND d.status = 'in_progress'
         RETURNING d.id
       )
       SELECT count(*)::int AS job_rows FROM j`,
      [
        input.jobId,
        input.lockId,
        input.jobStatus,
        input.delayMs,
        input.attemptStatus,
        input.responseCode,
        input.errorMessage,
        input.durationMs,
      ],
    );
    return (res.rows[0]?.job_rows ?? 0) > 0;
  }

  async deferJob(jobId: string, lockId: string, waitMs: number): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE webhook_jobs
       SET status = CASE WHEN attempt_count > 0 THEN 'retrying' ELSE 'queued' END,
           next_run_at = NOW() + ($3::int * INTERVAL '1 millisecond'),
           locked_at = NULL,
           lock_id = NULL,
           updated_at = NOW()
       WHERE id = $1
         AND lock_id = $2
         AND status = 'processing'`,
      [jobId, lockId, Math.max(0, Math.round(waitMs))],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async reapExpired(
    leaseMs: number,
    maxAttempts: number,
    retryBaseDelayMs: number,
  ): Promise<Array<{ id: string; status: JobStatus }>> {
    const res = await this.pool.query<{ id: string; status: JobStatus }>(
      `WITH expired AS (
         SELECT id
         FROM webhook_jobs
         WHERE status = 'processing'
           AND locked_at < NOW() - ($1::int * INTERVAL '1 millisecond')
         FOR UPDATE SKIP LOCKED
       ),
       interrupted AS (
         UPDATE delivery_logs l
         SET status = 'interrupted',
             completed_at = NOW(),
             error_message = 'worker lost: lease expired'
         FROM expired
         WHERE l.job_id = expired.id
           AND l.status = 'in_progress'
         RETURNING l.job_id
       )
       UPDATE webhook_jobs j
       SET status = CASE
             WHEN j.attempt_count >= $2 THEN 'failed'
             WHEN j.attempt_count > 0 THEN 'retrying'
             ELSE 'queued'
           END,
           next_run_at = CASE
             WHEN j.attempt_count > 0 AND j.attempt_count < $2
               THEN NOW() + ($3::int * power(2, j.attempt_count)) * INTERVAL '1 millisecond'
             ELSE NOW()
           END,
           locked_at = NULL,
           lock_id = NULL,
           updated_at = NOW()
       FROM expired
       WHERE j.id = expired.id
       RETURNING j.id, j.status`,
      [leaseMs, maxAttempts, retryBaseDelayMs],
    );
    return res.rows;
  }

  async getJobWithAttempts(jobId: string): Promise<JobWithAttempts | null> {
    const jobRes = await this.pool.query<WebhookJobRow>(
      `SELECT * FROM webhook_jobs WHERE id = $1`,
      [jobId],
    );
    const job = jobRes.rows[0];
    if (!job) return null;

    const logsRes = await this.pool.query<DeliveryLogRow>(
      `SELECT * FROM delivery_logs WHERE job_id = $1 ORDER BY attempt_number ASC`,
      [jobId],
    );

    return { job, attempts: logsRes.rows };
  }
}