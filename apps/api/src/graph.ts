import type { WorkflowDefinition, WorkflowNode } from "./domain.js";

export class InvalidWorkflowError extends Error {}

export function validateGraph(workflow: WorkflowDefinition): void {
  const nodes = new Map<string, WorkflowNode>();
  for (const node of workflow.nodes) {
    if (nodes.has(node.id)) {
      throw new InvalidWorkflowError(`Duplicate node id: ${node.id}`);
    }
    nodes.set(node.id, node);
  }

  for (const node of workflow.nodes) {
    for (const dependency of node.dependsOn) {
      if (!nodes.has(dependency)) {
        throw new InvalidWorkflowError(
          `Node ${node.id} references missing dependency ${dependency}`,
        );
      }
      if (dependency === node.id) {
        throw new InvalidWorkflowError(`Node ${node.id} cannot depend on itself`);
      }
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new InvalidWorkflowError(`Cycle detected at node ${id}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of nodes.get(id)!.dependsOn) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const node of workflow.nodes) visit(node.id);
}

export function readyNodes(
  workflow: WorkflowDefinition,
  statuses: Record<string, string>,
): WorkflowNode[] {
  return workflow.nodes.filter(
    (node) =>
      statuses[node.id] === "pending" &&
      node.dependsOn.every((dependency) => statuses[dependency] === "completed"),
  );
}

