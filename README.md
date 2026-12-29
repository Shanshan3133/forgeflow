# ForgeFlow

A durable execution runtime for AI agents—without stitching an agent framework to a workflow engine.

ForgeFlow executes versioned DAGs across specialized agents and tools, checkpoints every transition, retries transient failures, pauses for human approval, and records latency and token usage. It runs without an API key in deterministic mock mode and can switch to the OpenAI Responses API through configuration.

## What works today

- DAG validation, dependency scheduling, and concurrent frontier execution
- Transactional PostgreSQL checkpoints and outbox-based Redis Streams dispatch
- Independent orchestration workers with leases, heartbeats, stale-message reclaim, and crash recovery
- Exponential-backoff retries and resumable human approval gates
- Versioned workflows and prompt identifiers
- Model-provider boundary with mock and OpenAI Responses implementations
- Run/node trace events, latency, token counts, and cost-field plumbing
- Effectively-once tool calls through a durable ledger and stable idempotency keys
- Checkpoint forks for time-travel debugging without replaying prior side effects
- MCP Streamable HTTP tool calls with session handling, SSRF controls, and audit events
- Network-isolated Python sandbox runner with resource limits
- Executable regression-eval cases and TypeScript/Python tests
- Docker Compose environment and GitHub Actions CI

## Architecture

```mermaid
flowchart TD
  UI[Client / future visual editor] --> API[Fastify control plane]
  API --> DB[(PostgreSQL + outbox)]
  API --> Redis[(Redis Streams)]
  Redis --> OW[Orchestration worker]
  OW --> DB
  OW --> AW[Python agent worker]
  AW --> OAI[Model provider]
  AW --> SR[Isolated sandbox runner]
  SR -. blocked .-> Internet((Internet))
```

See [the architecture notes](docs/architecture.md) and [security model](docs/security.md) for design decisions and honest limitations.

## Quick start

Requirements: Docker with Compose.

```bash
cp .env.example .env
docker compose up --build
```

Mock mode is the default. To use the OpenAI provider, set `WORKER_MODE=openai` and `OPENAI_API_KEY` in `.env`. The integration uses the Responses API and `store=false`; model identifiers remain workflow configuration rather than being hard-coded globally.

Register the example:

```bash
curl -X POST http://localhost:8080/v1/workflows \
  -H "content-type: application/json" \
  --data @examples/research-publish.json
```

Start a run:

```bash
curl -X POST http://localhost:8080/v1/runs \
  -H "content-type: application/json" \
  -d '{"workflow":"research-publish","input":{"topic":"Durable AI agent execution"}}'
```

The API returns a pending run while an orchestration worker executes it. The example eventually pauses at `editorial_approval`. Copy the run ID and resume it:

```bash
curl -X POST http://localhost:8080/v1/runs/RUN_ID/nodes/editorial_approval/approve \
  -H "content-type: application/json" \
  -d '{"actor":"maintainer@example.com","comment":"Approved"}'
```

Inspect traces:

```bash
curl http://localhost:8080/v1/runs/RUN_ID/traces
```

Fork from a completed checkpoint, optionally changing the input or workflow version:

```bash
curl -X POST http://localhost:8080/v1/runs/RUN_ID/fork \
  -H "content-type: application/json" \
  -d '{"checkpointNodeId":"synthesize","input":{"topic":"Revised question"}}'
```

The fork reuses the checkpoint and all completed ancestors. Descendants execute as a new run. This prevents already-committed tool calls from being repeated during debugging.

## MCP tools

Use a tool node with `tool: "mcp"`, an HTTPS `endpoint`, and the MCP tool `name`. ForgeFlow negotiates an MCP session and sends the durable key through `Idempotency-Key`. If the server expects the key as a tool argument, configure `idempotencyArgument`.

Authentication values are read from the worker environment through `authorizationEnv`; secrets do not belong in workflow definitions. Set `MCP_ALLOWED_HOSTS` to an explicit comma-separated allowlist. Plain HTTP is disabled unless `MCP_ALLOW_INSECURE_HTTP=true`, which is intended only for local development.

Run regression evals against the live stack:

```bash
pnpm eval
```

## Local development

```bash
pnpm install
pnpm typecheck
pnpm test

cd apps/agent-worker
python -m venv .venv
.venv/Scripts/pip install -e ".[dev]"  # Windows
.venv/Scripts/pytest
```

## API

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/v1/workflows` | Validate and register a versioned DAG |
| `POST` | `/v1/runs` | Start a workflow run |
| `GET` | `/v1/runs/:id` | Read the durable checkpoint |
| `GET` | `/v1/runs/:id/traces` | Read ordered execution events |
| `POST` | `/v1/runs/:id/fork` | Fork from a completed checkpoint |
| `POST` | `/v1/runs/:id/nodes/:nodeId/approve` | Approve and resume |
| `POST` | `/v1/runs/:id/nodes/:nodeId/reject` | Reject and terminate |

Interactive worker documentation is available at `http://localhost:8090/docs` when its port is exposed for local debugging.

## Roadmap

- [x] Redis Streams dispatcher with worker leases and crash recovery
- [x] Tool-call ledger, idempotency keys, and distributed run leases
- [x] Checkpoint fork/time-travel foundation
- [x] MCP Streamable HTTP tool adapter
- [ ] OpenTelemetry export and Grafana dashboards
- [ ] Web workflow editor and live run timeline
- [ ] Prompt registry with promotion and rollback
- [ ] LLM-as-judge plus dataset-based eval runner
- [ ] Firecracker/gVisor sandbox adapter
- [ ] Kubernetes Helm chart, autoscaling, and chaos tests

## Why this repository is interesting

The hard part of agent software is not producing one model response. It is making long-running, side-effecting work observable, recoverable, testable, and safe. ForgeFlow keeps those concerns in explicit interfaces so each can evolve independently.

## Experiments

[Distributed trace export and recovery](telemetry/README.md)
