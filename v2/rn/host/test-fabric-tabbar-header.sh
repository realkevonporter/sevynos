#!/bin/sh
# SevynOS v2 — headless Fabric Tokrah tab-bar/header probe (CI gate).
#
# Kevon's GF65 photo (2026-12-28): Tokrah's floating header pill
# was not visible and the tab pill painted flat (no shadow/lift)
# vs the phone. The probe app replicates Tokrah's exact header
# overlay (absolute, zIndex 20, elevation-only 20, Animated
# translateY, hairline pill) and sketch tab bar (shadow-only pill
# wrapper, Shadows.raised/fab, elevation 6) over a feed list with
# contentContainerStyle paddingTop 76. Assertions over the ops
# dump: header paints above the list at the top, stories start
# below the 76pt padding, layered shadow rects under header pill,
# tab pill, and create circle. Elevation used to be dropped at
# Fabric props parse (BaseViewProps has no elevation) — a missing
# shadow is a failure, not a skip.
#
# Usage (from the repo root, after build-deps.sh + build-fabric.sh +
# build-host.sh — the host-compile job in quality.yml):
#   sh v2/rn/host/test-fabric-tabbar-header.sh [host-binary] [deps-dir]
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

# --- Build the fabric tabbar-header bundle ---
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$TOOLCHAIN/build-user-app.mjs" \
  --src "$ROOT/apps/test/rn-fabric-tabbar-header" \
  --out "$WORK/rn-fabric-tabbar-header.sevyn" \
  --toolchain "$TOOLCHAIN" --bundler metro --renderer fabric
[ -f "$WORK/rn-fabric-tabbar-header.sevyn" ] || { echo "error: rn-fabric-tabbar-header.sevyn not built" >&2; exit 1; }
mkdir -p "$WORK/bundle"
python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" \
  "$WORK/rn-fabric-tabbar-header.sevyn" "$WORK/bundle"
[ -f "$WORK/bundle/app.hbc" ] || { echo "error: app.hbc not in bundle" >&2; exit 1; }

# --- Run the host headless, dumping ops ---
LOG="$WORK/host.log"
OPS="$WORK/ops.json"
"$HOST" --bundle "$WORK/bundle/app.hbc" --width 480 --height 800 \
  --app rn-fabric-tabbar-header --name "Fabric TabBar Header" --color "#0EA5A5" --glyph T \
  --headless --headless-seconds 8 --headless-out "$OPS" >"$LOG" 2>&1 || {
  echo "error: host exited non-zero; log:" >&2; cat "$LOG" >&2; exit 1; }
[ -f "$OPS" ] || { echo "FAIL: no headless ops dump" >&2; cat "$LOG" >&2; exit 1; }

# --- Assertions over the ops dump ---
python3 - "$OPS" <<'PYEOF'
import json, sys

ops = json.load(open(sys.argv[1]))["ops"]
def fail(msg):
    print(f"FAIL: {msg}", file=sys.stderr)
    print(json.dumps(ops, indent=1)[:6000], file=sys.stderr)
    sys.exit(1)

texts = [(i, op) for i, op in enumerate(ops) if op.get("type") == "text"]
def text_op(name):
    hits = [(i, op) for i, op in texts if op.get("text") == name]
    return hits[0] if hits else (None, None)

stories_i, stories = text_op("STORIES")
header_i, header_text = text_op("TOKRAH")
if stories is None:
    fail("STORIES text missing (feed list did not paint)")
if header_text is None:
    fail("TOKRAH header text missing (header overlay did not paint)")
# Content padding: stories below safe.top(0) + 76 offset.
if stories["y"] < 70:
    fail(f"stories y={stories['y']} — contentContainerStyle paddingTop 76 dropped")
# Header at the top, painted above (after) the list content.
if header_text["y"] > 30:
    fail(f"header text y={header_text['y']} — header pill not at window top")
if header_i < stories_i:
    fail("header paints under the feed list (zIndex/order broken)")

rects = [(i, op) for i, op in enumerate(ops) if op.get("type") == "rect"]
def shadow_layers(min_w, max_w, min_y):
    return [(i, op) for i, op in rects
            if op.get("color") == "#000000" and 0 < op.get("alpha", 0) < 255
            and min_w < op["w"] < max_w and op["y"] > min_y]

# Header pill: near-white rect 460 wide (480 - 2*10 margin), h 58.
header_pills = [(i, op) for i, op in rects
                if op.get("color") == "#ffffff" and op["w"] == 460 and op["h"] == 58]
if not header_pills:
    fail("header pill rect (460x58) missing")
hp_i, hp = header_pills[0]
if hp["y"] > 5:
    fail(f"header pill y={hp['y']} — expected at top")
# Header shadow (shadow* 0/5/0.1/14) + elevation-only overlay
# shadow: layered black rects wider than the pill, under it.
header_shadows = [(i, op) for i, op in shadow_layers(460, 560, -40) if i < hp_i]
if len(header_shadows) < 8:
    fail(f"header shadow layers {len(header_shadows)} < 8 (shadow/elevation dropped)")

# Tab pill: white 300x58 near the bottom (800 - 12 - 58 = 730).
tab_pills = [(i, op) for i, op in rects
             if op.get("color") == "#ffffff" and op["w"] == 300 and op["h"] == 58]
if not tab_pills:
    fail("tab pill rect (300x58) missing")
tp_i, tp = tab_pills[-1]
if abs(tp["y"] - 730) > 2:
    fail(f"tab pill y={tp['y']} — expected ~730 (bottom 12)")
tab_shadows = [(i, op) for i, op in shadow_layers(300, 340, 650) if i < tp_i]
if len(tab_shadows) < 8:
    fail(f"tab pill shadow layers {len(tab_shadows)} < 8 (raised shadow dropped)")

# Create circle: teal 52x52 with fab shadow layers under it.
creates = [(i, op) for i, op in rects
           if op.get("color") == "#0ea5a5" and op["w"] == 52 and op["h"] == 52]
if not creates:
    fail("create circle rect (52x52 teal) missing")
cr_i, cr = creates[-1]
create_shadows = [(i, op) for i, op in shadow_layers(52, 80, 650) if i < cr_i]
if len(create_shadows) < 4:
    fail(f"create shadow layers {len(create_shadows)} < 4 (fab shadow dropped)")

print(f"PASS: fabric tabbar/header (header y={hp['y']}, stories y={stories['y']}, "
      f"header shadows={len(header_shadows)}, tab shadows={len(tab_shadows)}, "
      f"create shadows={len(create_shadows)})")
PYEOF
