import { Pool } from "pg";
import type {
  NodeExecutionResult,
  OutboxEvent,
  ToolCallDecision,
  TraceEvent,
  WorkflowDefinition,
  WorkflowRun,
} from "./domain.js";
import type { WorkflowStore } from "./store.js";

export class PostgresWorkflowStore implements WorkflowStore {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString, max: 10 });
  }

  async saveWorkflow(workflow: WorkflowDefinition): Promise<void> {
    const inserted = await this.pool.query(
      `INSERT INTO workflow_definitions (name, version, definition)
       VALUES ($1, $2, $3)
       ON CONFLICT (name, version) DO NOTHING
       RETURNING name`,
      [workflow.name, workflow.version, workflow],
    );
    if (inserted.rowCount === 0) {
      const identical = await this.pool.query(
        `SELECT 1 FROM workflow_definitions
         WHERE name = $1 AND version = $2 AND definition = $3::jsonb`,
        [workflow.name, workflow.version, workflow],
      );
      if (identical.rowCount !== 1) {
        throw new Error(`Workflow version is immutable: ${workflow.name}:${workflow.version}`);
      }
    }
  }

  async getWorkflow(name: string, version?: string): Promise<WorkflowDefinition | undefined> {
    const result = version
      ? await this.pool.query(
          `SELECT definition FROM workflow_definitions WHERE name = $1 AND version = $2`,
          [name, version],
        )
      : await this.pool.query(
          `SELECT definition FROM workflow_definitions WHERE name = $1 ORDER BY created_at DESC LIMIT 1`,
          [name],
        );
    return result.rows[0]?.definition as WorkflowDefinition | undefined;
  }

  async createRun(run: WorkflowRun): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO workflow_runs
         (id, workflow_name, workflow_version, status, input, state, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          run.id,
          run.workflowName,
          run.workflowVersion,
          run.status,
          run.input,
          run,
          run.createdAt,
          run.updatedAt,
        ],
      );
      await client.query(
        `INSERT INTO outbox_events (run_id, event_type) VALUES ($1, 'run.resume_requested')`,
        [run.id],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getRun(id: string): Promise<WorkflowRun | undefined> {
    const result = await this.pool.query(`SELECT state FROM workflow_runs WHERE id = $1`, [id]);
    return result.rows[0]?.state as WorkflowRun | undefined;
  }

  async saveRun(run: WorkflowRun): Promise<void> {
    run.updatedAt = new Date().toISOString();
    await this.pool.query(
      `UPDATE workflow_runs SET status = $2, state = $3, updated_at = $4 WHERE id = $1`,
      [run.id, run.status, run, run.updatedAt],
    );
  }

  async appendTrace(event: TraceEvent): Promise<void> {
    await this.pool.query(
      `INSERT INTO trace_events (run_id, node_id, event, occurred_at, attributes)
       VALUES ($1, $2, $3, $4, $5)`,
      [event.runId, event.nodeId ?? null, event.event, event.timestamp, event.attributes ?? {}],
    );
  }

  async getTraces(runId: string): Promise<TraceEvent[]> {
    const result = await this.pool.query(
      `SELECT run_id, node_id, event, occurred_at, attributes
       FROM trace_events WHERE run_id = $1 ORDER BY occurred_at ASC`,
      [runId],
    );
    return result.rows.map((row) => ({
      runId: row.run_id as string,
      ...(row.node_id ? { nodeId: row.node_id as string } : {}),
      event: row.event as string,
      timestamp: new Date(row.occurred_at as string).toISOString(),
      attributes: row.attributes as Record<string, unknown>,
    }));
  }

  async requestRunResume(runId: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO outbox_events (run_id, event_type) VALUES ($1, 'run.resume_requested')`,
      [runId],
    );
  }

  async claimOutbox(limit: number): Promise<OutboxEvent[]> {
    const result = await this.pool.query(
      `SELECT id, run_id, event_type, created_at
       FROM outbox_events
       WHERE published_at IS NULL
       ORDER BY created_at ASC
       LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => ({
      id: String(row.id),
      runId: row.run_id as string,
      eventType: "run.resume_requested" as const,
      createdAt: new Date(row.created_at as string).toISOString(),
    }));
  }

  async markOutboxPublished(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE outbox_events SET published_at = NOW() WHERE id = $1 AND published_at IS NULL`,
      [id],
    );
  }

  async requeueStaleRuns(staleBefore: string, limit: number): Promise<number> {
    const result = await this.pool.query(
      `INSERT INTO outbox_events (run_id, event_type)
       SELECT runs.id, 'run.resume_requested'
       FROM workflow_runs AS runs
       WHERE runs.status IN ('pending', 'running')
         AND runs.updated_at <= $1
         AND NOT EXISTS (
           SELECT 1 FROM outbox_events AS pending
           WHERE pending.run_id = runs.id AND pending.published_at IS NULL
         )
       ORDER BY runs.updated_at ASC
       LIMIT $2
       RETURNING id`,
      [staleBefore, limit],
    );
    return result.rowCount ?? 0;
  }

  async tryAcquireRunLease(runId: string, owner: string, ttlMs: number): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO run_leases (run_id, owner, expires_at)
       VALUES ($1, $2, NOW() + ($3 * INTERVAL '1 millisecond'))
       ON CONFLICT (run_id) DO UPDATE
         SET owner = EXCLUDED.owner, expires_at = EXCLUDED.expires_at
         WHERE run_leases.expires_at <= NOW() OR run_leases.owner = EXCLUDED.owner
       RETURNING run_id`,
      [runId, owner, ttlMs],
    );
    return result.rowCount === 1;
  }

  async renewRunLease(runId: string, owner: string, ttlMs: number): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE run_leases
       SET expires_at = NOW() + ($3 * INTERVAL '1 millisecond')
       WHERE run_id = $1 AND owner = $2
       RETURNING run_id`,
      [runId, owner, ttlMs],
    );
    return result.rowCount === 1;
  }

  async releaseRunLease(runId: string, owner: string): Promise<void> {
    await this.pool.query(`DELETE FROM run_leases WHERE run_id = $1 AND owner = $2`, [runId, owner]);
  }

  async beginToolCall(key: string, owner: string, ttlMs: number): Promise<ToolCallDecision> {
    const result = await this.pool.query(
      `INSERT INTO tool_call_ledger (idempotency_key, owner, status, lease_expires_at)
       VALUES ($1, $2, 'executing', NOW() + ($3 * INTERVAL '1 millisecond'))
       ON CONFLICT (idempotency_key) DO UPDATE
         SET owner = EXCLUDED.owner,
             status = 'executing',
             lease_expires_at = EXCLUDED.lease_expires_at,
             error = NULL,
             updated_at = NOW()
         WHERE tool_call_ledger.status = 'failed'
            OR (tool_call_ledger.status = 'executing' AND tool_call_ledger.lease_expires_at <= NOW())
       RETURNING status, result`,
      [key, owner, ttlMs],
    );
    if (result.rowCount === 1) return { action: "execute" };
    const existing = await this.pool.query(
      `SELECT status, result FROM tool_call_ledger WHERE idempotency_key = $1`,
      [key],
    );
    if (existing.rows[0]?.status === "completed") {
      return { action: "reuse", output: existing.rows[0].result as NodeExecutionResult };
    }
    return { action: "busy" };
  }

  async completeToolCall(
    key: string,
    owner: string,
    result: NodeExecutionResult,
  ): Promise<void> {
    const updated = await this.pool.query(
      `UPDATE tool_call_ledger
       SET status = 'completed', result = $3, updated_at = NOW()
       WHERE idempotency_key = $1 AND owner = $2 AND status = 'executing'
       RETURNING idempotency_key`,
      [key, owner, result],
    );
    if (updated.rowCount !== 1) throw new Error(`Tool call lease lost: ${key}`);
  }

  async failToolCall(key: string, owner: string, error: string): Promise<void> {
    await this.pool.query(
      `UPDATE tool_call_ledger
       SET status = 'failed', error = $3, lease_expires_at = NOW(), updated_at = NOW()
       WHERE idempotency_key = $1 AND owner = $2 AND status = 'executing'`,
      [key, owner, error],
    );
  }
}
