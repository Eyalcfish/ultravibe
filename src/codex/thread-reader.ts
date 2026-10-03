import { BridgeError, type GetChatInput, type GetDeepChatInput, type PublicChat, type PublicChatMessage, type PublicDeepChat, type PublicDeepMessage } from "../types/public-api.js";
import { buildSearch, parseDateRange } from "../validation/search.js";
import { AppServerClient } from "./app-server-client.js";
import { nativeStatus, statusDescription, statusType, unixSecondsToIso } from "./protocol-adapter.js";

export async function readChat(client: AppServerClient, input: GetChatInput): Promise<PublicChat> {
  const { turns, thread } = await readThread(client, input.chatId);
  const status = nativeStatus(thread.status);
  const bounded = boundHistoryMessages(selectChatMessages(flattenChatMessages(turns, thread), input));
  return {
    status,
    statusDescription: statusDescription(status),
    codexStatus: statusType(thread.status),
    messages: bounded.messages,
    ...(bounded.truncation ? { truncated: true, truncation: bounded.truncation } : {}),
  };
}

export async function readDeepChat(client: AppServerClient, input: GetDeepChatInput): Promise<PublicDeepChat> {
  const { turns, thread } = await readThread(client, input.chatId);
  const messages = flattenTurns(turns, thread);
  const bounded = boundHistoryMessages(selectMessages(filterIncluded(messages, input.include), input));
  const status = nativeStatus(thread.status);
  return {
    chatId: thread.id,
    status,
    statusDescription: statusDescription(status),
    codexStatus: statusType(thread.status),
    ...(activeTurn(thread) ? { activeTurnId: activeTurn(thread)?.id, activeTurnStartedAt: activeTurn(thread)?.startedAt ? unixSecondsToIso(activeTurn(thread)?.startedAt) : undefined } : {}),
    cwd: String(thread.cwd ?? ""),
    ...(thread.name ? { title: thread.name } : {}),
    messages: bounded.messages,
    ...(bounded.truncation ? { truncated: true, truncation: bounded.truncation } : {}),
  };
}

export const MAX_HISTORY_RESPONSE_BYTES = 1024 * 1024;

export function boundHistoryMessages<T extends { text: string }>(messages: T[]): {
  messages: T[];
  truncation?: { maxBytes: number; omittedMessages: number; truncatedMessages: number; strategy: "most_recent" };
} {
  const kept: T[] = [];
  let used = 2;
  let truncatedMessages = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const encodedBytes = Buffer.byteLength(JSON.stringify(message), "utf8") + 1;
    if (used + encodedBytes <= MAX_HISTORY_RESPONSE_BYTES) {
      kept.push(message);
      used += encodedBytes;
      continue;
    }
    if (!kept.length) {
      kept.push(truncateHistoryMessage(message, MAX_HISTORY_RESPONSE_BYTES - 4096));
      truncatedMessages = 1;
    }
    break;
  }
  kept.reverse();
  const omittedMessages = messages.length - kept.length;
  if (!omittedMessages && !truncatedMessages) return { messages: kept };
  return {
    messages: kept,
    truncation: {
      maxBytes: MAX_HISTORY_RESPONSE_BYTES,
      omittedMessages,
      truncatedMessages,
      strategy: "most_recent",
    },
  };
}

function truncateHistoryMessage<T extends { text: string }>(message: T, maxBytes: number): T {
  const marker = "[Earlier content truncated by UltraVibe]\n";
  const source = Buffer.from(message.text, "utf8");
  let retainedBytes = Math.min(source.length, maxBytes);
  let candidate = { ...message, text: `${marker}${source.subarray(source.length - retainedBytes).toString("utf8")}` };
  while (retainedBytes > 0 && Buffer.byteLength(JSON.stringify(candidate), "utf8") > maxBytes) {
    retainedBytes = Math.floor(retainedBytes * 0.8);
    candidate = { ...message, text: `${marker}${source.subarray(source.length - retainedBytes).toString("utf8")}` };
  }
  return candidate;
}

async function readThread(client: AppServerClient, chatId: string): Promise<{ turns: any[]; thread: any }> {
  let result: any;
  try {
    result = await client.request<any>("thread/read", { threadId: chatId, includeTurns: true });
  } catch (error) {
    if (error instanceof BridgeError && /not found|unknown thread|does not exist|thread not loaded/i.test(error.message)) {
      throw new BridgeError("chat_not_found", `Codex thread not found: ${chatId}`, { chatId, cause: error.details });
    }
    throw error;
  }
  const thread = result?.thread;
  if (!thread) throw new BridgeError("chat_not_found", `Codex thread not found: ${chatId}`, { chatId });
  let turns = Array.isArray(thread.turns) ? thread.turns : [];
  if (turns.some((turn: any) => turn.itemsView === "notLoaded")) {
    try {
      turns = await readAllTurns(client, chatId);
    } catch (error) {
      if (!(error instanceof BridgeError) || !/not supported|method not found|unknown method/i.test(error.message)) throw error;
    }
  }
  return { turns, thread };
}

async function readAllTurns(client: AppServerClient, chatId: string): Promise<any[]> {
  const turns: any[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    if (cursor) {
      if (seenCursors.has(cursor)) {
        throw new BridgeError("codex_app_server_error", "Codex returned a repeated thread history cursor", { chatId, cursor });
      }
      seenCursors.add(cursor);
    }
    const page = await client.request<any>("thread/turns/list", {
      threadId: chatId,
      limit: 1000,
      sortDirection: "asc",
      itemsView: "full",
      ...(cursor ? { cursor } : {}),
    });
    if (!Array.isArray(page?.data)) {
      throw new BridgeError("codex_app_server_error", "Codex returned an invalid thread history page", { chatId });
    }
    turns.push(...page.data);
    const nextCursor = typeof page?.nextCursor === "string" ? page.nextCursor : undefined;
    if (!nextCursor) break;
    cursor = nextCursor;
  } while (cursor);
  return turns;
}

export function flattenTurns(turns: any[], thread?: any): PublicDeepMessage[] {
  const output: PublicDeepMessage[] = [];
  for (const turn of turns) {
    const turnId = String(turn.id ?? turn.turnId ?? "unknown");
    const fallback = unixSecondsToIso(turn.startedAt ?? turn.createdAt ?? thread?.updatedAt);
    for (const item of turn.items ?? []) {
      const kind = String(item.type ?? item.kind ?? "item");
      const text = itemText(item);
      if (!text) continue;
      const role = kind.toLowerCase().includes("user") ? "user" : kind.toLowerCase().includes("message") || kind.toLowerCase().includes("reasoning") ? "assistant" : "assistant";
      const isFinal = kind === "agentMessage" && (item.phase === undefined || item.phase === "finalAnswer" || item.phase === "final_answer");
      output.push({ turnId, role, kind, text, createdAt: unixSecondsToIso(item.createdAt ?? item.timestamp, Date.parse(fallback)), ...(isFinal ? { isFinal: true } : {}) });
    }
  }
  return output;
}

export function flattenChatMessages(turns: any[], thread?: any): Array<PublicChatMessage & { turnId: string }> {
  const output: Array<PublicChatMessage & { turnId: string }> = [];
  for (const turn of turns) {
    const turnId = String(turn.id ?? turn.turnId ?? "unknown");
    const fallback = unixSecondsToIso(turn.startedAt ?? turn.createdAt ?? thread?.updatedAt);
    for (const item of turn.items ?? []) {
      const role = chatMessageRole(item);
      if (!role) continue;
      const text = itemText(item);
      if (!text) continue;
      output.push({ turnId, role, text, createdAt: unixSecondsToIso(item.createdAt ?? item.timestamp, Date.parse(fallback)) });
    }
  }
  return output;
}

function chatMessageRole(item: any): "user" | "assistant" | undefined {
  const kind = String(item.type ?? item.kind ?? "").replace(/[_-]/g, "").toLowerCase();
  if (kind === "usermessage" || (kind === "message" && item.role === "user")) return "user";
  if (kind === "agentmessage" || kind === "assistantmessage" || (kind === "message" && item.role === "assistant")) return "assistant";
  return undefined;
}

function itemText(item: any): string {
  if (typeof item.text === "string") return item.text;
  if (typeof item.message === "string") return item.message;
  if (typeof item.content === "string") return item.content;
  if (Array.isArray(item.content)) return item.content.map((part: any) => typeof part === "string" ? part : part?.text ?? "").join("");
  if (Array.isArray(item.summary)) return item.summary.map((part: any) => typeof part === "string" ? part : part?.text ?? "").join("\n");
  if (kindIsTool(item)) return item.command ?? item.output ?? item.result ?? JSON.stringify(item);
  return "";
}

function kindIsTool(item: any): boolean {
  const kind = String(item.type ?? item.kind ?? "").toLowerCase();
  return kind.includes("command") || kind.includes("tool") || kind.includes("patch") || kind.includes("filechange");
}

function selectMessages(messages: PublicDeepMessage[], input: GetDeepChatInput): PublicDeepMessage[] {
  const matches = buildSearch(input.search, input.searchMode ?? "text");
  const range = parseDateRange(input.from, input.to);
  const afterIndex = lastTurnIndex(messages, input.afterTurnId);
  let selected = messages.filter((message, index) => {
    if (afterIndex >= 0 && index <= afterIndex) return false;
    const timestamp = Date.parse(message.createdAt);
    if (range.from !== undefined && timestamp < range.from) return false;
    if (range.to !== undefined && timestamp > range.to) return false;
    return matches(message.text);
  });
  const view = input.view ?? "full";
  if (view === "last_turn" && selected.length) {
    const turnId = selected[selected.length - 1].turnId;
    selected = selected.filter((message) => message.turnId === turnId);
  } else if (view === "final_messages") {
    const finals = selected.filter((message) => message.role === "assistant" && message.isFinal);
    const latestByTurn = new Map<string, PublicDeepMessage>();
    for (const message of finals) latestByTurn.set(message.turnId, message);
    selected = [...latestByTurn.values()];
  }
  if (view === "recent") selected = selected.slice(-(input.limit ?? 20));
  else if (input.limit !== undefined) selected = selected.slice(0, input.limit);
  return selected;
}

function selectChatMessages(messages: Array<PublicChatMessage & { turnId: string }>, input: GetChatInput): PublicChatMessage[] {
  const matches = buildSearch(input.search, input.searchMode ?? "text");
  const range = parseDateRange(input.from, input.to);
  const afterIndex = lastTurnIndex(messages, input.afterTurnId);
  const selected = messages.filter((message, index) => {
    if (afterIndex >= 0 && index <= afterIndex) return false;
    const timestamp = Date.parse(message.createdAt);
    if (range.from !== undefined && timestamp < range.from) return false;
    if (range.to !== undefined && timestamp > range.to) return false;
    return matches(message.text);
  });
  const limited = input.limit === undefined ? selected : selected.slice(0, input.limit);
  return limited.map(({ role, text, createdAt }) => ({ role, text, createdAt }));
}

function filterIncluded(messages: PublicDeepMessage[], include: GetDeepChatInput["include"]): PublicDeepMessage[] {
  if (!include?.length) return messages;
  return messages.filter((message) => {
    if (message.role === "user") return include.includes("user");
    if (message.kind.toLowerCase().includes("reasoning")) return include.includes("reasoning_summaries");
    if (message.kind.toLowerCase().includes("command") || message.kind.toLowerCase().includes("tool")) {
      return include.includes(message.kind.toLowerCase().includes("result") ? "tool_results" : "tool_calls");
    }
    return include.includes("assistant");
  });
}

function lastTurnIndex(messages: Array<{ turnId: string }>, turnId: string | undefined): number {
  if (!turnId) return -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].turnId === turnId) return index;
  }
  return -1;
}

function activeTurn(thread: any): any | undefined {
  return (thread.turns ?? []).find((turn: any) => statusType(turn.status) === "inProgress" || statusType(turn.status) === "active") ?? thread.activeTurn;
}
