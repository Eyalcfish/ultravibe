import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { errorDetails, getLogPath, logEvent } from "../logging/logger.js";
import { createUtilityServer } from "./server.js";

let shuttingDown = false;

process.once("SIGINT", () => shutdown("SIGINT", 130));
process.once("SIGTERM", () => shutdown("SIGTERM", 143));
process.once("SIGHUP", () => shutdown("SIGHUP", 129));
process.once("uncaughtException", (error) => {
  logEvent("ERROR", "utility.uncaught_exception", errorDetails(error));
  process.exit(1);
});
process.once("unhandledRejection", (error) => {
  logEvent("ERROR", "utility.unhandled_rejection", errorDetails(error));
  process.exit(1);
});
process.once("exit", (code) => logEvent("INFO", "utility.exit", { code }));

try {
  logEvent("INFO", "utility.start", { pid: process.pid, cwd: process.cwd(), node: process.version, logPath: getLogPath() });
  const server = createUtilityServer();
  await server.connect(new StdioServerTransport());
  logEvent("INFO", "utility.ready", { transport: "stdio" });
} catch (error) {
  logEvent("ERROR", "utility.start_failed", errorDetails(error));
  throw error;
}

function shutdown(signal: string, exitCode: number): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logEvent("INFO", "utility.shutdown", { signal, exitCode });
  process.exit(exitCode);
}
