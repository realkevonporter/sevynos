#!/usr/bin/env python3
"""ARM A3 tests: Store per-arch, .sevyn install smoke, Pi Wi-Fi
staging honesty, OnePlus 6T boot plan."""
import importlib.util, io, json, os, sys, tempfile, zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
    return mod

store = load("store_arch", os.path.join(HERE, "store-arch.py"))
wifi = load("pi_wifi", os.path.join(HERE, "pi-wifi-staging.py"))
boot = load("op6t_boot", os.path.join(HERE, "oneplus6t/boot-image.py"))

n = 0
def ok(cond, msg):
    global n; assert cond, msg; n += 1

# Store: pure-RN installs everywhere, native refused on mismatch.
catalog = {"apps": [
    {"id": "tokrah", "version": "1.1.3"},
    {"id": "native-x86", "version": "1.0", "arch": "x86_64"},
    {"id": "dual", "version": "2.0", "variants": [
        {"arch": "x86_64", "bundle": "dual-x86.sevyn"},
        {"arch": "aarch64", "bundle": "dual-arm.sevyn"}]},
]}
arm = store.filter_catalog(catalog, "aarch64")
ids = [a["id"] for a in arm["apps"]]
ok(ids == ["tokrah", "dual"], f"arm catalog {ids}")
ok(arm["apps"][1]["bundle"] == "dual-arm.sevyn", "arm variant chosen")
ok(len(arm["refused"]) == 1 and arm["refused"][0]["id"] == "native-x86", "x86 native refused on arm")
x86 = store.filter_catalog(catalog, "x86_64")
ok([a["id"] for a in x86["apps"]] == ["tokrah", "native-x86", "dual"], "x86 catalog")

# .sevyn install smoke on ARM.
with tempfile.TemporaryDirectory() as td:
    good = os.path.join(td, "good.sevyn")
    with zipfile.ZipFile(good, "w") as z:
        z.writestr("manifest.json", json.dumps({"id": "tokrah", "version": "1.1.3"}))
        z.writestr("app.hbc", b"\x00" * 64)
    r = store.install_smoke(good, "aarch64")
    ok(r["ok"] and r["id"] == "tokrah", f"pure-RN installs on arm {r}")
    native = os.path.join(td, "native.sevyn")
    with zipfile.ZipFile(native, "w") as z:
        z.writestr("manifest.json", json.dumps({"id": "n", "version": "1", "arch": "x86_64"}))
        z.writestr("app.hbc", b"\x00" * 64)
    ok(not store.install_smoke(native, "aarch64")["ok"], "x86 native bundle refused on arm")
    ok(store.install_smoke(native, "x86_64")["ok"], "x86 native ok on x86")
    bad = os.path.join(td, "bad.sevyn")
    with zipfile.ZipFile(bad, "w") as z:
        z.writestr("manifest.json", "{}")
    ok(not store.install_smoke(bad, "aarch64")["ok"], "missing app.hbc refused")

    # Pi Wi-Fi: missing firmware reported honestly, template staged.
    rootfs = os.path.join(td, "rootfs")
    res = wifi.stage(rootfs, firmware_dir=None)
    ok(not res["wifi_ready"] and len(res["missing"]) == len(wifi.FIRMWARE_FILES), "missing fw honest")
    ok(os.path.isfile(os.path.join(rootfs, "usr/share/sevyn/wifi/wpa_supplicant.conf.template")), "wpa template")
    fw = os.path.join(td, "fw")
    for rel in wifi.FIRMWARE_FILES:
        p = os.path.join(fw, rel); os.makedirs(os.path.dirname(p), exist_ok=True)
        open(p, "wb").write(b"fw-bytes")
    res2 = wifi.stage(rootfs, firmware_dir=fw)
    ok(res2["wifi_ready"] and len(res2["staged"]) == len(wifi.FIRMWARE_FILES), "fw staged")

# OnePlus 6T plan: fastboot boot first, never hardware-proven claim.
ok(boot.PLAN["hardware_proven"] is False, "6T not hardware-proven")
ok("fastboot boot" in boot.PLAN["test_first"], "RAM boot first")
args = boot.mkbootimg_args("Image.gz", "initrd", "dtb", "boot.img")
ok("--header_version" in args and "sevyn.shell=phone" in " ".join(args), "mkbootimg plan")

print(f"test-arm-a3: {n} checks pass")
