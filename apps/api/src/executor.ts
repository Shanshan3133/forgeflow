import type {
  NodeExecutionResult,
  WorkflowNode,
  WorkflowRun,
} from "./domain.js";

export interface NodeExecutor {
  execute(node: WorkflowNode, run: WorkflowRun, input: unknown): Promise<NodeExecutionResult>;
}

export class HttpWorkerExecutor implements NodeExecutor {
  constructor(private readonly workerUrl: string) {}

  async execute(
    node: WorkflowNode,
    run: WorkflowRun,
    input: unknown,
  ): Promise<NodeExecutionResult> {
    if (node.type === "transform") {
      return { output: this.transform(node, input) };
    }
    const response = await fetch(`${this.workerUrl}/v1/execute`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-run-id": run.id },
      body: JSON.stringify({
        run_id: run.id,
        node_id: node.id,
        node_type: node.type,
        config: node.config,
        input,
      }),
      signal: AbortSignal.timeout(Number(node.config.timeoutMs ?? 60_000)),
    });
    if (!response.ok) {
      throw new Error(`Worker returned ${response.status}: ${await response.text()}`);
    }
    const result = (await response.json()) as {
      output: unknown;
      usage?: {
        input_tokens: number;
        output_tokens: number;
        total_tokens: number;
        estimated_cost_usd: number;
      };
    };
    return {
      output: result.output,
      usage: result.usage
        ? {
            inputTokens: result.usage.input_tokens,
            outputTokens: result.usage.output_tokens,
            totalTokens: result.usage.total_tokens,
            estimatedCostUsd: result.usage.estimated_cost_usd,
          }
        : undefined,
    };
  }

  private transform(node: WorkflowNode, input: unknown): unknown {
    const operation = String(node.config.operation ?? "identity");
    if (operation === "merge") return input;
    if (operation === "pick") {
      const key = String(node.config.key ?? "");
      return typeof input === "object" && input !== null
        ? (input as Record<string, unknown>)[key]
        : undefined;
    }
    return input;
  }
}

