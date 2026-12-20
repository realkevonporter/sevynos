#!/usr/bin/env python3
"""Host tests for the BCM4331/BCM4360 firmware assistant verbs.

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
    # ---- BCM4360 (MacBook Air 2013-2017) ----
    pci4360 = tmp / "pci4360" / "0000:03:00.0"
    pci4360.mkdir(parents=True)
    (pci4360 / "vendor").write_text("0x14e4\n")
    (pci4360 / "device").write_text("0x43a0\n")
    kit = tmp / "kit"
    kit.mkdir()
    for name in ("bcm4360-c.o", "bcm4360.mod.o", "takeover.txt"):
        (kit / name).write_bytes(b"kit")
    mk = kit / "mkhybrid.sh"
    mk.write_text('#!/bin/sh\n# IN OUT LIST\ncp "$1" "$2"\n')
    mk.chmod(0o755)
    fake_ld = tmp / "ld"
    fake_ld.write_text(
        '#!/bin/sh\n# -r -o KO inputs...\n'
        'while [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then shift; '
        'printf ko > "$1"; fi; shift; done\n')
    fake_ld.chmod(0o755)
    # busybox mock: tar passes through, sh runs the script, insmod ok
    busybox4360 = tmp / "busybox4360"
    busybox4360.write_text(
        '#!/bin/sh\ncase "$1" in\n'
        ' tar) shift; exec tar "$@";;\n'
        ' sh) shift; exec /bin/sh "$@";;\n'
        ' insmod) exit 0;;\n'
        'esac\nexit 1\n')
    busybox4360.chmod(0o755)
    blob_src = tmp / "blobpkg" / "lib"
    blob_src.mkdir(parents=True)
    (blob_src / "wlc_hybrid.o_shipped").write_bytes(b"fake-core")
    blob_tar = tmp / "hybrid.tar.gz"
    with tarfile.open(blob_tar, "w:gz") as tf:
        tf.add(tmp / "blobpkg" / "lib", arcname="lib")
    blob_sha = hashlib.sha256(blob_tar.read_bytes()).hexdigest()
    obj_sha = hashlib.sha256(b"fake-core").hexdigest()
    fw4360 = tmp / "firmware4360"
    env4360 = {
        "SEVYN_SYS_BUS_PCI": str(tmp / "pci4360"),
        "SEVYN_FIRMWARE_ROOT": str(fw4360),
        "SEVYN_BCM4360_DIR": str(fw4360 / "bcm4360"),
        "SEVYN_BCM4360_KIT_DIR": str(kit),
        "SEVYN_BUSYBOX": str(busybox4360),
        "SEVYN_LD": str(fake_ld),
        "SEVYN_BCM4360_SHA256": blob_sha,
        "SEVYN_BCM4360_OBJECT_SHA256": obj_sha,
    }
    code, out = run("net", "wifi", "firmware", "status", extra=env4360)
    check("4360 status needs download", code == 0
          and "chip=bcm4360" in out and "device=0x43a0" in out
          and "driver=bcm4360" in out and "needs_download=yes" in out,
          out)
    code, out = run("net", "wifi", "firmware", "status",
                    extra=dict(env4360,
                               SEVYN_BCM4360_KIT_DIR=str(tmp / "no-kit")))
    check("4360 without kit is honest", "driver=missing" in out
          and "needs_download=no" in out, out)
    code, out = run("net", "wifi", "firmware", "install",
                    "--file", str(blob_tar),
                    extra=dict(env4360, SEVYN_BCM4360_SHA256="0" * 64))
    check("4360 checksum mismatch refused", code != 0
          and "checksum mismatch" in out
          and not (fw4360 / "bcm4360").exists(), out)
    code, out = run("net", "wifi", "firmware", "install",
                    "--file", str(blob_tar),
                    extra=dict(env4360,
                               SEVYN_BCM4360_OBJECT_SHA256="0" * 64))
    check("4360 core-object mismatch refused", code != 0
          and "core object" in out
          and not (fw4360 / "bcm4360").exists(), out)
    code, out = run("net", "wifi", "firmware", "install",
                    "--file", str(blob_tar), extra=env4360)
    check("4360 install relinks module", code == 0
          and (fw4360 / "bcm4360" / "bcm4360.ko").exists()
          and (fw4360 / "bcm4360"
               / ".sevyn-bcm4360-installed").exists(), out)
    code, out = run("net", "wifi", "firmware", "status", extra=env4360)
    check("4360 status installed", "firmware=installed" in out
          and "needs_download=no" in out, out)
    # Try mode: persistent=no, honest session-only copy.
    marker = tmp / "boot-mode"
    marker.write_text("mode=try\nlive=1\n")
    code, out = run("net", "wifi", "firmware", "status",
                    extra=dict(env4360, SEVYN_BOOT_MARKER=str(marker)))
    check("4360 try mode not persistent", "persistent=no" in out, out)
    # 43a1/43a2/4360 family members are detected too.
    for dev in ("43a1", "43a2", "4360"):
        (pci4360 / "device").write_text(f"0x{dev}\n")
        code, out = run("net", "wifi", "firmware", "status",
                        extra=env4360)
        check(f"4360 family {dev} detected",
              "chip=bcm4360" in out, out)
    print("FAILURES:", FAILURES or "none")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())
