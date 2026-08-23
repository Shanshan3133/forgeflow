import { createClient } from "redis";
import { buildApp } from "./app.js";
import { WorkflowEngine } from "./engine.js";
import { HttpWorkerExecutor } from "./executor.js";
import { IdempotentNodeExecutor } from "./idempotent-executor.js";
import { PostgresWorkflowStore } from "./postgres-store.js";
import { RedisStreamsRunQueue, type RedisCommands } from "./queue.js";
import {
  DurableWorkflowController,
  OutboxPublisher,
  type WorkflowController,
} from "./runtime.js";
import { InMemoryWorkflowStore } from "./store.js";

const port = Number(process.env.PORT ?? 8080);
const workerUrl = process.env.AGENT_WORKER_URL ?? "http://localhost:8090";
const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const store = databaseUrl
  ? new PostgresWorkflowStore(databaseUrl)
  : new InMemoryWorkflowStore();
const executor = new IdempotentNodeExecutor(store, new HttpWorkerExecutor(workerUrl));
const engine = new WorkflowEngine(store, executor);
let controller: WorkflowController = engine;

if (databaseUrl && redisUrl) {
  const redis = createClient({ url: redisUrl }) as unknown as RedisCommands;
  const queue = new RedisStreamsRunQueue(redis);
  await queue.connect();
  controller = new DurableWorkflowController(engine, store, new OutboxPublisher(store, queue));
}

const app = await buildApp(controller, store);

await app.listen({ port, host: "0.0.0.0" });
