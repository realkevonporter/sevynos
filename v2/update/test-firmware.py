#!/usr/bin/env python3
"""Host tests for the BCM4331 firmware assistant verbs.

Fake PCI tree (14e4:4331), fake tarball, mock busybox tar and
mock b43-fwcutter via the SEVYN_* test hooks. Checks status
needs_download, checksum refusal, install extraction, and the
W1 sentinel rule: a partial set (a .fw file but no sentinel, or
a sentinel without the required ucode29_mimo.fw) is NOT
installed and re-extracts; a complete set early-returns
without re-running the cutter; a cutter that produces no
required file installs nothing and leaves no staging dir.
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
    cutter_calls = tmp / "cutter-calls"
    cutter = tmp / "b43-fwcutter"
    cutter.write_text(
        '#!/bin/sh\n# -w <dir> <wl_apsta.o>\n'
        'echo cut >> "$SEVYN_TEST_CUTTER_CALLS"\n'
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
        SEVYN_TEST_CUTTER_CALLS=str(cutter_calls),
    )

    def cutter_count():
        if not cutter_calls.exists():
            return 0
        return len(cutter_calls.read_text().splitlines())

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
    sentinel = fwroot / "b43" / ".sevyn-b43-installed"
    check("sentinel written after extraction", sentinel.exists())
    # Complete set: install early-returns, cutter not re-run.
    before = cutter_count()
    code, out = run("net", "wifi", "firmware", "install",
                    "--file", str(tarball),
                    extra={"SEVYN_B43_FIRMWARE_SHA512": sha})
    check("complete set early-returns", code == 0
          and "already installed" in out
          and cutter_count() == before, out)
    # Partial set: required .fw present but sentinel gone (an
    # interrupted extraction) is NOT installed, and install
    # re-extracts instead of early-returning.
    sentinel.unlink()
    code, out = run("net", "wifi", "firmware", "status")
    check("partial set (no sentinel) is missing",
          "firmware=missing" in out and "needs_download=yes" in out,
          out)
    code, out = run("net", "wifi", "firmware", "install",
                    "--file", str(tarball),
                    extra={"SEVYN_B43_FIRMWARE_SHA512": sha})
    check("partial set re-extracts", code == 0
          and cutter_count() == before + 1 and sentinel.exists(),
          out)
    # Sentinel without the required file is not installed either.
    (fwroot / "b43" / "ucode29_mimo.fw").unlink()
    (fwroot / "b43" / "other.fw").write_text("fw")
    code, out = run("net", "wifi", "firmware", "status")
    check("sentinel without required fw is missing",
          "firmware=missing" in out, out)
    code, out = run("net", "wifi", "firmware", "install",
                    "--file", str(tarball),
                    extra={"SEVYN_B43_FIRMWARE_SHA512": sha})
    check("missing required fw re-extracts and restores it",
          code == 0
          and (fwroot / "b43" / "ucode29_mimo.fw").exists()
          and sentinel.exists(), out)
    # A cutter that exits 0 without the required file installs
    # nothing: no live dir, no sentinel, no staging leftovers.
    bad_cutter = tmp / "b43-fwcutter-bad"
    bad_cutter.write_text(
        '#!/bin/sh\nmkdir -p "$2"\nprintf fw > "$2/other.fw"\n')
    bad_cutter.chmod(0o755)
    fwroot2 = tmp / "firmware2"
    code, out = run(
        "net", "wifi", "firmware", "install", "--file", str(tarball),
        extra={"SEVYN_B43_FIRMWARE_SHA512": sha,
               "SEVYN_B43_FWCUTTER": str(bad_cutter),
               "SEVYN_FIRMWARE_ROOT": str(fwroot2),
               "SEVYN_B43_FIRMWARE_DIR": str(fwroot2 / "b43")})
    check("cutter without required fw fails", code != 0
          and "extraction failed" in out, out)
    check("failed extraction leaves no partial live dir",
          not (fwroot2 / "b43").exists()
          and not list(fwroot2.glob("b43.extract-*"))
          and not list(fwroot2.glob("b43.old-*")),
          str(list(fwroot2.iterdir())) if fwroot2.exists() else "")
    print("FAILURES:", FAILURES or "none")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())
