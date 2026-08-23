import cors from "@fastify/cors";
import Fastify from "fastify";
import { z } from "zod";
import { WorkflowDefinitionSchema } from "./domain.js";
import type { WorkflowController } from "./runtime.js";
import type { WorkflowStore } from "./store.js";

const StartRunSchema = z.object({
  workflow: z.string().min(1),
  version: z.string().optional(),
  input: z.record(z.string(), z.unknown()).default({}),
});

const ApprovalSchema = z.object({
  actor: z.string().min(1),
  comment: z.string().default(""),
});

const ForkSchema = z.object({
  checkpointNodeId: z.string().min(1),
  input: z.record(z.string(), z.unknown()).optional(),
  workflowVersion: z.string().optional(),
});

export async function buildApp(engine: WorkflowController, store: WorkflowStore) {
  const app = Fastify({ logger: true });
  await app.register(cors, { origin: true });

  app.get("/health", async () => ({ status: "ok", service: "forgeflow-api" }));

  app.post("/v1/workflows", async (request, reply) => {
    const parsed = WorkflowDefinitionSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    try {
      await engine.register(parsed.data);
      return reply.code(201).send(parsed.data);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/v1/runs", async (request, reply) => {
    const parsed = StartRunSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    try {
      const run = await engine.start(parsed.data.workflow, parsed.data.version, parsed.data.input);
      return reply.code(202).send(run);
    } catch (error) {
      return reply.code(404).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Params: { id: string } }>("/v1/runs/:id", async (request, reply) => {
    const run = await store.getRun(request.params.id);
    return run ?? reply.code(404).send({ error: "Run not found" });
  });

  app.get<{ Params: { id: string } }>("/v1/runs/:id/traces", async (request) =>
    store.getTraces(request.params.id),
  );

  app.post<{ Params: { id: string } }>("/v1/runs/:id/fork", async (request, reply) => {
    const parsed = ForkSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    try {
      const run = await engine.fork(request.params.id, parsed.data.checkpointNodeId, {
        ...(parsed.data.input ? { input: parsed.data.input } : {}),
        ...(parsed.data.workflowVersion ? { workflowVersion: parsed.data.workflowVersion } : {}),
      });
      return reply.code(202).send(run);
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post<{ Params: { id: string; nodeId: string } }>(
    "/v1/runs/:id/nodes/:nodeId/approve",
    async (request, reply) => {
      const parsed = ApprovalSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
      try {
        return await engine.approve(
          request.params.id,
          request.params.nodeId,
          parsed.data.actor,
          parsed.data.comment,
        );
      } catch (error) {
        return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
      }
    },
  );

  app.post<{ Params: { id: string; nodeId: string } }>(
    "/v1/runs/:id/nodes/:nodeId/reject",
    async (request, reply) => {
      const parsed = ApprovalSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
      try {
        return await engine.reject(
          request.params.id,
          request.params.nodeId,
          parsed.data.actor,
          parsed.data.comment,
        );
      } catch (error) {
        return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
      }
    },
  );

  return app;
}
