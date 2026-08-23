import { createClient } from "redis";
import { WorkflowEngine } from "./engine.js";
import { HttpWorkerExecutor } from "./executor.js";
import { IdempotentNodeExecutor } from "./idempotent-executor.js";
import { PostgresWorkflowStore } from "./postgres-store.js";
import { RedisStreamsRunQueue, type RedisCommands } from "./queue.js";
import { OutboxPublisher, RunWorker } from "./runtime.js";

const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
if (!databaseUrl || !redisUrl) {
  throw new Error("DATABASE_URL and REDIS_URL are required by the orchestration worker");
}

const store = new PostgresWorkflowStore(databaseUrl);
const redis = createClient({ url: redisUrl }) as unknown as RedisCommands;
const queue = new RedisStreamsRunQueue(redis);
await queue.connect();
const executor = new IdempotentNodeExecutor(
  store,
  new HttpWorkerExecutor(process.env.AGENT_WORKER_URL ?? "http://agent-worker:8090"),
);
const engine = new WorkflowEngine(store, executor);
const worker = new RunWorker(engine, store, queue, new OutboxPublisher(store, queue));
const abort = new AbortController();
process.on("SIGTERM", () => abort.abort());
process.on("SIGINT", () => abort.abort());

await worker.runForever(abort.signal);
await queue.close();

