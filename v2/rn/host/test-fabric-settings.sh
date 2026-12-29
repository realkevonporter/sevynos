#!/bin/sh
# SevynOS Settings — headless Fabric present probe (CI gate).
#
# Builds the real Settings bundle the way the genesis image does
# (src/settings/, --bundler metro --renderer fabric) and runs the
# built host headless with Settings' manifest permissions. Asserts
# the first frame actually presents: Fabric bootstrap, mount
# committed, headless ops carrying Settings text, and a non-zero
# present count at exit. Settings is a pristine stock app — before
# this gate it had NO headless present coverage, so a black-window
# regression in the real stock bundle path shipped unseen (GF65
# nightly e4067a75: Settings + most stock apps open black while
# Store bundles present fine).
#
# Usage (from the repo root, after build-deps.sh + build-fabric.sh +
# build-host.sh — the host-compile job in quality.yml):
#   sh v2/rn/host/test-fabric-settings.sh [host-binary] [deps-dir]
# Defaults: host /tmp/sevyn-rn-host, deps v2/rn/host/deps.
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HOST="${1:-/tmp/sevyn-rn-host}"
DEPS_DIR="${2:-$ROOT/rn/host/deps}"
HERMESC="$DEPS_DIR/prefix/bin/hermesc"
[ -x "$HOST" ] || { echo "error: host binary not found: $HOST" >&2; exit 1; }
[ -x "$HERMESC" ] || { echo "error: hermesc not found: $HERMESC (run build-deps.sh first)" >&2; exit 1; }
HERMESC="$(cd "$(dirname "$HERMESC")" && pwd)/$(basename "$HERMESC")"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT INT TERM

# --- Stage the Metro toolchain (same assembly as test-fabric-hello.sh) ---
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

# --- Build the Settings bundle (the image's exact path) ---
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$TOOLCHAIN/build-user-app.mjs" \
  --src "$ROOT/apps/src/settings" \
  --out "$WORK/settings.sevyn" \
  --toolchain "$TOOLCHAIN" --bundler metro --renderer fabric
[ -f "$WORK/settings.sevyn" ] || { echo "error: settings.sevyn not built" >&2; exit 1; }
mkdir -p "$WORK/bundle"
python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" \
  "$WORK/settings.sevyn" "$WORK/bundle"
[ -f "$WORK/bundle/app.hbc" ] || { echo "error: app.hbc not in bundle" >&2; exit 1; }
grep -q '"renderer": *"fabric"' "$WORK/bundle/manifest.json" || {
  echo "error: output manifest does not name renderer fabric" >&2; exit 1; }

# --- Run the host headless with Settings' manifest permissions ---
LOG="$WORK/host.log"
"$HOST" --bundle "$WORK/bundle/app.hbc" \
  --width 800 --height 500 \
  --app settings --name "Settings" --color "#6b7280" --glyph S \
  --permissions cli.exec,status.read,gamepad \
  --headless --headless-seconds 8 --headless-out "$WORK/ops.json" >"$LOG" 2>&1 || {
  echo "error: host exited non-zero; log:" >&2; cat "$LOG" >&2; exit 1; }

# --- Assertions (each is a hard failure when absent) ---
fail() { echo "FAIL: $1" >&2; echo "--- host log ---" >&2; cat "$LOG" >&2; exit 1; }
grep -q "SEVYN_FABRIC_BOOTSTRAP" "$LOG" || fail "no SEVYN_FABRIC_BOOTSTRAP (Fabric did not start)"
grep -q "FABRIC mount committed surface 1" "$LOG" || fail "no FABRIC mount committed marker (mount did not present)"
grep -q "HOST headless ops " "$LOG" || fail "no headless ops (mount did not present)"
grep -q "SEVYN_FRAME_CLOCK first frame" "$LOG" || fail "no SEVYN_FRAME_CLOCK first frame"
grep -qE '"t":"(Settings|Wi-Fi|Appearance|About)"' "$LOG" || fail "no Settings text in headless ops"
# The black-window assertion: at least one present reached the surface.
grep -qE "HOST headless run complete \([0-9]+ seconds, [1-9][0-9]* presents\)" "$LOG" || \
  fail "zero presents (black window: bundle ran but never presented)"
# Non-black root assert (round 2): the largest rect must cover
# >=90% of the window, be opaque (alpha 255, opacity 1), and not
# be pure black — a presented-but-black frame fails here.
python3 - "$WORK/ops.json" <<'PYEOF' || fail "root frame is black/transparent/clipped"
import json, sys
d = json.load(open(sys.argv[1]))
rects = [o for o in d["ops"] if o.get("type") == "rect"]
assert rects, "no rect ops"
root = max(rects, key=lambda o: o["w"] * o["h"])
assert root["w"] * root["h"] >= 0.9 * d["width"] * d["height"], root
assert root.get("alpha", 255) == 255 and root.get("opacity", 1) == 1, root
assert root["color"].lower() not in ("#000000", "#000"), root
PYEOF
echo "PASS: fabric settings mounted and presented"
