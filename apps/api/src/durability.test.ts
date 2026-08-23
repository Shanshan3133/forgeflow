import { describe, expect, it } from "vitest";
import type { NodeExecutionResult, WorkflowNode, WorkflowRun } from "./domain.js";
import { WorkflowEngine } from "./engine.js";
import type { NodeExecutor } from "./executor.js";
import { IdempotentNodeExecutor } from "./idempotent-executor.js";
import { InMemoryRunQueue } from "./queue.js";
import { DurableWorkflowController, OutboxPublisher, RunWorker } from "./runtime.js";
import { InMemoryWorkflowStore } from "./store.js";

class CountingExecutor implements NodeExecutor {
  calls = 0;

  async execute(node: WorkflowNode, _run: WorkflowRun, input: unknown): Promise<NodeExecutionResult> {
    this.calls += 1;
    return { output: { node: node.id, input, call: this.calls } };
  }
}

const retry = { maxAttempts: 2, initialDelayMs: 0, backoffMultiplier: 1 };

describe("durable runtime", () => {
  it("dispatches through outbox and recovers a node left running by a crashed worker", async () => {
    const store = new InMemoryWorkflowStore();
    const queue = new InMemoryRunQueue();
    const executor = new CountingExecutor();
    const engine = new WorkflowEngine(store, executor, async () => undefined);
    const publisher = new OutboxPublisher(store, queue);
    const controller = new DurableWorkflowController(engine, store, publisher);
    const worker = new RunWorker(engine, store, queue, publisher, 1_000);
    await queue.connect();
    await controller.register({
      name: "recoverable",
      version: "1",
      description: "",
      nodes: [
        { id: "work", name: "Work", type: "agent", dependsOn: [], config: {}, retry },
      ],
    });

    const submitted = await controller.start("recoverable", "1", { value: 42 });
    expect(submitted.status).toBe("pending");
    const interrupted = await store.getRun(submitted.id);
    if (!interrupted) throw new Error("run missing");
    interrupted.status = "running";
    interrupted.nodes.work.status = "running";
    interrupted.nodes.work.attempts = 1;
    await store.saveRun(interrupted);

    expect(await worker.runOnce(0)).toBe(true);
    const completed = await store.getRun(submitted.id);
    expect(completed?.status).toBe("completed");
    expect(completed?.nodes.work.attempts).toBe(2);
    expect(
      (await store.getTraces(submitted.id)).some(
        (event) => event.event === "node.recovered_after_lease_loss",
      ),
    ).toBe(true);
  });

  it("reuses a committed side-effect result for the same durable idempotency key", async () => {
    const store = new InMemoryWorkflowStore();
    const delegate = new CountingExecutor();
    const executor = new IdempotentNodeExecutor(store, delegate);
    const run = {
      id: "run-1",
      workflowName: "tools",
      workflowVersion: "1",
      status: "running" as const,
      input: {},
      nodes: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const node: WorkflowNode = {
      id: "send_email",
      name: "Send email",
      type: "tool",
      dependsOn: [],
      config: { tool: "mcp", name: "send_email" },
      retry,
    };

    const first = await executor.execute(node, run, { to: "a@example.com" });
    const replay = await executor.execute(node, run, { to: "a@example.com" });
    expect(replay).toEqual(first);
    expect(delegate.calls).toBe(1);
  });

  it("reconstructs dispatch from PostgreSQL state after queue loss", async () => {
    const store = new InMemoryWorkflowStore();
    const lostQueue = new InMemoryRunQueue();
    const engine = new WorkflowEngine(store, new CountingExecutor(), async () => undefined);
    await engine.register({
      name: "reconcile",
      version: "1",
      description: "",
      nodes: [{ id: "work", name: "Work", type: "agent", dependsOn: [], config: {}, retry }],
    });
    const run = await engine.create("reconcile", "1", {});
    await new OutboxPublisher(store, lostQueue).flush();

    const replacementQueue = new InMemoryRunQueue();
    const publisher = new OutboxPublisher(store, replacementQueue);
    expect(await publisher.reconcile(-1)).toBe(1);
    await publisher.flush();
    const worker = new RunWorker(engine, store, replacementQueue, publisher);
    expect(await worker.runOnce(0)).toBe(true);
    expect((await store.getRun(run.id))?.status).toBe("completed");
  });

  it("forks from a completed checkpoint without replaying its ancestors", async () => {
    const store = new InMemoryWorkflowStore();
    const delegate = new CountingExecutor();
    const engine = new WorkflowEngine(store, delegate, async () => undefined);
    await engine.register({
      name: "forkable",
      version: "1",
      description: "",
      nodes: [
        { id: "research", name: "Research", type: "agent", dependsOn: [], config: {}, retry },
        {
          id: "write",
          name: "Write",
          type: "agent",
          dependsOn: ["research"],
          config: {},
          retry,
        },
      ],
    });
    const source = await engine.start("forkable", "1", { topic: "original" });
    const fork = await engine.fork(source.id, "research", {
      input: { topic: "revised" },
      autoResume: false,
    });
    expect(fork.parentRunId).toBe(source.id);
    expect(fork.nodes.research.status).toBe("completed");
    expect(fork.nodes.write.status).toBe("pending");

    const completedFork = await engine.resume(fork.id);
    expect(completedFork.status).toBe("completed");
    expect(delegate.calls).toBe(3);
  });
});
