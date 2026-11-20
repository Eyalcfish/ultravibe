import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { validateCwd } from "../validation/paths.js";
import { validateCreateSettings, validateExecutionValues, validateTimeout } from "../validation/execution-settings.js";
import { BridgeError, type CreateChatInput, type FindChatsInput, type GetChatInput, type GetDeepChatInput, type SendMessageInput } from "../types/public-api.js";
import { AppServerClient } from "../codex/app-server-client.js";
import { threadStartParams, nativeStatus, statusDescription, statusType } from "../codex/protocol-adapter.js";
import { readChat, readDeepChat } from "../codex/thread-reader.js";
import { TurnRunner } from "../codex/turn-runner.js";
import type { BridgeRegistry } from "../registry/db.js";
import { errorDetails, logEvent, type LogDetails } from "../logging/logger.js";
import { errorResponse, isRecord, objectResponse } from "./result.js";

type CodexModel = {
  id: string;
  description?: string;
  supportedReasoningEfforts: string[];
};

export async function createMcpServer(client: AppServerClient, registry: BridgeRegistry): Promise<McpServer> {
  const catalog = await loadCatalog(client);
  return createMcpServerFromCatalog(client, registry, catalog);
}

export function createMcpServerFromCatalog(client: AppServerClient, registry: BridgeRegistry, catalog: CodexModel[]): McpServer {
  const modelIds = catalog.map((model) => model.id) as [string, ...string[]];
  const efforts = [...new Set(catalog.flatMap((model) => model.supportedReasoningEfforts))].sort() as [string, ...string[]];
  const modelSchema = z.enum(modelIds).describe(`Exact installed Codex model identifier. Supported: ${modelIds.join(", ")}.`);
  const effortSchema = z.enum(efforts).describe(`Reasoning effort. Model-specific support: ${catalog.map((model) => `${model.id}=[${model.supportedReasoningEfforts.join(", ")}]`).join("; ")}.`);
  const executionShape = { model: modelSchema, reasoningEffort: effortSchema };
  const overridesShape = { model: modelSchema.optional(), reasoningEffort: effortSchema.optional() };
  const catalogDescription = catalog.map((model) => `${model.id}${model.description ? ` (${model.description})` : ""}: ${model.supportedReasoningEfforts.join(", ")}`).join("; ");
  const runner = new TurnRunner(client);
  const server = new McpServer({ name: "codex-chatgpt-bridge", version: "0.1.0" });

  server.registerTool("create_chat", {
    description: `Create a persistent Codex worker and send its required first message. Use for a materially new delegated task. Model and reasoning are required and come directly from the installed Codex catalog: ${catalogDescription}. Bare aliases such as luna/terra/sol are invalid.`,
    inputSchema: { cwd: z.string(), message: z.string().min(1), title: z.string().optional(), ...executionShape, waitForCompletion: z.boolean().optional(), timeoutMs: z.number().int().nonnegative().optional() },
  }, async (raw) => result("create_chat", summarizeInput("create_chat", raw), async () => {
    const input = raw as CreateChatInput;
    validateCwd(input.cwd); validateCreateSettings(input); validateTimeout(input.timeoutMs);
    validateCatalog(catalog, input.model, input.reasoningEffort);
    const threadResponse = await client.request<any>("thread/start", threadStartParams(input.cwd, input));
    const chatId = threadResponse?.thread?.id;
    if (!chatId) throw new BridgeError("codex_app_server_error", "Codex did not return a thread ID", { response: threadResponse });
    registry.register(chatId);
    const turn = await runner.reconcile(await runner.start(chatId, input.message, input, input.waitForCompletion ?? true, validateTimeout(input.timeoutMs)));
    if (input.title) await client.request("thread/name/set", { threadId: chatId, name: input.title });
    let finalMessage = turn.finalMessage;
    if (turn.status === "completed" && finalMessage === undefined) {
      const current = await readDeepChat(client, { chatId, view: "final_messages", limit: 1 });
      finalMessage = current.messages.at(-1)?.text;
    }
    return { chatId, turnId: turn.turnId, status: turn.status, ...(finalMessage !== undefined ? { finalMessage } : {}), ...(turn.timedOut ? { timedOut: true } : {}) };
  }));

  server.registerTool("send_message", {
    description: `Continue a persistent Codex worker by exact chatId. inactive_only (default) sends only when idle; queue schedules after the active turn; steer intentionally redirects the active turn and cannot include model/reasoning overrides. Optional model overrides use exact installed IDs, never luna/terra/sol aliases. Catalog: ${catalogDescription}.`,
    inputSchema: { chatId: z.string(), message: z.string().min(1), mode: z.enum(["inactive_only", "queue", "steer"]).optional(), ...overridesShape, waitForCompletion: z.boolean().optional(), timeoutMs: z.number().int().nonnegative().optional() },
  }, async (raw) => result("send_message", summarizeInput("send_message", raw), async () => sendMessage(client, runner, catalog, raw as SendMessageInput)));

  server.registerTool("get_chat", {
    description: "Read only the conversation from a Codex chat: user messages and AI messages with timestamps. The response includes normalized status, explanatory statusDescription, and the exact native Codex status in codexStatus. Native statuses commonly include notLoaded, idle, active, and systemError. Status unloaded means the persisted thread is not currently in app-server memory (history is still readable and send_message resumes it automatically); it does not mean loading failed. Always reads current history from Codex, including messages manually added in the Codex app. Use search and date filters for focused review.",
    inputSchema: { chatId: z.string(), search: z.string().optional(), searchMode: z.enum(["text", "regex"]).optional(), from: z.string().optional(), to: z.string().optional(), limit: z.number().int().positive().optional(), afterTurnId: z.string().optional() },
  }, async (raw) => result("get_chat", summarizeInput("get_chat", raw), async () => readChat(client, raw as GetChatInput)));

  server.registerTool("get_deep_chat", {
    description: "Read the complete Codex chat history, including tool calls, tool results, reasoning summaries, normalized status, explanatory statusDescription, exact native codexStatus, and metadata. Native statuses commonly include notLoaded, idle, active, and systemError. Status unloaded means the persisted thread is not currently in app-server memory, not that its history is unavailable; history can still be read and send_message resumes it automatically. Status unknown means the bridge received an unrecognized or missing status. If include is unset or empty, all message types are included. Use this only when the agent's execution details are relevant; otherwise use get_chat.",
    inputSchema: { chatId: z.string(), view: z.enum(["full", "last_turn", "final_messages", "recent"]).optional(), search: z.string().optional(), searchMode: z.enum(["text", "regex"]).optional(), from: z.string().optional(), to: z.string().optional(), limit: z.number().int().positive().optional(), afterTurnId: z.string().optional(), include: z.array(z.enum(["user", "assistant", "tool_calls", "tool_results", "reasoning_summaries"])).optional().describe("Message types to include. If unset or empty, all message types are included.") },
  }, async (raw) => result("get_deep_chat", summarizeInput("get_deep_chat", raw), async () => readDeepChat(client, raw as GetDeepChatInput)));

  server.registerTool("find_chats", {
    description: "Discover Codex chats without returning full conversation contents. Each result includes normalized status, statusDescription, and exact native codexStatus. An unloaded chat is stored but not currently resident in app-server memory; it is not a missing chat and can be resumed by send_message. An unknown status must not be interpreted as unloaded. Defaults to scope=bridge, which only shows chats created through this MCP. Use scope=all explicitly when intentionally searching all Codex history, including manually created chats; no extra confirmation is required. Resolve a result with get_chat(chatId).",
    inputSchema: { scope: z.enum(["bridge", "all"]).optional(), query: z.string().optional(), cwd: z.string().optional(), limit: z.number().int().positive().max(100).optional() },
  }, async (raw) => result("find_chats", summarizeInput("find_chats", raw), async () => findChats(client, registry, raw as FindChatsInput)));

  return server;
}

async function sendMessage(client: AppServerClient, runner: TurnRunner, catalog: CodexModel[], input: SendMessageInput): Promise<any> {
  const mode = input.mode ?? "inactive_only";
  validateExecutionValues(input);
  const timeoutMs = validateTimeout(input.timeoutMs);
  if (mode === "steer" && (input.model !== undefined || input.reasoningEffort !== undefined)) {
    throw new BridgeError("unsupported_setting", "turn/steer does not accept execution setting overrides");
  }
  let thread = await client.request<any>("thread/read", { threadId: input.chatId, includeTurns: true });
  if (!thread?.thread) throw new BridgeError("chat_not_found", `Codex thread not found: ${input.chatId}`, { chatId: input.chatId });
  let native = thread.thread;
  if (statusType(native.status) === "notLoaded") {
    thread = await client.request<any>("thread/resume", { threadId: input.chatId });
    native = thread.thread;
  }
  if (input.model !== undefined || input.reasoningEffort !== undefined) validateCatalog(catalog, input.model ?? thread.model ?? native.model, input.reasoningEffort);
  const active = activeTurn(native);
  const bridgeActive = runner.isActive(input.chatId);
  const bridgeQueued = runner.isQueued(input.chatId);
  if (mode === "inactive_only" && (nativeStatus(native.status) === "running" || active || bridgeActive || bridgeQueued)) {
    return { sent: false, reason: "agent_active", chatId: input.chatId, activeTurnId: active?.id ?? runner.activeTurnId(input.chatId) };
  }
  if (mode === "steer") {
    if (!active?.id) throw new BridgeError("no_active_turn", "No active Codex turn exists to steer", { chatId: input.chatId });
    try {
      const steered = await runner.reconcile(await runner.steer(input.chatId, active.id, input.message, input.waitForCompletion ?? true, timeoutMs));
      return { sent: true, chatId: input.chatId, turnId: active.id, status: steered.status, ...(steered.finalMessage !== undefined ? { finalMessage: steered.finalMessage } : {}), ...(steered.timedOut ? { timedOut: true } : {}) };
    } catch (error) {
      if (error instanceof BridgeError && (error.code === "turn_failed" || error.code === "turn_interrupted" || error.code === "timeout")) throw error;
      throw new BridgeError("active_turn_not_steerable", "The active Codex turn could not be steered", { cause: String(error) });
    }
  }
  if (mode === "queue" && (nativeStatus(native.status) === "running" || active || bridgeActive || bridgeQueued)) {
    const queued = await runner.enqueue(input.chatId, input.message, input, input.waitForCompletion ?? true, timeoutMs);
    return { sent: true, queued: true, ...queued };
  }
  const settings = { ...input };
  const turn = await runner.reconcile(await runner.start(input.chatId, input.message, settings, input.waitForCompletion ?? true, timeoutMs));
  let finalMessage = turn.finalMessage;
  if (turn.status === "completed" && finalMessage === undefined) {
    const current = await readDeepChat(client, { chatId: input.chatId, view: "final_messages" });
    finalMessage = current.messages.filter((message) => message.turnId === turn.turnId).at(-1)?.text;
  }
  return { sent: true, chatId: input.chatId, turnId: turn.turnId, status: turn.status, ...(finalMessage !== undefined ? { finalMessage } : {}), ...(turn.timedOut ? { timedOut: true } : {}) };
}

function validateCatalog(catalog: CodexModel[], model?: string, effort?: string): void {
  if (!model && !effort) return;
  if (effort && !model) {
    throw new BridgeError(
      "unsupported_setting",
      "A reasoning effort override requires an exact Codex model so support can be validated.",
      { reasoningEffort: effort, supportedModels: catalog.map((candidate) => candidate.id) },
    );
  }
  const selected = catalog.find((candidate) => candidate.id === model);
  const supportedModels = catalog.map((candidate) => candidate.id);
  if (model && !selected) throw new BridgeError("unsupported_model", `Unsupported Codex model \"${model}\". Supported models: ${supportedModels.join(", ")}`, { model, supportedModels });
  if (effort && selected && !selected.supportedReasoningEfforts.includes(effort)) {
    throw new BridgeError("unsupported_setting", `Unsupported reasoning effort \"${effort}\" for ${model}. Supported reasoning efforts: ${selected.supportedReasoningEfforts.join(", ")}`, { model, reasoningEffort: effort, supportedReasoningEfforts: selected.supportedReasoningEfforts });
  }
}

export async function loadCatalog(client: AppServerClient): Promise<CodexModel[]> {
  const response = await client.request<any>("model/list", { includeHidden: false });
  const values = Array.isArray(response?.data) ? response.data : [];
  const catalog: CodexModel[] = values.flatMap((candidate: any) => {
    const id = typeof candidate?.id === "string" ? candidate.id : typeof candidate?.model === "string" ? candidate.model : undefined;
    if (!id) return [];
    const supportedReasoningEfforts = Array.isArray(candidate.supportedReasoningEfforts)
      ? candidate.supportedReasoningEfforts.flatMap((option: any) => typeof option === "string" ? [option] : typeof option?.reasoningEffort === "string" ? [option.reasoningEffort] : [])
      : [];
    return [{ id, description: typeof candidate.description === "string" ? candidate.description : undefined, supportedReasoningEfforts }];
  });
  if (!catalog.length) throw new BridgeError("codex_app_server_error", "The installed Codex model catalog is empty; tool schemas cannot advertise valid model identifiers.");
  if (!catalog.some((model) => model.supportedReasoningEfforts.length > 0)) {
    throw new BridgeError("codex_app_server_error", "The installed Codex model catalog did not advertise any supported reasoning efforts.");
  }
  return catalog;
}

async function findChats(client: AppServerClient, registry: BridgeRegistry, input: FindChatsInput): Promise<any> {
  const limit = input.limit ?? 20;
  const chats: any[] = [];
  let cursor: string | undefined;
  do {
    const result = await client.request<any>("thread/list", { limit: Math.max(limit, 100), sortKey: "updated_at", sortDirection: "desc", ...(cursor ? { cursor } : {}), ...(input.query ? { searchTerm: input.query } : {}), ...(input.cwd ? { cwd: input.cwd } : {}) });
    const threads = result?.data ?? result?.threads ?? [];
    chats.push(...threads.filter((thread: any) => input.scope === "all" || registry.has(thread.id)));
    cursor = result?.nextCursor ?? undefined;
    if (input.scope === "all" || chats.length >= limit || !cursor) break;
  } while (cursor);
  return { chats: chats.slice(0, limit).map((thread: any) => {
    const status = nativeStatus(thread.status);
    return { chatId: thread.id, ...(thread.name ? { title: thread.name } : {}), cwd: String(thread.cwd ?? ""), createdAt: iso(thread.createdAt), updatedAt: iso(thread.updatedAt), status, statusDescription: statusDescription(status), codexStatus: statusType(thread.status), ...(thread.preview ? { preview: thread.preview } : {}) };
  }) };
}

function activeTurn(thread: any): any | undefined {
  return (thread?.turns ?? []).find((turn: any) => statusType(turn.status) === "inProgress" || statusType(turn.status) === "active") ?? thread?.activeTurn;
}

function iso(value: unknown): string { return typeof value === "number" ? new Date(value < 10_000_000_000 ? value * 1000 : value).toISOString() : new Date().toISOString(); }

let nextCallId = 0;

async function result(tool: string, input: LogDetails, operation: () => Promise<any>, format: (value: any) => any = textResponse): Promise<any> {
  const callId = ++nextCallId;
  const startedAt = Date.now();
  logEvent("INFO", "tool.start", { callId, tool, ...input });
  try {
    const value = await operation();
    logEvent("INFO", "tool.complete", {
      callId,
      tool,
      durationMs: Date.now() - startedAt,
      ...summarizeOutput(tool, value),
    });
    return format(value);
  } catch (error) {
    const bridgeError = error instanceof BridgeError ? error : new BridgeError("codex_app_server_error", error instanceof Error ? error.message : String(error));
    logEvent("ERROR", "tool.failed", {
      callId,
      tool,
      durationMs: Date.now() - startedAt,
      code: bridgeError.code,
      ...errorDetails(error),
      details: bridgeError.details,
    });
    return errorResponse(bridgeError.code, bridgeError.message, isRecord(bridgeError.details) ? bridgeError.details : undefined);
  }
}

function textResponse(value: any): any {
  return objectResponse(value);
}

function summarizeInput(tool: string, raw: unknown): LogDetails {
  const input = isRecord(raw) ? raw : {};
  switch (tool) {
    case "create_chat":
      return {
        cwd: input.cwd,
        model: input.model,
        reasoningEffort: input.reasoningEffort,
        title: input.title,
        waitForCompletion: input.waitForCompletion ?? true,
        timeoutMs: input.timeoutMs ?? 120_000,
        messageChars: typeof input.message === "string" ? input.message.length : undefined,
      };
    case "send_message":
      return {
        chatId: input.chatId,
        mode: input.mode ?? "inactive_only",
        model: input.model,
        reasoningEffort: input.reasoningEffort,
        waitForCompletion: input.waitForCompletion ?? true,
        timeoutMs: input.timeoutMs ?? 120_000,
        messageChars: typeof input.message === "string" ? input.message.length : undefined,
      };
    default:
      return { ...input };
  }
}

function summarizeOutput(tool: string, value: any): LogDetails {
  if (!isRecord(value)) return {};
  switch (tool) {
    case "create_chat":
    case "send_message":
      return {
        chatId: value.chatId,
        turnId: value.turnId,
        status: value.status,
        sent: value.sent,
        queued: value.queued,
        timedOut: value.timedOut,
      };
    case "get_chat":
    case "get_deep_chat":
      return { status: value.status, messageCount: Array.isArray(value.messages) ? value.messages.length : undefined };
    case "find_chats":
      return { chatCount: Array.isArray(value.chats) ? value.chats.length : undefined };
    default:
      return {};
  }
}
