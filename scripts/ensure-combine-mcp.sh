#!/bin/sh
set -eu

PROJECT_ROOT=${1:?Project root is required}
BRIDGE_BIN_DIR="$PROJECT_ROOT/.bridge/bin"
COMBINE_MCP_BIN=${COMBINE_MCP_BIN:-$BRIDGE_BIN_DIR/combine-mcp}
COMBINE_MCP_VERSION=${COMBINE_MCP_VERSION:-v1.1.1}

if [ -x "$COMBINE_MCP_BIN" ]; then
  printf '%s\n' "$COMBINE_MCP_BIN"
  exit 0
fi

download_release() {
  if ! command -v curl >/dev/null 2>&1 || ! command -v gzip >/dev/null 2>&1; then
    return 1
  fi

  platform_os=$(uname -s | tr '[:upper:]' '[:lower:]')
  platform_arch=$(uname -m)
  case "$platform_arch" in
    x86_64) platform_arch=amd64 ;;
    arm64|aarch64) platform_arch=arm64 ;;
    *) return 1 ;;
  esac
  case "$platform_os" in
    darwin|linux) ;;
    *) return 1 ;;
  esac

  temporary_directory=$(mktemp -d "${TMPDIR:-/tmp}/combine-mcp.XXXXXX")
  archive="$temporary_directory/combine-mcp.gz"
  checksum="$temporary_directory/combine-mcp.sha256"
  binary="$temporary_directory/combine-mcp"
  trap 'rm -rf "$temporary_directory"' EXIT HUP INT TERM

  release_url="https://github.com/nazar256/combine-mcp/releases/download/$COMBINE_MCP_VERSION/combine-mcp-${platform_os}-${platform_arch}"
  curl -fsSL "$release_url.gz" -o "$archive"
  curl -fsSL "$release_url.sha256" -o "$checksum"
  gzip -dc "$archive" > "$binary"

  expected_hash=$(awk '{print $1}' "$checksum")
  if command -v shasum >/dev/null 2>&1; then
    actual_hash=$(shasum -a 256 "$binary" | awk '{print $1}')
  elif command -v sha256sum >/dev/null 2>&1; then
    actual_hash=$(sha256sum "$binary" | awk '{print $1}')
  else
    echo "Cannot verify combine-mcp: shasum or sha256sum is required." >&2
    return 1
  fi
  [ "$expected_hash" = "$actual_hash" ] || {
    echo "combine-mcp checksum verification failed." >&2
    return 1
  }

  mkdir -p "$(dirname "$COMBINE_MCP_BIN")"
  chmod +x "$binary"
  mv "$binary" "$COMBINE_MCP_BIN"
  trap - EXIT HUP INT TERM
  rm -rf "$temporary_directory"
}

if download_release; then
  printf '%s\n' "$COMBINE_MCP_BIN"
  exit 0
fi

if command -v go >/dev/null 2>&1; then
  mkdir -p "$BRIDGE_BIN_DIR"
  echo "Downloading combine-mcp release failed; building $COMBINE_MCP_VERSION into $BRIDGE_BIN_DIR..." >&2
  GOBIN="$BRIDGE_BIN_DIR" go install "github.com/nazar256/combine-mcp/cmd/combine-mcp@$COMBINE_MCP_VERSION" >&2
fi

if [ ! -x "$COMBINE_MCP_BIN" ]; then
  echo "combine-mcp is missing at $COMBINE_MCP_BIN." >&2
  echo "Install it manually or set COMBINE_MCP_BIN to an executable." >&2
  exit 1
fi

printf '%s\n' "$COMBINE_MCP_BIN"
