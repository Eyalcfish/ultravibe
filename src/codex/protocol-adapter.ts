import type { ExecutionOverrides, ExecutionSettings, PublicChatStatus } from "../types/public-api.js";

export type TurnInput = { type: "text"; text: string };

export function textInput(message: string): TurnInput[] {
  return [{ type: "text", text: message }];
}

export function threadStartParams(cwd: string, settings: ExecutionSettings): Record<string, any> {
  return {
    cwd,
    model: settings.model,
    effort: settings.reasoningEffort,
  };
}

export function turnStartParams(threadId: string, message: string, overrides: ExecutionOverrides = {}): Record<string, any> {
  const params: Record<string, any> = { threadId, input: textInput(message) };
  if (overrides.model !== undefined) params.model = overrides.model;
  if (overrides.reasoningEffort !== undefined) params.effort = overrides.reasoningEffort;
  return params;
}

export function steerParams(threadId: string, turnId: string, message: string): Record<string, any> {
  return { threadId, expectedTurnId: turnId, input: textInput(message) };
}

export function getTurnId(turn: any): string | undefined {
  return turn?.id ?? turn?.turnId;
}

export function statusType(status: any): string {
  return typeof status === "string" ? status : status?.type ?? "unknown";
}

export function nativeStatus(status: any): PublicChatStatus {
  switch (statusType(status)) {
    case "active": case "inProgress": return "running";
    case "systemError": case "failed": return "failed";
    case "idle": case "completed": return "idle";
    case "notLoaded": return "unloaded";
    default: return "unknown";
  }
}

export function statusDescription(status: PublicChatStatus): string {
  switch (status) {
    case "idle": return "The thread is loaded in Codex and is not currently running.";
    case "running": return "The thread is loaded in Codex and is actively processing a turn.";
    case "failed": return "The thread reported a Codex system error; inspect the latest turn before continuing.";
    case "unloaded": return "The thread is stored in Codex but is not currently loaded in app-server memory. Its history can still be read, and send_message will resume it automatically.";
    case "unknown": return "Codex returned a status the bridge does not recognize. Do not assume the thread is unloaded; inspect the thread or retry.";
  }
}

export function unixSecondsToIso(value: unknown, fallback = Date.now()): string {
  if (typeof value === "number") return new Date(value < 10_000_000_000 ? value * 1000 : value).toISOString();
  return new Date(fallback).toISOString();
}
