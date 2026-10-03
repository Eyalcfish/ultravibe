#!/bin/sh
set -eu

PROJECT_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
VERSION="0.0.13"
BASE_URL="https://github.com/openai/tunnel-client/releases/download/v$VERSION"
OS=$(uname -s)
ARCH=$(uname -m)

case "$OS-$ARCH" in
  Darwin-x86_64)
    platform="darwin-amd64"
    expected_sha256="c683e15d84fb997f5af1cc7c4cb55008e19a555a9ed2ec0f89a5ff426d85f85c"
    ;;
  Darwin-arm64)
    platform="darwin-arm64"
    expected_sha256="15abf165f06050af642c948ba6bd6c905191dc5420a9422dadde2b49d892e2c6"
    ;;
  Linux-x86_64)
    platform="linux-amd64"
    expected_sha256="e71f37b424126513173d5e3590687c0b5ccf6e8ef3fba900104d1f8c60dad906"
    ;;
  Linux-aarch64|Linux-arm64)
    platform="linux-arm64"
    expected_sha256="9d214a805bec213a3a156dc2a4460a6dfe2f35b0c00ba20609d002bf5e6469f8"
    ;;
  *)
    echo "Unsupported tunnel-client platform: $OS $ARCH" >&2
    exit 1
    ;;
esac

destination="$PROJECT_ROOT/.bridge/bin"
archive_name="tunnel-client-v$VERSION-$platform.zip"
temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT INT TERM HUP

echo "[UltraVibe] Installing OpenAI tunnel-client v$VERSION for $platform..." >&2
curl -fsSL --retry 3 --connect-timeout 10 --max-time 120 -o "$temporary/$archive_name" "$BASE_URL/$archive_name"
actual_sha256=$(shasum -a 256 "$temporary/$archive_name" | awk '{print $1}')
if [ "$actual_sha256" != "$expected_sha256" ]; then
  echo "Tunnel-client checksum mismatch: expected $expected_sha256, got $actual_sha256" >&2
  exit 1
fi

unzip -q "$temporary/$archive_name" tunnel-client cloudflared -d "$temporary/unpacked"
mkdir -p "$destination"
chmod 755 "$temporary/unpacked/tunnel-client" "$temporary/unpacked/cloudflared"
mv "$temporary/unpacked/tunnel-client" "$destination/tunnel-client"
mv "$temporary/unpacked/cloudflared" "$destination/cloudflared"

installed_version=$($destination/tunnel-client --version)
case "$installed_version" in
  "$VERSION"*) ;;
  *)
    echo "Installed tunnel-client reported an unexpected version: $installed_version" >&2
    exit 1
    ;;
esac
echo "[UltraVibe] Installed tunnel-client $installed_version" >&2
