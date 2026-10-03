import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { McpStdioGuard, DEFAULT_MAX_RESPONSE_BYTES, DEFAULT_TOOL_TIMEOUT_MS } from './mcp-stdio-guard.mjs';

const [binary, logFile, runtimeLog, healthStateFile] = process.argv.slice(2);
const watcher = spawn('tail', ['-n', '0', '-F', logFile], { stdio: ['ignore', 'pipe', 'ignore'] });
const mcp = spawn(binary, [], { detached: true, stdio: ['pipe', 'pipe', 'inherit'] });
const MAX_LOCAL_TOOL_TIMEOUT_MS = 90_000;
let logBuffer = '';
let pendingToolCall;
let stopped = false;
let exited = false;
let stopSignal;
let forcedExitCode;
const healthState = {
  runnerPid: process.pid,
  aggregatorPid: mcp.pid,
  watcherPid: watcher.pid,
  stackStatus: 'starting',
  startedAt: new Date().toISOString(),
  functionalStatus: 'waiting_for_initialization',
};

function log(message) {
  const line = `[${new Date().toLocaleTimeString('en-GB', { hour12: false })}] ${message}`;
  process.stderr.write(`${line}\n`);
  try {
    appendFileSync(runtimeLog, `${line}\n`);
  } catch (error) {
    process.stderr.write(`[${new Date().toLocaleTimeString('en-GB', { hour12: false })}] [ERROR] aggregator.log_write_failed detail=${error.message}\n`);
  }
}

function updateState(update) {
  if (!healthStateFile) return;
  Object.assign(healthState, update, { updatedAt: new Date().toISOString() });
  const temporary = `${healthStateFile}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(healthState, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, healthStateFile);
  } catch (error) {
    log(`[ERROR] aggregator.health_state_write_failed detail=${JSON.stringify(error.message)}`);
  }
}

function logAggregatorLine(line) {
  const toolCall = line.match(/Tool call: (.+), id: (.+)$/);
  if (toolCall) {
    if (pendingToolCall) {
      log(`[INFO] aggregator.tool_call id=${JSON.stringify(pendingToolCall.id)} tool=${JSON.stringify(pendingToolCall.tool)} parameters=${JSON.stringify('{}')}`);
    }
    if (toolCall[2].startsWith('__ultravibe_')) {
      pendingToolCall = undefined;
      return;
    }
    pendingToolCall = { tool: toolCall[1], id: toolCall[2] };
    return;
  }
  const toolArguments = line.match(/Tool arguments: (.*)$/);
  if (!toolArguments || !pendingToolCall) return;
  const boundedArguments = toolArguments[1].slice(0, 4_096);
  log(`[INFO] aggregator.tool_call id=${JSON.stringify(pendingToolCall.id)} tool=${JSON.stringify(pendingToolCall.tool)} parameters=${JSON.stringify(boundedArguments)}${toolArguments[1].length > boundedArguments.length ? ' truncated=true' : ''}`);
  pendingToolCall = undefined;
}

function parseTimeout(value, fallback) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, MAX_LOCAL_TOOL_TIMEOUT_MS);
}

function parseResponseLimit(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_MAX_RESPONSE_BYTES;
  return Math.min(parsed, DEFAULT_MAX_RESPONSE_BYTES);
}

function parseToolTimeouts(value) {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('expected an object');
    return Object.fromEntries(Object.entries(parsed).flatMap(([tool, timeout]) => {
      const validated = parseTimeout(timeout, 0);
      return validated > 0 ? [[tool, validated]] : [];
    }));
  } catch (error) {
    log(`[WARN] mcp.guard.invalid_timeout_overrides detail=${JSON.stringify(error.message)}`);
    return {};
  }
}

const guard = new McpStdioGuard({
  writeDownstream: (data) => {
    if (!mcp.stdin.destroyed) mcp.stdin.write(data);
  },
  writeUpstream: (data) => process.stdout.write(data),
  log,
  state: updateState,
  defaultTimeoutMs: parseTimeout(process.env.ULTRAVIBE_TOOL_TIMEOUT_MS, DEFAULT_TOOL_TIMEOUT_MS),
  toolTimeouts: parseToolTimeouts(process.env.ULTRAVIBE_TOOL_TIMEOUTS),
  maxResponseBytes: parseResponseLimit(process.env.ULTRAVIBE_MAX_RESPONSE_BYTES),
  onUnhealthy: (reason) => {
    log(`[ERROR] aggregator.functional_unhealthy reason=${reason} action=restart_stack`);
    forcedExitCode = 70;
    updateState({ stackStatus: 'unhealthy', functionalStatus: 'unhealthy' });
    stopGroup('SIGTERM');
  },
});

guard.startupSmoke().then(() => {
  log('[INFO] aggregator.functional_startup_passed tool="utility_health"');
  updateState({ functionalStatus: 'healthy' });
}).catch((error) => {
  log(`[ERROR] aggregator.functional_startup_failed detail=${JSON.stringify(error.message)} action=restart_stack`);
  forcedExitCode = 73;
  updateState({ stackStatus: 'failed', functionalStatus: 'unhealthy', failure: error.message });
  stopGroup('SIGTERM');
});

function stopGroup(signal) {
  if (stopped) return;
  stopped = true;
  guard.stop();
  watcher.kill(signal);
  log(`[INFO] aggregator.stop signal=${signal} processGroup=${mcp.pid}`);
  try {
    process.kill(-mcp.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') log(`[ERROR] aggregator.stop_failed detail=${JSON.stringify(error.message)}`);
  }
  setTimeout(() => {
    if (exited) return;
    log(`[WARN] aggregator.force_stop processGroup=${mcp.pid}`);
    try {
      process.kill(-mcp.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') log(`[ERROR] aggregator.force_stop_failed detail=${JSON.stringify(error.message)}`);
    }
  }, 5_000).unref();
}

watcher.stdout.on('data', (chunk) => {
  if (stopped) return;
  logBuffer += chunk;
  const lines = logBuffer.split('\n');
  logBuffer = lines.pop();
  for (const line of lines) {
    if (line.includes('Server started, listening on stdin/stdout')) {
      log(`[INFO] aggregator.ready transport=stdio pid=${mcp.pid} log=${logFile}`);
      updateState({ stackStatus: 'ready', readyAt: new Date().toISOString() });
      continue;
    }
    if (line.includes('Failed to initialize MCP server') || line.includes('Error loading configuration')) {
      log(`[ERROR] aggregator.start_failed detail=${line} log=${logFile}`);
      updateState({ stackStatus: 'failed', failure: line });
      forcedExitCode = 71;
      stopGroup('SIGTERM');
      continue;
    }
    logAggregatorLine(line);
  }
});

process.stdin.on('data', (chunk) => guard.receiveUpstream(chunk));
mcp.stdout.on('data', (chunk) => guard.receiveDownstream(chunk));
process.stdin.on('end', () => stopGroup('SIGTERM'));

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    stopSignal = signal;
    stopGroup(signal);
  });
}

mcp.stdin.on('error', (error) => {
  if (!stopped) {
    log(`[ERROR] aggregator.input_failed detail=${JSON.stringify(error.message)}`);
    forcedExitCode = 72;
    stopGroup('SIGTERM');
  }
});

mcp.on('error', (error) => {
  log(`[ERROR] aggregator.start_failed detail=${JSON.stringify(error.message)} log=${logFile}`);
  updateState({ stackStatus: 'failed', failure: error.message });
  forcedExitCode = 1;
  stopGroup('SIGTERM');
});

mcp.on('exit', (code, signal) => {
  exited = true;
  guard.stop();
  watcher.kill();
  updateState({ stackStatus: stopped ? 'stopped' : 'exited', exitCode: code, exitSignal: signal });
  process.exitCode = forcedExitCode
    ?? (stopSignal
      ? 128 + constants.signals[stopSignal]
      : signal
        ? 128 + constants.signals[signal]
        : (code ?? 1));
});

updateState({});
