import { spawn } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';

const [logFile, stateFile] = process.argv.slice(2);
if (!logFile) {
  process.stderr.write('Usage: tunnel-log-monitor.mjs <tunnel-log>\n');
  process.exit(2);
}

const tail = spawn('tail', ['-n', '0', '-F', logFile], { stdio: ['ignore', 'pipe', 'ignore'] });
let buffer = '';
let lastKey = '';
let lastAt = 0;
let severeEvents = [];

function emit(key, message) {
  const now = Date.now();
  if (key === lastKey && now - lastAt < 10_000) return;
  lastKey = key;
  lastAt = now;
  process.stderr.write(`[UltraVibe] ${message}\n`);
}

function recordSevere(reason) {
  const now = Date.now();
  severeEvents = severeEvents.filter((timestamp) => now - timestamp < 60_000);
  severeEvents.push(now);
  if (severeEvents.length < 3 || !stateFile) return;
  const state = { restartRequested: true, reason, consecutiveFailures: severeEvents.length, detectedAt: new Date().toISOString() };
  const temporary = `${stateFile}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, stateFile);
}

function detail(event) {
  const value = event.error ?? event.reason ?? event.first_failing_dependency ?? '';
  return String(value).replace(/\s+/g, ' ').slice(0, 400);
}

function inspect(line) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }
  const message = String(event.msg ?? '');
  const error = detail(event);
  const combined = `${message} ${error}`;

  if (message === '🟢 tunnel-client started') {
    severeEvents = [];
  } else if (message === 'poller recovered; polling operational') {
    emit('poll-recovered', 'OpenAI control-plane polling recovered.');
  } else if (message === 'poll failed; backing off' || message === 'poll timed out; backing off') {
    emit('poll-failed', `OpenAI tunnel unhealthy: control-plane polling failed${error ? ` (${error})` : ''}.`);
  } else if (message.includes('command response deadline reached')) {
    emit('deadline', 'OpenAI tunnel unhealthy: a command response deadline was reached. The request was retired safely.');
    recordSevere('repeated command response deadlines');
  } else if (/client_internal|\b502\b/i.test(combined)) {
    emit('client-internal', `OpenAI tunnel unhealthy: MCP requests are failing with client_internal 502${error ? ` (${error})` : ''}.`);
    recordSevere('repeated client_internal 502 responses');
  } else if (message === 'failed to post response to control plane' || message === 'failed to post error response to control plane') {
    emit('post-failed', `OpenAI tunnel unhealthy: a response could not be delivered to the control plane${error ? ` (${error})` : ''}.`);
  } else if (message.includes('stdio MCP command failed') || message === 'failed to read response from MCP server') {
    emit('stdio-failed', `MCP stdio transport failed${error ? ` (${error})` : ''}.`);
    recordSevere('repeated MCP stdio transport failures');
  } else if (message === 'start failed, rolling back' || message === 'OnStart hook failed') {
    emit('start-failed', `Tunnel startup failed${error ? ` (${error})` : ''}.`);
  }
}

tail.stdout.on('data', (chunk) => {
  buffer += chunk.toString();
  const lines = buffer.split('\n');
  buffer = lines.pop() ?? '';
  for (const line of lines) inspect(line);
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => tail.kill(signal));
}

tail.on('exit', (code) => {
  process.exitCode = code ?? 0;
});
