import { randomUUID } from "node:crypto";
import type {
  NodeExecutionResult,
  NodeRun,
  TraceEvent,
  WorkflowDefinition,
  WorkflowNode,
  WorkflowRun,
} from "./domain.js";
import type { NodeExecutor } from "./executor.js";
import { readyNodes, validateGraph } from "./graph.js";
import type { WorkflowStore } from "./store.js";

export type Sleep = (milliseconds: number) => Promise<void>;

export class WorkflowEngine {
  constructor(
    private readonly store: WorkflowStore,
    private readonly executor: NodeExecutor,
    private readonly sleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  async register(workflow: WorkflowDefinition): Promise<void> {
    validateGraph(workflow);
    await this.store.saveWorkflow(workflow);
  }

  async start(
    workflowName: string,
    version: string | undefined,
    input: Record<string, unknown>,
  ): Promise<WorkflowRun> {
    const run = await this.create(workflowName, version, input);
    return this.resume(run.id);
  }

  async create(
    workflowName: string,
    version: string | undefined,
    input: Record<string, unknown>,
  ): Promise<WorkflowRun> {
    const workflow = await this.store.getWorkflow(workflowName, version);
    if (!workflow) throw new Error(`Workflow not found: ${workflowName}@${version ?? "latest"}`);
    const now = new Date().toISOString();
    const run: WorkflowRun = {
      id: randomUUID(),
      workflowName: workflow.name,
      workflowVersion: workflow.version,
      status: "pending",
      input,
      nodes: Object.fromEntries(
        workflow.nodes.map((node) => [
          node.id,
          { nodeId: node.id, status: "pending", attempts: 0 } satisfies NodeRun,
        ]),
      ),
      createdAt: now,
      updatedAt: now,
    };
    await this.store.createRun(run);
    await this.trace(run.id, undefined, "run.created", { workflow: workflow.name });
    return run;
  }

  async resume(runId: string): Promise<WorkflowRun> {
    const run = await this.requireRun(runId);
    const workflow = await this.requireWorkflow(run);
    if (run.status === "completed" || run.status === "failed") return run;
    const interrupted = Object.values(run.nodes).filter((node) => node.status === "running");
    for (const node of interrupted) {
      node.status = "pending";
      await this.trace(run.id, node.nodeId, "node.recovered_after_lease_loss", {
        previousAttempts: node.attempts,
      });
    }
    run.status = "running";
    await this.store.saveRun(run);

    while (true) {
      const statuses = Object.fromEntries(
        Object.entries(run.nodes).map(([id, nodeRun]) => [id, nodeRun.status]),
      );
      const ready = readyNodes(workflow, statuses);
      if (ready.length === 0) break;

      const executable = ready.filter((node) => node.type !== "approval");
      const approvals = ready.filter((node) => node.type === "approval");
      for (const node of approvals) {
        const nodeRun = run.nodes[node.id];
        nodeRun.status = "waiting_approval";
        nodeRun.input = this.buildInput(node, run);
        await this.trace(run.id, node.id, "node.waiting_approval", {
          instructions: node.config.instructions,
        });
      }
      if (approvals.length > 0) {
        run.status = "waiting_approval";
        await this.store.saveRun(run);
      }

      if (executable.length > 0) {
        const results = await Promise.allSettled(
          executable.map((node) => this.executeNode(workflow, run, node)),
        );
        const failure = results.find((result) => result.status === "rejected");
        if (failure?.status === "rejected") {
          run.status = "failed";
          run.error = failure.reason instanceof Error ? failure.reason.message : String(failure.reason);
          await this.store.saveRun(run);
          await this.trace(run.id, undefined, "run.failed", { error: run.error });
          return run;
        }
      }
    }

    const nodeRuns = Object.values(run.nodes);
    if (nodeRuns.every((node) => node.status === "completed")) {
      run.status = "completed";
      await this.trace(run.id, undefined, "run.completed", this.aggregateUsage(run));
    } else if (nodeRuns.some((node) => node.status === "waiting_approval")) {
      run.status = "waiting_approval";
    }
    await this.store.saveRun(run);
    return run;
  }

  async approve(
    runId: string,
    nodeId: string,
    approvedBy: string,
    comment = "",
    autoResume = true,
  ): Promise<WorkflowRun> {
    const run = await this.requireRun(runId);
    const nodeRun = run.nodes[nodeId];
    if (!nodeRun || nodeRun.status !== "waiting_approval") {
      throw new Error(`Node ${nodeId} is not waiting for approval`);
    }
    nodeRun.status = "completed";
    nodeRun.output = { approved: true, approvedBy, comment, approvedAt: new Date().toISOString() };
    nodeRun.completedAt = new Date().toISOString();
    await this.store.saveRun(run);
    await this.trace(runId, nodeId, "node.approved", { approvedBy, comment });
    return autoResume ? this.resume(runId) : run;
  }

  async reject(runId: string, nodeId: string, rejectedBy: string, comment = ""): Promise<WorkflowRun> {
    const run = await this.requireRun(runId);
    const nodeRun = run.nodes[nodeId];
    if (!nodeRun || nodeRun.status !== "waiting_approval") {
      throw new Error(`Node ${nodeId} is not waiting for approval`);
    }
    nodeRun.status = "failed";
    nodeRun.error = comment || `Rejected by ${rejectedBy}`;
    nodeRun.completedAt = new Date().toISOString();
    run.status = "failed";
    run.error = `Approval rejected at ${nodeId}: ${nodeRun.error}`;
    await this.store.saveRun(run);
    await this.trace(runId, nodeId, "node.rejected", { rejectedBy, comment });
    return run;
  }

  async fork(
    sourceRunId: string,
    checkpointNodeId: string,
    options: {
      input?: Record<string, unknown>;
      workflowVersion?: string;
      autoResume?: boolean;
    } = {},
  ): Promise<WorkflowRun> {
    const source = await this.requireRun(sourceRunId);
    const workflow = await this.store.getWorkflow(
      source.workflowName,
      options.workflowVersion ?? source.workflowVersion,
    );
    if (!workflow) throw new Error("Target workflow definition not found");
    const checkpoint = workflow.nodes.find((node) => node.id === checkpointNodeId);
    if (!checkpoint) throw new Error(`Checkpoint node not found: ${checkpointNodeId}`);
    if (source.nodes[checkpointNodeId]?.status !== "completed") {
      throw new Error(`Checkpoint node is not completed: ${checkpointNodeId}`);
    }

    const reusable = new Set<string>();
    const collectDependencies = (nodeId: string): void => {
      if (reusable.has(nodeId)) return;
      const node = workflow.nodes.find((candidate) => candidate.id === nodeId);
      if (!node) throw new Error(`Fork target is incompatible; missing node ${nodeId}`);
      for (const dependency of node.dependsOn) collectDependencies(dependency);
      reusable.add(nodeId);
    };
    collectDependencies(checkpointNodeId);
    for (const nodeId of reusable) {
      if (source.nodes[nodeId]?.status !== "completed") {
        throw new Error(`Fork target is incompatible at reusable node ${nodeId}`);
      }
    }

    const now = new Date().toISOString();
    const forked: WorkflowRun = {
      id: randomUUID(),
      workflowName: workflow.name,
      workflowVersion: workflow.version,
      status: "pending",
      input: options.input ?? source.input,
      nodes: Object.fromEntries(
        workflow.nodes.map((node) => {
          const previous = source.nodes[node.id];
          if (reusable.has(node.id) && previous?.status === "completed") {
            return [
              node.id,
              {
                ...structuredClone(previous),
                nodeId: node.id,
              } satisfies NodeRun,
            ];
          }
          return [node.id, { nodeId: node.id, status: "pending", attempts: 0 } satisfies NodeRun];
        }),
      ),
      createdAt: now,
      updatedAt: now,
      parentRunId: sourceRunId,
      forkedFromNodeId: checkpointNodeId,
    };
    await this.store.createRun(forked);
    await this.trace(forked.id, undefined, "run.forked", {
      sourceRunId,
      checkpointNodeId,
      reusedNodes: [...reusable],
      targetWorkflowVersion: workflow.version,
    });
    return options.autoResume === false ? forked : this.resume(forked.id);
  }

  private async executeNode(
    workflow: WorkflowDefinition,
    run: WorkflowRun,
    node: WorkflowNode,
  ): Promise<void> {
    const nodeRun = run.nodes[node.id];
    const input = this.buildInput(node, run);
    nodeRun.input = input;
    nodeRun.startedAt = new Date().toISOString();
    nodeRun.status = "running";
    await this.store.saveRun(run);

    let lastError: Error | undefined;
    for (let attempt = nodeRun.attempts + 1; attempt <= node.retry.maxAttempts; attempt += 1) {
      nodeRun.attempts = attempt;
      const started = Date.now();
      await this.trace(run.id, node.id, "node.started", { attempt, type: node.type });
      try {
        const result: NodeExecutionResult = await this.executor.execute(node, run, input);
        nodeRun.status = "completed";
        nodeRun.output = result.output;
        nodeRun.usage = result.usage;
        nodeRun.latencyMs = Date.now() - started;
        nodeRun.completedAt = new Date().toISOString();
        delete nodeRun.error;
        await this.store.saveRun(run);
        await this.trace(run.id, node.id, "node.completed", {
          latencyMs: nodeRun.latencyMs,
          usage: nodeRun.usage,
          workflowVersion: workflow.version,
        });
        return;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        nodeRun.error = lastError.message;
        await this.trace(run.id, node.id, "node.attempt_failed", {
          attempt,
          error: lastError.message,
        });
        if (attempt < node.retry.maxAttempts) {
          const delay = node.retry.initialDelayMs * node.retry.backoffMultiplier ** (attempt - 1);
          await this.sleep(delay);
        }
      }
    }
    nodeRun.status = "failed";
    nodeRun.completedAt = new Date().toISOString();
    await this.store.saveRun(run);
    throw lastError ?? new Error(`Node ${node.id} failed`);
  }

  private buildInput(node: WorkflowNode, run: WorkflowRun): unknown {
    if (node.dependsOn.length === 0) return run.input;
    return Object.fromEntries(node.dependsOn.map((id) => [id, run.nodes[id].output]));
  }

  private aggregateUsage(run: WorkflowRun): Record<string, number> {
    return Object.values(run.nodes).reduce(
      (total, node) => ({
        inputTokens: total.inputTokens + (node.usage?.inputTokens ?? 0),
        outputTokens: total.outputTokens + (node.usage?.outputTokens ?? 0),
        totalTokens: total.totalTokens + (node.usage?.totalTokens ?? 0),
        estimatedCostUsd: total.estimatedCostUsd + (node.usage?.estimatedCostUsd ?? 0),
      }),
      { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0 },
    );
  }

  private async requireRun(id: string): Promise<WorkflowRun> {
    const run = await this.store.getRun(id);
    if (!run) throw new Error(`Run not found: ${id}`);
    return run;
  }

  private async requireWorkflow(run: WorkflowRun): Promise<WorkflowDefinition> {
    const workflow = await this.store.getWorkflow(run.workflowName, run.workflowVersion);
    if (!workflow) throw new Error(`Workflow definition missing for run ${run.id}`);
    return workflow;
  }

  private trace(
    runId: string,
    nodeId: string | undefined,
    event: string,
    attributes?: Record<string, unknown>,
  ): Promise<void> {
    const trace: TraceEvent = {
      runId,
      ...(nodeId ? { nodeId } : {}),
      event,
      timestamp: new Date().toISOString(),
      ...(attributes ? { attributes } : {}),
    };
    return this.store.appendTrace(trace);
  }
}
