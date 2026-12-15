CREATE TABLE IF NOT EXISTS webhook_jobs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id        TEXT        NOT NULL,
  destination_url TEXT        NOT NULL,
  domain          TEXT        NOT NULL,
  payload         JSONB       NOT NULL,
  status          TEXT        NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued', 'processing', 'retrying', 'success', 'failed')),
  attempt_count   INTEGER     NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_run_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_at       TIMESTAMPTZ,
  lock_id         UUID,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_jobs_due
  ON webhook_jobs (next_run_at)
  WHERE status IN ('queued', 'retrying');

CREATE INDEX IF NOT EXISTS idx_jobs_leases
  ON webhook_jobs (locked_at)
  WHERE status = 'processing';

CREATE TABLE IF NOT EXISTS delivery_logs (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id         UUID        NOT NULL REFERENCES webhook_jobs(id) ON DELETE CASCADE,
  attempt_number INTEGER     NOT NULL,
  status         TEXT        NOT NULL
                 CHECK (status IN ('in_progress', 'success', 'retrying', 'failed', 'interrupted')),
  response_code  INTEGER,
  error_message  TEXT,
  started_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at   TIMESTAMPTZ,
  duration_ms    INTEGER,
  UNIQUE (job_id, attempt_number)
);