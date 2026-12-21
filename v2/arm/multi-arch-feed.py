#!/usr/bin/env python3
"""SevynOS ARM A4 — multi-arch nightly feeds + arch refusal.

Per-arch feeds updates-v2-x86_64.json / updates-v2-aarch64.json (same
schema + top-level "arch"); legacy updates-v2.json stays the x86_64
alias. Updater (sevyn-updated.c) refuses a feed whose arch does not
match the device build arch; this module is the generator + the same
refusal logic for tooling/tests. Store per-arch variants: store-arch.py.
"""
import argparse, json, sys
ARCHES = ("x86_64", "aarch64")

def feed_for_arch(base, arch):
    if arch not in ARCHES:
        raise ValueError(f"unknown arch {arch!r}")
    feed = dict(base); feed["arch"] = arch
    return feed

def feed_filename(arch):
    return f"updates-v2-{arch}.json"

def check_feed(feed, device_arch):
    """(ok, reason). Legacy feed without arch = x86_64 only."""
    if device_arch not in ARCHES:
        return False, f"unknown device arch {device_arch!r}"
    arch = feed.get("arch", "x86_64")
    if arch != device_arch:
        return False, f"arch mismatch: feed is {arch}, device is {device_arch}"
    return True, "matched"

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", required=True); ap.add_argument("--out-dir", required=True)
    a = ap.parse_args()
    import os
    base = json.load(open(a.base)); os.makedirs(a.out_dir, exist_ok=True)
    for arch in ARCHES:
        p = os.path.join(a.out_dir, feed_filename(arch))
        json.dump(feed_for_arch(base, arch), open(p, "w"), indent=2); print(p)
    return 0

if __name__ == "__main__":
    sys.exit(main())
