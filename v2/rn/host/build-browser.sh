#!/bin/sh
# SevynOS v2 — build the native Edge-style browser (sevyn-browser).
#
# The browser is a native C++ app (Wayland + Painter + CompositorBridge
# + `sevyn browser` CLI driver) — no RN host, no Hermes, no Yoga, no
# Fabric, no EGL. This script compiles the SUBSET only, so it needs
# no build-deps.sh output and no fabric build: the same script the
# quality.yml host-compile gate runs and the m13 image build uses, so
# the gate and the image can never drift apart (the PR #158 lesson).
#
# Usage: build-browser.sh <protocols-dir> <out> [build-tmp]
#   protocols-dir: dir with stable/xdg-shell/xdg-shell.xml,
#                  staging/ext-session-lock/ext-session-lock-v1.xml,
#                  unstable/xdg-output/xdg-output-unstable-v1.xml —
#                  the image sysroot's /usr/share/wayland-protocols,
#                  or the system /usr/share/wayland-protocols.
#   out:           the binary to write (e.g. $BUILD_TMP/sevyn-browser).
#   build-tmp:     scratch dir for the generated protocols
#                  (default: a fresh mktemp -d, removed on exit; a
#                  caller-provided dir is left alone).
#
# Requirements: g++, gcc, pkg-config, wayland-scanner, and the -dev
# packages for wayland-client, freetype2, libpng.
set -eu

HOST_DIR="$(cd "$(dirname "$0")" && pwd)"
PROTOCOLS_DIR="${1:?usage: build-browser.sh <protocols-dir> <out> [build-tmp]}"
OUT="${2:?usage: build-browser.sh <protocols-dir> <out> [build-tmp]}"
if [ -n "${3:-}" ]; then
  BUILD_TMP="$3"
  mkdir -p "$BUILD_TMP"
else
  BUILD_TMP="$(mktemp -d)"
  trap 'rm -rf "$BUILD_TMP"' EXIT INT TERM
fi
# wlr-layer-shell is a wlroots extension, not part of upstream
# wayland-protocols: the XML is vendored in the repo.
[ -f "$HOST_DIR/wlr-layer-shell-unstable-v1.xml" ] || {
  echo "error: missing $HOST_DIR/wlr-layer-shell-unstable-v1.xml (vendored protocol — the checkout is incomplete)" >&2
  exit 1
}

# --- Wayland protocols -----------------------------------------------------
# ext-session-lock-v1 (P3 lock client) ships in wayland-protocols
# staging, unlike wlr-layer-shell (vendored above): fail loudly
# when the protocols dir has no staging copy, so a lock client
# never silently builds without its protocol.
LOCK_XML="$PROTOCOLS_DIR/staging/ext-session-lock/ext-session-lock-v1.xml"
[ -f "$LOCK_XML" ] || {
  echo "error: missing $LOCK_XML (wayland-protocols staging — the lock client needs ext-session-lock-v1)" >&2
  exit 1
}
# xdg-output (HDMI P4: the host reads each output's name to find the
# primary, `SEVYN-1`) ships in wayland-protocols unstable: fail
# loudly when it is missing, so the host never silently builds
# without its primary-output marker.
XDG_OUTPUT_XML="$PROTOCOLS_DIR/unstable/xdg-output/xdg-output-unstable-v1.xml"
[ -f "$XDG_OUTPUT_XML" ] || {
  echo "error: missing $XDG_OUTPUT_XML (wayland-protocols unstable — the host needs xdg-output for HDMI P4)" >&2
  exit 1
}
# xdg-decoration (window-header opt-out: the host requests
# client-side decorations for window.header=false apps) ships
# in wayland-protocols unstable: fail loudly when it is
# missing, so the host never silently builds without the
# header opt-out.
XDG_DECORATION_XML="$PROTOCOLS_DIR/unstable/xdg-decoration/xdg-decoration-unstable-v1.xml"
[ -f "$XDG_DECORATION_XML" ] || {
  echo "error: missing $XDG_DECORATION_XML (wayland-protocols unstable — the host needs xdg-decoration for the window-header opt-out)" >&2
  exit 1
}
wayland-scanner client-header \
  "$PROTOCOLS_DIR/stable/xdg-shell/xdg-shell.xml" \
  "$BUILD_TMP/xdg-shell-client-protocol.h"
wayland-scanner client-header \
  "$HOST_DIR/wlr-layer-shell-unstable-v1.xml" \
  "$BUILD_TMP/wlr-layer-shell-unstable-v1-client-protocol.h"
wayland-scanner client-header \
  "$LOCK_XML" \
  "$BUILD_TMP/ext-session-lock-v1-client-protocol.h"
wayland-scanner client-header \
  "$XDG_OUTPUT_XML" \
  "$BUILD_TMP/xdg-output-unstable-v1-client-protocol.h"
wayland-scanner client-header \
  "$XDG_DECORATION_XML" \
  "$BUILD_TMP/xdg-decoration-unstable-v1-client-protocol.h"
wayland-scanner private-code \
  "$PROTOCOLS_DIR/stable/xdg-shell/xdg-shell.xml" \
  "$BUILD_TMP/xdg-shell-protocol.c"
wayland-scanner private-code \
  "$HOST_DIR/wlr-layer-shell-unstable-v1.xml" \
  "$BUILD_TMP/wlr-layer-shell-unstable-v1-protocol.c"
wayland-scanner private-code \
  "$LOCK_XML" \
  "$BUILD_TMP/ext-session-lock-v1-protocol.c"
wayland-scanner private-code \
  "$XDG_OUTPUT_XML" \
  "$BUILD_TMP/xdg-output-unstable-v1-protocol.c"
wayland-scanner private-code \
  "$XDG_DECORATION_XML" \
  "$BUILD_TMP/xdg-decoration-unstable-v1-protocol.c"

# wayland-scanner's private-code output is C: its `const struct
# wl_interface` definitions have external linkage in C, but in C++
# namespace-scope const has INTERNAL linkage — so passing the .c to g++
# makes every interface invisible to wayland.cc (undefined reference to
# xdg_wm_base_interface, verified in CI run 42333389196). M1 compiles
# the same file with gcc (build-m1-image.sh). Compile it as C here too
# and link the object.
gcc -O2 -c $(pkg-config --cflags wayland-client) \
  -I"$BUILD_TMP" \
  -o "$BUILD_TMP/xdg-shell-protocol.o" \
  "$BUILD_TMP/xdg-shell-protocol.c"
gcc -O2 -c $(pkg-config --cflags wayland-client) \
  -I"$BUILD_TMP" \
  -o "$BUILD_TMP/wlr-layer-shell-unstable-v1-protocol.o" \
  "$BUILD_TMP/wlr-layer-shell-unstable-v1-protocol.c"
gcc -O2 -c $(pkg-config --cflags wayland-client) \
  -I"$BUILD_TMP" \
  -o "$BUILD_TMP/ext-session-lock-v1-protocol.o" \
  "$BUILD_TMP/ext-session-lock-v1-protocol.c"
gcc -O2 -c $(pkg-config --cflags wayland-client) \
  -I"$BUILD_TMP" \
  -o "$BUILD_TMP/xdg-output-unstable-v1-protocol.o" \
  "$BUILD_TMP/xdg-output-unstable-v1-protocol.c"
gcc -O2 -c $(pkg-config --cflags wayland-client) \
  -I"$BUILD_TMP" \
  -o "$BUILD_TMP/xdg-decoration-unstable-v1-protocol.o" \
  "$BUILD_TMP/xdg-decoration-unstable-v1-protocol.c"

# The native browser: Wayland + Painter + CompositorBridge, driven by
# the `sevyn browser` CLI. genesis-presenter.cc links as its no-EGL
# stub (SEVYN_HAVE_EGL is NOT defined): the browser paints its chrome
# with the CPU Painter, and Chromium's content is a separate adopted
# surface, so the browser itself never needs EGL/GLES2. No Hermes, no
# Yoga, no Fabric — the link is a fraction of the RN host's.
# shellcheck disable=SC2086
g++ -O2 -std=c++17 -Wall -Wextra \
  -I"$HOST_DIR" -I"$BUILD_TMP" \
  $(pkg-config --cflags wayland-client freetype2 libpng) \
  -o "$OUT" \
  "$HOST_DIR/common.cc" "$HOST_DIR/painter.cc" \
  "$HOST_DIR/font-registry.cc" \
  "$HOST_DIR/genesis-presenter.cc" \
  "$HOST_DIR/compositor-bridge.cc" \
  "$HOST_DIR/wayland.cc" "$HOST_DIR/sevyn-browser.cc" \
  "$BUILD_TMP/xdg-shell-protocol.o" \
  "$BUILD_TMP/wlr-layer-shell-unstable-v1-protocol.o" \
  "$BUILD_TMP/ext-session-lock-v1-protocol.o" \
  "$BUILD_TMP/xdg-output-unstable-v1-protocol.o" \
  "$BUILD_TMP/xdg-decoration-unstable-v1-protocol.o" \
  $(pkg-config --libs wayland-client freetype2 libpng) -lpthread

echo "browser built: $OUT"
