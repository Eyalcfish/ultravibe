import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTINUING_TIMEOUT_MESSAGE } from "../scripts/mcp-stdio-guard.mjs";

describe.sequential("aggregated MCP reliability boundary", () => {
  let client: Client;
  let transport: StdioClientTransport;
  let runtimeDirectory: string;

  beforeAll(async () => {
    runtimeDirectory = mkdtempSync(join(tmpdir(), "ultravibe-mcp-stack-"));
    transport = new StdioClientTransport({
      command: `${process.cwd()}/scripts/run-mcp.sh`,
      env: {
        ...process.env,
        ULTRAVIBE_ENABLE_TEST_TOOLS: "1",
        ULTRAVIBE_TOOL_TIMEOUTS: JSON.stringify({ utility_test_delay: 75 }),
        ULTRAVIBE_MAX_RESPONSE_BYTES: "100000",
        MCP_LOG_DIR: runtimeDirectory,
        MCP_RUNTIME_LOG: join(runtimeDirectory, "runtime.log"),
        MCP_STATE_DIR: runtimeDirectory,
        MCP_HEALTH_STATE: join(runtimeDirectory, "mcp-health.json"),
        MCP_LOG_FILE: join(runtimeDirectory, "combine-mcp.log"),
        CODEX_BRIDGE_DB: join(runtimeDirectory, "bridge.sqlite"),
      },
      stderr: "pipe",
    });
    client = new Client({ name: "ultravibe-reliability-test", version: "1.0.0" });
    await client.connect(transport);
  }, 60_000);

  afterAll(async () => {
    await client?.close();
    if (runtimeDirectory) rmSync(runtimeDirectory, { recursive: true, force: true });
  });

  it("returns a local timeout before the tunnel deadline and remains usable", async () => {
    const startedAt = Date.now();
    const timedOut = await client.callTool({ name: "utility_test_delay", arguments: { delayMs: 250 } });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(timedOut).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: "tool_timeout",
          message: CONTINUING_TIMEOUT_MESSAGE,
          details: { timeoutMs: 75, tool: "utility_test_delay", operationMayStillBeRunning: true },
        },
      },
    });

    const healthStartedAt = Date.now();
    await expect(client.callTool({ name: "utility_health", arguments: {} })).resolves.toMatchObject({
      structuredContent: { ok: true },
    });
    expect(Date.now() - healthStartedAt).toBeLessThan(5_000);
  });

  it("exposes bundled Utility search in the installed aggregate stack", async () => {
    await expect(client.callTool({ name: "utility_search", arguments: { path: process.cwd(), query: "createUtilityServer", glob: ["src/**/*.ts"] } })).resolves.toMatchObject({
      structuredContent: { matchCount: expect.any(Number), matches: expect.arrayContaining([expect.objectContaining({ path: "src/utility/server.ts" })]) },
    });
  });

  it("rejects malformed structuredContent and remains usable", async () => {
    await expect(client.callTool({ name: "utility_test_invalid_structured", arguments: {} })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: "invalid_tool_response" } },
    });
    await expect(client.callTool({ name: "utility_health", arguments: {} })).resolves.toMatchObject({ structuredContent: { ok: true } });
  });

  it("bounds oversized downstream responses and remains usable", async () => {
    const result = await client.callTool({ name: "utility_test_oversized", arguments: { bytes: 150_000 } });
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: { code: "response_too_large", details: { maxBytes: 100_000, truncated: true } },
      },
    });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(10_000);
    await expect(client.callTool({ name: "utility_health", arguments: {} })).resolves.toMatchObject({ structuredContent: { ok: true } });
  });
});
