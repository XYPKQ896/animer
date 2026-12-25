#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DIST_DIR="$ROOT_DIR/dist"
TARGET_APP="/Applications/Animer.app"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: install-macos.sh 仅适用于 macOS。" >&2
  exit 1
fi

export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

echo ""
echo "=============================================="
echo "  Animer macOS (Apple Silicon) 一键安装程序"
echo "=============================================="
echo ""

if ! command -v swiftc >/dev/null 2>&1; then
  echo "未检测到 Apple 命令行工具（swiftc）。"
  echo "正在弹出系统安装引导，请点击安装完成后重新双击本文件..."
  xcode-select --install || true
  exit 1
fi

# Stop any running Animer app cleanly before replacing /Applications/Animer.app
osascript -e 'tell application "Animer" to quit' >/dev/null 2>&1 || true
sleep 0.5

# Build standalone Animer.app (with Retina AppIcon.icns + bundled Node runtime) AND .dmg backup
bash "$ROOT_DIR/scripts/package-dmg.sh"

echo "==> Installing Animer.app to /Applications ..."
if [[ -w "/Applications" ]]; then
  rm -rf "$TARGET_APP"
  cp -R "$DIST_DIR/Animer.app" "$TARGET_APP"
  xattr -cr "$TARGET_APP" 2>/dev/null || true
else
  echo "需要管理员权限写入 /Applications，请输入你的 Mac 开机密码："
  sudo rm -rf "$TARGET_APP"
  sudo cp -R "$DIST_DIR/Animer.app" "$TARGET_APP"
  sudo xattr -cr "$TARGET_APP" 2>/dev/null || true
fi

echo ""
echo "✅ 安装完成！"
echo "   • 已安装到：/Applications/Animer.app（可在 启动台 / 聚焦搜索 直接打开）"
echo "   • 同时生成了可分享的 DMG 安装包：$DIST_DIR/"
echo "   • 你的追番、历史与导入的动漫源保存在：~/Library/Application Support/Animer"
echo ""
echo "正在为你启动 Animer..."
open "$TARGET_APP"
