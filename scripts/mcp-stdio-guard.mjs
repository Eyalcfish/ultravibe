import { randomUUID } from 'node:crypto';

export const DEFAULT_TOOL_TIMEOUT_MS = 90_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const CONTINUING_TIMEOUT_MESSAGE = 'The tool call did not complete within the maximum wait time. The underlying operation may still be running. Check its status before retrying.';

export class McpStdioGuard {
  constructor({
    writeDownstream,
    writeUpstream,
    log = () => {},
    state = () => {},
    defaultTimeoutMs = DEFAULT_TOOL_TIMEOUT_MS,
    toolTimeouts = {},
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    functionalTool = 'utility_health',
    functionalCheckIntervalMs = 20_000,
    functionalCheckTimeoutMs = 5_000,
    maxFunctionalFailures = 3,
    onUnhealthy = () => {},
  }) {
    this.writeDownstream = writeDownstream;
    this.writeUpstream = writeUpstream;
    this.log = log;
    this.state = state;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.toolTimeouts = toolTimeouts;
    this.maxResponseBytes = maxResponseBytes;
    this.functionalTool = functionalTool;
    this.functionalCheckIntervalMs = functionalCheckIntervalMs;
    this.functionalCheckTimeoutMs = functionalCheckTimeoutMs;
    this.maxFunctionalFailures = maxFunctionalFailures;
    this.onUnhealthy = onUnhealthy;
    this.pending = new Map();
    this.retired = new Map();
    this.internal = new Map();
    this.inputBuffer = '';
    this.outputBuffer = '';
    this.initialized = false;
    this.functionalFailures = 0;
    this.instanceId = randomUUID();
  }

  startupSmoke(timeoutMs = 30_000) {
    if (this.startupSmokePromise) return this.startupSmokePromise;
    this.startupSmokePromise = new Promise((resolve, reject) => {
      const id = `__ultravibe_startup_initialize__${this.instanceId}`;
      const key = idKey(id);
      const timer = setTimeout(() => this.failStartupSmoke(key, new Error(`startup initialize timed out after ${timeoutMs}ms`)), timeoutMs);
      this.internal.set(key, { kind: 'startup_initialize', timer, startedAt: Date.now(), resolve, reject, timeoutMs });
      this.writeDownstream(`${JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'ultravibe-runtime-supervisor', version: '1.0.0' },
        },
      })}\n`);
    });
    return this.startupSmokePromise;
  }

  receiveUpstream(chunk) {
    this.inputBuffer += chunk.toString();
    const lines = this.inputBuffer.split('\n');
    this.inputBuffer = lines.pop() ?? '';
    for (const line of lines) this.handleUpstreamLine(line);
  }

  receiveDownstream(chunk) {
    this.outputBuffer += chunk.toString();
    const lines = this.outputBuffer.split('\n');
    this.outputBuffer = lines.pop() ?? '';
    for (const line of lines) this.handleDownstreamLine(line);
  }

  startFunctionalChecks() {
    if (this.functionalTimer) return;
    this.functionalTimer = setInterval(() => this.runFunctionalCheck(), this.functionalCheckIntervalMs);
    this.functionalTimer.unref?.();
  }

  stop() {
    if (this.functionalTimer) clearInterval(this.functionalTimer);
    for (const call of this.pending.values()) clearTimeout(call.timer);
    for (const check of this.internal.values()) clearTimeout(check.timer);
    for (const call of this.retired.values()) clearTimeout(call.expiryTimer);
    this.pending.clear();
    this.internal.clear();
    this.retired.clear();
  }

  handleUpstreamLine(line) {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.log(`[ERROR] mcp.guard.invalid_upstream_json detail=${JSON.stringify(error.message)}`);
      return;
    }

    if (message?.method === 'initialize' && hasId(message) && this.initializeResult) {
      this.writeUpstream(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: this.initializeResult })}\n`);
      this.log(`[INFO] mcp.guard.initialize_reused id=${JSON.stringify(message.id)}`);
      return;
    }

    if (message?.method === 'notifications/initialized') {
      this.initialized = true;
      this.startFunctionalChecks();
      this.state({ functionalStatus: 'pending', initializedAt: new Date().toISOString() });
      if (this.initializeResult) return;
    }

    if (message?.method === 'tools/call' && hasId(message)) {
      this.registerToolCall(message);
    }
    this.writeDownstream(`${line}\n`);
  }

  handleDownstreamLine(line) {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.log(`[ERROR] mcp.guard.invalid_downstream_json detail=${JSON.stringify(error.message)}`);
      return;
    }

    const key = hasId(message) ? idKey(message.id) : undefined;
    if (key && this.internal.has(key)) {
      this.finishInternalRequest(key, message);
      return;
    }
    if (key && this.retired.has(key)) {
      const retired = this.retired.get(key);
      clearTimeout(retired.expiryTimer);
      this.retired.delete(key);
      this.log(`[INFO] mcp.guard.late_response_dropped tool=${JSON.stringify(retired.tool)} id=${JSON.stringify(message.id)} durationMs=${Date.now() - retired.startedAt}`);
      this.state({ retiredResponses: this.retired.size });
      return;
    }

    const call = key ? this.pending.get(key) : undefined;
    if (call) {
      clearTimeout(call.timer);
      this.pending.delete(key);
      const safe = safeToolResponse(message, call.tool, this.maxResponseBytes);
      if (safe.replaced) {
        this.log(`[ERROR] mcp.guard.response_replaced tool=${JSON.stringify(call.tool)} id=${JSON.stringify(message.id)} reason=${safe.reason} originalBytes=${safe.originalBytes ?? 0}`);
      }
      this.state({
        lastToolSuccessAt: new Date().toISOString(),
        lastTool: call.tool,
        pendingCalls: this.pending.size,
      });
      this.writeUpstream(`${JSON.stringify(safe.message)}\n`);
      return;
    }

    if (Buffer.byteLength(line, 'utf8') > this.maxResponseBytes && hasId(message)) {
      const safe = oversizedResponse(message.id, 'unknown', Buffer.byteLength(line, 'utf8'), this.maxResponseBytes);
      this.log(`[ERROR] mcp.guard.response_replaced tool="unknown" id=${JSON.stringify(message.id)} reason=response_too_large originalBytes=${safe.originalBytes}`);
      this.writeUpstream(`${JSON.stringify(safe.message)}\n`);
      return;
    }
    this.writeUpstream(`${line}\n`);
  }

  registerToolCall(message) {
    const key = idKey(message.id);
    const tool = typeof message.params?.name === 'string' ? message.params.name : 'unknown';
    const timeoutMs = this.timeoutFor(tool);
    const startedAt = Date.now();
    const timer = setTimeout(() => this.timeoutCall(key, message, tool, timeoutMs, startedAt), timeoutMs);
    this.pending.set(key, { tool, timeoutMs, startedAt, timer });
    this.log(`[INFO] mcp.guard.tool_start tool=${JSON.stringify(tool)} id=${JSON.stringify(message.id)} timeoutMs=${timeoutMs}`);
    this.state({ lastTool: tool, pendingCalls: this.pending.size });
  }

  timeoutCall(key, message, tool, timeoutMs, startedAt) {
    if (!this.pending.delete(key)) return;
    const statusHint = statusHintFor(tool, message.params?.arguments);
    const operationId = operationIdFrom(message.params?.arguments);
    const expiryTimer = setTimeout(() => {
      this.retired.delete(key);
      this.state({ retiredResponses: this.retired.size });
    }, 60 * 60 * 1000);
    expiryTimer.unref?.();
    this.retired.set(key, { tool, startedAt, healthBlockUntil: Date.now() + 30_000, expiryTimer });
    this.writeDownstream(`${JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: message.id, reason: `UltraVibe maximum wait of ${timeoutMs}ms exceeded` },
    })}\n`);
    const result = timeoutResponse(message.id, tool, timeoutMs, operationId, statusHint);
    this.writeUpstream(`${JSON.stringify(result)}\n`);
    this.log(`[WARN] mcp.guard.tool_timeout tool=${JSON.stringify(tool)} id=${JSON.stringify(message.id)} timeoutMs=${timeoutMs} operationMayContinue=true`);
    this.state({
      lastTimeoutAt: new Date().toISOString(),
      lastTimeoutTool: tool,
      pendingCalls: this.pending.size,
      retiredResponses: this.retired.size,
    });
  }

  timeoutFor(tool) {
    const override = this.toolTimeouts[tool];
    return Number.isInteger(override) && override > 0 ? override : this.defaultTimeoutMs;
  }

  runFunctionalCheck() {
    const retiredStillBlocking = [...this.retired.values()].some((call) => Date.now() < call.healthBlockUntil);
    if (!this.initialized || this.pending.size > 0 || retiredStillBlocking || this.internal.size > 0) return;
    const id = `__ultravibe_health__${this.instanceId}__${Date.now()}`;
    const key = idKey(id);
    const timer = setTimeout(() => this.failFunctionalCheck(key, 'timeout'), this.functionalCheckTimeoutMs);
    this.internal.set(key, { kind: 'functional', timer, startedAt: Date.now() });
    this.writeDownstream(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: this.functionalTool, arguments: {} } })}\n`);
  }

  finishInternalRequest(key, message) {
    const check = this.internal.get(key);
    if (!check) return;
    if (check.kind === 'startup_initialize') {
      clearTimeout(check.timer);
      this.internal.delete(key);
      if (message.error || !isPlainObject(message.result)) {
        check.reject(new Error(`startup initialize failed: ${JSON.stringify(message.error ?? message.result)}`));
        return;
      }
      this.initializeResult = message.result;
      this.writeDownstream(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      const id = `__ultravibe_startup_health__${this.instanceId}`;
      const healthKey = idKey(id);
      const timer = setTimeout(() => this.failStartupSmoke(healthKey, new Error(`startup functional check timed out after ${check.timeoutMs}ms`)), check.timeoutMs);
      this.internal.set(healthKey, { ...check, kind: 'startup_health', timer });
      this.writeDownstream(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: this.functionalTool, arguments: {} } })}\n`);
      return;
    }
    if (check.kind === 'startup_health') {
      clearTimeout(check.timer);
      this.internal.delete(key);
      const ok = !message.error && message.result?.isError !== true && message.result?.structuredContent?.ok === true;
      if (!ok) {
        check.reject(new Error(`startup functional tool failed: ${JSON.stringify(message.error ?? message.result)}`));
        return;
      }
      this.initialized = true;
      this.functionalFailures = 0;
      this.startFunctionalChecks();
      this.state({
        functionalStatus: 'healthy',
        functionalFailures: 0,
        startupFunctionalSuccessAt: new Date().toISOString(),
        startupFunctionalDurationMs: Date.now() - check.startedAt,
      });
      check.resolve({ ok: true, tool: this.functionalTool });
      return;
    }
    this.finishFunctionalCheck(key, message);
  }

  finishFunctionalCheck(key, message) {
    const check = this.internal.get(key);
    if (!check) return;
    clearTimeout(check.timer);
    this.internal.delete(key);
    const ok = !message.error && message.result?.isError !== true && message.result?.structuredContent?.ok === true;
    if (!ok) {
      this.recordFunctionalFailure('tool_error');
      return;
    }
    const recovered = this.functionalFailures > 0;
    this.functionalFailures = 0;
    this.state({
      functionalStatus: 'healthy',
      functionalFailures: 0,
      lastFunctionalSuccessAt: new Date().toISOString(),
      functionalDurationMs: Date.now() - check.startedAt,
    });
    if (recovered) this.log('[INFO] mcp.guard.functional_recovered tool="utility_health"');
  }

  failFunctionalCheck(key, reason) {
    const check = this.internal.get(key);
    if (!check) return;
    clearTimeout(check.timer);
    this.internal.delete(key);
    this.recordFunctionalFailure(reason);
  }

  failStartupSmoke(key, error) {
    const check = this.internal.get(key);
    if (!check) return;
    clearTimeout(check.timer);
    this.internal.delete(key);
    this.state({ functionalStatus: 'unhealthy', startupFunctionalFailure: error.message });
    check.reject(error);
  }

  recordFunctionalFailure(reason) {
    this.functionalFailures += 1;
    this.log(`[WARN] mcp.guard.functional_failed tool=${JSON.stringify(this.functionalTool)} reason=${reason} consecutive=${this.functionalFailures}`);
    this.state({
      functionalStatus: 'unhealthy',
      functionalFailures: this.functionalFailures,
      lastFunctionalFailureAt: new Date().toISOString(),
      functionalFailureReason: reason,
    });
    if (this.functionalFailures >= this.maxFunctionalFailures) this.onUnhealthy(reason);
  }
}

export function safeToolResponse(message, tool, maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES) {
  const originalBytes = Buffer.byteLength(JSON.stringify(message), 'utf8');
  if (originalBytes > maxResponseBytes) return oversizedResponse(message.id, tool, originalBytes, maxResponseBytes);
  if (!isPlainObject(message?.result)) {
    return malformedResponse(message.id, tool, 'The downstream tool result must be an object.', originalBytes);
  }
  if ('structuredContent' in message.result && !isPlainObject(message.result.structuredContent)) {
    return malformedResponse(message.id, tool, 'structuredContent must be an object.', originalBytes);
  }
  if ('content' in message.result && !Array.isArray(message.result.content)) {
    return malformedResponse(message.id, tool, 'content must be an array.', originalBytes);
  }
  return { message, replaced: false, originalBytes };
}

export function timeoutResponse(id, tool, timeoutMs, operationId, statusHint) {
  const details = {
    timeoutMs,
    tool,
    operationMayStillBeRunning: true,
    ...(operationId ? { operationId } : {}),
    ...(statusHint ? { statusHint } : {}),
  };
  return toolError(id, 'tool_timeout', CONTINUING_TIMEOUT_MESSAGE, details);
}

function oversizedResponse(id, tool, originalBytes, maxBytes) {
  return {
    message: toolError(
      id,
      'response_too_large',
      "The tool response exceeded UltraVibe's internal size limit and was not forwarded.",
      { tool, originalBytes, maxBytes, truncated: true },
    ),
    replaced: true,
    reason: 'response_too_large',
    originalBytes,
  };
}

function malformedResponse(id, tool, problem, originalBytes) {
  return {
    message: toolError(
      id,
      'invalid_tool_response',
      `The downstream tool produced an invalid MCP response: ${problem}`,
      { tool, originalBytes },
    ),
    replaced: true,
    reason: 'invalid_tool_response',
    originalBytes,
  };
}

function toolError(id, code, message, details) {
  const value = { error: { code, message, details } };
  return {
    jsonrpc: '2.0',
    id,
    result: {
      isError: true,
      structuredContent: value,
      content: [{ type: 'text', text: JSON.stringify(value) }],
    },
  };
}

function statusHintFor(tool, args) {
  if (tool === 'codex_send_message' && typeof args?.chatId === 'string') {
    return `Call codex_get_chat with chatId ${args.chatId} before retrying.`;
  }
  return 'Use the corresponding status, history, or logs tool before retrying.';
}

function operationIdFrom(args) {
  if (!isPlainObject(args)) return undefined;
  for (const key of ['operationId', 'runId', 'processId', 'chatId']) {
    if (typeof args[key] === 'string' && args[key]) return args[key];
  }
  return undefined;
}

function hasId(message) {
  return message && Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== null;
}

function idKey(id) {
  return `${typeof id}:${String(id)}`;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
