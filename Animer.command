#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
PORT="${ANIMER_PORT:-4820}"
URL="http://127.0.0.1:${PORT}"

# If native macOS Animer.app was already built, launch it directly!
if [[ "$(uname -s)" == "Darwin" && -d "$ROOT_DIR/dist/Animer.app" ]]; then
  open "$ROOT_DIR/dist/Animer.app"
  exit 0
fi

# Resolve node binary cleanly on macOS (Homebrew Apple Silicon, Intel, nvm)
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null 2>&1; then
  echo "未检测到 Node.js，请先在终端安装：brew install node"
  exit 1
fi

# Start backend server in background if not already listening
if ! curl -sf "${URL}/api/health" >/dev/null 2>&1; then
  cd "$ROOT_DIR"
  node src/server.js &
  SERVER_PID=$!
  trap 'kill "$SERVER_PID" 2>/dev/null || true' EXIT INT TERM

  for _ in $(seq 1 40); do
    if curl -sf "${URL}/api/health" >/dev/null 2>&1; then
      break
    fi
    sleep 0.15
  done
fi

echo "Animer 已启动 -> ${URL}"

if [[ "$(uname -s)" == "Darwin" ]]; then
  # Prefer Safari for Apple Silicon native hardware HLS (.m3u8) decoding
  open -a Safari "${URL}" 2>/dev/null || open "${URL}"
else
  xdg-open "${URL}" 2>/dev/null || true
fi

if [[ -n "${SERVER_PID:-}" ]]; then
  echo "按 Ctrl+C 可停止本地服务..."
  wait "$SERVER_PID"
fi
