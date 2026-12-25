#!/usr/bin/env python3
"""SevynOS phone emulator/simulator engine + `sevyn emulator` backend.

Two profile kinds (Kevon, 2026-12-25 — Apple Simulator model):
  emulator   real aarch64 guest in qemu-system-aarch64. On an
             x86_64 host that is TCG software emulation: slow,
             honest hardware-verification mode.
  simulator  native-arch guest: on x86_64, an x86_64 SevynOS
             guest in qemu-system-x86_64 with KVM when /dev/kvm
             exists — near-native speed, same 384x832 phone
             shell, same pristine laptop .sevyn bundles
             responsive, same appd/registry/Store install path.
             Without KVM it falls back to x86 TCG and says so.
Each kind has its own on-demand pack (arm-emulator /
phone-simulator) and its own profiles; neither replaces the
other.

True QEMU ARM (Kevon, 2026-12-21 — not simulator-first):
qemu-system-aarch64 boots the real aarch64 SevynOS guest (kernel +
initramfs with Genesis + RN host + phone shell) on the `virt`
machine with virtio-gpu/net/blk/tablet/keyboard. QEMU runs headless;
the display is a VNC unix socket the Emulator app reads over RFB
(rfb.py), control is QMP on a second unix socket.

Honest performance label: on an x86_64 host (GF65) KVM cannot
accelerate a foreign architecture, so the guest runs under TCG
software emulation — slow, for boot verification. On an aarch64
host with /dev/kvm the same profile runs at near-native speed.
The label is computed from the actual host, never assumed.

Packaging: QEMU + guest image are an on-demand pack (never in the
base image — initramfs budget), installed under
/var/lib/sevyn/packs/arm-emulator by `install-pack` with sha256
verification. `install-pack` with no arguments downloads the
default pack for this host arch (DEFAULT_PACKS below — the user
never types a URL or hash; Kevon, 2026-12-22). The pack also
carries its own python3 + stdlib (bin/python3, lib/python3.*):
the base image has no python3, so the native `sevyn emulator`
bootstrap in sevyn.c performs the first install and then execs
this engine with the pack's python. Profiles (per-device disk +
state) live under /var/lib/sevyn/emulators/<id>/ (bound to
/data/sevyn/emulators by init, so they survive reboot).

All verbs print one JSON object on stdout (the Emulator app and
`sevyn emulator` parse it); errors print {"error": ...} and exit
non-zero. Stdlib only.
"""
import argparse
import hashlib
import json
import os
import platform
import re
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tarfile
import time
import urllib.request
import uuid
import zlib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from rfb import RfbClient, RfbError  # noqa: E402

# 384x832: stride-aligned phone geometry. 390x844 shears on
# virtio-gpu dumb buffers (pitch alignment vs width*4) in guest
# CI screenshots; 384*4 is 256-byte aligned.
PHONE_W, PHONE_H = 384, 832

# Default pack per host arch: `sevyn emulator install-pack` with
# no arguments downloads + sha256-verifies exactly this. Keep in
# sync with the native bootstrap constants in v2/update/sevyn.c
# (cmd_emulator) — test-emulator.py asserts they match. On
# device install-pack is always native (sevyn.c), because the
# engine copy inside a pack cannot contain that pack's own
# sha256; this table is the dev/CI fallback from a checkout.
KINDS = {
    "emulator": {"guestArch": "aarch64", "qemu": "qemu-system-aarch64",
                 "packName": "arm-emulator"},
    "simulator": {"guestArch": "x86_64", "qemu": "qemu-system-x86_64",
                  "packName": "phone-simulator"},
}

DEFAULT_PACKS = {
    "x86_64": {
        "version": "1.0.6",
        "url": "https://api.sevynos.org/packs/"
               "arm-emulator-pack-1.0.6-x86_64.tar.gz",
        "sha256": "1c71248a640fd2502135ed50eec52c53b7089840b80a59be2eb24d4019dab28b",
        "sizeBytes": 354565098,
    },
}


# Simulator default pack 1.0.0: CI boot-simulator pack
# (PR #765, KVM boot-to-lock + apps-ready green 2026-12-25),
# hosted on the KVM box like the ARM pack. Keep in sync with
# sevyn.c SIM_DEFAULT_PACK_* — test-emulator.py asserts.
DEFAULT_SIMULATOR_PACKS = {
    "x86_64": {
        "version": "1.0.0",
        "url": "https://api.sevynos.org/packs/"
               "phone-simulator-pack-1.0.0-x86_64.tar.gz",
        "sha256": "a166a70887d720c7c76d4214e13ef2c19e1b62cbdccccf19e4f230c8361f23b7",
        "sizeBytes": 371374998,
    },
}


def default_pack(machine=None, kind="emulator"):
    table = DEFAULT_PACKS if kind == "emulator" else DEFAULT_SIMULATOR_PACKS
    return table.get(machine or platform.machine())


def version_tuple(v):
    parts = []
    for p in str(v or "").split("."):
        digits = "".join(c for c in p if c.isdigit())
        parts.append(int(digits) if digits else 0)
    return tuple(parts) or (0,)


def pack_outdated(version, machine=None, kind="emulator"):
    pack = default_pack(machine, kind)
    if not pack or not version:
        return False
    return version_tuple(version) < version_tuple(pack["version"])


def resolve_install(source, sha256, machine=None, kind="emulator"):
    """(source, sha256) for install-pack. No source = the baked
    default pack for this host arch. A custom source without a
    sha256 is refused — packs are verified, never trusted."""
    if not source:
        pack = default_pack(machine, kind)
        if not pack:
            raise ValueError(
                f"no default {kind} pack for host arch "
                f"{machine or platform.machine()!r}; pass a pack "
                "file-or-url plus --sha256")
        return pack["url"], pack["sha256"]
    if not sha256 or len(sha256) != 64:
        raise ValueError("install-pack with a custom source requires "
                         "--sha256 <64-hex> (packs are verified, "
                         "never trusted blindly); run it with no "
                         "arguments for the default pack")
    return source, sha256
LOCK_READY_MARKER = "SEVYN_EMULATOR_LOCK_READY"
DISPLAY_INACTIVE_MARKER = "SEVYN_EMULATOR_DISPLAY_INACTIVE"
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")


def emulator_home():
    env = os.environ.get("SEVYN_EMULATOR_HOME")
    if env:
        return env
    base = "/var/lib/sevyn/emulators"
    if os.access("/var/lib/sevyn", os.W_OK) or os.access("/var/lib", os.W_OK):
        return base
    return os.path.expanduser("~/.local/share/sevyn/emulators")


def pack_dir(explicit=None, kind="emulator"):
    if explicit:
        return explicit
    env = os.environ.get("SEVYN_EMULATOR_PACK")
    if env and kind == "emulator":
        return env
    env = os.environ.get("SEVYN_SIMULATOR_PACK")
    if env and kind == "simulator":
        return env
    return f"/var/lib/sevyn/packs/{KINDS[kind]['packName']}"


def accel(kind="emulator", machine=None, kvm=None):
    """(accel, honest label) for this host + profile kind."""
    machine = machine or platform.machine()
    if kvm is None:
        kvm = os.access("/dev/kvm", os.R_OK | os.W_OK)
    guest = KINDS[kind]["guestArch"]
    native = machine == guest or (machine == "arm64" and guest == "aarch64")
    if kind == "simulator":
        if native and kvm:
            return "kvm", ("Phone Simulator — native x86_64 guest, "
                           "KVM accelerated (near-native)")
        if native:
            return "tcg", ("Phone Simulator — native x86_64 guest, "
                           "TCG (no /dev/kvm); faster than ARM "
                           "emulation but not native speed")
        return "tcg", (f"Phone Simulator guest is x86_64 on {machine} "
                       "— foreign-arch TCG, slow; the simulator is "
                       "only fast on a native-arch host")
    if native and kvm:
        return "kvm", "ARM emulation — KVM accelerated (near-native)"
    if native:
        return "tcg", "ARM emulation — TCG software emulation (no /dev/kvm); slow, for boot verification"
    return "tcg", (f"ARM emulation on {machine} — TCG software emulation, "
                   "slow, for boot verification (KVM cannot accelerate a "
                   "foreign architecture)")


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def pack_status(pack, kind="emulator"):
    manifest_path = os.path.join(pack, "pack.json")
    status = {"packDir": pack, "installed": False}
    pack_info = default_pack(kind=kind)
    if pack_info:
        status["defaultPack"] = pack_info
    if not os.path.isfile(manifest_path):
        status["error"] = "pack-not-installed"
        status["hint"] = ("Tap Install pack in the Emulator app, or run: "
                          "sevyn emulator install-pack (downloads the "
                          "default pack; on-demand, not in the base image).")
        return status
    with open(manifest_path) as f:
        manifest = json.load(f)
    status.update({"installed": True, "name": manifest.get("name"),
                   "version": manifest.get("version"),
                   "guestArch": manifest.get("guestArch"),
                   "hostArch": manifest.get("hostArch")})
    qemu_name = KINDS[kind]["qemu"]
    missing = []
    if manifest.get("guestArch") not in (None, KINDS[kind]["guestArch"]):
        missing.append(f"guest arch {manifest.get('guestArch')} "
                       f"!= {kind} guest {KINDS[kind]['guestArch']}")
    for rel in (f"bin/{qemu_name}", "guest/Image",
                "guest/initramfs.cpio.gz"):
        if not os.path.isfile(os.path.join(pack, rel)):
            missing.append(rel)
    qemu = os.path.join(pack, "bin", qemu_name)
    if os.path.isfile(qemu) and not os.access(qemu, os.X_OK):
        missing.append(f"bin/{qemu_name} (not executable)")
    # QEMU's accel/ui/block/audio backends are dlopen modules, not
    # in the ldd closure. Pack 1.0.1 shipped without them: QEMU
    # exited early on the GF65 (no system QEMU modules there) and
    # Start silently fell back to stopped (2026-12-22). A pack
    # without an accel module is not ready, honestly.
    moddir = os.path.join(pack, "lib", "qemu")
    modules = []
    if os.path.isdir(moddir):
        modules = sorted(n for n in os.listdir(moddir)
                         if n.endswith(".so"))
    status["qemuModules"] = modules
    if not any(n.startswith("accel-") for n in modules):
        missing.append("lib/qemu/accel-*.so (QEMU dlopen modules)")
    # Device models are dlopen modules too (GF65 pack 1.0.2:
    # "virtio-gpu-pci is not a valid device model" — accel was
    # staged, hw-display/hw-net device modules were not), and
    # virtio-net needs its option ROM from the QEMU data dir.
    # virtio-net/blk/tablet/keyboard-pci are built into the
    # QEMU binary (no module exists); only virtio-gpu-pci is
    # a dlopen device module pair.
    for name in ("hw-display-virtio-gpu.so",
                 "hw-display-virtio-gpu-pci.so"):
        if name not in modules:
            missing.append(f"lib/qemu/{name} (QEMU device module)")
    if not os.path.isfile(os.path.join(pack, "share/qemu/efi-virtio.rom")):
        missing.append("share/qemu/efi-virtio.rom (QEMU ROM)")
    status["missing"] = missing
    status["ready"] = not missing
    status["outdated"] = pack_outdated(manifest.get("version"), kind=kind)
    if status["outdated"] and pack_info:
        status["hint"] = (f"Pack {manifest.get('version')} is outdated; "
                          f"tap Update pack to install "
                          f"{pack_info['version']} (replaces the old pack).")
    elif missing:
        status["hint"] = ("Pack is incomplete (missing "
                          + ", ".join(missing)
                          + "). Tap Install pack to download the "
                          "current pack.")
    acc, label = accel(kind)
    status["kind"] = kind
    status["accel"] = acc
    status["perfLabel"] = label
    return status


def profile_dir(pid_):
    if not ID_RE.match(pid_):
        raise ValueError(f"invalid emulator id {pid_!r} "
                         "(lowercase letters, digits, dashes; max 32)")
    return os.path.join(emulator_home(), pid_)


def load_profile(pid_):
    path = os.path.join(profile_dir(pid_), "profile.json")
    if not os.path.isfile(path):
        return None
    with open(path) as f:
        return json.load(f)


def save_profile(pid_, profile):
    d = profile_dir(pid_)
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "profile.json"), "w") as f:
        json.dump(profile, f, indent=2)


def create_profile(pid_, disk_gib=4, memory_mib=2048, cpus=2, kind="emulator"):
    if load_profile(pid_):
        raise ValueError(f"emulator {pid_!r} already exists")
    d = profile_dir(pid_)
    os.makedirs(d, exist_ok=True)
    disk = os.path.join(d, "disk.img")
    if not os.path.exists(disk):
        # Sparse raw disk; the guest formats it ext4 on first boot
        # and mounts it as /data (passcode, apps, settings persist
        # across emulator restarts; the rootfs is the initramfs).
        with open(disk, "wb") as f:
            f.truncate(disk_gib * 1024 ** 3)
    if kind not in KINDS:
        raise ValueError(f"unknown profile kind {kind!r}")
    profile = {"id": pid_, "kind": kind, "width": PHONE_W, "height": PHONE_H,
               "diskGiB": disk_gib, "memoryMiB": memory_mib, "cpus": cpus,
               "created": int(time.time())}
    save_profile(pid_, profile)
    return profile


def qemu_argv(pack, pid_, profile, boot_id=None, pack_version=None):
    """The exact QEMU command line for a profile (unit-tested).

    boot_id/pack_version ride the kernel cmdline so the guest
    echoes them on serial (SEVYN_EMULATOR_INIT boot=… pack=…):
    a verdict is only ever read against the boot that produced
    it, never a previous guest's leftover serial log (GF65
    2026-12-23: pack updated under a running old guest, status
    read the new pack + the old guest's lock-ready)."""
    d = profile_dir(pid_)
    kind = profile.get("kind", "emulator")
    acc, _ = accel(kind)
    qemu = os.path.join(pack, "bin", KINDS[kind]["qemu"])
    if kind == "simulator":
        # Native-arch guest (Apple Simulator model): q35 + KVM
        # -cpu host on x86_64; honest TCG fallback (qemu64)
        # when /dev/kvm is absent. Direct bzImage boot, serial
        # ttyS0, same virtio phone devices + markers as ARM.
        argv = [
            qemu,
            "-machine", "q35",
            # No default VGA: q35's std VGA would be the primary
            # console (720x400 placeholder screendump, CI
            # 2026-12-25) and virtio-gpu secondary. Same reason
            # ARM virt uses graphics=off.
            "-vga", "none",
            "-cpu", "host" if acc == "kvm" else "qemu64",
            "-accel", "kvm" if acc == "kvm" else "tcg,thread=multi",
            "-m", str(profile.get("memoryMiB", 2048)),
            "-smp", str(profile.get("cpus", 2)),
            "-kernel", os.path.join(pack, "guest/Image"),
            "-initrd", os.path.join(pack, "guest/initramfs.cpio.gz"),
            "-append", ("console=ttyS0 earlycon root=/dev/ram0 rw "
                        "sevyn.shell=phone sevyn.emulator=1 "
                        "sevyn.simulator=1"
                        + (f" sevyn.emulator_boot={boot_id}" if boot_id else "")
                        + (f" sevyn.emulator_pack={pack_version}"
                           if pack_version else "")),
            "-device", f"virtio-gpu-pci,xres={profile['width']},yres={profile['height']}",
            "-device", "virtio-tablet-pci",
            "-device", "virtio-keyboard-pci",
            "-netdev", "user,id=net0",
            "-device", "virtio-net-pci,netdev=net0,romfile=",
            "-drive", f"file={os.path.join(d, 'disk.img')},format=raw,if=none,id=data",
            "-device", "virtio-blk-pci,drive=data",
            "-display", f"vnc=unix:{os.path.join(d, 'vnc.sock')}",
            "-qmp", f"unix:{os.path.join(d, 'qmp.sock')},server=on,wait=off",
            "-serial", f"file:{os.path.join(d, 'serial.log')}",
            "-rtc", "base=utc",
            "-no-reboot",
        ]
        share = os.path.join(pack, "share/qemu")
        if os.path.isdir(share):
            argv += ["-L", share]
        return argv
    argv = [
        qemu,
        "-machine", "virt,gic-version=3,graphics=off",  # no ramfb: VNC must show virtio-gpu, not the 640x480 placeholder console
        "-cpu", "host" if acc == "kvm" else "cortex-a72",
        "-accel", "kvm" if acc == "kvm" else "tcg,thread=multi",
        "-m", str(profile.get("memoryMiB", 2048)),
        "-smp", str(profile.get("cpus", 2)),
        # Direct kernel boot: no UEFI/edk2 needed on `virt`.
        "-kernel", os.path.join(pack, "guest/Image"),
        "-initrd", os.path.join(pack, "guest/initramfs.cpio.gz"),
        "-append", ("console=ttyAMA0 earlycon root=/dev/ram0 rw "
                    "sevyn.shell=phone sevyn.emulator=1"
                    + (f" sevyn.emulator_boot={boot_id}" if boot_id else "")
                    + (f" sevyn.emulator_pack={pack_version}"
                       if pack_version else "")),
        "-device", f"virtio-gpu-pci,xres={profile['width']},yres={profile['height']}",
        "-device", "virtio-tablet-pci",
        "-device", "virtio-keyboard-pci",
        "-netdev", "user,id=net0",
        "-device", "virtio-net-pci,netdev=net0,romfile=",  # direct-kernel boot never PXEs; ROM staged anyway
        "-drive", f"file={os.path.join(d, 'disk.img')},format=raw,if=none,id=data",
        "-device", "virtio-blk-pci,drive=data",
        "-display", f"vnc=unix:{os.path.join(d, 'vnc.sock')}",
        "-qmp", f"unix:{os.path.join(d, 'qmp.sock')},server=on,wait=off",
        "-serial", f"file:{os.path.join(d, 'serial.log')}",
        "-rtc", "base=utc",
        "-no-reboot",
    ]
    share = os.path.join(pack, "share/qemu")
    if os.path.isdir(share):
        argv += ["-L", share]
    return argv


def running_pid(pid_):
    state_path = os.path.join(profile_dir(pid_), "state.json")
    if not os.path.isfile(state_path):
        return None
    try:
        with open(state_path) as f:
            pid = json.load(f).get("pid")
    except (OSError, ValueError):
        return None
    if not pid:
        return None
    try:
        os.kill(pid, 0)
    except OSError:
        return None
    # Guard against pid reuse: the cmdline must be our QEMU.
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            if b"qemu-system-" not in f.read():
                return None
    except OSError:
        pass
    return pid


def load_state(pid_):
    path = os.path.join(profile_dir(pid_), "state.json")
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def running_guests():
    """Ids of every profile whose QEMU is actually running."""
    home = emulator_home()
    if not os.path.isdir(home):
        return []
    return [pid_ for pid_ in sorted(os.listdir(home))
            if ID_RE.match(pid_) and load_profile(pid_)
            and running_pid(pid_)]


def refuse_while_running(action):
    """install-pack/remove-pack replace/delete the tree QEMU
    executes from. Updating under a running guest leaves the
    OLD guest running while pack status reads the new version
    (GF65 2026-12-23, pack 1.0.4) — refuse, honestly."""
    for pid_ in running_guests():
        raise ValueError(
            f"stop emulator {pid_!r} before {action} the pack "
            "(a running guest keeps executing the old pack)")


def rotate_log(pid_, name):
    """serial.log/qemu.log -> <name>.prev (one generation), so a
    fresh start never inherits the previous boot's verdicts."""
    path = os.path.join(profile_dir(pid_), name)
    try:
        os.replace(path, path + ".prev")
    except OSError:
        pass


def qemu_log_tail(pid_, lines=12):
    """Last lines of qemu.log, or "" — the start failure reason
    the app must show instead of a silent stopped (2026-12-22)."""
    path = os.path.join(profile_dir(pid_), "qemu.log")
    try:
        with open(path, errors="replace") as f:
            tail = [ln.rstrip() for ln in f.read().splitlines() if ln.strip()]
    except OSError:
        return ""
    # QEMU repeats the same device-model error per device; the
    # app showed it five times (GF65 2026-12-22). Dedupe,
    # keeping first occurrence order.
    seen, unique = set(), []
    for ln in tail:
        if ln not in seen:
            seen.add(ln)
            unique.append(ln)
    return "\n".join(unique[-lines:])


def qemu_env(pack):
    """Environment for the pack QEMU: its lib closure plus
    QEMU_MODULE_DIR so dlopen backends resolve inside the pack,
    never from a system QEMU install the device does not have."""
    env = dict(os.environ)
    lib = os.path.join(pack, "lib")
    if os.path.isdir(lib):
        env["LD_LIBRARY_PATH"] = lib + os.pathsep + env.get("LD_LIBRARY_PATH", "")
    moddir = os.path.join(pack, "lib", "qemu")
    if os.path.isdir(moddir):
        env["QEMU_MODULE_DIR"] = moddir
    return env


def start(pid_, pack=None):
    profile = load_profile(pid_) or create_profile(pid_)
    kind = profile.get("kind", "emulator")
    pack = pack or pack_dir(kind=kind)
    if running_pid(pid_):
        raise ValueError(f"emulator {pid_!r} is already running")
    status = pack_status(pack, kind)
    if not status.get("ready"):
        raise ValueError(json.dumps(status))
    d = profile_dir(pid_)
    for sock in ("vnc.sock", "qmp.sock"):
        try:
            os.unlink(os.path.join(d, sock))
        except OSError:
            pass
    # Fresh boot, fresh logs: rotate serial/qemu so no verdict
    # from a previous guest (or previous pack) can be read as
    # this boot's. The boot id binds state <-> serial markers.
    rotate_log(pid_, "serial.log")
    rotate_log(pid_, "qemu.log")
    boot_id = uuid.uuid4().hex[:12]
    pack_version = status.get("version")
    argv = qemu_argv(pack, pid_, profile, boot_id=boot_id,
                     pack_version=pack_version)
    env = qemu_env(pack)
    log = open(os.path.join(d, "qemu.log"), "ab")
    proc = subprocess.Popen(argv, stdout=log, stderr=log, env=env,
                            start_new_session=True)
    acc, label = accel(kind)
    state = {"pid": proc.pid, "started": int(time.time()), "accel": acc,
             "kind": kind,
             "perfLabel": label, "argv": argv, "bootId": boot_id,
             "packVersion": pack_version}
    with open(os.path.join(d, "state.json"), "w") as f:
        json.dump(state, f, indent=2)
    # Wait for the VNC socket so the app can attach immediately;
    # the guest itself takes much longer under TCG (honest label).
    deadline = time.time() + 30
    while time.time() < deadline:
        if proc.poll() is not None:
            log.close()
            tail = qemu_log_tail(pid_)
            raise ValueError(
                f"QEMU exited early (code {proc.returncode})"
                + (f": {tail}" if tail else
                   f"; see {os.path.join(d, 'qemu.log')}"))
        if os.path.exists(os.path.join(d, "vnc.sock")):
            break
        time.sleep(0.1)
    return {"id": pid_, "kind": kind, "running": True, "pid": proc.pid, "accel": acc,
            "perfLabel": label, "bootId": boot_id,
            "packVersion": pack_version,
            "vncSocket": os.path.join(d, "vnc.sock")}


class Qmp:
    def __init__(self, pid_, timeout=15.0):
        path = os.path.join(profile_dir(pid_), "qmp.sock")
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(timeout)
        self.sock.connect(path)
        self.buf = b""
        self._read()  # greeting
        self.execute("qmp_capabilities")

    def _read(self):
        while b"\n" not in self.buf:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise ValueError("QMP connection closed")
            self.buf += chunk
        line, self.buf = self.buf.split(b"\n", 1)
        return json.loads(line)

    def execute(self, command, arguments=None):
        msg = {"execute": command}
        if arguments:
            msg["arguments"] = arguments
        self.sock.sendall((json.dumps(msg) + "\n").encode())
        while True:
            reply = self._read()
            if "return" in reply:
                return reply["return"]
            if "error" in reply:
                raise ValueError(f"QMP {command}: {reply['error']}")
            # async events: keep reading

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


def stop(pid_, force=False):
    pid = running_pid(pid_)
    if not pid:
        return {"id": pid_, "running": False, "note": "not running"}
    if not force:
        try:
            qmp = Qmp(pid_)
            qmp.execute("system_powerdown")
            qmp.close()
        except (OSError, ValueError):
            pass
        deadline = time.time() + 20
        while time.time() < deadline and running_pid(pid_):
            time.sleep(0.25)
    if running_pid(pid_):
        os.kill(pid, signal.SIGTERM)
        deadline = time.time() + 5
        while time.time() < deadline and running_pid(pid_):
            time.sleep(0.25)
    if running_pid(pid_):
        os.kill(pid, signal.SIGKILL)
    return {"id": pid_, "running": False}


def parse_serial_status(data, expected_boot=None):
    """Boot/display verdict from guest serial markers, read
    sequentially (GF65 2026-12-23: status lied twice over).

    - SEVYN_EMULATOR_INIT (a new boot — fresh start OR Reset,
      which appends to the same serial file) resets the
      verdict: an old LOCK_READY never survives a reboot.
    - GUEST_EXITED / LOCK_FAILED clear lockReady.
    - When expected_boot is known, markers from a different
      boot id (leftover serial from a previous guest/pack)
      are ignored; old-pack markers with no boot id at all
      still count (no binding existed to check).
    lockReady only when LOCK_READY is the latest verdict for
    this boot. displayActive: True on lock-ready, False when
    the guest declared DISPLAY_INACTIVE, None while booting."""
    text = data.decode(errors="replace") if isinstance(data, bytes) else data
    lock_ready = False
    display_active = None
    renderer = None
    boot_id = None
    pack_version = None
    for line in text.splitlines():
        if "SEVYN_EMULATOR_INIT" in line:
            m = re.search(r"\bboot=([A-Za-z0-9-]+)", line)
            boot_id = m.group(1) if m else None
            m = re.search(r"\bpack=([0-9][0-9A-Za-z.-]*)", line)
            pack_version = m.group(1) if m else pack_version
            lock_ready = False
            display_active = None
            renderer = None
            continue
        # Markers bound to another boot never describe this one.
        m = re.search(r"\bboot=([A-Za-z0-9-]+)", line)
        line_boot = m.group(1) if m else None
        bound = line_boot or boot_id
        if expected_boot and bound and bound != expected_boot:
            continue
        m = re.search(
            r"SEVYN_EMULATOR_(?:GENESIS|DISPLAY_INACTIVE|LOCK_READY)"
            r"[^\n]*?renderer=([a-z]+)", line)
        if m:
            renderer = m.group(1)
        if DISPLAY_INACTIVE_MARKER in line:
            lock_ready = False
            display_active = False
        elif LOCK_READY_MARKER in line:
            lock_ready = True
            display_active = True
        elif ("SEVYN_EMULATOR_GUEST_EXITED" in line
              or "SEVYN_EMULATOR_LOCK_FAILED" in line):
            lock_ready = False
            if display_active is True:
                display_active = None
    return {"lockReady": lock_ready, "displayActive": display_active,
            "renderer": renderer, "bootId": boot_id,
            "packVersion": pack_version}


def serial_status(pid_):
    serial = os.path.join(profile_dir(pid_), "serial.log")
    state = load_state(pid_)
    expected = state.get("bootId")
    if os.path.isfile(serial):
        with open(serial, "rb") as f:
            data = f.read()
        # After Reset/Power the same QEMU appends to the same
        # serial file; only bytes past the reset offset describe
        # the new boot. Without this, status reads the pre-reset
        # LOCK_READY as "lock screen up" through the whole reboot.
        offset = state.get("serialOffset") or 0
        if 0 < offset <= len(data):
            data = data[offset:]
        return parse_serial_status(data, expected_boot=expected)
    return parse_serial_status(b"", expected_boot=expected)


def reset_guest(pid_, verb, pack=None):
    """Reset = stop + fresh start (new bootId, rotated logs).
    QMP system_reset cannot reboot this guest: QEMU runs with
    -no-reboot (so guest poweroff exits instead of looping),
    and system_reset under -no-reboot exits QEMU outright —
    Reset killed the guest and status read stopped, not
    booting (masked proof, 2026-12-23). Power = QMP
    system_powerdown + verdict offset, so status is honestly
    booting from the tap, not from whenever the guest next
    prints INIT."""
    if verb == "reset":
        if not running_pid(pid_):
            raise ValueError(f"emulator {pid_!r} is not running")
        stop(pid_, force=True)
        result = start(pid_, pack)
        result["sent"] = "reset"
        result["lockReady"] = False
        result["displayActive"] = None
        return result
    if not running_pid(pid_):
        raise ValueError(f"emulator {pid_!r} is not running")
    serial = os.path.join(profile_dir(pid_), "serial.log")
    offset = os.path.getsize(serial) if os.path.isfile(serial) else 0
    qmp = Qmp(pid_)
    try:
        qmp.execute("system_powerdown" if verb == "power"
                    else "system_reset")
    finally:
        qmp.close()
    state = load_state(pid_)
    state["serialOffset"] = offset
    state["resetAt"] = int(time.time())
    with open(os.path.join(profile_dir(pid_), "state.json"), "w") as f:
        json.dump(state, f, indent=2)
    return {"id": pid_, "sent": verb, "bootId": state.get("bootId"),
            "lockReady": False, "displayActive": None}


def status(pid_):
    profile = load_profile(pid_)
    if not profile:
        return {"id": pid_, "exists": False}
    pid = running_pid(pid_)
    boot = serial_status(pid_)
    state = load_state(pid_)
    kind = profile.get("kind", "emulator")
    acc, label = accel(kind)
    result = {"id": pid_, "kind": kind, "exists": True, "running": bool(pid), "pid": pid,
              "width": profile["width"], "height": profile["height"],
              # A stopped guest is never lock-ready, whatever its
              # last serial verdict said.
              "lockReady": bool(pid) and boot["lockReady"],
              "displayActive": boot["displayActive"] if pid else None,
              "renderer": boot["renderer"],
              "bootId": state.get("bootId") or boot.get("bootId"),
              "packVersion": (state.get("packVersion")
                              or boot.get("packVersion")),
              "started": state.get("started"),
              "accel": acc, "perfLabel": label}
    if pid and boot["displayActive"] is False:
        result["hint"] = ("Display output is not active (Genesis "
                          f"renderer={boot['renderer'] or 'none'} never "
                          "activated scanout). Stop, then Start to retry.")
    if not pid:
        # Surface why QEMU last died (module load, missing file…)
        # instead of a bare stopped state (GF65 2026-12-22).
        tail = qemu_log_tail(pid_)
        if tail:
            result["lastError"] = tail
    return result


def png_encode(width, height, bgra):
    """BGRA framebuffer -> PNG bytes (stdlib zlib, filter 0 rows)."""
    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)
        row = bgra[y * stride:(y + 1) * stride]
        rgba = bytearray(stride)
        rgba[0::4] = row[2::4]
        rgba[1::4] = row[1::4]
        rgba[2::4] = row[0::4]
        rgba[3::4] = b"\xff" * width
        raw += rgba

    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(bytes(raw), 6))
            + chunk(b"IEND", b""))


def _ppm_to_bgra(data):
    """Parse a binary PPM (QMP screendump) into (w, h, BGRA)."""
    parts = data.split(None, 4)
    if len(parts) < 5 or parts[0] != b"P6":
        raise ValueError("screendump is not a P6 PPM")
    w, h, maxval = int(parts[1]), int(parts[2]), int(parts[3])
    if maxval != 255:
        raise ValueError(f"unsupported PPM maxval {maxval}")
    rgb = parts[4]
    # split(None,4) eats exactly one whitespace after maxval in
    # well-formed PPM; guard against a short/long raster.
    rgb = rgb[: w * h * 3]
    if len(rgb) < w * h * 3:
        raise ValueError("truncated PPM raster")
    bgra = bytearray(w * h * 4)
    bgra[0::4] = rgb[2::3]
    bgra[1::4] = rgb[1::3]
    bgra[2::4] = rgb[0::3]
    bgra[3::4] = b"\xff" * (w * h)
    return w, h, bytes(bgra)


def frame_sample_stats(bgra):
    """(samples, nonzero, bright) over a strided pixel sample."""
    samples = nonzero = bright = 0
    for i in range(0, len(bgra) - 3, 4 * 97):
        samples += 1
        px = bgra[i:i + 3]
        if px != b"\x00\x00\x00":
            nonzero += 1
        if max(px) > 80:
            bright += 1
    return samples, nonzero, bright


def frame_placeholder_like(w, h, bgra):
    """QEMU's inactive-console placeholder ("Display output is
    not active." white text on black, at the CORRECT 384x832
    geometry — GF65 2026-12-22) vs a real lock screen: near-all
    black with only sparse bright text pixels. A painted lock
    screen (wallpaper/clock/keypad) has orders of magnitude
    more bright/non-black coverage."""
    if not bgra or w <= 0 or h <= 0:
        return True
    samples, nonzero, bright = frame_sample_stats(bgra)
    if samples == 0:
        return True
    return (bright / samples < 0.01) and (nonzero / samples < 0.05)


def _qmp_screendump(pid_):
    ppm_path = os.path.join(profile_dir(pid_), "screendump.ppm")
    qmp = Qmp(pid_)
    try:
        qmp.execute("screendump", {"filename": ppm_path,
                                   "format": "ppm"})
    finally:
        qmp.close()
    # QEMU resolves screendump before the file is fully written.
    for _ in range(50):
        if os.path.isfile(ppm_path) and os.path.getsize(ppm_path) > 0:
            break
        time.sleep(0.1)
    with open(ppm_path, "rb") as f:
        return _ppm_to_bgra(f.read())


def frame(pid_, out_path):
    """Pull one frame and write it as PNG.

    Primary path is RFB over QEMU's VNC socket. Fall back to
    QMP screendump (the capture path the x86 Genesis checks
    prove) when the VNC console is not the active scanout:
    either wrong geometry (640x480 placeholder, boot CI
    2026-12-22) or the right geometry but placeholder-like
    near-all-black content ("Display output is not active.",
    GF65 2026-12-22). Source + displayActive are reported
    honestly — a placeholder frame is never passed off as a
    painted lock screen.
    """
    if not running_pid(pid_):
        raise ValueError(f"emulator {pid_!r} is not running")
    profile = load_profile(pid_) or {}
    client = RfbClient(os.path.join(profile_dir(pid_), "vnc.sock"))
    try:
        w, h, bgra = client.request_frame()
    finally:
        client.close()
    source = "rfb"
    wrong_geometry = (w, h) != (profile.get("width", PHONE_W),
                                 profile.get("height", PHONE_H))
    if wrong_geometry or frame_placeholder_like(w, h, bgra):
        try:
            sw, sh, sbgra = _qmp_screendump(pid_)
        except (OSError, ValueError):
            sw = sh = None
            sbgra = None
        if sbgra is not None and (
                wrong_geometry
                or not frame_placeholder_like(sw, sh, sbgra)):
            w, h, bgra = sw, sh, sbgra
            source = "qmp-screendump"
    with open(out_path, "wb") as f:
        f.write(png_encode(w, h, bgra))
    _samples, nonzero, bright = frame_sample_stats(bgra)
    placeholder = frame_placeholder_like(w, h, bgra)
    boot = serial_status(pid_)
    display_active = boot["displayActive"]
    if placeholder and boot["lockReady"]:
        # Serial claims lock-ready but the frame is the QEMU
        # placeholder: believe the frame.
        display_active = False
    state = load_state(pid_)
    return {"id": pid_, "path": out_path, "width": w, "height": h,
            "nonBlankSamples": nonzero, "brightSamples": bright,
            "source": source, "placeholderLike": placeholder,
            "displayActive": display_active,
            "lockReady": boot["lockReady"] and not placeholder,
            "bootId": state.get("bootId") or boot.get("bootId"),
            "packVersion": (state.get("packVersion")
                            or boot.get("packVersion")),
            "renderer": boot["renderer"]}


def tap(pid_, x, y):
    if not running_pid(pid_):
        raise ValueError(f"emulator {pid_!r} is not running")
    client = RfbClient(os.path.join(profile_dir(pid_), "vnc.sock"))
    try:
        client.tap(int(x), int(y))
    finally:
        client.close()
    return {"id": pid_, "tapped": [int(x), int(y)]}


KEYSYMS = {"return": 0xFF0D, "escape": 0xFF1B, "backspace": 0xFF08,
           "tab": 0xFF09, "space": 0x20, "up": 0xFF52, "down": 0xFF54,
           "left": 0xFF51, "right": 0xFF53}


def key(pid_, name):
    if not running_pid(pid_):
        raise ValueError(f"emulator {pid_!r} is not running")
    keysym = KEYSYMS.get(name.lower())
    if keysym is None and len(name) == 1:
        keysym = ord(name)
    if keysym is None:
        raise ValueError(f"unknown key {name!r} (known: {sorted(KEYSYMS)} or one character)")
    client = RfbClient(os.path.join(profile_dir(pid_), "vnc.sock"))
    try:
        client.key(keysym, down=True)
        client.key(keysym, down=False)
    finally:
        client.close()
    return {"id": pid_, "key": name}


def remove_pack(pack):
    """Delete the installed pack (+ .old/.staging leftovers).
    Refuses while any guest is running — QEMU executes from
    the pack. Profiles/guest data are untouched."""
    refuse_while_running("deleting")
    removed = []
    for path in (pack, pack + ".old", pack + ".staging"):
        if os.path.isdir(path):
            shutil.rmtree(path)
            removed.append(path)
        elif os.path.exists(path):
            os.unlink(path)
            removed.append(path)
    return {"packDir": pack, "removed": True, "installed": False,
            "removedPaths": removed}


def install_pack(source, sha256, pack, kind="emulator"):
    """Download/copy a pack tarball, verify sha256, install atomically.
    source=None installs the baked default pack for this host arch.
    Refuses while any guest is running (GF65 2026-12-23: updating
    1.0.3->1.0.4 under a running guest left the old guest up while
    status read 1.0.4) — checked before any download."""
    refuse_while_running("updating")
    source, sha256 = resolve_install(source, sha256, kind=kind)
    os.makedirs(os.path.dirname(pack) or ".", exist_ok=True)
    tmp_tar = pack + ".download.tar.gz"
    if source.startswith(("https://", "http://")):
        urllib.request.urlretrieve(source, tmp_tar)
    else:
        shutil.copyfile(source, tmp_tar)
    actual = sha256_file(tmp_tar)
    if actual != sha256.lower():
        os.unlink(tmp_tar)
        raise ValueError(f"pack sha256 mismatch: expected {sha256}, got {actual}")
    staging = pack + ".staging"
    shutil.rmtree(staging, ignore_errors=True)
    os.makedirs(staging)
    with tarfile.open(tmp_tar, "r:gz") as tar:
        for member in tar.getmembers():
            name = member.name
            if name.startswith("/") or ".." in name.split("/"):
                raise ValueError(f"unsafe path in pack tarball: {name}")
        tar.extractall(staging)
    os.unlink(tmp_tar)
    # Tarball may wrap everything in one top-level dir.
    entries = os.listdir(staging)
    root = staging
    if len(entries) == 1 and os.path.isdir(os.path.join(staging, entries[0])):
        root = os.path.join(staging, entries[0])
    if not os.path.isfile(os.path.join(root, "pack.json")):
        shutil.rmtree(staging, ignore_errors=True)
        raise ValueError(f"pack tarball has no pack.json — not a {kind} pack")
    old = pack + ".old"
    shutil.rmtree(old, ignore_errors=True)
    if os.path.isdir(pack):
        os.rename(pack, old)
    os.rename(root, pack)
    shutil.rmtree(staging, ignore_errors=True)
    shutil.rmtree(old, ignore_errors=True)
    return pack_status(pack, kind)


def main(argv=None):
    ap = argparse.ArgumentParser(prog="sevyn emulator")
    ap.add_argument("--pack", default=None, help="pack dir (default: "
                    "$SEVYN_EMULATOR_PACK or /var/lib/sevyn/packs/arm-emulator)")
    sub = ap.add_subparsers(dest="verb", required=True)
    for verb in ("pack-status", "remove-pack"):
        p = sub.add_parser(verb)
        p.add_argument("--simulator", action="store_true",
                       help="the native-arch Phone Simulator pack "
                            "(default: ARM Emulator pack)")
    p = sub.add_parser("install-pack")
    p.add_argument("source", nargs="?", default=None,
                   help="pack file-or-url (default: the baked default "
                        "pack for this host arch)")
    p.add_argument("--sha256", default=None,
                   help="required with a custom source")
    p.add_argument("--simulator", action="store_true",
                   help="install the Phone Simulator pack")
    p = sub.add_parser("create")
    p.add_argument("id")
    p.add_argument("--disk-gib", type=int, default=4)
    p.add_argument("--memory-mib", type=int, default=2048)
    p.add_argument("--simulator", action="store_true",
                   help="native-arch simulator profile (KVM on x86_64)")
    sub.add_parser("list")
    for verb in ("start", "stop", "status", "reset-profile", "delete",
                 "power", "reset"):
        p = sub.add_parser(verb)
        p.add_argument("id")
        if verb == "stop":
            p.add_argument("--force", action="store_true")
    for verb in ("screenshot", "frame"):
        p = sub.add_parser(verb)
        p.add_argument("id")
        p.add_argument("--out", default=None)
    p = sub.add_parser("tap")
    p.add_argument("id")
    p.add_argument("x", type=int)
    p.add_argument("y", type=int)
    p = sub.add_parser("key")
    p.add_argument("id")
    p.add_argument("name")
    p = sub.add_parser("log")
    p.add_argument("id")
    p.add_argument("--lines", type=int, default=80)
    args = ap.parse_args(argv)
    kind = "simulator" if getattr(args, "simulator", False) else "emulator"
    pack = pack_dir(args.pack, kind)
    try:
        if args.verb == "pack-status":
            result = pack_status(pack, kind)
        elif args.verb == "remove-pack":
            result = remove_pack(pack)
        elif args.verb == "install-pack":
            result = install_pack(args.source, args.sha256, pack, kind)
        elif args.verb == "create":
            result = create_profile(args.id, args.disk_gib, args.memory_mib, kind=kind)
        elif args.verb == "list":
            home = emulator_home()
            ids = sorted(os.listdir(home)) if os.path.isdir(home) else []
            result = {"emulators": [status(i) for i in ids
                                    if load_profile(i)]}
        elif args.verb == "start":
            result = start(args.id, args.pack)
        elif args.verb == "stop":
            result = stop(args.id, force=args.force)
        elif args.verb == "status":
            result = status(args.id)
        elif args.verb in ("screenshot", "frame"):
            out = args.out or os.path.join(profile_dir(args.id), "frame.png")
            result = frame(args.id, out)
        elif args.verb == "tap":
            result = tap(args.id, args.x, args.y)
        elif args.verb == "key":
            result = key(args.id, args.name)
        elif args.verb in ("power", "reset"):
            result = reset_guest(args.id, args.verb, args.pack)
        elif args.verb == "reset-profile":
            if running_pid(args.id):
                raise ValueError("stop the emulator before resetting its profile")
            profile = load_profile(args.id)
            if not profile:
                raise ValueError(f"no emulator {args.id!r}")
            disk = os.path.join(profile_dir(args.id), "disk.img")
            with open(disk, "wb") as f:
                f.truncate(profile.get("diskGiB", 4) * 1024 ** 3)
            result = {"id": args.id, "reset": True}
        elif args.verb == "delete":
            if running_pid(args.id):
                raise ValueError("stop the emulator before deleting it")
            shutil.rmtree(profile_dir(args.id), ignore_errors=True)
            result = {"id": args.id, "deleted": True}
        elif args.verb == "log":
            path = os.path.join(profile_dir(args.id), "serial.log")
            lines = []
            if os.path.isfile(path):
                with open(path, errors="replace") as f:
                    lines = f.read().splitlines()[-args.lines:]
            boot = serial_status(args.id)
            state = load_state(args.id)
            result = {"id": args.id, "lines": lines,
                      "renderer": boot["renderer"],
                      "lockReady": boot["lockReady"],
                      "displayActive": boot["displayActive"],
                      "bootId": state.get("bootId") or boot.get("bootId"),
                      "packVersion": (state.get("packVersion")
                                      or boot.get("packVersion")),
                      "started": state.get("started")}
        else:  # pragma: no cover
            raise ValueError(f"unknown verb {args.verb}")
    except (ValueError, OSError, RfbError) as e:
        print(json.dumps({"error": str(e)}))
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
