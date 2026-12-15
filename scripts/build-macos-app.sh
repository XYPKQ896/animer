#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DIST_DIR="$ROOT_DIR/dist"
APP_BUNDLE="$DIST_DIR/Animer.app"
MACOS_DIR="$APP_BUNDLE/Contents/MacOS"
RES_DIR="$APP_BUNDLE/Contents/Resources"
APP_RES="$RES_DIR/app"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: build-macos-app.sh must be executed on macOS (requires AppKit & WebKit SDK)."
  exit 1
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "Error: swiftc not found. Install Apple Command Line Tools via: xcode-select --install"
  exit 1
fi

ARCH="$(uname -m)"
TARGET="${ARCH}-apple-macosx13.0"
echo "==> Building native Animer.app for $TARGET ..."

rm -rf "$APP_BUNDLE"
mkdir -p "$MACOS_DIR" "$APP_RES"

swiftc \
  -O \
  -target "$TARGET" \
  -framework Cocoa \
  -framework WebKit \
  "$ROOT_DIR/macos/AnimerApp.swift" \
  -o "$MACOS_DIR/Animer"

# Copy lightweight runtime resources into bundle
cp -R "$ROOT_DIR/src" "$APP_RES/"
cp -R "$ROOT_DIR/public" "$APP_RES/"
cp -R "$ROOT_DIR/sources" "$APP_RES/"
cp -R "$ROOT_DIR/assets" "$APP_RES/"
cp "$ROOT_DIR/package.json" "$APP_RES/"

cat > "$APP_BUNDLE/Contents/Info.plist" << 'PLIST'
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
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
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

# Ad-hoc sign the app bundle for Apple Silicon macOS compatibility
codesign --force --deep --sign - "$APP_BUNDLE" >/dev/null 2>&1 || true

echo "==> Build complete: $APP_BUNDLE"
echo "    Launch directly: open \"$APP_BUNDLE\""
echo "    Or copy to /Applications: cp -R \"$APP_BUNDLE\" /Applications/"
