# Distributed Webhook Dispatcher

A non-blocking, PostgreSQL-backed webhook dispatching service built with Node.js, TypeScript, Express, and `undici`. It ingests webhook events with immediate `202 Accepted` responses, delivers them asynchronously with bounded concurrency and exponential backoff retries, enforces per-domain rate limits and in-flight caps, and guards outbound requests against SSRF.

## Live Deployment

- **Base URL:** `https://webhook-dispatcher-o6ci.onrender.com`
- **Cold-start note:** Hosted on Render's Free tier, which spins down after ~15 minutes of inactivity. The first request after idle may take 30–60 seconds—hit `/health` first to wake the instance.
- **Database expiry note:** Render Free PostgreSQL instances expire 30 days after creation (created `2026-12-15`).

---

## Quick Test (`curl`)

```bash
BASE="https://webhook-dispatcher-o6ci.onrender.com"

# 1. Wake the service and verify DB connectivity
curl -s "$BASE/health"

# 2. Happy path (200 OK)
curl -i -X POST "$BASE/api/webhooks/dispatch" \
  -H "Content-Type: application/json" \
  -d '{"destinationUrl":"'"$BASE"'/api/mock-receiver","eventId":"evt_123456","payload":{"event":"user.signup","userId":"usr_999"}}'

# 3. Non-blocking check (10s downstream delay still returns 202 immediately)
time curl -s -X POST "$BASE/api/webhooks/dispatch" \
  -H "Content-Type: application/json" \
  -d '{"destinationUrl":"'"$BASE"'/api/mock-receiver?delay=10000","eventId":"evt_slow","payload":{"event":"slow.test"}}'

# 4. Retry recovery (fails twice with 500, succeeds on attempt 3)
curl -s -X POST "$BASE/api/webhooks/dispatch" \
  -H "Content-Type: application/json" \
  -d '{"destinationUrl":"'"$BASE"'/api/mock-receiver?failFirst=2","eventId":"evt_flaky","payload":{"event":"retry.test"}}'

# 5. Retry exhaustion (always 500 -> 4 attempts spaced by 2s, 4s, 8s -> failed)
curl -s -X POST "$BASE/api/webhooks/dispatch" \
  -H "Content-Type: application/json" \
  -d '{"destinationUrl":"'"$BASE"'/api/mock-receiver?status=500","eventId":"evt_fail_500","payload":{"event":"exhaust.test"}}'

# 6. Permanent client error (404 -> 1 attempt, no retries -> failed)
curl -s -X POST "$BASE/api/webhooks/dispatch" \
  -H "Content-Type: application/json" \
  -d '{"destinationUrl":"'"$BASE"'/api/mock-receiver?status=404","eventId":"evt_fail_404","payload":{"event":"perm.test"}}'

# 7. Inspect job state and delivery attempt history
curl -s "$BASE/api/webhooks/jobs/<jobId>"
```

You can also run the automated acceptance script against the live URL:

```bash
bash scripts/e2e.sh https://webhook-dispatcher-o6ci.onrender.com
```

> **Note on the built-in mock receiver:** `/api/mock-receiver` shares the deployment's hostname, so concurrent test dispatches targeting it share a single per-domain token bucket (`capacity=5`, `refill=2/s`) and in-flight cap (`3`). Large bursts against the mock receiver will naturally complete in waves.

---

## API Reference

| Method & Path | Description |
| --- | --- |
| `POST /api/webhooks/dispatch` | Validates `{ destinationUrl, eventId, payload }` (Zod + synchronous SSRF checks), inserts the job into PostgreSQL, and returns `202 Accepted` with `{ "status": "queued", "jobId": "<uuid>" }`. Returns `400` on invalid input and `503` if the database is unreachable. Repeated `eventId` values create separate jobs and are forwarded via `Idempotency-Key` and `X-Event-Id` headers for receiver-side deduplication. |
| `GET /api/webhooks/jobs/:jobId` | Returns current job state (`status`, `attemptCount`, `maxAttempts`, `nextRunAt`) and ordered `attempts[]` from `delivery_logs`. Redacts destination query strings and omits payloads. |
| `POST /api/mock-receiver` | Verification endpoint supporting `?delay=<ms>`, `?status=<code>`, and stateless `?failFirst=<n>` (reads the `X-Attempt` header sent by the dispatcher). |
| `GET /health` | Executes `SELECT 1` against PostgreSQL and returns `200 { "ok": true }` or `503`. |

---

## System Diagrams

### Data Flow Diagram (DFD)

```mermaid
flowchart LR
    Client["Client / Producer"]
    API["Express API (Zod + Sync SSRF Guard)"]
    DB[("PostgreSQL (webhook_jobs, delivery_logs)")]
    Dispatcher["WebhookDispatcher (Poll Loop + Lease Reaper)"]
    Limiter["DomainRateLimiter (Token Bucket + Max In-Flight)"]
    Delivery["DeliveryClient (undici + DNS SSRF Guard)"]
    Target["Target Webhook Endpoint"]

    Client -->|"POST /api/webhooks/dispatch"| API
    API -->|"202 Accepted (jobId)"| Client
    API -->|"INSERT queued job"| DB
    API -.->|"wake()"| Dispatcher

    Client -->|"GET /api/webhooks/jobs/:jobId"| API
    API -->|"SELECT job + attempts"| DB

    Dispatcher <-->|"Claim (SKIP LOCKED), Reserve, Complete / Defer, Reap"| DB
    Dispatcher <-->|"tryAcquire / release / saturatedDomains"| Limiter
    Dispatcher -->|"send(job, attempt, signal)"| Delivery
    Delivery -->|"POST payload + Idempotency-Key / X-Attempt"| Target
    Target -->|"HTTP status / error"| Delivery
```

### Entity-Relationship Diagram (ER)

```mermaid
erDiagram
    webhook_jobs ||--o{ delivery_logs : "logs attempts (ON DELETE CASCADE)"

    webhook_jobs {
        uuid id PK "gen_random_uuid()"
        text event_id "NOT NULL"
        text destination_url "NOT NULL"
        text domain "NOT NULL (normalized host)"
        jsonb payload "NOT NULL"
        text status "queued | processing | retrying | success | failed"
        int attempt_count "DEFAULT 0 (>= 0)"
        timestamptz next_run_at "DEFAULT NOW()"
        timestamptz locked_at "nullable"
        uuid lock_id "nullable (fencing token)"
        timestamptz created_at "DEFAULT NOW()"
        timestamptz updated_at "DEFAULT NOW()"
    }

    delivery_logs {
        uuid id PK "gen_random_uuid()"
        uuid job_id FK "REFERENCES webhook_jobs(id)"
        int attempt_number "UNIQUE with job_id"
        text status "in_progress | success | retrying | failed | interrupted"
        int response_code "nullable"
        text error_message "nullable (truncated <= 500 chars)"
        timestamptz started_at "DEFAULT NOW()"
        timestamptz completed_at "nullable"
        int duration_ms "nullable"
    }
```

### Job Lifecycle & Retry State Machine

```mermaid
stateDiagram-v2
    [*] --> queued : POST /api/webhooks/dispatch

    queued --> processing : claimDueJobs (SKIP LOCKED + lock_id)
    retrying --> processing : next_run_at <= NOW() & domain ready

    processing --> queued : deferJob (rate limited, attempt_count = 0)
    processing --> retrying : deferJob (rate limited, attempt_count > 0)

    processing --> success : 2xx HTTP response
    processing --> retrying : 5xx / 429 / timeout / network / shutdown (attempt < 4, +2s/4s/8s)
    processing --> retrying : reaper expired lease (attempt < 4)

    processing --> failed : 3xx / other 4xx / SSRF blocked
    processing --> failed : retryable or expired lease at attempt 4

    success --> [*]
    failed --> [*]
```

### Delivery & Fencing Sequence

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant A as Express API
    participant P as PostgreSQL
    participant W as WebhookDispatcher
    participant R as DomainRateLimiter
    participant D as DeliveryClient (undici)
    participant T as Target Server

    C->>A: POST /api/webhooks/dispatch
    A->>A: Validate body (Zod) + URL literal/IP (Sync SSRF)
    A->>P: INSERT INTO webhook_jobs (status='queued')
    A-->>W: wake()
    A-->>C: 202 Accepted { status: "queued", jobId }

    W->>R: saturatedDomains()
    W->>P: claimDueJobs (FOR UPDATE SKIP LOCKED, fresh lock_id)
    W->>R: tryAcquire(domain)
    alt Rate limit or in-flight cap reached
        W->>P: deferJob(waitMs) WHERE lock_id matches
    else Permitted
        W->>P: reserveAttempt (attempt_count + 1, INSERT 'in_progress')
        W->>D: send(job, attemptNumber, shutdownSignal)
        D->>D: DNS lookup + net.BlockList check (SSRF Layer 2)
        D->>T: POST payload (redirect='manual', timeout 15s)
        T-->>D: Response / Timeout / Error
        D-->>W: DeliveryOutcome
        W->>R: release(domain)
        W->>W: policy.decide() -> backoffMs(2s, 4s, 8s)
        W->>P: completeAttempt WHERE id=$1 AND lock_id=$2 AND status='processing'
    end
```

---

## Architecture & Design Decisions

### 1. Non-Blocking Ingestion & Background Execution

* **PostgreSQL as the durable queue:** Render's Free tier does not provide a separate free background worker service, and free managed Redis/Valkey is volatile (in-memory only). Storing jobs in PostgreSQL eliminates dual-write gaps—committing the `INSERT` atomically enqueues the job before returning `202 Accepted`.
* **In-process yet decoupled (`RUN_MODE`):** Under `RUN_MODE=all` (default), the Express API, polling worker loop, and lease reaper run in a single Node.js process. Setting `RUN_MODE=api` or `RUN_MODE=worker` splits them into separate processes with zero queue-logic changes.
* **Atomic claiming without contention:** The worker claims due jobs in bounded batches (`MAX_CONCURRENCY`, `CLAIM_BATCH`) using a single `UPDATE ... FROM (SELECT ... FOR UPDATE SKIP LOCKED)` CTE, releasing the DB connection before starting any outbound HTTP I/O.
* **Scheduled retries (no sleeping):** Failed attempts schedule `next_run_at` in the future rather than blocking worker slots with `setTimeout`.

### 2. State Persistence & Delivery Logging

Two tables separate queue scheduling from append-only audit history:

* **`webhook_jobs`:** Tracks `status` (`queued | processing | retrying | success | failed`), `attempt_count` (`0..4`), `next_run_at`, and lease fields (`locked_at`, `lock_id`). Partial indexes on due jobs and active leases keep polling queries fast.
* **`delivery_logs`:** Stores one row per reserved attempt (`attempt_number`, `status`: `in_progress | success | retrying | failed | interrupted`, `response_code`, truncated `error_message`, `started_at`, `completed_at`, `duration_ms`) with a `UNIQUE (job_id, attempt_number)` constraint.

### 3. Error Handling & Exponential Backoff

* **Outcome classification:**
  * `2xx` -> terminal `success`
  * `5xx`, `429`, request timeouts, and transient network errors (DNS/refused/reset) -> `retryable`
  * Other `4xx`, `3xx` (`redirect: 'manual'`), and SSRF-blocked destinations -> permanent `failed` (no retries)
* **Backoff schedule:** Pure function `backoffMs(attemptsMade) = RETRY_BASE_DELAY_MS * 2^attemptsMade`, producing delays of **2s, 4s, and 8s** after attempts 1, 2, and 3, and marking the job `failed` after attempt 4 (1 initial delivery + 3 retries).
* **Default timeout (`15000 ms`):** Set comfortably above 10 seconds so slow downstream receivers (10s delay) succeed in the background while truly hung targets time out and trigger retries.

### 4. Reliability, Fencing & Delivery Semantics

* **At-least-once delivery:** If a worker crashes after the receiver processes a request but before the DB result commits, the job will be retried. The dispatcher attaches `Idempotency-Key`, `X-Event-Id`, `X-Job-Id`, and `X-Attempt` headers so cooperating receivers can deduplicate.
* **Conservative attempt reservation:** Before calling `fetch`, the worker atomically increments `attempt_count` (guarded by `attempt_count < MAX_ATTEMPTS`) and inserts an `in_progress` row in `delivery_logs`. Even in a crash loop, a job can never exceed 4 attempts.
* **Lease reaper & fencing tokens:** Every claim stamps a fresh UUID `lock_id` and `locked_at`. Completion and deferral writes require `WHERE id = $1 AND lock_id = $2 AND status = 'processing'`, so a slow stale worker cannot overwrite a recovered job. A periodic reaper recovers expired leases (`DELIVERY_TIMEOUT_MS + LEASE_GRACE_MS`), marks unresolved attempts `interrupted`, and reschedules or fails the job per the cap.
* **Graceful shutdown (`SIGTERM`):** Stops claiming, waits up to `SHUTDOWN_GRACE_MS` for in-flight deliveries to finish naturally, then aborts remaining requests via `AbortSignal.any([timeoutSignal, shutdownSignal])` so each job writes its own fenced `interrupted` result.

### 5. Per-Domain Rate Limiting & Anti-Starvation

* **Token bucket + in-flight cap:** Keyed by normalized hostname (`new URL(url).hostname`, lowercased, trailing dots and ports stripped). The token bucket caps request start rate (`capacity=5`, `refill=2/sec`), while `MAX_IN_FLIGHT_PER_DOMAIN=3` prevents overlapping bursts against slow receivers and stops one host from monopolizing global worker slots.
* **No head-of-line blocking or retry penalties:** Saturated domains are excluded from the claim query (`domain <> ALL($2::text[])`) so other domains continue flowing without DB churn. Any batch overflow is deferred by updating `next_run_at` without incrementing `attempt_count` or creating a `delivery_logs` row.

### 6. SSRF Protection

* **Layer 1 (ingestion, synchronous):** Validates `http:`/`https:`, rejects embedded credentials, `localhost`/`*.localhost`, and private/link-local/metadata IP literals without performing DNS on the request path.
* **Layer 2 (connect time, authoritative):** Uses a custom `undici` `Agent` `connect.lookup` hook that resolves DNS, validates every returned IP (including IPv4-mapped IPv6) against `net.BlockList`, and connects only to validated addresses—closing DNS rebinding windows. Redirects are disabled (`redirect: 'manual'`).

---

## Configuration

All variables are validated at startup with Zod (see `.env.example`):

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | *(required)* | PostgreSQL connection string |
| `DATABASE_SSL` | `false` | Enable TLS (`rejectUnauthorized: false`) for external managed Postgres |
| `PORT` | `3000` | HTTP listen port |
| `RUN_MODE` | `all` | `all`, `api`, or `worker` |
| `MAX_CONCURRENCY` | `10` | Global concurrent outbound deliveries |
| `CLAIM_BATCH` | `10` | Max jobs claimed per poll tick |
| `POLL_INTERVAL_MS` | `500` | Idle polling interval |
| `DELIVERY_TIMEOUT_MS` | `15000` | Per-attempt outbound HTTP timeout |
| `MAX_ATTEMPTS` | `4` | Total attempts (1 initial + 3 retries) |
| `RETRY_BASE_DELAY_MS` | `1000` | Base multiplier for `2s / 4s / 8s` backoff |
| `LEASE_GRACE_MS` | `30000` | Extra lease buffer above `DELIVERY_TIMEOUT_MS` |
| `RATE_LIMIT_CAPACITY` | `5` | Token bucket burst per domain |
| `RATE_LIMIT_REFILL_PER_SEC` | `2` | Token refill rate per domain |
| `MAX_IN_FLIGHT_PER_DOMAIN` | `3` | Max simultaneous requests per domain |

---

## Trade-Offs & Scaling Path

* **In-memory rate limiter:** Accurate for a single worker process (`RUN_MODE=all` or one `RUN_MODE=worker`). Scaling horizontally to multiple workers requires moving token buckets and in-flight counters to shared atomic state (e.g., Redis Lua scripts).
* **Queue throughput:** PostgreSQL polling with `SKIP LOCKED` comfortably handles moderate workloads and zero-cost hosting. At high throughput, replace polling with a dedicated broker (BullMQ/Redis, SQS, or RabbitMQ) using a transactional outbox while keeping PostgreSQL for the delivery audit trail.
* **Schema management:** `src/db/schema.sql` uses `CREATE TABLE IF NOT EXISTS` on boot for simplicity; production evolution would adopt versioned migrations.

---

## Running Locally & Tests

```bash
# 1. Install dependencies
npm ci

# 2. Configure environment
cp .env.example .env
# Edit .env with your local PostgreSQL DATABASE_URL

# 3. Build & run
npm run build
npm start

# 4. Run tests
npm run test:unit        # Pure logic (no DB required)
npm run test:integration # Full DB + worker + HTTP + crash/SSRF scenarios
npm test                 # Full suite
```
