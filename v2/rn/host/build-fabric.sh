#!/bin/sh
# SevynOS v2 B0/W1 — build the Fabric static lib (React Native 0.88.1).
#
# Builds, from the vendored react-native 0.88.1 package plus pinned
# third-party sources (folly, glog, double-conversion, fmt, boost,
# fast_float — the versions RN 0.88.1 pins in gradle/libs.versions.toml)
# plus the generated FBReactNativeSpec from the published npm
# react-native 0.88.1 tarball (the codeload tree ships the JS specs,
# not the generated C++; the npm tarball is the canonical generated
# output for this exact version, sha256-pinned below):
#   libfabric.a — the Fabric renderer core + components + Yoga + JSI +
#                 the third-party libs, as ONE archive
# into SEVYN_V2_FABRIC_DIR (default v2/rn/host/fabric-build).
#
# Layout:
#   $FABRIC_DIR/
#     src/                fetched tarballs (verified by sha256)
#     third-party/        prepared third-party sources (Gradle prepare
#                         layout: folly/, glog/, double-conversion/,
#                         fmt/, fast_float/, boost/)
#     codegen/            extracted FBReactNativeSpec (react/renderer/
#                         components/FBReactNativeSpec/ — the generated
#                         EventEmitters/Props/ShadowNodes/States/
#                         ComponentDescriptors for the core components)
#     build/              CMake build dir (per-target .a files live here)
#     lib/libfabric.a     the merged deliverable
#     .sevyn-fabric       marker with the pinned versions + sevyn-sources
#                         hash; the script is idempotent — a matching
#                         marker skips the whole build (this is what CI
#                         caches).
#
# This builds the lib ONLY. It is NOT linked into sevyn-rn-host here —
# that is B1. The gate is that every target compiles on the Linux host
# (see v2/rn/host/fabric/CMakeLists.txt for the Android-only exclusions
# and stubs).
#
# Requirements: curl, sha256sum, cmake >= 3.21, ninja or make, g++,
# python3 (glog's build uses it). Do NOT run this in the memory-tight
# sandbox for a full build without watching RSS — the Fabric closure
# is ~70 targets; CI is the gate.
set -eu

HOST_DIR="$(cd "$(dirname "$0")" && pwd)"
# HOST_DIR is v2/rn/host; ROOT is v2/rn.
ROOT="$(cd "$HOST_DIR/.." && pwd)"
VENDOR_DIR="$ROOT/vendor/react-native-0.88"
FABRIC_DIR="${SEVYN_V2_FABRIC_DIR:-$HOST_DIR/fabric-build}"
SRC_DIR="$FABRIC_DIR/src"
TP_DIR="$FABRIC_DIR/third-party"
CODEGEN_DIR="$FABRIC_DIR/codegen"
BUILD_DIR="$FABRIC_DIR/build"
LIB_DIR="$FABRIC_DIR/lib"
MARKER="$FABRIC_DIR/.sevyn-fabric"

RN_VERSION="0.88.1"
FOLLY_VERSION="2024.11.18.00"
FOLLY_SHA256="b2c6879ba8ba625218d1ab9eefcc1611a9003d05bc2cb1a38f3bae21892e5167"
FOLLY_URL="https://github.com/facebook/folly/archive/v${FOLLY_VERSION}.tar.gz"
GLOG_VERSION="0.3.5"
GLOG_SHA256="7580e408a2c0b5a89ca214739978ce6ff480b5e7d8d7698a2aa92fadc484d1e0"
GLOG_URL="https://github.com/google/glog/archive/v${GLOG_VERSION}.tar.gz"
DC_VERSION="1.1.6"
DC_SHA256="6b850acd8e88515764472c52973277744a945f9a769a93968efc42efef64d67a"
DC_URL="https://github.com/google/double-conversion/archive/v${DC_VERSION}.tar.gz"
FMT_VERSION="12.1.0"
FMT_SHA256="ea7de4299689e12b6dddd392f9896f08fb0777ac7168897a244a6d6085043fea"
FMT_URL="https://github.com/fmtlib/fmt/archive/${FMT_VERSION}.tar.gz"
BOOST_VERSION="1_83_0"
BOOST_SHA256="c0685b68dd44cc46574cce86c4e17c0f611b15e195be9848dfd0769a0a207628"
BOOST_URL="https://archives.boost.io/release/1.83.0/source/boost_${BOOST_VERSION}.tar.gz"
FF_VERSION="8.0.0"
FF_SHA256="f312f2dc34c61e665f4b132c0307d6f70ad9420185fa831911bc24408acf625d"
FF_URL="https://github.com/fastfloat/fast_float/archive/v${FF_VERSION}.tar.gz"
# Generated FBReactNativeSpec: the published npm tarball for this exact
# version (immutable once published). Only the FBReactNativeSpec dir is
# extracted (below); the rest of the npm package is not used.
NPM_SHA256="092228927de1b20001001f3bf1f494bd4bac5fff60da83f796655dc7b784489a"
NPM_URL="https://registry.npmjs.org/react-native/-/react-native-${RN_VERSION}.tgz"

# MapLibre Native (Sevyn Maps S1): the native map SDK, fetched by git
# (not a tarball — the submodule list is long and version-coupled, and
# `clone --recurse-submodules` is what upstream documents and the S0
# spike uses). Pin: main HEAD c7a04219 (2026-12-10), confirmed by the
# S0 spike's GO in rn-rebuild/S0-RESULT.md (2026-12-10 ~23:28 EST) —
# the spike built mbgl-render 498/498 at exactly this commit and
# rendered real Liberty frames from surfaceless EGL.
MAPLIBRE_VERSION="c7a04219e7f3466fa2e8c7537f47974c446a4d75"
MAPLIBRE_URL="https://github.com/maplibre/maplibre-native.git"
MAPLIBRE_DIR="$FABRIC_DIR/maplibre-native"
# The preset's own build dir (docs: `cmake --build build-linux-opengl`).
# It lives under $FABRIC_DIR so the CI caches capture it. Do NOT pass
# -B to the preset — the spike configures with the preset's default dir.
MAPLIBRE_BUILD_DIR="$MAPLIBRE_DIR/build-linux-opengl"

# The SevynOS Fabric sources (v2/rn/host/fabric/sevyn-*.cc/.h) are
# compiled into libfabric.a by the sevyn_fabric CMake target. Their
# content is part of the marker: a change to any of them must rebuild
# the lib. Without this, CI would silently link a stale archive —
# the cache key in quality.yml / v2-fabric.yml hashes only
# build-fabric.sh + CMakeLists.txt, not these sources, and the marker
# below would still match on the pinned versions alone. (Found when
# the sevyn-fabric.h jsi-namespace fix would otherwise never reach
# the linked lib: the host compiles against the new header while
# libfabric.a still defines the old createFabricRuntime symbol.)
SEVYN_FABRIC_HASH="$(sha256sum "$HOST_DIR"/fabric/sevyn-*.cc "$HOST_DIR"/fabric/sevyn-*.h | sha256sum | awk '{print $1}')"

# The script itself is part of the marker: a change to the merge glob
# or any other step must rebuild the lib, not silently reuse a stale
# archive from an older script (found when the MapLibre glob grew
# from 6 to 8 archives and the marker still matched).
SCRIPT_HASH="$(sha256sum "$0" | awk '{print $1}')"

# Host arch is part of the marker: a cache restored from another
# arch (arm64 emulator cache matching the old shared restore-key
# prefix, Public build 51170621818) must never be linked into this
# arch's image. Wrong-arch build dirs are dropped below.
HOST_ARCH="$(uname -m)"
MARKER_CONTENT="arch=${HOST_ARCH} rn=${RN_VERSION} folly=${FOLLY_VERSION} glog=${GLOG_VERSION} dc=${DC_VERSION} fmt=${FMT_VERSION} boost=${BOOST_VERSION} ff=${FF_VERSION} sevyn=${SEVYN_FABRIC_HASH} maplibre=${MAPLIBRE_VERSION} script=${SCRIPT_HASH}"

[ -d "$VENDOR_DIR/ReactCommon" ] || {
  echo "error: vendored react-native not found at $VENDOR_DIR" >&2
  exit 1
}

# Wrong-arch (or pre-arch-stamp) cached tree: drop the compiled
# build dirs so no foreign-arch object can be reused; fetched
# sources/third-party/codegen are arch-neutral and kept.
if [ -f "$MARKER" ] && ! grep -q "arch=${HOST_ARCH} " "$MARKER"; then
  echo "dropping wrong-arch fabric build dirs (marker: $(cat "$MARKER"))"
  rm -rf "$BUILD_DIR" "$MAPLIBRE_BUILD_DIR" "$LIB_DIR"
fi

if [ -f "$MARKER" ] && [ "$(cat "$MARKER")" = "$MARKER_CONTENT" ] \
   && [ -f "$LIB_DIR/libfabric.a" ]; then
  echo "fabric up to date ($MARKER_CONTENT) — skipping build"
  exit 0
fi

for tool in curl sha256sum cmake g++ python3 git ninja; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "error: $tool not found" >&2
    exit 1
  }
done
CMAKE_VERSION="$(cmake --version | head -n 1 | awk '{print $3}')"
CMAKE_MAJOR="$(echo "$CMAKE_VERSION" | cut -d. -f1)"
CMAKE_MINOR="$(echo "$CMAKE_VERSION" | cut -d. -f2)"
if [ "$CMAKE_MAJOR" -lt 3 ] || { [ "$CMAKE_MAJOR" -eq 3 ] && [ "$CMAKE_MINOR" -lt 21 ]; }; then
  echo "error: cmake >= 3.21 required (have $CMAKE_VERSION)" >&2
  exit 1
fi

mkdir -p "$SRC_DIR" "$TP_DIR" "$LIB_DIR"

# --- fetch + verify -------------------------------------------------------
fetch() {
  url="$1"; sha="$2"; dest="$3"
  if [ -f "$dest" ]; then
    echo "reusing $(basename "$dest")"
  else
    echo "fetching $url"
    curl -fsSL -o "$dest" "$url"
  fi
  echo "$sha  $dest" | sha256sum -c - || {
    echo "error: sha256 mismatch for $dest" >&2
    rm -f "$dest"
    exit 1
  }
}

fetch "$FOLLY_URL" "$FOLLY_SHA256" "$SRC_DIR/folly-${FOLLY_VERSION}.tar.gz"
fetch "$GLOG_URL" "$GLOG_SHA256" "$SRC_DIR/glog-${GLOG_VERSION}.tar.gz"
fetch "$DC_URL" "$DC_SHA256" "$SRC_DIR/double-conversion-${DC_VERSION}.tar.gz"
fetch "$FMT_URL" "$FMT_SHA256" "$SRC_DIR/fmt-${FMT_VERSION}.tar.gz"
fetch "$BOOST_URL" "$BOOST_SHA256" "$SRC_DIR/boost_${BOOST_VERSION}.tar.gz"
fetch "$FF_URL" "$FF_SHA256" "$SRC_DIR/fast_float-${FF_VERSION}.tar.gz"
fetch "$NPM_URL" "$NPM_SHA256" "$SRC_DIR/react-native-${RN_VERSION}.tgz"

# --- MapLibre Native fetch (Sevyn Maps S1) ---------------------------------
# Clone by git (see the pin block above for why not a tarball). The
# checkout must be exactly the pinned commit; a cached tree from an
# older pin is fetched forward to the pin instead of failing, so a pin
# change never needs a manual cache clear.
if [ ! -d "$MAPLIBRE_DIR/.git" ]; then
  echo "cloning maplibre-native $MAPLIBRE_VERSION"
  git clone --recurse-submodules "$MAPLIBRE_URL" "$MAPLIBRE_DIR"
fi
MAPLIBRE_HEAD="$(git -C "$MAPLIBRE_DIR" rev-parse HEAD)"
if [ "$MAPLIBRE_HEAD" != "$MAPLIBRE_VERSION" ]; then
  echo "maplibre-native at $MAPLIBRE_HEAD, checking out pinned $MAPLIBRE_VERSION"
  git -C "$MAPLIBRE_DIR" fetch --depth 1 origin "$MAPLIBRE_VERSION" \
    || git -C "$MAPLIBRE_DIR" fetch origin
  git -C "$MAPLIBRE_DIR" checkout "$MAPLIBRE_VERSION"
  git -C "$MAPLIBRE_DIR" submodule update --init --recursive
  MAPLIBRE_HEAD="$(git -C "$MAPLIBRE_DIR" rev-parse HEAD)"
fi
[ "$MAPLIBRE_HEAD" = "$MAPLIBRE_VERSION" ] || {
  echo "error: maplibre-native HEAD $MAPLIBRE_HEAD != pinned $MAPLIBRE_VERSION" >&2
  exit 1
}

# --- prepare third-party layouts (Gradle prepare-task layout) --------------
# folly: sources only — the wrapper CMakeLists defines folly_runtime
# itself (Linux flags; the vendored CMakeLists hardcodes the NDK libc++
# flag). Verify the wrapper's source list still matches the vendored
# CMakeLists at this pin; a drift means the pin moved and the wrapper
# needs the same update.
FOLLY_TP="$TP_DIR/folly"
if [ ! -d "$FOLLY_TP/folly" ]; then
  mkdir -p "$FOLLY_TP"
  tar -xzf "$SRC_DIR/folly-${FOLLY_VERSION}.tar.gz" -C "$FOLLY_TP" \
    --strip-components=1 "folly-${FOLLY_VERSION}/folly"
fi
VENDORED_FOLLY="$VENDOR_DIR/ReactAndroid/src/main/jni/third-party/folly/CMakeLists.txt"
for src in $(sed -n '/SET(folly_runtime_SRC/,/)/p' "$VENDORED_FOLLY" \
    | grep -o 'folly/[^ "]*\.cpp'); do
  grep -q "  $src$" "$HOST_DIR/fabric/CMakeLists.txt" || {
    echo "error: wrapper folly list drifted — $src is in the vendored folly CMakeLists but not in fabric/CMakeLists.txt" >&2
    exit 1
  }
done
# And the reverse: every folly source in the wrapper must exist on disk.
for src in $(grep '^  folly/[^ ]*\.cpp$' "$HOST_DIR/fabric/CMakeLists.txt" | sed 's/^  //'); do
  [ -f "$FOLLY_TP/$src" ] || {
    echo "error: wrapper lists $src but it is not in the folly tarball" >&2
    exit 1
  }
done

# glog: extracted source; upstream glog CMake generates config.h +
# exported headers (the vendored CMakeLists needs a pre-generated
# exported/ dir + an Android config.h — wrong on a 64-bit host).
GLOG_TP="$TP_DIR/glog"
if [ ! -d "$GLOG_TP/glog-${GLOG_VERSION}" ]; then
  mkdir -p "$GLOG_TP"
  tar -xzf "$SRC_DIR/glog-${GLOG_VERSION}.tar.gz" -C "$GLOG_TP"
fi

# double-conversion: vendored CMakeLists expects double-conversion/*.cc.
DC_TP="$TP_DIR/double-conversion"
if [ ! -d "$DC_TP/double-conversion" ]; then
  mkdir -p "$DC_TP/double-conversion"
  tar -xzf "$SRC_DIR/double-conversion-${DC_VERSION}.tar.gz" \
    -C "$DC_TP/double-conversion" --strip-components=2 \
    "double-conversion-${DC_VERSION}/src"
  cp "$VENDOR_DIR/ReactAndroid/src/main/jni/third-party/double-conversion/CMakeLists.txt" "$DC_TP/CMakeLists.txt"
fi

# fmt: vendored CMakeLists expects src/format.cc + include/.
FMT_TP="$TP_DIR/fmt"
if [ ! -d "$FMT_TP/src" ]; then
  mkdir -p "$FMT_TP"
  tar -xzf "$SRC_DIR/fmt-${FMT_VERSION}.tar.gz" -C "$FMT_TP" \
    --strip-components=1 "fmt-${FMT_VERSION}/src" "fmt-${FMT_VERSION}/include"
  cp "$VENDOR_DIR/ReactAndroid/src/main/jni/third-party/fmt/CMakeLists.txt" "$FMT_TP/CMakeLists.txt"
fi

# fast_float: vendored CMakeLists expects include/.
FF_TP="$TP_DIR/fast_float"
if [ ! -d "$FF_TP/include" ]; then
  mkdir -p "$FF_TP"
  tar -xzf "$SRC_DIR/fast_float-${FF_VERSION}.tar.gz" -C "$FF_TP" \
    --strip-components=1 "fast_float-${FF_VERSION}/include"
  cp "$VENDOR_DIR/ReactAndroid/src/main/jni/third-party/fast_float/CMakeLists.txt" "$FF_TP/CMakeLists.txt"
fi

# boost: vendored CMakeLists expects boost_1_83_0/boost/ headers +
# asm/<abi>/*.S (copied from the vendor tree — the RN repo ships the
# asm files because the boost release does not include them standalone
# in the headers dir... they are part of the release; the copy keeps
# the vendored layout).
BOOST_TP="$TP_DIR/boost"
if [ ! -d "$BOOST_TP/boost_${BOOST_VERSION}/boost" ]; then
  mkdir -p "$BOOST_TP"
  tar -xzf "$SRC_DIR/boost_${BOOST_VERSION}.tar.gz" -C "$BOOST_TP" \
    "boost_${BOOST_VERSION}/boost"
  cp -r "$VENDOR_DIR/ReactAndroid/src/main/jni/third-party/boost/asm" "$BOOST_TP/asm"
  cp "$VENDOR_DIR/ReactAndroid/src/main/jni/third-party/boost/CMakeLists.txt" "$BOOST_TP/CMakeLists.txt"
fi

# --- prepare the generated FBReactNativeSpec (codegen) --------------------
# The codeload vendor tree ships the JS specs, not the generated C++.
# Extract just the FBReactNativeSpec dir from the pinned npm tarball
# (its top dir is `package/`; strip package/React/FBReactNativeSpec so
# the layout is react/renderer/components/FBReactNativeSpec/...).
# Also extract FBReactNativeSpecJSI.h (the generated TurboModule specs,
# included as <FBReactNativeSpec/FBReactNativeSpecJSI.h> by animated +
# nativemodule headers; strip package/React so it lands at
# FBReactNativeSpec/FBReactNativeSpecJSI.h). The sibling
# FBReactNativeSpec.h is ObjC-only (iOS sample) and is not extracted.
if [ ! -f "$CODEGEN_DIR/react/renderer/components/FBReactNativeSpec/EventEmitters.h" ]; then
  mkdir -p "$CODEGEN_DIR"
  tar -xzf "$SRC_DIR/react-native-${RN_VERSION}.tgz" -C "$CODEGEN_DIR" \
    --strip-components=3 \
    "package/React/FBReactNativeSpec/react/renderer/components/FBReactNativeSpec"
fi
if [ ! -f "$CODEGEN_DIR/FBReactNativeSpec/FBReactNativeSpecJSI.h" ]; then
  mkdir -p "$CODEGEN_DIR"
  tar -xzf "$SRC_DIR/react-native-${RN_VERSION}.tgz" -C "$CODEGEN_DIR" \
    --strip-components=2 \
    "package/React/FBReactNativeSpec/FBReactNativeSpecJSI.h"
fi
for f in EventEmitters Props ShadowNodes States ComponentDescriptors; do
  [ -f "$CODEGEN_DIR/react/renderer/components/FBReactNativeSpec/$f.h" ] || {
    echo "error: FBReactNativeSpec/$f.h missing after extract" >&2
    exit 1
  }
done
for f in EventEmitters ShadowNodes States ComponentDescriptors; do
  [ -f "$CODEGEN_DIR/react/renderer/components/FBReactNativeSpec/$f.cpp" ] || {
    echo "error: FBReactNativeSpec/$f.cpp missing after extract" >&2
    exit 1
  }
done
# Props.cpp is renamed below (FBReactNativeSpecProps.cpp) — accept
# either name here; the rename step makes it the latter.
[ -f "$CODEGEN_DIR/react/renderer/components/FBReactNativeSpec/Props.cpp" ] ||
[ -f "$CODEGEN_DIR/react/renderer/components/FBReactNativeSpec/FBReactNativeSpecProps.cpp" ] || {
  echo "error: FBReactNativeSpec/Props.cpp missing after extract" >&2
  exit 1
}
[ -f "$CODEGEN_DIR/FBReactNativeSpec/FBReactNativeSpecJSI.h" ] || {
  echo "error: FBReactNativeSpec/FBReactNativeSpecJSI.h missing after extract" >&2
  exit 1
}
# Rename the codegen Props.cpp: react_renderer_core also has a
# Props.cpp, and both objects land in libreact_codegen_rncore.a (the
# codegen target links the core OBJECT lib). `ar` archive members are
# basenames, so the two Props.cpp.o members collide — `ar x` would
# silently keep only one and the codegen Props symbols (e.g.
# ModalHostViewProps) would be dropped from libfabric.a. The rename
# is safe: the file includes its headers by path, not by its own
# filename. (Only Props collides; the other four codegen basenames
# are unique across the closure — the merge step's within-archive
# check below guards against a future one.)
if [ -f "$CODEGEN_DIR/react/renderer/components/FBReactNativeSpec/Props.cpp" ]; then
  mv "$CODEGEN_DIR/react/renderer/components/FBReactNativeSpec/Props.cpp" \
     "$CODEGEN_DIR/react/renderer/components/FBReactNativeSpec/FBReactNativeSpecProps.cpp"
fi

# Host ABI for the boost asm sources (vendored dir names are Android
# ABI names: x86_64, arm64-v8a, x86).
case "$(uname -m)" in
  x86_64) ABI="x86_64" ;;
  aarch64|arm64) ABI="arm64-v8a" ;;
  i386|i686) ABI="x86" ;;
  *) echo "error: unsupported host arch $(uname -m) for the boost asm sources" >&2; exit 1 ;;
esac

# Parallelism: leave one core free.
if command -v nproc >/dev/null 2>&1; then
  JOBS="$(nproc)"
else
  JOBS="2"
fi
[ "$JOBS" -gt 1 ] && JOBS=$((JOBS - 1))
[ "$JOBS" -lt 1 ] && JOBS=1
echo "building with $JOBS parallel jobs"

# --- configure + build ------------------------------------------------------
# A CMake build dir whose CMakeCache.txt was generated for a different
# source dir or a different absolute path cannot be reconfigured — CMake
# dies with "the source … does not match the source used to generate
# cache". That is exactly what a CI cache restore delivers after a pin
# change or across runners (different $GITHUB_WORKSPACE path — the
# fabric cache is shared between the GitHub-hosted host-compile job
# and the self-hosted image jobs, so a restored build dir can carry a
# CMakeCache.txt created under /home/runner/actions-runner-N/_work
# while this job runs under /home/runner/work). The marker check above
# already skipped the up-to-date case, so reaching here means a
# rebuild — drop a build dir whose cache is stale for this source/path
# instead of dying at configure. A matching cache is kept, so an
# interrupted build still resumes incrementally.
drop_stale_build_dir() {
  _src="$1"; _build="$2"
  if [ -f "$_build/CMakeCache.txt" ]; then
    # || true: a corrupt/partial cache missing these lines must yield
    # empty values (mismatch -> dir dropped below), never kill the
    # script under set -e if pipefail is ever added.
    _cached_src="$(grep '^CMAKE_HOME_DIRECTORY:' "$_build/CMakeCache.txt" | sed 's/^[^=]*=//' || true)"
    _cached_dir="$(grep '^CMAKE_CACHEFILE_DIR:' "$_build/CMakeCache.txt" | sed 's/^[^=]*=//' || true)"
    if [ "$_cached_src" != "$_src" ] || [ "$_cached_dir" != "$_build" ]; then
      echo "dropping stale build dir $_build (cached source $_cached_src, dir $_cached_dir)"
      rm -rf "$_build"
    fi
  fi
}

# Force the fabric target to re-archive from its OBJECT inputs: the
# merge below extracts $FABRIC_A as an input, so a stale archive from
# an earlier (e.g. pre-fix) run would carry its objects forward.
rm -f "$BUILD_DIR/libfabric.a"
drop_stale_build_dir "$HOST_DIR/fabric" "$BUILD_DIR"
cmake -S "$HOST_DIR/fabric" -B "$BUILD_DIR" \
  -DCMAKE_BUILD_TYPE=Release \
  -DBUILD_SHARED_LIBS=OFF \
  -DREACT_NATIVE_DIR="$VENDOR_DIR" \
  -DTHIRD_PARTY_DIR="$TP_DIR" \
  -DCODEGEN_DIR="$CODEGEN_DIR" \
  -DMAPLIBRE_DIR="$MAPLIBRE_DIR" \
  -DANDROID_ABI="$ABI"
cmake --build "$BUILD_DIR" --target fabric sevyn_fabric --parallel "$JOBS"

# --- MapLibre Native build (Sevyn Maps S1) ----------------------------------
# The SDK builds with its own CMake (linux-opengl preset), external to
# the Fabric CMake — MapLibre's CMake sets global options that could
# fight the Fabric build. Only the core target is built here (mbgl-core);
# mbgl-render and the tests are the S0 spike's, not the image's. The
# build dir is under $FABRIC_DIR so the CI caches capture it.
# Compiler: system GCC first (the S0 spike decides; clang only if GCC
# fails). -D cache variables, not CC/CXX env — the preset may pin its
# own compilers, and env does not override preset cache variables.
# Invocation shape is the spike's proven one (cd into the source, plain
# --preset, no -S/-B overrides).
# A CI cache restored on a different runner carries a CMakeCache.txt
# whose source dir is that runner's absolute path; the preset configure
# then refuses ("does not match the source ... used to generate
# cache"). Drop a stale build dir and configure fresh.
if [ -f "$MAPLIBRE_BUILD_DIR/CMakeCache.txt" ] && \
   ! grep -qx "CMAKE_HOME_DIRECTORY:INTERNAL=$MAPLIBRE_DIR" \
       "$MAPLIBRE_BUILD_DIR/CMakeCache.txt"; then
  echo "maplibre build dir is from another path; reconfiguring fresh"
  rm -rf "$MAPLIBRE_BUILD_DIR"
fi
# Same stale-cache guard as the Fabric build dir above: the MapLibre
# build dir lives under $FABRIC_DIR, so the CI caches capture and
# restore it across runner types (GitHub-hosted /home/runner/work vs
# self-hosted actions-runner-N/_work). A restored CMakeCache.txt from
# the other path makes the preset configure die with "the source ...
# does not match the source used to generate cache" (the #495 mode).
drop_stale_build_dir "$MAPLIBRE_DIR" "$MAPLIBRE_BUILD_DIR"
(cd "$MAPLIBRE_DIR" && \
  cmake --preset linux-opengl \
    -DCMAKE_C_COMPILER=gcc -DCMAKE_CXX_COMPILER=g++)
cmake --build "$MAPLIBRE_BUILD_DIR" --target mbgl-core --parallel "$JOBS"

# --- verify + merge into a single libfabric.a ------------------------------
# The `fabric` target already archives every OBJECT target. The STATIC
# targets (yogacore, rrc_scrollview, scheduler, animations, jsi, glog,
# double-conversion, fmt, boost, ...) produce their own .a files; merge
# their objects into libfabric.a.
# Dedupe by basename: a STATIC target that links an OBJECT target
# absorbs that target's objects into its .a (e.g. scheduler, animations
# and viewtransition all embed react_renderer_mounting's
# updateMountedFlag.cpp.o), so identical duplicates are expected.
# Keep one copy of each basename; fail loudly if two copies with the
# same basename DIFFER (that would be two different TUs sharing a
# basename — a real conflict the merge must not silently resolve).
FABRIC_A="$BUILD_DIR/libfabric.a"
[ -f "$FABRIC_A" ] || { echo "error: $FABRIC_A missing after build" >&2; exit 1; }
MERGE_TMP="$(mktemp -d)"
trap 'rm -rf "$MERGE_TMP"' EXIT INT TERM
# Every archive in the build dir (the fabric archive itself + every
# STATIC target's .a), except *lean* variants and anything under a
# CMakeFiles dir (Yoga's CMake LTO check leaves dummy libfoo.a
# archives there — they are not target outputs and must never be
# merged in; the C and C++ ones even conflict on foo.c.o/foo.cpp.o).
ALL_LIBS="$(find "$BUILD_DIR" -name '*.a' ! -name '*lean*' ! -path '*/CMakeFiles/*' | sort)"
[ -n "$ALL_LIBS" ] || { echo "error: no static libs found in $BUILD_DIR" >&2; exit 1; }
# MapLibre core (Sevyn Maps S1): the core archive built above, merged
# into libfabric.a alongside the Fabric targets — plus the vendored
# sibling archives the core needs at link time, verified from the
# core archive's undefined symbols: 26 hb_* (harfbuzz),
# CSSColorParser::parse (csscolorparser). nunicode and
# parsedate are merged too (small, same closure — the link decides
# whether they are pulled). The tile-spec archives (libmlt-cpp.a,
# libfastpfor-lib.a) are merged too: the core references
# mlt::Decoder/Feature/Layer (maplibre-tile-spec), which in turn
# uses FastPFor. libmbgl-vendor-sqlite.a is deliberately
# NOT merged: the system libsqlite3 (already in the host link line)
# provides the same sqlite3_* symbols, and merging the vendored copy
# would put two sqlite builds in the host binary.
# libmbgl-freetype.a is deliberately NOT merged either (2026-12-16,
# Kevon: colour emoji never render on device, monochrome DejaVu /
# .notdef fallback everywhere): the host painter links the SYSTEM
# libfreetype (build-host.sh / build-m9-image.sh pkg-config freetype2,
# PNG-enabled, so CBDT colour emoji decode), but merging MapLibre's
# vendored FreeType put a second FreeType build in libfabric.a ahead
# of the shared lib on the link line — the painter's FT_* calls (and
# MapLibre's 9 FT_*) resolved to the vendored build, whose config is
# MapLibre's (brotli/zlib off, PNG only if its cmake happened to find
# it), and CBDT glyph loads failed into the never-blank fallback.
# The painter tests link only the system FreeType, so they passed
# while the device rendered mono. One FreeType per binary: MapLibre's
# FT_* resolve against the system libfreetype already in every host
# link line (the sqlite precedent above). The verify step below
# fails the build if any FT_* symbol is ever DEFINED in libfabric.a
# again.
MAPLIBRE_LIBS="$(find "$MAPLIBRE_BUILD_DIR" \( -name 'libmbgl-core.a' -o -name 'libmbgl-harfbuzz.a' -o -name 'libmbgl-vendor-csscolorparser.a' -o -name 'libmbgl-vendor-nunicode.a' -o -name 'libmbgl-vendor-parsedate.a' -o -name 'libmlt-cpp.a' -o -name 'libfastpfor-lib.a' \) ! -path '*/CMakeFiles/*' | sort)"
[ "$(printf '%s\n' "$MAPLIBRE_LIBS" | wc -l)" -eq 7 ] || {
  echo "error: expected 7 MapLibre archives, found: $MAPLIBRE_LIBS" >&2
  exit 1
}
ALL_LIBS="$(printf '%s\n%s\n' "$ALL_LIBS" "$MAPLIBRE_LIBS" | sort)"
echo "merging static archives into libfabric.a:"
echo "$ALL_LIBS"
# Within-archive duplicates: `ar` allows duplicate member names in one
# archive, and `ar x` silently keeps only one of them — so a basename
# collision inside a single archive would drop objects without the
# cross-archive dedupe below ever seeing both copies. libmbgl-core.a
# has 20 such collisions (same TU basename in different source dirs,
# e.g. src/mln/gfx/attribute.cpp vs src/mln/gl/attribute.cpp) — all
# different objects, so dedupe-by-basename cannot resolve them.
# Partial-link the offending archive into a single relocatable object
# with `ld -r --whole-archive` (its objects link together cleanly —
# the S0 spike built mbgl-render from them, and a trial `ld -r` of the
# archive exited 0), then merge that one object. The member name in
# the final archive is unique, and no object is dropped.
# Tradeoff, recorded for S3/S4: the linker pulls this member wholesale
# once any mln symbol is referenced (no per-object granularity for the
# core); MapLibre's core is highly interdependent, so most of it would
# be pulled anyway. (The old guard failed loudly here instead; the
# codegen Props.cpp.o vs core Props.cpp.o collision it once caught is
# still caught by the cross-archive dedupe below.)
i=0
for a in $ALL_LIBS; do
  i=$((i + 1))
  mkdir -p "$MERGE_TMP/$i"
  DUPES="$(ar t "$a" | sort | uniq -d)"
  if [ -n "$DUPES" ]; then
    echo "note: $a has duplicate object basenames — partial-linking with ld -r:"
    printf '%s\n' "$DUPES" | tr '\n' ' '
    echo
    ld -r -o "$MERGE_TMP/$i/$(basename "$a" .a).o" --whole-archive "$a" || {
      echo "error: ld -r failed on $a" >&2
      exit 1
    }
  else
    (cd "$MERGE_TMP/$i" && ar x "$a")
  fi
done
DEDUP_DIR="$MERGE_TMP/dedup"
mkdir -p "$DEDUP_DIR"
CONFLICT=0
find "$MERGE_TMP" -name '*.o' > "$MERGE_TMP/list.txt"
while IFS= read -r obj; do
  base="$(basename "$obj")"
  sha="$(sha256sum "$obj" | awk '{print $1}')"
  if [ -f "$DEDUP_DIR/$base.sha" ]; then
    if [ "$(cat "$DEDUP_DIR/$base.sha")" != "$sha" ]; then
      echo "error: conflicting object $base — same basename, different content ($obj)" >&2
      CONFLICT=1
    fi
  else
    echo "$sha" > "$DEDUP_DIR/$base.sha"
    cp "$obj" "$DEDUP_DIR/$base"
  fi
done < "$MERGE_TMP/list.txt"
[ "$CONFLICT" -eq 0 ] || exit 1
# Re-archive fresh from the deduped set (unique basenames, so no member
# is ever silently replaced).
rm -f "$FABRIC_A"
find "$DEDUP_DIR" -name '*.o' -print0 | xargs -0 ar rcs "$FABRIC_A"
ranlib "$FABRIC_A"

# --- verify the deliverable -------------------------------------------------
OBJ_COUNT="$(ar t "$FABRIC_A" | wc -l)"
echo "libfabric.a objects: $OBJ_COUNT"
[ "$OBJ_COUNT" -gt 100 ] || { echo "error: too few objects in libfabric.a — build incomplete?" >&2; exit 1; }
# A known Fabric symbol must be present (ShadowNode vtable), plus Yoga
# (YGNodeNew) and JSI (jsi::Value) — proving the three layers landed.
# mln::Map is the MapLibre core (Sevyn Maps S1): the Map class, proving
# the core archive merged in. Namespace is `mln`, not `mbgl` — the
# mbgl -> mln rename landed 2026-08-14 (PR #4487) and the S1 pin is
# Dec 2026, post-rename.
# One FreeType per binary (see the merge comment above): libfabric.a
# must not DEFINE any FT_* symbol — the host's system libfreetype
# provides them. A defined FT_* here means a vendored FreeType crept
# back into the merge and will interpose the painter's calls.
if nm "$FABRIC_A" 2>/dev/null | grep -qE ' [Tt] FT_'; then
  echo "error: libfabric.a defines FT_* symbols (vendored FreeType merged?) — colour emoji will break" >&2
  nm "$FABRIC_A" 2>/dev/null | grep -E ' [Tt] FT_' | head -20 >&2
  exit 1
fi
echo "libfabric.a defines no FT_* symbols (system FreeType only)"
for sym in "facebook::react::ShadowNode" "YGNodeNew" "facebook::jsi::Value" "mln::Map"; do
  nm -C "$FABRIC_A" 2>/dev/null | grep -q "$sym" || {
    echo "error: expected symbol $sym not found in libfabric.a" >&2
    exit 1
  }
done

cp "$FABRIC_A" "$LIB_DIR/libfabric.a"
printf '%s\n' "$MARKER_CONTENT" >"$MARKER"
echo "fabric built in $FABRIC_DIR ($MARKER_CONTENT)"
ls -l "$LIB_DIR/libfabric.a"
