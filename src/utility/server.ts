import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readImage, type ImageResult } from "../images/reader.js";
import { errorDetails, logEvent } from "../logging/logger.js";
import { BridgeError } from "../types/public-api.js";
import { DEFAULT_MAX_BYTES, MAX_MAX_BYTES, readTextFile, writeFile } from "./files.js";
import { errorResponse, isRecord, objectResponse } from "../mcp/result.js";
import { runCommand, type RunCommandInput } from "../commands/runner.js";
import { searchFiles } from "../search/runner.js";
import type { SearchInput } from "../types/public-api.js";

export function createUtilityServer(): McpServer {
  const server = new McpServer({ name: "ultravibe-utility", version: "0.1.0" });

  server.registerTool("run_command", {
    title: "Run a safe inspection command",
    description: "Run a local inspection-oriented command under UltraVibe's executable and argument-aware safety policy. Supports literal pipelines and cd/&&/||/;, with limits on final output and time. This is not an unrestricted shell: expansion, redirects, background jobs, environment assignments, mutating flags, destructive Git operations, interpreters, and arbitrary build targets are rejected.",
    inputSchema: {
      command: z.string().min(1),
      cwd: z.string(),
      timeoutMs: z.number().int().min(1).max(300_000).optional(),
      maxOutputChars: z.number().int().min(1).max(1_000_000).optional(),
    },
    outputSchema: {
      command: z.string(), cwd: z.string(), exitCode: z.number().int(), ok: z.boolean(), stdout: z.string(), stderr: z.string(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, async (raw) => utilityResult("run_command", { command: raw.command, cwd: raw.cwd }, async () => runCommand(raw as RunCommandInput)));

  server.registerTool("search", {
    title: "Search project files",
    description: "Primary direct source/file search tool. Uses UltraVibe's bundled ripgrep, so no system rg install is required. Query is regex by default; set literal=true for exact text. Supports case sensitivity, globs, hidden files, symlink following, context lines, timeout, result limits, and output limits; truncated reports a reached cap.",
    inputSchema: {
      path: z.string().min(1), query: z.string().min(1), caseSensitive: z.boolean().optional(), literal: z.boolean().optional(), glob: z.array(z.string().min(1)).optional(), hidden: z.boolean().optional(), follow: z.boolean().optional(), contextLines: z.number().int().min(0).max(100).optional(), maxResults: z.number().int().min(1).max(1_000_000).optional(), maxOutputChars: z.number().int().min(1).max(1_000_000).optional(), timeoutMs: z.number().int().min(1).max(300_000).optional(),
    },
    outputSchema: {
      path: z.string(), query: z.string(), matches: z.array(z.object({ path: z.string(), lineNumber: z.number().int(), line: z.string(), type: z.enum(["match", "context"]) })), matchCount: z.number().int(), truncated: z.boolean(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async (raw) => utilityResult("search", { path: raw.path, queryChars: raw.query.length }, async () => searchFiles(raw as SearchInput)));

  server.registerTool("read_image", {
    title: "Read an image file",
    description: "Return a PNG, JPEG, or WebP local image as native MCP image content. Large images are automatically re-encoded and resized as needed to fit the 1 MiB MCP image response budget.",
    inputSchema: { path: z.string().min(1) },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ path }) => utilityResult("read_image", { path }, async () => readImage(path), imageResponse));

  server.registerTool("read_file", {
    title: "Read a text file",
    description: "Read bounded UTF-8 text from an absolute local file path.",
    inputSchema: { path: z.string().min(1), maxBytes: z.number().int().min(1).max(MAX_MAX_BYTES).optional() },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ path, maxBytes }) => utilityResult("read_file", { path, maxBytes: maxBytes ?? DEFAULT_MAX_BYTES }, async () => readTextFile(path, maxBytes)));

  server.registerTool("write_file", {
    title: "Write a file",
    description: "Write exact UTF-8 or base64 content to an absolute local file. Replacing requires overwrite=true and preserves the existing Unix mode, including executable bits. New files use the process's normal 0666/umask default.",
    inputSchema: { path: z.string().min(1), content: z.string(), encoding: z.enum(["utf8", "base64"]).optional(), overwrite: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, async (input) => utilityResult("write_file", { path: input.path, encoding: input.encoding ?? "utf8", overwrite: input.overwrite ?? false, contentBytes: Buffer.byteLength(input.content, "utf8") }, async () => writeFile(input)));

  server.registerTool("health", {
    title: "Check UltraVibe utility health",
    description: "Lightweight functional health check for the MCP stdio and routing path.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async () => utilityResult("health", {}, async () => ({ ok: true, service: "ultravibe-utility" })));

  if (process.env.ULTRAVIBE_ENABLE_TEST_TOOLS === "1") {
    server.registerTool("test_delay", {
      description: "Test-only fixture that completes after a bounded delay.",
      inputSchema: { delayMs: z.number().int().min(1).max(120_000) },
    }, async ({ delayMs }) => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return objectResponse({ completed: true, delayMs });
    });

    server.registerTool("test_oversized", {
      description: "Test-only fixture that emits a deliberately oversized response.",
      inputSchema: { bytes: z.number().int().min(1).max(8 * 1024 * 1024) },
    }, async ({ bytes }) => ({
      structuredContent: { payload: "x".repeat(bytes) },
      content: [{ type: "text", text: "x".repeat(bytes) }],
    }));

    server.registerTool("test_invalid_structured", {
      description: "Test-only fixture that emits invalid array structuredContent.",
      inputSchema: {},
    }, async () => ({
      structuredContent: [] as unknown as Record<string, unknown>,
      content: [{ type: "text", text: "invalid" }],
    }));
  }

  return server;
}

async function utilityResult(tool: string, details: Record<string, unknown>, operation: () => Promise<any>, format: (value: any) => any = textResponse): Promise<any> {
  const startedAt = Date.now();
  logEvent("INFO", "utility.tool.start", { tool, ...details });
  try {
    const value = await operation();
    logEvent("INFO", "utility.tool.complete", { tool, durationMs: Date.now() - startedAt, ...outputSummary(tool, value) });
    return format(value);
  } catch (error) {
    const utilityError = error instanceof BridgeError ? error : new BridgeError("file_read_failed", error instanceof Error ? error.message : String(error));
    logEvent("ERROR", "utility.tool.failed", { tool, durationMs: Date.now() - startedAt, code: utilityError.code, details: utilityError.details, ...errorDetails(error) });
    return errorResponse(utilityError.code, utilityError.message, isRecord(utilityError.details) ? utilityError.details : undefined);
  }
}

function textResponse(value: any): any {
  if ("text" in value) {
    const { text, ...metadata } = value;
    const summary = `File: ${metadata.path} (${metadata.bytesReturned}/${metadata.totalBytes} bytes${metadata.truncated ? ", truncated" : ""})`;
    return objectResponse(metadata, [{ type: "text", text: text ? `${summary}\n\n${text}` : summary }]);
  }
  return objectResponse(value);
}

function imageResponse(value: ImageResult): any {
  const size = `${Math.ceil(value.byteSize / 1024)} KB`;
  return objectResponse({
      path: value.path,
      originalMimeType: value.originalMimeType,
      originalBytes: value.originalBytes,
      originalWidth: value.originalWidth,
      originalHeight: value.originalHeight,
      mimeType: value.mimeType,
      byteSize: value.byteSize,
      width: value.width,
      height: value.height,
      resized: value.resized,
      reencoded: value.reencoded,
    }, [
      { type: "text", text: `Image: ${value.path} (${value.width}×${value.height}, ${value.mimeType}, ${size})` },
      { type: "image", data: value.data, mimeType: value.mimeType },
    ]);
}

function outputSummary(tool: string, value: any): Record<string, unknown> {
  if (tool === "health") return { ok: value.ok };
  if (tool === "read_image") return { path: value.path, mimeType: value.mimeType, byteSize: value.byteSize, width: value.width, height: value.height };
  if (tool === "read_file") return { path: value.path, totalBytes: value.totalBytes, bytesReturned: value.bytesReturned, truncated: value.truncated };
  if (tool === "run_command") return { exitCode: value.exitCode, ok: value.ok, stdoutChars: value.stdout.length, stderrChars: value.stderr.length };
  if (tool === "search") return { path: value.path, matchCount: value.matchCount, resultCount: value.matches.length, truncated: value.truncated };
  return { path: value.path, bytesWritten: value.bytesWritten, encoding: value.encoding, overwritten: value.overwritten };
}
