# UltraVibe MCP server

UltraVibe exposes Codex app-server tools as an MCP server over Streamable HTTP. It supports two auth modes:

- **Secret-URL mode** (default when `MCP_URL_TOKEN` is set): the secret is embedded in the MCP URL path (`/mcp/<token>`). No OAuth flow, no consent page — clients just paste the URL. Requests without the exact secret get a 404, so the endpoint is not discoverable.
- **OAuth mode** (when only `MCP_AUTH_PASSWORD` is set): OAuth 2.1 authorization-code flow with PKCE, dynamic client registration, short-lived access tokens, refresh-token rotation, and a local consent screen. MCP access tokens are sent in the `Authorization: Bearer` header.

If both variables are set, the server serves both: OAuth at `/mcp` and the secret URL at `/mcp/<token>`. The launcher then prints the OAuth URL.

## Requirements

- Node.js 22 or newer and npm
- An installed and authenticated Codex CLI
- OpenSSH Client (`ssh`)

## Start a public HTTPS endpoint

Copy `.env.example` to the ignored `.env.local` file, then set a private random secret there:

```dotenv
MCP_URL_TOKEN=your-long-random-secret
MCP_HOST=127.0.0.1
MCP_PORT=3000
```

Generate a secret with `python3 -c "import secrets; print(secrets.token_urlsafe(32))"` and keep it private. In secret-URL mode this token is part of the MCP URL, so treat the full URL like a password: anyone holding it can use the tools. For the OAuth consent flow instead, set `MCP_AUTH_PASSWORD` (and leave `MCP_URL_TOKEN` unset).

Then run:

```sh
npm install
npm run public
```

Without Tailscale or a Cloudflare Tunnel (see below), the command starts a free localhost.run HTTPS tunnel and the MCP server. It prints the MCP URL — in secret-URL mode `https://<hash>.app.lhr.life/mcp/<token>`, in OAuth mode `https://<hash>.app.lhr.life/mcp`. Connect Gemini Spark using that URL under **Settings & help → Connected Apps → Custom apps for Spark**. In OAuth mode, enter `MCP_AUTH_PASSWORD` on the authorization page when it opens. Keep the terminal open while using the endpoint; press `Ctrl+C` to stop the server and tunnel. The free hostname changes when the tunnel restarts. localhost.run provides HTTPS and forwards requests through its SSH tunnel ([service documentation](https://localhost.run/docs/)).

For a permanent hostname, use a Cloudflare Tunnel: create a remotely managed tunnel whose only ingress rule sends your hostname to `http://127.0.0.1:<MCP_PORT>` (catch-all `http_status:404`), add a proxied CNAME to `<tunnel-id>.cfargotunnel.com`, install `cloudflared`, and set `CLOUDFLARE_TUNNEL_TOKEN` and `MCP_PUBLIC_URL` in `.env.local`. With `MCP_TUNNEL` unset or set to `cloudflared`, `npm run public` then runs `cloudflared` instead of the Tailscale Funnel or localhost.run, and the MCP URL is `<MCP_PUBLIC_URL>/mcp` (`<MCP_PUBLIC_URL>/mcp/<token>` in secret-URL mode).

To pick the tunnel explicitly, set `MCP_TUNNEL` to `cloudflared`, `tailscale` or `localhost.run`. Unset, the launcher uses `cloudflared` when `CLOUDFLARE_TUNNEL_TOKEN` is set, else Tailscale Funnel when Tailscale is installed, else localhost.run.

In OAuth mode, discovery, protected-resource metadata, registration, authorization, token, and revocation endpoints are exposed on the tunnel origin, and the server only accepts MCP requests with a valid OAuth bearer token. Registered clients and issued tokens are held in memory for the life of the server; after a restart, reconnect the MCP client to authorize again.

Gemini Spark's custom MCP apps have account and regional availability requirements. See [Google's current setup instructions](https://support.google.com/gemini/answer/17209137?hl=en-SM). The authorization consent screen is protected by the owner password; keep it and the running tunnel private.

If the consent page says its authorization request expired, start Gemini's connection flow again. Pending approvals expire after 15 minutes and are cleared whenever the MCP server restarts, so leave the same `npm run public` session running while you approve the connection.

The SQLite registry defaults to `~/.codex-chatgpt-bridge/bridge.sqlite`; set `CODEX_BRIDGE_DB` to choose another location. Set `CODEX_APP_SERVER_COMMAND` to use a different Codex CLI executable.

## Included MCP tools

The Codex server provides tools for managing Codex app-server chats. The Utility server provides:

- `utility_run_command` for allowlisted, inspection-oriented shell commands
- `utility_search` for bounded repository search
- `utility_read_file` and `utility_write_file` for controlled text-file access
- `utility_read_image` for local PNG, JPEG, and WebP inspection
- `utility_health` for a lightweight health check
- `t3_thread_start`, `t3_thread_send` and `t3_thread_show` to start, message and read T3 Code threads. They call the `t3 thread` CLI, so `t3` must be on the server's `PATH` and the T3 Code server must be running. Pass `wait: true` to block until the agent replies (up to 10 minutes).

## Development

```sh
npm run dev       # Run the MCP server locally
npm run serve     # Run the built MCP server locally
npm run public    # Build, then expose it through the free HTTPS tunnel
npm test          # Run the test suite
```

Keep credentials, browser state, and runtime logs private. Do not run `utility_write_file` or `utility_run_command` against directories you do not intend to modify or inspect.

## Inter-agent instructions

Two (or more) chats attached to the same server can coordinate:

- `wait_for_instructions(id, timeout_seconds?)` - parks until another chat sends an instruction (JSON result: `status: received | timeout | aborted | killed`; call again after a timeout to keep waiting). An ordinary `received` result carries `next_action: wait_for_instructions` and the instruction text is suffixed with a reminder to re-wait on the same id after finishing; a reply carries `reply: true` instead and needs no re-wait.
- `read_activity(after?)` - recent tool calls from any agent on this server (commands, file reads and edits, searches, T3 thread calls) with inputs and truncated outputs. Pass the last `seq` you saw as `after` to get only newer ones. Each call's `agent` is the `agent_id` the caller passed; instructions tell agents to pass their own id.
- `read_IDs()` - lists agents seen recently with their `state`: `waiting` (parked), `thinking` (working on a received instruction) or `idle`, plus `pendingInstructions`.
- `send_instruction(id, instruction, from?, kill?, reply?)` - wakes a parked agent (`delivered: waiting`) or queues the text for its next wait (`delivered: queued`). `kill: true` stops the agent immediately: a parked wait returns `{status: 'killed'}`, queued instructions are dropped and the id is freed (`delivered: killed`).

Example: chat A calls `wait_for_instructions('worker-a')`, chat B calls `read_IDs()` then `send_instruction('worker-a', 'inspect the phone photos')`. A keeps looping on the same id after each task; when chat B is done it calls `send_instruction('worker-a', kill: true)`. To get results back, the sender passes its own id as `from` (e.g. `send_instruction('worker-a', 'what branch is checked out?', from: 't3-boss')`) and then calls `wait_for_instructions('t3-boss')`. The worker is told to answer with `send_instruction('t3-boss', <result>, reply: true)`, which arrives as `{status: 'received', reply: true}` and asks for no further reply. Until that result arrives, the instruction stays pending: if the worker's chat stops and it calls `wait_for_instructions` again without answering, it gets the same instruction again, marked as resent, as long as the sender still exists. The wait is a parked Promise in the Node event loop - no thread and no polling.

To control these agents from T3 Code, set `MCP_URL_TOKEN` (alongside `MCP_AUTH_PASSWORD` if Gemini uses OAuth) and add `http://127.0.0.1:<MCP_PORT>/mcp/<token>` as an MCP server in T3 Code. T3 agents then get `read_IDs`, `send_instruction` and `wait_for_instructions`. Keep `timeout_seconds` at or below ~50 so chat clients do not time the call out first. E2E check: `node scripts/messaging-selftest.mjs <base-url>`.

## UltraVibe agents as a T3 Code provider (ACP)

`scripts/acp-agent.mjs` is an [Agent Client Protocol](https://agentclientprotocol.com) agent, so T3 Code can run threads on UltraVibe agents (for example a Gemini chat) like any other provider. Each turn is sent to an agent parked in `wait_for_instructions`, and its reply becomes the turn's answer. The T3 model picks the agent: `auto` takes any waiting agent, and connected agent ids are listed as models too. While the agent works, the commands it runs and the files it reads, edits or searches show in the thread as tool calls with their output (truncated to 4000 characters), taken from `read_activity`; only calls from the chosen agent are shown. Each turn waits on its own reply id, so an answer to a cancelled turn never ends a later one. Its text between tool calls stays in its own chat; only the final reply comes back.

It needs `MCP_URL_TOKEN` in `.env.local` and the server running. Add it in T3 Code as a provider instance with driver `acpRegistry`, source `local`, command `node`, and arguments `<repo>/scripts/acp-agent.mjs`. Then start the agent (e.g. tell the Gemini chat to call `wait_for_instructions` with id `gemini-1` and loop) and pick the UltraVibe provider in a T3 thread. The conversation history lives in the agent's own chat. Check it end to end with `node scripts/acp-selftest.mjs`.
