#!/usr/bin/env python3
"""SevynOS ARM A4 — desktop-vs-ARM harmony audit.

Checks: arch-neutrality baseline not grown (delegates to A0 audit),
phone/TV/tablet shells import shared tokens/theme/icons/Wallpaper
(no forked token values), telephony honest no-modem + VoLTE label,
multi-arch feed refusal, Store per-arch refusal. Exit 1 on drift.
"""
import importlib.util, os, pathlib, subprocess, sys
ROOT = pathlib.Path(__file__).resolve().parents[2]
def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel)
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); return m

def main():
    problems = []
    r = subprocess.run([sys.executable, str(ROOT/"v2/arm/arch-neutrality-audit.py"), "--check"],
                       capture_output=True, text=True)
    if r.returncode != 0:
        problems.append("arch-neutrality baseline grew: " + r.stdout + r.stderr)
    for shell in ("PhoneShell.tsx", "TvShell.tsx", "TabletShell.tsx"):
        src = (ROOT/"v2/shell/src"/shell).read_text()
        for shared in ("./theme", "./Wallpaper", "./icons"):
            if shared not in src:
                problems.append(f"{shell} does not import shared {shared}")
    model = (ROOT/"v2/shell/src/phone-shell-model.js").read_text()
    if 'require("../../rn/renderer/tokens")' not in model:
        problems.append("phone model forked token values")
    if "no-modem" not in model or "unproven" not in model:
        problems.append("telephony honesty labels missing")
    feed = load("feed", "v2/arm/multi-arch-feed.py")
    if feed.check_feed({"arch": "aarch64"}, "x86_64")[0]:
        problems.append("x86 device accepted aarch64 feed")
    if feed.check_feed({}, "aarch64")[0]:
        problems.append("aarch64 device accepted legacy x86 feed")
    store = load("store", "v2/arm/store-arch.py")
    if store.select_variant({"id": "n", "arch": "x86_64"}, "aarch64")[0] is not None:
        problems.append("Store offered x86 native bundle to aarch64")
    if problems:
        print("HARMONY FAIL:"); [print(" -", p) for p in problems]; return 1
    print("harmony ok: shared tokens/theme/icons/Wallpaper, arch baseline held, "
          "feed + Store arch refusal, honest telephony")
    return 0

if __name__ == "__main__":
    sys.exit(main())
