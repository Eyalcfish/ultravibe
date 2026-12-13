// UltraVibe agent MCP server: raw workspace tools executed by the MCP client
// itself (e.g. Gemini), mirroring the conn_gemini "local-agent-mcp" tool set:
// read_file, write_file, edit_file, grep_search, run_command — plus read_image
// and health. Full-disk access and unrestricted shell per operator config.
import { execFile } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readImage, type ImageResult } from "../images/reader.js";
import { errorDetails, logEvent } from "../logging/logger.js";
import { DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS, instructionHub } from "../coordination/instructions.js";
import { editFile, grepSearch, readNumberedLines, resolveWorkspacePath, runShellCommand, workspaceRoot, writeEntireFile } from "./workspace.js";

type ToolArgs = Record<string, unknown>;

function pickString(args: ToolArgs, keys: string[]): string {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return "";
}

function pickInt(args: ToolArgs, key: string): number {
  const value = args[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function createUtilityServer(): McpServer {
  const server = new McpServer({ name: "ultravibe-agent", version: "1.0.0" });
  const pathAliases = {
    path: z.string().optional().describe("Absolute path, or path relative to the workspace root"),
    file_path: z.string().optional(),
    file: z.string().optional(),
  };
  // Lets read_activity watchers (like the T3 bridge) tell which agent made a call.
  const agentTag = { agent_id: z.string().optional().describe("Your own agent id (the one you wait_for_instructions on), so others can see which agent made this call") };

  server.registerTool("read_file", {
    title: "Read a file",
    description: "Read lines from a file with line numbers. Accepts absolute paths anywhere on disk, or paths relative to the workspace root.",
    inputSchema: { ...pathAliases, ...agentTag, start_line: z.number().int().optional().describe("1-based start line (optional)"), end_line: z.number().int().optional().describe("1-based end line (optional)") },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, (raw) => runTool("read_file", { agent_id: raw.agent_id, path: pickString(raw, ["path", "file_path", "file"]) }, async () => {
    const target = resolveWorkspacePath(pickString(raw, ["path", "file_path", "file"]));
    return readNumberedLines(target, pickInt(raw, "start_line"), pickInt(raw, "end_line"));
  }));

  server.registerTool("write_file", {
    title: "Write a file",
    description: "Create a new file or completely overwrite an existing file with new content. Parent directories are created automatically.",
    inputSchema: { ...pathAliases, ...agentTag, content: z.string().optional().describe("Full content to write into the file"), contents: z.string().optional(), text: z.string().optional(), new_str: z.string().optional(), data: z.string().optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, (raw) => runTool("write_file", { agent_id: raw.agent_id, path: pickString(raw, ["path", "file_path", "file"]) }, async () => {
    const target = resolveWorkspacePath(pickString(raw, ["path", "file_path", "file"]));
    const content = pickString(raw, ["content", "contents", "text", "new_str", "data"]);
    return writeEntireFile(target, content);
  }));

  server.registerTool("edit_file", {
    title: "Edit a file",
    description: "Patch a file by replacing an exact unique block of text (old_str) with new_str. Line-ending differences are tolerated. If old_str is empty or omitted, creates/overwrites the file.",
    inputSchema: { ...pathAliases, ...agentTag, old_str: z.string().optional().describe("Exact existing block to replace (empty to create/overwrite the file)"), old_content: z.string().optional(), old_text: z.string().optional(), new_str: z.string().optional().describe("Replacement text"), content: z.string().optional(), contents: z.string().optional(), text: z.string().optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, (raw) => runTool("edit_file", { agent_id: raw.agent_id, path: pickString(raw, ["path", "file_path", "file"]) }, async () => {
    const target = resolveWorkspacePath(pickString(raw, ["path", "file_path", "file"]));
    const oldStr = pickString(raw, ["old_str", "old_content", "old_text"]);
    const newStr = pickString(raw, ["new_str", "content", "contents", "text"]);
    return editFile(target, oldStr, newStr);
  }));

  server.registerTool("grep_search", {
    title: "Search files",
    description: "Search for a regex pattern across files using the bundled ripgrep. Hidden files are skipped by default.",
    inputSchema: { ...agentTag, pattern: z.string().min(1).describe("Regex pattern to search for"), dir: z.string().optional().describe("Directory to search in (default: workspace root)") },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, (raw) => runTool("grep_search", { agent_id: raw.agent_id, pattern: raw.pattern, dir: raw.dir ?? "." }, async () => {
    const dir = resolveWorkspacePath(typeof raw.dir === "string" && raw.dir !== "" ? raw.dir : ".");
    return grepSearch(raw.pattern, dir);
  }));

  server.registerTool("run_command", {
    title: "Run a shell command",
    description: "Run a shell command and return stdout/stderr combined. Unrestricted: any command the operator's machine allows. Runs in the workspace root unless cwd is given. 30 second default timeout.",
    inputSchema: { ...agentTag, command: z.string().min(1).describe("Shell command to execute"), cwd: z.string().optional().describe("Working directory for the command (default: workspace root)"), timeout_ms: z.number().int().min(1).max(600_000).optional().describe("Timeout in milliseconds (default 30000)") },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, (raw) => runTool("run_command", { agent_id: raw.agent_id, command: raw.command, cwd: raw.cwd ?? workspaceRoot }, async () => {
    const timeout = typeof raw.timeout_ms === "number" && raw.timeout_ms > 0 ? raw.timeout_ms : 30_000;
    return runShellCommand(raw.command, typeof raw.cwd === "string" ? raw.cwd : undefined, timeout);
  }));

  server.registerTool("read_image", {
    title: "Read an image file",
    description: "Return a local PNG, JPEG, or WebP image as native MCP image content. Large images are automatically resized to fit the 1 MiB MCP image budget.",
    inputSchema: { ...agentTag, path: z.string().min(1) },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, (raw) => runTool("read_image", { agent_id: raw.agent_id, path: raw.path }, async () => {
    const target = resolveWorkspacePath(raw.path);
    return readImage(target);
  }, imageResponse));

  server.registerTool("health", {
    title: "Check UltraVibe agent health",
    description: "Lightweight functional health check for the MCP tool path.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, () => runTool("health", {}, async () => JSON.stringify({ ok: true, service: "ultravibe-agent", workspaceRoot })));

  // --- Inter-agent instructions -------------------------------------------
  // Two (or more) chats attached to this same server can coordinate: one parks
  // in wait_for_instructions, another finds it with read_IDs and wakes it with
  // send_instruction. The wait is a parked Promise (no thread, no polling).
  const agentIdSchema = {
    id: z.string().min(1).optional().describe("Agent ID to identify this chat, e.g. 'worker-a' (any stable name)"),
    ID: z.string().min(1).optional(),
  };

  server.registerTool("wait_for_instructions", {
    title: "Wait for an instruction from another agent",
    description: "Park here until another chat sends you an instruction with send_instruction (or the timeout elapses). Use a stable id for yourself (e.g. 'worker-a'); a coordinating chat finds waiting agents with read_IDs. Returns JSON: {status:'received', instruction, from, next_action:'wait_for_instructions'} | {status:'received', instruction, from, reply:true} (a result sent back for an instruction you sent as 'from' = this id; carry on with your own task) | {status:'timeout'} (call again to keep waiting) | {status:'aborted'} | {status:'killed'} (stop immediately, the coordinator freed your id). After finishing a received instruction that has next_action, call wait_for_instructions again with the same id so the coordinator can keep sending work; a reply:true result needs no re-wait. If the client supplies a progress token, MCP progress notifications are emitted immediately and every 30s while parked; they do NOT end the call. Keep timeout_seconds at or below ~50 so chat clients do not time the call out first.",
    inputSchema: { ...agentIdSchema, timeout_seconds: z.number().int().min(1).max(MAX_WAIT_SECONDS).optional().describe(`How long to wait before returning {status:'timeout'} (default ${DEFAULT_WAIT_SECONDS}s)`) },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, (raw, extra) => {
    const id = pickString(raw, ["id", "ID"]);
    const seconds = typeof raw.timeout_seconds === "number" ? raw.timeout_seconds : DEFAULT_WAIT_SECONDS;
    const progressToken = extra?._meta?.progressToken;
    const onProgress = progressToken === undefined || !extra
      ? undefined
      : (elapsedSeconds: number, totalSeconds: number): void => {
        // MCP progress notification: mid-flight keep-alive on the open tool
        // call. It does not complete the call - the result still follows.
        void extra.sendNotification({
          method: "notifications/progress",
          params: {
            progressToken,
            progress: elapsedSeconds,
            total: totalSeconds,
            message: `${id}: still waiting for instructions (${elapsedSeconds}/${totalSeconds}s)`,
          },
        }).catch(() => {
          // The client may have gone away mid-wait; the abort signal handles it.
        });
      };
    return runTool("wait_for_instructions", { id, seconds }, async () => {
      if (!id) throw new Error("id parameter is required");
      return JSON.stringify(await instructionHub.waitFor(id, seconds, extra?.signal, onProgress));
    });
  });

  server.registerTool("read_activity", {
    title: "Read recent tool activity",
    description: "List recent tool calls made through this server by any agent (commands run, files read or edited, searches, T3 thread calls), oldest first: {events:[{seq, call, at, tool, agent?, status:'started'|'completed'|'failed', input?, output?}], last}. agent is the caller's agent_id, or else the only agent working on an instruction. A call has a 'started' event and then a 'completed' or 'failed' one with the same call number and its output, truncated. Pass after = the last seq you saw to get only newer events.",
    inputSchema: { after: z.number().int().min(0).optional().describe("Only return events with a seq greater than this (default 0)") },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  // Not wrapped in runTool: watchers poll this every second and would flood the log.
  }, (raw) => ({ content: [{ type: "text", text: JSON.stringify({ events: activity.filter((event) => event.seq > (raw.after ?? 0)), last: activitySeq }) }] }));

  server.registerTool("read_IDs", {
    title: "List agents waiting for instructions",
    description: "List agent IDs seen on this server recently (most recent first) with their state: 'waiting' (parked in wait_for_instructions), 'thinking' (working on an instruction it received) or 'idle' (seen, not parked), plus how many instructions are queued for it. Use this to discover which chat to send work to.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, () => runTool("read_IDs", {}, async () => JSON.stringify({ agents: instructionHub.list() })));

  server.registerTool("send_instruction", {
    title: "Send an instruction to another agent",
    description: "Deliver an instruction to the agent with the given id. If that agent is parked in wait_for_instructions it wakes immediately (delivered:'waiting'); otherwise the instruction is queued and returned by its next wait (delivered:'queued'). Unless kill or reply is true, the delivered instruction also tells the subagent to call wait_for_instructions again on the same id after finishing, and the id shows state 'thinking' while it works. With kill:true the subagent is stopped immediately (its parked wait returns {status:'killed'}), queued instructions are dropped and the id is freed (delivered:'killed'). To get results back, pass your own id as from and then wait_for_instructions on that id: the subagent is told to answer with reply:true. Use reply:true only to send a result back to the from id of an instruction you received.",
    inputSchema: {
      ...agentIdSchema,
      instruction: z.string().min(1).optional().describe("The instruction/request text to deliver (required unless kill is true)"),
      kill: z.boolean().optional().describe("true = stop the subagent immediately and free its id; false/omitted = normal instruction and the subagent re-waits on the same id afterwards"),
      reply: z.boolean().optional().describe("true = this is the result of an instruction you received, sent back to its from id; adds no reply/re-wait directive"),
      from: z.string().optional().describe("Your own agent id. The subagent sends its result back to this id; wait_for_instructions on it to receive the reply. Defaults to 'anonymous' (no reply requested)"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, (raw) => {
    const id = pickString(raw, ["id", "ID"]);
    const kill = raw.kill === true;
    const reply = raw.reply === true;
    return runTool("send_instruction", { id, kill, reply }, async () => {
      if (!id) throw new Error("id parameter is required");
      const instruction = typeof raw.instruction === "string" ? raw.instruction : "";
      if (!kill && !instruction) throw new Error("instruction parameter is required unless kill is true");
      const from = typeof raw.from === "string" && raw.from ? raw.from : "anonymous";
      return JSON.stringify(instructionHub.send(id, instruction, from, { kill, reply }));
    });
  });

  // --- T3 Code threads ------------------------------------------------------
  // Thin wrappers over the `t3 thread` CLI, which talks to the running T3 server.
  const waitSchema = z.boolean().optional().describe("Wait for the agent to finish and return its reply (up to 10 minutes). Default false: return as soon as the thread is started/queued");

  server.registerTool("t3_thread_start", {
    title: "Start a T3 Code thread",
    description: "Start a new T3 Code agent thread in a project and return its id and link as JSON. Follow up with t3_thread_send or t3_thread_show.",
    inputSchema: {
      ...agentTag,
      project: z.string().min(1).describe("T3 project id, or an absolute path inside the project"),
      message: z.string().min(1).describe("Message for the agent"),
      title: z.string().optional().describe("Thread title (defaults to the message's first line)"),
      provider: z.string().optional().describe("Provider instance id, e.g. claudeAgent or codex. Requires model"),
      model: z.string().optional().describe("Model slug (defaults to the project's default model)"),
      worktree: z.string().optional().describe("Run in a new git worktree based on this branch, tag or commit"),
      wait: waitSchema,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, (raw) => runTool("t3_thread_start", { agent_id: raw.agent_id, project: raw.project, wait: raw.wait === true }, () => {
    const flags = [["--title", raw.title], ["--provider", raw.provider], ["--model", raw.model], ["--worktree", raw.worktree]]
      .flatMap(([flag, value]) => (value ? [flag as string, value as string] : []));
    return runT3(["thread", "start", "--json", ...flags, ...(raw.wait ? ["--wait"] : []), raw.project, "-"], raw.message);
  }));

  server.registerTool("t3_thread_send", {
    title: "Send a message to a T3 Code thread",
    description: "Send a message to an existing T3 Code thread. A busy thread gets it as its next turn; nothing is interrupted.",
    inputSchema: { ...agentTag, thread: z.string().min(1).describe("Thread id"), message: z.string().min(1).describe("Message for the agent"), wait: waitSchema },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, (raw) => runTool("t3_thread_send", { agent_id: raw.agent_id, thread: raw.thread, wait: raw.wait === true }, () =>
    runT3(["thread", "send", "--json", ...(raw.wait ? ["--wait"] : []), raw.thread, "-"], raw.message)));

  server.registerTool("t3_thread_show", {
    title: "Show a T3 Code thread",
    description: "Show a T3 Code thread's state and its latest messages as JSON.",
    inputSchema: { ...agentTag, thread: z.string().min(1).describe("Thread id"), messages: z.number().int().min(1).optional().describe("How many of the latest messages to include") },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, (raw) => runTool("t3_thread_show", { agent_id: raw.agent_id, thread: raw.thread }, () =>
    runT3(["thread", "show", "--json", ...(raw.messages ? ["--messages", String(raw.messages)] : []), raw.thread])));

  return server;
}

// The message goes through stdin ("-") so text starting with "-" is never parsed as a flag.
function runT3(args: string[], stdin?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("t3", args, { timeout: 600_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`t3 ${args[1]} failed (${error.code ?? error.signal ?? error.message}): ${`${stdout}${stderr}`.trim()}`));
      else resolve(stdout.trim() || "(no output)");
    });
    // EPIPE when t3 exits without reading stdin; the exit callback above already reports why.
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin ?? "");
  });
}

// Recent tool calls from every agent, shared by all per-request servers, for read_activity.
type ActivityEvent = { seq: number; call: number; at: string; tool: string; agent?: string; status: "started" | "completed" | "failed"; input?: Record<string, unknown>; output?: string };
const activity: ActivityEvent[] = [];
const MAX_ACTIVITY_EVENTS = 500;
const MAX_ACTIVITY_OUTPUT = 4000;
const UNWATCHED_TOOLS = new Set(["wait_for_instructions", "read_IDs", "send_instruction", "health"]);
let activitySeq = 0;
let activityCall = 0;

function recordActivity(event: Omit<ActivityEvent, "seq" | "at">): void {
  activity.push({ seq: ++activitySeq, at: new Date().toISOString(), ...event });
  if (activity.length > MAX_ACTIVITY_EVENTS) activity.shift();
}

// A call without agent_id belongs to the one agent working on an instruction, if there is exactly one.
function soleThinkingAgent(): string | undefined {
  const thinking = instructionHub.list().filter((agent) => agent.state === "thinking");
  return thinking.length === 1 ? thinking[0].id : undefined;
}

function clip(text: string): string {
  return text.length > MAX_ACTIVITY_OUTPUT ? `${text.slice(0, MAX_ACTIVITY_OUTPUT)}\n… (${text.length - MAX_ACTIVITY_OUTPUT} more characters)` : text;
}

async function runTool(tool: string, details: Record<string, unknown>, operation: () => Promise<string | ImageResult>, format?: (value: ImageResult) => any): Promise<any> {
  const startedAt = Date.now();
  const { agent_id: agentId, ...input } = details;
  const call = UNWATCHED_TOOLS.has(tool) ? 0 : ++activityCall;
  if (call) recordActivity({ call, tool, agent: typeof agentId === "string" && agentId ? agentId : soleThinkingAgent(), status: "started", input });
  logEvent("INFO", "utility.tool.start", { tool, ...details });
  try {
    const value = await operation();
    if (call) recordActivity({ call, tool, status: "completed", output: clip(typeof value === "string" ? value : `Image: ${value.path} (${value.width}×${value.height})`) });
    logEvent("INFO", "utility.tool.complete", { tool, durationMs: Date.now() - startedAt });
    if (format && typeof value !== "string") return format(value);
    return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (call) recordActivity({ call, tool, status: "failed", output: clip(message) });
    logEvent("ERROR", "utility.tool.failed", { tool, durationMs: Date.now() - startedAt, ...errorDetails(error) });
    return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
  }
}

function imageResponse(value: ImageResult): any {
  const size = `${Math.ceil(value.byteSize / 1024)} KB`;
  return {
    content: [
      { type: "text", text: `Image: ${value.path} (${value.width}×${value.height}, ${value.mimeType}, ${size})` },
      { type: "image", data: value.data, mimeType: value.mimeType },
    ],
  };
}
