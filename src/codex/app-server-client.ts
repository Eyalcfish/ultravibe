import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { BridgeError } from "../types/public-api.js";
import { errorDetails, logEvent } from "../logging/logger.js";

type JsonObject = Record<string, any>;
type Pending = { resolve: (value: any) => void; reject: (error: unknown) => void };
const MAX_STDERR_CHARS = 64 * 1024;
const CONTROL_PLANE_ENVIRONMENT_KEYS = ["CONTROL_PLANE_API_KEY", "CONTROL_PLANE_TUNNEL_ID"] as const;

export type AppServerClientOptions = {
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  spawnProcess?: (command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => ChildProcessWithoutNullStreams;
};

export class AppServerClient {
  private process?: ChildProcessWithoutNullStreams;
  private requestId = 0;
  private pending = new Map<number, Pending>();
  private started?: Promise<void>;
  private readonly notificationHandlers = new Set<(message: JsonObject) => void>();
  private readonly options: Required<Pick<AppServerClientOptions, "command" | "args">> & AppServerClientOptions;

  constructor(options: AppServerClientOptions = {}) {
    this.options = { command: "codex", args: ["app-server", "--stdio"], ...options };
  }

  onNotification(handler: (message: JsonObject) => void): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  async start(): Promise<void> {
    if (this.started) return this.started;
    this.started = this.startProcess().catch((error) => {
      this.started = undefined;
      throw error;
    });
    return this.started;
  }

  async request<T = any>(method: string, params?: JsonObject): Promise<T> {
    await this.start();
    if (!this.process || this.process.exitCode !== null) {
      throw new BridgeError("codex_not_running", "Codex app-server is not running");
    }
    const id = ++this.requestId;
    const message = JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.process?.stdin.write(`${message}\n`, (error) => {
        if (error) {
          this.pending.delete(id);
          reject(new BridgeError("codex_app_server_error", "Could not write to Codex app-server", { error: String(error) }));
        }
      });
    });
  }

  close(): void {
    const child = this.process;
    this.process = undefined;
    this.failPending(new BridgeError("codex_app_server_error", "Codex app-server stopped"));
    this.started = undefined;
    if (child && child.exitCode === null) {
      logEvent("INFO", "codex_app_server.stop", { pid: child.pid, signal: "SIGTERM" });
      child.kill();
    }
  }

  private startProcess(): Promise<void> {
    return new Promise((resolve, reject) => {
      const spawnProcess = this.options.spawnProcess ?? ((command, args, options) => spawn(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] }));
      let child: ChildProcessWithoutNullStreams;
      logEvent("INFO", "codex_app_server.start", { command: this.options.command, args: this.options.args });
      try {
        const env = { ...process.env, ...this.options.env };
        for (const key of CONTROL_PLANE_ENVIRONMENT_KEYS) delete env[key];
        child = spawnProcess(this.options.command, this.options.args, { env });
      } catch (error) {
        logEvent("ERROR", "codex_app_server.spawn_failed", errorDetails(error));
        reject(new BridgeError("codex_not_running", "Could not start Codex app-server", { error: String(error) }));
        return;
      }
      logEvent("INFO", "codex_app_server.spawned", { pid: child.pid });
      this.process = child;
      const lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => this.receive(line));
      let stderr = "";
      let stderrTruncated = false;
      let initialized = false;
      let startSettled = false;
      const rejectStart = (error: BridgeError) => {
        if (!initialized && !startSettled) {
          startSettled = true;
          reject(error);
        }
      };
      const disconnect = (error: BridgeError) => {
        lines.close();
        if (this.process === child) {
          this.process = undefined;
          this.started = undefined;
          this.failPending(error);
        }
        rejectStart(error);
      };
      child.stderr.on("data", (chunk) => {
        const text = String(chunk);
        const remaining = MAX_STDERR_CHARS - stderr.length;
        if (remaining <= 0) {
          stderrTruncated = true;
          return;
        }
        stderr += text.slice(0, remaining);
        if (text.length > remaining) stderrTruncated = true;
      });
      child.once("error", (error) => {
        logEvent("ERROR", "codex_app_server.process_error", { pid: child.pid, ...errorDetails(error) });
        disconnect(new BridgeError("codex_not_running", "Codex app-server failed to start", { error: String(error) }));
      });
      child.once("exit", (code, signal) => {
        logEvent(code === 0 ? "INFO" : "ERROR", "codex_app_server.exit", {
          pid: child.pid,
          code,
          signal,
          stderr: stderr.trim() || undefined,
          stderrTruncated: stderrTruncated || undefined,
        });
        disconnect(new BridgeError("codex_app_server_error", "Codex app-server exited", {
          code,
          signal,
          stderr: stderr.trim() || undefined,
          ...(stderrTruncated ? { stderrTruncated: true } : {}),
        }));
      });
      child.stdin.on("error", (error) => {
        logEvent("ERROR", "codex_app_server.stdin_failed", { pid: child.pid, ...errorDetails(error) });
        disconnect(new BridgeError("codex_app_server_error", "Codex app-server input pipe failed", { error: String(error) }));
      });
      child.stdout.on("error", (error) => {
        logEvent("ERROR", "codex_app_server.stdout_failed", { pid: child.pid, ...errorDetails(error) });
        disconnect(new BridgeError("codex_app_server_error", "Codex app-server output pipe failed", { error: String(error) }));
      });
      child.stderr.on("error", (error) => {
        logEvent("ERROR", "codex_app_server.stderr_failed", { pid: child.pid, ...errorDetails(error) });
        disconnect(new BridgeError("codex_app_server_error", "Codex app-server error pipe failed", { error: String(error) }));
      });
      this.requestRaw(0, "initialize", {
        clientInfo: { name: "codex-chatgpt-bridge", title: "ChatGPT Codex Bridge", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      }).then(() => {
        initialized = true;
        this.writeRaw({ jsonrpc: "2.0", method: "initialized", params: {} });
        startSettled = true;
        logEvent("INFO", "codex_app_server.ready", { pid: child.pid });
        resolve();
      }, (error) => {
        logEvent("ERROR", "codex_app_server.initialize_failed", { pid: child.pid, ...errorDetails(error) });
        const bridgeError = error instanceof BridgeError ? error : new BridgeError("codex_app_server_error", "Could not initialize Codex app-server", { error: String(error) });
        disconnect(bridgeError);
        if (child.exitCode === null) child.kill();
      });
    });
  }

  private requestRaw(id: number, method: string, params?: JsonObject): Promise<any> {
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.writeRaw({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  private writeRaw(message: JsonObject): void {
    const child = this.process;
    if (!child || child.exitCode !== null) return;
    child.stdin.write(`${JSON.stringify(message)}\n`, () => undefined);
  }

  private receive(line: string): void {
    if (!line.trim()) return;
    let message: JsonObject;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const pending = this.pending.get(Number(message.id));
      if (!pending) return;
      this.pending.delete(Number(message.id));
      if (message.error) {
        pending.reject(new BridgeError("codex_app_server_error", message.error.message ?? "Codex app-server request failed", message.error));
      } else pending.resolve(message.result);
      return;
    }
    if (message.method && message.id !== undefined) {
      this.writeRaw({ jsonrpc: "2.0", id: message.id, result: { decision: "decline" } });
      return;
    }
    for (const handler of this.notificationHandlers) handler(message);
  }

  private failPending(error: BridgeError): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}
