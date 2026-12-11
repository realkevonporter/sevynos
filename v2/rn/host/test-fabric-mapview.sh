#!/bin/sh
# Sevyn Maps S3 — headless Fabric MapView probe (CI gate).
#
# Builds the rn-fabric-mapview bundle (--bundler metro --renderer
# fabric), runs the built host headless, and asserts the S3 gate:
# the custom JS component mounts under Fabric (no custom JS
# component has ever mounted on this host), the mount session
# starts the S2 MapLibre backend and publishes a real Kingston
# frame into /sevyn-map-1 (distinct-colour count read back from
# the SHM segment), the mount emits the MapFrame DrawOp naming the
# segment, onMapLoaded fires into JS, the setCamera command moves
# the camera, a second frame publishes, and onRegionChange fires
# with the new camera. Fails loudly if any assertion is absent — a
# missing marker is a failure, not a skip (the m9 false-green
# lesson: a green check only proves what it asserts).
#
# Needs network for the OpenFreeMap Liberty style/tiles, like the
# S2 backend test. Rendering is synchronous in S3, so the headless
# window is generous (cold tile fetch dominates).
#
# Usage (from the repo root, after build-deps.sh + build-fabric.sh +
# build-host.sh — the host-compile job in quality.yml):
#   sh v2/rn/host/test-fabric-mapview.sh [host-binary] [deps-dir]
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
cp "$APP_BUILD_DIR/build-user-app.mjs" "$APP_BUILD_DIR/react-native.js" "$TOOLCHAIN/"
cp "$APP_BUILD_DIR/build-metro.mjs" "$APP_BUILD_DIR/metro.config.js" "$APP_BUILD_DIR/babel.config.js" "$APP_BUILD_DIR/env.js" "$TOOLCHAIN/"
cp "$APP_BUILD_DIR/stubs/"*.js "$TOOLCHAIN/stubs/"
cp "$APP_BUILD_DIR/rn/"*.js "$TOOLCHAIN/rn/"
cp -a "$APP_BUILD_DIR/node_modules" "$TOOLCHAIN/node_modules"
cp -a "$ROOT/rn/renderer" "$TOOLCHAIN/renderer"
cp "$ROOT/apps/src/host.ts" "$TOOLCHAIN/host.ts"
ln -s "$HERMESC" "$TOOLCHAIN/hermesc"

# --- Build the fabric mapview bundle ---
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$TOOLCHAIN/build-user-app.mjs" \
  --src "$ROOT/apps/test/rn-fabric-mapview" \
  --out "$WORK/rn-fabric-mapview.sevyn" \
  --toolchain "$TOOLCHAIN" --bundler metro --renderer fabric
[ -f "$WORK/rn-fabric-mapview.sevyn" ] || { echo "error: rn-fabric-mapview.sevyn not built" >&2; exit 1; }
mkdir -p "$WORK/bundle"
python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" \
  "$WORK/rn-fabric-mapview.sevyn" "$WORK/bundle"
[ -f "$WORK/bundle/app.hbc" ] || { echo "error: app.hbc not in bundle" >&2; exit 1; }
[ -f "$WORK/bundle/manifest.json" ] || { echo "error: manifest.json not in bundle" >&2; exit 1; }
grep -q '"renderer": *"fabric"' "$WORK/bundle/manifest.json" || {
  echo "error: output manifest does not name renderer fabric" >&2; exit 1; }

# --- Run the host headless ---
LOG="$WORK/host.log"
"$HOST" --bundle "$WORK/bundle/app.hbc" --width 800 --height 500 \
  --app rn-fabric-mapview --name "Fabric MapView" --color "#0A84FF" --glyph M \
  --headless --headless-seconds 60 >"$LOG" 2>&1 || {
  echo "error: host exited non-zero; log:" >&2; cat "$LOG" >&2; exit 1; }

# --- Assertions (each is a hard failure when absent) ---
fail() { echo "FAIL: $1" >&2; echo "--- host log ---" >&2; cat "$LOG" >&2; exit 1; }
grep -q "SEVYN_FABRIC_BOOTSTRAP" "$LOG" || fail "no SEVYN_FABRIC_BOOTSTRAP (Fabric did not start)"
grep -q "SEVYN_FABRIC_MOUNT" "$LOG" || fail "no SEVYN_FABRIC_MOUNT (no mount transaction logged)"
# The custom component mounted: the mount logs a Create under the
# component name "SevynMapView" (JS uiViewClassName == registry
# name). This is the first custom JS component to mount here.
grep -q "SEVYN_FABRIC_MOUNT Create SevynMapView" "$LOG" || \
  fail "no Create SevynMapView (descriptor did not register / component did not mount)"
# The session started the backend on frame id 1.
grep -q "SEVYN_MAP mount .* id=1 " "$LOG" || \
  fail "no SEVYN_MAP mount id=1 (session did not start the backend)"
# A real frame published: frame_no=1 with a distinct-colour count
# in the thousands (a blank/placeholder frame has a handful).
COLORS=$(grep -o "SEVYN_MAP frame .*colors=[0-9-]*" "$LOG" | head -1 | sed "s/.*colors=//")
[ -n "$COLORS" ] || fail "no SEVYN_MAP frame line (no frame published)"
[ "$COLORS" -gt 256 ] 2>/dev/null || \
  fail "SEVYN_MAP frame colors=$COLORS (not a real map frame)"
# The mount emitted the MapFrame DrawOp naming the segment.
grep -q "FABRIC mount map .* mapFrame asset=/sevyn-map-1" "$LOG" || \
  fail "no MapFrame op for /sevyn-map-1 (mount did not emit it)"
# onMapLoaded reached JS state (the status Text mirrors it).
grep -q "Map loaded: 17.997,-76.797" "$LOG" || \
  fail "no Map loaded status (onMapLoaded did not reach JS)"
# The setCamera command dispatched and a second frame published.
grep -q "SEVYN_MAP command setCamera" "$LOG" || \
  fail "no setCamera command (JS command did not dispatch)"
grep -q "SEVYN_MAP frame .*frame_no=2" "$LOG" || \
  fail "no second SEVYN_MAP frame (camera move did not re-render)"
# onRegionChange reached JS state with the commanded camera.
grep -q "Region: 17.980,-76.790 z12" "$LOG" || \
  fail "no Region status (onRegionChange did not reach JS)"
echo "PASS: fabric mapview committed (mount + frame colors=$COLORS + loaded + setCamera + region)"
