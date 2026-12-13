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

export type DeliveredInstruction = { from: string; instruction: string; sentAt: number; reply?: boolean };

export type WaitOutcome =
  | { status: "received"; from: string; instruction: string; sentAt: string; next_action: "wait_for_instructions" }
  | { status: "received"; from: string; instruction: string; sentAt: string; reply: true }
  | { status: "timeout"; seconds: number }
  | { status: "aborted" }
  | { status: "killed"; message: string };

// waiting  = parked in wait_for_instructions
// thinking = received an instruction and is working on it
// idle     = seen recently, not parked and not working
export type AgentState = "waiting" | "thinking" | "idle";

export type AgentListing = {
  id: string;
  state: AgentState;
  waiting: boolean;
  pendingInstructions: number;
  lastActivity: string;
};

export type SendOptions = { kill?: boolean; reply?: boolean };

export type SendOutcome = {
  delivered: "waiting" | "queued" | "killed";
  queued: number;
};

type Waiter = { resolve(outcome: WaitOutcome): void };

type AgentSlot = {
  id: string;
  createdAt: number;
  lastActivity: number;
  queue: DeliveredInstruction[];
  thinkingSince?: number;
  // Per sender: the last instruction handed out that wants a result back, until that result arrives.
  unanswered: Map<string, DeliveredInstruction>;
};

const RESENT_NOTE = "[UltraVibe] Resent: this was delivered to you before, but no result came back (your chat may have stopped). If you already finished it, just send the result back now.\n\n";

export class InstructionHub {
  private readonly slots = new Map<string, AgentSlot>();
  private readonly waiters = new Map<string, Waiter[]>();

  private slot(id: string): AgentSlot {
    const now = Date.now();
    let slot = this.slots.get(id);
    if (!slot) {
      this.prune();
      slot = { id, createdAt: now, lastActivity: now, queue: [], unanswered: new Map() };
      this.slots.set(id, slot);
    }
    slot.lastActivity = now;
    return slot;
  }

  // Parks until a matching instruction arrives, the timeout elapses, the
  // coordinator kills the agent, or the client disconnects (AbortSignal from
  // the MCP request). onProgress is invoked immediately and then every 30s so
  // the client can keep-alive the call with MCP progress notifications.
  waitFor(id: string, seconds: number, signal?: AbortSignal, onProgress?: (elapsedSeconds: number, totalSeconds: number) => void): Promise<WaitOutcome> {
    const slot = this.slot(id);
    slot.thinkingSince = undefined;
    // A result is still owed and its sender is still waiting: the agent lost the instruction
    // (its chat stopped, or the client dropped the call that carried it), so hand it out again.
    // Newer queued work goes first and replaces the record, so a silent agent cannot starve it.
    const next = slot.queue.shift();
    let lost: DeliveredInstruction | undefined;
    for (const [sender, owed] of next ? [] : slot.unanswered) {
      if (this.slots.has(sender)) {
        lost = owed;
        break;
      }
      slot.unanswered.delete(sender); // that sender is gone
    }
    if (lost) logEvent("INFO", "instructions.resend", { id, from: lost.from });
    const queued = next ?? (lost && { ...lost, instruction: RESENT_NOTE + lost.instruction });
    if (queued) {
      if (next) trackAnswer(slot, next);
      // Picked up an instruction that was sent while nobody was parked: it is
      // now working on it, so the id shows as thinking until it waits again.
      // A reply is a result, not work.
      slot.thinkingSince = queued.reply ? undefined : Date.now();
      slot.lastActivity = Date.now();
      return Promise.resolve(received(queued));
    }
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
      const waiter: Waiter = { resolve: (outcome) => settle(outcome) };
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
  // wait_for_instructions call. With kill:true the agent is stopped right away
  // (parked waiters resolve with {status:'killed'}) and its ID is freed.
  send(id: string, instruction: string, from: string, options: SendOptions = {}): SendOutcome {
    if (options.kill === true) return this.kill(id, from);

    const slot = this.slot(id);
    // Tell the subagent to come back for more work on the same ID once it has
    // finished this instruction; the coordination keeps going until killed.
    // Replies carry no directive, or the two sides would ask each other to reply forever.
    const reply = options.reply === true;
    const trimmed = instruction.slice(0, MAX_INSTRUCTION_CHARS);
    const text = reply ? trimmed : continueDirective(trimmed, id, from);
    const list = this.waiters.get(id);
    const parked = list !== undefined && list.length > 0;
    if (!parked && slot.queue.length >= MAX_QUEUED_PER_ID) {
      throw new BridgeError("instruction_queue_full", `Agent "${id}" already has ${slot.queue.length} instructions queued; wait for it to consume them.`);
    }
    // A sender that wants a result exists from now on, so the instruction can be resent while it waits.
    if (!reply && from !== "anonymous") this.slot(from);
    // A result coming back settles what its sender owed.
    const sender = this.slots.get(from);
    if (reply) sender?.unanswered.delete(id);
    if (parked) {
      const waiter = list.shift()!;
      if (list.length === 0) this.waiters.delete(id);
      slot.thinkingSince = reply ? undefined : Date.now();
      slot.lastActivity = Date.now();
      logEvent("INFO", "instructions.deliver", { id, from, mode: "waiting" });
      const delivered = { from, instruction: text, sentAt: Date.now(), reply };
      trackAnswer(slot, delivered);
      waiter.resolve(received(delivered));
      return { delivered: "waiting", queued: 0 };
    }
    slot.queue.push({ from, instruction: text, sentAt: Date.now(), reply });
    logEvent("INFO", "instructions.deliver", { id, from, mode: "queued", queue: slot.queue.length });
    return { delivered: "queued", queued: slot.queue.length };
  }

  // Stops the agent: any parked waiter returns {status:'killed'}, queued
  // instructions are dropped, and the ID is forgotten (freed for reuse).
  private kill(id: string, from: string): SendOutcome {
    const waiters = this.waiters.get(id) ?? [];
    this.waiters.delete(id);
    const slot = this.slots.get(id);
    this.slots.delete(id);
    for (const waiter of waiters) {
      waiter.resolve({ status: "killed", message: `Stop immediately: agent "${id}" was killed by ${from}. Do not continue this task.` });
    }
    logEvent("INFO", "instructions.kill", { id, from, waiters: waiters.length, dropped: slot?.queue.length ?? 0 });
    return { delivered: "killed", queued: 0 };
  }

  // Every agent seen in the last few minutes, most recent first.
  list(): AgentListing[] {
    this.prune();
    const now = Date.now();
    return [...this.slots.values()]
      .filter((slot) => now - slot.lastActivity <= RECENT_ACTIVITY_MS || (this.waiters.get(slot.id)?.length ?? 0) > 0)
      .sort((a, b) => b.lastActivity - a.lastActivity)
      .map((slot) => {
        const waiting = (this.waiters.get(slot.id)?.length ?? 0) > 0;
        const thinking = !waiting && slot.thinkingSince !== undefined && now - slot.thinkingSince < RECENT_ACTIVITY_MS;
        const state: AgentState = waiting ? "waiting" : thinking ? "thinking" : "idle";
        return {
          id: slot.id,
          state,
          waiting,
          pendingInstructions: slot.queue.length,
          lastActivity: new Date(slot.lastActivity).toISOString(),
        };
      });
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

function trackAnswer(slot: AgentSlot, instruction: DeliveredInstruction): void {
  if (!instruction.reply && instruction.from !== "anonymous") slot.unanswered.set(instruction.from, instruction);
}

function received(instruction: DeliveredInstruction): WaitOutcome {
  const base = { status: "received" as const, from: instruction.from, instruction: instruction.instruction, sentAt: new Date(instruction.sentAt).toISOString() };
  return instruction.reply ? { ...base, reply: true } : { ...base, next_action: "wait_for_instructions" };
}

// Appended to every non-kill, non-reply instruction so the subagent loops
// instead of stopping: finish the task, reply to a named sender, then park on
// the same ID again.
function continueDirective(instruction: string, id: string, from: string): string {
  const replyStep = from === "anonymous"
    ? ""
    : ` first send your result back with send_instruction(id: ${JSON.stringify(from)}, instruction: <your result>, reply: true, from: ${JSON.stringify(id)}), then`;
  return `${instruction}\n\n---\n[UltraVibe] Pass agent_id: ${JSON.stringify(id)} to every tool that takes it, so your work shows as yours. When this task is finished,${replyStep} call wait_for_instructions again with id "${id}" to receive your next instruction. Keep doing that until a kill instruction stops you.`;
}

// One hub per server process: every MCP client connected to this server sees
// the same agents, so two chats can rendezvous.
export const instructionHub = new InstructionHub();
