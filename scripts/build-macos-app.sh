#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DIST_DIR="$ROOT_DIR/dist"
APP_BUNDLE="$DIST_DIR/Animer.app"
MACOS_DIR="$APP_BUNDLE/Contents/MacOS"
RES_DIR="$APP_BUNDLE/Contents/Resources"
APP_RES="$RES_DIR/app"
PKG_VERSION="$(node -p "require('$ROOT_DIR/package.json').version" 2>/dev/null || echo 1.3.0)"
VERSION="${ANIMER_VERSION:-$PKG_VERSION}"

BUNDLE_NODE=0
NODE_BIN_OVERRIDE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bundle-node)
      BUNDLE_NODE=1
      shift
      ;;
    --node-bin)
      NODE_BIN_OVERRIDE="${2:-}"
      BUNDLE_NODE=1
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: build-macos-app.sh must be executed on macOS (requires AppKit & WebKit SDK)."
  exit 1
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "Error: 未检测到 swiftc。请先在终端运行：xcode-select --install"
  exit 1
fi

ARCH="$(uname -m)"
TARGET="${ARCH}-apple-macosx13.0"
echo "==> Building native Animer.app v${VERSION} (${TARGET}) ..."

rm -rf "$APP_BUNDLE"
mkdir -p "$MACOS_DIR" "$APP_RES"

swiftc \
  -O \
  -target "$TARGET" \
  -framework Cocoa \
  -framework WebKit \
  "$ROOT_DIR/macos/AnimerApp.swift" \
  -o "$MACOS_DIR/Animer"

# Copy runtime application files into bundle
cp -R "$ROOT_DIR/src" "$APP_RES/"
cp -R "$ROOT_DIR/public" "$APP_RES/"
cp -R "$ROOT_DIR/sources" "$APP_RES/"
cp -R "$ROOT_DIR/assets" "$APP_RES/"
cp "$ROOT_DIR/package.json" "$APP_RES/"
shasum -a 256 "$ROOT_DIR/macos/AnimerApp.swift" | awk '{print $1}' > "$APP_RES/.swift-sha256"

# Generate native macOS AppIcon.icns from 1024px PNG via built-in sips + iconutil
ICON_PNG="$ROOT_DIR/assets/icon/Animer-1024.png"
ICON_KEY_XML=""
if [[ -f "$ICON_PNG" ]] && command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
  echo "==> Generating native macOS AppIcon.icns ..."
  ICONSET_DIR="$(mktemp -d)/AppIcon.iconset"
  mkdir -p "$ICONSET_DIR"
  for sz in 16 32 128 256 512; do
    sips -z "$sz" "$sz" "$ICON_PNG" --out "$ICONSET_DIR/icon_${sz}x${sz}.png" >/dev/null
    sz2=$((sz * 2))
    sips -z "$sz2" "$sz2" "$ICON_PNG" --out "$ICONSET_DIR/icon_${sz}x${sz}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET_DIR" -o "$RES_DIR/AppIcon.icns"
  rm -rf "$(dirname "$ICONSET_DIR")"
  ICON_KEY_XML="  <key>CFBundleIconFile</key>
  <string>AppIcon</string>"
fi

# Optionally embed standalone Node.js binary inside Animer.app so it runs without external Node
if [[ "$BUNDLE_NODE" -eq 1 ]]; then
  export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
  SRC_NODE="${NODE_BIN_OVERRIDE:-$(command -v node || true)}"
  if [[ -n "$SRC_NODE" && -x "$SRC_NODE" ]]; then
    REAL_NODE="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$SRC_NODE" 2>/dev/null || echo "$SRC_NODE")"
    echo "==> Bundling standalone Node runtime ($("$REAL_NODE" -v 2>/dev/null || echo unknown)) into Animer.app ..."
    mkdir -p "$RES_DIR/bin"
    cp "$REAL_NODE" "$RES_DIR/bin/node"
    chmod +x "$RES_DIR/bin/node"
  else
    echo "Warning: --bundle-node requested but no node binary found; Animer.app will look up system Node at launch."
  fi
fi

cat > "$APP_BUNDLE/Contents/Info.plist" << PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleExecutable</key>
  <string>Animer</string>
  <key>CFBundleIdentifier</key>
  <string>io.github.ray1917.animer</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Animer</string>
  <key>CFBundleDisplayName</key>
  <string>Animer</string>
${ICON_KEY_XML}
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
  <key>LSApplicationCategoryType</key>
  <string>public.app-category.video</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
PLIST

# Strip quarantine / resource fork detritus before ad-hoc signing for Apple Silicon
xattr -cr "$APP_BUNDLE" 2>/dev/null || true
codesign --force --deep --sign - "$APP_BUNDLE" >/dev/null 2>&1 || true

APP_SIZE="$(du -sh "$APP_BUNDLE" | awk '{print $1}')"
echo "==> Build complete: $APP_BUNDLE ($APP_SIZE)"
