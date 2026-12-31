#!/usr/bin/env python3
"""Tests for `sevyn system status` (v2/update/sevyn.c) — the Monitor
app backend (Kevon 2026-12-31). Fixture proc/thermal trees prove
real parsing: CPU percent from two stat samples, memory/swap from
meminfo, hottest thermal zone, top processes by RSS with comm
names containing spaces, and honest unknowns when files are
missing (never fabricated zeros).

Run: python3 v2/update/test-system.py
Exit 0 = all checks pass.
"""
import os
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
FAILURES = []


def check(name, cond, detail=""):
    if cond:
        print(f"  ok: {name}")
    else:
        print(f"FAIL: {name} {detail}")
        FAILURES.append(name)


def stat_line(pid, comm, utime, stime, rss_pages):
    # Fields after comm: state(3) .. rss(24); 22 tokens total.
    rest = ["S"] + ["0"] * 21
    rest[11] = str(utime)   # field 14
    rest[12] = str(stime)   # field 15
    rest[21] = str(rss_pages)  # field 24
    return f"{pid} ({comm}) " + " ".join(rest) + "\n"


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-system-test-"))
    binary = tmp / "sevyn"
    build = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", str(binary),
         str(HERE / "sevyn.c"), "-lcrypto", "-lssl", "-lz"],
        capture_output=True, text=True)
    check("sevyn.c compiles", build.returncode == 0, build.stderr[-500:])
    if build.returncode != 0:
        return 1

    proc = tmp / "proc"
    proc.mkdir()
    (proc / "stat").write_text(
        "cpu  100 0 100 800 0 0 0 0 0 0\n"
        "cpu0 50 0 50 400 0 0 0 0 0 0\n"
        "cpu1 50 0 50 400 0 0 0 0 0 0\n")
    (proc / "meminfo").write_text(
        "MemTotal:       16000000 kB\n"
        "MemFree:         1000000 kB\n"
        "MemAvailable:    4000000 kB\n"
        "SwapTotal:       2000000 kB\n"
        "SwapFree:        1500000 kB\n")
    (proc / "loadavg").write_text("1.50 0.75 0.25 2/345 9999\n")
    (proc / "uptime").write_text("90061.00 80000.00\n")
    for pid, comm, rss in [(101, "sevyn-shell", 50000),
                           (102, "my app host", 90000),
                           (103, "tiny", 100)]:
        d = proc / str(pid)
        d.mkdir()
        (d / "stat").write_text(stat_line(pid, comm, 10, 5, rss))
    thermal = tmp / "thermal"
    for zone, milli in [("thermal_zone0", 45000),
                        ("thermal_zone1", 62500)]:
        d = thermal / zone
        d.mkdir(parents=True)
        (d / "temp").write_text(str(milli) + "\n")

    env = dict(os.environ, SEVYN_PROC_ROOT=str(proc),
               SEVYN_THERMAL_ROOT=str(thermal),
               SEVYN_SYSTEM_SAMPLE_MS="0")
    r = subprocess.run([str(binary), "system", "status"],
                       capture_output=True, text=True, env=env)
    out = r.stdout
    check("exit 0", r.returncode == 0, r.stderr)
    # Same stat both samples -> total does not advance -> unknown,
    # never a fabricated 0%.
    check("cpu unknown when no advance", "cpu.percent=unknown" in out, out)
    check("cores", "cpu.cores=2" in out, out)
    check("load", "load1=1.50" in out and "load15=0.25" in out, out)
    check("uptime", "uptime.seconds=90061" in out, out)
    check("mem total", "mem.totalBytes=16384000000" in out, out)
    check("mem used", "mem.usedBytes=12288000000" in out, out)
    check("swap used", "swap.usedBytes=512000000" in out, out)
    check("temp hottest", "temp.celsius=62.5" in out, out)
    check("proc count", "proc.count=3" in out, out)
    lines = [l for l in out.splitlines() if l.startswith("proc=")]
    check("top proc is biggest RSS, spaces underscored",
          bool(lines) and lines[0].startswith("proc=102 ")
          and lines[0].endswith("my_app_host"), str(lines))
    check("proc order by RSS",
          [l.split()[0] for l in lines] ==
          ["proc=102", "proc=101", "proc=103"], str(lines))

    # Missing everything -> honest unknowns, still exit 0.
    empty = tmp / "empty"
    empty.mkdir()
    env2 = dict(os.environ, SEVYN_PROC_ROOT=str(empty),
                SEVYN_THERMAL_ROOT=str(empty),
                SEVYN_SYSTEM_SAMPLE_MS="0")
    r = subprocess.run([str(binary), "system", "status"],
                       capture_output=True, text=True, env=env2)
    check("empty proc exit 0", r.returncode == 0, r.stderr)
    for key in ["cpu.percent=unknown", "mem.totalBytes=unknown",
                "temp.celsius=unknown", "uptime.seconds=unknown",
                "proc.count=0"]:
        check(f"honest {key}", key in r.stdout, r.stdout)

    # Bad verb shape -> usage error, not a crash.
    r = subprocess.run([str(binary), "system"], capture_output=True,
                       text=True, env=env)
    check("bare system is usage error", r.returncode != 0)

    print("FAILURES:", FAILURES if FAILURES else "none")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())
