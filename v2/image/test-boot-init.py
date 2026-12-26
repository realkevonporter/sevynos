#!/usr/bin/env python3
"""ESP slice 2 boot-init presence/behavior tests.

The boot-only initramfs /init (boot-init.sh) must: resolve the
data partition with the full init's pin/label rules (pin failure
is loud, never a by-label fallback), mount it read-only, unpack
the booted slot's rootfs.cpio.zst to tmpfs, switch_root into the
real /init, and drop to a loud recovery shell (previous-slot
guidance) when the rootfs is missing. QEMU genesis-check proves
the live boot; this pins the script contract.
"""
import pathlib
import stat
import subprocess
import sys

HERE = pathlib.Path(__file__).resolve().parent
script = HERE / "boot-init.sh"
failures = []


def check(name, cond, detail=""):
    print(f"  [{'ok' if cond else 'FAIL'}] {name}"
          + (f" — {detail}" if detail and not cond else ""))
    if not cond:
        failures.append(name)


check("boot-init.sh exists", script.exists())
text = script.read_text() if script.exists() else ""
check("boot-init.sh is executable",
      bool(script.stat().st_mode & stat.S_IXUSR))
r = subprocess.run(["sh", "-n", str(script)],
                   capture_output=True, text=True)
check("boot-init.sh parses as sh", r.returncode == 0, r.stderr)
for needle, name in [
    ("SEVYN BOOT init", "boot marker"),
    ("sevyn-boot-modules.txt", "storage module manifest"),
    ("sevyn.slot=", "slot cmdline parse"),
    ("sevyn.data=PARTUUID=", "data pin parse"),
    ("blkid", "blkid resolve"),
    ("LABEL=SEVYN_DATA", "by-label fallback"),
    ("never falls back", "pin failure never falls back"),
    ("mount -t ext4 -o ro", "read-only data mount"),
    ("slots/$SLOT/rootfs.cpio.zst", "slot rootfs path"),
    ("zstd -dc", "rootfs unpack via zstd"),
    ("cpio -idm", "rootfs unpack via cpio"),
    ("switch_root /newroot /init", "switch_root into real init"),
    ("SEVYN BOOT RECOVERY", "loud recovery banner"),
    ("SevynOS (previous)", "previous-slot guidance"),
    ("cttyhack /bin/busybox sh", "recovery shell"),
]:
    check(f"boot init: {name}", needle in text, needle)

build = (HERE / "build-genesis-image.sh").read_text()
check("build packs rootfs.cpio.zst", "rootfs.cpio.zst" in build)
check("build packs boot-initramfs.cpio.gz",
      "boot-initramfs.cpio.gz" in build)
check("build hard-gates boot image <100 MiB",
      "104857600" in build)
check("build hard-gates transition full <=474 MiB",
      "497025024" in build)
check("build disk image carries boot + rootfs",
      '--initramfs "$OUT/boot-initramfs.cpio.gz"' in build
      and '--rootfs "$OUT/rootfs.cpio.zst"' in build)

if failures:
    print(f"FAIL: {len(failures)} check(s)")
    sys.exit(1)
print("test-boot-init: PASS")
