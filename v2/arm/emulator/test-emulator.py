#!/usr/bin/env python3
"""ARM emulator unit tests: argv shape, profiles, RFB against a
fake QEMU VNC server, PNG encoding, pack install verification,
guest module resolution + cpio. Real boot proof is CI
(.github/workflows/v2-emulator.yml), not claimed here."""
import hashlib
import json
import os
import socket
import struct
import subprocess
import sys
import tarfile
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import sevyn_emulator as emu  # noqa: E402
from rfb import RfbClient  # noqa: E402

failures = []


def check(name, cond):
    print(("ok  " if cond else "FAIL") + f" {name}")
    if not cond:
        failures.append(name)


tmp = tempfile.mkdtemp(prefix="sevyn-emu-test-")
os.environ["SEVYN_EMULATOR_HOME"] = os.path.join(tmp, "emulators")

# --- profile + argv -------------------------------------------------
profile = emu.create_profile("phone-1")
check("profile geometry 384x832",
      profile["width"] == 384 and profile["height"] == 832)
check("profile disk created sparse",
      os.path.getsize(os.path.join(tmp, "emulators/phone-1/disk.img"))
      == 4 * 1024 ** 3)
argv = emu.qemu_argv("/packs/arm", "phone-1", profile)
joined = " ".join(argv)
for needle in ("-machine virt,gic-version=3,graphics=off", "virtio-gpu-pci,xres=384,yres=832",
               "virtio-tablet-pci", "virtio-keyboard-pci",
               "virtio-net-pci,netdev=net0", "user,id=net0",
               "virtio-blk-pci,drive=data", "vnc=unix:", "qmp",
               "console=ttyAMA0", "sevyn.shell=phone",
               "/packs/arm/guest/Image", "/packs/arm/guest/initramfs.cpio.gz"):
    check(f"argv has {needle}", needle in joined)
acc, label = emu.accel()
check("accel label honest", "TCG" in label or "KVM" in label)
if acc == "tcg":
    check("tcg cpu cortex-a72", "cortex-a72" in argv)
try:
    emu.create_profile("Bad Id!")
    check("invalid id refused", False)
except ValueError:
    check("invalid id refused", True)

# --- PNG ------------------------------------------------------------
png = emu.png_encode(2, 1, bytes([0, 0, 255, 0, 0, 255, 0, 0]))
check("png signature", png[:8] == b"\x89PNG\r\n\x1a\n")
check("png ihdr dims", struct.unpack(">II", png[16:24]) == (2, 1))

w, h, bgra = emu._ppm_to_bgra(b"P6\n2 1\n255\n" + bytes([255,0,0, 0,255,0]))
check("ppm parse", (w,h)==(2,1) and bgra[:4]==bytes([0,0,255,255]))

# --- fake RFB server (QEMU VNC shape) -------------------------------
sock_path = os.path.join(tmp, "vnc.sock")
server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
server.bind(sock_path)
server.listen(1)
events = []


def serve():
    conn, _ = server.accept()
    conn.sendall(b"RFB 003.008\n")
    assert conn.recv(12) == b"RFB 003.008\n"
    conn.sendall(bytes([1, 1]))          # one security type: None
    assert conn.recv(1) == b"\x01"
    conn.sendall(struct.pack(">I", 0))   # security result OK
    assert conn.recv(1) == b"\x01"       # ClientInit shared
    fmt = struct.pack(">BBBBHHHBBB3x", 32, 24, 0, 1, 255, 255, 255, 16, 8, 0)
    name = b"SevynOS ARM Emulator"
    conn.sendall(struct.pack(">HH", 384, 832) + fmt
                 + struct.pack(">I", len(name)) + name)
    # SetPixelFormat (20 bytes) + SetEncodings (4 + 4)
    assert conn.recv(20)[0] == 0
    enc = conn.recv(8)
    assert enc[0] == 2
    # FramebufferUpdateRequest (10 bytes)
    req = conn.recv(10)
    assert req[0] == 3 and req[1] == 0  # non-incremental
    # One Raw rect, full frame, solid BGRA (B=30,G=20,R=10)
    pixels = bytes([30, 20, 10, 0]) * (384 * 832)
    conn.sendall(bytes([0, 0]) + struct.pack(">H", 1)
                 + struct.pack(">HHHHi", 0, 0, 384, 832, 0) + pixels)
    # Pointer + key events from tap/key
    for _ in range(4):
        head = conn.recv(1)
        if head == b"\x05":
            events.append(("pointer", conn.recv(5)))
        elif head == b"\x04":
            events.append(("key", conn.recv(7)))
    conn.close()


thread = threading.Thread(target=serve, daemon=True)
thread.start()
client = RfbClient(sock_path)
check("rfb geometry", (client.width, client.height) == (384, 832))
w, h, bgra = client.request_frame()
check("rfb frame size", len(bgra) == 384 * 832 * 4)
check("rfb frame pixel", bgra[:4] == bytes([30, 20, 10, 0]))
client.tap(100, 200)
client.key(0xFF0D, down=True)
client.close()
thread.join(timeout=5)
check("rfb events sent", [e[0] for e in events] == ["pointer", "pointer", "pointer", "key"])

# --- pack install verification --------------------------------------
pack_src = os.path.join(tmp, "packsrc/arm-emulator-pack")
os.makedirs(os.path.join(pack_src, "bin"))
os.makedirs(os.path.join(pack_src, "guest"))
os.makedirs(os.path.join(pack_src, "lib/qemu"))
os.makedirs(os.path.join(pack_src, "share/qemu"))
for rel in ("bin/qemu-system-aarch64", "guest/Image",
            "guest/initramfs.cpio.gz", "lib/qemu/accel-tcg-x86_64.so",
            "lib/qemu/hw-display-virtio-gpu.so",
            "lib/qemu/hw-display-virtio-gpu-pci.so",
            "share/qemu/efi-virtio.rom"):
    with open(os.path.join(pack_src, rel), "wb") as f:
        f.write(b"fake-" + rel.encode())
os.chmod(os.path.join(pack_src, "bin/qemu-system-aarch64"), 0o755)
with open(os.path.join(pack_src, "pack.json"), "w") as f:
    json.dump({"name": "arm-emulator", "version": "0.1.0",
               "guestArch": "aarch64", "hostArch": "x86_64"}, f)
tar_path = os.path.join(tmp, "pack.tar.gz")
with tarfile.open(tar_path, "w:gz") as tar:
    tar.add(pack_src, arcname="arm-emulator-pack")
digest = hashlib.sha256(open(tar_path, "rb").read()).hexdigest()
pack_dst = os.path.join(tmp, "packs/arm-emulator")
try:
    emu.install_pack(tar_path, "0" * 64, pack_dst)
    check("pack sha mismatch refused", False)
except ValueError:
    check("pack sha mismatch refused", True)
result = emu.install_pack(tar_path, digest, pack_dst)
check("pack installed ready", result["ready"] is True)
check("pack status version", emu.pack_status(pack_dst)["version"] == "0.1.0")
check("missing pack honest",
      emu.pack_status(os.path.join(tmp, "nope"))["error"] == "pack-not-installed")

# --- QEMU modules + error surfacing (GF65 2026-12-22) -------------
check("pack status lists qemu modules",
      "accel-tcg-x86_64.so" in emu.pack_status(pack_dst)["qemuModules"])
env = emu.qemu_env(pack_dst)
check("qemu env sets QEMU_MODULE_DIR into pack",
      env.get("QEMU_MODULE_DIR") == os.path.join(pack_dst, "lib/qemu"))
check("qemu env sets LD_LIBRARY_PATH into pack",
      env.get("LD_LIBRARY_PATH", "").startswith(os.path.join(pack_dst, "lib")))
# A pack without accel modules (the 1.0.1 shape) is not ready.
nomod = os.path.join(tmp, "packs/no-modules")
os.makedirs(os.path.join(nomod, "bin"))
os.makedirs(os.path.join(nomod, "guest"))
for rel in ("bin/qemu-system-aarch64", "guest/Image",
            "guest/initramfs.cpio.gz"):
    with open(os.path.join(nomod, rel), "wb") as f:
        f.write(b"fake")
os.chmod(os.path.join(nomod, "bin/qemu-system-aarch64"), 0o755)
with open(os.path.join(nomod, "pack.json"), "w") as f:
    json.dump({"name": "arm-emulator", "version": "1.0.1",
               "guestArch": "aarch64", "hostArch": "x86_64"}, f)
nomod_status = emu.pack_status(nomod)
check("pack without accel module not ready",
      nomod_status["ready"] is False
      and any("accel" in m for m in nomod_status["missing"])
      and "Update pack" in nomod_status.get("hint", ""))
# Start failure surfaces the qemu.log tail, status keeps lastError.
emu.create_profile("phone-err")
with open(os.path.join(tmp, "emulators/phone-err/qemu.log"), "w") as f:
    f.write("qemu-system-aarch64: could not load module "
            "'accel-tcg-x86_64.so'\n")
check("qemu log tail surfaced",
      "could not load module" in emu.qemu_log_tail("phone-err"))
check("status lastError when stopped",
      "could not load module" in emu.status("phone-err").get("lastError", ""))
# build-pack module staging: fake module dir with a real .so shape
# (ldd on a text file yields no closure; accel assert must pass
# with accel present and fail without).
import importlib.util
spec_bp = importlib.util.spec_from_file_location(
    "build_pack", os.path.join(HERE, "build-pack.py"))
build_pack = importlib.util.module_from_spec(spec_bp)
spec_bp.loader.exec_module(build_pack)
modsrc = os.path.join(tmp, "qemu-modules")
os.makedirs(modsrc)
for name in ("accel-tcg-x86_64.so", "ui-console.so",
             "hw-display-virtio-gpu.so",
             "hw-display-virtio-gpu-pci.so"):
    with open(os.path.join(modsrc, name), "wb") as f:
        f.write(b"fake-module")
stage_root = os.path.join(tmp, "pack-stage")
os.makedirs(os.path.join(stage_root, "lib"))
staged = build_pack.stage_qemu_modules(
    "/usr/bin/qemu-system-aarch64", stage_root, explicit=modsrc)
check("build-pack stages accel module",
      "accel-tcg-x86_64.so" in staged
      and os.path.isfile(os.path.join(
          stage_root, "lib/qemu/accel-tcg-x86_64.so")))
empty_mods = os.path.join(tmp, "qemu-modules-empty")
os.makedirs(empty_mods)
with open(os.path.join(empty_mods, "ui-console.so"), "wb") as f:
    f.write(b"fake-module")
try:
    build_pack.stage_qemu_modules(
        "/usr/bin/qemu-system-aarch64", stage_root, explicit=empty_mods)
    check("build-pack refuses pack without accel module", False)
except SystemExit:
    check("build-pack refuses pack without accel module", True)

# --- one-tap default pack (Kevon 2026-12-22: no typing URL/hash) ---
src, sha = emu.resolve_install(None, None, machine="x86_64")
check("no-arg install resolves baked default pack",
      src == emu.DEFAULT_PACKS["x86_64"]["url"]
      and sha == emu.DEFAULT_PACKS["x86_64"]["sha256"]
      and len(sha) == 64 and src.startswith("https://"))
try:
    emu.resolve_install("https://example.invalid/pack.tar.gz", None)
    check("custom source without sha refused", False)
except ValueError:
    check("custom source without sha refused", True)
try:
    emu.resolve_install(None, None, machine="riscv64")
    check("unknown arch default refused honestly", False)
except ValueError as e:
    check("unknown arch default refused honestly", "riscv64" in str(e))
check("custom source with sha unchanged",
      emu.resolve_install(tar_path, digest) == (tar_path, digest))
missing = emu.pack_status(os.path.join(tmp, "nope2"))
check("missing pack hint is one-tap",
      "Install pack" in missing["hint"]
      and "--sha256" not in missing["hint"])
# Native bootstrap constants in sevyn.c must match the engine's.
sevyn_c = open(os.path.join(HERE, "..", "..", "update", "sevyn.c")).read()
check("sevyn.c default pack url in sync",
      emu.DEFAULT_PACKS["x86_64"]["url"] in sevyn_c)
check("sevyn.c default pack sha in sync",
      emu.DEFAULT_PACKS["x86_64"]["sha256"] in sevyn_c)
check("sevyn.c default pack size in sync",
      f'#define EMU_DEFAULT_PACK_SIZE {emu.DEFAULT_PACKS["x86_64"]["sizeBytes"]}'
      in sevyn_c)

# --- outdated / remove-pack / dedupe (GF65 2026-12-22) -------------
check("pack outdated vs default",
      emu.pack_outdated("1.0.1") is True
      and emu.pack_outdated(emu.DEFAULT_PACKS["x86_64"]["version"]) is False
      and emu.pack_outdated(None) is False)
old_status = emu.pack_status(nomod)  # 1.0.1, no modules
check("old pack status outdated + defaultPack",
      old_status["outdated"] is True
      and old_status["defaultPack"]["version"]
      == emu.DEFAULT_PACKS["x86_64"]["version"]
      and "Update pack" in old_status.get("hint", ""))
check("device modules required for ready",
      any("virtio-gpu" in m for m in old_status["missing"])
      and any("efi-virtio.rom" in m for m in old_status["missing"]))
# dedupe repeated QEMU errors
emu.create_profile("phone-dedupe")
with open(os.path.join(tmp, "emulators/phone-dedupe/qemu.log"), "w") as f:
    f.write("virtio-gpu-pci is not a valid device model\n" * 5
            + "failed to find romfile efi-virtio.rom\n")
tail = emu.qemu_log_tail("phone-dedupe")
check("qemu log tail deduped",
      tail.count("virtio-gpu-pci") == 1 and "efi-virtio" in tail)
# remove-pack: pack + .old/.staging gone, profiles untouched
rm_dst = os.path.join(tmp, "packs/to-remove")
os.makedirs(os.path.join(rm_dst, "bin"))
for suffix in (".old", ".staging"):
    os.makedirs(rm_dst + suffix)
res = emu.remove_pack(rm_dst)
check("remove-pack deletes pack/old/staging",
      res["removed"] is True and not os.path.exists(rm_dst)
      and not os.path.exists(rm_dst + ".old")
      and not os.path.exists(rm_dst + ".staging")
      and os.path.isdir(os.path.join(tmp, "emulators/phone-1")))
check("sevyn.c native pack-status outdated/remove-pack",
      "emu_remove_pack_native" in sevyn_c
      and '"outdated"' in sevyn_c.replace("\\", "")
      and "remove-pack" in sevyn_c)
app_tsx = open(os.path.join(HERE, "..", "..", "apps", "src",
                            "Emulator.tsx")).read()
check("app baked latest + update/delete buttons",
      "LATEST_PACK_VERSION" in app_tsx
      and "Update pack to" in app_tsx
      and "Delete pack" in app_tsx
      and emu.DEFAULT_PACKS["x86_64"]["version"] in app_tsx
      and "fresh guest has no passcode" in app_tsx
      and "Apply nightly first to update pack" in app_tsx)
# No-passcode guest (GF65 2026-12-23): PhoneShell must gate the
# pad on the passcode record, not host-verify availability.
phone_tsx = open(os.path.join(HERE, "..", "..", "shell", "src",
                              "PhoneShell.tsx")).read()
phone_model = open(os.path.join(HERE, "..", "..", "shell", "src",
                                "phone-shell-model.js")).read()
guest_builder = open(os.path.join(HERE, "build-guest-image.py")).read()
check("guest stages sevyn CLI at host exec path",
      '"usr/local/bin/sevyn"' in guest_builder
      and "--sevyn-cli" in guest_builder)
check("guest networking + phone app windows (GF65 2026-12-27)",
      "SEVYN_EMULATOR_NET_READY" in guest_builder
      and "udhcpc" in guest_builder
      and "etc/udhcpc.script" in guest_builder
      and "ca-certificates.crt" in guest_builder
      and "SEVYN_APP_WINDOW_WIDTH=384" in guest_builder
      and "SEVYN_APP_WINDOW_HEIGHT=832" in guest_builder)
appd_c = open(os.path.join(HERE, "..", "..", "loader",
                           "sevyn-appd.c")).read()
check("appd honours phone window override",
      'getenv("SEVYN_APP_WINDOW_WIDTH")' in appd_c
      and 'getenv("SEVYN_APP_WINDOW_HEIGHT")' in appd_c)
check("phone shell no-passcode tap-to-unlock gate",
      "sevyn lock status" in phone_tsx
      and "Tap to unlock" in phone_tsx
      and "parsePasscodeStatus" in phone_model
      and "lockTapAction" in phone_model
      and "startOnboarding" in phone_model)

# --- guest builder: module resolution + cpio ------------------------
import importlib.util
spec = importlib.util.spec_from_file_location(
    "build_guest", os.path.join(HERE, "build-guest-image.py"))
build_guest = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build_guest)
mods = os.path.join(tmp, "modules")
os.makedirs(os.path.join(mods, "kernel/drivers"))
dep_lines = []
for name in build_guest.MODULES:
    rel = f"kernel/drivers/{name}.ko"
    with open(os.path.join(mods, rel), "wb") as f:
        f.write(b"\x7fELF fake " + name.encode())
    dep_lines.append(f"{rel}:")
# virtio_gpu depends on drm (dependency must come first)
dep_lines = [l if not l.startswith("kernel/drivers/virtio_gpu")
             else "kernel/drivers/virtio_gpu.ko: kernel/drivers/drm.ko"
             for l in dep_lines]
with open(os.path.join(mods, "modules.dep"), "w") as f:
    f.write("\n".join(dep_lines) + "\n")
ordered = build_guest.resolve_modules(mods)
check("module deps ordered",
      ordered.index("kernel/drivers/drm.ko")
      < ordered.index("kernel/drivers/virtio_gpu.ko"))
root = os.path.join(tmp, "rootfs")
os.makedirs(os.path.join(root, "bin"))
with open(os.path.join(root, "init"), "w") as f:
    f.write("#!/bin/sh\n")
os.chmod(os.path.join(root, "init"), 0o755)
cpio = os.path.join(tmp, "initramfs.cpio.gz")
build_guest.write_cpio_gz(root, cpio)
import gzip
raw = gzip.open(cpio, "rb").read()
check("cpio magic + init + trailer",
      raw[:6] == b"070701" and b"init" in raw and b"TRAILER!!!" in raw)

# --- guest app provisioning (GF65 2026-12-25: no apps) ------------
# Same laptop pristine bundles + trusted keys + shell icons +
# appd/loader staged, or the builder refuses. Fake .sevyn bundles
# (zip: manifest.json + app.hbc) stand in for make-bundles.py
# output; icons stage from the real repo tree.
import zipfile as _zipfile
pristine_src = os.path.join(tmp, "pristine")
os.makedirs(pristine_src)


def fake_bundle(app_id, manifest_id=None, with_hbc=True):
    path = os.path.join(pristine_src, app_id + ".sevyn")
    with _zipfile.ZipFile(path, "w") as z:
        z.writestr("manifest.json", json.dumps(
            {"id": manifest_id or app_id, "name": app_id.title(),
             "version": "1.0.0", "build": 1, "entry": "app.hbc"}))
        if with_hbc:
            z.writestr("app.hbc", b"fake-hbc-" + app_id.encode())
    return path


for _id in build_guest.CORE_PRISTINE_IDS + ["notes", "installer"]:
    fake_bundle(_id)
guest_root = os.path.join(tmp, "guest-rootfs")
os.makedirs(guest_root)
staged = build_guest.stage_pristine(guest_root, pristine_src)
check("pristine core bundles staged byte-identical",
      {s["id"] for s in staged}
      == set(build_guest.CORE_PRISTINE_IDS) | {"notes", "installer"}
      and all(open(os.path.join(
          guest_root, "usr/share/sevyn/pristine", s["id"] + ".sevyn"),
          "rb").read()
          == open(os.path.join(pristine_src, s["id"] + ".sevyn"),
                  "rb").read() for s in staged))
os.remove(os.path.join(pristine_src, "store.sevyn"))
try:
    build_guest.stage_pristine(guest_root, pristine_src)
    check("missing core bundle refused", False)
except SystemExit as e:
    check("missing core bundle refused", "store" in str(e))
fake_bundle("store", manifest_id="not-store")
try:
    build_guest.stage_pristine(guest_root, pristine_src)
    check("manifest id mismatch refused", False)
except SystemExit:
    check("manifest id mismatch refused", True)
fake_bundle("store", with_hbc=False)
try:
    build_guest.stage_pristine(guest_root, pristine_src)
    check("bundle without app.hbc refused", False)
except SystemExit:
    check("bundle without app.hbc refused", True)
fake_bundle("store")
try:
    build_guest.stage_pristine(guest_root, os.path.join(tmp, "nope"))
    check("missing pristine dir refused", False)
except SystemExit:
    check("missing pristine dir refused", True)
# Trusted keys: image key + repo official key, validated + deduped.
keys_src = os.path.join(tmp, "trusted")
os.makedirs(keys_src)
_raw_key = bytes(range(32))
_key_id = hashlib.sha256(_raw_key).hexdigest()[:16]
with open(os.path.join(keys_src, _key_id + ".pub"), "wb") as f:
    f.write(_raw_key)
official_dir = os.path.join(HERE, "..", "..", "image", "trusted-keys")
staged_keys = build_guest.stage_trusted_keys(
    guest_root, [keys_src, official_dir, keys_src])
check("trusted keys staged (image + official, deduped)",
      _key_id in staged_keys and len(staged_keys) == 2
      and os.path.isfile(os.path.join(
          guest_root, "usr/share/sevyn/trusted-keys", _key_id + ".pub")))
bad_keys = os.path.join(tmp, "trusted-bad")
os.makedirs(bad_keys)
with open(os.path.join(bad_keys, "deadbeefdeadbeef.pub"), "wb") as f:
    f.write(b"short")
try:
    build_guest.stage_trusted_keys(guest_root, [bad_keys])
    check("invalid trusted key refused", False)
except SystemExit:
    check("invalid trusted key refused", True)
try:
    build_guest.stage_trusted_keys(guest_root, [os.path.join(tmp, "nope")])
    check("missing trusted-keys dir refused", False)
except SystemExit:
    check("missing trusted-keys dir refused", True)
# Shell icons from the real repo tree (light+dark+symbols+file).
icon_count = build_guest.stage_shell_icons(
    guest_root, os.path.join(HERE, "..", "..", "shell", "icons"))
check("shell icons staged light+dark core + symbols",
      icon_count > 200
      and all(os.path.isfile(os.path.join(
          guest_root, "usr/share/sevyn/shell/icons", mode,
          app_id + ".png"))
          for app_id in build_guest.CORE_PRISTINE_IDS
          for mode in ("light", "dark"))
      and os.path.isdir(os.path.join(
          guest_root, "usr/share/sevyn/shell/icons/symbols"))
      and os.path.isdir(os.path.join(
          guest_root, "usr/share/sevyn/shell/file-icons")))
try:
    build_guest.stage_shell_icons(guest_root, keys_src)
    check("missing shell icons refused", False)
except SystemExit:
    check("missing shell icons refused", True)
# Builder CLI: provisioning inputs are required, not optional.
check("guest builder requires appd/loader/pristine/trusted-keys",
      all(flag in guest_builder for flag in
          ('"--sevyn-appd", required=True',
           '"--sevyn-loader", required=True',
           '"--pristine-dir", required=True',
           '"--trusted-keys-dir", required=True'))
      and '"usr/local/bin/sevyn-appd"' in guest_builder
      and '"usr/local/bin/sevyn-loader"' in guest_builder
      and 'manifest["browserWebd"] = False' in guest_builder
      and '"unzip" not in applets' in guest_builder)
# Init: bind before appd, appd before Genesis, serial verdicts,
# volatile honesty, Browser webd-absent honesty.
_init = build_guest.INIT
check("init binds apps dir before appd, appd before Genesis",
      _init.index("mount -o bind /data/sevyn/apps /var/lib/sevyn/apps")
      < _init.index("/usr/local/bin/sevyn-appd")
      < _init.index("sevyn-compositor"))
check("init APPS_READY count + APPS_FAILED loud",
      "SEVYN_EMULATOR_APPS_READY count=" in _init
      and "SEVYN_EMULATOR_APPS_FAILED" in _init
      and "/run/sevyn-apps.sock" in _init
      and "registry.json" in _init)
check("init volatile marker + browser webd-absent honest",
      "/run/sevyn-apps-volatile" in _init
      and "SEVYN_EMULATOR_BROWSER unavailable=webd-absent" in _init)
check("init software GL before appd (app hosts inherit)",
      _init.index("LIBGL_ALWAYS_SOFTWARE=1")
      < _init.index("/usr/local/bin/sevyn-appd"))

# --- display-inactive honesty (GF65 2026-12-22, pack 1.0.4) -------
# Serial verdict parsing: gles lock-ready vs inactive vs booting.
st = emu.parse_serial_status(
    b"SEVYN_EMULATOR_GENESIS attempt=1 renderer=gles\n"
    b"SEVYN_EMULATOR_LOCK_READY renderer=gles\n")
check("serial gles lock-ready displayActive",
      st["lockReady"] is True and st["displayActive"] is True
      and st["renderer"] == "gles")
st = emu.parse_serial_status(
    b"SEVYN_EMULATOR_GENESIS attempt=1 renderer=pixman\n"
    b"SEVYN_EMULATOR_GENESIS attempt=2 renderer=pixman\n"
    b"SEVYN_EMULATOR_DISPLAY_INACTIVE renderer=pixman\n"
    b"SEVYN_EMULATOR_DISPLAY_INACTIVE renderer=pixman host=ready\n")
check("serial pixman display inactive, never lock-ready",
      st["lockReady"] is False and st["displayActive"] is False
      and st["renderer"] == "pixman")
st = emu.parse_serial_status(b"SEVYN_EMULATOR_INIT starting\n")
check("serial booting displayActive unknown",
      st["lockReady"] is False and st["displayActive"] is None)
st = emu.parse_serial_status(b"SEVYN_EMULATOR_LOCK_READY\n")
check("serial old-pack lock-ready still honoured",
      st["lockReady"] is True and st["displayActive"] is True)
st = emu.parse_serial_status(
    b"SEVYN_EMULATOR_LOCK_READY\n"
    b"SEVYN_EMULATOR_DISPLAY_INACTIVE renderer=none host=failed\n")
check("serial inactive after lock wins (latest verdict)",
      st["lockReady"] is False and st["displayActive"] is False)
# Placeholder detection: QEMU inactive text on black at correct
# geometry vs a painted lock screen.
placeholder = bytearray(384 * 832 * 4)
for px in range(0, 384 * 832, 4000):  # sparse white text pixels
    placeholder[px * 4:px * 4 + 3] = b"\xff\xff\xff"
check("placeholder frame detected",
      emu.frame_placeholder_like(384, 832, bytes(placeholder)) is True)
check("all-black frame placeholder-like",
      emu.frame_placeholder_like(384, 832, bytes(384 * 832 * 4)) is True)
lock = bytes([200, 120, 60, 255]) * (384 * 832)
check("painted lock frame not placeholder",
      emu.frame_placeholder_like(384, 832, lock) is False)
dark_ui = bytearray(384 * 832 * 4)
for px in range(0, 384 * 832, 7):  # dark UI, plenty non-black
    dark_ui[px * 4:px * 4 + 3] = bytes([30, 30, 40])
check("dark painted UI not placeholder",
      emu.frame_placeholder_like(384, 832, bytes(dark_ui)) is False)
# Guest init: software GL before Genesis, gles gate + retry,
# LOCK_READY only when display active.
init_src = build_guest.INIT
check("init software GL exported before Genesis",
      init_src.index("LIBGL_ALWAYS_SOFTWARE=1")
      < init_src.index("sevyn-compositor")
      and init_src.index("MESA_LOADER_DRIVER_OVERRIDE=kms_swrast")
      < init_src.index("sevyn-compositor"))
check("init waits renderer=gles with one retry",
      "renderer=gles" in init_src and "attempt" in init_src
      and "SEVYN_EMULATOR_RETRY" in init_src)
check("init honest DISPLAY_INACTIVE + gated LOCK_READY",
      "SEVYN_EMULATOR_DISPLAY_INACTIVE" in init_src
      and 'LOCK_OK" = "1"' in init_src
      and "/sys/class/drm/" in init_src)
check("app display-inactive status text",
      "display inactive" in app_tsx and "displayActive" in app_tsx)

# --- display-inactive recurrence (GF65 2026-12-23, pack 1.0.5) --
# INIT resets the verdict (Reset appends to the same serial file).
st = emu.parse_serial_status(
    b"SEVYN_EMULATOR_INIT starting boot=aaa pack=1.0.4\n"
    b"SEVYN_EMULATOR_LOCK_READY renderer=gles boot=aaa\n"
    b"SEVYN_EMULATOR_INIT starting boot=aaa pack=1.0.4\n")
check("serial INIT after lock resets to booting (Reset honest)",
      st["lockReady"] is False and st["displayActive"] is None)
st = emu.parse_serial_status(
    b"SEVYN_EMULATOR_LOCK_READY renderer=gles boot=aaa\n"
    b"SEVYN_EMULATOR_GUEST_EXITED boot=aaa\n")
check("serial GUEST_EXITED clears lock-ready",
      st["lockReady"] is False and st["displayActive"] is None)
st = emu.parse_serial_status(
    b"SEVYN_EMULATOR_LOCK_READY renderer=gles boot=aaa\n"
    b"SEVYN_EMULATOR_LOCK_FAILED boot=aaa\n"
    b"SEVYN_EMULATOR_DISPLAY_INACTIVE renderer=gles boot=aaa\n")
check("serial LOCK_FAILED + inactive never lock-ready",
      st["lockReady"] is False and st["displayActive"] is False)
# Boot binding: another boot's verdict is ignored entirely.
st = emu.parse_serial_status(
    b"SEVYN_EMULATOR_INIT starting boot=old pack=1.0.4\n"
    b"SEVYN_EMULATOR_LOCK_READY renderer=gles boot=old\n",
    expected_boot="new")
check("serial verdict from other boot ignored",
      st["lockReady"] is False and st["displayActive"] is None)
st = emu.parse_serial_status(
    b"SEVYN_EMULATOR_INIT starting boot=new pack=1.0.5\n"
    b"SEVYN_EMULATOR_LOCK_READY renderer=gles boot=new pack=1.0.5 "
    b"present=host-first-frame drm=on\n",
    expected_boot="new")
check("serial verdict from this boot honoured + pack bound",
      st["lockReady"] is True and st["bootId"] == "new"
      and st["packVersion"] == "1.0.5")
# install-pack refuses while a guest runs (before any download).
# Fake a running guest: state pid = this test process is not
# QEMU, so running_pid's cmdline guard rejects it; use a real
# qemu-named sleeper via a copied /bin/sleep named correctly.
import shutil as _sh
fake_qemu = os.path.join(tmp, "qemu-system-aarch64")
_sh.copy("/bin/sleep", fake_qemu)
emu.create_profile("phone-running")
sleeper = subprocess.Popen([fake_qemu, "60"])
try:
    with open(os.path.join(tmp, "emulators/phone-running/state.json"),
              "w") as f:
        json.dump({"pid": sleeper.pid, "bootId": "testboot",
                   "packVersion": "1.0.4", "started": 1}, f)
    check("running guest detected", emu.running_guests() == ["phone-running"])
    try:
        emu.install_pack(tar_path, digest, pack_dst)
        check("install-pack refused while running", False)
    except ValueError as e:
        check("install-pack refused while running",
              "stop emulator" in str(e) and "updating" in str(e))
    try:
        emu.remove_pack(pack_dst)
        check("remove-pack refused while running", False)
    except ValueError as e:
        check("remove-pack refused while running", "deleting" in str(e))
    st = emu.status("phone-running")
    check("status carries boot/pack binding",
          st["bootId"] == "testboot" and st["packVersion"] == "1.0.4"
          and st["running"] is True)
finally:
    sleeper.kill()
    sleeper.wait()
check("stopped guest never lock-ready in status",
      emu.status("phone-running")["lockReady"] is False)
# Log rotation keeps one generation, fresh file absent after.
with open(os.path.join(tmp, "emulators/phone-1/serial.log"), "w") as f:
    f.write("old verdict\n")
emu.rotate_log("phone-1", "serial.log")
check("start rotates serial log",
      open(os.path.join(tmp, "emulators/phone-1/serial.log.prev")).read()
      == "old verdict\n"
      and not os.path.exists(
          os.path.join(tmp, "emulators/phone-1/serial.log")))
# Reset offset: pre-reset verdict invisible, post-reset counts.
emu.create_profile("phone-reset")
with open(os.path.join(tmp, "emulators/phone-reset/serial.log"), "w") as f:
    f.write("SEVYN_EMULATOR_INIT boot=b1 pack=1.0.5\n"
            "SEVYN_EMULATOR_LOCK_READY renderer=gles boot=b1\n")
with open(os.path.join(tmp, "emulators/phone-reset/state.json"), "w") as f:
    json.dump({"pid": None, "bootId": "b1", "serialOffset":
               os.path.getsize(os.path.join(
                   tmp, "emulators/phone-reset/serial.log"))}, f)
check("reset offset hides pre-reset lock-ready",
      emu.serial_status("phone-reset")["lockReady"] is False)
with open(os.path.join(tmp, "emulators/phone-reset/serial.log"), "a") as f:
    f.write("SEVYN_EMULATOR_INIT boot=b1 pack=1.0.5\n")
check("post-reset INIT reads booting",
      emu.serial_status("phone-reset")["displayActive"] is None)
# Guest init present-proof + joint retry + boot echo.
check("init echoes boot/pack from cmdline",
      "sevyn.emulator_boot=" in init_src
      and "SEVYN_EMULATOR_INIT starting boot=" in init_src)
check("init LOCK_READY gated on first-present + drm dpms",
      "SEVYN_FIRST_FRAME_FILE=/tmp/first-frame" in init_src
      and "wait_present" in init_src and "dpms" in init_src
      and "present=host-first-frame" in init_src)
check("init joint Genesis+host retry once + diagnostics",
      "SEVYN_EMULATOR_RETRY joint" in init_src
      and "stop_stack" in init_src
      and "SEVYN_EMULATOR_DIAG" in init_src
      and "sevyn-host.log tail" in init_src)
check("argv carries boot/pack binding",
      "sevyn.emulator_boot=abc" in " ".join(
          emu.qemu_argv("/packs/arm", "phone-1", profile,
                        boot_id="abc", pack_version="1.0.5"))
      and "sevyn.emulator_pack=1.0.5" in " ".join(
          emu.qemu_argv("/packs/arm", "phone-1", profile,
                        boot_id="abc", pack_version="1.0.5")))
check("native install-pack running guard",
      "emu_running_guest" in sevyn_c
      and "before " in sevyn_c and "updating the pack" in sevyn_c)
check("reset is stop+fresh start, not QMP system_reset (-no-reboot exits)",
      "stop(pid_, force=True)" in open(
          os.path.join(HERE, "sevyn_emulator.py")).read())
check("app consumes frame verdict + stop-first update + log panel",
      "placeholderLike" in app_tsx and "lockUp" in app_tsx
      and "Stop first to update pack" in app_tsx
      and "Show serial log" in app_tsx
      and "renderer=" in app_tsx)

# --- CLI surface ------------------------------------------------------
env = dict(os.environ)
out = subprocess.run([sys.executable, os.path.join(HERE, "sevyn_emulator.py"),
                      "--pack", pack_dst, "pack-status"],
                     capture_output=True, text=True, env=env)
check("cli pack-status json",
      out.returncode == 0 and json.loads(out.stdout)["ready"] is True)
out = subprocess.run([sys.executable, os.path.join(HERE, "sevyn_emulator.py"),
                      "status", "phone-1"],
                     capture_output=True, text=True, env=env)
st = json.loads(out.stdout)
check("cli status honest not-running",
      st["exists"] is True and st["running"] is False
      and st["lockReady"] is False)

# --- simulator kind (native-arch, Apple Simulator model) -----------
sim = emu.create_profile("phone-sim", kind="simulator")
check("simulator profile kind", sim["kind"] == "simulator")
sargv = emu.qemu_argv("/packs/sim", "phone-sim", sim)
sjoined = " ".join(sargv)
for needle in ("qemu-system-x86_64", "-machine q35", "-vga none",
               "console=ttyS0", "sevyn.simulator=1",
               "virtio-gpu-pci,xres=384,yres=832",
               "/packs/sim/guest/Image"):
    check(f"simulator argv has {needle}", needle in sjoined)
check("simulator accel kvm native",
      emu.accel("simulator", machine="x86_64", kvm=True)[0] == "kvm")
acc, label = emu.accel("simulator", machine="x86_64", kvm=False)
check("simulator no-kvm honest tcg label",
      acc == "tcg" and "no /dev/kvm" in label)
acc, label = emu.accel("simulator", machine="aarch64", kvm=True)
check("simulator foreign host honest slow label",
      acc == "tcg" and "foreign" in label)
check("simulator pack dir separate",
      emu.pack_dir(kind="simulator").endswith("packs/phone-simulator"))
sim_pack = emu.default_pack("x86_64", kind="simulator")
check("simulator default pack baked",
      sim_pack is not None and sim_pack["version"] == "1.0.0"
      and emu.resolve_install(None, None, machine="x86_64",
                              kind="simulator")
      == (sim_pack["url"], sim_pack["sha256"])
      and sim_pack["url"] in sevyn_c
      and sim_pack["sha256"] in sevyn_c
      and f'#define SIM_DEFAULT_PACK_SIZE {sim_pack["sizeBytes"]}'
      in sevyn_c
      and sim_pack["version"] in app_tsx)
# Regression (GF65 2026-12-26): the native install-pack default
# selection in sevyn.c had an unbraced else, so
# `sha = EMU_DEFAULT_PACK_SHA256;` ran unconditionally and
# overwrote the simulator sha with the ARM pack sha — the
# downloaded simulator pack (correct bytes/sha) then failed
# verification against the wrong pack. Constants agreeing is
# not enough; the selection must stay braced per kind.
_install = sevyn_c.split("emu_install_pack_native", 1)[1]
check("native install-pack sha selection braced per kind",
      "} else {" in _install
      and "source = EMU_DEFAULT_PACK_URL;\n"
          "            sha = EMU_DEFAULT_PACK_SHA256;" in _install
      and "} else\n#ifdef EMU_DEFAULT_PACK_URL\n"
          "        source = EMU_DEFAULT_PACK_URL;" not in _install
      and "expected %s, got %s" in _install)
check("simulator pack size in sync with app",
      str(sim_pack["sizeBytes"]) in app_tsx)
# KVM host modules must be staged or /dev/kvm never appears on
# bare metal and the simulator silently falls back to TCG
# (GF65 2026-12-26 perfLabel). Init tolerates insmod failure,
# so staging both vendor modules is safe on either CPU.
_image_sh = open(os.path.join(
    HERE, "..", "..", "image", "build-genesis-image.sh")).read()
_stage = _image_sh.split(
    'python3 "$ROOT/image/stage-modules.py"', 1)[1].split("\n\n", 1)[0]
check("image stages kvm host modules",
      all(f" {m} " in f" {_stage} " or f" {m}\\" in _stage
          for m in ("kvm", "kvm-intel", "kvm-amd")))
check("guest builder arch param + simulator marker",
      "--arch" in open(os.path.join(HERE, "build-guest-image.py")).read()
      and "SEVYN_SIMULATOR_INIT" in open(
          os.path.join(HERE, "build-guest-image.py")).read())
check("pack builder kind param",
      "--kind" in open(os.path.join(HERE, "build-pack.py")).read())


print(f"\n{len(failures)} failures" if failures else "\nall emulator tests ok")
sys.exit(1 if failures else 0)
