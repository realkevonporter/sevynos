#!/usr/bin/env python3
"""Stage size report + initramfs size-regression gate.

The 2026-12-18 nightly failed the ESP budget guard by 2.0 MiB
(initramfs 483.0 MiB, legacy-transition peak 1154.0 vs the
1152 MiB legacy ESP) with no visibility into WHAT grew. This
script prints the top-30 stage directories on every Public build
and fails the build if the packed initramfs grows more than
5 MiB past the recorded baseline
(v2/image/stage-size-baseline.json) — growth must be a deliberate
baseline bump in the same PR, never a surprise at publish time.
The ESP budget guard (check-esp-budget.py) remains the hard
applyability gate; this is the early-warning regression gate.

Usage:
  stage-size.py --stage <dir> [--top 30]
  stage-size.py --initramfs <file> --baseline <json>
  stage-size.py --self-test
"""
import argparse
import json
import os
import sys
import tempfile

MIB = 1024 * 1024
MAX_GROWTH_MIB = 5


def stage_report(stage, top=30):
    """Return (total_bytes, [(prefix, bytes), ...] top-N).

    Sizes are aggregated by the first three path components
    (usr/share/sevyn/code-server, usr/lib/x86_64-linux-gnu, ...)
    so the report names the payload, not the whole tree.
    Symlinks count as their own tiny size, never the target's.
    """
    totals = {}
    total = 0
    for dirpath, _dirnames, filenames in os.walk(stage):
        for name in filenames:
            path = os.path.join(dirpath, name)
            try:
                size = os.lstat(path).st_size
            except OSError:
                continue
            rel = os.path.relpath(path, stage)
            parts = rel.split(os.sep)
            prefix = os.sep.join(parts[:3]) if len(parts) > 3 \
                else os.sep.join(parts[:-1]) or "."
            totals[prefix] = totals.get(prefix, 0) + size
            total += size
    ranked = sorted(totals.items(), key=lambda kv: -kv[1])
    return total, ranked[:top]


def print_report(stage, top=30):
    total, ranked = stage_report(stage, top)
    print(f"stage size report: {total / MIB:.1f} MiB raw staged, "
          f"top {len(ranked)} directories:")
    for prefix, size in ranked:
        print(f"  {size / MIB:8.1f} MiB  {prefix}")
    return 0


def check_baseline(initramfs_path, baseline_path):
    with open(baseline_path) as f:
        baseline = json.load(f)
    baseline_mib = float(baseline["initramfs_mib"])
    size_mib = os.path.getsize(initramfs_path) / MIB
    limit = baseline_mib + MAX_GROWTH_MIB
    print(f"initramfs size gate: {size_mib:.1f} MiB "
          f"(baseline {baseline_mib:.1f} MiB, "
          f"limit {limit:.1f} MiB)")
    if size_mib > limit:
        print(f"error: initramfs grew to {size_mib:.1f} MiB, "
              f"more than {MAX_GROWTH_MIB} MiB past the "
              f"{baseline_mib:.1f} MiB baseline — trim the stage "
              "or bump v2/image/stage-size-baseline.json "
              "deliberately in the same PR (the ESP budget guard "
              "still applies)", file=sys.stderr)
        return 1
    return 0


def self_test():
    failures = 0

    def check(cond, why):
        nonlocal failures
        print(f"  [{'ok' if cond else 'FAIL'}] {why}")
        if not cond:
            failures += 1

    with tempfile.TemporaryDirectory() as stage:
        os.makedirs(os.path.join(stage, "usr/share/big"))
        os.makedirs(os.path.join(stage, "usr/share/small"))
        with open(os.path.join(stage, "usr/share/big/a.bin"),
                  "wb") as f:
            f.write(b"x" * (2 * MIB))
        with open(os.path.join(stage, "usr/share/small/b.bin"),
                  "wb") as f:
            f.write(b"x" * MIB)
        total, ranked = stage_report(stage)
        check(total == 3 * MIB, "total staged bytes")
        check(ranked[0][0].endswith("big")
              and ranked[0][1] == 2 * MIB,
              "largest directory ranked first")
        baseline = os.path.join(stage, "baseline.json")
        with open(baseline, "w") as f:
            json.dump({"initramfs_mib": 470}, f)
        fake = os.path.join(stage, "initramfs")
        with open(fake, "wb") as f:
            f.truncate(474 * MIB)
        check(check_baseline(fake, baseline) == 0,
              "within baseline+5 passes")
        with open(fake, "wb") as f:
            f.truncate(476 * MIB)
        check(check_baseline(fake, baseline) == 1,
              "past baseline+5 fails")
    print(f"self-test: {'PASS' if failures == 0 else 'FAIL'}")
    return 0 if failures == 0 else 1


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--stage")
    ap.add_argument("--top", type=int, default=30)
    ap.add_argument("--initramfs")
    ap.add_argument("--baseline")
    ap.add_argument("--self-test", action="store_true")
    args = ap.parse_args()
    if args.self_test:
        return self_test()
    rc = 0
    if args.stage:
        rc = print_report(args.stage, args.top)
    if args.initramfs and args.baseline:
        rc = check_baseline(args.initramfs, args.baseline) or rc
    if not args.stage and not (args.initramfs and args.baseline):
        ap.error("--stage and/or --initramfs+--baseline required")
    return rc


if __name__ == "__main__":
    sys.exit(main())
