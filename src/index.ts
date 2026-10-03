import { homedir } from "node:os";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AppServerClient } from "./codex/app-server-client.js";
import { createMcpServer } from "./mcp/server.js";
import { openRegistry } from "./registry/db.js";
import { errorDetails, getLogPath, logEvent } from "./logging/logger.js";

const databasePath = process.env.CODEX_BRIDGE_DB ?? join(homedir(), ".codex-chatgpt-bridge", "bridge.sqlite");
const appServerCommand = process.env.CODEX_APP_SERVER_COMMAND ?? "codex";
let shuttingDown = false;
let client: AppServerClient | undefined;
let registry: ReturnType<typeof openRegistry> | undefined;

process.once("SIGINT", () => shutdown("SIGINT", 130));
process.once("SIGTERM", () => shutdown("SIGTERM", 143));
process.once("SIGHUP", () => shutdown("SIGHUP", 129));
process.once("uncaughtException", (error) => {
  logEvent("ERROR", "bridge.uncaught_exception", errorDetails(error));
  process.exit(1);
});
process.once("unhandledRejection", (error) => {
  logEvent("ERROR", "bridge.unhandled_rejection", errorDetails(error));
  process.exit(1);
});
process.once("exit", (code) => logEvent("INFO", "bridge.exit", { code }));

try {
  logEvent("INFO", "bridge.start", {
    pid: process.pid,
    cwd: process.cwd(),
    node: process.version,
    databasePath,
    appServerCommand,
    logPath: getLogPath(),
  });

  client = new AppServerClient({ command: appServerCommand, args: ["app-server", "--stdio"] });
  registry = openRegistry(databasePath);
  const server = await createMcpServer(client, registry);
  const transport = new StdioServerTransport();

  await server.connect(transport);
  logEvent("INFO", "bridge.ready", { transport: "stdio" });
} catch (error) {
  logEvent("ERROR", "bridge.start_failed", errorDetails(error));
  registry?.close();
  client?.close();
  throw error;
}

function shutdown(signal: string, exitCode: number): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logEvent("INFO", "bridge.shutdown", { signal, exitCode });
  try {
    registry?.close();
    client?.close();
    logEvent("INFO", "bridge.shutdown_complete", { signal });
  } catch (error) {
    logEvent("ERROR", "bridge.shutdown_failed", { signal, ...errorDetails(error) });
  }
  process.exit(exitCode);
}
