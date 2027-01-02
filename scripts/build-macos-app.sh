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
REQUIRE_STANDALONE_NODE="${REQUIRE_STANDALONE_NODE:-0}"
NODE_BIN_OVERRIDE=""
ARCH_RAW="${ANIMER_TARGET_ARCH:-$(uname -m)}"
case "$ARCH_RAW" in
  x86_64|x64)
    SWIFT_ARCH="x86_64"
    ARCH="x64"
    FILE_ARCH_PATTERN="x86_64"
    ;;
  *)
    SWIFT_ARCH="arm64"
    ARCH="arm64"
    FILE_ARCH_PATTERN="arm64"
    ;;
esac

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bundle-node)
      BUNDLE_NODE=1
      shift
      ;;
    --require-standalone-node)
      BUNDLE_NODE=1
      REQUIRE_STANDALONE_NODE=1
      shift
      ;;
    --node-bin)
      NODE_BIN_OVERRIDE="${2:-}"
      BUNDLE_NODE=1
      shift 2
      ;;
    --arch)
      ARCH_RAW="${2:-}"
      case "$ARCH_RAW" in
        x86_64|x64)
          SWIFT_ARCH="x86_64"
          ARCH="x64"
          FILE_ARCH_PATTERN="x86_64"
          ;;
        *)
          SWIFT_ARCH="arm64"
          ARCH="arm64"
          FILE_ARCH_PATTERN="arm64"
          ;;
      esac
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

TARGET="${SWIFT_ARCH}-apple-macosx13.0"
echo "==> Building native Animer.app v${VERSION} (${TARGET}, dist arch=${ARCH}) ..."

rm -rf "$APP_BUNDLE"
mkdir -p "$MACOS_DIR" "$APP_RES"

swiftc \
  -O \
  -target "$TARGET" \
  -framework Cocoa \
  -framework WebKit \
  -framework UserNotifications \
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
  # Append Homebrew paths AFTER existing PATH so setup-node / official standalone Node wins over Homebrew's dynamic binary
  export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
  SRC_NODE="${NODE_BIN_OVERRIDE:-$(command -v node || true)}"
  if [[ -n "$SRC_NODE" && -x "$SRC_NODE" ]]; then
    REAL_NODE="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$SRC_NODE" 2>/dev/null || echo "$SRC_NODE")"
    NODE_FILE_INFO="$(file "$REAL_NODE")"
    if ! echo "$NODE_FILE_INFO" | grep -q "$FILE_ARCH_PATTERN"; then
      if [[ "$REQUIRE_STANDALONE_NODE" -eq 1 ]]; then
        echo "Error: Node binary ($REAL_NODE) architecture mismatch for target $ARCH: $NODE_FILE_INFO" >&2
        exit 1
      fi
      echo "Warning: Skipping bundling Node ($REAL_NODE); architecture does not match $ARCH: $NODE_FILE_INFO" >&2
    else
      NON_SYSTEM_DYLIBS="$(otool -L "$REAL_NODE" | tail -n +2 | awk '{print $1}' | grep -Ev '^(/usr/lib/|/System/Library/)' || true)"
      if [[ -n "$NON_SYSTEM_DYLIBS" ]]; then
        if [[ "$REQUIRE_STANDALONE_NODE" -eq 1 ]]; then
          echo "Error: Refusing to bundle non-standalone Node ($REAL_NODE). Non-system dylibs:" >&2
          echo "$NON_SYSTEM_DYLIBS" >&2
          exit 1
        fi
        echo "Warning: Skipping bundling dynamically-linked Node ($REAL_NODE); it depends on non-system dylibs:" >&2
        echo "$NON_SYSTEM_DYLIBS" >&2
        echo "Warning: Animer.app will fall back to system Node at launch instead of breaking on missing Homebrew libraries." >&2
      else
        if [[ "$(uname -m)" == "$ARCH" ]]; then
          NODE_VER="$("$REAL_NODE" -v 2>/dev/null || echo unknown)"
        else
          NODE_VER="${NODE_VERSION_LABEL:-$ARCH}"
        fi
        NODE_SZ="$(du -sh "$REAL_NODE" | awk '{print $1}')"
        echo "==> Bundling standalone Node runtime ($NODE_VER, $NODE_SZ, $ARCH) from $REAL_NODE into Animer.app ..."
        mkdir -p "$RES_DIR/bin"
        cp "$REAL_NODE" "$RES_DIR/bin/node"
        chmod 755 "$RES_DIR/bin/node"
      fi
    fi
  else
    if [[ "$REQUIRE_STANDALONE_NODE" -eq 1 ]]; then
      echo "Error: --require-standalone-node requested but no node binary found." >&2
      exit 1
    fi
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

# Strip quarantine / resource fork detritus before codesigning (Developer ID if configured, else ad-hoc)
xattr -cr "$APP_BUNDLE" 2>/dev/null || true
ENTITLEMENTS_PATH="$ROOT_DIR/macos/entitlements.plist"
if [[ -n "${APPLE_SIGN_IDENTITY:-}" ]]; then
  echo "==> Signing Animer.app with Developer ID identity (Hardened Runtime)..."
  SIGN_ARGS=(--force --options runtime --timestamp --sign "$APPLE_SIGN_IDENTITY")
  if [[ -f "$ENTITLEMENTS_PATH" ]]; then
    SIGN_ARGS+=(--entitlements "$ENTITLEMENTS_PATH")
  fi
  if [[ -x "$RES_DIR/bin/node" ]]; then
    SIGN_ERR="$(codesign "${SIGN_ARGS[@]}" "$RES_DIR/bin/node" 2>&1)" || {
      echo "::error::codesign bin/node failed: ${SIGN_ERR//$'\n'/ | }"
      echo "$SIGN_ERR" >&2
      exit 1
    }
  fi
  SIGN_ERR="$(codesign "${SIGN_ARGS[@]}" "$APP_BUNDLE" 2>&1)" || {
    echo "::error::codesign Animer.app failed: ${SIGN_ERR//$'\n'/ | }"
    echo "$SIGN_ERR" >&2
    exit 1
  }
else
  if [[ -x "$RES_DIR/bin/node" ]]; then
    if ! codesign --verify "$RES_DIR/bin/node" >/dev/null 2>&1; then
      SIGN_ERR="$(codesign --force --sign - "$RES_DIR/bin/node" 2>&1)" || {
        echo "::error::codesign bin/node failed: ${SIGN_ERR//$'\n'/ | }"
        echo "$SIGN_ERR" >&2
        exit 1
      }
    fi
  fi
  SIGN_ERR="$(codesign --force --sign - "$APP_BUNDLE" 2>&1)" || {
    echo "::error::codesign Animer.app failed: ${SIGN_ERR//$'\n'/ | }"
    echo "$SIGN_ERR" >&2
    exit 1
  }
fi

APP_SIZE="$(du -sh "$APP_BUNDLE" | awk '{print $1}')"
echo "==> Build complete: $APP_BUNDLE ($APP_SIZE)"
