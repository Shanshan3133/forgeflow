import { createHash, randomUUID } from "node:crypto";
import type { NodeExecutionResult, WorkflowNode, WorkflowRun } from "./domain.js";
import type { NodeExecutor } from "./executor.js";
import type { WorkflowStore } from "./store.js";

export class ToolCallInProgressError extends Error {}

export class IdempotentNodeExecutor implements NodeExecutor {
  constructor(
    private readonly store: WorkflowStore,
    private readonly delegate: NodeExecutor,
    private readonly leaseMs = 60_000,
  ) {}

  async execute(
    node: WorkflowNode,
    run: WorkflowRun,
    input: unknown,
  ): Promise<NodeExecutionResult> {
    if (node.type !== "tool") return this.delegate.execute(node, run, input);
    const key = this.keyFor(run.id, node, input);
    const owner = randomUUID();
    const decision = await this.store.beginToolCall(key, owner, this.leaseMs);
    if (decision.action === "reuse") {
      await this.audit(run.id, node.id, "tool.call_reused", key);
      return decision.output;
    }
    if (decision.action === "busy") {
      await this.audit(run.id, node.id, "tool.call_busy", key);
      throw new ToolCallInProgressError(`Tool call is already executing: ${key}`);
    }
    await this.audit(run.id, node.id, "tool.call_prepared", key);

    const idempotentNode: WorkflowNode = {
      ...node,
      config: { ...node.config, idempotencyKey: key },
    };
    try {
      const result = await this.delegate.execute(idempotentNode, run, input);
      await this.store.completeToolCall(key, owner, result);
      await this.audit(run.id, node.id, "tool.call_committed", key);
      return result;
    } catch (error) {
      await this.store.failToolCall(
        key,
        owner,
        error instanceof Error ? error.message : String(error),
      );
      await this.audit(run.id, node.id, "tool.call_failed", key, {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  private keyFor(runId: string, node: WorkflowNode, input: unknown): string {
    const digest = createHash("sha256")
      .update(this.stableStringify({ config: node.config, input }))
      .digest("hex")
      .slice(0, 24);
    return `${runId}:${node.id}:${digest}`;
  }

  private stableStringify(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map((item) => this.stableStringify(item)).join(",")}]`;
    if (value && typeof value === "object") {
      return `{${Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => `${JSON.stringify(key)}:${this.stableStringify(item)}`)
        .join(",")}}`;
    }
    return JSON.stringify(value);
  }

  private audit(
    runId: string,
    nodeId: string,
    event: string,
    idempotencyKey: string,
    attributes: Record<string, unknown> = {},
  ): Promise<void> {
    return this.store.appendTrace({
      runId,
      nodeId,
      event,
      timestamp: new Date().toISOString(),
      attributes: { idempotencyKey, ...attributes },
    });
  }
}
