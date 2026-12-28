#!/usr/bin/env python3
"""Assemble an on-demand phone pack (ARM Emulator / Phone Simulator).

The pack is a versioned, sha256-manifested tarball the user
downloads from the Store / dev tools — QEMU and the guest image
are never in the base SevynOS image (initramfs budget). Layout:

  arm-emulator-pack/
    pack.json                 name/version/arch + per-file sha256
    bin/qemu-system-aarch64   QEMU for the HOST arch (x86_64 pack
                              runs TCG on the GF65; aarch64 pack
                              gets KVM on ARM hosts)
    lib/                      QEMU shared-library closure
    lib/qemu/*.so             QEMU dlopen modules (accel/ui/block/
                              audio backends — NOT in the ldd
                              closure; without them QEMU exits
                              early on hosts with no system QEMU,
                              GF65 2026-12-22 pack 1.0.1)
    share/qemu/               QEMU data (keymaps, firmware blobs)
    guest/Image               arm64 kernel
    guest/initramfs.cpio.gz   arm64 SevynOS guest rootfs
    engine/sevyn_emulator.py  the `sevyn emulator` backend
    engine/rfb.py
    bin/python3               the engine's interpreter (the base
                              SevynOS image has no python3; the
                              native sevyn.c bootstrap installs
                              the pack, then execs the engine
                              with this python)
    lib/libpython3.*.so.*     + lib/python3.*/ stdlib (trimmed:
                              no test/idle/tkinter/turtledemo)

QEMU comes from --qemu (a system qemu-system-aarch64; its ldd
closure and /usr/share/qemu are staged) so CI builds the pack
from the distro QEMU it just boot-tested — the pack ships exactly
what was proven, no untested rebuild.
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from importlib import import_module  # noqa: E402

guest_builder = None  # ldd_closure is duplicated tiny below on purpose


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def ldd_closure(binary):
    out = subprocess.run(["ldd", binary], capture_output=True, text=True)
    libs = []
    for line in out.stdout.splitlines():
        line = line.strip()
        if "=> not found" in line:
            raise SystemExit(f"unresolved library for {binary}: {line}")
        if "=>" in line:
            path = line.split("=>")[1].strip().split(" ")[0]
            if path.startswith("/"):
                libs.append(path)
        elif line.startswith("/"):
            libs.append(line.split(" ")[0])
    return libs


# Stdlib subtrees the engine never imports; trimming them keeps
# the pack download honest-sized. Everything else ships so an
# engine import can never die on a missing stdlib module on a
# device with no system python to fall back on.
PYTHON_STDLIB_TRIM = {"test", "idlelib", "tkinter", "turtledemo",
                      "ensurepip", "lib2to3", "__pycache__"}


def stage_python(python, root):
    """Stage bin/python3 + libpython + stdlib into the pack.

    Layout mirrors a PYTHONHOME prefix: bin/python3 with
    lib/python3.<minor>/ beside it, which is exactly how the
    interpreter resolves its stdlib when sevyn.c sets
    PYTHONHOME=<pack>. libpython + the binary's other ldd libs
    land in lib/ (sevyn.c prepends <pack>/lib to
    LD_LIBRARY_PATH). The staged interpreter is smoke-run with
    PYTHONHOME=<stage> importing the engine's module set, so a
    pack whose python cannot run the engine fails the build,
    never the user's Install tap."""
    import sysconfig
    real = os.path.realpath(python)
    if not os.path.isfile(real):
        raise SystemExit(f"python not found: {python}")
    shutil.copy2(real, os.path.join(root, "bin/python3"))
    os.chmod(os.path.join(root, "bin/python3"), 0o755)
    for lib in ldd_closure(real):
        dst = os.path.join(root, "lib", os.path.basename(lib))
        if not os.path.exists(dst):
            shutil.copy2(os.path.realpath(lib), dst)
    stdlib = sysconfig.get_path("stdlib")
    version = f"python{sys.version_info.major}.{sys.version_info.minor}"
    if os.path.basename(stdlib) != version:
        raise SystemExit(f"stdlib {stdlib} is not {version}")
    # lib-dynload .so files link libssl/libcrypto/libz etc.; stage
    # their closure too or _ssl/_hashlib die at import on device.
    dynload = os.path.join(stdlib, "lib-dynload")
    if os.path.isdir(dynload):
        for name in sorted(os.listdir(dynload)):
            if name.endswith(".so"):
                for lib in ldd_closure(os.path.join(dynload, name)):
                    dst = os.path.join(root, "lib",
                                       os.path.basename(lib))
                    if not os.path.exists(dst):
                        shutil.copy2(os.path.realpath(lib), dst)

    def ignore(_dir, names):
        return [n for n in names if n in PYTHON_STDLIB_TRIM]

    # Dereference: Ubuntu stdlib has absolute symlinks
    # (sitecustomize.py -> /etc/...) that ship nothing.
    shutil.copytree(stdlib, os.path.join(root, "lib", version),
                    symlinks=False, ignore=ignore,
                    ignore_dangling_symlinks=True)
    env = dict(os.environ, PYTHONHOME=root,
               LD_LIBRARY_PATH=os.path.join(root, "lib"))
    smoke = subprocess.run(
        [os.path.join(root, "bin/python3"), "-c",
         "import argparse, hashlib, json, platform, re, shutil, "
         "signal, socket, ssl, struct, subprocess, tarfile, "
         "urllib.request, zlib; print('pack python ok')"],
        capture_output=True, text=True, env=env)
    if smoke.returncode != 0 or "pack python ok" not in smoke.stdout:
        raise SystemExit("staged pack python cannot import the "
                         f"engine module set: {smoke.stderr[-500:]}")
    print(f"pack python staged: {real} + {version} stdlib "
          f"(trimmed {sorted(PYTHON_STDLIB_TRIM)})")


def find_qemu_modules(qemu, explicit=None):
    """QEMU's dlopen module dir for this binary. Distro layout is
    /usr/lib/<triplet>/qemu; also try lib/qemu beside the binary
    prefix. Returns the dir or None."""
    candidates = []
    if explicit:
        candidates.append(explicit)
    prefix = os.path.dirname(os.path.dirname(os.path.realpath(qemu)))
    for base in (prefix, "/usr", "/usr/local"):
        for libdir in ("lib/x86_64-linux-gnu", "lib/aarch64-linux-gnu",
                       "lib64", "lib"):
            candidates.append(os.path.join(base, libdir, "qemu"))
    for cand in candidates:
        if os.path.isdir(cand) and any(
                n.endswith(".so") for n in os.listdir(cand)):
            return cand
    return None


def stage_qemu_modules(qemu, root, explicit=None):
    """Stage QEMU dlopen modules into lib/qemu + their ldd closure
    into lib/. The engine sets QEMU_MODULE_DIR=<pack>/lib/qemu.
    Fail the build when no accel module is staged — a pack that
    cannot start QEMU on a host without system QEMU must never
    ship again (pack 1.0.1, GF65 Start -> stopped silently)."""
    moddir = find_qemu_modules(qemu, explicit)
    if not moddir:
        raise SystemExit(
            "QEMU module dir not found (looked beside the qemu "
            "binary and under /usr/lib/*/qemu); pass "
            "--qemu-modules <dir> — the pack must carry QEMU's "
            "dlopen modules, they are not in the ldd closure")
    dst_dir = os.path.join(root, "lib", "qemu")
    os.makedirs(dst_dir, exist_ok=True)
    staged = []
    for name in sorted(os.listdir(moddir)):
        if not name.endswith(".so"):
            continue
        src = os.path.join(moddir, name)
        shutil.copy2(os.path.realpath(src), os.path.join(dst_dir, name))
        staged.append(name)
        for lib in ldd_closure(src):
            dst = os.path.join(root, "lib", os.path.basename(lib))
            if not os.path.exists(dst):
                shutil.copy2(os.path.realpath(lib), dst)
    accel = [n for n in staged if n.startswith("accel-")]
    if not accel:
        raise SystemExit(
            f"no accel-*.so QEMU module staged from {moddir} "
            f"(staged: {staged}); QEMU would exit early on device")
    # Device models too (pack 1.0.2 GF65: accel staged but
    # virtio-gpu-pci/virtio-net-pci "not a valid device model"
    # — those modules live in separate distro packages the
    # build host may not have installed).
    for name in ("hw-display-virtio-gpu.so",
                 "hw-display-virtio-gpu-pci.so"):
        if name not in staged:
            raise SystemExit(
                f"{name} QEMU device module not staged from "
                f"{moddir} (staged: {staged}); install the distro "
                "QEMU device-module packages on the build host")
    print(f"qemu modules staged: {len(staged)} from {moddir} "
          f"(accel: {', '.join(accel)})")
    return staged


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--qemu", required=True,
                    help="qemu-system-aarch64 binary for the host arch")
    ap.add_argument("--qemu-share", default="/usr/share/qemu")
    ap.add_argument("--qemu-modules", default=None,
                    help="QEMU dlopen module dir (default: auto-detect "
                         "/usr/lib/<triplet>/qemu beside --qemu)")
    ap.add_argument("--guest", required=True,
                    help="guest dir from build-guest-image.py")
    ap.add_argument("--version", required=True)
    ap.add_argument("--kind", choices=("emulator", "simulator"),
                    default="emulator",
                    help="emulator = aarch64 guest pack, simulator = "
                         "native x86_64 guest pack (KVM)")
    ap.add_argument("--host-arch", required=True,
                    help="x86_64 or aarch64 (the arch QEMU runs on)")
    ap.add_argument("--out", required=True, help="output .tar.gz")
    ap.add_argument("--python", default=sys.executable,
                    help="python3 binary to stage as bin/python3 "
                         "(default: the interpreter running this)")
    args = ap.parse_args()

    for label, path in [("qemu", args.qemu),
                        ("guest kernel", os.path.join(args.guest, "Image")),
                        ("guest initramfs",
                         os.path.join(args.guest, "initramfs.cpio.gz"))]:
        if not os.path.isfile(path):
            raise SystemExit(f"{label} not found: {path}")

    pack_name = ("arm-emulator" if args.kind == "emulator"
                 else "phone-simulator")
    guest_arch = "aarch64" if args.kind == "emulator" else "x86_64"
    qemu_name = f"qemu-system-{guest_arch}"
    stage = args.out + ".stage"
    shutil.rmtree(stage, ignore_errors=True)
    root = os.path.join(stage, pack_name + "-pack")
    for d in ("bin", "lib", "guest", "engine"):
        os.makedirs(os.path.join(root, d))

    shutil.copy2(args.qemu, os.path.join(root, "bin", qemu_name))
    os.chmod(os.path.join(root, "bin", qemu_name), 0o755)
    for lib in ldd_closure(args.qemu):
        real = os.path.realpath(lib)
        dst = os.path.join(root, "lib", os.path.basename(lib))
        if not os.path.exists(dst):
            shutil.copy2(real, dst)
        # Keep the soname symlink name too when it differs.
        link = os.path.join(root, "lib", os.path.basename(lib))
        if os.path.basename(real) != os.path.basename(lib):
            real_dst = os.path.join(root, "lib", os.path.basename(real))
            if not os.path.exists(real_dst):
                shutil.copy2(real, real_dst)
            if os.path.lexists(link):
                os.unlink(link)
            os.symlink(os.path.basename(real), link)
    stage_qemu_modules(args.qemu, root, args.qemu_modules)
    if os.path.isdir(args.qemu_share):
        # Dereference: /usr/share/qemu/efi-virtio.rom is an
        # absolute symlink into /usr/lib/ipxe — shipping the
        # link ships nothing on device (pack 1.0.2 GF65).
        shutil.copytree(args.qemu_share, os.path.join(root, "share/qemu"),
                        symlinks=False, ignore_dangling_symlinks=True)
    # virtio-net loads efi-virtio.rom from the QEMU data dir
    # (GF65 pack 1.0.2: "failed to find romfile efi-virtio.rom").
    # It may live beside the share dir (ipxe-qemu package);
    # stage it into share/qemu and fail the build without it.
    rom_dst = os.path.join(root, "share/qemu/efi-virtio.rom")
    if os.path.islink(rom_dst) or not os.path.isfile(rom_dst):
        if os.path.islink(rom_dst):
            os.unlink(rom_dst)
        for cand in (os.path.join(args.qemu_share, "efi-virtio.rom"),
                     "/usr/share/qemu/efi-virtio.rom",
                     "/usr/lib/ipxe/qemu/efi-virtio.rom",
                     "/usr/share/ipxe/qemu/efi-virtio.rom"):
            if os.path.isfile(cand):
                os.makedirs(os.path.dirname(rom_dst), exist_ok=True)
                shutil.copy2(os.path.realpath(cand), rom_dst)
                break
    if not os.path.isfile(rom_dst):
        raise SystemExit(
            "efi-virtio.rom not found in QEMU share dir "
            f"{args.qemu_share} or ipxe dirs; virtio-net would "
            "fail on device — install ipxe-qemu on the build host")
    for name in ("Image", "initramfs.cpio.gz", "guest-manifest.json"):
        src = os.path.join(args.guest, name)
        if os.path.isfile(src):
            shutil.copy2(src, os.path.join(root, "guest", name))
    here = os.path.dirname(os.path.abspath(__file__))
    for name in ("sevyn_emulator.py", "rfb.py"):
        shutil.copy2(os.path.join(here, name),
                     os.path.join(root, "engine", name))
    stage_python(args.python, root)

    for dirpath, dirnames, filenames in os.walk(root):
        for name in dirnames + filenames:
            full = os.path.join(dirpath, name)
            if os.path.islink(full) and os.path.isabs(os.readlink(full)):
                raise SystemExit(
                    f"absolute symlink in pack stage: {full} -> "
                    f"{os.readlink(full)} (target won't exist on device)")
    files = {}
    for dirpath, _dirnames, filenames in os.walk(root):
        for name in filenames:
            full = os.path.join(dirpath, name)
            if os.path.islink(full):
                continue
            files[os.path.relpath(full, root)] = sha256(full)
    manifest = {"name": pack_name, "kind": args.kind,
                "version": args.version,
                "guestArch": guest_arch, "hostArch": args.host_arch,
                "files": files}
    with open(os.path.join(root, "pack.json"), "w") as f:
        json.dump(manifest, f, indent=2)

    with tarfile.open(args.out, "w:gz") as tar:
        tar.add(root, arcname=pack_name + "-pack")
    shutil.rmtree(stage, ignore_errors=True)
    print(f"pack built: {args.out} {os.path.getsize(args.out)} bytes "
          f"sha256={sha256(args.out)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
