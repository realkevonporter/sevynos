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
    ("/dev/tty0", "banner/recovery on visible tty0"),
    ("say()", "dual-write banner helper"),
    ("nvme modules present", "NVMe module presence evidence"),
    ("nvme_auth nvme_core nvme", "NVMe chain checked in order"),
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

# NVMe boot fix (2026-12-26 GF65 hang): the boot subset must be
# dependency-closed. BOOT_MODS names the whole NVMe chain plus the
# other deps the closure check found filtered out (xhci-pci-renesas,
# cqhci), matching normalizes hyphens (sdhci_pci vs sdhci-pci.ko),
# and the build runs the modinfo closure guard before packing.
for needle, name in [
    ("nvme-auth", "BOOT_MODS includes nvme-auth"),
    ("xhci-pci-renesas", "BOOT_MODS includes xhci-pci-renesas"),
    ("cqhci", "BOOT_MODS includes cqhci"),
    ("BOOT_MODS_NORM", "hyphen/underscore-normalized module matching"),
    ("check-boot-modules.py", "build runs boot closure guard"),
    ("--boot-stage", "closure guard asserts staged files"),
]:
    check(f"build: {name}", needle in build, needle)
boot_mods_line = next(
    (ln for ln in build.splitlines() if ln.startswith("BOOT_MODS=")), "")
check("BOOT_MODS order: nvme-auth before nvme-core before nvme",
      -1 < boot_mods_line.find("nvme-auth")
      < boot_mods_line.find("nvme-core")
      < boot_mods_line.find(" nvme "),
      boot_mods_line)

# The closure guard itself: self-test proves the exact GF65
# breakage (missing nvme-auth) fails and a closed subset passes.
r = subprocess.run(
    [sys.executable, str(HERE / "check-boot-modules.py"), "--self-test"],
    capture_output=True, text=True)
check("check-boot-modules self-test passes", r.returncode == 0,
      r.stdout + r.stderr)

# CI NVMe-only boot assert: data disk on NVMe, no virtio fallback,
# modules-loaded + data-device + switch_root markers asserted.
nvme_check = HERE / "nvme-boot-check.sh"
check("nvme-boot-check.sh exists", nvme_check.exists())
ntext = nvme_check.read_text() if nvme_check.exists() else ""
r = subprocess.run(["sh", "-n", str(nvme_check)],
                   capture_output=True, text=True)
check("nvme-boot-check.sh parses as sh", r.returncode == 0, r.stderr)
for needle, name in [
    ("-device nvme,drive=nvme0", "data disk attached as NVMe"),
    ("boot-initramfs.cpio.gz", "boots the packed boot initramfs"),
    ("nvme modules present", "asserts NVMe modules loaded"),
    ("data device /dev/nvme", "asserts data resolved on NVMe"),
    ("switch_root to full init", "asserts rootfs unpack + switch_root"),
    ("SEVYN BOOT RECOVERY", "fails on recovery drop"),
    ("Unknown symbol", "fails on unknown-symbol insmod"),
]:
    check(f"nvme-boot-check: {name}", needle in ntext, needle)
check("nvme-boot-check: no virtio drive fallback",
      "if=virtio" not in ntext and "virtio-blk" not in ntext)

if failures:
    print(f"FAIL: {len(failures)} check(s)")
    sys.exit(1)
print("test-boot-init: PASS")
