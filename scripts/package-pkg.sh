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
PKG_PATH="$DIST_DIR/Animer-${VERSION}-${ARCH}.pkg"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: package-pkg.sh must be run on macOS." >&2
  exit 1
fi

bash "$ROOT_DIR/scripts/build-macos-app.sh" --bundle-node "$@"

STAGE_ROOT="$(mktemp -d)"
trap 'rm -rf "$STAGE_ROOT"' EXIT
mkdir -p "$STAGE_ROOT/Applications"
cp -R "$DIST_DIR/Animer.app" "$STAGE_ROOT/Applications/Animer.app"

rm -f "$PKG_PATH"
echo "==> Packaging macOS .pkg installer: $PKG_PATH ..."
PKG_ARGS=(
  --root "$STAGE_ROOT"
  --identifier "io.github.ray1917.animer"
  --version "$VERSION"
  --install-location "/"
)
if [[ -n "${APPLE_INSTALLER_IDENTITY:-}" ]]; then
  PKG_ARGS+=(--sign "$APPLE_INSTALLER_IDENTITY")
fi
pkgbuild "${PKG_ARGS[@]}" "$PKG_PATH" >/dev/null

PKG_SIZE="$(du -sh "$PKG_PATH" | awk '{print $1}')"
echo "==> PKG ready: $PKG_PATH ($PKG_SIZE)"
