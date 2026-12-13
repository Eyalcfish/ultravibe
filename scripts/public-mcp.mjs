import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

process.loadEnvFile(".env.local");
const serverPort = Number(process.env.MCP_PORT ?? "3000");
const urlToken = process.env.MCP_URL_TOKEN;
// With both secrets set the server serves both; print the OAuth URL, since the secret URL is then for local clients such as T3 Code.
const tokenMode = Boolean(urlToken) && !process.env.MCP_AUTH_PASSWORD;
const cloudflareToken = process.env.CLOUDFLARE_TUNNEL_TOKEN;
const serverEnvironment = { ...process.env };
delete serverEnvironment.CLOUDFLARE_TUNNEL_TOKEN;

// MCP_TUNNEL picks the tunnel; unset keeps auto-detection (cloudflared token, then Tailscale, then localhost.run).
const tunnelModes = ["cloudflared", "tailscale", "localhost.run"];
const tailscaleBinary = findTailscaleBinary();
const tunnelMode = process.env.MCP_TUNNEL || (cloudflareToken ? "cloudflared" : tailscaleBinary ? "tailscale" : "localhost.run");

let tunnel;
let server;
let stopping = false;

try {
  if (await isMcpServerAlreadyRunning(serverPort, urlToken)) {
    throw new Error(`An UltraVibe MCP server is already listening on port ${serverPort}. Stop its public launcher before starting another.`);
  }

  if (!tunnelModes.includes(tunnelMode)) throw new Error(`MCP_TUNNEL must be one of ${tunnelModes.join(", ")} (got "${tunnelMode}").`);

  let tunnelHost;
  if (tunnelMode === "cloudflared") {
    // Cloudflare Tunnel mode: hostname and routing live in the tunnel's remote config,
    // so the public origin is fixed and comes from MCP_PUBLIC_URL.
    if (!cloudflareToken) throw new Error("MCP_TUNNEL=cloudflared needs CLOUDFLARE_TUNNEL_TOKEN set.");
    if (!process.env.MCP_PUBLIC_URL) throw new Error("CLOUDFLARE_TUNNEL_TOKEN needs MCP_PUBLIC_URL set to the tunnel's public hostname.");
    tunnelHost = new URL(process.env.MCP_PUBLIC_URL).host;
    await startCloudflared();
  } else if (tunnelMode === "tailscale") {
    if (!tailscaleBinary) throw new Error("MCP_TUNNEL=tailscale but the tailscale CLI was not found.");
    // Tailscale Funnel mode: the public hostname is permanent, so the MCP URL
    // (and the OAuth issuer) is identical on every launch - clients keep working.
    tunnelHost = await startFunnel(tailscaleBinary);
  } else {
    tunnelHost = await startTunnel();
  }

  if (!tokenMode) serverEnvironment.MCP_PUBLIC_URL = `https://${tunnelHost}`;
  spawnServer();
  await waitForServer(server, serverPort, urlToken);
  printUrl(tunnelHost);

  // Keep the public endpoint alive. With Tailscale the funnel is managed by
  // tailscaled (no child process), so only the MCP server can die. With SSH,
  // free localhost.run tunnels drop on idle timeouts and rotate domains, so
  // reconnect and advertise the new URL.
  for (;;) {
    if (stopping) break;
    const exits = [onceExit(server).then(() => "server")];
    if (tunnel) exits.push(onceExit(tunnel).then(() => "tunnel"));
    const which = await Promise.race(exits);
    if (stopping) break;
    if (which === "server" || !tunnel) fail("MCP server exited while the public endpoint was up.");
    process.stdout.write("\nTunnel connection lost. Reconnecting...\n");
    await delay(3000);
    if (stopping) break;
    try {
      if (tunnelMode === "cloudflared") {
        // Same hostname after reconnect, so the server and client URL stay as they are.
        await startCloudflared();
        process.stdout.write("Cloudflare Tunnel reconnected.\n");
        continue;
      }
      tunnelHost = await startTunnel();
      if (!tokenMode) {
        // OAuth mode advertises the origin, so the server must restart with the new host.
        server.removeAllListeners("exit");
        server.kill();
        serverEnvironment.MCP_PUBLIC_URL = `https://${tunnelHost}`;
        spawnServer();
        await waitForServer(server, serverPort, urlToken);
      }
      printUrl(tunnelHost);
      process.stdout.write("Reconnected - update the MCP URL in your client.\n");
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
      break;
    }
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

function findTailscaleBinary() {
  if (process.platform === "win32") {
    const candidates = [
      process.env.ProgramFiles ? join(process.env.ProgramFiles, "Tailscale", "tailscale.exe") : null,
      "C:\\Program Files\\Tailscale\\tailscale.exe",
    ].filter(Boolean);
    return candidates.find((candidate) => existsSync(candidate)) ?? null;
  }
  return existsSync("/usr/bin/tailscale") ? "/usr/bin/tailscale" : null;
}

// Configure (idempotently) a Funnel pointing at the local MCP server and return
// its permanent public hostname.
async function startFunnel(tailscale) {
  await runCapture(tailscale, ["status"], 15_000).catch(() => {
    throw new Error("Tailscale is installed but not connected. Open the Tailscale menu and log in, then run the launcher again.");
  });

  // With Funnel disabled, tailscale prints an enable link and then blocks until it is clicked.
  // Not 443: a Funnel on 443 takes every HTTPS connection to this machine's Tailscale IP,
  // which breaks the reverse proxy for all other hostnames. Funnel allows 443, 8443 and 10000.
  const funnelPort = Number(process.env.MCP_FUNNEL_PORT ?? "8443");
  const funnelResult = await runCapture(tailscale, ["funnel", "--bg", `--https=${funnelPort}`, String(serverPort)], 60_000, /login\.tailscale\.com\/f\/funnel\S*\s/);
  const combined = `${funnelResult.stdout}${funnelResult.stderr}`;
  const enableMatch = /https:\/\/login\.tailscale\.com\/f\/funnel\S*/.exec(combined);
  if (enableMatch) {
    process.stdout.write(`\nFunnel is not enabled on your tailnet yet. Open this link once to enable it, then run the launcher again:\n  ${enableMatch[0]}\n`);
    throw new Error("Tailscale Funnel is disabled for your tailnet.");
  }
  if (funnelResult.status !== 0 && !/funnel started/i.test(combined)) {
    throw new Error(`Could not enable the Tailscale Funnel: ${combined.trim().slice(0, 400)}`);
  }

  const status = await runCapture(tailscale, ["funnel", "status"], 30_000);
  const hostMatch = /https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net)/i.exec(`${status.stdout}${status.stderr}`);
  if (!hostMatch) {
    throw new Error(`The Tailscale Funnel did not report a public hostname: ${`${status.stdout}${status.stderr}`.trim().slice(0, 400)}`);
  }
  const host = funnelPort === 443 ? hostMatch[1] : `${hostMatch[1]}:${funnelPort}`;
  process.stdout.write(`Tailscale Funnel is serving https://${host}\n`);
  return host;
}

function runCapture(command, args, timeoutMs, stopWhen) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    const check = () => {
      if (!stopWhen?.test(stdout + stderr)) return;
      clearTimeout(timer);
      child.removeAllListeners("exit");
      child.kill();
      resolve({ status: null, stdout, stderr });
    };
    child.stdout.on("data", (chunk) => { stdout += chunk; check(); });
    child.stderr.on("data", (chunk) => { stderr += chunk; check(); });
    const timer = setTimeout(() => {
      child.removeAllListeners("exit");
      child.kill();
      reject(new Error(`${command} ${args.join(" ")} timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`Could not run ${command}: ${error.message}`));
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
}

function spawnServer() {
  // stdin is a pipe held open by this launcher: when the launcher dies for any
  // reason, the server sees stdin close and shuts down instead of becoming an
  // orphan that keeps port 3000 busy.
  // No --env-file: serverEnvironment already holds .env.local, minus the tunnel token.
  server = spawn(process.execPath, ["dist/src/index.js"], { stdio: ["pipe", "inherit", "inherit"], env: serverEnvironment });
  server.once("error", (error) => fail(`Could not start MCP server: ${error.message}`));
  server.once("exit", (code) => {
    if (!stopping) fail(`MCP server exited${code === null ? "" : ` with code ${code}`}`);
  });
}

async function startTunnel() {
  const tunnelCommand = process.platform === "win32" ? "ssh.exe" : "ssh";
  tunnel = spawn(tunnelCommand, [
    "-T",
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=30",
    "-o", "ServerAliveCountMax=3",
    "-R", `80:127.0.0.1:${serverPort}`,
    "nokey@localhost.run",
  ], {
    stdio: ["inherit", "pipe", "inherit"],
  });
  return await waitForTunnelHost(tunnel);
}

// Run the connector for a remotely managed tunnel; resolves once Cloudflare registers a connection.
function startCloudflared() {
  // Token via env, not argv, so it does not show up in process listings.
  tunnel = spawn("cloudflared", ["tunnel", "--no-autoupdate", "run"], {
    stdio: ["ignore", "inherit", "pipe"],
    env: { ...process.env, TUNNEL_TOKEN: cloudflareToken },
  });
  return new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error("cloudflared did not register a tunnel connection within 60 seconds.")), 60_000);
    tunnel.stderr.setEncoding("utf8");
    tunnel.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
      output = (output + chunk).slice(-16_000);
      if (/Registered tunnel connection/.test(output)) {
        clearTimeout(timeout);
        resolve();
      }
    });
    tunnel.once("error", (error) => {
      clearTimeout(timeout);
      reject(new Error(`Could not start cloudflared: ${error.message}. Install it (e.g. brew install cloudflared) and retry.`));
    });
    tunnel.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`cloudflared exited before connecting${code === null ? "" : ` with code ${code}`}`));
    });
  });
}

function printUrl(host) {
  const mcpPath = tokenMode ? `/mcp/${urlToken}` : "/mcp";
  process.stdout.write(`\nMCP URL: https://${host}${mcpPath}\n`);
  if (tokenMode) {
    process.stdout.write("Paste this URL into your MCP client - the secret is embedded in the URL (no OAuth flow or password prompt).\n");
    process.stdout.write("Pasting it into a browser shows an error page; that is normal. MCP clients talk POST, not browsers.\n");
  } else {
    process.stdout.write("Complete the OAuth authorization in Gemini when prompted. Keep this terminal open.\n");
  }
}

function onceExit(child) {
  // The child may already have exited (e.g. cloudflared died while the server was starting).
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", () => resolve()));
}

function waitForTunnelHost(child) {
  return new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error("The tunnel did not provide a public hostname within 60 seconds.")), 60_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      process.stdout.write(chunk);
      output = (output + chunk).slice(-16_000);
      const match = /([a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:localhost\.run|lhr\.(?:life|rocks)))\s+tunneled with tls termination/i.exec(output);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(new Error(`Could not start SSH tunnel: ${error.message}. Install the Windows OpenSSH Client and retry.`));
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`SSH tunnel exited before assigning a hostname${code === null ? "" : ` with code ${code}`}`));
    });
  });
}

async function waitForServer(child, port, urlToken) {
  const probeUrl = `http://127.0.0.1:${port}${urlToken ? `/mcp/${urlToken}` : "/mcp"}`;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error("MCP server failed to start; see the error above");
    try {
      const response = await fetch(probeUrl, { method: "GET", signal: AbortSignal.timeout(500) });
      // Secret-URL mode answers on /mcp/<token>; OAuth mode signals readiness via the 401 challenge.
      if (urlToken) return;
      if (response.status === 401 && response.headers.has("www-authenticate")) return;
      if (response.status !== 404) return;
    } catch {
      await delay(200);
    }
  }
  throw new Error(`MCP server did not become ready on http://127.0.0.1:${port}`);
}

async function isMcpServerAlreadyRunning(port, urlToken) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${urlToken ? `/mcp/${urlToken}` : "/mcp"}`, { method: "GET", signal: AbortSignal.timeout(500) });
    if (urlToken) return true;
    return response.status === 401 && response.headers.has("www-authenticate");
  } catch {
    return false;
  }
}

function fail(message) {
  if (stopping) return;
  stopping = true;
  process.stderr.write(`${message}\n`);
  tunnel?.kill();
  server?.kill();
  process.exitCode = 1;
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    stopping = true;
    tunnel?.kill();
    server?.kill();
  });
}
