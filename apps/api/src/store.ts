import { randomUUID } from "node:crypto";
import type {
  NodeExecutionResult,
  OutboxEvent,
  ToolCallDecision,
  TraceEvent,
  WorkflowDefinition,
  WorkflowRun,
} from "./domain.js";

export interface WorkflowStore {
  saveWorkflow(workflow: WorkflowDefinition): Promise<void>;
  getWorkflow(name: string, version?: string): Promise<WorkflowDefinition | undefined>;
  createRun(run: WorkflowRun): Promise<void>;
  getRun(id: string): Promise<WorkflowRun | undefined>;
  saveRun(run: WorkflowRun): Promise<void>;
  appendTrace(event: TraceEvent): Promise<void>;
  getTraces(runId: string): Promise<TraceEvent[]>;
  requestRunResume(runId: string): Promise<void>;
  claimOutbox(limit: number): Promise<OutboxEvent[]>;
  markOutboxPublished(id: string): Promise<void>;
  requeueStaleRuns(staleBefore: string, limit: number): Promise<number>;
  tryAcquireRunLease(runId: string, owner: string, ttlMs: number): Promise<boolean>;
  renewRunLease(runId: string, owner: string, ttlMs: number): Promise<boolean>;
  releaseRunLease(runId: string, owner: string): Promise<void>;
  beginToolCall(key: string, owner: string, ttlMs: number): Promise<ToolCallDecision>;
  completeToolCall(key: string, owner: string, result: NodeExecutionResult): Promise<void>;
  failToolCall(key: string, owner: string, error: string): Promise<void>;
}

export class InMemoryWorkflowStore implements WorkflowStore {
  private readonly workflows = new Map<string, WorkflowDefinition>();
  private readonly runs = new Map<string, WorkflowRun>();
  private readonly traces: TraceEvent[] = [];
  private readonly outbox = new Map<string, OutboxEvent & { published: boolean }>();
  private readonly runLeases = new Map<string, { owner: string; expiresAt: number }>();
  private readonly toolCalls = new Map<
    string,
    {
      owner: string;
      expiresAt: number;
      status: "executing" | "completed" | "failed";
      result?: NodeExecutionResult;
      error?: string;
    }
  >();

  async saveWorkflow(workflow: WorkflowDefinition): Promise<void> {
    const key = `${workflow.name}:${workflow.version}`;
    const existing = this.workflows.get(key);
    if (existing && JSON.stringify(existing) !== JSON.stringify(workflow)) {
      throw new Error(`Workflow version is immutable: ${key}`);
    }
    this.workflows.set(key, structuredClone(workflow));
  }

  async getWorkflow(name: string, version?: string): Promise<WorkflowDefinition | undefined> {
    if (version) return this.clone(this.workflows.get(`${name}:${version}`));
    const matches = [...this.workflows.entries()]
      .filter(([key]) => key.startsWith(`${name}:`))
      .sort(([a], [b]) => b.localeCompare(a));
    return this.clone(matches[0]?.[1]);
  }

  async createRun(run: WorkflowRun): Promise<void> {
    if (this.runs.has(run.id)) throw new Error(`Run already exists: ${run.id}`);
    this.runs.set(run.id, structuredClone(run));
    await this.requestRunResume(run.id);
  }

  async getRun(id: string): Promise<WorkflowRun | undefined> {
    return this.clone(this.runs.get(id));
  }

  async saveRun(run: WorkflowRun): Promise<void> {
    run.updatedAt = new Date().toISOString();
    this.runs.set(run.id, structuredClone(run));
  }

  async appendTrace(event: TraceEvent): Promise<void> {
    this.traces.push(structuredClone(event));
  }

  async getTraces(runId: string): Promise<TraceEvent[]> {
    return this.traces.filter((trace) => trace.runId === runId).map((trace) => structuredClone(trace));
  }

  async requestRunResume(runId: string): Promise<void> {
    const id = randomUUID();
    this.outbox.set(id, {
      id,
      runId,
      eventType: "run.resume_requested",
      createdAt: new Date().toISOString(),
      published: false,
    });
  }

  async claimOutbox(limit: number): Promise<OutboxEvent[]> {
    return [...this.outbox.values()]
      .filter((event) => !event.published)
      .slice(0, limit)
      .map(({ published: _published, ...event }) => structuredClone(event));
  }

  async markOutboxPublished(id: string): Promise<void> {
    const event = this.outbox.get(id);
    if (event) event.published = true;
  }

  async requeueStaleRuns(staleBefore: string, limit: number): Promise<number> {
    const cutoff = new Date(staleBefore).getTime();
    let requeued = 0;
    for (const run of this.runs.values()) {
      if (requeued >= limit) break;
      if (
        (run.status === "pending" || run.status === "running") &&
        new Date(run.updatedAt).getTime() <= cutoff &&
        ![...this.outbox.values()].some((event) => event.runId === run.id && !event.published)
      ) {
        await this.requestRunResume(run.id);
        requeued += 1;
      }
    }
    return requeued;
  }

  async tryAcquireRunLease(runId: string, owner: string, ttlMs: number): Promise<boolean> {
    const current = this.runLeases.get(runId);
    if (current && current.owner !== owner && current.expiresAt > Date.now()) return false;
    this.runLeases.set(runId, { owner, expiresAt: Date.now() + ttlMs });
    return true;
  }

  async renewRunLease(runId: string, owner: string, ttlMs: number): Promise<boolean> {
    const current = this.runLeases.get(runId);
    if (!current || current.owner !== owner) return false;
    current.expiresAt = Date.now() + ttlMs;
    return true;
  }

  async releaseRunLease(runId: string, owner: string): Promise<void> {
    if (this.runLeases.get(runId)?.owner === owner) this.runLeases.delete(runId);
  }

  async beginToolCall(key: string, owner: string, ttlMs: number): Promise<ToolCallDecision> {
    const current = this.toolCalls.get(key);
    if (current?.status === "completed" && current.result) {
      return { action: "reuse", output: structuredClone(current.result) };
    }
    if (current?.status === "executing" && current.owner !== owner && current.expiresAt > Date.now()) {
      return { action: "busy" };
    }
    this.toolCalls.set(key, {
      owner,
      expiresAt: Date.now() + ttlMs,
      status: "executing",
    });
    return { action: "execute" };
  }

  async completeToolCall(
    key: string,
    owner: string,
    result: NodeExecutionResult,
  ): Promise<void> {
    const current = this.toolCalls.get(key);
    if (!current || current.owner !== owner) throw new Error(`Tool call lease lost: ${key}`);
    this.toolCalls.set(key, {
      owner,
      expiresAt: Number.POSITIVE_INFINITY,
      status: "completed",
      result: structuredClone(result),
    });
  }

  async failToolCall(key: string, owner: string, error: string): Promise<void> {
    const current = this.toolCalls.get(key);
    if (current?.owner === owner) {
      this.toolCalls.set(key, { owner, expiresAt: 0, status: "failed", error });
    }
  }

  private clone<T>(value: T | undefined): T | undefined {
    return value === undefined ? undefined : structuredClone(value);
  }
}
