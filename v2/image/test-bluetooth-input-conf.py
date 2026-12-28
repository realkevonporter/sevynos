#!/usr/bin/env python3
"""Host-side regression test for Bluetooth controller staging.

GF65 2026-12-25: a paired controller turned itself off right after
connecting and never appeared in Settings -> Controllers. Root
cause: BlueZ's input plugin defaults to the kernel HIDP transport
(UserspaceHID=false), but the image staged uhid, not hidp, and no
/etc/bluetooth/input.conf at all — so neither BT HID transport
existed, the HID channel failed, and the pad disconnected/powered
off with no evdev node ever created.

This test pins the fix in build-genesis-image.sh without building
an image:
  1. input.conf is staged with UserspaceHID=true and
     ClassicBondedOnly=false under [General] (the heredoc body is
     extracted and parsed, not just grepped for).
  2. The image build asserts both keys (build fails if staging
     regresses) and lists input.conf in the Bluetooth staging
     completeness check.
  3. The init uhid backstop globs uhid.ko* (staged modules may be
     .ko.zst) instead of hardcoding uhid.ko — exercised for real
     against a fake module tree with both suffixes.
  4. uhid is still in the stage-modules list (the transport the
     input.conf points BlueZ at).

Run: python3 v2/image/test-bluetooth-input-conf.py
Exit 0 = all checks pass.
"""
import re
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
BUILD = HERE / "build-genesis-image.sh"

FAILURES = []


def check(name, cond, detail=""):
    if cond:
        print(f"  ok: {name}")
    else:
        print(f"FAIL: {name} {detail}")
        FAILURES.append(name)


def main():
    src = BUILD.read_text()

    # 1. Extract the staged input.conf heredoc body and parse it.
    m = re.search(
        r'cat >"\$STAGE/etc/bluetooth/input\.conf" <<\'BTEOF\'\n(.*?)\nBTEOF',
        src,
        re.S,
    )
    check("input.conf staged via heredoc", m is not None)
    conf = {}
    section = None
    if m:
        for line in m.group(1).splitlines():
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("[") and line.endswith("]"):
                section = line[1:-1]
                conf.setdefault(section, {})
            elif "=" in line and section:
                k, v = line.split("=", 1)
                conf[section][k.strip()] = v.strip()
    general = conf.get("General", {})
    check(
        "UserspaceHID=true under [General]",
        general.get("UserspaceHID") == "true",
        f"got {general!r}",
    )
    check(
        "ClassicBondedOnly=false under [General]",
        general.get("ClassicBondedOnly") == "false",
        f"got {general!r}",
    )

    # 2. Build-time asserts + completeness check.
    check(
        "build asserts UserspaceHID=true",
        "grep -q '^UserspaceHID=true$' \"$STAGE/etc/bluetooth/input.conf\""
        in src,
    )
    check(
        "build asserts ClassicBondedOnly=false",
        "grep -q '^ClassicBondedOnly=false$' "
        '"$STAGE/etc/bluetooth/input.conf"' in src,
    )
    check(
        "input.conf in Bluetooth staging completeness check",
        '"$STAGE/etc/bluetooth/input.conf"' in src.split(
            "Bluetooth staging incomplete"
        )[0].rsplit("for f in", 1)[-1],
    )

    # 3. uhid backstop glob: no exact-.ko hardcode left, and the
    # glob loop actually picks up both suffixes.
    check(
        "no hardcoded exact uhid.ko backstop path",
        '_uhid="/lib/modules/$(uname -r)/kernel/drivers/hid/uhid.ko"'
        not in src,
    )
    check(
        "uhid backstop globs uhid.ko*",
        '"/lib/modules/$(uname -r)/kernel/drivers/hid/uhid.ko"*' in src,
    )
    for suffix in ("ko", "ko.zst"):
        with tempfile.TemporaryDirectory() as td:
            moddir = Path(td) / "kernel" / "drivers" / "hid"
            moddir.mkdir(parents=True)
            (moddir / f"uhid.{suffix}").write_bytes(b"fake")
            script = (
                f'for _uhid in "{td}/kernel/drivers/hid/uhid.ko"*; do\n'
                '  [ -f "$_uhid" ] || continue\n'
                '  echo "$_uhid"\n'
                "  break\n"
                "done\n"
            )
            out = subprocess.run(
                ["sh", "-c", script], capture_output=True, text=True
            )
            check(
                f"glob finds uhid.{suffix}",
                out.stdout.strip().endswith(f"uhid.{suffix}"),
                f"got {out.stdout.strip()!r} rc={out.returncode}",
            )
    # No module present: loop must stay silent and succeed (the
    # backstop is best-effort; manifest load is the primary path).
    with tempfile.TemporaryDirectory() as td:
        script = (
            f'for _uhid in "{td}/kernel/drivers/hid/uhid.ko"*; do\n'
            '  [ -f "$_uhid" ] || continue\n'
            '  echo "unexpected $_uhid"\n'
            "  break\n"
            "done\n"
            'echo done\n'
        )
        out = subprocess.run(
            ["sh", "-c", script], capture_output=True, text=True
        )
        check(
            "glob with no uhid module is a silent no-op",
            out.returncode == 0 and out.stdout.strip() == "done",
            f"got {out.stdout.strip()!r} rc={out.returncode}",
        )

    # 4. uhid still staged (the transport input.conf selects).
    stage = re.search(
        r'stage-modules\.py" "\$SYSROOT" "\$kernel_version" "\$STAGE" \\\n(.*?)\n\n',
        src,
        re.S,
    )
    check("stage-modules invocation found", stage is not None)
    if stage:
        check(
            "uhid in stage-modules list",
            re.search(r"\buhid\b", stage.group(1)) is not None,
        )

    # Syntax: the whole build script must still parse.
    out = subprocess.run(
        ["sh", "-n", str(BUILD)], capture_output=True, text=True
    )
    check("build-genesis-image.sh parses (sh -n)", out.returncode == 0,
          out.stderr.strip()[:200])

    if FAILURES:
        print(f"\n{len(FAILURES)} failure(s): {FAILURES}")
        return 1
    print("\nall bluetooth input.conf checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
