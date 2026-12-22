#!/usr/bin/env python3
"""Assemble the on-demand ARM Emulator pack.

The pack is a versioned, sha256-manifested tarball the user
downloads from the Store / dev tools — QEMU and the guest image
are never in the base SevynOS image (initramfs budget). Layout:

  arm-emulator-pack/
    pack.json                 name/version/arch + per-file sha256
    bin/qemu-system-aarch64   QEMU for the HOST arch (x86_64 pack
                              runs TCG on the GF65; aarch64 pack
                              gets KVM on ARM hosts)
    lib/                      QEMU shared-library closure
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

    shutil.copytree(stdlib, os.path.join(root, "lib", version),
                    symlinks=True, ignore=ignore)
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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--qemu", required=True,
                    help="qemu-system-aarch64 binary for the host arch")
    ap.add_argument("--qemu-share", default="/usr/share/qemu")
    ap.add_argument("--guest", required=True,
                    help="guest dir from build-guest-image.py")
    ap.add_argument("--version", required=True)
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

    stage = args.out + ".stage"
    shutil.rmtree(stage, ignore_errors=True)
    root = os.path.join(stage, "arm-emulator-pack")
    for d in ("bin", "lib", "guest", "engine"):
        os.makedirs(os.path.join(root, d))

    shutil.copy2(args.qemu, os.path.join(root, "bin/qemu-system-aarch64"))
    os.chmod(os.path.join(root, "bin/qemu-system-aarch64"), 0o755)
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
    if os.path.isdir(args.qemu_share):
        shutil.copytree(args.qemu_share, os.path.join(root, "share/qemu"),
                        symlinks=True)
    else:
        print(f"warning: {args.qemu_share} missing — QEMU keymaps/"
              "firmware blobs not staged", file=sys.stderr)
    for name in ("Image", "initramfs.cpio.gz", "guest-manifest.json"):
        src = os.path.join(args.guest, name)
        if os.path.isfile(src):
            shutil.copy2(src, os.path.join(root, "guest", name))
    here = os.path.dirname(os.path.abspath(__file__))
    for name in ("sevyn_emulator.py", "rfb.py"):
        shutil.copy2(os.path.join(here, name),
                     os.path.join(root, "engine", name))
    stage_python(args.python, root)

    files = {}
    for dirpath, _dirnames, filenames in os.walk(root):
        for name in filenames:
            full = os.path.join(dirpath, name)
            if os.path.islink(full):
                continue
            files[os.path.relpath(full, root)] = sha256(full)
    manifest = {"name": "arm-emulator", "version": args.version,
                "guestArch": "aarch64", "hostArch": args.host_arch,
                "files": files}
    with open(os.path.join(root, "pack.json"), "w") as f:
        json.dump(manifest, f, indent=2)

    with tarfile.open(args.out, "w:gz") as tar:
        tar.add(root, arcname="arm-emulator-pack")
    shutil.rmtree(stage, ignore_errors=True)
    print(f"pack built: {args.out} {os.path.getsize(args.out)} bytes "
          f"sha256={sha256(args.out)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
