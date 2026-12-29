#!/bin/sh
# SevynOS Calculator — headless reconciler present probe (CI gate).
#
# Builds the stock template bundle the way the genesis image does
# (v2/apps/build-app.mjs, default entry -> app.hbc; Calculator,
# Calendar, Notes and friends are this one template under different
# manifests) and runs the built host headless as Calculator with no
# permissions (its manifest grants none). Asserts the first frame
# actually presents: headless first-present marker, ops carrying
# calculator keys, and a non-zero present count at exit. The
# pristine reconciler path had NO headless present coverage, so a
# black-window regression shipped unseen (GF65 nightly e4067a75:
# Calculator + most stock apps open black while Store bundles
# present fine).
#
# Usage (from the repo root, after build-deps.sh + build-fabric.sh +
# build-host.sh — the host-compile job in quality.yml):
#   sh v2/rn/host/test-stock-calculator.sh [host-binary] [deps-dir]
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

# --- Build the template bundle (the image's exact path) ---
if [ ! -d "$ROOT/apps/node_modules" ]; then
  (cd "$ROOT/apps" && npm ci --no-audit --no-fund)
fi
(cd "$ROOT/apps" && node build-app.mjs --hermesc "$HERMESC" --out "$WORK/app-dist")
[ -f "$WORK/app-dist/app.hbc" ] || { echo "error: app.hbc not built" >&2; exit 1; }

# --- Run the host headless as Calculator (no permissions) ---
LOG="$WORK/host.log"
"$HOST" --bundle "$WORK/app-dist/app.hbc" \
  --width 800 --height 500 \
  --app calculator --name "Calculator" --color "#8b5cf6" --glyph "=" \
  --headless --headless-seconds 5 --headless-out "$WORK/ops.json" >"$LOG" 2>&1 || {
  echo "error: host exited non-zero; log:" >&2; cat "$LOG" >&2; exit 1; }

# --- Assertions (each is a hard failure when absent) ---
fail() { echo "FAIL: $1" >&2; echo "--- host log ---" >&2; cat "$LOG" >&2; exit 1; }
grep -q "HOST app running" "$LOG" || fail "no HOST app running (bundle did not evaluate)"
grep -q "HOST headless first present" "$LOG" || fail "no headless first present (never presented)"
grep -q "HOST headless ops " "$LOG" || fail "no headless ops (never presented)"
grep -q '"t":"="' "$LOG" || fail "no calculator '=' key in headless ops"
grep -q '"t":"7"' "$LOG" || fail "no calculator '7' key in headless ops"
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
echo "PASS: stock calculator mounted and presented"
