import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const [profileFile, projectRoot] = process.argv.slice(2);
if (!profileFile || !projectRoot) {
  process.stderr.write('Usage: write-tunnel-profile.mjs <profile-file> <project-root>\n');
  process.exit(2);
}

const quote = (value) => JSON.stringify(value);
const profile = `config_version: 1
control_plane:
  base_url: "https://api.openai.com"
  api_key: "env:CONTROL_PLANE_API_KEY"
health:
  listen_addr: "127.0.0.1:8080"
admin_ui:
  open_browser: false
log:
  level: info
  format: json
  file: ${quote(`${projectRoot}/.bridge/tunnel-client/tunnel-client.log`)}
process:
  pid_file: ${quote(`${projectRoot}/.bridge/tunnel-client/state/tunnel-client.pid`)}
mcp:
  connection_max_ttl: 10m
  stdio_send_initialized_notification: false
  max_concurrent_requests: 10
  commands:
    - channel: main
      command: ${quote(`${projectRoot}/scripts/run-mcp.sh`)}
`;

mkdirSync(dirname(profileFile), { recursive: true });
const temporary = `${profileFile}.${process.pid}.tmp`;
writeFileSync(temporary, profile, { mode: 0o600 });
renameSync(temporary, profileFile);
