#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DIST_DIR="$ROOT_DIR/dist"
PKG_VERSION="$(node -p "require('$ROOT_DIR/package.json').version" 2>/dev/null || echo 1.3.0)"
VERSION="${ANIMER_VERSION:-$PKG_VERSION}"
ARCH_RAW="${ANIMER_TARGET_ARCH:-$(uname -m)}"
case "$ARCH_RAW" in
  x86_64|x64) ARCH="x64" ;;
  *) ARCH="arm64" ;;
esac
DMG_NAME="Animer-${VERSION}-${ARCH}.dmg"
DMG_PATH="$DIST_DIR/$DMG_NAME"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: package-dmg.sh must be run on macOS." >&2
  exit 1
fi

# Pass through optional flags like --node-bin /path/to/node
bash "$ROOT_DIR/scripts/build-macos-app.sh" --bundle-node "$@"

STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "$STAGE_DIR"' EXIT

cp -R "$DIST_DIR/Animer.app" "$STAGE_DIR/Animer.app"
ln -s /Applications "$STAGE_DIR/Applications"

cat > "$STAGE_DIR/安装说明.txt" << 'TXT'
Animer 安装方法（macOS Apple Silicon / Intel）
=============================================

1. 将左侧的「Animer.app」拖到右侧的「Applications（应用程序）」文件夹中。
2. 打开「启动台（Launchpad）」或「应用程序」文件夹，双击 Animer 即可启动。
3. 本安装包已内置独立运行环境，无需额外配置依赖。
4. 如从网络下载后首次打开提示"无法验证开发者"，右键点击 Animer.app 选择「打开」一次即可，或在终端执行：
   xattr -dr com.apple.quarantine /Applications/Animer.app
TXT

rm -f "$DMG_PATH"
echo "==> Packaging drag-and-drop macOS installer: $DMG_PATH ..."
hdiutil create \
  -volname "Animer ${VERSION}" \
  -srcfolder "$STAGE_DIR" \
  -ov \
  -format UDZO \
  "$DMG_PATH" >/dev/null

DMG_SIZE="$(du -sh "$DMG_PATH" | awk '{print $1}')"
echo "==> DMG ready: $DMG_PATH ($DMG_SIZE)"
