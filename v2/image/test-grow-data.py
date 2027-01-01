#!/usr/bin/env python3
"""grow-data.sh: existing capped installs grow into free space.

Fake sysfs: 64 GiB disk, ESP p1, data p2 capped at 8 GiB with
the rest unallocated (the GF65 2027-01-01 state). Dry-run plan
must extend p2 to the GPT last usable sector, preserving type
and unique GUID. A following partition must bound the growth.
"""
import os
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "v2/image/grow-data.sh"
fails = []


def check(name, ok, detail=""):
    print(("ok  " if ok else "FAIL") + " " + name + ("" if ok else f"  {detail}"))
    if not ok:
        fails.append(name)


def fake_sys(td, parts, disk_sectors):
    """parts: list of (name, num, start, size)."""
    sysb = Path(td) / "block"
    parent = sysb / "nvme0n1"
    parent.mkdir(parents=True)
    (parent / "size").write_text(str(disk_sectors))
    for name, num, start, size in parts:
        d = parent / name
        d.mkdir()
        (d / "partition").write_text(str(num))
        (d / "start").write_text(str(start))
        (d / "size").write_text(str(size))
        os.symlink(d, sysb / name)
    os.symlink(parent, sysb / "nvme0n1-link")
    return sysb


def run(sysb, td):
    sgdisk = Path(td) / "sgdisk"
    sgdisk.write_text(
        "#!/bin/sh\n"
        "echo \"Partition GUID code: 0FC63DAF-8483-4772-8E79-3D69D8477DE4 (Linux filesystem)\"\n"
        "echo \"Partition unique GUID: AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE\"\n"
        "echo \"Partition name: 'SEVYN_DATA'\"\n"
    )
    sgdisk.chmod(0o755)
    env = dict(os.environ, SEVYN_SYS_BLOCK=str(sysb),
               SEVYN_SGDISK=str(sgdisk), SEVYN_BUSYBOX="",
               SEVYN_GROW_DRY_RUN="1")
    return subprocess.run(["sh", str(SCRIPT), "/dev/nvme0n1p2"],
                          capture_output=True, text=True, env=env)


GIB = 2 * 1024 * 1024  # 512B sectors per GiB
with tempfile.TemporaryDirectory() as td:
    # 64 GiB disk, data capped at 8 GiB starting after 2 GiB ESP.
    sysb = fake_sys(td, [("nvme0n1p1", 1, 2048, 2 * GIB),
                         ("nvme0n1p2", 2, 2048 + 2 * GIB, 8 * GIB)],
                    64 * GIB)
    r = run(sysb, td)
    check("capped data grows to last usable",
          "end=134215679" in r.stdout, r.stdout + r.stderr)
    check("type+uuid preserved in plan",
          "0FC63DAF" in r.stdout and "AAAAAAAA-BBBB" in r.stdout,
          r.stdout)
    check("gain is the stranded ~54 GiB",
          "gain-sectors=113242112" in r.stdout, r.stdout)

with tempfile.TemporaryDirectory() as td:
    # A partition after data bounds growth to the gap before it.
    sysb = fake_sys(td, [("nvme0n1p1", 1, 2048, 2 * GIB),
                         ("nvme0n1p2", 2, 2048 + 2 * GIB, 8 * GIB),
                         ("nvme0n1p3", 3, 2048 + 12 * GIB, 4 * GIB)],
                    64 * GIB)
    r = run(sysb, td)
    check("following partition bounds growth",
          f"end={2048 + 12 * GIB - 1}" in r.stdout, r.stdout + r.stderr)

print("FAILURES:", fails if fails else "none")
raise SystemExit(1 if fails else 0)
