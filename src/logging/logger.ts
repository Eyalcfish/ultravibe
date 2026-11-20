import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export type LogLevel = "INFO" | "WARN" | "ERROR";
export type LogDetails = Record<string, unknown>;

const logPath = process.env.CODEX_BRIDGE_LOG ?? join(process.cwd(), ".bridge", "logs", "codex-bridge.log");

// EPIPE and similar stdio failures surface asynchronously as "error" events on
// the streams (after the write call returns), so a try/catch around write()
// cannot catch them. Without a listener they become uncaughtExceptions and
// would terminate the MCP server - logging must never do that.
for (const stream of [process.stdout, process.stderr]) {
  stream?.on?.("error", () => {
    // Swallow broken-pipe/stdio errors silently.
  });
}

export function getLogPath(): string {
  return logPath;
}

export function formatLocalTime(date = new Date()): string {
  return `[${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}]`;
}

export function logEvent(level: LogLevel, event: string, details?: LogDetails): void {
  const suffix = details && Object.keys(details).length ? ` ${safeJson(details)}` : "";
  const line = `${formatLocalTime()} [${level}] ${event}${suffix}`;

  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `${line}\n`, "utf8");
  } catch (error) {
    writeStderr(`${formatLocalTime()} [ERROR] log.write_failed ${safeJson({ logPath, error: errorText(error) })}\n`);
  }

  writeStderr(`${line}\n`);
}

export function errorDetails(error: unknown): LogDetails {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack };
  }
  return { message: String(error) };
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, (_key, nested) => typeof nested === "bigint" ? nested.toString() : nested);
  } catch (error) {
    return JSON.stringify({ serializationError: errorText(error) });
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function writeStderr(text: string): void {
  try {
    process.stderr.write(text);
  } catch {
    // Logging must never terminate the MCP server.
  }
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}
