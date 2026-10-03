import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const projectRoot = resolve(new URL('..', import.meta.url).pathname);
const command = resolve(projectRoot, 'scripts/run-mcp.sh');
const runtimeDirectory = mkdtempSync(join(tmpdir(), 'ultravibe-mcp-smoke-'));
const transport = new StdioClientTransport({
  command,
  env: {
    ...process.env,
    ULTRAVIBE_FUNCTIONAL_CHECK: 'smoke',
    MCP_LOG_DIR: runtimeDirectory,
    MCP_RUNTIME_LOG: join(runtimeDirectory, 'runtime.log'),
    MCP_STATE_DIR: runtimeDirectory,
    MCP_HEALTH_STATE: join(runtimeDirectory, 'mcp-health.json'),
    MCP_LOG_FILE: join(runtimeDirectory, 'combine-mcp.log'),
  },
  stderr: 'pipe',
});
const client = new Client({ name: 'ultravibe-functional-smoke', version: '1.0.0' });
let stderr = '';

try {
  await client.connect(transport);
  transport.stderr?.on('data', (chunk) => {
    stderr = `${stderr}${chunk.toString()}`.slice(-16_384);
  });
  const tools = await client.listTools();
  if (!tools.tools.some((tool) => tool.name === 'utility_health')) {
    throw new Error('The aggregated MCP did not expose utility_health');
  }
  const result = await client.callTool({ name: 'utility_health', arguments: {} });
  if (result.isError || result.structuredContent?.ok !== true) {
    throw new Error(`utility_health failed: ${JSON.stringify(result)}`);
  }
  process.stdout.write(`${JSON.stringify({ ok: true, tool: 'utility_health', toolCount: tools.tools.length })}\n`);
} catch (error) {
  const detail = stderr.trim() ? `\nRecent MCP stderr:\n${stderr.trim()}` : '';
  process.stderr.write(`Functional MCP smoke check failed: ${error instanceof Error ? error.message : String(error)}${detail}\n`);
  process.exitCode = 1;
} finally {
  await client.close().catch(() => {});
  rmSync(runtimeDirectory, { recursive: true, force: true });
}
