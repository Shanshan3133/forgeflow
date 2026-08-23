# Architecture

ForgeFlow separates orchestration from execution so a workflow can survive model and tool failures.

```mermaid
flowchart LR
    Client --> API[TypeScript control plane]
    API --> PG[(PostgreSQL checkpoints)]
    API --> Outbox[(Transactional outbox)]
    Outbox --> Redis[(Redis Streams)]
    Redis --> Orchestrator[Leased orchestration worker]
    Orchestrator --> PG
    Orchestrator --> Worker[Python agent worker]
    Worker --> Model[Responses API / mock provider]
    Worker --> Runner[Sandbox runner]
    Runner -. no outbound network .-> X[Isolated network]
```

## Execution model

1. A versioned workflow definition is validated for missing dependencies and cycles.
2. A run snapshot and resume-request outbox event commit in one PostgreSQL transaction.
3. An outbox publisher sends at-least-once messages to a Redis consumer group.
4. A worker acquires and heartbeats a PostgreSQL run lease before orchestration.
5. All dependency-satisfied nodes in a frontier execute concurrently.
6. State is checkpointed before and after every attempt.
7. Retry delay uses exponential backoff from the node policy.
8. Approval nodes transition the run to `waiting_approval`; approval writes a new outbox event.
9. Every transition appends an immutable trace event.

Redis is deliberately not the source of truth. Duplicate delivery is safe. A reconciliation scan regenerates resume events for stale `pending/running` rows, so Redis loss does not erase workflow state. A worker that finds an interrupted `running` node resets it to `pending` and continues from the last durable checkpoint.

## Side effects

Tool calls enter a PostgreSQL ledger before execution. The ledger key is stable across retries, and the same key is forwarded to the external tool. A committed result is reused instead of executed again. If a process dies after the external side effect but before committing locally, ForgeFlow retries with the same key; the external system must honor that key for effectively-once behavior.

## Time travel

A fork creates a child run with `parentRunId` and `forkedFromNodeId`. The selected completed checkpoint and its ancestors are copied as immutable results. Descendants are reset to pending, so side effects before the checkpoint are not replayed.

## State invariants

- Workflow definitions are immutable by `(name, version)` from a run's perspective.
- A node executes only after all dependencies are completed.
- Terminal runs are idempotent when resumed.
- Approval can only be applied to a node in `waiting_approval`.
- Attempts never exceed the configured maximum.
- Only the current lease owner may commit a tool-call result.
- Completed tool-call ledger entries are immutable and reusable.
