#!/bin/sh
set -eu

PROJECT_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
unset CONTROL_PLANE_API_KEY CONTROL_PLANE_TUNNEL_ID
TSX_PACKAGE="$PROJECT_ROOT/node_modules/tsx"
CONFIG_FILE=${MCP_CONFIG:-$PROJECT_ROOT/mcp.config.json}
LOG_DIR=${MCP_LOG_DIR:-$PROJECT_ROOT/.bridge/logs}
RUNTIME_LOG=${MCP_RUNTIME_LOG:-$LOG_DIR/runtime.log}
STATE_DIR=${MCP_STATE_DIR:-$PROJECT_ROOT/.bridge/tunnel-client/state}
MCP_HEALTH_STATE=${MCP_HEALTH_STATE:-$STATE_DIR/mcp-health.json}

if [ ! -d "$TSX_PACKAGE" ]; then
  echo "Missing $TSX_PACKAGE. Install dependencies with: npm install" >&2
  exit 1
fi

cd "$PROJECT_ROOT"
COMBINE_MCP_BIN=$("$PROJECT_ROOT/scripts/ensure-combine-mcp.sh" "$PROJECT_ROOT")
if [ ! -f "$CONFIG_FILE" ]; then
  echo "Missing MCP configuration: $CONFIG_FILE" >&2
  exit 1
fi

mkdir -p "$LOG_DIR" "$STATE_DIR"
export MCP_CONFIG="$CONFIG_FILE"
export MCP_LOG_LEVEL=${MCP_LOG_LEVEL:-debug}
export MCP_LOG_FILE=${MCP_LOG_FILE:-$LOG_DIR/combine-mcp.log}
export CODEX_BRIDGE_LOG=${CODEX_BRIDGE_LOG:-$LOG_DIR/codex-bridge.log}
startup_line="[$(date '+%H:%M:%S')] [INFO] aggregator.start config=$MCP_CONFIG binary=$COMBINE_MCP_BIN log=$MCP_LOG_FILE"
printf '%s\n' "$startup_line" >&2
printf '%s\n' "$startup_line" >> "$RUNTIME_LOG"
waiting_line="[$(date '+%H:%M:%S')] [INFO] aggregator.waiting_for_ready server initialization is in progress; follow=$MCP_LOG_FILE"
printf '%s\n' "$waiting_line" >&2
printf '%s\n' "$waiting_line" >> "$RUNTIME_LOG"

exec node "$PROJECT_ROOT/scripts/run-mcp-runner.mjs" "$COMBINE_MCP_BIN" "$MCP_LOG_FILE" "$RUNTIME_LOG" "$MCP_HEALTH_STATE"
