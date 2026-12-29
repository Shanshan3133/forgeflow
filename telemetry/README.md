# Distributed trace export

Use an empty local mock deployment with the root .env.example copied to .env.

    docker compose -f docker-compose.yml -f compose.telemetry.yml up --build --scale exporter=2

Register examples/research-publish.json as in the root quick start. Run
`k6 run telemetry/load.js` on the host. This creates real mock runs that pause for approval.
The thresholds measure API acceptance, not completion. In Grafana (localhost:3001),
open Explore → Trace and graph:

    sum(rate(trace_exports_total[1m]))
    sum(increase(trace_reclaimed_total[5m]))
    histogram_quantile(0.99,sum by(le)(rate(trace_export_seconds_bucket[5m])))

One publisher polls trace_events, including existing history. A dedicated Redis
stream carries only IDs. Replicas reclaim pending deliveries after 30 seconds.
Postgres locks and unique IDs guard archive commits before ACK. Unfinished rows
are republished after two minutes. Use one consumer group only (ACK deletes entries).
The polling join needs profiling for long histories. Permanent errors require
operator intervention. Postgres cascades deletes, S3 retains objects separately.

S3 is off by default. Set TRACE_BUCKET and AWS_DEFAULT_REGION before startup
on a host with an AWS workload role allowing PutObject under trace/.
Only ID, run UUID, event label and timestamp leave the DB. Retries overwrite
the same key and may create versions. Enabling S3 later skips completed rows.

CI runs bash telemetry/check.sh in a fresh project with empty volumes.
It seeds 40 events, abandons a delivery and injects a duplicate. Never run
that fixture against a live database.
