import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rgPath } from "@vscode/ripgrep";
import bashParser from "bash-parser";
import { validateCwd } from "../validation/paths.js";
import { BridgeError } from "../types/public-api.js";
import { validateCommandPolicy } from "./policy.js";

type WordNode = { type?: string; text?: unknown; expansion?: unknown };
type CommandNode = { type?: string; name?: WordNode; prefix?: unknown[]; suffix?: unknown[]; async?: boolean; bang?: boolean };
type ScriptNode = { type?: string; commands?: unknown[] };

type ParsedCommand = { command: string; args: string[]; isCd: boolean };
type ExecutionState = { cwd: string; stdout: string; stderr: string; exitCode: number };

export type RunCommandInput = {
  command: string;
  cwd: string;
  timeoutMs?: number;
  maxOutputChars?: number;
};

export type RunCommandResult = {
  command: string;
  cwd: string;
  exitCode: number;
  ok: boolean;
  stdout: string;
  stderr: string;
};

export function loadAllowedCommands(configPath = process.env.CODEX_COMMAND_ALLOWLIST ?? defaultAllowlistPath()): Set<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    throw new BridgeError("command_allowlist_error", `Could not read command allowlist: ${configPath}`, { path: configPath, error: error instanceof Error ? error.message : String(error) });
  }
  const commands = isRecord(parsed) ? parsed.commands : parsed;
  if (!Array.isArray(commands) || commands.some((command) => typeof command !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(command))) {
    throw new BridgeError("command_allowlist_error", "Command allowlist must contain a commands array of bare executable names", { path: configPath });
  }
  return new Set(commands);
}

export async function runCommand(input: RunCommandInput): Promise<RunCommandResult> {
  validateCwd(input.cwd);
  const timeoutMs = input.timeoutMs ?? 80_000;
  const maxOutputChars = input.maxOutputChars ?? 100_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
    throw new BridgeError("invalid_command", "timeoutMs must be an integer between 1 and 300000", { timeoutMs });
  }
  if (!Number.isInteger(maxOutputChars) || maxOutputChars < 1 || maxOutputChars > 1_000_000) {
    throw new BridgeError("invalid_command", "maxOutputChars must be an integer between 1 and 1000000", { maxOutputChars });
  }

  const plan = parseAndValidate(input.command, loadAllowedCommands());
  const state: ExecutionState = { cwd: realpathSync(input.cwd), stdout: "", stderr: "", exitCode: 0 };
  await executeNode(plan, state, timeoutMs, maxOutputChars);
  return { command: input.command, cwd: state.cwd, exitCode: state.exitCode, ok: state.exitCode === 0, stdout: state.stdout, stderr: state.stderr };
}

function parseAndValidate(source: string, allowedCommands: Set<string>): ScriptNode {
  if (!source.trim()) throw new BridgeError("invalid_command", "command must not be empty");
  if (source.includes("\0")) throw new BridgeError("invalid_command", "command contains a NUL byte");
  let ast: unknown;
  try {
    ast = bashParser(source);
  } catch (error) {
    throw new BridgeError("invalid_command", "command is not valid shell syntax", { error: error instanceof Error ? error.message : String(error) });
  }
  if (!isNode(ast, "Script")) throw new BridgeError("invalid_command", "parser did not return a shell script");
  validateNode(ast, allowedCommands);
  return ast;
}

function validateNode(node: unknown, allowedCommands: Set<string>): void {
  if (!isRecord(node) || typeof node.type !== "string") throw new BridgeError("invalid_command", "unsupported shell syntax");
  switch (node.type) {
    case "Script":
    case "CompoundList":
      for (const child of arrayValue(node.commands)) validateNode(child, allowedCommands);
      return;
    case "Pipeline": {
      if (node.negated === true) throw new BridgeError("invalid_command", "pipeline negation is not allowed");
      const commands = arrayValue(node.commands);
      if (!commands.length) throw new BridgeError("invalid_command", "pipeline must contain a command");
      for (const child of commands) validateNode(child, allowedCommands);
      return;
    }
    case "LogicalExpression":
      if (node.op !== "and" && node.op !== "or") throw new BridgeError("invalid_command", "unsupported logical operator");
      validateNode(node.left, allowedCommands); validateNode(node.right, allowedCommands);
      return;
    case "Command":
      validateCommand(node as CommandNode, allowedCommands);
      return;
    default:
      throw new BridgeError("invalid_command", `shell syntax is not allowed: ${node.type}`);
  }
}

function validateCommand(node: CommandNode, allowedCommands: Set<string>): void {
  if (node.async === true || node.bang === true) throw new BridgeError("invalid_command", "background and negated commands are not allowed");
  if (node.prefix?.length) throw new BridgeError("invalid_command", "environment assignments are not allowed");
  const commandWord = node.name;
  const command = wordText(commandWord);
  if (!command || commandWord?.expansion) throw new BridgeError("invalid_command", "command name must be a literal allowlisted command");
  const suffix = node.suffix ?? [];
  for (const part of suffix) {
    if (!isRecord(part) || part.type !== "Word") throw new BridgeError("invalid_command", "redirections and unsupported command parts are not allowed");
    if (part.expansion) throw new BridgeError("invalid_command", "shell expansions are not allowed");
    if (wordText(part) === undefined) throw new BridgeError("invalid_command", "command arguments must be literal words");
  }
  if (!allowedCommands.has(command)) throw new BridgeError("command_not_allowed", `Command is not allowlisted: ${command}`, { command, allowedCommands: [...allowedCommands].sort() });
  validateCommandPolicy(command, suffix.map((part) => wordText(part as WordNode) ?? ""));
  if (command === "cd" && suffix.length !== 1) {
    throw new BridgeError("invalid_command", "cd requires exactly one directory argument");
  }
}

async function executeNode(node: Record<string, unknown>, state: ExecutionState, timeoutMs: number, maxOutputChars: number): Promise<void> {
  if (!isRecord(node) || typeof node.type !== "string") throw new BridgeError("invalid_command", "invalid execution plan");
  if (node.type === "Script" || node.type === "CompoundList") {
    for (const child of arrayValue(node.commands)) await executeNode(child as Record<string, unknown>, state, timeoutMs, maxOutputChars);
    return;
  }
  if (node.type === "LogicalExpression") {
    await executeNode(node.left as Record<string, unknown>, state, timeoutMs, maxOutputChars);
    const shouldRunRight = node.op === "and" ? state.exitCode === 0 : state.exitCode !== 0;
    if (shouldRunRight) await executeNode(node.right as Record<string, unknown>, state, timeoutMs, maxOutputChars);
    return;
  }
  if (node.type === "Pipeline") {
    const commands = arrayValue(node.commands).map((child) => toParsedCommand(child));
    if (commands.some((command) => command.isCd)) throw new BridgeError("invalid_command", "cd cannot be used inside a pipeline");
    const result = await executePipeline(commands, state.cwd, timeoutMs, maxOutputChars);
    appendOutput(state, result.stdout, result.stderr, maxOutputChars);
    state.exitCode = result.exitCode;
    return;
  }
  const command = toParsedCommand(node);
  if (command.isCd) {
    const nextCwd = resolve(state.cwd, command.args[0]);
    validateCwd(nextCwd);
    state.cwd = realpathSync(nextCwd);
    state.exitCode = 0;
    return;
  }
  const result = await executePipeline([command], state.cwd, timeoutMs, maxOutputChars);
  appendOutput(state, result.stdout, result.stderr, maxOutputChars);
  state.exitCode = result.exitCode;
}

function toParsedCommand(node: unknown): ParsedCommand {
  if (!isRecord(node) || node.type !== "Command") throw new BridgeError("invalid_command", "only simple commands can be executed");
  const command = wordText(node.name as WordNode | undefined);
  const args = arrayValue(node.suffix).map((part) => wordText(part as WordNode) ?? "");
  if (!command) throw new BridgeError("invalid_command", "command name is missing");
  return { command, args, isCd: command === "cd" };
}

async function executePipeline(commands: ParsedCommand[], cwd: string, timeoutMs: number, maxOutputChars: number): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const children: ChildProcess[] = [];
  let stderr = "";
  let stdout = "";
  let stderrTruncated = false;
  let timedOut = false;
  let outputTooLarge = false;
  let stopRequested = false;
  const stopChildren = (signal: NodeJS.Signals) => {
    stopRequested = true;
    for (const child of children) signalProcessGroup(child.pid, signal);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stopChildren("SIGTERM");
  }, timeoutMs);

  try {
    let previousStdout: NodeJS.ReadableStream | undefined;
    const completions = commands.map((command, index) => {
      const child = spawn(executable(command.command), executionArguments(command), {
        cwd,
        detached: true,
        env: childEnvironment(command.command, command.args),
        shell: false,
        stdio: [previousStdout ? "pipe" : "ignore", "pipe", "pipe"],
      });
      children.push(child);
      if (previousStdout && child.stdin) previousStdout.pipe(child.stdin);
      previousStdout = child.stdout ?? undefined;
      child.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stderr += text;
        if (stderr.length > maxOutputChars) {
          stderr = stderr.slice(-maxOutputChars);
          stderrTruncated = true;
        }
      });
      if (index === commands.length - 1) {
        child.stdout?.on("data", (chunk: Buffer) => {
          const text = chunk.toString("utf8");
          const remaining = maxOutputChars - stdout.length;
          if (remaining > 0) stdout += text.slice(0, remaining);
          if (text.length > remaining && !outputTooLarge) {
            outputTooLarge = true;
            stopChildren("SIGTERM");
          }
        });
      }
      return waitForChild(child).catch((error) => {
        stopChildren("SIGTERM");
        throw error;
      });
    });
    const settled = await Promise.allSettled(completions);
    if (stopRequested) await ensureProcessGroupsStopped(children);
    const rejected = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (timedOut) {
      throw new BridgeError("command_timeout", "The tool call exceeded the maximum wait time and was stopped.", {
        timeoutMs,
        tool: "run_command",
        operationStopped: true,
        processIds: children.flatMap((child) => child.pid ? [child.pid] : []),
      });
    }
    if (outputTooLarge) throw new BridgeError("command_output_limit", `Command output exceeded ${maxOutputChars} characters`, { maxOutputChars });
    if (rejected) throw rejected.reason;
    const results = settled.map((result) => (result as PromiseFulfilledResult<{ code: number | null; signal: NodeJS.Signals | null }>).value);
    const last = results.at(-1);
    if (stderrTruncated) stderr = `[earlier stderr truncated]\n${stderr}`;
    return { stdout, stderr, exitCode: last?.code ?? 1 };
  } catch (error) {
    stopChildren("SIGTERM");
    await ensureProcessGroupsStopped(children);
    if (error instanceof BridgeError) throw error;
    throw new BridgeError("command_failed", error instanceof Error ? error.message : String(error), { cwd });
  } finally {
    clearTimeout(timer);
  }
}

function executable(command: string): string {
  return command === "rg" ? rgPath : command;
}

function childEnvironment(command: string, args: string[]): NodeJS.ProcessEnv {
  if (command === "git") {
    return {
      ...process.env,
      GIT_OPTIONAL_LOCKS: "0",
      GIT_PAGER: "cat",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: "/dev/null",
      GIT_CONFIG_KEY_1: "core.fsmonitor",
      GIT_CONFIG_VALUE_1: "",
    };
  }
  if (command === "rg") return { ...process.env, RIPGREP_CONFIG_PATH: "" };
  if (command === "go" && args[0] === "list") return { ...process.env, GOFLAGS: "-mod=readonly" };
  return process.env;
}

function executionArguments(command: ParsedCommand): string[] {
  if (command.command === "git" && ["diff", "log", "show"].includes(command.args[0])) {
    return [command.args[0], "--no-ext-diff", "--no-textconv", ...command.args.slice(1)];
  }
  return command.args;
}

async function ensureProcessGroupsStopped(children: ChildProcess[]): Promise<void> {
  const processGroups = children.flatMap((child) => child.pid ? [child.pid] : []);
  let remaining = processGroups.filter(processGroupAlive);
  if (!remaining.length) return;
  for (const processGroup of remaining) signalProcessGroup(processGroup, "SIGTERM");
  const deadline = Date.now() + 2_000;
  while (remaining.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    remaining = remaining.filter(processGroupAlive);
  }
  for (const processGroup of remaining) signalProcessGroup(processGroup, "SIGKILL");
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

function waitForChild(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
}

function appendOutput(state: ExecutionState, stdout: string, stderr: string, maxOutputChars: number): void {
  if (state.stdout.length + state.stderr.length + stdout.length + stderr.length > maxOutputChars) {
    throw new BridgeError("command_output_limit", `Command output exceeded ${maxOutputChars} characters`, { maxOutputChars });
  }
  state.stdout += stdout;
  state.stderr += stderr;
}

function wordText(word: WordNode | undefined): string | undefined {
  return typeof word?.text === "string" ? word.text : undefined;
}

function isNode(value: unknown, type: string): value is Record<string, unknown> & { type: string } {
  return isRecord(value) && value.type === type;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function defaultAllowlistPath(): string {
  const candidates = [
    join(process.cwd(), "command-allowlist.json"),
    fileURLToPath(new URL("../../command-allowlist.json", import.meta.url)),
    fileURLToPath(new URL("../../../command-allowlist.json", import.meta.url)),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}
