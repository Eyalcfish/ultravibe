# UltraVibe secure MCP bridge

UltraVibe is a local MCP bridge for connecting a desktop MCP client to three local capabilities:

- Codex app-server conversations
- Safe local utilities for commands, files, search, and images
- Playwright browser automation

It also includes a supervised OpenAI tunnel runtime. The tunnel starts the MCP stack, checks that it is healthy, restarts it after an unexpected failure, and keeps runtime state under `.bridge/`.

This package is source-only. The tunnel and aggregator binaries are downloaded on demand and verified with SHA-256 checksums.

## What is included

The default `mcp.config.json` enables only the Codex, Utility, and Playwright servers. It does not contain project-specific application adapters or application data.

The Utility server provides:

- `utility_run_command` for allowlisted, inspection-oriented shell commands
- `utility_search` for bounded repository search
- `utility_read_file` and `utility_write_file` for controlled text-file access
- `utility_read_image` for local PNG, JPEG, and WebP inspection
- `utility_health` for a lightweight health check

The tunnel runtime is managed through the `tunnel:*` npm scripts. It runs the configured MCP servers through the guarded stdio runner and `combine-mcp`.

## Requirements

- macOS or Linux
- Node.js 22 or newer
- npm
- An installed and authenticated Codex CLI for the Codex server
- `curl`, `unzip`, `gzip`, and SHA-256 tooling (`shasum` or `sha256sum`)

The installer can use Go as a fallback when it cannot download the pinned `combine-mcp` binary.

## Installation

1. Extract this archive into a new directory.
2. Open a terminal in that directory.
3. Install the Node dependencies:

   ```sh
   npm install
   ```

4. Create the local, ignored credentials file:

   ```sh
   cp .env.example .env.local
   ```

5. Edit `.env.local` and set the two values supplied by your tunnel provider:

   ```dotenv
   CONTROL_PLANE_API_KEY=
   CONTROL_PLANE_TUNNEL_ID=
   ```

   Never commit, upload, or share `.env.local`. Do not put credentials in `mcp.config.json` or in shell history.

6. Initialize and verify the tunnel configuration:

   ```sh
   npm run tunnel:init
   npm run tunnel:doctor
   ```

7. Start the supervised runtime and keep this terminal open:

   ```sh
   npm run tunnel:run
   ```

   The runtime is ready when it reports that the tunnel, MCP stack, and functional check are healthy. Connect your MCP client using the tunnel setup provided by your control plane.

## Common commands

```sh
npm run tunnel:status            # Show tunnel and MCP health
npm run tunnel:doctor            # Validate the local tunnel setup
npm run tunnel:restart           # Restart the supervised runtime
npm run tunnel:simulate-failure  # Exercise automatic recovery
npm run smoke                    # Run the real aggregate utility health check
npm test                         # Run the test suite
npm run build                    # Type-check and compile to dist/
```

Press `Ctrl+C` in the `tunnel:run` terminal to stop the supervised runtime. It stops the tunnel, aggregator, MCP servers, and log watcher together.

## Configuration

`mcp.config.json` uses the standard MCP server shape. Each server can define a command, arguments, environment, and optional tool filters. Set `MCP_CONFIG` to use a different configuration file:

```sh
MCP_CONFIG=/absolute/path/to/mcp.config.json npm run tunnel:run
```

The Codex bridge stores only the IDs of chats created through the bridge. Its SQLite registry defaults to `~/.codex-chatgpt-bridge/bridge.sqlite`; set `CODEX_BRIDGE_DB` to choose another location.

The tunnel runtime stores generated profiles, state, and logs in `.bridge/`. These files are local operational data and should never be included in a shared archive.

## Security notes

- Treat the control-plane API key and tunnel ID as secrets.
- Use a dedicated, least-privilege project key where possible.
- Keep `.env.local`, `.bridge/`, browser state, and runtime logs private.
- Logs can contain local paths, tool arguments, URLs, and error details. Review them before sharing.
- If a credential or browser token is exposed, revoke it immediately and create a replacement.
- Do not run `utility_write_file` or `utility_run_command` against directories you do not intend to modify or inspect.

## Troubleshooting

If startup fails, run:

```sh
npm run tunnel:doctor
npm run tunnel:status
```

The most common causes are missing values in `.env.local`, an unauthenticated Codex CLI, unavailable local dependencies, or a port already in use. The runtime writes bounded diagnostics under `.bridge/`; inspect them locally and avoid sending them with bug reports until secrets and personal data have been removed.

To retry from a clean local runtime state, stop the supervisor, remove only `.bridge/`, and run `npm run tunnel:init` again. Keep `.env.local` backed up privately if you still need the same credentials.
