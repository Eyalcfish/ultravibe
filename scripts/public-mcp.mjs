import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const serverPort = Number(process.env.MCP_PORT ?? "3000");
const localEnvironment = readFileSync(".env.local", "utf8");
const urlToken = localEnvironment.match(/^MCP_URL_TOKEN=(.*)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "");
const tokenMode = Boolean(urlToken);
const serverEnvironment = { ...process.env };

const tailscaleBinary = findTailscaleBinary();

let tunnel;
let server;
let stopping = false;

try {
  if (await isMcpServerAlreadyRunning(serverPort, urlToken)) {
    throw new Error(`An UltraVibe MCP server is already listening on port ${serverPort}. Stop its public launcher before starting another.`);
  }

  let tunnelHost;
  if (tailscaleBinary) {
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

  const funnelResult = await runCapture(tailscale, ["funnel", "--bg", String(serverPort)], 60_000);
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
  process.stdout.write(`Tailscale Funnel is serving https://${hostMatch[1]}\n`);
  return hostMatch[1];
}

function runCapture(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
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
  server = spawn(process.execPath, ["--env-file=.env.local", "dist/src/index.js"], { stdio: ["pipe", "inherit", "inherit"], env: serverEnvironment });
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
