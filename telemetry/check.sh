#!/bin/bash
# Run only in an empty, disposable Compose project.
set -euo pipefail
dc() { docker compose -f docker-compose.yml -f compose.telemetry.yml "$@"; }
sql() { dc exec -T postgres psql -v ON_ERROR_STOP=1 -U forgeflow -Atc "$1"; }
dc up --build -d --wait postgres redis publisher
sql "INSERT INTO workflow_runs VALUES ('00000000-0000-0000-0000-000000000001','test','1','pending','{}','{}',now(),now());
INSERT INTO trace_events(run_id,event,occurred_at)
SELECT '00000000-0000-0000-0000-000000000001','test',now() FROM generate_series(1,40);"
stream=forgeflow:trace:v1
redis_cli() { dc exec -T redis redis-cli "$@"; }
for i in {1..30}; do
  if [[ $(redis_cli XLEN "$stream") == 40 ]]; then break; fi
  sleep 1
done
test "$(redis_cli XLEN "$stream")" = 40
# Abandon one delivery before starting real consumers, then duplicate another.
redis_cli XREADGROUP GROUP archive crashed COUNT 1 STREAMS "$stream" '>'
redis_cli XADD "$stream" '*' id 2
dc up -d --build --scale exporter=2 exporter
for i in {1..75}; do
  if [[ $(sql 'SELECT count(*) FROM trace_archive') == 40 && $(redis_cli XLEN "$stream") == 0 ]]; then
    test "$(sql 'SELECT count(*) FROM trace_dispatch WHERE completed')" = 40
    exit 0
  fi
  sleep 1
done
dc logs exporter publisher
exit 1
