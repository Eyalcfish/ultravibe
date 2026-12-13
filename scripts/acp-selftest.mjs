// End-to-end check of scripts/acp-agent.mjs against the running UltraVibe
// server: speaks ACP to the agent over stdio (as T3 Code does) while a scripted
// worker parks in wait_for_instructions and replies. Usage: node scripts/acp-selftest.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

process.loadEnvFile(".env.local");
const workerId = `acp-selftest-${process.pid}`;
const worker = new Client({ name: "acp-selftest-worker", version: "1.0.0" });
await worker.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${process.env.MCP_PORT}/mcp/${process.env.MCP_URL_TOKEN}`)));
const tool = async (name, args) => JSON.parse((await worker.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })).content[0].text);

const agent = spawn(process.execPath, ["scripts/acp-agent.mjs"], { stdio: ["pipe", "pipe", "inherit"] });
const pending = new Map();
const updates = [];
let nextId = 1;
createInterface({ input: agent.stdout }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "session/update") updates.push(message.params.update);
  else pending.get(message.id)?.(message);
});
const request = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  agent.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
});
const lastMessage = () => updates.filter((update) => update.sessionUpdate === "agent_message_chunk").at(-1)?.content.text;

try {
  assert.equal((await request("initialize", { protocolVersion: 1, clientCapabilities: {} })).result.protocolVersion, 1);

  // The worker parks before the session starts, so it is offered as a model.
  const parked = tool("wait_for_instructions", { id: workerId, timeout_seconds: 50 });
  await new Promise((resolve) => setTimeout(resolve, 500));
  const created = (await request("session/new", { cwd: process.cwd(), mcpServers: [] })).result;
  assert.equal(created.models.currentModelId, "auto");
  assert.ok(created.models.availableModels.some((model) => model.modelId === workerId), "worker offered as a model");
  assert.equal((await request("session/set_model", { sessionId: created.sessionId, modelId: workerId })).error, undefined);

  const turn = request("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "say pong" }] });
  const task = await parked;
  assert.equal(task.status, "received");
  assert.match(task.instruction, /say pong/);
  assert.match(task.instruction, /reply: true/);
  await worker.callTool({ name: "run_command", arguments: { command: "echo acp-activity-check", agent_id: workerId } });
  await worker.callTool({ name: "run_command", arguments: { command: "echo other-agent-work", agent_id: "someone-else" } });
  await tool("send_instruction", { id: task.from, instruction: "pong", reply: true, from: workerId });
  assert.deepEqual((await turn).result, { stopReason: "end_turn" });
  assert.equal(lastMessage(), "pong");

  // The worker's command shows as a finished tool call, before the reply.
  const call = updates.find((update) => update.sessionUpdate === "tool_call" && update.title === "echo acp-activity-check");
  assert.equal(call?.kind, "execute");
  const done = updates.find((update) => update.sessionUpdate === "tool_call_update" && update.toolCallId === call.toolCallId);
  assert.equal(done?.status, "completed");
  assert.match(done.content[0].content.text, /acp-activity-check/);
  assert.ok(updates.indexOf(done) < updates.findLastIndex((update) => update.sessionUpdate === "agent_message_chunk"), "tool call relayed before the reply");
  assert.ok(!updates.some((update) => update.title === "echo other-agent-work"), "another agent's command is not shown");

  // A reply from another id does not end the turn; cancel does.
  const cancelled = request("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "never answered" }] });
  const task2 = await tool("wait_for_instructions", { id: workerId, timeout_seconds: 50 });
  assert.notEqual(task2.from, task.from, "each turn has its own reply id");
  await tool("send_instruction", { id: task2.from, instruction: "stray", reply: true, from: "someone-else" });
  await new Promise((resolve) => setTimeout(resolve, 500));
  agent.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: created.sessionId } })}\n`);
  assert.deepEqual((await cancelled).result, { stopReason: "cancelled" });
  assert.equal(lastMessage(), "pong");

  // The cancelled turn's late answer does not end the next turn. "absorbed" uses up the wait a cancel
  // leaves parked on the stateless server when nothing frees the turn's id, so the check fails on such code.
  await tool("send_instruction", { id: task2.from, instruction: "absorbed", reply: true, from: "someone-else" });
  await tool("send_instruction", { id: task2.from, instruction: "late", reply: true, from: workerId });
  const fresh = request("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "say fresh" }] });
  const task3 = await tool("wait_for_instructions", { id: workerId, timeout_seconds: 50 });
  await tool("send_instruction", { id: task3.from, instruction: "fresh", reply: true, from: workerId });
  assert.deepEqual((await fresh).result, { stopReason: "end_turn" });
  assert.equal(lastMessage(), "fresh");
  assert.ok(!updates.some((update) => update.content?.text === "late"), "late answer never shown");

  console.log("ACP selftest passed");
} finally {
  await tool("send_instruction", { id: workerId, kill: true }).catch(() => {});
  agent.kill();
  await worker.close();
}
