#!/usr/bin/env python3
"""SevynOS ARM A1 — Raspberry Pi 4/5 image layout planner.

Dry-run only: prints the partition layout as JSON and validates it.
It never writes to a device. The image builder (A2) consumes this
layout; keeping the planner separate means CI can prove the layout
(A/B rootfs, FAT32 firmware partition first, data last) without a Pi.

Layout (GPT):
  1. firmware  FAT32   512 MiB  Pi boot firmware + kernel + DTBs
  2. rootfs-a  ext4    4 GiB    SevynOS slot A
  3. rootfs-b  ext4    4 GiB    SevynOS slot B
  4. data      ext4    rest     /data (apps, user state; survives A/B)
"""

import argparse
import json
import sys

MIB = 1024 * 1024
GIB = 1024 * MIB
ALIGN = MIB  # 1 MiB partition alignment


def layout(disk_gib: float) -> dict:
    disk = int(disk_gib * GIB)
    parts = [
        {"name": "firmware", "fs": "fat32", "size": 512 * MIB, "mount": "/boot/firmware"},
        {"name": "rootfs-a", "fs": "ext4", "size": 4 * GIB, "mount": "/ (slot A)"},
        {"name": "rootfs-b", "fs": "ext4", "size": 4 * GIB, "mount": "/ (slot B)"},
    ]
    fixed = sum(p["size"] for p in parts) + ALIGN
    data = disk - fixed
    if data < 1 * GIB:
        raise ValueError(
            f"disk {disk_gib} GiB too small: need firmware + 2x4 GiB rootfs + >=1 GiB data"
        )
    parts.append({"name": "data", "fs": "ext4", "size": data, "mount": "/data"})

    offset = ALIGN
    for p in parts:
        p["start"] = offset
        p["end"] = offset + p["size"]
        offset = p["end"]
    assert offset <= disk, "layout exceeds disk"
    assert parts[0]["fs"] == "fat32", "Pi firmware partition must be FAT32 and first"
    assert parts[1]["size"] == parts[2]["size"], "A/B rootfs slots must be equal"
    return {"arch": "aarch64", "target": "raspberry-pi-4-5", "disk_bytes": disk, "partitions": parts}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--disk-gib", type=float, default=16, help="SD card size in GiB (default 16)")
    ap.add_argument("--dry-run", action="store_true", help="print layout JSON (only mode; never writes)")
    args = ap.parse_args()
    try:
        print(json.dumps(layout(args.disk_gib), indent=2))
    except ValueError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
