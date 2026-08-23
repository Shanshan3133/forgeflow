export interface RunDelivery {
  messageId: string;
  runId: string;
  deliveries: number;
}

export interface RunQueue {
  connect(): Promise<void>;
  enqueue(runId: string): Promise<void>;
  receive(consumer: string, blockMs: number): Promise<RunDelivery | undefined>;
  ack(messageId: string): Promise<void>;
  close(): Promise<void>;
}

export interface RedisCommands {
  sendCommand(args: string[]): Promise<unknown>;
  connect(): Promise<unknown>;
  quit(): Promise<unknown>;
}

export class RedisStreamsRunQueue implements RunQueue {
  constructor(
    private readonly client: RedisCommands,
    private readonly stream = "forgeflow:runs",
    private readonly group = "forgeflow-workers",
    private readonly reclaimAfterMs = 30_000,
  ) {}

  async connect(): Promise<void> {
    await this.client.connect();
    try {
      await this.client.sendCommand(["XGROUP", "CREATE", this.stream, this.group, "0", "MKSTREAM"]);
    } catch (error) {
      if (!String(error).includes("BUSYGROUP")) throw error;
    }
  }

  async enqueue(runId: string): Promise<void> {
    await this.client.sendCommand([
      "XADD",
      this.stream,
      "*",
      "runId",
      runId,
      "createdAt",
      new Date().toISOString(),
    ]);
  }

  async receive(consumer: string, blockMs: number): Promise<RunDelivery | undefined> {
    const reclaimed = await this.client.sendCommand([
      "XAUTOCLAIM",
      this.stream,
      this.group,
      consumer,
      String(this.reclaimAfterMs),
      "0-0",
      "COUNT",
      "1",
    ]);
    const reclaimedMessage = this.parseAutoClaim(reclaimed);
    if (reclaimedMessage) return reclaimedMessage;

    const response = await this.client.sendCommand([
      "XREADGROUP",
      "GROUP",
      this.group,
      consumer,
      "COUNT",
      "1",
      "BLOCK",
      String(blockMs),
      "STREAMS",
      this.stream,
      ">",
    ]);
    return this.parseReadGroup(response);
  }

  async ack(messageId: string): Promise<void> {
    await this.client.sendCommand(["XACK", this.stream, this.group, messageId]);
  }

  async close(): Promise<void> {
    await this.client.quit();
  }

  private parseAutoClaim(value: unknown): RunDelivery | undefined {
    if (!Array.isArray(value) || !Array.isArray(value[1])) return undefined;
    return this.parseEntry(value[1][0], 2);
  }

  private parseReadGroup(value: unknown): RunDelivery | undefined {
    if (!Array.isArray(value) || !Array.isArray(value[0])) return undefined;
    const stream = value[0] as unknown[];
    if (!Array.isArray(stream[1])) return undefined;
    return this.parseEntry(stream[1][0], 1);
  }

  private parseEntry(value: unknown, deliveries: number): RunDelivery | undefined {
    if (!Array.isArray(value) || typeof value[0] !== "string" || !Array.isArray(value[1])) {
      return undefined;
    }
    const fields = value[1] as string[];
    const runIdIndex = fields.indexOf("runId");
    if (runIdIndex < 0 || typeof fields[runIdIndex + 1] !== "string") return undefined;
    return { messageId: value[0], runId: fields[runIdIndex + 1], deliveries };
  }
}

export class InMemoryRunQueue implements RunQueue {
  private readonly available: RunDelivery[] = [];
  private readonly pending = new Map<string, RunDelivery>();
  private sequence = 0;

  async connect(): Promise<void> {}

  async enqueue(runId: string): Promise<void> {
    this.sequence += 1;
    this.available.push({ messageId: String(this.sequence), runId, deliveries: 1 });
  }

  async receive(_consumer: string, _blockMs: number): Promise<RunDelivery | undefined> {
    const delivery = this.available.shift();
    if (delivery) this.pending.set(delivery.messageId, delivery);
    return delivery ? structuredClone(delivery) : undefined;
  }

  async ack(messageId: string): Promise<void> {
    this.pending.delete(messageId);
  }

  redeliverPending(): void {
    for (const delivery of this.pending.values()) {
      this.available.push({ ...delivery, deliveries: delivery.deliveries + 1 });
    }
    this.pending.clear();
  }

  async close(): Promise<void> {}
}
