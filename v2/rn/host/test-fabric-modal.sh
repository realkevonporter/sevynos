#!/bin/sh
# SevynOS — headless native Modal probe (CI gate).
#
# Builds rn-fabric-modal (--bundler metro --renderer fabric; the
# REAL vendored RN Modal, no Metro shim in Fabric mode) and runs
# the host headless at 800x500 through: transparent fade identity
# sheet, opaque slide, stacked modals, pageSheet. Asserts the
# ModalHostView layout frame is the full surface (the {0,0}
# platform-stub collapse is gone), SEVYN_MODAL show/dismiss lines,
# sheet text in the painted ops, and onShow/onDismiss events
# reaching JS (status text). A missing marker is a failure.
#
# Usage: sh v2/rn/host/test-fabric-modal.sh [host-binary] [deps-dir]
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HOST="${1:-/tmp/sevyn-rn-host}"
DEPS_DIR="${2:-$ROOT/rn/host/deps}"
HERMESC="$DEPS_DIR/prefix/bin/hermesc"
[ -x "$HOST" ] || { echo "error: host binary not found: $HOST" >&2; exit 1; }
[ -x "$HERMESC" ] || { echo "error: hermesc not found: $HERMESC (run build-deps.sh first)" >&2; exit 1; }
# HERMESC must be absolute: ln -s stores its target verbatim, and a
# relative target resolves from the link's directory ($WORK, under
# /tmp) — not from the CWD. A relative $2 makes $HERMESC relative,
# the staged link dangles, and build-user-app.mjs's existsSync check
# rejects it even though the binary exists in the deps dir.
HERMESC="$(cd "$(dirname "$HERMESC")" && pwd)/$(basename "$HERMESC")"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT INT TERM

# --- Stage the Metro toolchain (same assembly as build-m9-image.sh) ---
APP_BUILD_DIR="$ROOT/app-build"
if [ ! -d "$APP_BUILD_DIR/node_modules" ]; then
  (cd "$APP_BUILD_DIR" && npm ci --no-audit --no-fund)
fi
TOOLCHAIN="$WORK/rn-toolchain"
mkdir -p "$TOOLCHAIN/stubs" "$TOOLCHAIN/rn"
cp "$APP_BUILD_DIR/build-user-app.mjs" "$APP_BUILD_DIR/react-native.js" "$APP_BUILD_DIR/list-scroll.js" "$APP_BUILD_DIR/shell-sdk.js" "$APP_BUILD_DIR/agent-sdk.js" "$TOOLCHAIN/"
cp "$APP_BUILD_DIR/build-metro.mjs" "$APP_BUILD_DIR/metro.config.js" "$APP_BUILD_DIR/babel.config.js" "$APP_BUILD_DIR/env.js" "$TOOLCHAIN/"
cp "$APP_BUILD_DIR/stubs/"*.js "$TOOLCHAIN/stubs/"
cp "$APP_BUILD_DIR/rn/"*.js "$TOOLCHAIN/rn/"
cp -a "$APP_BUILD_DIR/node_modules" "$TOOLCHAIN/node_modules"
cp -a "$ROOT/rn/renderer" "$TOOLCHAIN/renderer"
cp "$ROOT/apps/src/host.ts" "$TOOLCHAIN/host.ts"
ln -s "$HERMESC" "$TOOLCHAIN/hermesc"

# --- Build the fabric animated bundle ---
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$TOOLCHAIN/build-user-app.mjs" \
  --src "$ROOT/apps/test/rn-fabric-modal" \
  --out "$WORK/rn-fabric-modal.sevyn" \
  --toolchain "$TOOLCHAIN" --bundler metro --renderer fabric
[ -f "$WORK/rn-fabric-modal.sevyn" ] || { echo "error: rn-fabric-modal.sevyn not built" >&2; exit 1; }
mkdir -p "$WORK/bundle"
python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" \
  "$WORK/rn-fabric-modal.sevyn" "$WORK/bundle"
[ -f "$WORK/bundle/app.hbc" ] || { echo "error: app.hbc not in bundle" >&2; exit 1; }
[ -f "$WORK/bundle/manifest.json" ] || { echo "error: manifest.json not in bundle" >&2; exit 1; }
grep -q '"renderer": *"fabric"' "$WORK/bundle/manifest.json" || {
  echo "error: output manifest does not name renderer fabric" >&2; exit 1; }

# --- Run the host headless ---
# 11s: probe phases end at 9.5s + exit animation + headroom.
LOG="$WORK/host.log"
"$HOST" --bundle "$WORK/bundle/app.hbc" --width 800 --height 500 \
  --app rn-fabric-modal --name "Fabric Modal" --color "#20304a" --glyph M \
  --headless --headless-seconds 11 >"$LOG" 2>&1 || {
  echo "error: host exited non-zero; log:" >&2; cat "$LOG" >&2; exit 1; }

# --- Assertions (each is a hard failure when absent) ---
fail() { echo "FAIL: $1" >&2; echo "--- host log ---" >&2; cat "$LOG" >&2; exit 1; }
grep -q "SEVYN_FABRIC_BOOTSTRAP" "$LOG" || fail "no SEVYN_FABRIC_BOOTSTRAP"
# Layout: ModalHostView frames at the surface (800x500), not 0x0.
grep -qE "ModalHostView .* 800x500" "$LOG" || fail "no ModalHostView 800x500 layout frame (surface size not supplied)"
grep -qE "ModalHostView .* 0x0" "$LOG" && fail "ModalHostView still lays out 0x0"
# Presentation lines: fade sheet, slide, stacked x2, pageSheet.
SHOWS="$(grep -c "SEVYN_MODAL show" "$LOG" || true)"
[ "$SHOWS" -ge 5 ] || fail "only $SHOWS SEVYN_MODAL show lines (expected >= 5)"
DISMISSES="$(grep -c "SEVYN_MODAL dismiss" "$LOG" || true)"
[ "$DISMISSES" -ge 5 ] || fail "only $DISMISSES SEVYN_MODAL dismiss lines (expected >= 5)"
# Painted content per phase (ops text signature).
for text in "Identity sheet" "Slide modal full screen" "Stacked B on top" "Page sheet"; do
  grep -q "$text" "$LOG" || fail "painted ops never contained: $text"
done
# Events reached JS.
for ev in sheet-show sheet-dismiss slide-show slide-dismiss page-show page-dismiss; do
  grep -q "$ev" "$LOG" || fail "JS never received $ev"
done
echo "PASS: native ModalHostView (fade sheet, slide, stacked, pageSheet, events)"
