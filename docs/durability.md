# Durability guarantees

## Guaranteed by ForgeFlow

- Run creation and its initial dispatch intent commit atomically in PostgreSQL.
- A reconciliation scan recreates dispatch intents for stale `pending/running` runs after queue loss.
- Queue delivery is at least once; duplicate deliveries are expected and safe.
- Only one live orchestration worker can hold a run lease.
- Interrupted nodes return to `pending` after lease recovery.
- A committed tool-call result is reused for the same durable key.
- Forking from a checkpoint never re-executes completed ancestors.

## Requires cooperation from external systems

ForgeFlow cannot create mathematical exactly-once behavior across an arbitrary remote API and PostgreSQL without a shared transaction. For effectively-once side effects, the remote tool must accept and persist the supplied idempotency key. MCP calls receive it in the `Idempotency-Key` header and may also receive it through a configured tool argument.

## Failure cases to test in deployment

1. Kill an orchestration worker while a model call is active.
2. Kill it after a tool accepts a request but before the ledger commit.
3. Restart the API after PostgreSQL commit but before Redis publication.
4. Flush Redis and republish pending outbox records.
5. Deliver two messages for the same run to separate workers.
