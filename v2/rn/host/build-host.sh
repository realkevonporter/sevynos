#!/bin/sh
# SevynOS v2 — build the RN host binary (sevyn-rn-host).
#
# Shared by the shipping image build (v2/image/build-m13-image.sh) and
# the quality.yml host-compile gate, so the gate and the image can never
# drift apart. The `namespace` issue (PR #158) reached CI because the
# only compile gate for the host was the image build itself.
#
# Usage: build-host.sh <deps-dir> <protocols-dir> <out> [build-tmp] [fabric-dir]
#   deps-dir:      the build-deps.sh output dir (v2/rn/host/deps) —
#                  prefix/ has hermesc + libhermes.a + libyogacore.a,
#                  build/hermes/ has the rest of the Hermes archives,
#                  src/hermes-*/ has the Hermes source (public/ headers).
#   protocols-dir: dir with stable/xdg-shell/xdg-shell.xml and
#                  stable/presentation-time/presentation-time.xml —
#                  the image sysroot's /usr/share/wayland-protocols, or
#                  the system /usr/share/wayland-protocols.
#   out:           the binary to write (e.g. $BUILD_TMP/sevyn-rn-host).
#   build-tmp:     scratch dir for the generated protocols + objects
#                  (default: a fresh mktemp -d, removed on exit; a
#                  caller-provided dir is left alone).
#   fabric-dir:    the build-fabric.sh output dir (default
#                  v2/rn/host/fabric-build) — lib/libfabric.a is linked
#                  into the host (B1a). No Fabric symbol is referenced
#                  yet, so the archive contributes no objects until B1b;
#                  the link proves the wiring + that the archive resolves.
#
# Requirements: g++, gcc, pkg-config, wayland-scanner, and the -dev
# packages for wayland-client, wayland-cursor, freetype2, libpng, egl,
# glesv2, wayland-egl, icu-uc, icu-i18n.
set -eu

HOST_DIR="$(cd "$(dirname "$0")" && pwd)"
DEPS_DIR="${1:?usage: build-host.sh <deps-dir> <protocols-dir> <out> [build-tmp]}"
PROTOCOLS_DIR="${2:?usage: build-host.sh <deps-dir> <protocols-dir> <out> [build-tmp]}"
OUT="${3:?usage: build-host.sh <deps-dir> <protocols-dir> <out> [build-tmp]}"
if [ -n "${4:-}" ]; then
  BUILD_TMP="$4"
  mkdir -p "$BUILD_TMP"
else
  BUILD_TMP="$(mktemp -d)"
  trap 'rm -rf "$BUILD_TMP"' EXIT INT TERM
fi
# B1a: the Fabric static lib (build-fabric.sh output). Default is the
# build-fabric.sh default dir, so callers that already build fabric
# (quality.yml host-compile, the genesis/m13 image jobs) need no new
# argument. A caller that wants a different fabric dir passes it here.
FABRIC_DIR="${5:-$HOST_DIR/fabric-build}"

PREFIX="$DEPS_DIR/prefix"
HERMES_BUILD="$DEPS_DIR/build/hermes"
HERMES_SRC="$(ls -d "$DEPS_DIR"/src/hermes-*/)"
[ -x "$PREFIX/bin/hermesc" ] || { echo "error: $PREFIX/bin/hermesc missing (run build-deps.sh first)" >&2; exit 1; }
[ -f "$PREFIX/lib/libyogacore.a" ] || { echo "error: $PREFIX/lib/libyogacore.a missing (run build-deps.sh first)" >&2; exit 1; }
[ -f "$FABRIC_DIR/lib/libfabric.a" ] || { echo "error: $FABRIC_DIR/lib/libfabric.a missing (run build-fabric.sh first)" >&2; exit 1; }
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
wayland-scanner client-header \
  "$PROTOCOLS_DIR/stable/presentation-time/presentation-time.xml" \
  "$BUILD_TMP/presentation-time-client-protocol.h"
wayland-scanner private-code \
  "$PROTOCOLS_DIR/stable/presentation-time/presentation-time.xml" \
  "$BUILD_TMP/presentation-time-protocol.c"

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

# The RN host: Hermes embed + Yoga + Wayland + painter + status bridge.
# Hermes's public headers (HermesExport.h, RuntimeConfig.h) are NOT
# installed by cmake --install, so the source public/ dir is on the
# include path too. Link: every Hermes build archive (except the lean
# variants, which would duplicate libhermes's symbols) inside
# --start-group/--end-group so order does not matter, plus yogacore
# (the vendored Yoga, B1a) + libfabric.a (B1a — linked, no Fabric
# symbol referenced yet; B1b references it). The host has ONE Yoga:
# the deps yogacore and libfabric.a's yogacore are the same vendored
# source, so no duplicate/ODR hazard between them.
# ICU: Hermes's libhermesPlatformUnicode.a calls ICU (ucol_*/uloc_*/udat_*,
# verified in CI run 42333389196) — link icui18n/icuuc/icudata.
# libatomic: libfabric.a's ReactNativeFeatureFlagsAccessor uses 16-byte
# atomics (__atomic_load_16/__atomic_store_16); x86_64 needs -latomic
# for them (host-compile failed on #248's head without it).
# Sevyn Maps S1: MapLibre core (merged into libfabric.a) needs its
# system libs — libcurl (HTTP), libuv (run loop), sqlite3 (tile cache),
# libwebp (image decode). The exact set is the S0 spike's mbgl-render
# link line; this is the documented set. They come after libfabric.a
# so the core's undefined symbols resolve against them.
HERMES_LIBS="$(find "$HERMES_BUILD" -name '*.a' ! -name '*lean*' ! -path '*unittests*' ! -name '*Test*' | sort)"
# M12 Genesis: the GPU present path needs EGL + GLES2 + wayland-egl
# headers. Fail loudly without them — a silent CPU-only M12 image is
# not acceptable (the M12 check asserts the GPU path is live).
# wayland-egl.h ships with libwayland-dev (already required above).
if ! pkg-config --exists egl glesv2 wayland-egl; then
  echo "error: EGL dev packages missing (install libegl-dev libgles-dev)" >&2
  exit 1
fi
# aarch64 link: libfabric.a and Hermes libjsi.a both carry
# jsi.cpp.o (same facebook::jsi source, RN-vendored vs Hermes);
# the aarch64 linker extracts both and reports multiple
# definitions where x86_64 extracts one (ARM emulator guest CI,
# 2026-12-22). --allow-multiple-definition picks the first
# (Hermes) definition — one JSI at runtime either way. Scoped to
# aarch64 so the x86_64 link keeps its strict duplicate check.
EXTRA_LDFLAGS=""
if [ "$(uname -m)" = "aarch64" ]; then
  EXTRA_LDFLAGS="-Wl,--allow-multiple-definition"
fi
# shellcheck disable=SC2086
# SEVYN_HAVE_FABRIC=1: the host references the strong fabricLinkAnchor,
# forcing ld to extract sevyn-fabric.cc.o from libfabric.a (a weak
# reference to createFabricRuntime alone never triggers extraction).
# Inline image builds do not define it, so their hosts keep the weak
# symbols null as designed.
# SEVYN_HAVE_WEBP=1: the host's image-decode.h decodes WebP; the
# implementation TU lives in libfabric.a (sevyn_fabric target), so the
# host links it without compiling webpdec.h itself.
g++ -O2 -std=c++17 -Wall -Wextra -rdynamic -DSEVYN_HAVE_EGL=1 -DSEVYN_HAVE_FABRIC=1 -DSEVYN_HAVE_WEBP=1 \
  -I"$HOST_DIR" -I"$BUILD_TMP" \
  -I"$PREFIX/include" -I"$HERMES_SRC/public" \
  $(pkg-config --cflags wayland-client wayland-cursor freetype2 libpng egl glesv2 wayland-egl) \
  -o "$OUT" \
  "$HOST_DIR/common.cc" "$HOST_DIR/painter.cc" \
  "$HOST_DIR/font-registry.cc" \
  "$HOST_DIR/genesis-presenter.cc" \
  "$HOST_DIR/compositor-bridge.cc" "$HOST_DIR/runtime-control.cc" \
  "$HOST_DIR/wayland.cc" "$HOST_DIR/status.cc" \
  "$HOST_DIR/appclient.cc" \
  "$HOST_DIR/audiod-client.cc" \
  "$HOST_DIR/comms-client.cc" \
  "$HOST_DIR/sevyn-websocket.cc" \
  "$HOST_DIR/videod-client.cc" \
  "$HOST_DIR/camd-client.cc" \
  "$HOST_DIR/gamepad-client.cc" \
  "$HOST_DIR/yoga-bridge.cc" "$HOST_DIR/sevyn-rn-host.cc" \
  "$BUILD_TMP/xdg-shell-protocol.o" \
  "$BUILD_TMP/wlr-layer-shell-unstable-v1-protocol.o" \
  "$BUILD_TMP/ext-session-lock-v1-protocol.o" \
  "$BUILD_TMP/xdg-output-unstable-v1-protocol.o" \
  "$BUILD_TMP/xdg-decoration-unstable-v1-protocol.o" \
  $EXTRA_LDFLAGS -Wl,--start-group $HERMES_LIBS "$PREFIX/lib/libyogacore.a" "$FABRIC_DIR/lib/libfabric.a" -Wl,--end-group \
  $(pkg-config --libs wayland-client wayland-cursor freetype2 libpng egl glesv2 wayland-egl) $(pkg-config --libs icu-uc icu-i18n) $(pkg-config --libs libcurl libuv sqlite3 libwebp zlib libjpeg) -lpthread -ldl -latomic -lssl -lcrypto

echo "host built: $OUT"
