import { z } from "zod";

export const NodeTypeSchema = z.enum(["agent", "tool", "approval", "transform"]);
export type NodeType = z.infer<typeof NodeTypeSchema>;

export const RetryPolicySchema = z.object({
  maxAttempts: z.number().int().min(1).max(10).default(3),
  initialDelayMs: z.number().int().min(0).default(250),
  backoffMultiplier: z.number().min(1).max(10).default(2),
});
export type RetryPolicy = z.infer<typeof RetryPolicySchema>;

export const WorkflowNodeSchema = z.object({
  id: z.string().min(1).regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/),
  type: NodeTypeSchema,
  name: z.string().min(1),
  dependsOn: z.array(z.string()).default([]),
  config: z.record(z.string(), z.unknown()).default({}),
  retry: RetryPolicySchema.default({
    maxAttempts: 3,
    initialDelayMs: 250,
    backoffMultiplier: 2,
  }),
});
export type WorkflowNode = z.infer<typeof WorkflowNodeSchema>;

export const WorkflowDefinitionSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().default(""),
  nodes: z.array(WorkflowNodeSchema).min(1),
});
export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;

export type RunStatus =
  | "pending"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed";

export type NodeStatus =
  | "pending"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "skipped";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface NodeRun {
  nodeId: string;
  status: NodeStatus;
  attempts: number;
  input?: unknown;
  output?: unknown;
  error?: string;
  startedAt?: string;
  completedAt?: string;
  latencyMs?: number;
  usage?: Usage;
}

export interface WorkflowRun {
  id: string;
  workflowName: string;
  workflowVersion: string;
  status: RunStatus;
  input: Record<string, unknown>;
  nodes: Record<string, NodeRun>;
  createdAt: string;
  updatedAt: string;
  error?: string;
  parentRunId?: string;
  forkedFromNodeId?: string;
}

export interface NodeExecutionResult {
  output: unknown;
  usage?: Usage;
}

export interface TraceEvent {
  runId: string;
  nodeId?: string;
  event: string;
  timestamp: string;
  attributes?: Record<string, unknown>;
}

export interface OutboxEvent {
  id: string;
  runId: string;
  eventType: "run.resume_requested";
  createdAt: string;
}

export type ToolCallDecision =
  | { action: "execute" }
  | { action: "reuse"; output: NodeExecutionResult }
  | { action: "busy" };
