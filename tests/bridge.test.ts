import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, expect, it } from "vitest";
import { AppServerClient } from "../src/codex/app-server-client.js";
import { nativeStatus, statusDescription, threadStartParams } from "../src/codex/protocol-adapter.js";
import { readChat, readDeepChat } from "../src/codex/thread-reader.js";
import { TurnRunner } from "../src/codex/turn-runner.js";
import { openRegistry } from "../src/registry/db.js";
import { validateCwd } from "../src/validation/paths.js";
import { buildSearch, parseDateRange } from "../src/validation/search.js";
import { BridgeError } from "../src/types/public-api.js";
import { temporaryDirectory } from "./temp.js";

class FakeCodex extends AppServerClient {
  readonly threads = new Map<string, any>();
  readonly calls: Array<{ method: string; params: any }> = [];
  completeTurns = true;
  failedStarts = 0;
  turnPages?: any[][];
  private next = 1;

  constructor() { super({ command: "unused", args: [] }); }

  override async start(): Promise<void> {}

  override async request<T = any>(method: string, params?: any): Promise<T> {
    this.calls.push({ method, params });
    if (method === "model/list") return { data: [{ id: "model-a", model: "model-a", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }] } as T;
    if (method === "thread/start") {
      const id = "chat-1";
      this.threads.set(id, { id, cwd: params.cwd, name: undefined, status: { type: "idle" }, turns: [] });
      return { thread: this.threads.get(id) } as T;
    }
    if (method === "thread/read") {
      const thread = this.threads.get(params.threadId);
      if (!thread) throw new BridgeError("chat_not_found", "missing");
      return { thread } as T;
    }
    if (method === "thread/turns/list" && this.turnPages) {
      const index = params.cursor === undefined ? 0 : Number(params.cursor);
      return {
        data: this.turnPages[index],
        nextCursor: index + 1 < this.turnPages.length ? String(index + 1) : undefined,
      } as T;
    }
    if (method === "thread/resume") return { thread: this.threads.get(params.threadId) } as T;
    if (method === "turn/start") {
      if (this.failedStarts > 0) {
        this.failedStarts -= 1;
        throw new BridgeError("codex_app_server_error", "turn could not start");
      }
      const thread = this.threads.get(params.threadId);
      const turn: any = { id: `turn-${this.next++}`, status: { type: "inProgress" }, startedAt: Date.now() / 1000, items: [{ type: "userMessage", content: [{ type: "text", text: params.input[0].text }] }] };
      thread.status = { type: "active" }; thread.turns.push(turn); thread.activeTurn = turn;
      if (this.completeTurns) queueMicrotask(() => {
        turn.status = { type: "completed" }; turn.items.push({ type: "agentMessage", text: `done: ${params.input[0].text}`, phase: "finalAnswer" }); thread.status = { type: "idle" }; delete thread.activeTurn;
        this.emit({ method: "turn/completed", params: { threadId: params.threadId, turn } });
      });
      return { turn } as T;
    }
    if (method === "thread/name/set") { this.threads.get(params.threadId).name = params.name; return {} as T; }
    if (method === "turn/steer") return {} as T;
    if (method === "thread/list") return { data: [...this.threads.values()] } as T;
    throw new Error(`Unexpected method ${method}`);
  }

  emit(message: any): void { (this as any).notificationHandlers?.forEach?.((handler: any) => handler(message)); }
}

function createAppServer(respondToRequests: boolean): ChildProcessWithoutNullStreams {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    exitCode: null,
    kill() { return true; },
  }) as unknown as ChildProcessWithoutNullStreams;
  let input = "";
  stdin.on("data", (chunk) => {
    input += String(chunk);
    const lines = input.split("\n");
    input = lines.pop() ?? "";
    for (const line of lines) {
      const message = JSON.parse(line);
      if (message.id === 0 || respondToRequests) {
        stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { ok: true } })}\n`);
      }
    }
  });
  return child;
}

describe("validation and adapter", () => {
  it("rejects invalid cwd before Codex is called", () => {
    expect(() => validateCwd("relative/path")).toThrowError(BridgeError);
    const file = join(temporaryDirectory("bridge-"), "file");
    writeFileSync(file, "x");
    expect(() => validateCwd(file)).toThrowError(/directory/);
  });

  it("passes only model and reasoning effort to Codex when creating a chat", () => {
    expect(threadStartParams("/tmp/project", { model: "model-a", reasoningEffort: "high" })).toEqual({
      cwd: "/tmp/project", model: "model-a", effort: "high",
    });
  });

  it("explains unloaded threads without conflating them with unknown statuses", () => {
    expect(nativeStatus({ type: "notLoaded" })).toBe("unloaded");
    expect(statusDescription("unloaded")).toMatch(/stored in Codex/);
    expect(nativeStatus({ type: "futureStatus" })).toBe("unknown");
    expect(nativeStatus(undefined)).toBe("unknown");
  });

  it("preserves the native status name for callers that need the exact protocol value", async () => {
    const client = new FakeCodex();
    const created = await client.request<any>("thread/start", { cwd: "/tmp" });
    created.thread.status = { type: "notLoaded" };

    const chat = await readChat(client, { chatId: created.thread.id });

    expect(chat).toMatchObject({ status: "unloaded", codexStatus: "notLoaded" });
  });

  it("reports invalid regex and date ranges cleanly", () => {
    expect(() => buildSearch("[", "regex")).toThrowError(/regular expression/);
    expect(() => parseDateRange("2026-08-02", "2026-08-01")).toThrowError(/earlier/);
  });
});

describe("Codex-backed history and manual takeover", () => {
  it("reads manual additions from Codex and continues the same thread", async () => {
    const client = new FakeCodex();
    const runner = new TurnRunner(client);
    const created = await client.request<any>("thread/start", { cwd: "/tmp" });
    const chatId = created.thread.id;
    const first = await runner.start(chatId, "investigate playlist covers", {}, true, 1000);
    expect(first.status).toBe("completed");

    const thread = client.threads.get(chatId);
    const manualTurn = { id: "manual-turn", status: { type: "completed" }, startedAt: Date.now() / 1000, items: [
      { type: "userMessage", content: [{ type: "text", text: "I also checked this in the Codex app" }] },
      { type: "agentMessage", text: "I saw your manual addition.", phase: "finalAnswer" },
    ] };
    thread.turns.push(manualTurn);
    const current = await readChat(client, { chatId });
    expect(current.messages.some((message) => message.text.includes("manual addition"))).toBe(true);

    const second = await runner.start(chatId, "continue from the manual work", {}, true, 1000);
    expect(second.chatId).toBe(chatId);
    expect(client.calls.filter((call) => call.method === "turn/start").at(-1)?.params.threadId).toBe(chatId);
  });

  it("keeps get_chat limited to user and AI messages while deep chat retains execution details", async () => {
    const client = new FakeCodex();
    const created = await client.request<any>("thread/start", { cwd: "/tmp" });
    const thread = created.thread;
    thread.turns.push({ id: "turn-1", status: { type: "completed" }, startedAt: Date.now() / 1000, items: [
      { type: "userMessage", content: [{ type: "text", text: "check the project" }] },
      { type: "commandExecution", command: "rg TODO" },
      { type: "commandExecutionResult", output: "src/app.ts: TODO" },
      { type: "agentMessage", text: "I found one TODO.", phase: "finalAnswer" },
    ] });

    const chat = await readChat(client, { chatId: thread.id });
    expect(chat).toEqual({ messages: [
      expect.objectContaining({ role: "user", text: "check the project" }),
      expect.objectContaining({ role: "assistant", text: "I found one TODO." }),
    ], status: "idle", statusDescription: "The thread is loaded in Codex and is not currently running.", codexStatus: "idle" });
    expect(chat.messages[0]).not.toHaveProperty("turnId");
    expect(chat.messages[0]).not.toHaveProperty("kind");

    const deep = await readDeepChat(client, { chatId: thread.id });
    expect(deep.messages.map((message) => message.kind)).toEqual(["userMessage", "commandExecution", "commandExecutionResult", "agentMessage"]);
    expect(deep.status).toBe("idle");
  });

  it("excludes the entire cursor turn when reading messages after a turn", async () => {
    const client = new FakeCodex();
    const created = await client.request<any>("thread/start", { cwd: "/tmp" });
    created.thread.turns.push(
      { id: "turn-1", status: "completed", items: [
        { type: "userMessage", text: "first question" },
        { type: "agentMessage", text: "first answer", phase: "finalAnswer" },
      ] },
      { id: "turn-2", status: "completed", items: [
        { type: "userMessage", text: "second question" },
        { type: "agentMessage", text: "second answer", phase: "finalAnswer" },
      ] },
    );

    const chat = await readChat(client, { chatId: created.thread.id, afterTurnId: "turn-1" });
    const deep = await readDeepChat(client, { chatId: created.thread.id, afterTurnId: "turn-1" });

    expect(chat.messages.map((message) => message.text)).toEqual(["second question", "second answer"]);
    expect(deep.messages.map((message) => message.text)).toEqual(["second question", "second answer"]);
  });

  it("loads every page when full turn history is paginated", async () => {
    const client = new FakeCodex();
    const created = await client.request<any>("thread/start", { cwd: "/tmp" });
    created.thread.turns.push({ id: "placeholder", itemsView: "notLoaded", items: [] });
    client.turnPages = [
      [{ id: "turn-1", status: "completed", items: [{ type: "agentMessage", text: "page one" }] }],
      [{ id: "turn-2", status: "completed", items: [{ type: "agentMessage", text: "page two" }] }],
    ];

    const chat = await readChat(client, { chatId: created.thread.id });

    expect(chat.messages.map((message) => message.text)).toEqual(["page one", "page two"]);
    expect(client.calls.filter((call) => call.method === "thread/turns/list")).toHaveLength(2);
  });

  it("keeps bridge discovery metadata across registry restarts without transcript data", () => {
    const directory = temporaryDirectory("bridge-db-");
    const filename = join(directory, "bridge.sqlite");
    const first = openRegistry(filename); first.register("bridge-chat"); first.close();
    const second = openRegistry(filename);
    expect(second.has("bridge-chat")).toBe(true);
    expect(second.has("manual-chat")).toBe(false);
    second.close();
  });

  it("reconciles a timed-out result after Codex interrupts the turn", async () => {
    const client = new FakeCodex();
    client.completeTurns = false;
    const runner = new TurnRunner(client);
    const created = await client.request<any>("thread/start", { cwd: "/tmp" });
    const chatId = created.thread.id;
    const initial = await runner.start(chatId, "long-running task", {}, true, 1);
    expect(initial.status).toBe("running");

    const thread = client.threads.get(chatId);
    const turn = thread.turns[0];
    turn.status = "interrupted";
    thread.status = { type: "notLoaded" };
    delete thread.activeTurn;

    const current = await runner.reconcile(initial);
    expect(current).toMatchObject({ chatId, turnId: turn.id, status: "interrupted" });
    expect(current.timedOut).toBeUndefined();
  });

  it("continues queued work after a queued turn fails to start", async () => {
    const client = new FakeCodex();
    client.completeTurns = false;
    const runner = new TurnRunner(client);
    const created = await client.request<any>("thread/start", { cwd: "/tmp" });
    const chatId = created.thread.id;
    const active = await runner.start(chatId, "active", {}, false, 1000);
    client.failedStarts = 1;
    const failed = runner.enqueue(chatId, "fails", {}, false, 1000);
    const next = runner.enqueue(chatId, "continues", {}, false, 1000);

    const firstTurn = created.thread.turns[0];
    firstTurn.status = "completed";
    created.thread.status = { type: "idle" };
    delete created.thread.activeTurn;
    client.emit({ method: "turn/completed", params: { threadId: chatId, turn: firstTurn } });

    await expect(failed).rejects.toMatchObject({ code: "codex_app_server_error" });
    await expect(next).resolves.toMatchObject({ chatId, status: "running" });
    expect(active.turnId).toBe(firstTurn.id);
    expect(client.calls.filter((call) => call.method === "turn/start")).toHaveLength(3);
  });
});

describe("app-server process failures", () => {
  it("does not expose tunnel control-plane credentials to Codex", async () => {
    const child = createAppServer(true);
    let childEnvironment: NodeJS.ProcessEnv | undefined;
    const client = new AppServerClient({
      command: "unused",
      args: [],
      env: {
        CONTROL_PLANE_API_KEY: "must-not-be-forwarded",
        CONTROL_PLANE_TUNNEL_ID: "must-not-be-forwarded",
        CODEX_HOME: "/safe/codex-home",
      },
      spawnProcess: (_command, _args, options) => {
        childEnvironment = options.env;
        return child;
      },
    });

    await client.start();
    expect(childEnvironment).toMatchObject({ CODEX_HOME: "/safe/codex-home" });
    expect(childEnvironment).not.toHaveProperty("CONTROL_PLANE_API_KEY");
    expect(childEnvironment).not.toHaveProperty("CONTROL_PLANE_TUNNEL_ID");
    client.close();
  });

  it("rejects an in-flight request after an input-pipe failure and can restart", async () => {
    const firstChild = createAppServer(false);
    const children = [firstChild, createAppServer(true)];
    const client = new AppServerClient({
      command: "unused",
      args: [],
      spawnProcess: () => {
        const child = children.shift();
        if (!child) throw new Error("Unexpected app-server restart");
        return child;
      },
    });

    const pending = client.request("thread/list");
    firstChild.stdin.emit("error", new Error("broken pipe"));
    await expect(pending).rejects.toMatchObject({ code: "codex_app_server_error", message: "Codex app-server input pipe failed" });
    await expect(client.request("thread/list")).resolves.toEqual({ ok: true });
    client.close();
  });
});
