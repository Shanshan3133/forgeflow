import { randomUUID } from "node:crypto";
import type { WorkflowDefinition, WorkflowRun } from "./domain.js";
import type { WorkflowEngine } from "./engine.js";
import type { RunQueue } from "./queue.js";
import type { WorkflowStore } from "./store.js";

export interface WorkflowController {
  register(workflow: WorkflowDefinition): Promise<void>;
  start(
    workflowName: string,
    version: string | undefined,
    input: Record<string, unknown>,
  ): Promise<WorkflowRun>;
  approve(runId: string, nodeId: string, actor: string, comment?: string): Promise<WorkflowRun>;
  reject(runId: string, nodeId: string, actor: string, comment?: string): Promise<WorkflowRun>;
  fork(
    runId: string,
    checkpointNodeId: string,
    options?: { input?: Record<string, unknown>; workflowVersion?: string },
  ): Promise<WorkflowRun>;
}

export class OutboxPublisher {
  constructor(
    private readonly store: WorkflowStore,
    private readonly queue: RunQueue,
  ) {}

  async flush(limit = 100): Promise<number> {
    const events = await this.store.claimOutbox(limit);
    for (const event of events) {
      await this.queue.enqueue(event.runId);
      await this.store.markOutboxPublished(event.id);
    }
    return events.length;
  }

  async reconcile(staleAfterMs = 60_000, limit = 100): Promise<number> {
    return this.store.requeueStaleRuns(
      new Date(Date.now() - staleAfterMs).toISOString(),
      limit,
    );
  }
}

export class DurableWorkflowController implements WorkflowController {
  constructor(
    private readonly engine: WorkflowEngine,
    private readonly store: WorkflowStore,
    private readonly publisher: OutboxPublisher,
  ) {}

  register(workflow: WorkflowDefinition): Promise<void> {
    return this.engine.register(workflow);
  }

  async start(
    workflowName: string,
    version: string | undefined,
    input: Record<string, unknown>,
  ): Promise<WorkflowRun> {
    const run = await this.engine.create(workflowName, version, input);
    await this.publisher.flush();
    return run;
  }

  async approve(runId: string, nodeId: string, actor: string, comment = ""): Promise<WorkflowRun> {
    const run = await this.engine.approve(runId, nodeId, actor, comment, false);
    await this.store.requestRunResume(runId);
    await this.publisher.flush();
    return run;
  }

  reject(runId: string, nodeId: string, actor: string, comment = ""): Promise<WorkflowRun> {
    return this.engine.reject(runId, nodeId, actor, comment);
  }

  async fork(
    runId: string,
    checkpointNodeId: string,
    options: { input?: Record<string, unknown>; workflowVersion?: string } = {},
  ): Promise<WorkflowRun> {
    const run = await this.engine.fork(runId, checkpointNodeId, { ...options, autoResume: false });
    await this.publisher.flush();
    return run;
  }
}

export class RunWorker {
  private readonly owner = randomUUID();

  constructor(
    private readonly engine: WorkflowEngine,
    private readonly store: WorkflowStore,
    private readonly queue: RunQueue,
    private readonly publisher: OutboxPublisher,
    private readonly leaseMs = 30_000,
  ) {}

  async runOnce(blockMs = 1_000): Promise<boolean> {
    await this.publisher.reconcile();
    await this.publisher.flush();
    const delivery = await this.queue.receive(this.owner, blockMs);
    if (!delivery) return false;
    const acquired = await this.store.tryAcquireRunLease(delivery.runId, this.owner, this.leaseMs);
    if (!acquired) return false;

    const heartbeat = setInterval(() => {
      void this.store.renewRunLease(delivery.runId, this.owner, this.leaseMs);
    }, Math.max(100, Math.floor(this.leaseMs / 3)));
    heartbeat.unref();
    try {
      await this.engine.resume(delivery.runId);
      await this.queue.ack(delivery.messageId);
      return true;
    } finally {
      clearInterval(heartbeat);
      await this.store.releaseRunLease(delivery.runId, this.owner);
    }
  }

  async runForever(signal?: AbortSignal): Promise<void> {
    while (!signal?.aborted) {
      try {
        await this.runOnce(5_000);
      } catch (error) {
        console.error("run worker iteration failed", error);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }
  }
}
