import { spawn, type ChildProcess } from "node:child_process";
import { basename, dirname, isAbsolute, relative } from "node:path";
import { statSync } from "node:fs";
import { rgPath } from "@vscode/ripgrep";
import { validateSearchPath } from "../validation/paths.js";
import { BridgeError, type SearchInput } from "../types/public-api.js";

export type SearchLine = {
  path: string;
  lineNumber: number;
  line: string;
  type: "match" | "context";
};

export type SearchResult = {
  path: string;
  query: string;
  matches: SearchLine[];
  matchCount: number;
  truncated: boolean;
};

type SearchState = {
  matches: SearchLine[];
  matchCount: number;
  pending: string;
  stderr: string;
  outputChars: number;
  truncated: boolean;
  limitReached: boolean;
};

export async function searchFiles(input: SearchInput): Promise<SearchResult> {
  validateSearchPath(input.path);
  validateSearchInput(input);
  const searchRoot = statSync(input.path).isDirectory() ? input.path : dirname(input.path);

  const state: SearchState = {
    matches: [],
    matchCount: 0,
    pending: "",
    stderr: "",
    outputChars: 0,
    truncated: false,
    limitReached: false,
  };
  let streamError: unknown;
  const child = spawn(rgPath, buildArguments(input), {
    detached: true,
    env: { ...process.env, RIPGREP_CONFIG_PATH: "" },
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const timeoutMs = input.timeoutMs ?? 80_000;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    signalProcessGroup(child.pid, "SIGTERM");
  }, timeoutMs);

  try {
    child.stdout?.on("data", (chunk: Buffer) => {
      if (state.truncated || streamError) return;
      state.outputChars += chunk.length;
      if (state.outputChars > (input.maxOutputChars ?? 1_000_000)) {
        state.truncated = true;
        signalProcessGroup(child.pid, "SIGTERM");
        return;
      }
      try {
        consumeJsonLines(state, chunk.toString("utf8"), searchRoot, input.maxResults ?? 1_000);
      } catch (error) {
        streamError = error;
        signalProcessGroup(child.pid, "SIGTERM");
      }
      if (state.limitReached) signalProcessGroup(child.pid, "SIGTERM");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      state.stderr = `${state.stderr}${chunk.toString("utf8")}`.slice(-32 * 1024);
    });
    const completion = await waitForChild(child);
    if (timedOut) {
      await ensureProcessGroupStopped(child.pid);
      throw new BridgeError("search_timeout", "The tool call exceeded the maximum wait time and was stopped.", {
        timeoutMs,
        tool: "search",
        operationStopped: true,
        ...(child.pid ? { processId: child.pid } : {}),
      });
    }
    if (streamError) throw streamError;
    if (state.truncated) {
      return result(input, state);
    }
    if (completion.error) {
      throw new BridgeError("search_failed", `Bundled ripgrep could not start: ${completion.error.message}`, { path: input.path, ripgrepPath: rgPath });
    }
    if (completion.code !== 0 && completion.code !== 1 && !state.limitReached) {
      if (looksLikeInvalidRegex(state.stderr)) {
        throw new BridgeError("invalid_regex", "query is not a valid regular expression", { query: input.query, error: state.stderr.trim() });
      }
      throw new BridgeError("search_failed", state.stderr.trim() || `ripgrep exited with code ${completion.code}`, { path: input.path, exitCode: completion.code });
    }
    consumeJsonLines(state, "\n", searchRoot, input.maxResults ?? 1_000);
    return result(input, state);
  } finally {
    clearTimeout(timer);
    await ensureProcessGroupStopped(child.pid);
  }
}

function buildArguments(input: SearchInput): string[] {
  const args = ["--json", "--color", "never"];
  if (input.literal) args.push("--fixed-strings");
  if (input.caseSensitive === false) args.push("--ignore-case");
  if (input.hidden) args.push("--hidden");
  if (input.follow) args.push("--follow");
  if (input.contextLines !== undefined) args.push("--context", String(input.contextLines));
  for (const pattern of input.glob ?? []) args.push("--glob", pattern);
  args.push("--", input.query, input.path);
  return args;
}

function validateSearchInput(input: SearchInput): void {
  if (input.path.includes("\0") || input.query.includes("\0")) {
    throw new BridgeError("search_failed", "path and query must not contain NUL bytes");
  }
  if (!input.query) throw new BridgeError("search_failed", "query must not be empty");
  if (input.contextLines !== undefined && (!Number.isInteger(input.contextLines) || input.contextLines < 0 || input.contextLines > 100)) {
    throw new BridgeError("search_failed", "contextLines must be an integer between 0 and 100", { contextLines: input.contextLines });
  }
  validatePositiveInteger(input.maxResults, "maxResults", 1_000_000);
  validatePositiveInteger(input.maxOutputChars, "maxOutputChars", 1_000_000);
  validatePositiveInteger(input.timeoutMs, "timeoutMs", 300_000);
}

async function ensureProcessGroupStopped(processGroup: number | undefined): Promise<void> {
  if (!processGroup || !processGroupAlive(processGroup)) return;
  signalProcessGroup(processGroup, "SIGTERM");
  const deadline = Date.now() + 2_000;
  while (processGroupAlive(processGroup) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (processGroupAlive(processGroup)) signalProcessGroup(processGroup, "SIGKILL");
}

function processGroupAlive(processGroup: number): boolean {
  try {
    process.kill(-processGroup, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function signalProcessGroup(processGroup: number | undefined, signal: NodeJS.Signals): void {
  if (!processGroup) return;
  try {
    process.kill(-processGroup, signal);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return;
    if (code !== "EPERM") throw error;
    try {
      process.kill(processGroup, signal);
    } catch (fallbackError: unknown) {
      if ((fallbackError as NodeJS.ErrnoException).code !== "ESRCH") throw fallbackError;
    }
  }
}

function validatePositiveInteger(value: number | undefined, name: string, maximum: number): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > maximum)) {
    throw new BridgeError("search_failed", `${name} must be an integer between 1 and ${maximum}`, { [name]: value });
  }
}

function consumeJsonLines(state: SearchState, chunk: string, searchRoot: string, maxResults: number): void {
  state.pending += chunk;
  const lines = state.pending.split("\n");
  state.pending = lines.pop() ?? "";
  for (const line of lines) consumeJsonLine(state, line, searchRoot, maxResults);
}

function consumeJsonLine(state: SearchState, line: string, searchRoot: string, maxResults: number): void {
  if (state.limitReached) return;
  if (!line.trim()) return;
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch (error) {
    throw new BridgeError("search_failed", "ripgrep returned invalid JSON", { error: String(error) });
  }
  if (!isRecord(event) || (event.type !== "match" && event.type !== "context") || !isRecord(event.data)) return;
  const data = event.data;
  const path = pathText(data.path);
  const lineNumber = data.line_number;
  const lineText = isRecord(data.lines) ? data.lines.text : undefined;
  if (!path || typeof lineNumber !== "number" || !Number.isInteger(lineNumber) || typeof lineText !== "string") return;
  state.matches.push({ path: relativeMatchPath(path, searchRoot), lineNumber, line: lineText.replace(/\r?\n$/, ""), type: event.type });
  if (event.type === "match") {
    state.matchCount += 1;
    if (state.matchCount >= maxResults) state.limitReached = true;
  }
}

function relativeMatchPath(matchPath: string, searchRoot: string): string {
  if (!isAbsolute(matchPath)) return matchPath;
  return relative(searchRoot, matchPath) || basename(matchPath) || matchPath;
}

function result(input: SearchInput, state: SearchState): SearchResult {
  return {
    path: input.path,
    query: input.query,
    matches: state.matches,
    matchCount: state.matchCount,
    truncated: state.truncated || state.limitReached,
  };
}

function pathText(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return typeof value.text === "string" ? value.text : undefined;
}

function looksLikeInvalidRegex(stderr: string): boolean {
  return /regex|regular expression|pattern/i.test(stderr);
}

function waitForChild(child: ChildProcess): Promise<{ code: number | null; error?: Error }> {
  return new Promise((resolve) => {
    let processError: Error | undefined;
    child.once("error", (error) => { processError = error; });
    child.once("close", (code) => resolve({ code, ...(processError ? { error: processError } : {}) }));
  });
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null;
}
