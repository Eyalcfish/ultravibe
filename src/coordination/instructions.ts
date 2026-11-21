// Inter-agent instruction passing between concurrent MCP clients (e.g. two
// Gemini chats attached to the same server): one chat parks in
// wait_for_instructions, another chat discovers it with read_IDs and wakes it
// with send_instruction.
//
// In Node the wait is a parked Promise rather than a thread or goroutine: the
// event loop continues serving every other client while the request hangs, so
// a waiting agent costs nothing but a timer and a resolver.
import { BridgeError } from "../types/public-api.js";
import { logEvent } from "../logging/logger.js";

export const DEFAULT_WAIT_SECONDS = 45;
export const MAX_WAIT_SECONDS = 600;
// MCP progress notifications while parked: every 30 seconds (plus one
// immediately) so the client can show that the wait is alive.
const PROGRESS_INTERVAL_MS = 30_000;
const RECENT_ACTIVITY_MS = 10 * 60 * 1000;
const MAX_QUEUED_PER_ID = 50;
const MAX_INSTRUCTION_CHARS = 64_000;
const MAX_TRACKED_IDS = 500;

export type DeliveredInstruction = { from: string; instruction: string; sentAt: number };

export type WaitOutcome =
  | { status: "received"; from: string; instruction: string; sentAt: string }
  | { status: "timeout"; seconds: number }
  | { status: "aborted" };

export type AgentListing = {
  id: string;
  waiting: boolean;
  pendingInstructions: number;
  lastActivity: string;
};

type Waiter = { resolve(instruction: DeliveredInstruction): void };

type AgentSlot = {
  id: string;
  createdAt: number;
  lastActivity: number;
  queue: DeliveredInstruction[];
};

export class InstructionHub {
  private readonly slots = new Map<string, AgentSlot>();
  private readonly waiters = new Map<string, Waiter[]>();

  private slot(id: string): AgentSlot {
    const now = Date.now();
    let slot = this.slots.get(id);
    if (!slot) {
      this.prune();
      slot = { id, createdAt: now, lastActivity: now, queue: [] };
      this.slots.set(id, slot);
    }
    slot.lastActivity = now;
    return slot;
  }

  // Parks until a matching instruction arrives, the timeout elapses, or the
  // client disconnects (AbortSignal from the MCP request). onProgress is
  // invoked immediately and then every 30s so the client can keep-alive the
  // call with MCP progress notifications.
  waitFor(id: string, seconds: number, signal?: AbortSignal, onProgress?: (elapsedSeconds: number, totalSeconds: number) => void): Promise<WaitOutcome> {
    const slot = this.slot(id);
    const queued = slot.queue.shift();
    if (queued) return Promise.resolve(received(queued));
    if (signal?.aborted) return Promise.resolve({ status: "aborted" } as WaitOutcome);

    const boundedSeconds = Math.min(Math.max(Math.round(seconds), 1), MAX_WAIT_SECONDS);
    return new Promise<WaitOutcome>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let progressTimer: NodeJS.Timeout | undefined;
      const startedAt = Date.now();
      const report = (): void => {
        try {
          onProgress?.(Math.floor((Date.now() - startedAt) / 1000), boundedSeconds);
        } catch {
          // Progress reporting is best-effort; never break the wait.
        }
      };
      const settle = (outcome: WaitOutcome): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (progressTimer) clearInterval(progressTimer);
        signal?.removeEventListener("abort", onAbort);
        const list = this.waiters.get(id);
        if (list) {
          const index = list.indexOf(waiter);
          if (index >= 0) list.splice(index, 1);
          if (list.length === 0) this.waiters.delete(id);
        }
        resolve(outcome);
      };
      const onAbort = (): void => settle({ status: "aborted" });
      const waiter: Waiter = { resolve: (instruction) => settle(received(instruction)) };
      timer = setTimeout(() => settle({ status: "timeout", seconds: boundedSeconds }), boundedSeconds * 1000);
      progressTimer = setInterval(report, PROGRESS_INTERVAL_MS);
      const list = this.waiters.get(id) ?? [];
      list.push(waiter);
      this.waiters.set(id, list);
      signal?.addEventListener("abort", onAbort, { once: true });
      logEvent("INFO", "instructions.wait", { id, seconds: boundedSeconds, waiting: list.length });
      report();
    });
  }

  // Wakes a parked agent immediately, or queues the instruction for its next
  // wait_for_instructions call.
  send(id: string, instruction: string, from: string): { delivered: "waiting" | "queued"; queued: number } {
    const slot = this.slot(id);
    const text = instruction.slice(0, MAX_INSTRUCTION_CHARS);
    const list = this.waiters.get(id);
    if (list && list.length > 0) {
      const waiter = list.shift()!;
      if (list.length === 0) this.waiters.delete(id);
      logEvent("INFO", "instructions.deliver", { id, from, mode: "waiting" });
      waiter.resolve({ from, instruction: text, sentAt: Date.now() });
      return { delivered: "waiting", queued: 0 };
    }
    if (slot.queue.length >= MAX_QUEUED_PER_ID) {
      throw new BridgeError("instruction_queue_full", `Agent "${id}" already has ${slot.queue.length} instructions queued; wait for it to consume them.`);
    }
    slot.queue.push({ from, instruction: text, sentAt: Date.now() });
    logEvent("INFO", "instructions.deliver", { id, from, mode: "queued", queue: slot.queue.length });
    return { delivered: "queued", queued: slot.queue.length };
  }

  // Every agent seen in the last few minutes, most recent first.
  list(): AgentListing[] {
    this.prune();
    const now = Date.now();
    return [...this.slots.values()]
      .filter((slot) => now - slot.lastActivity <= RECENT_ACTIVITY_MS || (this.waiters.get(slot.id)?.length ?? 0) > 0)
      .sort((a, b) => b.lastActivity - a.lastActivity)
      .map((slot) => ({
        id: slot.id,
        waiting: (this.waiters.get(slot.id)?.length ?? 0) > 0,
        pendingInstructions: slot.queue.length,
        lastActivity: new Date(slot.lastActivity).toISOString(),
      }));
  }

  private prune(): void {
    if (this.slots.size < MAX_TRACKED_IDS) return;
    const now = Date.now();
    for (const [id, slot] of this.slots) {
      const idle = now - slot.lastActivity > RECENT_ACTIVITY_MS;
      const busy = (this.waiters.get(id)?.length ?? 0) > 0 || slot.queue.length > 0;
      if (idle && !busy) this.slots.delete(id);
    }
  }
}

function received(instruction: DeliveredInstruction): WaitOutcome {
  return {
    status: "received",
    from: instruction.from,
    instruction: instruction.instruction,
    sentAt: new Date(instruction.sentAt).toISOString(),
  };
}

// One hub per server process: every MCP client connected to this server sees
// the same agents, so two chats can rendezvous.
export const instructionHub = new InstructionHub();
