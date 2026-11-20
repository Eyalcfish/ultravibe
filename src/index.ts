import { createServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import express from "express";
import { createOAuthMetadata, mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createUtilityServer } from "./utility/server.js";
import { McpOAuthProvider } from "./oauth/provider.js";
import { errorDetails, getLogPath, logEvent } from "./logging/logger.js";

const host = process.env.MCP_HOST ?? "127.0.0.1";
const port = Number(process.env.MCP_PORT ?? "3000");
const ownerPassword = process.env.MCP_AUTH_PASSWORD;
const urlToken = process.env.MCP_URL_TOKEN;
let shuttingDown = false;
let httpServer: ReturnType<typeof createServer> | undefined;
let spawnMcpServer: (() => ReturnType<typeof createUtilityServer>) | undefined;

process.once("SIGINT", () => shutdown("SIGINT", 130));
process.once("SIGTERM", () => shutdown("SIGTERM", 143));
process.once("SIGHUP", () => shutdown("SIGHUP", 129));
// The public launcher holds our stdin pipe open; when it dies the pipe closes
// and we shut down too, so a killed launcher can never leave an orphaned
// server squatting on the port.
process.stdin.resume();
process.stdin.once("end", () => shutdown("stdin_closed", 0));
// Unexpected errors are logged but do not terminate the server: with
// per-request MCP transports there is no long-lived state worth abandoning,
// and this process is the only thing keeping the public endpoint alive.
process.on("uncaughtException", (error) => {
  logEvent("ERROR", "bridge.uncaught_exception", errorDetails(error));
});
process.on("unhandledRejection", (reason) => {
  logEvent("ERROR", "bridge.unhandled_rejection", errorDetails(reason));
});
process.once("exit", (code) => logEvent("INFO", "bridge.exit", { code }));

try {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("MCP_PORT must be a valid TCP port");
  // Secret-URL mode embeds the secret in the endpoint path itself, so clients
  // (e.g. Gemini custom apps) just paste one URL with no OAuth dance.
  const authMode = urlToken ? "url-token" : ownerPassword ? "oauth" : undefined;
  if (!authMode) throw new Error("Set MCP_URL_TOKEN (secret-URL mode) or MCP_AUTH_PASSWORD (OAuth mode) before starting the MCP server");

  logEvent("INFO", "bridge.start", {
    pid: process.pid,
    cwd: process.cwd(),
    node: process.version,
    logPath: getLogPath(),
  });

  // Stateless HTTP serves one request per transport, and a shared McpServer
  // cannot reconnect while a previous response is still open, so build a
  // fresh tool server per request. Tools are stateless file/command/search
  // utilities that the MCP client (e.g. Gemini) executes itself.
  spawnMcpServer = () => createUtilityServer();

  const app = express();
  // Behind the Tailscale Funnel / SSH tunnel there is always exactly one
  // trusted proxy; without this, express-rate-limit warns and keys users by
  // the proxy address instead of the real client IP.
  app.set("trust proxy", 1);

  if (authMode === "url-token") {
    const expectedToken = urlToken as string;
    const mcpHandler: express.RequestHandler = async (request, response) => {
      const token = (request.params as Record<string, string>).token ?? "";
      if (!constantTimeEquals(token, expectedToken)) {
        // 404 instead of 401 so the endpoint is not even discoverable without the secret.
        response.status(404).type("text/plain").send("Not found");
        return;
      }
      try {
        // Stateless mode: one fresh transport + server per request.
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        const server = spawnMcpServer!();
        response.on("close", () => {
          void transport.close();
          void server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(request, response);
      } catch (error: unknown) {
        logEvent("ERROR", "bridge.http_request_failed", errorDetails(error));
        if (!response.headersSent) response.status(500);
        response.end();
      }
    };
    app.all("/mcp/:token", mcpHandler);
  } else {
    const ownerPasswordForOAuth = ownerPassword as string;
    const publicBaseUrl = new URL(process.env.MCP_PUBLIC_URL ?? `http://localhost:${port}`);
    if (publicBaseUrl.pathname !== "/" || publicBaseUrl.search || publicBaseUrl.hash || publicBaseUrl.username || publicBaseUrl.password) {
      throw new Error("MCP_PUBLIC_URL must be an origin URL without a path, query, credentials, or fragment");
    }
    const resourceUrl = new URL("/mcp", publicBaseUrl);

    const oauthProvider = new McpOAuthProvider(publicBaseUrl, resourceUrl, ownerPasswordForOAuth);
    app.use(express.urlencoded({ extended: false, limit: "16kb" }));
    const oauthMetadataOptions = {
      provider: oauthProvider,
      issuerUrl: publicBaseUrl,
      resourceServerUrl: resourceUrl,
      resourceName: "UltraVibe MCP",
      scopesSupported: ["mcp:tools"],
    };
    const oauthMetadata = createOAuthMetadata(oauthMetadataOptions);
    app.get("/.well-known/oauth-authorization-server", (_request, response) => {
      response.setHeader("Cache-Control", "no-store");
      response.json({ ...oauthMetadata, authorization_response_iss_parameter_supported: true });
    });
    const oauthPaths = new Set(["/oauth/consent", "/authorize", "/register", "/token", "/revoke"]);
    app.use((request, response, next) => {
      if (oauthPaths.has(request.path)) {
        const startedAt = Date.now();
        logEvent("INFO", "oauth.http_request", { method: request.method, path: request.path });
        response.once("finish", () => {
          logEvent("INFO", "oauth.http_response", {
            method: request.method,
            path: request.path,
            status: response.statusCode,
            durationMs: Date.now() - startedAt,
          });
        });
      }
      next();
    });
    app.post("/oauth/consent", (request, response) => {
      const requestId = typeof request.body?.request_id === "string" ? request.body.request_id : "";
      const password = typeof request.body?.password === "string" ? request.body.password : "";
      const approve = request.body?.decision === "approve";
      const result = oauthProvider.completeAuthorization(requestId, password, approve);
      if (result === "invalid_password") {
        logEvent("INFO", "oauth.consent_submitted", { outcome: "invalid_password" });
        response.status(401).type("html").send("<!doctype html><html><meta charset=utf-8><title>Authorization failed</title><p>Incorrect owner password. Go back and try again.</p><a href=\"javascript:history.back()\">Back</a></html>");
        return;
      }
      if (!result) {
        logEvent("INFO", "oauth.consent_submitted", { outcome: "expired_or_unknown_request" });
        response.status(400).type("text/plain").send(
          "This authorization request expired or the MCP server restarted. Keep the same npm run public session running, then start the connection flow again.",
        );
        return;
      }
      const callback = new URL(result);
      logEvent("INFO", "oauth.consent_submitted", {
        outcome: approve ? "approved" : "denied",
        callbackOrigin: callback.origin,
        callbackPath: callback.pathname,
        codePresent: callback.searchParams.has("code"),
        statePresent: callback.searchParams.has("state"),
        issuerPresent: callback.searchParams.has("iss"),
      });
      // Some OAuth popups/webviews hang following a 303 after a form POST, so
      // return a page that navigates via JavaScript (with meta-refresh fallback).
      const safeCallback = result.replace(/"/g, "&quot;").replace(/</g, "&lt;");
      response.status(200).type("html").send(
        `<!doctype html><html><meta charset="utf-8"><title>Authorization complete</title>`
        + `<meta http-equiv="refresh" content="0; url=${safeCallback}">`
        + `<script>location.replace(${JSON.stringify(result)});</script>`
        + `<p>Authorization complete. Returning to the client…</p>`
        + `<p><a href="${safeCallback}">Continue</a></p></html>`,
      );
    });
    app.use(mcpAuthRouter(oauthMetadataOptions));
    // Surface router errors (e.g. token exchange failures) in the log.
    app.use((error: unknown, _request: express.Request, _response: express.Response, next: express.NextFunction) => {
      logEvent("ERROR", "oauth.router_error", errorDetails(error));
      next(error);
    });
    app.all("/mcp", async (request, response) => {
      const authorization = request.header("authorization") ?? "";
      const bearer = /^Bearer\s+([^\s]+)$/i.exec(authorization)?.[1];
      let authInfo: AuthInfo;
      try {
        if (!bearer) throw new Error("Bearer token required");
        authInfo = await oauthProvider.verifyAccessToken(bearer);
      } catch {
        response.setHeader("WWW-Authenticate", `Bearer resource_metadata=\"${getOAuthProtectedResourceMetadataUrl(resourceUrl)}\"`);
        response.status(401).json({ error: "unauthorized", error_description: "A valid OAuth access token is required." });
        return;
      }
      (request as typeof request & { auth?: AuthInfo }).auth = authInfo;
      try {
        // Stateless mode: one fresh transport + server per request.
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        const server = spawnMcpServer!();
        response.on("close", () => {
          void transport.close();
          void server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(request, response);
      } catch (error: unknown) {
        logEvent("ERROR", "bridge.http_request_failed", errorDetails(error));
        if (!response.headersSent) response.status(500);
        response.end();
      }
    });
  }

  app.use((_request, response) => response.status(404).type("text/plain").send("Not found"));
  httpServer = createServer(app);

  await new Promise<void>((resolve, reject) => {
    httpServer!.once("error", reject);
    httpServer!.listen(port, host, () => {
      httpServer!.off("error", reject);
      resolve();
    });
  });
  logEvent("INFO", "bridge.ready", {
    transport: authMode === "url-token" ? "streamable-http-url-token" : "streamable-http-oauth",
    host,
    port,
    endpoint: authMode === "url-token" ? "/mcp/<token>" : "/mcp",
  });
} catch (error) {
  logEvent("ERROR", "bridge.start_failed", errorDetails(error));
  throw error;
}
function constantTimeEquals(candidate: string, expected: string): boolean {
  const candidateHash = createHash("sha256").update(candidate).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return timingSafeEqual(candidateHash, expectedHash);
}

async function shutdown(signal: string, exitCode: number): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logEvent("INFO", "bridge.shutdown", { signal, exitCode });
  try {
    await new Promise<void>((resolve) => httpServer?.close(() => resolve()) ?? resolve());
    logEvent("INFO", "bridge.shutdown_complete", { signal });
  } catch (error) {
    logEvent("ERROR", "bridge.shutdown_failed", { signal, ...errorDetails(error) });
  }
  process.exit(exitCode);
}
