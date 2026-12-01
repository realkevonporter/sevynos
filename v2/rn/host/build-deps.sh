#!/bin/sh
# SevynOS v2 M2 — build the RN host's native dependencies.
#
# Fetches and builds, from pinned sources:
#   Hermes V1 @ defe64b07e71 (JS engine + hermesc; libhermesvm_a.a +
#                             libhermescompiler.a + JSI headers)
#     The 0.88.1 release needs Hermes V1 260318099.0.5 (a Meta-internal
#     version string with no public commit mapping). defe64b07e71
#     (2026-10-27T23:16:46Z, "Bump bytecode version to 100") is the last
#     main commit in the 0.88.1 release window — the best public
#     approximation. Bytecode version is now 100 (was 99 in 0.13.0).
#     Hermes main renamed the embed lib (libhermes.a is gone — it is
#     libhermesvm_a.a now, with NO install rule, so build-deps.sh copies
#     it into the prefix) and dropped the install rule for
#     API/hermes/hermes.h (copied below too). The host links the build
#     archives via the build/hermes glob in build-host.sh, unchanged.
#   Yoga @ 41118bd (flexbox layout; libyogacore.a + headers)
#   Rust 1.100.0   (rustup pinned stable — Kevon's call 2026-11-24;
#                   apt's rustc 1.75 is too old to rely on)
# into SEVYN_V2_DEPS_DIR (default v2/rn/host/deps).
#
# Layout:
#   $DEPS_DIR/
#     src/hermes-defe64b07e71/  extracted Hermes source
#     src/yoga-<commit>/      extracted Yoga source
#     build/hermes/           Hermes CMake build dir (kept: the host links
#                             the static archives from here, because
#                             libhermesvm_a's PRIVATE deps — hermesVMRuntime,
#                             the llvh LLVM libs — are not installed)
#     build/yoga/             Yoga CMake build dir
#     prefix/                 cmake --install prefix:
#       bin/hermesc           bundle compiler (shell.js -> shell.hbc)
#       include/hermes/       Hermes public headers
#       include/jsi/          JSI headers
#       include/yoga/         Yoga headers
#       lib/libhermesvm_a.a   embed library (public face; copied from
#                             the build dir — Hermes main has no install
#                             rule for it, and the old libhermes.a target
#                             is gone)
#       lib/libhermescompiler.a  compiler library (same reason)
#       lib/libyogacore.a     layout library
#       lib/libjsi.a
#     .sevyn-deps             marker with the pinned versions; the script
#                             is idempotent — a matching marker skips the
#                             whole build (this is what CI caches).
#
# The host links libhermesvm_a.a + libyogacore.a + libjsi.a + every other
# static archive under build/hermes (except the lean variants and
# unittests), inside --start-group/--end-group so link order does not
# matter. See v2/image/build-m2-image.sh.
#
# Requirements: curl, sha256sum, cmake >= 3.28, ninja or make, g++,
# python3. The Hermes build is the slow part (10-20 min on a 2-core CI
# runner); cache $DEPS_DIR in CI keyed by the versions below + this
# script's hash. Do NOT run this in the memory-tight sandbox — a Hermes
# build OOMs there; CI is the gate.
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# ROOT is v2/rn (the script lives in v2/rn/host), so the deps dir is
# $ROOT/host/deps = v2/rn/host/deps — NOT $ROOT/rn/host/deps (that
# doubles the "rn" and disagrees with build-m2-image.sh + the CI cache,
# which both expect v2/rn/host/deps).
DEPS_DIR="${SEVYN_V2_DEPS_DIR:-$ROOT/host/deps}"
SRC_DIR="$DEPS_DIR/src"
BUILD_DIR="$DEPS_DIR/build"
PREFIX="$DEPS_DIR/prefix"
MARKER="$DEPS_DIR/.sevyn-deps"

HERMES_COMMIT="defe64b07e713c6e9bce98bfaff6e71e7fc84726"
HERMES_SHA256="5b3567b83669f92ab8fbf72e2dd91cb7ca019d6ad87cb98b8023d0a43a6b6616"
HERMES_URL="https://codeload.github.com/facebook/hermes/tar.gz/${HERMES_COMMIT}"
YOGA_COMMIT="41118bd3a86c637fdb43a90fd596e78375137d0f"
YOGA_SHA256="afddb3b7c273642223d4237f82a41a5bfe1ad865fff1317ef6c38eaf7c9026a4"
YOGA_URL="https://codeload.github.com/facebook/yoga/tar.gz/${YOGA_COMMIT}"
RUST_VERSION="1.100.0"

MARKER_CONTENT="hermes=${HERMES_COMMIT} yoga=${YOGA_COMMIT}"

# --- Rust toolchain (pinned) -------------------------------------------
# rustup, exact version in the repo (recorded next to the Hermes/Yoga
# pins above). Runs before the marker check so a cache-hit Hermes/Yoga
# build still leaves the toolchain installed on the runner. Idempotent:
# a matching rustc skips the install entirely.
if command -v rustc >/dev/null 2>&1 && [ "$(rustc --version 2>/dev/null | awk '{print $2}')" = "$RUST_VERSION" ]; then
  echo "rust $RUST_VERSION already installed — skipping toolchain install"
else
  command -v curl >/dev/null 2>&1 || { echo "error: curl not found (needed for the rustup installer)" >&2; exit 1; }
  echo "installing rust $RUST_VERSION via rustup"
  # Download first, then run: a `curl | sh` pipe would swallow a
  # download failure (no pipefail in this script), so the install
  # must fail loudly if the fetch fails.
  curl --proto '=https' --tlsv1.2 -fsSL -o /tmp/rustup-init.sh https://sh.rustup.rs
  sh /tmp/rustup-init.sh -y --profile default --default-toolchain "$RUST_VERSION"
  rm -f /tmp/rustup-init.sh
  export PATH="$HOME/.cargo/bin:$PATH"
fi

if [ -f "$MARKER" ] && [ "$(cat "$MARKER")" = "$MARKER_CONTENT" ] \
   && [ -x "$PREFIX/bin/hermesc" ] \
   && [ -f "$PREFIX/lib/libhermesvm_a.a" ] \
   && [ -f "$PREFIX/lib/libyogacore.a" ]; then
  echo "deps up to date ($MARKER_CONTENT) — skipping build"
  exit 0
fi

for tool in curl sha256sum cmake g++ python3; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "error: $tool not found" >&2
    exit 1
  }
done

mkdir -p "$SRC_DIR" "$BUILD_DIR" "$PREFIX"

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

fetch "$HERMES_URL" "$HERMES_SHA256" "$SRC_DIR/hermes-${HERMES_COMMIT}.tar.gz"
fetch "$YOGA_URL" "$YOGA_SHA256" "$SRC_DIR/yoga-${YOGA_COMMIT}.tar.gz"

# --- extract --------------------------------------------------------------
# Codeload names the top dir after the ref as requested (hermes-<abbrev>),
# so strip it like the Yoga block below instead of assuming a name.
if [ ! -d "$SRC_DIR/hermes-${HERMES_COMMIT}" ]; then
  mkdir -p "$SRC_DIR/hermes-${HERMES_COMMIT}"
  tar -xzf "$SRC_DIR/hermes-${HERMES_COMMIT}.tar.gz" -C "$SRC_DIR/hermes-${HERMES_COMMIT}" --strip-components=1
fi
if [ ! -d "$SRC_DIR/yoga-${YOGA_COMMIT}" ]; then
  mkdir -p "$SRC_DIR/yoga-${YOGA_COMMIT}"
  tar -xzf "$SRC_DIR/yoga-${YOGA_COMMIT}.tar.gz" -C "$SRC_DIR/yoga-${YOGA_COMMIT}" --strip-components=1
fi

# Parallelism: Hermes is a big build; use all cores but leave one free.
if command -v nproc >/dev/null 2>&1; then
  JOBS="$(nproc)"
else
  JOBS="2"
fi
[ "$JOBS" -gt 1 ] && JOBS=$((JOBS - 1))
[ "$JOBS" -lt 1 ] && JOBS=1
echo "building with $JOBS parallel jobs"

# --- Hermes ---------------------------------------------------------------
# Build only the targets the host needs (hermesvm_a + hermescompiler +
# hermesc) so the build dir holds no lean/test archives that would clash
# at link time. The tool targets (hermes, hdb, hbcdump, hvm, hcdp,
# test-runner) are built too — NOT because the host needs them, but
# because `cmake --install` unconditionally installs all seven tool
# binaries and fails the whole install when any was never built (hermes
# bit us, then hdb). They are executables, not archives, so they add
# nothing the host link picks up.
HERMES_SRC="$SRC_DIR/hermes-${HERMES_COMMIT}"
HERMES_BUILD="$BUILD_DIR/hermes"
# -include string: Hermes 0.13.0's API/hermes/cdp/DomainState.h used
# std::string (unordered_map<string, …>) but never #included <string> —
# it relied on a transitive include that GCC 13's libstdc++ no longer
# provides, so the libhermes build died at 98% with "incomplete type
# std::__cxx11::basic_string". Kept as insurance for main (harmless:
# <string> is idempotent). Verified the failure in CI run 42326585817.
# -DBUILD_SHARED_LIBS=OFF: on Linux, Hermes defaults shared libs ON, so
# hermesvm/jsi build as .so — but the host links STATIC archives from
# the build dir (and the verify step below expects libhermesvm_a.a /
# libjsi.a in the prefix). Static also keeps the image free of .so
# runtime deps. Verified the .so install in CI run 42330696308.
# -DHERMES_BUILD_SHARED_JSI=OFF: the jsi subdir is configured with
# BUILD_SHARED_LIBS temporarily set to HERMES_BUILD_SHARED_JSI (ON by
# default on Linux), so BUILD_SHARED_LIBS=OFF alone still builds
# libjsi.so and the libjsi.a copy below finds nothing. Verified in CI
# run 42332501329 ("Linking CXX shared library libjsi.so").
cmake -S "$HERMES_SRC" -B "$HERMES_BUILD" \
  -DCMAKE_BUILD_TYPE=Release \
  -DHERMES_BUILD_APPLE_FRAMEWORK=OFF \
  -DHERMES_ENABLE_TEST_SUITE=OFF \
  -DCMAKE_CXX_FLAGS="-include string" \
  -DBUILD_SHARED_LIBS=OFF \
  -DHERMES_BUILD_SHARED_JSI=OFF \
  -DCMAKE_INSTALL_PREFIX="$PREFIX"
cmake --build "$HERMES_BUILD" --target hermesc hermesvm_a hermescompiler jsi hermes hdb hbcdump hvm hcdp test-runner --parallel "$JOBS"
cmake --install "$HERMES_BUILD"
# libhermesvm_a.a / libhermescompiler.a / libjsi.a are NOT installed by
# `cmake --install` — Hermes main has no install(TARGETS ...) rule for
# them (and the old libhermes.a target is gone), so the archives only
# exist in the build dir. Copy them into the prefix to keep the layout
# — and the verify step below — true. The host links them from the
# build dir (see build-m2-image.sh), but the prefix copy documents
# what the host depends on.
for lib in libhermesvm_a.a libhermescompiler.a libjsi.a; do
  found="$(find "$HERMES_BUILD" -name "$lib" | head -n 1)"
  [ -n "$found" ] || { echo "error: $lib not found in $HERMES_BUILD" >&2; exit 1; }
  cp "$found" "$PREFIX/lib/$lib"
done
# API/hermes/hermes.h has no install rule in Hermes main either (only
# the Public/ headers and the jsi headers are installed) — copy it so
# <hermes/hermes.h> resolves from the prefix.
mkdir -p "$PREFIX/include/hermes"
cp "$HERMES_SRC/API/hermes/hermes.h" "$PREFIX/include/hermes/hermes.h"

# --- Yoga ------------------------------------------------------------------
YOGA_SRC="$SRC_DIR/yoga-${YOGA_COMMIT}"
YOGA_BUILD="$BUILD_DIR/yoga"
cmake -S "$YOGA_SRC" -B "$YOGA_BUILD" \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_INSTALL_PREFIX="$PREFIX"
# Yoga's top-level CMake unconditionally adds tests/, which FetchContents
# googletest — and `cmake --install` then tries to install libgmock.a /
# libgtest.a (+ _main variants) even though only yogacore was built, so
# the install dies on the missing archives. Build the four googletest
# libs too (small, ~30s); they live in the Yoga build dir, so they add
# nothing the host link picks up (it only scans the Hermes build dir).
cmake --build "$YOGA_BUILD" --target yogacore gtest gtest_main gmock gmock_main --parallel "$JOBS"
cmake --install "$YOGA_BUILD"

# --- verify + mark ---------------------------------------------------------
for f in "$PREFIX/bin/hermesc" "$PREFIX/lib/libhermesvm_a.a" \
         "$PREFIX/lib/libhermescompiler.a" \
         "$PREFIX/lib/libyogacore.a" "$PREFIX/lib/libjsi.a" \
         "$PREFIX/include/hermes/hermes.h" "$PREFIX/include/jsi/jsi.h" \
         "$PREFIX/include/yoga/Yoga.h"; do
  [ -e "$f" ] || { echo "error: expected $f after install" >&2; exit 1; }
done
# The host links the Hermes build archives directly (see header comment).
HERMES_LIBS="$(find "$HERMES_BUILD" -name '*.a' ! -name '*lean*' ! -path '*unittests*' | wc -l)"
echo "hermes build archives available for host link: $HERMES_LIBS"
[ "$HERMES_LIBS" -gt 5 ] || { echo "error: too few hermes archives — build incomplete?" >&2; exit 1; }

printf '%s\n' "$MARKER_CONTENT" >"$MARKER"
echo "deps built in $DEPS_DIR ($MARKER_CONTENT)"
ls -l "$PREFIX/bin" "$PREFIX/lib" | head -30
