#!/usr/bin/env python3
"""Arch-neutrality audit (ARM slice A0, 2026-12-21).

Counts x86_64-specific assumptions in the image build scripts so new
ones cannot land silently while the ARM port starts. Existing counts
are frozen in arch-baseline.json; a count may only go DOWN (as scripts
gain arch gating, e.g. a $MULTIARCH variable). Any increase, or a new
file with x86 assumptions, fails --check.

Usage:
  arch-neutrality-audit.py            # print the audit table
  arch-neutrality-audit.py --check    # fail if counts grew vs baseline
  arch-neutrality-audit.py --write-baseline
"""
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
BASELINE = pathlib.Path(__file__).with_name("arch-baseline.json")
PATTERN = re.compile(r"x86_64|amd64|grubx64|ld-linux-x86|BOOTX64")
SCAN_GLOBS = ["v2/image/*.sh", "v2/image/*.py", "v2/update/*.c"]


def audit():
    counts = {}
    for glob in SCAN_GLOBS:
        for path in sorted(ROOT.glob(glob)):
            n = len(PATTERN.findall(path.read_text(errors="replace")))
            if n:
                counts[str(path.relative_to(ROOT))] = n
    return counts


def main():
    counts = audit()
    if "--write-baseline" in sys.argv:
        BASELINE.write_text(json.dumps(counts, indent=2, sort_keys=True) + "\n")
        print(f"baseline written: {len(counts)} files, {sum(counts.values())} hits")
        return 0
    for path, n in sorted(counts.items(), key=lambda kv: -kv[1]):
        print(f"{n:4d}  {path}")
    print(f"total: {sum(counts.values())} x86 assumptions in {len(counts)} files")
    if "--check" in sys.argv:
        baseline = json.loads(BASELINE.read_text())
        bad = [
            f"{p}: {counts[p]} > baseline {baseline.get(p, 0)}"
            for p in counts
            if counts[p] > baseline.get(p, 0)
        ]
        if bad:
            print("FAIL: new x86_64 assumptions (gate them by arch):", file=sys.stderr)
            for line in bad:
                print("  " + line, file=sys.stderr)
            return 1
        print("check ok: no new x86_64 assumptions")
    return 0


if __name__ == "__main__":
    sys.exit(main())
