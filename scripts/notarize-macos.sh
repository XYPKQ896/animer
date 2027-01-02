#!/usr/bin/env bash
set -euo pipefail

# Optional Apple Notarization + Stapling helper for macOS release artifacts (.dmg, .pkg, .app.zip).
# Gracefully skips when Apple Developer credentials are not configured in the environment.

if [[ -z "${APPLE_NOTARY_APPLE_ID:-}" || -z "${APPLE_NOTARY_TEAM_ID:-}" || -z "${APPLE_NOTARY_PASSWORD:-}" ]]; then
  echo "==> [notarize] Apple Notarization credentials not configured; skipping notarization."
  exit 0
fi

if ! command -v xcrun >/dev/null 2>&1; then
  echo "==> [notarize] xcrun unavailable; skipping notarization."
  exit 0
fi

if [[ $# -eq 0 ]]; then
  echo "Usage: $0 <artifact1> [artifact2 ...]" >&2
  exit 1
fi

for ARTIFACT in "$@"; do
  if [[ ! -e "$ARTIFACT" ]]; then
    echo "Warning: [notarize] skipping missing artifact: $ARTIFACT" >&2
    continue
  fi
  echo "==> [notarize] Submitting $ARTIFACT to Apple Notary Service..."
  xcrun notarytool submit "$ARTIFACT" \
    --apple-id "$APPLE_NOTARY_APPLE_ID" \
    --team-id "$APPLE_NOTARY_TEAM_ID" \
    --password "$APPLE_NOTARY_PASSWORD" \
    --wait

  case "$ARTIFACT" in
    *.dmg|*.pkg|*.app)
      echo "==> [notarize] Stapling notarization ticket onto $ARTIFACT..."
      xcrun stapler staple "$ARTIFACT"
      ;;
  esac
done

echo "==> [notarize] Completed successfully."
