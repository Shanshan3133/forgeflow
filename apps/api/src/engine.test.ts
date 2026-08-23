import { describe, expect, it } from "vitest";
import type { NodeExecutionResult, WorkflowNode, WorkflowRun } from "./domain.js";
import { WorkflowEngine } from "./engine.js";
import type { NodeExecutor } from "./executor.js";
import { InvalidWorkflowError, validateGraph } from "./graph.js";
import { InMemoryWorkflowStore } from "./store.js";

class TestExecutor implements NodeExecutor {
  attempts = new Map<string, number>();

  async execute(node: WorkflowNode, _run: WorkflowRun, input: unknown): Promise<NodeExecutionResult> {
    const attempt = (this.attempts.get(node.id) ?? 0) + 1;
    this.attempts.set(node.id, attempt);
    if (node.config.failOnce && attempt === 1) throw new Error("transient failure");
    return {
      output: { node: node.id, input },
      usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5, estimatedCostUsd: 0 },
    };
  }
}

const workflow = {
  name: "content-review",
  version: "1.0.0",
  description: "Test workflow",
  nodes: [
    {
      id: "research",
      name: "Research",
      type: "agent" as const,
      dependsOn: [],
      config: { failOnce: true },
      retry: { maxAttempts: 2, initialDelayMs: 1, backoffMultiplier: 2 },
    },
    {
      id: "review",
      name: "Human review",
      type: "approval" as const,
      dependsOn: ["research"],
      config: {},
      retry: { maxAttempts: 1, initialDelayMs: 0, backoffMultiplier: 1 },
    },
    {
      id: "publish",
      name: "Publish",
      type: "agent" as const,
      dependsOn: ["review"],
      config: {},
      retry: { maxAttempts: 1, initialDelayMs: 0, backoffMultiplier: 1 },
    },
  ],
};

describe("WorkflowEngine", () => {
  it("checkpoints retries, pauses for approval, then resumes", async () => {
    const store = new InMemoryWorkflowStore();
    const executor = new TestExecutor();
    const engine = new WorkflowEngine(store, executor, async () => undefined);
    await engine.register(workflow);

    const paused = await engine.start(workflow.name, workflow.version, { topic: "agents" });
    expect(paused.status).toBe("waiting_approval");
    expect(paused.nodes.research.status).toBe("completed");
    expect(paused.nodes.research.attempts).toBe(2);
    expect(paused.nodes.review.status).toBe("waiting_approval");

    const completed = await engine.approve(paused.id, "review", "maintainer", "looks good");
    expect(completed.status).toBe("completed");
    expect(completed.nodes.publish.status).toBe("completed");
    expect((await store.getTraces(paused.id)).some((trace) => trace.event === "node.approved")).toBe(true);
  });

  it("rejects cyclic workflows", () => {
    expect(() =>
      validateGraph({
        name: "cycle",
        version: "1",
        description: "",
        nodes: [
          { ...workflow.nodes[0], id: "a", dependsOn: ["b"] },
          { ...workflow.nodes[0], id: "b", dependsOn: ["a"] },
        ],
      }),
    ).toThrow(InvalidWorkflowError);
  });
});

