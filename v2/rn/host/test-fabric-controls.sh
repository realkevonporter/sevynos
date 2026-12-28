#!/bin/sh
# SevynOS — headless Fabric core-controls probe (CI gate).
#
# Builds the rn-fabric-controls bundle (--bundler metro --renderer
# fabric), runs the built host headless with a timed input file, and
# asserts the controls gate: Switch/ActivityIndicator/
# RefreshControl mount through their SevynOS descriptors and paint,
# a tap toggles the Switch through onChange/onValueChange, a
# pull-scroll past the threshold fires onRefresh, and the Image
# load cycle (onLoadStart/onLoad/onLoadEnd) plus
# Image.getSize/prefetch round-trip through the ImageManager /
# ImageLoader TurboModule. Fails loudly if any assertion is
# absent — a missing marker is a failure, not a skip.
#
# Usage (from the repo root, after build-deps.sh + build-fabric.sh +
# build-host.sh — the host-compile job in quality.yml):
#   sh v2/rn/host/test-fabric-controls.sh [host-binary] [deps-dir]
# Defaults: host /tmp/sevyn-rn-host, deps v2/rn/host/deps.
# Needs node + npm (the Metro toolchain) and DejaVu fonts
# (fonts-dejavu-core — without a font the TextLayoutManager measures
# 0 wide and the field text never renders).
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

# --- Build the fabric controls bundle ---
PNG_PATH="$ROOT/shell/icons/camera.png"
[ -f "$PNG_PATH" ] || { echo "error: sample PNG not found: $PNG_PATH" >&2; exit 1; }
SRC_COPY="$WORK/rn-fabric-controls"
cp -r "$ROOT/apps/test/rn-fabric-controls" "$SRC_COPY"
sed -i "s|__SEVYN_CONTROLS_PNG__|file://$PNG_PATH|g" "$SRC_COPY/index.tsx"
if grep -q "__SEVYN_CONTROLS_" "$SRC_COPY/index.tsx"; then
  echo "error: controls tokens not substituted" >&2; exit 1
fi
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$TOOLCHAIN/build-user-app.mjs" \
  --src "$SRC_COPY" \
  --out "$WORK/rn-fabric-controls.sevyn" \
  --toolchain "$TOOLCHAIN" --bundler metro --renderer fabric
[ -f "$WORK/rn-fabric-controls.sevyn" ] || { echo "error: rn-fabric-controls.sevyn not built" >&2; exit 1; }
mkdir -p "$WORK/bundle"
python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" \
  "$WORK/rn-fabric-controls.sevyn" "$WORK/bundle"
[ -f "$WORK/bundle/app.hbc" ] || { echo "error: app.hbc not in bundle" >&2; exit 1; }
[ -f "$WORK/bundle/manifest.json" ] || { echo "error: manifest.json not in bundle" >&2; exit 1; }
grep -q '"renderer": *"fabric"' "$WORK/bundle/manifest.json" || {
  echo "error: output manifest does not name renderer fabric" >&2; exit 1; }

# --- Timed input: tap the Switch (16,16 + intrinsic 51x31), then
# pull-scroll the ScrollView (below the image; y ~260 is inside its
# 200px frame) past the 64px refresh threshold with two -40 deltas.
INPUT="$WORK/input.txt"
cat >"$INPUT" <<'EOF'
1500 tap 41 31
3000 scroll 400 300 0 -40
3100 scroll 400 300 0 -40
EOF

# --- Run the host headless ---
LOG="$WORK/host.log"
SEVYN_IMAGE_CACHE_DIR="$WORK/imgcache" \
  "$HOST" --bundle "$WORK/bundle/app.hbc" --width 800 --height 500 \
  --app rn-fabric-controls --name "Fabric Controls" --color "#5B5BD6" --glyph C \
  --headless --headless-seconds 8 --headless-input "$INPUT" >"$LOG" 2>&1 || {
  echo "error: host exited non-zero; log:" >&2; cat "$LOG" >&2; exit 1; }

# --- Assertions (each is a hard failure when absent) ---
fail() { echo "FAIL: $1" >&2; echo "--- host log ---" >&2; cat "$LOG" >&2; exit 1; }
grep -q "SEVYN_FABRIC_BOOTSTRAP" "$LOG" || fail "no SEVYN_FABRIC_BOOTSTRAP (Fabric did not start)"
# Descriptors mounted + painted (not empty boxes).
grep -q "FABRIC mount switch .*value=0" "$LOG" || fail "no switch paint (descriptor/paint missing)"
grep -q "FABRIC mount activity .*animating=1" "$LOG" || fail "no activity indicator paint"
# Tap toggled through JS.
grep -q "CONTROLS switch value=true" "$LOG" || fail "tap did not fire Switch onValueChange(true)"
grep -q "Switch: on" "$LOG" || fail "switch state text never turned on"
# Image load cycle + ImageLoader.
grep -q "CONTROLS image loadStart" "$LOG" || fail "no Image onLoadStart"
grep -q "CONTROLS image load [0-9]" "$LOG" || fail "no Image onLoad with natural size"
grep -q "CONTROLS image loadEnd" "$LOG" || fail "no Image onLoadEnd"
grep -q "CONTROLS getSize [0-9]" "$LOG" || fail "Image.getSize did not resolve"
grep -q "CONTROLS prefetch ok" "$LOG" || fail "Image.prefetch did not resolve"
# Pull-to-refresh fired through JS.
grep -q "FABRIC refresh .*pull=" "$LOG" || fail "pull did not reach the refresh threshold"
grep -q "CONTROLS refresh onRefresh" "$LOG" || fail "pull did not fire RefreshControl onRefresh"
echo "PASS: fabric controls (switch toggle, activity paint, image load/getSize/prefetch, pull-to-refresh)"

# CI retrigger: previous run hit the arm64 Hermes cache link failure also present on main.
