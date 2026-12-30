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
# stock header truth: ramdisk/tags addresses must match A025USQS6CXK1
info2 = mk.parse(mk.build(b"K"*100, b"R"*100, b"D"*100, "x", pad_to=67108864))
assert info2["ramdisk_addr"] == "0x82000000" and info2["name"] == "SRPTJ19A006"
assert info2["total"] == 67108864 and info2["dtb_addr"] == "0x81f00000"
spec2 = importlib.util.spec_from_file_location("mkvbmeta", root / "a02s/mkvbmeta.py")
vb = importlib.util.module_from_spec(spec2); spec2.loader.exec_module(vb)
assert vb.parse(vb.build())["flags"] == 3
assert dev["milestone2"]["flashed"] is False
print("a02s device config + boot image ok")
