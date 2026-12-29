"""Export trace metadata only. Delivery is at least once."""
import json
import os
import socket
import time

import psycopg
import redis
from prometheus_client import Counter, Histogram, start_http_server

STREAM = "forgeflow:trace:v1"
GROUP = "archive"
DONE = Counter("trace_exports", "Committed trace metadata rows")
RECLAIM = Counter("trace_reclaimed", "Pending messages recovered")
LATENCY = Histogram("trace_export_seconds", "Archive transaction duration")


def publish(db, queue):
    with db.transaction():
        rows = db.execute("""
            SELECT t.id FROM trace_events t
            LEFT JOIN trace_dispatch d ON d.id=t.id
            WHERE d.id IS NULL OR (d.completed IS FALSE
                AND d.sent < now() - interval '2 minutes')
            ORDER BY t.id LIMIT 100 FOR UPDATE OF t SKIP LOCKED
        """).fetchall()
        for (key,) in rows:
            queue.xadd(STREAM, {"id": str(key)})
            db.execute("""INSERT INTO trace_dispatch(id) VALUES (%s)
                        ON CONFLICT(id) DO UPDATE SET sent=now()""", (key,))
    return len(rows)


@LATENCY.time()
def archive(db, queue, message, fields, s3, bucket):
    key = int(fields["id"])
    with db.transaction():
        # Wait for the publisher to commit before taking a new read snapshot.
        db.execute("SELECT id FROM trace_events WHERE id=%s FOR KEY SHARE", (key,))
        row = db.execute("""
            SELECT t.id,t.run_id,t.event,t.occurred_at
            FROM trace_events t JOIN trace_dispatch d ON t.id=d.id
            WHERE t.id=%s AND NOT d.completed FOR UPDATE OF d
        """, (key,)).fetchone()
        if row:
            payload = dict(zip(("id", "run", "event", "time"), row))
            body = json.dumps(payload, default=str)
            if bucket:
                s3.put_object(Bucket=bucket, Key=f"trace/{row[1]}/{key}.json",
                              Body=body.encode(), ContentType="application/json",
                              ServerSideEncryption="AES256")
            db.execute("INSERT INTO trace_archive VALUES (%s,%s::jsonb) ON CONFLICT DO NOTHING",
                       (key, body))
            db.execute("UPDATE trace_dispatch SET completed=true WHERE id=%s", (key,))
    if row:
        DONE.inc()
    with queue.pipeline() as pipe:
        pipe.xack(STREAM, GROUP, message)
        pipe.xdel(STREAM, message)
        pipe.execute()


def main():
    db = psycopg.connect(os.environ["DATABASE_URL"], autocommit=True)
    queue = redis.Redis.from_url(os.environ["REDIS_URL"], decode_responses=True)
    name = socket.gethostname()
    bucket = os.getenv("TRACE_BUCKET")
    s3 = None
    if bucket:
        import boto3
        s3 = boto3.client("s3")
    with db.transaction():
        db.execute("SELECT pg_advisory_xact_lock(774310)")
        db.execute("""CREATE TABLE IF NOT EXISTS trace_dispatch(
            id bigint PRIMARY KEY REFERENCES trace_events ON DELETE CASCADE,
            sent timestamptz DEFAULT now(), completed boolean DEFAULT false)""")
        db.execute("""CREATE TABLE IF NOT EXISTS trace_archive(
            id bigint PRIMARY KEY REFERENCES trace_events ON DELETE CASCADE,
            payload jsonb NOT NULL)""")
    try:
        queue.xgroup_create(STREAM, GROUP, id="0", mkstream=True)
    except redis.ResponseError as exc:
        if "BUSYGROUP" not in str(exc):
            raise
    start_http_server(9100)
    cursor = "0-0"
    while True:
        if os.getenv("ROLE") == "publisher":
            if queue.xlen(STREAM) >= 10000 or not publish(db, queue):
                time.sleep(0.5)
            continue
        cursor, batch, *_ = queue.xautoclaim(STREAM, GROUP, name, 30000, cursor, count=25)
        RECLAIM.inc(len(batch))
        if not batch:
            for _, batch in queue.xreadgroup(GROUP, name, {STREAM: ">"}, count=25, block=1000):
                break
        for message, fields in batch:
            archive(db, queue, message, fields, s3, bucket)


if __name__ == "__main__":
    main()
