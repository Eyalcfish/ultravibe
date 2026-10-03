import type { ExecutionOverrides } from "../types/public-api.js";

export type QueuedTurn = { message: string; overrides: ExecutionOverrides; waitForCompletion: boolean; timeoutMs: number; resolve: (value: any) => void; reject: (error: unknown) => void };

export class QueueManager {
  private readonly queues = new Map<string, QueuedTurn[]>();
  enqueue(chatId: string, turn: Omit<QueuedTurn, "resolve" | "reject">): Promise<any> {
    return new Promise((resolve, reject) => {
      const queue = this.queues.get(chatId) ?? [];
      queue.push({ ...turn, resolve, reject });
      this.queues.set(chatId, queue);
    });
  }
  shift(chatId: string): QueuedTurn | undefined {
    const queue = this.queues.get(chatId);
    const next = queue?.shift();
    if (queue?.length === 0) this.queues.delete(chatId);
    return next;
  }
  has(chatId: string): boolean { return (this.queues.get(chatId)?.length ?? 0) > 0; }
}
