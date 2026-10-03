import { BridgeError, type ExecutionOverrides } from "../types/public-api.js";
import { AppServerClient } from "./app-server-client.js";
import { getTurnId, nativeStatus, steerParams, turnStartParams, statusType } from "./protocol-adapter.js";
import { QueueManager, type QueuedTurn } from "./queue-manager.js";

export type TurnResult = { chatId: string; turnId: string; status: "completed" | "running" | "failed" | "interrupted" | "idle" | "unloaded" | "unknown"; finalMessage?: string; timedOut?: boolean };

export class TurnRunner {
  private readonly completionWaiters = new Map<string, Array<{ turnId: string; resolve: (value: any) => void; reject: (error: unknown) => void }>>();
  private readonly completedTurns = new Map<string, { result?: TurnResult; error?: BridgeError }>();
  private readonly activeTurns = new Map<string, string>();
  private readonly unobservedTurns = new Set<string>();
  private readonly queue = new QueueManager();

  constructor(private readonly client: AppServerClient) {
    client.onNotification((message) => this.onNotification(message));
  }

  async start(chatId: string, message: string, overrides: ExecutionOverrides, waitForCompletion: boolean, timeoutMs: number): Promise<TurnResult> {
    this.activeTurns.set(chatId, "starting");
    try {
      const result = await this.client.request<any>("turn/start", turnStartParams(chatId, message, overrides));
      const turnId = getTurnId(result?.turn) ?? result?.turnId;
      if (!turnId) throw new BridgeError("codex_app_server_error", "Codex did not return a turn ID", { response: result });
      this.activeTurns.set(chatId, turnId);
      return this.finish(chatId, turnId, waitForCompletion, timeoutMs);
    } catch (error) {
      if (this.activeTurns.get(chatId) === "starting") this.activeTurns.delete(chatId);
      throw error;
    }
  }

  async steer(chatId: string, turnId: string, message: string, waitForCompletion: boolean, timeoutMs: number): Promise<TurnResult> {
    await this.client.request("turn/steer", steerParams(chatId, turnId, message));
    return this.finish(chatId, turnId, waitForCompletion, timeoutMs);
  }

  async reconcile(result: TurnResult): Promise<TurnResult> {
    if (result.status !== "running") return result;

    try {
      this.completedTurns.delete(`${result.chatId}:${result.turnId}`);
      const response = await this.client.request<any>("thread/read", { threadId: result.chatId, includeTurns: true });
      const thread = response?.thread;
      if (!thread) return result;

      const turn = (thread.turns ?? []).find((candidate: any) => getTurnId(candidate) === result.turnId);
      const turnStatus = statusType(turn?.status);
      const status: TurnResult["status"] = turnStatus === "completed"
        ? "completed"
        : turnStatus === "failed" || turnStatus === "systemError"
          ? "failed"
          : turnStatus === "interrupted"
            ? "interrupted"
            : turnStatus === "inProgress" || turnStatus === "active"
              ? "running"
              : nativeStatus(thread.status);

      if (status === "running") return { ...result, status };
      const reconciled = { ...result, status };
      delete reconciled.timedOut;
      this.settleActiveTurn(result.chatId, result.turnId);
      return reconciled;
    } catch {
      return result;
    }
  }

  enqueue(chatId: string, message: string, overrides: ExecutionOverrides, waitForCompletion: boolean, timeoutMs: number): Promise<TurnResult> {
    return this.queue.enqueue(chatId, { message, overrides, waitForCompletion, timeoutMs });
  }

  isQueued(chatId: string): boolean { return this.queue.has(chatId); }
  isActive(chatId: string): boolean { return this.activeTurns.has(chatId); }
  activeTurnId(chatId: string): string | undefined {
    const id = this.activeTurns.get(chatId);
    return id && id !== "starting" ? id : undefined;
  }

  private finish(chatId: string, turnId: string, waitForCompletion: boolean, timeoutMs: number): Promise<TurnResult> {
    const completed = this.completedTurns.get(`${chatId}:${turnId}`);
    if (completed) {
      this.completedTurns.delete(`${chatId}:${turnId}`);
      if (this.activeTurns.get(chatId) === turnId) this.activeTurns.delete(chatId);
      this.startNext(chatId);
      return completed.error ? Promise.reject(completed.error) : Promise.resolve(completed.result!);
    }
    const key = `${chatId}:${turnId}`;
    if (!waitForCompletion) {
      this.unobservedTurns.add(key);
      return Promise.resolve({ chatId, turnId, status: "running" });
    }
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout;
      const waiter = {
        turnId,
        resolve: (value: TurnResult) => { clearTimeout(timer); resolve(value); },
        reject: (error: unknown) => { clearTimeout(timer); reject(error); },
      };
      const waiters = this.completionWaiters.get(chatId) ?? [];
      waiters.push(waiter);
      this.completionWaiters.set(chatId, waiters);
      timer = setTimeout(() => {
        const current = this.completionWaiters.get(chatId) ?? [];
        const remaining = current.filter((currentWaiter) => currentWaiter !== waiter);
        if (remaining.length) this.completionWaiters.set(chatId, remaining);
        else this.completionWaiters.delete(chatId);
        this.unobservedTurns.add(key);
        waiter.resolve({ chatId, turnId, status: "running", timedOut: true });
      }, timeoutMs);
    });
  }

  private onNotification(message: any): void {
    if (message.method !== "turn/completed") return;
    const params = message.params ?? {};
    const chatId = params.threadId ?? params.thread_id;
    const turn = params.turn ?? params;
    const turnId = getTurnId(turn);
    if (!chatId || !turnId) return;
    const activeTurnId = this.activeTurns.get(chatId);
    const ownedTurn = activeTurnId === "starting" || activeTurnId === turnId;
    if (activeTurnId === turnId) this.activeTurns.delete(chatId);
    const key = `${chatId}:${turnId}`;
    const unobserved = this.unobservedTurns.delete(key);
    const status = statusType(turn.status);
    const waiters = this.completionWaiters.get(chatId) ?? [];
    const matching = waiters.filter((waiter) => waiter.turnId === turnId);
    const remaining = waiters.filter((waiter) => waiter.turnId !== turnId);
    if (remaining.length) this.completionWaiters.set(chatId, remaining);
    else this.completionWaiters.delete(chatId);
    const error = status === "interrupted" ? new BridgeError("turn_interrupted", "Codex interrupted the turn", { chatId, turnId, error: turn.error }) : status === "failed" || status === "systemError" ? new BridgeError("turn_failed", "Codex failed the turn", { chatId, turnId, error: turn.error }) : undefined;
    const result = error ? undefined : { chatId, turnId, status: "completed" as const, finalMessage: finalMessage(turn) };
    if (!matching.length && ownedTurn && !unobserved) this.completedTurns.set(key, { result, error });
    for (const waiter of matching) {
      if (error) waiter.reject(error);
      else waiter.resolve(result!);
    }
    if (activeTurnId === undefined || activeTurnId === turnId) this.startNext(chatId);
  }

  private settleActiveTurn(chatId: string, turnId: string): void {
    const key = `${chatId}:${turnId}`;
    this.completedTurns.delete(key);
    this.unobservedTurns.delete(key);
    if (this.activeTurns.get(chatId) === turnId) this.activeTurns.delete(chatId);
    this.startNext(chatId);
  }

  private startNext(chatId: string): void {
    if (this.activeTurns.has(chatId)) return;
    const next = this.queue.shift(chatId);
    if (!next) return;
    void this.start(chatId, next.message, next.overrides, next.waitForCompletion, next.timeoutMs)
      .then((result) => this.reconcile(result))
      .then(next.resolve, next.reject)
      .finally(() => {
        if (!this.activeTurns.has(chatId)) this.startNext(chatId);
      });
  }
}

function finalMessage(turn: any): string | undefined {
  const items = turn.items ?? [];
  const final = [...items].reverse().find((item: any) => item.type === "agentMessage" && (item.phase === undefined || item.phase === "finalAnswer" || item.phase === "final_answer"));
  return final?.text;
}
