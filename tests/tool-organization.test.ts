import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { AppServerClient } from "../src/codex/app-server-client.js";
import { createMcpServer } from "../src/mcp/server.js";
import { openRegistry } from "../src/registry/db.js";
import { createUtilityServer } from "../src/utility/server.js";
import { temporaryDirectory } from "./temp.js";

const models = [
  { id: "gpt-5.6-sol", description: "Latest frontier agentic coding model.", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "adaptive" }, { reasoningEffort: "ultra" }] },
  { id: "gpt-5.6-terra", description: "Balanced agentic coding model.", supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }] },
  { id: "gpt-5.6-luna", description: "Fast and affordable agentic coding model.", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }] },
];

class CatalogCodex extends AppServerClient {
  readonly calls: Array<{ method: string; params?: any }> = [];
  private thread: any;
  private nextThread = 1;

  override async start(): Promise<void> {}

  override async request<T = any>(method: string, params?: any): Promise<T> {
    this.calls.push({ method, params });
    if (method === "model/list") return { data: models } as T;
    if (method === "thread/start") {
      this.thread = { id: `chat-${this.nextThread++}`, cwd: params.cwd, status: { type: "idle" }, turns: [] };
      return { thread: this.thread } as T;
    }
    if (method === "turn/start") {
      const turn = { id: "turn-1", status: { type: "inProgress" }, items: [] };
      this.thread.status = { type: "active" };
      this.thread.turns.push(turn);
      return { turn } as T;
    }
    if (method === "thread/read") return { thread: this.thread } as T;
    throw new Error(`Unexpected Codex method: ${method}`);
  }
}

async function connect(server: any): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "tool-organization-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

describe("MCP tool organization and Codex catalog schemas", () => {
  it("advertises direct run/search under Utility and not Codex", async () => {
    const utility = await connect(createUtilityServer());
    const codexClient = new CatalogCodex();
    const registry = openRegistry(join(temporaryDirectory("tool-org-"), "bridge.sqlite"));
    const codex = await connect(await createMcpServer(codexClient, registry));

    const utilityNames = (await utility.listTools()).tools.map((tool) => tool.name);
    const codexTools = (await codex.listTools()).tools;
    const codexNames = codexTools.map((tool) => tool.name);

    expect(utilityNames).toEqual(expect.arrayContaining(["read_file", "write_file", "edit_file", "grep_search", "run_command", "read_image", "health", "wait_for_instructions", "read_IDs", "read_activity", "send_instruction", "t3_thread_start", "t3_thread_send", "t3_thread_show"]));
    expect(codexNames).not.toContain("run_command");
    expect(codexNames).not.toContain("search");
    expect(codexNames).toEqual(expect.arrayContaining(["create_chat", "find_chats", "get_chat", "get_deep_chat", "send_message"]));

    const create = codexTools.find((tool) => tool.name === "create_chat")!;
    expect((create.inputSchema.properties?.model as any).enum).toEqual(models.map((model) => model.id));
    expect(create.description).toContain("gpt-5.6-luna");
    expect(create.description).toContain("Bare aliases");

    await utility.close();
    await codex.close();
    registry.close();
  });

  it("accepts an exact catalog model and rejects a vague alias with supported values", async () => {
    const codexClient = new CatalogCodex();
    const registry = openRegistry(join(temporaryDirectory("tool-model-"), "bridge.sqlite"));
    const client = await connect(await createMcpServer(codexClient, registry));

    await expect(client.callTool({ name: "create_chat", arguments: { cwd: process.cwd(), message: "inspect", model: "gpt-5.6-luna", reasoningEffort: "medium", waitForCompletion: false } })).resolves.toMatchObject({
      structuredContent: { chatId: "chat-1", status: "running" },
    });
    await expect(client.callTool({ name: "create_chat", arguments: { cwd: process.cwd(), message: "inspect", model: "gpt-5.6-sol", reasoningEffort: "adaptive", waitForCompletion: false } })).resolves.toMatchObject({
      structuredContent: { chatId: "chat-2", status: "running" },
    });
    const invalid = await client.callTool({ name: "create_chat", arguments: { cwd: process.cwd(), message: "inspect", model: "luna", reasoningEffort: "medium", waitForCompletion: false } });
    expect(invalid.isError).toBe(true);
    expect((((invalid as any).content[0]) as { text: string }).text).toMatch(/gpt-5\.6-luna|Invalid enum value/);

    const invalidEffort = await client.callTool({ name: "create_chat", arguments: { cwd: process.cwd(), message: "inspect", model: "gpt-5.6-luna", reasoningEffort: "high", waitForCompletion: false } });
    expect(invalidEffort).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "unsupported_setting", details: { model: "gpt-5.6-luna", supportedReasoningEfforts: ["low", "medium"] } } },
    });

    await client.close();
    registry.close();
  });
});
