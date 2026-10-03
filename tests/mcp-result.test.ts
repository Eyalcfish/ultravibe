import { describe, expect, it } from "vitest";
import { MAX_STRUCTURED_RESPONSE_BYTES, objectResponse } from "../src/mcp/result.js";

describe("MCP response validation", () => {
  it("accepts object structuredContent", () => {
    expect(objectResponse({ ok: true })).toMatchObject({
      structuredContent: { ok: true },
    });
  });

  it("rejects array structuredContent locally", () => {
    const result = objectResponse([{ invalid: true }]);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: "invalid_structured_content",
        details: { receivedType: "array" },
      },
    });
  });

  it("rejects unserializable and oversized structured output", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(objectResponse(circular).structuredContent).toMatchObject({ error: { code: "invalid_structured_content" } });

    const oversized = objectResponse({ payload: "x".repeat(MAX_STRUCTURED_RESPONSE_BYTES) });
    expect(oversized).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "response_too_large", details: { truncated: true } } },
    });
  });
});
