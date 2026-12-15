#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="$ROOT_DIR/public/vendor"
mkdir -p "$OUT_DIR"

echo "Downloading hls.min.js (v1.5.17) into public/vendor/hls.min.js ..."
curl -fsSL "https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js" -o "$OUT_DIR/hls.min.js"
echo "Done! Local offline hls.js is ready for Chromium/Firefox browsers."
