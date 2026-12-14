#!/usr/bin/env python3
"""Host tests for the BCM4331 firmware assistant verbs.

Fake PCI tree (14e4:4331), fake tarball, mock busybox tar and
mock b43-fwcutter via the SEVYN_* test hooks. Checks status
needs_download, checksum refusal, and install extraction.
Run: python3 v2/update/test-firmware.py
"""
import hashlib
import os
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
FAILURES = []


def check(name, cond, detail=""):
    print(("  ok: " if cond else "FAIL: ") + name + ("" if cond else f" {detail}"))
    if not cond:
        FAILURES.append(name)


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-fw-test-"))
    binary = tmp / "sevyn"
    subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", str(binary),
         str(HERE / "sevyn.c"), "-lssl", "-lcrypto", "-lz"],
        check=True,
    )
    pci = tmp / "pci" / "0000:03:00.0"
    pci.mkdir(parents=True)
    (pci / "vendor").write_text("0x14e4\n")
    (pci / "device").write_text("0x4331\n")
    net = tmp / "net"
    net.mkdir()
    fwroot = tmp / "firmware"
    # Fake Broadcom tarball with the real layout.
    src = tmp / "broadcom-wl-6.30.163.46" / "linux"
    src.mkdir(parents=True)
    (src / "wl_apsta.o").write_bytes(b"fake")
    tarball = tmp / "broadcom-wl-6.30.163.46.tar.bz2"
    with tarfile.open(tarball, "w:bz2") as tf:
        tf.add(tmp / "broadcom-wl-6.30.163.46",
               arcname="broadcom-wl-6.30.163.46")
    sha = hashlib.sha512(tarball.read_bytes()).hexdigest()
    busybox = tmp / "busybox"
    busybox.write_text('#!/bin/sh\nshift\nexec tar "$@"\n')
    busybox.chmod(0o755)
    cutter = tmp / "b43-fwcutter"
    cutter.write_text(
        '#!/bin/sh\n# -w <dir> <wl_apsta.o>\n'
        'mkdir -p "$2"\nprintf fw > "$2/ucode29_mimo.fw"\n'
    )
    cutter.chmod(0o755)
    env = dict(
        os.environ,
        SEVYN_SYS_BUS_PCI=str(tmp / "pci"),
        SEVYN_SYS_CLASS_NET=str(net),
        SEVYN_FIRMWARE_ROOT=str(fwroot),
        SEVYN_B43_FIRMWARE_DIR=str(fwroot / "b43"),
        SEVYN_BUSYBOX=str(busybox),
        SEVYN_B43_FWCUTTER=str(cutter),
        SEVYN_FW_CLASS_PATH=str(tmp / "fwpath"),
        SEVYN_PCI_DRIVERS_PROBE=str(tmp / "probe"),
    )

    def run(*args, extra=None):
        e = dict(env, **(extra or {}))
        r = subprocess.run([str(binary), *args], env=e,
                           capture_output=True, text=True)
        return r.returncode, r.stdout + r.stderr

    code, out = run("net", "wifi", "firmware", "status")
    check("status needs download", code == 0 and "chip=bcm4331" in out
          and "needs_download=yes" in out, out)
    code, out = run("net", "wifi", "firmware", "install",
                    "--file", str(tarball),
                    extra={"SEVYN_B43_FIRMWARE_SHA512": "0" * 128})
    check("checksum mismatch refused", code != 0
          and "checksum mismatch" in out, out)
    check("nothing extracted on mismatch",
          not (fwroot / "b43" / "ucode29_mimo.fw").exists())
    code, out = run("net", "wifi", "firmware", "install",
                    "--file", str(tarball),
                    extra={"SEVYN_B43_FIRMWARE_SHA512": sha})
    check("install extracts", code == 0
          and (fwroot / "b43" / "ucode29_mimo.fw").exists(), out)
    code, out = run("net", "wifi", "firmware", "status")
    check("status installed", "firmware=installed" in out
          and "needs_download=no" in out, out)
    print("FAILURES:", FAILURES or "none")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())
