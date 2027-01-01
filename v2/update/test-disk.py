#!/usr/bin/env python3
"""Tests for `sevyn disk` (Disk Utility backend, Kevon 2027-01-01).
Fixture sys/block + mounts + fake tools prove: list parsing,
system-disk protection, removable-only destructive guard, exact
--confirm token, erase/partition tool invocation, verify routing.
No real disk is touched."""
import os
import stat
import subprocess
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
FAILURES = []


def check(name, cond, detail=""):
    print(("  ok: " if cond else "FAIL: ") + name + ("" if cond else " " + detail))
    if not cond:
        FAILURES.append(name)


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-disk-test-"))
    binary = tmp / "sevyn"
    build = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", str(binary),
         str(HERE / "sevyn.c"), "-lcrypto", "-lssl", "-lz"],
        capture_output=True, text=True)
    check("sevyn.c compiles", build.returncode == 0, build.stderr[-500:])
    if build.returncode != 0:
        return 1

    sysroot = tmp / "block"
    # nvme0n1: internal system disk (/data on p2). sdb: removable USB.
    for disk, removable, model, parts in [
        ("nvme0n1", "0", "GF65 SSD", [("nvme0n1p1", 2048000), ("nvme0n1p2", 100000000)]),
        ("sdb", "1", "USB Stick", [("sdb1", 30000000)]),
        ("loop0", "0", "loop", []),
    ]:
        d = sysroot / disk
        (d / "device").mkdir(parents=True)
        (d / "removable").write_text(removable + "\n")
        (d / "device" / "model").write_text(model + "\n")
        (d / "size").write_text("200000000\n")
        for part, sectors in parts:
            pd = d / part
            pd.mkdir()
            (pd / "partition").write_text("1\n")
            (pd / "size").write_text(str(sectors) + "\n")
    mounts = tmp / "mounts"
    mounts.write_text(
        "/dev/nvme0n1p2 /data ext4 rw 0 0\n"
        "tmpfs / tmpfs rw 0 0\n")
    devroot = tmp / "dev"
    devroot.mkdir()
    for n in ["nvme0n1", "nvme0n1p1", "nvme0n1p2", "sdb", "sdb1"]:
        (devroot / n).write_text("")
    tools = tmp / "tools"
    tools.mkdir()
    log = tmp / "tools.log"
    for tool in ["blkid", "mkfs.vfat", "mkfs.ext4", "sgdisk", "e2fsck", "dosfsck"]:
        p = tools / tool
        if tool == "blkid":
            body = ('#!/bin/sh\necho "blkid $@" >> "%s"\n'
                    'case "$3" in *sdb1) echo "LABEL=USB"; echo "TYPE=vfat";;'
                    ' *) echo "LABEL=SEVYN_DATA"; echo "TYPE=ext4";; esac\n' % log)
        else:
            body = '#!/bin/sh\necho "%s $@" >> "%s"\nexit 0\n' % (tool, log)
        p.write_text(body)
        p.chmod(p.stat().st_mode | stat.S_IEXEC)

    env = dict(os.environ,
               SEVYN_DISK_SYS_ROOT=str(sysroot),
               SEVYN_DISK_PROC_MOUNTS=str(mounts),
               SEVYN_DISK_DEV_ROOT=str(devroot),
               SEVYN_DISK_TOOL_DIR=str(tools))

    def run(*args):
        return subprocess.run([str(binary), "disk", *args],
                              capture_output=True, text=True, env=env)

    r = run("list")
    check("list rc0", r.returncode == 0, r.stderr)
    check("list system disk flagged", "disk=nvme0n1" in r.stdout and " 0 1 GF65_SSD" in r.stdout, r.stdout)
    check("list removable flagged", "disk=sdb" in r.stdout and " 1 0 USB_Stick" in r.stdout, r.stdout)
    check("list skips loop", "loop0" not in r.stdout)
    check("list part mount+system", "part=nvme0n1 nvme0n1p2" in r.stdout and "/data" in r.stdout, r.stdout)
    check("list usb part vfat", "part=sdb sdb1" in r.stdout and "vfat USB" in r.stdout, r.stdout)

    r = run("erase", "nvme0n1p2", "ext4", "X", "--confirm", "/dev/nvme0n1p2")
    check("erase system refused", r.returncode != 0 and "system" in r.stderr, r.stderr)
    r = run("partition", "nvme0n1", "ext4", "X", "--confirm", "/dev/nvme0n1")
    check("partition system refused", r.returncode != 0, r.stderr)
    r = run("erase", "sdb1", "vfat", "NEW", "--confirm", "/dev/sdb")
    check("erase wrong confirm refused", r.returncode != 0 and "--confirm" in r.stderr, r.stderr)
    r = run("erase", "sdb", "vfat", "NEW", "--confirm", "/dev/sdb")
    check("erase whole disk refused", r.returncode != 0, r.stderr)
    r = run("erase", "sdb1", "vfat", "NEW", "--confirm", "/dev/sdb1")
    check("erase removable ok", r.returncode == 0 and "erase=sdb1 vfat NEW" in r.stdout, r.stdout + r.stderr)
    check("mkfs.vfat invoked", "mkfs.vfat -F 32 -n NEW" in log.read_text(), log.read_text())
    r = run("partition", "sdb", "ext4", "BACKUP", "--confirm", "sdb")
    check("partition removable ok", r.returncode == 0 and "partition=sdb ext4 BACKUP" in r.stdout, r.stdout + r.stderr)
    check("sgdisk+mkfs.ext4 invoked",
          "sgdisk --zap-all" in log.read_text() and "mkfs.ext4 -F -L BACKUP" in log.read_text(),
          log.read_text())
    r = run("verify", "sdb1")
    check("verify vfat routes dosfsck", r.returncode == 0 and "verify=sdb1 ok" in r.stdout
          and "dosfsck -n" in log.read_text(), r.stdout + r.stderr)
    r = run("verify", "nvme0n1p2")
    check("verify mounted refused", r.returncode != 0 and "mounted" in r.stderr, r.stderr)
    r = run("eject", "nvme0n1")
    check("eject system refused", r.returncode != 0, r.stderr)
    r = run("erase", "sdb1", "ntfs", "NEW", "--confirm", "/dev/sdb1")
    check("bad fs refused", r.returncode != 0, r.stderr)

    print("FAILURES:", FAILURES if FAILURES else "none")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    raise SystemExit(main())
