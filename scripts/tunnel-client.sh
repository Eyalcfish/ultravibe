#!/bin/sh
set -eu

PROJECT_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
ENV_FILE="$PROJECT_ROOT/.env.local"
BIN="$PROJECT_ROOT/.bridge/bin/tunnel-client"
PROFILE_DIR="$PROJECT_ROOT/.bridge/tunnel-client/profiles"
STATE_DIR="$PROJECT_ROOT/.bridge/tunnel-client/state"
PROFILE_NAME="ultravibe-local"
PROFILE_FILE="$PROFILE_DIR/$PROFILE_NAME.yaml"
LOG_DIR="$PROJECT_ROOT/.bridge/logs"
RUNTIME_LOG="$LOG_DIR/runtime.log"
TUNNEL_LOG="$PROJECT_ROOT/.bridge/tunnel-client/tunnel-client.log"
SUPERVISOR_LOCK="$STATE_DIR/supervisor.lock"
SUPERVISOR_PID_FILE="$SUPERVISOR_LOCK/supervisor.pid"
TUNNEL_PID_FILE="$STATE_DIR/tunnel-client.pid"
MCP_HEALTH_STATE="$STATE_DIR/mcp-health.json"
MONITOR_STATE="$STATE_DIR/tunnel-monitor.json"
EXPECTED_VERSION="0.0.13"
HEALTH_URL="http://127.0.0.1:8080"

if [ ! -f "$ENV_FILE" ]; then
  echo "Missing $ENV_FILE. Copy .env.example to .env.local and fill in the tunnel values." >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

: "${CONTROL_PLANE_API_KEY:?Set CONTROL_PLANE_API_KEY in .env.local}"
: "${CONTROL_PLANE_TUNNEL_ID:?Set CONTROL_PLANE_TUNNEL_ID in .env.local}"

mkdir -p "$PROFILE_DIR" "$STATE_DIR" "$LOG_DIR"
export TUNNEL_CLIENT_PROFILE_DIR="$PROFILE_DIR"
export TUNNEL_CLIENT_STATE_DIR="$STATE_DIR"
export CLOUDFLARED_PATH="$PROJECT_ROOT/.bridge/bin/cloudflared"

log_runtime() {
  line="[$(date '+%H:%M:%S')] [UltraVibe] $1"
  printf '%s\n' "$line" >&2
  printf '%s\n' "$line" >> "$RUNTIME_LOG"
}

ensure_binary() {
  version=""
  if [ -x "$BIN" ]; then
    version=$($BIN --version 2>/dev/null || true)
  fi
  case "$version" in
    "$EXPECTED_VERSION"*) ;;
    *) "$PROJECT_ROOT/scripts/install-tunnel-client.sh" ;;
  esac
}

write_profile() {
  node "$PROJECT_ROOT/scripts/write-tunnel-profile.mjs" "$PROFILE_FILE" "$PROJECT_ROOT"
}

read_pid() {
  file=$1
  if [ -f "$file" ]; then
    sed -n '1p' "$file" | tr -cd '0-9'
  fi
}

pid_alive() {
  [ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null
}

remove_stale_lock() {
  stale_pid=$(read_pid "$SUPERVISOR_PID_FILE")
  if pid_alive "$stale_pid"; then
    return 1
  fi
  rm -f "$SUPERVISOR_PID_FILE"
  rmdir "$SUPERVISOR_LOCK" 2>/dev/null || true
  return 0
}

acquire_lock() {
  if ! mkdir "$SUPERVISOR_LOCK" 2>/dev/null; then
    if ! remove_stale_lock || ! mkdir "$SUPERVISOR_LOCK" 2>/dev/null; then
      active_pid=$(read_pid "$SUPERVISOR_PID_FILE")
      echo "UltraVibe tunnel supervisor is already running (PID ${active_pid:-unknown}). Use npm run tunnel:status or npm run tunnel:restart." >&2
      exit 1
    fi
  fi
  printf '%s\n' "$$" > "$SUPERVISOR_PID_FILE"
}

find_existing_stack_pid() {
  for pattern in \
    "$BIN run --profile $PROFILE_NAME" \
    "$PROJECT_ROOT/scripts/run-mcp-runner.mjs" \
    "$PROJECT_ROOT/.bridge/bin/combine-mcp"
  do
    existing=$(pgrep -f "$pattern" 2>/dev/null | sed -n '1p' || true)
    if [ -n "$existing" ]; then
      printf '%s\n' "$existing"
      return 0
    fi
  done
  return 1
}

state_pid() {
  field=$1
  file=$2
  [ -f "$file" ] || return 0
  node -e '
    const fs = require("fs");
    try {
      const value = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))[process.argv[2]];
      if (Number.isInteger(value) && value > 0) console.log(value);
    } catch {}
  ' "$file" "$field"
}

stop_owned_stack() {
  tunnel_process=$1
  monitor_process=$2
  runner_process=$(state_pid runnerPid "$MCP_HEALTH_STATE")
  aggregator_process=$(state_pid aggregatorPid "$MCP_HEALTH_STATE")
  watcher_process=$(state_pid watcherPid "$MCP_HEALTH_STATE")
  monitor_watcher_process=""
  if pid_alive "$monitor_process"; then
    monitor_watcher_process=$(pgrep -P "$monitor_process" 2>/dev/null | sed -n '1p' || true)
  fi

  if pid_alive "$monitor_watcher_process"; then kill -TERM "$monitor_watcher_process" 2>/dev/null || true; fi
  if pid_alive "$monitor_process"; then kill -TERM "$monitor_process" 2>/dev/null || true; fi
  if pid_alive "$watcher_process"; then kill -TERM "$watcher_process" 2>/dev/null || true; fi
  if pid_alive "$tunnel_process"; then kill -TERM "$tunnel_process" 2>/dev/null || true; fi
  if pid_alive "$runner_process"; then kill -TERM "$runner_process" 2>/dev/null || true; fi

  deadline=$(( $(date +%s) + 10 ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if ! pid_alive "$monitor_watcher_process" && ! pid_alive "$monitor_process" && ! pid_alive "$watcher_process" \
      && ! pid_alive "$tunnel_process" && ! pid_alive "$runner_process" && ! pid_alive "$aggregator_process"; then break; fi
    sleep 1
  done

  if pid_alive "$monitor_watcher_process"; then kill -KILL "$monitor_watcher_process" 2>/dev/null || true; fi
  if pid_alive "$monitor_process"; then kill -KILL "$monitor_process" 2>/dev/null || true; fi
  if pid_alive "$watcher_process"; then kill -KILL "$watcher_process" 2>/dev/null || true; fi
  if pid_alive "$tunnel_process"; then kill -KILL "$tunnel_process" 2>/dev/null || true; fi
  if pid_alive "$runner_process"; then kill -KILL "$runner_process" 2>/dev/null || true; fi
  if pid_alive "$aggregator_process"; then kill -KILL "-$aggregator_process" 2>/dev/null || true; fi
  if [ -n "$tunnel_process" ]; then wait "$tunnel_process" 2>/dev/null || true; fi
  if [ -n "$monitor_process" ]; then wait "$monitor_process" 2>/dev/null || true; fi
}

health_ready() {
  tunnel_pid=$1
  "$BIN" health --url "$HEALTH_URL" --pid "$tunnel_pid" --require-control-plane-poll --json >/dev/null 2>&1
}

mcp_ready() {
  [ -f "$MCP_HEALTH_STATE" ] || return 1
  node -e '
    const fs = require("fs");
    const state = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.exit(state.stackStatus === "ready" && state.functionalStatus === "healthy" ? 0 : 1);
  ' "$MCP_HEALTH_STATE" >/dev/null 2>&1
}

monitor_requests_restart() {
  [ -f "$MONITOR_STATE" ] || return 1
  node -e '
    const fs = require("fs");
    const state = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.exit(state.restartRequested === true ? 0 : 1);
  ' "$MONITOR_STATE" >/dev/null 2>&1
}

monitor_reason() {
  node -e '
    const fs = require("fs");
    try { console.log(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).reason || "functional health failure"); }
    catch { console.log("functional health failure"); }
  ' "$MONITOR_STATE"
}

command=${1:-}
case "$command" in
  init)
    ensure_binary
    write_profile
    log_runtime "Tunnel profile initialized at $PROFILE_FILE (tunnel-client $($BIN --version))."
    exec "$BIN" doctor --profile "$PROFILE_NAME" --explain
    ;;
  doctor)
    ensure_binary
    write_profile
    exec "$BIN" doctor --profile "$PROFILE_NAME" --explain
    ;;
  status)
    ensure_binary
    write_profile
    supervisor_pid=$(read_pid "$SUPERVISOR_PID_FILE")
    tunnel_pid=$(read_pid "$TUNNEL_PID_FILE")
    printf 'Supervisor PID: %s (%s)\n' "${supervisor_pid:-none}" "$(pid_alive "$supervisor_pid" && echo running || echo stopped)"
    printf 'Tunnel-client PID: %s (%s)\n' "${tunnel_pid:-none}" "$(pid_alive "$tunnel_pid" && echo running || echo stopped)"
    printf 'Tunnel-client version: %s\n' "$($BIN --version)"
    if pid_alive "$tunnel_pid"; then
      "$BIN" health --url "$HEALTH_URL" --pid "$tunnel_pid" --require-control-plane-poll --json || true
    fi
    if [ -f "$MCP_HEALTH_STATE" ]; then
      printf 'MCP functional state:\n'
      sed -n '1,160p' "$MCP_HEALTH_STATE"
    fi
    ;;
  simulate-failure)
    tunnel_pid=$(read_pid "$TUNNEL_PID_FILE")
    if ! pid_alive "$tunnel_pid"; then
      echo "No active tunnel-client process was found." >&2
      exit 1
    fi
    log_runtime "Injecting a safe tunnel-client failure into PID $tunnel_pid; the supervisor should recover it."
    kill -TERM "$tunnel_pid"
    ;;
  restart)
    supervisor_pid=$(read_pid "$SUPERVISOR_PID_FILE")
    if pid_alive "$supervisor_pid"; then
      log_runtime "Stopping existing tunnel supervisor PID $supervisor_pid for an explicit restart."
      kill -TERM "$supervisor_pid"
      deadline=$(( $(date +%s) + 15 ))
      while pid_alive "$supervisor_pid" && [ "$(date +%s)" -lt "$deadline" ]; do sleep 1; done
      if pid_alive "$supervisor_pid"; then
        echo "Existing supervisor PID $supervisor_pid did not stop within 15 seconds." >&2
        exit 1
      fi
    fi
    exec "$0" run
    ;;
  run)
    ensure_binary
    write_profile
    acquire_lock

    existing_stack_pid=$(find_existing_stack_pid || true)
    if [ -n "$existing_stack_pid" ]; then
      rm -f "$SUPERVISOR_PID_FILE"
      rmdir "$SUPERVISOR_LOCK" 2>/dev/null || true
      echo "An UltraVibe tunnel/MCP process is already running without this supervisor lock (PID $existing_stack_pid). Stop it before starting a new runtime." >&2
      exit 1
    fi

    max_restart_delay=60
    stable_run_seconds=900
    restart_delay=1
    received_signal=""
    signal_exit_code=0
    child_pid=""
    monitor_pid=""

    cleanup() {
      stop_owned_stack "$child_pid" "$monitor_pid"
      rm -f "$SUPERVISOR_PID_FILE" "$TUNNEL_PID_FILE" "$MONITOR_STATE"
      rmdir "$SUPERVISOR_LOCK" 2>/dev/null || true
      if [ -n "$received_signal" ]; then
        log_runtime "Complete tunnel/MCP stack stopped; managed applications were left running by design."
      fi
    }

    request_stop() {
      received_signal=$1
      signal_exit_code=$2
      log_runtime "Stopping complete tunnel/MCP stack after $received_signal."
      if pid_alive "$child_pid"; then kill -s "$3" "$child_pid" 2>/dev/null || true; fi
      if pid_alive "$monitor_pid"; then kill -s "$3" "$monitor_pid" 2>/dev/null || true; fi
    }

    trap 'request_stop SIGINT 130 INT' INT
    trap 'request_stop SIGTERM 143 TERM' TERM
    trap 'request_stop SIGHUP 129 HUP' HUP
    trap cleanup EXIT

    node "$PROJECT_ROOT/scripts/tunnel-log-monitor.mjs" "$TUNNEL_LOG" "$MONITOR_STATE" &
    monitor_pid=$!
    log_runtime "Supervisor started (PID $$, profile $PROFILE_NAME, tunnel-client $($BIN --version))."

    first_start=true
    while :; do
      rm -f "$MONITOR_STATE" "$MCP_HEALTH_STATE" "$TUNNEL_PID_FILE"
      started_at=$(date +%s)
      log_runtime "Starting tunnel-client and the complete MCP stack (restart delay ${restart_delay}s)."
      "$BIN" run --profile "$PROFILE_NAME" &
      child_pid=$!
      log_runtime "Active tunnel-client PID: $child_pid."

      ready=false
      startup_deadline=$(( $(date +%s) + 60 ))
      while pid_alive "$child_pid" && [ "$(date +%s)" -lt "$startup_deadline" ]; do
        if [ -n "$received_signal" ]; then break; fi
        if health_ready "$child_pid" && mcp_ready; then
          ready=true
          break
        fi
        sleep 1
      done

      if [ "$ready" = true ]; then
        log_runtime "Tunnel connected."
        log_runtime "MCP stack ready."
        log_runtime "Functional MCP check passed."
        if [ "$first_start" = true ]; then
          log_runtime "Ready for ChatGPT."
        else
          log_runtime "Tunnel restarted successfully and MCP connectivity was restored."
        fi
        first_start=false
      elif [ -z "$received_signal" ] && pid_alive "$child_pid"; then
        log_runtime "Tunnel unhealthy: startup did not pass control-plane and functional MCP checks within 60 seconds. Restarting tunnel-client."
        kill -TERM "$child_pid" 2>/dev/null || true
      fi

      ready_failures=0
      while pid_alive "$child_pid"; do
        if [ -n "$received_signal" ]; then break; fi
        if monitor_requests_restart; then
          reason=$(monitor_reason)
          log_runtime "Tunnel unhealthy: $reason. Restarting tunnel-client."
          kill -TERM "$child_pid" 2>/dev/null || true
          break
        fi
        if health_ready "$child_pid" && mcp_ready; then
          if [ "$ready_failures" -gt 0 ]; then log_runtime "Tunnel readiness recovered."; fi
          ready_failures=0
        else
          ready_failures=$((ready_failures + 1))
          if [ "$ready_failures" -eq 1 ]; then log_runtime "Tunnel readiness check failed; waiting for confirmation before restart."; fi
          if [ "$ready_failures" -ge 3 ]; then
            log_runtime "Tunnel remained unready for three checks. Restarting tunnel-client."
            kill -TERM "$child_pid" 2>/dev/null || true
            break
          fi
        fi
        sleep 5
      done

      if wait "$child_pid"; then exit_code=0; else exit_code=$?; fi
      stopped_child_pid=$child_pid
      child_pid=""
      stop_owned_stack "$stopped_child_pid" ""
      rm -f "$TUNNEL_PID_FILE"
      if [ -n "$received_signal" ]; then
        exit "$signal_exit_code"
      fi

      stopped_at=$(date +%s)
      runtime=$((stopped_at - started_at))
      if [ "$runtime" -ge "$stable_run_seconds" ]; then restart_delay=1; fi
      log_runtime "Tunnel-client exited unexpectedly (exit $exit_code after ${runtime}s). Restarting in ${restart_delay}s."
      sleep "$restart_delay" || true
      if [ -n "$received_signal" ]; then exit "$signal_exit_code"; fi
      next_restart_delay=$((restart_delay * 2))
      if [ "$next_restart_delay" -gt "$max_restart_delay" ]; then restart_delay=$max_restart_delay; else restart_delay=$next_restart_delay; fi
    done
    ;;
  *)
    echo "Usage: $0 {init|doctor|run|status|restart|simulate-failure}" >&2
    exit 2
    ;;
esac
