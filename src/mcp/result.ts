import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export const MAX_STRUCTURED_RESPONSE_BYTES = 5 * 1024 * 1024;

export interface McpToolResult extends CallToolResult {
  structuredContent: Record<string, unknown>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorResponse(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): McpToolResult {
  const value = {
    error: {
      code,
      message,
      ...(details === undefined ? {} : { details }),
    },
  };
  return {
    isError: true,
    structuredContent: value,
    content: [{ type: "text", text: JSON.stringify(value) }],
  };
}

export function objectResponse(
  value: unknown,
  content?: CallToolResult["content"],
): McpToolResult {
  if (!isRecord(value)) {
    return errorResponse(
      "invalid_structured_content",
      "The tool produced invalid structured output. structuredContent must be an object.",
      { receivedType: describeType(value) },
    );
  }

  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch (error) {
    return errorResponse(
      "invalid_structured_content",
      "The tool produced structured output that could not be serialized.",
      { cause: error instanceof Error ? error.message : String(error) },
    );
  }

  const responseContent = content ?? [{ type: "text", text: encoded }];
  let responseBytes: number;
  try {
    responseBytes = Buffer.byteLength(JSON.stringify({ structuredContent: value, content: responseContent }), "utf8");
  } catch (error) {
    return errorResponse(
      "invalid_tool_content",
      "The tool produced MCP content that could not be serialized.",
      { cause: error instanceof Error ? error.message : String(error) },
    );
  }

  if (responseBytes > MAX_STRUCTURED_RESPONSE_BYTES) {
    return errorResponse(
      "response_too_large",
      "The tool response exceeded UltraVibe's internal size limit and was not forwarded.",
      {
        responseBytes,
        maxBytes: MAX_STRUCTURED_RESPONSE_BYTES,
        truncated: true,
      },
    );
  }

  return { structuredContent: value, content: responseContent };
}

function describeType(value: unknown): string {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  return typeof value;
}
