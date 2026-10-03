export const DEFAULT_TOOL_TIMEOUT_MS: number;
export const DEFAULT_MAX_RESPONSE_BYTES: number;
export const CONTINUING_TIMEOUT_MESSAGE: string;

export interface GuardOptions {
  writeDownstream(data: string): void;
  writeUpstream(data: string): void;
  log?(message: string): void;
  state?(update: Record<string, unknown>): void;
  defaultTimeoutMs?: number;
  toolTimeouts?: Record<string, number>;
  maxResponseBytes?: number;
  functionalTool?: string;
  functionalCheckIntervalMs?: number;
  functionalCheckTimeoutMs?: number;
  maxFunctionalFailures?: number;
  onUnhealthy?(reason: string): void;
}

export class McpStdioGuard {
  constructor(options: GuardOptions);
  receiveUpstream(chunk: string | Buffer): void;
  receiveDownstream(chunk: string | Buffer): void;
  startupSmoke(timeoutMs?: number): Promise<{ ok: true; tool: string }>;
  startFunctionalChecks(): void;
  stop(): void;
}

export function safeToolResponse(
  message: Record<string, any>,
  tool: string,
  maxResponseBytes?: number,
): {
  message: Record<string, any>;
  replaced: boolean;
  reason?: string;
  originalBytes: number;
};
