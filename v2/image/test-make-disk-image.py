#!/usr/bin/env python3
"""Host-side tests for the stick boot menu (make-disk-image.py).

Covers the Try / Install / Portable GRUB entries (2026-12-15):
Try is the default and live/clean, Install is live + the install
intent flag, Portable is persistent and pinned to the stick's own
data partition by PARTUUID, and the GPT is created with that same
GUID so the pin resolves. Pure-function tests — no disk image is
built (that needs the shim/GRUB sysroot).

Run: python3 v2/image/test-make-disk-image.py
"""
import importlib.util
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location(
    "make_disk_image", HERE / "make-disk-image.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

CHECKS = []


def check(name, ok, detail=""):
    CHECKS.append((name, bool(ok), detail))
    print(f"  {'ok' if ok else 'FAIL'}: {name}" +
          (f" ({detail})" if detail and not ok else ""))


GUID = "12345678-1234-4234-9234-1234567890AB"
cfg = mod.build_grub_cfg(GUID)
entries = re.findall(r'menuentry "([^"]+)" \{\n(.*?)\n\}', cfg, re.S)
titles = [t for t, _ in entries]
bodies = dict(entries)

check("three entries: Try, Install, Portable (in order)",
      titles == ["Try SevynOS", "Install SevynOS",
                 "SevynOS (Portable)"], str(titles))
check("default entry is Try (index 0) with a visible timeout",
      "set default=0" in cfg and "set timeout=10" in cfg, cfg[:200])

try_body = bodies.get("Try SevynOS", "")
check("Try boots live/clean (sevyn.live=1, onboarding skipped)",
      "sevyn.live=1" in try_body and "sevyn.onboarding=0" in try_body
      and "sevyn.install=1" not in try_body, try_body)
install_body = bodies.get("Install SevynOS", "")
check("Install boots live + install intent (sevyn.install=1)",
      "sevyn.live=1" in install_body
      and "sevyn.install=1" in install_body
      and "sevyn.onboarding=0" in install_body, install_body)
portable_body = bodies.get("SevynOS (Portable)", "")
check("Portable is persistent (no live flag, onboarding not skipped)",
      "sevyn.live" not in portable_body
      and "sevyn.onboarding" not in portable_body, portable_body)
check("every entry pins the stick data partition by PARTUUID",
      all(f"sevyn.data=PARTUUID={GUID}" in b for _, b in entries),
      cfg)
check("every entry boots slot A kernel + initramfs",
      all("linux /vmlinuz" in b and "sevyn.slot=A" in b
          and "initrd /initramfs.cpio.gz" in b for _, b in entries),
      cfg)

args = mod.sgdisk_args(Path("/tmp/x.img"), 2048, 100, 101, 200,
                       "ESP-GUID", GUID)
check("GPT creation writes the pinned GUID as p2's partition GUID",
      f"--partition-guid=2:{GUID}" in args
      and "--partition-guid=1:ESP-GUID" in args, " ".join(args))
check("GPT creation keeps ESP + data typecodes and names",
      f"--typecode=1:{mod.ESP_TYPE}" in args
      and f"--typecode=2:{mod.LINUX_TYPE}" in args
      and "--change-name=1:EFI System" in args
      and "--change-name=2:Sevyn data" in args, " ".join(args))

check("ESP version marker is hash-bound to the built pair",
      mod.ESP_VERSION_FILE == "sevyn-version.txt"
      and mod.version_marker_text("nightly-abc123", "a" * 64, "b" * 64)
      == "version=nightly-abc123\n"
         "vmlinuz_sha256=" + "a" * 64 + "\n"
         "initramfs_sha256=" + "b" * 64 + "\n")

check("ESP version marker binds rootfs when present (slice 2)",
      mod.version_marker_text("nightly-abc123", "a" * 64, "b" * 64,
                              "c" * 64)
      == "version=nightly-abc123\n"
         "vmlinuz_sha256=" + "a" * 64 + "\n"
         "initramfs_sha256=" + "b" * 64 + "\n"
         "rootfs_sha256=" + "c" * 64 + "\n")

failed = [c for c in CHECKS if not c[1]]
print(f"{len(CHECKS) - len(failed)}/{len(CHECKS)} checks passed")
sys.exit(1 if failed else 0)
