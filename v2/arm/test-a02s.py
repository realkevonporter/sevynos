#!/usr/bin/env python3
"""A02s device config + boot image builder gates (no hardware, no flashing)."""
import importlib.util, json, pathlib, sys

root = pathlib.Path(__file__).parent
dev = json.loads((root / "a02s/device.json").read_text())
assert dev["model"] == "SM-A025U" and dev["codename"] == "a02q"
assert dev["hardware_proven"] is False, "not proven until it boots SevynOS"
allowed = set(dev["flash"]["allowed_partitions"])
never = set(dev["flash"]["never_flash"])
assert not allowed & never, "partition both allowed and blocked"
for p in ("BOOTLOADER", "EFS", "RADIO", "PIT"):
    assert p in never, f"{p} must never be flashed"
assert any("stock restore" in g for g in dev["flash"]["gates"])

spec = importlib.util.spec_from_file_location("mkbootimg", root / "a02s/mkbootimg.py")
mk = importlib.util.module_from_spec(spec); spec.loader.exec_module(mk)
img = mk.build(b"K" * 5000, b"R" * 3000, b"D" * 100, "console=tty0 sevyn.a02s=1")
info = mk.parse(img)
assert info["kernel_size"] == 5000 and info["ramdisk_size"] == 3000
assert info["header_version"] == 2 and "sevyn.a02s=1" in info["cmdline"]
try:
    mk.parse(b"not a boot image"); sys.exit("parse accepted garbage")
except ValueError:
    pass
print("a02s device config + boot image ok")
