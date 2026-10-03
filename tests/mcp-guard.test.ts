import { describe, expect, it } from "vitest";
import {
  CONTINUING_TIMEOUT_MESSAGE,
  McpStdioGuard,
  safeToolResponse,
} from "../scripts/mcp-stdio-guard.mjs";

describe("MCP stdio guard", () => {
  it("replaces malformed and oversized downstream tool results", () => {
    const malformed = safeToolResponse({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [], structuredContent: [] },
    }, "bad_tool", 1024);
    expect(malformed).toMatchObject({
      replaced: true,
      reason: "invalid_tool_response",
      message: { result: { structuredContent: { error: { code: "invalid_tool_response" } } } },
    });

    const oversized = safeToolResponse({
      jsonrpc: "2.0",
      id: 2,
      result: { content: [], structuredContent: { payload: "x".repeat(2048) } },
    }, "large_tool", 1024);
    expect(oversized).toMatchObject({
      replaced: true,
      reason: "response_too_large",
      message: { result: { structuredContent: { error: { details: { truncated: true, maxBytes: 1024 } } } } },
    });
  });

  it("times out one call, drops its late response, and keeps subsequent calls usable", async () => {
    const upstream: any[] = [];
    let guard: McpStdioGuard;
    const writeDownstream = (data: string) => {
      const message = JSON.parse(data);
      if (message.method !== "tools/call") return;
      const response = {
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [], structuredContent: { ok: true, tool: message.params.name } },
      };
      setTimeout(() => guard.receiveDownstream(`${JSON.stringify(response)}\n`), message.params.name === "slow" ? 40 : 0);
    };
    guard = new McpStdioGuard({
      writeDownstream,
      writeUpstream: (data: string) => upstream.push(JSON.parse(data)),
      defaultTimeoutMs: 10,
      functionalCheckIntervalMs: 60_000,
    });

    guard.receiveUpstream(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slow", arguments: {} } })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 15));
    guard.receiveUpstream(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "fast", arguments: {} } })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(upstream).toHaveLength(2);
    expect(upstream[0]).toMatchObject({
      id: 1,
      result: {
        isError: true,
        structuredContent: {
          error: {
            code: "tool_timeout",
            message: CONTINUING_TIMEOUT_MESSAGE,
            details: { timeoutMs: 10, tool: "slow", operationMayStillBeRunning: true },
          },
        },
      },
    });
    expect(upstream[1]).toMatchObject({ id: 2, result: { structuredContent: { ok: true, tool: "fast" } } });
    guard.stop();
  });
});
