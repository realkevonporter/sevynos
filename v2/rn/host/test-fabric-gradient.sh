#!/bin/sh
# SevynOS v2 — headless Fabric linear-gradient probe (CI gate).
#
# Kevon's report (2026-12-11): "gradients aren't working on tokrah"
# — the expo-linear-gradient shim rendered a solid fill and the
# Fabric mount never read backgroundImage. This probe builds the
# rn-fabric-gradient bundle (--bundler metro --renderer fabric),
# runs the built host headless with --headless-out, and asserts the
# ops dump carries the seven gradient cards as gradient rect ops with
# their resolved angles/stops (CSS string, RN array form, corner
# keyword, alpha fade over backgroundColor, transparent-black
# scrim, the same scrim through expo-linear-gradient, and a
# mid-transparent three-stop). Pixel proof for both
# paint paths lives in test-painter-gradient.cc /
# test-presenter-gradient.cc; this probe proves JS -> vendored
# props -> mount -> ops. A missing gradient is a failure, not a
# skip (the m9 false-green lesson).
#
# Usage (from the repo root, after build-deps.sh + build-fabric.sh +
# build-host.sh — the host-compile job in quality.yml):
#   sh v2/rn/host/test-fabric-gradient.sh [host-binary] [deps-dir]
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

# --- Stage the Metro toolchain (same assembly as test-fabric-hello) --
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

# --- Build the fabric gradient bundle ---
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$TOOLCHAIN/build-user-app.mjs" \
  --src "$ROOT/apps/test/rn-fabric-gradient" \
  --out "$WORK/rn-fabric-gradient.sevyn" \
  --toolchain "$TOOLCHAIN" --bundler metro --renderer fabric
[ -f "$WORK/rn-fabric-gradient.sevyn" ] || { echo "error: rn-fabric-gradient.sevyn not built" >&2; exit 1; }
mkdir -p "$WORK/bundle"
python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" \
  "$WORK/rn-fabric-gradient.sevyn" "$WORK/bundle"
[ -f "$WORK/bundle/app.hbc" ] || { echo "error: app.hbc not in bundle" >&2; exit 1; }

# --- Run the host headless, dumping ops ---
LOG="$WORK/host.log"
OPS="$WORK/ops.json"
"$HOST" --bundle "$WORK/bundle/app.hbc" --width 800 --height 900 \
  --app rn-fabric-gradient --name "Fabric Gradient" --color "#5B5BD6" --glyph G \
  --headless --headless-seconds 8 --headless-out "$OPS" >"$LOG" 2>&1 || {
  echo "error: host exited non-zero; log:" >&2; cat "$LOG" >&2; exit 1; }
[ -f "$OPS" ] || { echo "FAIL: no headless ops dump" >&2; cat "$LOG" >&2; exit 1; }

# --- Assertions over the ops dump ---
python3 - "$OPS" <<'PYEOF'
import json, math, sys

ops = json.load(open(sys.argv[1]))["ops"]
grads = [op for op in ops if op.get("type") == "rect" and "gradient" in op]
def fail(msg):
    print(f"FAIL: {msg}", file=sys.stderr)
    print(json.dumps(grads, indent=1), file=sys.stderr)
    sys.exit(1)

if len(grads) < 7:
    fail(f"expected >= 7 gradient rect ops, got {len(grads)}")

def find(angle, tol=1.0):
    return [g for g in grads if abs(g["gradient"]["angle"] - angle) <= tol]

# Card 1: CSS string vertical, radius 12, red -> blue.
v = [g for g in find(180) if g.get("h") == 100]
if not v:
    fail("no 180deg 200x100 gradient rect (CSS string card)")
stops = v[0]["gradient"]["stops"]
if [s["color"] for s in stops] != ["#ff0000ff", "#0000ffff"]:
    fail(f"vertical card stops wrong: {stops}")
if [s["position"] for s in stops] != [0, 1]:
    fail(f"vertical card positions wrong: {stops}")

# Card 2: array form, 90deg, three stops with locations.
h = find(90)
if not h:
    fail("no 90deg gradient rect (array-form card)")
stops = h[0]["gradient"]["stops"]
if [s["color"] for s in stops] != ["#ff0000ff", "#00ff00ff", "#0000ffff"]:
    fail(f"array card stops wrong: {stops}")
if abs(stops[1]["position"] - 0.25) > 0.001:
    fail(f"array card green stop not at 25%: {stops}")

# Card 3: to bottom right on 200x100 -> 180 - atan2(200, 100).
corner = 180 - math.degrees(math.atan2(200, 100))
if not find(corner, tol=1.5):
    fail(f"no corner-keyword gradient near {corner:.1f}deg")

# Card 4: alpha fade over backgroundColor — the fade rect carries a
# transparent last stop, and a solid dark rect paints beneath it.
fade = [g for g in find(180)
        if g["gradient"]["stops"][-1]["color"].endswith("00")]
if not fade:
    fail("no alpha-fade gradient (transparent last stop)")
solids = [op for op in ops if op.get("type") == "rect"
          and "gradient" not in op and op.get("color") == "#111827"]
if not solids:
    fail("backgroundColor under the fade gradient did not paint")

# Cards 5-7: transparent-black stops must survive the mount.
# SharedColor's bool is `color != UndefinedColor` and
# UndefinedColor is 0, so `transparent` used to read as a colour
# hint and get dropped, collapsing Tokrah scrims to solid black
# (Kevon, 2027-01-01, event post card). Card 4's rgba(0,0,255,0)
# never caught it: alpha 0 but ARGB nonzero.
def card(height):
    hits = [g for g in find(180) if g.get("h") == height]
    if not hits:
        fail(f"no 180deg gradient rect with h={height} (scrim card)")
    return hits[0]["gradient"]["stops"]

for height, label in [(70, "CSS scrim"), (80, "expo-linear-gradient scrim")]:
    stops = card(height)
    if [s["color"] for s in stops] != ["#00000000", "#000000d6"]:
        fail(f"{label} stops wrong (transparent stop dropped?): {stops}")
    if [s["position"] for s in stops] != [0, 1]:
        fail(f"{label} positions wrong: {stops}")

stops = card(90)
if [s["color"] for s in stops] != ["#000000d6", "#00000000", "#000000d6"]:
    fail(f"mid-transparent stops wrong: {stops}")
if abs(stops[1]["position"] - 0.5) > 0.001:
    fail(f"mid-transparent stop not at 50%: {stops}")

print(f"PASS: fabric gradient mounted ({len(grads)} gradient rect ops)")
PYEOF
