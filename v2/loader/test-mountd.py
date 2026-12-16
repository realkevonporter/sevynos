#!/usr/bin/env python3
"""Host-side tests for sevyn-mountd (v2/loader/sevyn-mountd.c).

Builds the daemon with the host gcc, then drives it against a FAKE
sysfs (/sys/block), a FAKE mounts file, a FAKE media dir, and a FAKE
blkid script — no QEMU, no real USB stick, no mounts are performed
(--dry-run). The CI harness (genesis-check) covers the guest end to
end; on-device plug-in proof on the GF65 is still owed after merge.

Run: python3 v2/loader/test-mountd.py
Exit 0 = all checks pass.
"""
import os
import select
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
MOUNTD_C = HERE / "sevyn-mountd.c"

FAILURES = []


def check(name, cond, detail=""):
    if cond:
        print(f"  ok: {name}")
    else:
        print(f"FAIL: {name} {detail}")
        FAILURES.append(name)


def build(tmp, extra_flags=()):
    out = tmp / ("mountd-test" if extra_flags else "mountd")
    cmd = ["gcc", "-O2", "-Wall", "-Wextra", "-o", str(out), str(MOUNTD_C)]
    cmd += list(extra_flags)
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0 or r.stderr:
        print(f"FAIL: build {' '.join(extra_flags)}:\n{r.stderr}")
        FAILURES.append("build")
        return None
    print(f"  ok: builds clean ({' '.join(extra_flags) or 'default'})")
    return out


FAKE_BLKID = """#!/bin/sh
# Fake blkid: $4 is the tag (LABEL/TYPE), $5 is the device.
case "$4:$5" in
  LABEL:/dev/sda1) echo "My Stick" ;;
  TYPE:/dev/sda1) echo "vfat" ;;
  TYPE:/dev/sdb1) echo "ext4" ;;
  LABEL:/dev/sdc1) echo "Internal" ;;
  TYPE:/dev/sdc1) echo "vfat" ;;
  LABEL:/dev/sdd1) echo "Data" ;;
  TYPE:/dev/sdd1) echo "btrfs" ;;
  LABEL:/dev/sde) echo "FLASH" ;;
  TYPE:/dev/sde) echo "vfat" ;;
  LABEL:/dev/sdf1) echo "SEVYNESP" ;;
  TYPE:/dev/sdf1) echo "vfat" ;;
  LABEL:/dev/sdf2) echo "SEVYN_DATA" ;;
  TYPE:/dev/sdf2) echo "ext4" ;;
  LABEL:/dev/sdf3) echo "Photos" ;;
  TYPE:/dev/sdf3) echo "vfat" ;;
  LABEL:/dev/sdg1) echo "SEVYNESP" ;;
  TYPE:/dev/sdg1) echo "vfat" ;;
  LABEL:/dev/sdh1) echo "SEVYN_DATA" ;;
  TYPE:/dev/sdh1) echo "ext4" ;;
  LABEL:/dev/sdi1) echo "Backup" ;;
  TYPE:/dev/sdi1) echo "vfat" ;;
  *) exit 1 ;;
esac
"""


def make_fixture(tmp):
    """Fake sysfs + mounts + media + blkid. Returns the env dict."""
    sysfs = tmp / "sys"
    block = sysfs / "block"
    # sda: removable stick, one vfat partition, labelled "My Stick".
    (block / "sda").mkdir(parents=True)
    (block / "sda" / "removable").write_text("1\n")
    (block / "sda" / "sda1").mkdir()
    (block / "sda" / "sda1" / "dev").write_text("8:1\n")
    # sdb: removable stick, one ext4 partition, no label.
    (block / "sdb").mkdir(parents=True)
    (block / "sdb" / "removable").write_text("1\n")
    (block / "sdb" / "sdb1").mkdir()
    (block / "sdb" / "sdb1" / "dev").write_text("8:17\n")
    # sdc: NOT removable (an internal disk): must be skipped entirely.
    (block / "sdc").mkdir(parents=True)
    (block / "sdc" / "removable").write_text("0\n")
    (block / "sdc" / "sdc1").mkdir()
    (block / "sdc" / "sdc1" / "dev").write_text("8:33\n")
    # sdd: removable stick with an unsupported filesystem (btrfs).
    (block / "sdd").mkdir(parents=True)
    (block / "sdd" / "removable").write_text("1\n")
    (block / "sdd" / "sdd1").mkdir()
    (block / "sdd" / "sdd1" / "dev").write_text("8:49\n")
    # sde: removable whole-disk filesystem (superfloppy), no partitions.
    (block / "sde").mkdir(parents=True)
    (block / "sde" / "removable").write_text("1\n")
    mounts = tmp / "proc-mounts"
    mounts.write_text(
        "/dev/nvme0n1p2 / ext4 rw,relatime 0 0\n"
        "/dev/nvme0n1p3 /data ext4 rw,relatime 0 0\n"
    )
    media = tmp / "media"
    media.mkdir()
    blkid = tmp / "blkid"
    blkid.write_text(FAKE_BLKID)
    blkid.chmod(0o755)
    env = dict(os.environ)
    env["SEVYN_MOUNTD_SYSFS"] = str(sysfs)
    env["SEVYN_MOUNTD_MOUNTS"] = str(mounts)
    env["SEVYN_MOUNTD_MEDIA"] = str(media)
    env["SEVYN_MOUNTD_BLKID"] = str(blkid)
    # Isolate from any real boot-mode marker on the host: by
    # default no boot disk is named, so only the system-label
    # exclusion can bite. The exclusion test points this at a
    # fixture marker naming the boot stick.
    env["SEVYN_BOOT_MARKER"] = str(tmp / "no-boot-marker")
    return env, sysfs, mounts, media


def run_once(binary, env):
    r = subprocess.run(
        [str(binary), "--once", "--dry-run"], capture_output=True, text=True, env=env
    )
    return r


def test_selftest(tmp):
    binary = build(tmp, ("-DMOUNTD_SELFTEST",))
    if not binary:
        return
    r = subprocess.run([str(binary), "--selftest"], capture_output=True, text=True)
    check("selftest binary exits 0", r.returncode == 0, r.stdout + r.stderr)
    check("selftest reports all pass", "MOUNTD SELFTEST: all pass" in r.stdout)


def test_once(tmp, binary):
    env, _sysfs, _mounts, media = make_fixture(tmp / "once")
    # A stale empty dir under /media is removed by the scan.
    (media / "OldDir").mkdir()
    # A non-empty dir blocks its name: sda1 must fall back to -2.
    taken = media / "My_Stick"
    taken.mkdir()
    (taken / "keep.txt").write_text("x")
    r = run_once(binary, env)
    check("once run exits 0", r.returncode == 0, r.stderr)
    out = r.stderr
    check(
        "vfat labelled stick would mount at its label",
        "would mount /dev/sda1 (vfat, label 'My Stick') at " in out
        and "/media/My_Stick-2" in out,
        out,
    )
    check(
        "unlabeled ext4 stick would mount at /media/usb",
        "would mount /dev/sdb1 (ext4) at " in out and "/media/usb" in out,
        out,
    )
    check(
        "whole-disk stick would mount at its label",
        "would mount /dev/sde (vfat, label 'FLASH') at " in out
        and "/media/FLASH" in out,
        out,
    )
    check("non-removable disk is skipped silently", "sdc" not in out, out)
    check(
        "unsupported filesystem is logged, never mounted",
        "has unsupported filesystem 'btrfs'" in out
        and "would mount /dev/sdd1" not in out,
        out,
    )
    check("stale empty media dir removed", not (media / "OldDir").exists())
    check("non-empty dir left alone", (taken / "keep.txt").exists())


def add_removable(sysfs, dev, parts):
    (sysfs / "block" / dev).mkdir(parents=True)
    (sysfs / "block" / dev / "removable").write_text("1\n")
    for part in parts:
        (sysfs / "block" / dev / part).mkdir()
        (sysfs / "block" / dev / part / "dev").write_text("8:1\n")


def test_exclusions(tmp, binary):
    """ESP-busy fix: the boot stick (named by init's boot-mode
    marker data_dev pin) is never automounted — not its ESP, not
    its data partition, not even an ordinary partition on it —
    and SEVYNESP/SEVYN_DATA partitions on OTHER disks are never
    automounted either. A normal user stick still mounts."""
    fixture = tmp / "exclusions"
    env, sysfs, _mounts, _media = make_fixture(fixture)
    # sdf: the boot stick — SEVYNESP + SEVYN_DATA + a Photos
    # partition. sdg/sdh: other disks carrying system labels.
    # sdi: an ordinary user stick.
    add_removable(sysfs, "sdf", ["sdf1", "sdf2", "sdf3"])
    add_removable(sysfs, "sdg", ["sdg1"])
    add_removable(sysfs, "sdh", ["sdh1"])
    add_removable(sysfs, "sdi", ["sdi1"])
    marker = fixture / "boot-mode"
    marker.write_text(
        "mode=install\nlive=1\ninstall=1\ndata_dev=/dev/sdf2\n"
    )
    env["SEVYN_BOOT_MARKER"] = str(marker)
    r = run_once(binary, env)
    check("exclusions run exits 0", r.returncode == 0, r.stderr)
    out = r.stderr
    check(
        "boot stick ESP is not automounted",
        "would mount /dev/sdf1" not in out
        and "excluding boot-disk partition /dev/sdf1" in out,
        out,
    )
    check(
        "boot stick data partition is not automounted (Try writes nothing)",
        "would mount /dev/sdf2" not in out
        and "excluding boot-disk partition /dev/sdf2" in out,
        out,
    )
    check(
        "ordinary partition on the boot stick is not automounted",
        "would mount /dev/sdf3" not in out
        and "excluding boot-disk partition /dev/sdf3" in out,
        out,
    )
    check(
        "SEVYNESP on another disk is not automounted",
        "would mount /dev/sdg1" not in out
        and "excluding system partition /dev/sdg1" in out,
        out,
    )
    check(
        "SEVYN_DATA on another disk is not automounted",
        "would mount /dev/sdh1" not in out
        and "excluding system partition /dev/sdh1" in out,
        out,
    )
    check(
        "ordinary user stick still mounts",
        "would mount /dev/sdi1 (vfat, label 'Backup') at " in out
        and "/media/Backup" in out,
        out,
    )


def read_lines_until(proc, pred, timeout=10.0):
    """Read the daemon's stderr lines until pred(line) or the deadline.
    Returns (matched_line_or_None, all_lines_seen)."""
    buf = b""
    lines = []
    deadline = time.time() + timeout
    fd = proc.stderr.fileno()
    while time.time() < deadline:
        r, _, _ = select.select([fd], [], [], 0.2)
        if not r:
            if proc.poll() is not None:
                break
            continue
        chunk = os.read(fd, 4096)
        if not chunk:
            break
        buf += chunk
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            text = line.decode("utf-8", "replace")
            lines.append(text)
            if pred(text):
                return text, lines
    return None, lines


def test_poll_eject(tmp, binary):
    """Eject memory: in dry-run the daemon pretends to mount, then sees
    the device is not in the mounts file, logs 'ejected', and never
    re-mounts it — until the device is removed and re-inserted."""
    fixture = tmp / "poll"
    env, sysfs, _mounts, _media = make_fixture(fixture)
    env["SEVYN_MOUNTD_POLL_MS"] = "200"
    proc = subprocess.Popen(
        [str(binary), "--dry-run"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        env=env,
    )
    try:
        m, _ = read_lines_until(proc, lambda l: "would mount /dev/sda1" in l)
        check("poll: first scan would mount sda1", m is not None)
        m, _ = read_lines_until(proc, lambda l: "ejected /dev/sda1" in l)
        check("poll: missing mount is treated as an eject", m is not None)
        # No second mount for sda1 while it stays inserted.
        time.sleep(1.0)
        m, lines = read_lines_until(
            proc, lambda l: "would mount /dev/sda1" in l, timeout=1.0
        )
        check("poll: ejected stick is not re-mounted", m is None, str(lines))
        # Remove the device, then re-insert it: it mounts again.
        shutil.rmtree(sysfs / "block" / "sda")
        time.sleep(0.6)
        (sysfs / "block" / "sda").mkdir()
        (sysfs / "block" / "sda" / "removable").write_text("1\n")
        (sysfs / "block" / "sda" / "sda1").mkdir()
        (sysfs / "block" / "sda" / "sda1" / "dev").write_text("8:1\n")
        m, _ = read_lines_until(proc, lambda l: "would mount /dev/sda1" in l)
        check("poll: re-inserted stick mounts again", m is not None)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def main():
    with tempfile.TemporaryDirectory(prefix="mountd-test-") as td:
        tmp = Path(td)
        binary = build(tmp)
        if not binary:
            print(f"FAIL: {len(FAILURES)} failure(s)")
            return 1
        test_selftest(tmp)
        test_once(tmp, binary)
        test_exclusions(tmp, binary)
        test_poll_eject(tmp, binary)
    if FAILURES:
        print(f"FAIL: {len(FAILURES)} failure(s): {FAILURES}")
        return 1
    print("test-mountd: all pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
