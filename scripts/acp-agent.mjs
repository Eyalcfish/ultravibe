// ACP agent for T3 Code (driver acpRegistry): each T3 turn is sent to an
// UltraVibe agent (a chat parked in wait_for_instructions) and that agent's
// reply comes back as the turn's answer. The T3 "model" picks the agent:
// "auto" (any waiting agent) or a specific agent id.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const root = fileURLToPath(new URL("..", import.meta.url));
try {
  process.loadEnvFile(join(root, ".env.local"));
} catch {
  // No .env.local: rely on the environment T3 started us with.
}
const { MCP_PORT = "3000", MCP_URL_TOKEN } = process.env;
if (!MCP_URL_TOKEN) {
  process.stderr.write("ultravibe-acp: set MCP_URL_TOKEN (in .env.local) so this agent can reach the UltraVibe server\n");
  process.exit(1);
}
const mcpUrl = new URL(`http://127.0.0.1:${MCP_PORT}/mcp/${MCP_URL_TOKEN}`);
const WAIT_SECONDS = 50;
const OWN_PREFIX = "t3-acp-";

let client;
async function callTool(name, args, signal, timeout = (WAIT_SECONDS + 10) * 1000) {
  if (!client) {
    client = new Client({ name: "ultravibe-acp", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(mcpUrl));
  }
  const result = await client.callTool({ name, arguments: args }, undefined, { signal, timeout });
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw new Error(text);
  return JSON.parse(text);
}

async function workers() {
  const { agents } = await callTool("read_IDs", {});
  return agents.filter((agent) => !agent.id.startsWith(OWN_PREFIX));
}

async function models(currentModelId) {
  const agents = await workers().catch(() => []);
  const availableModels = [{ modelId: "auto", name: "Any waiting UltraVibe agent" }];
  for (const agent of agents) availableModels.push({ modelId: agent.id, name: agent.id, description: agent.state });
  if (!availableModels.some((model) => model.modelId === currentModelId)) availableModels.push({ modelId: currentModelId, name: currentModelId });
  return { currentModelId, availableModels };
}

function blockText(block) {
  if (block.type === "text") return block.text;
  if (block.type === "resource") return block.resource?.text ?? `Attached: ${block.resource?.uri}`;
  if (block.type === "resource_link") return `Attached: ${block.uri}`;
  return "";
}

const sessions = new Map();
function session(sessionId, cwd) {
  let found = sessions.get(sessionId);
  if (!found) sessions.set(sessionId, (found = { cwd, model: "auto" }));
  if (cwd) found.cwd = cwd;
  return found;
}

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (sessionId, body) => send({ method: "session/update", params: { sessionId, update: body } });
const say = (sessionId, sessionUpdate, text) => update(sessionId, { sessionUpdate, content: { type: "text", text } });

const KINDS = { run_command: "execute", read_file: "read", read_image: "read", write_file: "edit", edit_file: "edit", grep_search: "search" };
function toolTitle({ tool, input = {} }) {
  if (tool === "run_command") return String(input.command);
  const target = input.path ?? (input.pattern === undefined ? input.thread ?? input.project : `${input.pattern} in ${input.dir}`);
  return target === undefined ? tool : `${tool} ${target}`;
}

// Mirrors the worker's tool calls (from read_activity) into the T3 thread as ACP tool calls.
async function relayActivity(sessionId, worker) {
  let { last: seen, instance } = await callTool("read_activity", { after: Number.MAX_SAFE_INTEGER });
  const started = new Set();
  let chain = Promise.resolve();
  const pull = async () => {
    let page = await callTool("read_activity", { after: seen });
    if (page.instance !== instance) {
      // The server restarted and numbers from zero again: read its whole log.
      started.clear();
      seen = 0;
      page = await callTool("read_activity", { after: seen });
      ({ instance } = page);
    }
    for (const event of page.events) {
      seen = event.seq;
      const toolCallId = `ultravibe-${page.instance}-${event.call}`;
      if (event.status === "started" && event.agent === worker) {
        started.add(toolCallId);
        const locations = typeof event.input?.path === "string" ? [{ path: event.input.path }] : undefined;
        update(sessionId, { sessionUpdate: "tool_call", toolCallId, title: toolTitle(event), kind: KINDS[event.tool] ?? "other", status: "in_progress", rawInput: event.input, locations });
      } else if (started.delete(toolCallId)) {
        const content = event.output ? [{ type: "content", content: { type: "text", text: event.output } }] : undefined;
        update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: event.status, content });
      }
    }
  };
  const flush = () => (chain = chain.then(pull).catch(() => {}));
  const timer = setInterval(flush, 1000);
  let stopped;
  return () => (stopped ??= (clearInterval(timer), flush()));
}

async function prompt({ sessionId, prompt: blocks }) {
  const current = session(sessionId);
  const abort = new AbortController();
  current.abort = abort;
  let stopRelay;
  let me;
  try {
    let worker = current.model;
    if (worker === "auto") {
      const agents = await workers();
      // Only a parked agent: a stopped chat would leave the turn queued forever.
      worker = agents.find((agent) => agent.state === "waiting")?.id;
    }
    if (abort.signal.aborted) return { stopReason: "cancelled" };
    if (!worker) {
      say(sessionId, "agent_message_chunk", "No UltraVibe agent is waiting. In the agent's chat, call wait_for_instructions with an id such as gemini-1, then send this again.");
      return { stopReason: "end_turn" };
    }
    // A fresh reply id per turn, so an answer to a cancelled turn never ends a later one.
    // shortcut: such a late answer stays queued on its dead id until the server restarts; drop it if those pile up.
    me = `${OWN_PREFIX}${randomUUID()}`;
    const text = blocks.map(blockText).filter(Boolean).join("\n\n");
    const instruction = current.cwd ? `Working directory: ${current.cwd}\n\n${text}` : text;
    stopRelay = await relayActivity(sessionId, worker);
    if (abort.signal.aborted) return { stopReason: "cancelled" };
    await callTool("send_instruction", { id: worker, from: me, instruction });
    say(sessionId, "agent_thought_chunk", `Sent to UltraVibe agent ${worker}; waiting for its reply.`);
    let reconnecting = false;
    for (;;) {
      let outcome;
      try {
        outcome = await callTool("wait_for_instructions", { id: me, timeout_seconds: WAIT_SECONDS }, abort.signal);
      } catch (error) {
        if (abort.signal.aborted) return { stopReason: "cancelled" };
        // The server restarted or dropped the stream: reconnect and wait again; the reply stays queued on our id.
        if (!reconnecting) say(sessionId, "agent_thought_chunk", `Lost the connection to UltraVibe (${error instanceof Error ? error.message : error}); still waiting for ${worker}.`);
        reconnecting = true;
        client = undefined;
        await new Promise((resolve) => setTimeout(resolve, 2000));
        continue;
      }
      // Ignore anything but this worker's answer (e.g. a late reply from a worker picked earlier).
      if ((outcome.status === "received" && outcome.reply && outcome.from === worker) || outcome.status === "killed") {
        await stopRelay();
        say(sessionId, "agent_message_chunk", outcome.instruction ?? outcome.message);
        return { stopReason: "end_turn" };
      }
      if (abort.signal.aborted || outcome.status === "aborted") return { stopReason: "cancelled" };
    }
  } catch (error) {
    if (abort.signal.aborted) return { stopReason: "cancelled" };
    throw error;
  } finally {
    await stopRelay?.();
    // Free the turn's id: it leaves read_IDs, and a wait the cancel left parked on the server ends.
    if (me) await callTool("send_instruction", { id: me, kill: true }, undefined, 3000).catch(() => {});
    if (current.abort === abort) current.abort = undefined;
  }
}

const handlers = {
  initialize: () => ({
    protocolVersion: 1,
    agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: true } },
    authMethods: [],
    agentInfo: { name: "ultravibe", title: "UltraVibe", version: "1.0.0" },
  }),
  "session/new": async ({ cwd }) => {
    const sessionId = randomUUID();
    session(sessionId, cwd);
    return { sessionId, models: await models("auto") };
  },
  // The conversation lives in the UltraVibe agent's own chat, so there is no history to replay.
  "session/load": async ({ sessionId, cwd }) => ({ models: await models(session(sessionId, cwd).model) }),
  "session/set_model": ({ sessionId, modelId }) => {
    session(sessionId).model = modelId;
    return {};
  },
  "session/prompt": prompt,
  "session/cancel": ({ sessionId }) => sessions.get(sessionId)?.abort?.abort(),
};

createInterface({ input: process.stdin })
  .on("line", async (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      send({ id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (typeof message.method !== "string") return; // a response; this agent sends no requests
    const handler = handlers[message.method];
    if (message.id === undefined) {
      await Promise.resolve(handler?.(message.params ?? {})).catch(() => {});
      return;
    }
    if (!handler) {
      send({ id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
      return;
    }
    try {
      send({ id: message.id, result: (await handler(message.params ?? {})) ?? {} });
    } catch (error) {
      send({ id: message.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
    }
  })
  .on("close", () => process.exit(0));
