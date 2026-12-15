#!/usr/bin/env bash
set -euo pipefail

BASE="${1:-http://localhost:3000}"

json_field() {
  node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); const v = d['$1']; console.log(v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : v);"
}

wait_terminal() {
  local job_id="$1"
  local max_wait="${2:-45}"
  local elapsed=0
  while [ "$elapsed" -lt "$max_wait" ]; do
    local body
    body="$(curl -fsS "$BASE/api/webhooks/jobs/$job_id")"
    local status
    status="$(echo "$body" | json_field status)"
    if [ "$status" = "success" ] || [ "$status" = "failed" ]; then
      echo "$body"
      return 0
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
  echo "Timed out waiting for job $job_id" >&2
  return 1
}

echo "1) Checking /health..."
curl -fsS "$BASE/health"
echo ""

echo "2) Happy path -> 200..."
resp="$(curl -fsS -X POST "$BASE/api/webhooks/dispatch" \
  -H "Content-Type: application/json" \
  -d "{\"destinationUrl\":\"$BASE/api/mock-receiver\",\"eventId\":\"e2e_ok\",\"payload\":{\"event\":\"user.signup\",\"userId\":\"usr_1\"}}")"
job_id="$(echo "$resp" | json_field jobId)"
echo "   queued jobId=$job_id"
result="$(wait_terminal "$job_id" 20)"
echo "   status=$(echo "$result" | json_field status) attempts=$(echo "$result" | json_field attemptCount)"

echo "3) Slow receiver (10s delay) -> instant 202..."
start_ms="$(node -e 'console.log(Date.now())')"
resp="$(curl -fsS -X POST "$BASE/api/webhooks/dispatch" \
  -H "Content-Type: application/json" \
  -d "{\"destinationUrl\":\"$BASE/api/mock-receiver?delay=10000\",\"eventId\":\"e2e_slow\",\"payload\":{\"slow\":true}}")"
end_ms="$(node -e 'console.log(Date.now())')"
job_id="$(echo "$resp" | json_field jobId)"
echo "   202 returned in $((end_ms - start_ms))ms (jobId=$job_id)"
result="$(wait_terminal "$job_id" 25)"
echo "   status=$(echo "$result" | json_field status) attempts=$(echo "$result" | json_field attemptCount)"

echo "4) Flaky receiver (failFirst=2) -> retrying, retrying, success..."
resp="$(curl -fsS -X POST "$BASE/api/webhooks/dispatch" \
  -H "Content-Type: application/json" \
  -d "{\"destinationUrl\":\"$BASE/api/mock-receiver?failFirst=2\",\"eventId\":\"e2e_flaky\",\"payload\":{\"flaky\":true}}")"
job_id="$(echo "$resp" | json_field jobId)"
result="$(wait_terminal "$job_id" 30)"
echo "   status=$(echo "$result" | json_field status) attempts=$(echo "$result" | json_field attemptCount)"

echo "5) Always 500 -> 4 attempts then failed..."
resp="$(curl -fsS -X POST "$BASE/api/webhooks/dispatch" \
  -H "Content-Type: application/json" \
  -d "{\"destinationUrl\":\"$BASE/api/mock-receiver?status=500\",\"eventId\":\"e2e_500\",\"payload\":{\"fail\":true}}")"
job_id="$(echo "$resp" | json_field jobId)"
result="$(wait_terminal "$job_id" 35)"
echo "   status=$(echo "$result" | json_field status) attempts=$(echo "$result" | json_field attemptCount)"

echo "6) Permanent 404 -> 1 attempt then failed..."
resp="$(curl -fsS -X POST "$BASE/api/webhooks/dispatch" \
  -H "Content-Type: application/json" \
  -d "{\"destinationUrl\":\"$BASE/api/mock-receiver?status=404\",\"eventId\":\"e2e_404\",\"payload\":{\"missing\":true}}")"
job_id="$(echo "$resp" | json_field jobId)"
result="$(wait_terminal "$job_id" 15)"
echo "   status=$(echo "$result" | json_field status) attempts=$(echo "$result" | json_field attemptCount)"

echo "All E2E checks completed."
