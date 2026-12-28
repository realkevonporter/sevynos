#!/bin/sh
# Fetch the pinned Sevyn game engine tree
# (realkevonporter/sevyn-game-engine) — the split of 2026-12-25
# moved the Rust ECS core, the wgpu backend, sevyn-gamed, and the
# RN/TypeScript engine API out of sevynos (was v2/game-engine +
# v2/apps/src/runner/engine.ts) into the sevyn-game-engine repo,
# and sevynos consumes them by pinned-commit fetch (not a
# submodule, not a vendored copy) — the Genesis precedent. The
# pin lives in v2/image/game-engine-pin.txt
# (<commit sha> <tree digest>). Consumers: the image build
# (sevyn-gamed from the fetched tree), the Runner bundle build
# (SEVYN_GAME_ENGINE_SRC for Metro's @sevynos/game-engine
# resolution), and v2/apps/test/runner-test.js.
#
# Usage:
#   fetch-game-engine.sh tree [dest-dir]
#     Resolve the engine tree and print its path. With
#     SEVYN_GAME_ENGINE_SRC set, prints that local checkout
#     (validated) instead of fetching. With dest-dir, extracts
#     the tarball there; otherwise a fresh temp dir (the caller
#     owns it).
#
# Requirements: curl (or wget), sha256sum, tar, find, sort, xargs. The
# extracted tree digest from the pin file is verified after extraction
# (codeload archive bytes are not stable across fetch paths for the
# same commit; the extracted contents are — see genesis-pin.txt).
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PIN="$ROOT/v2/image/game-engine-pin.txt"

read_pin() {
  # First non-comment, non-blank line: "<commit> <tree digest>".
  set -- $(grep -v '^[[:space:]]*#' "$PIN" | grep -v '^[[:space:]]*$')
  COMMIT="$1"
  TREE_DIGEST="$2"
  if [ -z "${COMMIT:-}" ] || [ -z "${TREE_DIGEST:-}" ]; then
    echo "error: bad pin file $PIN (want '<commit sha> <tree digest>')" >&2
    exit 1
  fi
}

check_tree() {
  # $1 = candidate tree dir. The paths sevynos consumes must exist:
  # the crate (sevyn-gamed) and the TS API (Runner bundle/test).
  if [ ! -f "$1/Cargo.toml" ]; then
    echo "error: $1 has no Cargo.toml (not a sevyn-game-engine tree?)" >&2
    exit 1
  fi
  if [ ! -f "$1/src/bin/sevyn-gamed.rs" ]; then
    echo "error: $1 has no src/bin/sevyn-gamed.rs (not a sevyn-game-engine tree?)" >&2
    exit 1
  fi
  if [ ! -f "$1/ts/engine.ts" ]; then
    echo "error: $1 has no ts/engine.ts (not a sevyn-game-engine tree?)" >&2
    exit 1
  fi
}

resolve_tree() {
  # Prints the tree path. $1 = optional dest dir for the extraction.
  if [ -n "${SEVYN_GAME_ENGINE_SRC:-}" ]; then
    check_tree "$SEVYN_GAME_ENGINE_SRC"
    printf '%s\n' "$SEVYN_GAME_ENGINE_SRC"
    return 0
  fi
  read_pin
  for tool in tar sha256sum find sort xargs; do
    command -v "$tool" >/dev/null 2>&1 || {
      echo "error: $tool not found" >&2
      exit 1
    }
  done
  if command -v curl >/dev/null 2>&1; then
    downloader="curl -sSL"
  elif command -v wget >/dev/null 2>&1; then
    downloader="wget -qO-"
  else
    echo "error: curl or wget not found" >&2
    exit 1
  fi
  DEST="${1:-$(mktemp -d)}"
  TMP_TARBALL="$(mktemp)"
  STAGE="$(mktemp -d)"
  trap 'rm -f "$TMP_TARBALL"; rm -rf "$STAGE"' EXIT INT TERM
  $downloader "https://codeload.github.com/realkevonporter/sevyn-game-engine/tar.gz/$COMMIT" >"$TMP_TARBALL"
  tar xzf "$TMP_TARBALL" -C "$STAGE" --strip-components=1
  # Verify the extracted content, not the archive bytes (see the pin
  # file header for why). Any failure in this pipeline yields a digest
  # that cannot match, so it fails loudly below, never silently.
  # Digest v2 covers symlink targets and executable bits as well as
  # file contents/paths (NUL-safe): a repack that strips +x from the
  # check scripts or retargets a link must fail here, not later.
  ACTUAL="$(cd "$STAGE" && { find . -type l -printf 'L %p -> %l\n' | LC_ALL=C sort; find . -type f -perm /111 -printf 'X %p\n' | LC_ALL=C sort; find . -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum; } | sha256sum | cut -d' ' -f1)"
  if [ "$ACTUAL" != "$TREE_DIGEST" ]; then
    echo "error: game-engine tree digest mismatch for $COMMIT" >&2
    echo "  expected: $TREE_DIGEST" >&2
    echo "  actual:   $ACTUAL" >&2
    exit 1
  fi
  mkdir -p "$DEST"
  cp -a "$STAGE/." "$DEST/"
  check_tree "$DEST"
  printf '%s\n' "$DEST"
}

cmd="${1:-tree}"
case "$cmd" in
  tree)
    resolve_tree "${2:-}"
    ;;
  *)
    echo "usage: fetch-game-engine.sh tree [dest-dir]" >&2
    exit 1
    ;;
esac
