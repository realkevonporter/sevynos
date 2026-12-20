// M9 check: boot the SevynOS v2 M9 image in QEMU and prove the
// milestone — desktop polish (Kevon, 2026-11-09: full-screen desktop,
// wifi in Settings, movable/resizable windows, real app content)
// plus the installer (in-place updates on bare metal via the ESP
// sync).
//
//   0. Tokrah through Fabric (W6, 2026-12-08): the image stages
//      tokrah.sevyn into pristine; the gate installs it, drives
//      login -> feed -> go-live -> host -> end live against the
//      mock API (in-process on 127.0.0.1:7070), then launches it
//      windowed and screenshots. (The Node harness gate that built
//      the Tokrah bundle and ran drive-live.js is the M6
//      predecessor; this gate is the Fabric in-guest equivalent.)
//   1. Regression boot (-kernel/-initrd + the data disk, now
//      LABEL=SEVYN_DATA) at 1920x1080: the M6 stack still intact
//      (SEVYNOS_M5_READY etc.), the M7 init changes proved — DHCP
//      leases an address on eth0, the data disk mounts by label
//      (/dev/vda fallback), the real-hardware modules loaded (i915,
//      iwlwifi, nvme) — the M9 polish proved (full-screen shell at
//      1920x1080, move/resize drags, Settings wifi UI + app screens
//      via `sevyn app run --headless`, wifi no-hardware state, the
//      Phase 1 React Native test apps installed from test-bundles/
//      and run headlessly: mount + one tap, the SafeAreaView inset,
//      the Button tap).
//      (The full Tokrah live flow in-guest — phases A–D +
//      interactive dock launch — is removed with it until Tokrah
//      comes back.)
//   2. UEFI boot — ESP-sync apply (OVMF Secure Boot firmware + the
//      GPT disk image sevynos.img on a QEMU NVMe device — the boot
//      path the GF65 will use): a test-signed feed (version
//      m9-test-2, initramfs carrying a marker file) is served over
//      HTTP from the host (slirp 10.0.2.2); the update URL is set in
//      the data partition's update-config.json before boot; APPLY is
//      driven over the updater control serial; the VM reboots; the
//      harness then proves from the host that the ESP holds the new
//      kernel + initramfs, the old ones are preserved as .prev, and
//      grub.cfg has the default + previous entries. The marker
//      initramfs is padded with random bytes so the OLD sync's
//      three-copy peak overflows the 1152 MiB ESP while the reworked
//      two-copy peak lands — the phase must fail against the old
//      daemon, or the regression ships silently (M12 Genesis).
//   3. UEFI boot — post-apply: the updated image boots the NEW
//      initramfs (the marker file reads back from the Terminal) and
//      the new slot marks itself good.
//   4. UEFI boot — fallback: the slot state is tampered
//      (attempts=2, active=B, good=A) before boot; the daemon
//      restores the ESP from the good slot, flips active back, and
//      reboots; the harness proves the ESP + state are back on A.
//   5. UEFI boot — post-restore: the restored system boots clean.
//   6. Shutdown/restart (the shutdown fix): `sevyn reboot` from the
//      Terminal tears the guest down cleanly (daemons stopped, /data
//      unmounted) and the guest reboots (QEMU exits under
//      -no-reboot); a second boot proves `sevyn poweroff` the same
//      way; a third boot proves the SevynOS-logo system menu (M5:
//      tap the logo at the top-left, prove the shell attempts the
//      Genesis menu-open — the menu itself is Genesis-drawn and
//      this guest runs Weston, so no menu paints here and no Shut
//      Down pick can be tapped; the pick dispatch is proven by the
//      shell e2e test and the menu itself on the GF65). The
//      Settings Power section is proved by the headless Settings
//      run in step 1.
//
// Two modes for the UEFI boots (step 2-5), mirroring m8-check:
//   Test-key mode (no anchor committed): the image trusts a fresh
//     per-image TEST keypair; the harness signs the test feed with
//     the test private key and proves the full positive flow (apply
//     + ESP sync + post-apply boot + fallback + post-restore).
//   Anchor mode (v2/update/trusted-update-keys.json committed): the
//     image trusts the committed anchor (e.g. the real nightly key),
//     so no feed the harness can sign will verify. The harness
//     instead proves: the staged anchor in the image is byte-identical
//     to the committed anchor; a feed signed by an untrusted throwaway
//     key is refused on APPLY; and the ESP + slot state are unchanged
//     by the refusal. The positive apply path with the real key is
//     proven later by the real nightly feed + an in-place update on
//     hardware, not by this check.
//
// The UEFI boots prove the whole Secure Boot chain the same way the
// M7 check did — if one boots under the secboot OVMF, shim + GRUB +
// kernel are all signed by the chain the firmware trusts.
//
// Input is driven with QMP input-send-event (usb-tablet for absolute
// pointer, PS/2 keyboard) into the Terminal, exactly as m6-check.
// Screendumps use QMP screendump in PPM format. Results go to
// m9-check.json; boot logs, screendumps and the data disk stay in the
// build dir as artifacts.
//
// Usage: node v2/image/m9-check.mjs
// Env: SEVYN_V2_BUILD_DIR (default v2/image/build),
//      SEVYN_V2_M9_TIMEOUT (seconds, default 10800 — five boots
//      under TCG),
//      SEVYN_V2_SYSROOT (default / — the OVMF files live under
//      $SYSROOT/usr/share/OVMF),
//      SEVYN_V2_OVMF_CODE / SEVYN_V2_OVMF_VARS (OVMF firmware paths;
//      default the secboot CODE + the Microsoft-keys VARS).
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// The mock API is CommonJS; the check is ESM.
const requireCjs = createRequire(import.meta.url);
const OUT = process.env.SEVYN_V2_BUILD_DIR || join(ROOT, "image", "build");
const DISK = join(OUT, "m9-data.img");
const IMAGE = join(OUT, "sevynos.img");
const TIMEOUT_S = Number(process.env.SEVYN_V2_M9_TIMEOUT || 10800);
const QEMU = process.env.SEVYN_V2_QEMU || "qemu-system-x86_64";
// QEMU accelerator: "tcg" in the sandbox (no /dev/kvm), "kvm" on a
// box with real KVM. The go-live mount flush is 727-956ms under TCG,
// so the go-live taps are spaced 17s apart: a second tap is a fresh
// navigate, never a mid-flush re-entry.
const ACCEL = process.env.SEVYN_V2_ACCEL || "tcg";
const ANCHOR_FILE = join(ROOT, "update", "trusted-update-keys.json");
const GEN_KEY = join(ROOT, "..", "tools", "update-signing", "generate-key.mjs");
// Anchor mode: a real trust anchor is committed, so the image trusts
// the committed key(s) and the test-key path is gone. The harness
// signs the test feed with a throwaway keypair it generates itself
// (harness-only, in the git-ignored build dir, never staged into any
// image) and asserts the image refuses it.
const ANCHOR_MODE = existsSync(ANCHOR_FILE);
const THROWAWAY_KEY_FILE = join(OUT, "throwaway-signing-key.json");
let signKeyFile = join(OUT, "update-signing-key.json");
// OVMF firmware for the UEFI boot. CI installs ovmf on the runner
// (host sysroot /); the sandbox passes SEVYN_V2_SYSROOT to the
// fetched sysroot. The secboot CODE + the Microsoft-keys VARS is the
// pair that boots with Secure Boot ON and the MS certs enrolled —
// the GF65's firmware carries the same MS UEFI CA.
const SYSROOT = process.env.SEVYN_V2_SYSROOT || "/";
const OVMF_CODE =
  process.env.SEVYN_V2_OVMF_CODE ||
  join(SYSROOT, "usr/share/OVMF/OVMF_CODE_4M.secboot.fd");
const OVMF_VARS =
  process.env.SEVYN_V2_OVMF_VARS || join(SYSROOT, "usr/share/OVMF/OVMF_VARS_4M.ms.fd");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const started = Date.now();

const checks = [];
// Set by finish(): the beforeExit guard below uses it to tell a
// clean verdict from a silent exit.
let finished = false;
function check(name, ok, detail = "") {
  checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 300) });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}
// Informational only: logged, but does not gate the final result.
// Used for harness-health lines (e.g. "input written") whose
// downstream outcome checks are the real proof — a flaky match on
// the EXEC echo must not fail a run whose product flow passed.
function note(name, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

function execAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 300000, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.join(" ")}: ${stderr || err.message}`));
      else resolve(stdout);
    });
  });
}

function readLog(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function logLines(path) {
  // The serial console writes CRLF; strip the trailing \r so
  // end-anchored patterns (e.g. the ops JSON) match.
  const lines = readLog(path)
    .split("\n")
    .map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  // A trailing newline leaves a phantom "" after the last real line.
  // Counting it makes `logLines().length` one too big, so a
  // sinceLines scope taken at capture excludes the FIRST line that
  // lands after it: the press marker (m9: the (456,1021) dock press
  // was in the log, onPress fired, Browser launched — yet
  // pressConfirmed missed it twice) and the first ops line of a run
  // (the "no ops" cascade). The retry's down cannot save the press:
  // the button is already down, so no second marker is emitted.
  // Drop the phantom so the count is the real line count.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

async function waitForLog(path, pattern, timeoutMs, sinceLines = 0) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const lines = logLines(path).slice(sinceLines);
    const hit = lines.find((l) => pattern.test(l));
    if (hit) return hit;
    await sleep(500);
  }
  return null;
}

// --- PPM parsing + pixel counting (as m2/m3-check) ---
function parsePPM(path) {
  const buf = readFileSync(path);
  let i = 0;
  const nextToken = () => {
    while (i < buf.length && /\s/.test(String.fromCharCode(buf[i]))) i++;
    if (buf[i] === 0x23) {
      while (i < buf.length && buf[i] !== 0x0a) i++;
      return nextToken();
    }
    let s = "";
    while (i < buf.length && !/\s/.test(String.fromCharCode(buf[i]))) {
      s += String.fromCharCode(buf[i++]);
    }
    return s;
  };
  const magic = nextToken();
  if (magic !== "P6") throw new Error(`${path}: not P6 (${magic})`);
  const width = parseInt(nextToken(), 10);
  const height = parseInt(nextToken(), 10);
  const maxval = parseInt(nextToken(), 10);
  i++;
  const pixels = buf.subarray(i, i + width * height * 3);
  if (pixels.length < width * height * 3) throw new Error(`${path}: truncated`);
  return { width, height, maxval, pixels };
}

function countColor(img, r, g, b, tol = 10, box = null) {
  const { width: W, height: H, pixels } = img;
  const x0 = box?.x0 ?? 0;
  const y0 = box?.y0 ?? 0;
  const x1 = box?.x1 ?? W;
  const y1 = box?.y1 ?? H;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * W + x) * 3;
      if (
        Math.abs(pixels[i] - r) <= tol &&
        Math.abs(pixels[i + 1] - g) <= tol &&
        Math.abs(pixels[i + 2] - b) <= tol
      ) {
        n++;
      }
    }
  }
  return n;
}

// --- QMP client ---
// A QMP round-trip is a local-socket exchange QEMU answers in
// milliseconds; 60 s is far past any legitimate TCG-load stall, and
// bounds a write to a dead socket instead of hanging forever.
const QMP_TIMEOUT_MS = 60000;
class QMP {
  constructor(path) {
    this.path = path;
    this.buf = "";
    this.waiters = [];
    this.closed = false;
    this.sock = net.connect(path);
    this.sock.on("data", (d) => {
      this.buf += d.toString();
      let idx;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.event) continue;
        const w = this.waiters.shift();
        if (w) w(msg);
      }
    });
    // A dead QEMU must surface as an error, not a hang: when the
    // socket closes, every pending waiter rejects instead of waiting
    // forever. A tap that powers the guest off (the tray shutdown
    // probe) kills the socket mid-drag — without this, Node's event
    // loop empties and the check exits 0 without a verdict.
    const failWaiters = (err) => {
      this.closed = true;
      for (const w of this.waiters.splice(0)) w({ error: err });
    };
    this.sock.on("close", () => failWaiters({ message: "qmp socket closed" }));
    this.sock.on("error", (e) => failWaiters(e));
  }
  ready() {
    return new Promise((resolve, reject) => {
      this.sock.once("connect", resolve);
      this.sock.once("error", reject);
    });
  }
  execute(cmd, args) {
    return new Promise((resolve, reject) => {
      // The socket can already be dead when this runs: the close
      // fired during a sleep (pointerDrag's settle), when no waiter
      // was pending, so failWaiters had nothing to reject. A write
      // to the destroyed socket never settles — without this check
      // the event loop empties and the check exits 0 with no
      // verdict (the bisect false green, run 46166095132).
      if (this.closed || this.sock.destroyed) {
        reject(new Error(`${cmd}: qmp socket closed`));
        return;
      }
      const settle = (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(`${cmd}: ${JSON.stringify(msg.error)}`));
        else resolve(msg.return);
      };
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(settle);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error(`${cmd}: qmp timed out after ${QMP_TIMEOUT_MS}ms`));
      }, QMP_TIMEOUT_MS);
      this.waiters.push(settle);
      this.sock.write(JSON.stringify({ execute: cmd, arguments: args }) + "\n", (err) => {
        if (err) {
          clearTimeout(timer);
          const i = this.waiters.indexOf(settle);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(new Error(`${cmd}: qmp write failed: ${err.message}`));
        }
      });
    });
  }
  async capabilities() {
    await sleep(300);
    await this.execute("qmp_capabilities");
  }
  async input(events) {
    await this.execute("input-send-event", { events });
  }
  async screendump(path) {
    await this.execute("screendump", { filename: path, format: "ppm" });
  }
  close() {
    this.sock.destroy();
  }
}

async function shot(qmp, path) {
  await qmp.screendump(path);
  for (let attempt = 0; attempt < 6; attempt++) {
    await sleep(300);
    try {
      return parsePPM(path);
    } catch {
      // QEMU resolves the screendump command before the file is fully
      // flushed; retry a truncated parse (M1 settle lesson).
    }
  }
  throw new Error(`${path}: no readable frame after retries`);
}

// --- data disk (debugfs, read-only from the harness) ---
async function readState() {
  const out = await execAsync("debugfs", ["-R", "cat /slot-state.json", DISK]);
  return JSON.parse(out);
}

async function dumpSlot(slot, tag) {
  const kern = join(OUT, `m9-boot-${tag}-vmlinuz`);
  const initrd = join(OUT, `m9-boot-${tag}-initramfs.cpio.gz`);
  await execAsync("debugfs", ["-R", `dump /slots/${slot}/vmlinuz ${kern}`, DISK]);
  await execAsync("debugfs", [
    "-R",
    `dump /slots/${slot}/initramfs.cpio.gz ${initrd}`,
    DISK,
  ]);
  return { kern, initrd };
}

// --- one QEMU boot ---
// mode "kernel": the M6-style boot — -kernel/-initrd from the data
// disk's active slot, virtio data disk.
// mode "uefi": the M7 boot — OVMF (Secure Boot firmware) + the GPT
// disk image on a QEMU NVMe device; the bootloader (shim +
// GRUB on the ESP) loads the kernel, so there is no
// -kernel/-initrd/-append and no separate data disk. The GRUB
// menuentry carries console=tty0 console=ttyS0 sevyn.slot=A.
let currentBoot = null;

async function boot(tag, mode = "kernel") {
  const uefi = mode === "uefi";
  let bootSlot = "A";
  let kern = null;
  let initrd = null;
  if (!uefi) {
    const state = await readState();
    bootSlot = state.active;
    ({ kern, initrd } = await dumpSlot(bootSlot, tag));
  }
  const logPath = join(OUT, uefi ? `m9-uefi-boot-${tag}.log` : `m9-boot-${tag}.log`);
  // Archive the previous run's log before overwriting: a failing
  // run destroys its own evidence otherwise (the serial log is
  // overwritten every check run). Timestamped so runs don't clobber
  // each other.
  try {
    if (existsSync(logPath) && statSync(logPath).size > 0) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      copyFileSync(
        logPath,
        join(
          OUT,
          uefi ? `m9-uefi-boot-${tag}-${stamp}.log` : `m9-boot-${tag}-${stamp}.log`,
        ),
      );
    }
  } catch {}
  writeFileSync(logPath, "");
  // Synchronous appends, not a piped write stream: a stream buffers
  // in userspace, so readFileSync (which waitForLog polls) could not
  // see a line for minutes while the guest was idle — the EXEC line
  // for a files-write sat in the buffer through the whole 180s wait
  // and termCmd timed out even though the write had run (checks
  // 40/41/43). writeSync lands in the kernel page cache at once, so
  // a later readFileSync sees it.
  const logFd = openSync(logPath, "w");
  const appendLog = (chunk) => {
    try {
      writeSync(logFd, chunk);
    } catch {}
  };
  const ctlSock = join(OUT, `m9-${tag}-ctl.sock`);
  const appdSock = join(OUT, `m9-${tag}-appd.sock`);
  const updSock = join(OUT, `m9-${tag}-upd.sock`);
  const aidSock = join(OUT, `m9-${tag}-aid.sock`);
  const qmpSock = join(OUT, `m9-${tag}-qmp.sock`);
  // QEMU writes the NVRAM variables, so the UEFI boot gets a fresh
  // copy of the VARS file per run (never the shared original).
  let varsCopy = null;
  if (uefi) {
    if (!existsSync(OVMF_CODE)) {
      throw new Error(`OVMF code not found: ${OVMF_CODE}`);
    }
    if (!existsSync(OVMF_VARS)) {
      throw new Error(`OVMF vars not found: ${OVMF_VARS}`);
    }
    varsCopy = join(OUT, `m9-uefi-vars-${tag}.fd`);
    copyFileSync(OVMF_VARS, varsCopy);
  }
  const args = ["-machine", `q35,accel=${ACCEL}`, "-m", "4096", "-smp", "2"];
  if (uefi) {
    args.push(
      "-drive",
      `if=pflash,format=raw,unit=0,file=${OVMF_CODE},readonly=on`,
      "-drive",
      `if=pflash,format=raw,unit=1,file=${varsCopy}`,
      "-drive",
      `file=${IMAGE},format=raw,if=none,id=nvme0`,
      "-device",
      "nvme,drive=nvme0,serial=sevynos0",
    );
  } else {
    args.push(
      "-kernel",
      kern,
      "-initrd",
      initrd,
      "-append",
      `console=ttyS0 sevyn.slot=${bootSlot} sevyn.onboarding=0`,
    );
  }
  args.push(
    "-display",
    "none",
    "-vga",
    "none",
    "-monitor",
    "none",
    "-serial",
    "stdio",
    "-chardev",
    `socket,id=ctl,path=${ctlSock},server=on,wait=off`,
    "-device",
    "isa-serial,chardev=ctl",
    "-chardev",
    `socket,id=appd,path=${appdSock},server=on,wait=off`,
    "-device",
    "isa-serial,chardev=appd",
    "-chardev",
    `socket,id=upd,path=${updSock},server=on,wait=off`,
    "-device",
    "isa-serial,chardev=upd",
    "-chardev",
    `socket,id=aid,path=${aidSock},server=on,wait=off`,
    "-device",
    "pci-serial,chardev=aid",
    "-chardev",
    `socket,id=qmp,path=${qmpSock},server=on,wait=off`,
    "-mon",
    "chardev=qmp,mode=control",
  );
  if (!uefi) {
    args.push("-drive", `file=${DISK},format=raw,if=virtio,cache=writethrough`);
  }
  // M9: the GPU offers a 1920x1080 mode; weston.ini no longer pins
  // 1024x768, so Weston takes the output's preferred mode and the
  // shell fills the panel (the GF65 panel is 1920x1080 too).
  args.push(
    "-device",
    "virtio-gpu-pci,xres=1920,yres=1080",
    "-device",
    "qemu-xhci",
    "-device",
    "usb-tablet",
    // HDA audio (M9 volume proof): the image stages snd-hda-intel,
    // so an Intel HDA controller gives ALSA a real card 0 with a
    // Master element for audiod to drive — the probe logs
    // `audio device default available (card 0: ...)` and the startup
    // unmute logs `mixer: 'Master' volume set to 100%`. The `none`
    // backend discards the PCM (CI has no speakers) but the mixer
    // exists, which is what the volume proof needs.
    "-audiodev",
    "none,id=snd0",
    "-device",
    "intel-hda",
    "-device",
    "hda-duplex,audiodev=snd0",
    "-nic",
    "user,model=virtio-net-pci",
    "-no-reboot",
  );
  const qemu = spawn(QEMU, args, { stdio: ["ignore", "pipe", "pipe"] });
  qemu.stdout.on("data", appendLog);
  qemu.stderr.on("data", appendLog);
  const b = {
    tag,
    qemu,
    logPath,
    logFd,
    ctlSock,
    appdSock,
    updSock,
    aidSock,
    qmpSock,
    slot: bootSlot,
    exited: false,
    ctl: null,
    appd: null,
    upd: null,
    aid: null,
    qmp: null,
  };
  qemu.on("exit", () => {
    b.exited = true;
  });
  currentBoot = b;
  return b;
}

function waitForSocketFile(path, timeoutMs = 30000) {
  return (async () => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (existsSync(path)) return true;
      await sleep(200);
    }
    return false;
  })();
}

async function connectSockets(b) {
  const qmpPath = join(OUT, `m9-${b.tag}-qmp.sock`);
  if (!(await waitForSocketFile(qmpPath))) {
    throw new Error(`QMP socket never appeared: ${qmpPath}`);
  }
  let qmp = null;
  const deadline = Date.now() + 30000;
  for (;;) {
    qmp = new QMP(qmpPath);
    try {
      await qmp.ready();
      break;
    } catch (e) {
      try {
        qmp.close();
      } catch {}
      if (Date.now() >= deadline) throw e;
      await sleep(200);
    }
  }
  await qmp.capabilities();
  b.qmp = qmp;
  const connect = async (path) => {
    if (!(await waitForSocketFile(path))) {
      throw new Error(`control socket never appeared: ${path}`);
    }
    const deadline2 = Date.now() + 10000;
    for (;;) {
      try {
        return await new Promise((resolve, reject) => {
          const s = net.connect(path);
          s.once("connect", () => resolve(s));
          s.once("error", reject);
        });
      } catch (e) {
        if (Date.now() >= deadline2) throw e;
        await sleep(200);
      }
    }
  };
  b.ctl = await connect(join(OUT, `m9-${b.tag}-ctl.sock`));
  b.appd = await connect(join(OUT, `m9-${b.tag}-appd.sock`));
  b.upd = await connect(join(OUT, `m9-${b.tag}-upd.sock`));
  b.aid = await connect(join(OUT, `m9-${b.tag}-aid.sock`));
}

async function waitExit(b, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (b.exited) return true;
    await sleep(500);
  }
  return b.exited;
}

function closeBoot(b) {
  try {
    b.qmp?.close();
  } catch {}
  for (const s of [b.ctl, b.appd, b.upd, b.aid]) {
    try {
      s?.destroy();
    } catch {}
  }
  try {
    b.qemu.kill("SIGKILL");
  } catch {}
  try {
    if (b.logFd !== undefined) closeSync(b.logFd);
  } catch {}
}

// Drive appd over its control serial; replies arrive as APPD log
// lines on the console (the boot log).
async function appdCmd(b, cmd, pattern, timeoutMs = 15000) {
  const before = logLines(b.logPath).length;
  b.appd.write(cmd + "\n");
  return waitForLog(b.logPath, pattern, timeoutMs, before);
}

// Poll screendumps until the top bar + dock appear (the shell's first
// present can lag the mount by seconds under TCG; the m2-check
// render-timing flake). Returns the settled frame or null.
async function screenSettled(b, timeoutMs = 30000) {
  const shotPath = join(OUT, `m9-shot-${b.tag}.ppm`);
  const settleStart = Date.now();
  while (Date.now() - settleStart < timeoutMs) {
    try {
      const img = await shot(b.qmp, shotPath);
      // Top bar glass (polish surface (c)): the bar is the dock's
      // glass mirrored — the SAME two-layer stack, so the fill reads
      // the dock's (34,36,43), not a single-layer blend: the edge
      // ring's #ffffff0d paints under the fill, so ring 5% over the
      // flat base #06080F is (18,20,27), then fill 7% over that is
      // (34,36,43). (A single-layer fill-over-base blend gives
      // (35,37,43) — wrong; the m4.5 run on the first head proved it:
      // the bar rendered (34,36,43) over 27,236px and (35,37,43)
      // over only 4,586px.)
      const topBar = countColor(img, 34, 36, 43, 10, {
        x0: 0,
        y0: 0,
        x1: img.width,
        y1: 32,
      });
      // M9: the dock sits at the bottom of the CURRENT frame (1920x1080
      // in this check, not the M7 1024x768) — measure from the frame.
      // The settled signal is the dock's glass interior (34,36,43):
      // the edge ring's #ffffff0d paints under the pill, then the
      // pill's own #ffffff12 fill composites over it, over the
      // default wallpaper's flat base #06080F (the auras do not
      // reach the dock band).
      const dockBg = countColor(img, 34, 36, 43, 10, {
        x0: 0,
        y0: img.height - 96,
        x1: img.width,
        y1: img.height,
      });
      if (topBar > 10000 && dockBg > 2000) return img;
    } catch {
      // No readable frame yet; keep polling.
    }
    await sleep(1000);
  }
  return null;
}

// --- Terminal input helpers (QMP input-send-event, as m5-check) ---
// QMP key events carry qcodes, not evdev numbers:
//   { type: "key", data: { down, key: { type: "qcode", data } } }.
// Typing under TCG is slow (~360 ms/char: keyTap 120 ms + 180 ms
// sleep + 60 ms), so the headless input files keep the typed
// commands short and the in-bundle typing is done by the host's
// `type` event, not here.
async function keyDown(qmp, qcode) {
  await qmp.input([
    { type: "key", data: { down: true, key: { type: "qcode", data: qcode } } },
  ]);
}
async function keyUp(qmp, qcode) {
  await qmp.input([
    { type: "key", data: { down: false, key: { type: "qcode", data: qcode } } },
  ]);
}
async function keyTap(qmp, qcode) {
  await keyDown(qmp, qcode);
  await sleep(120);
  await keyUp(qmp, qcode);
}
// QKeyCode names for the characters the check types. Shifted
// characters hold left Shift while tapping the base key.
const QCODE_FOR = {
  " ": "spc",
  "/": "slash",
  ".": "dot",
  "-": "minus",
  ";": "semicolon",
};
const SHIFT_QCODE_FOR = {
  ":": "semicolon",
  "!": "1",
  "@": "2",
  "#": "3",
  $: "4",
  "%": "5",
  "^": "6",
  "&": "7",
  "*": "8",
  "(": "9",
  ")": "0",
  "=": "equal",
  _: "minus",
  "+": "equal",
  "?": "slash",
};
for (const c of "abcdefghijklmnopqrstuvwxyz0123456789") QCODE_FOR[c] = c;
async function typeText(qmp, text) {
  for (const ch of text) {
    if (ch >= "A" && ch <= "Z") {
      await keyDown(qmp, "shift");
      await keyTap(qmp, QCODE_FOR[ch.toLowerCase()]);
      await keyUp(qmp, "shift");
      await sleep(60);
      continue;
    }
    const shiftQc = SHIFT_QCODE_FOR[ch];
    if (shiftQc) {
      await keyDown(qmp, "shift");
      await keyTap(qmp, shiftQc);
      await keyUp(qmp, "shift");
      await sleep(60);
      continue;
    }
    const qc = QCODE_FOR[ch];
    if (!qc) throw new Error(`typeText: no QKeyCode for ${JSON.stringify(ch)}`);
    await keyTap(qmp, qc);
    await sleep(180);
  }
  await sleep(60);
}
// Type a command into the Terminal app and wait for the sevyn exec
// line `EXEC sevyn <cmd> -> 0` on the console (its stdout/stderr
// follow on the log). The regex escapes the command, so `;` and `=`
// inside it are literal.
async function termCmd(b, cmd, timeoutMs = 180000) {
  await typeText(b.qmp, cmd);
  await keyTap(b.qmp, "ret");
  // Match a prefix, not the whole command verbatim: QMP typing under
  // TCG occasionally drops a character, and the longest commands
  // (the C/D input files) would then never match and time out. The
  // prefix identifies the command; `-> 0` confirms it ran. A dropped
  // character inside the input file is caught downstream instead —
  // the run's outcome checks fail if a coordinate was mangled.
  // 80 chars, not 40: the longest commands share their first 40
  // chars and only diverge later, so a 40-char prefix matched a
  // stale earlier run (check 45: the C run "completed" on the probe
  // run's EXEC line).
  const esc = cmd.slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Search the whole log, not just lines after `before`: the 40-char
  // prefix includes the target filename, which is unique per command
  // in a run, so a stale match is impossible — and the `before` count
  // proved racy (checks 40/41: the write's EXEC line was in the log
  // with `-> 0` yet the scoped wait timed out).
  const hit = await waitForLog(
    b.logPath,
    new RegExp(`EXEC sevyn ${esc}.* -> 0`),
    timeoutMs,
    0,
  );
  return hit;
}
// --- compact ops log parsing ---
// The headless host logs one `HOST headless ops {json}` line per
// screen (texts + pressable rects). Return the latest one.
// sinceLines scopes the scan to lines after a run started: without
// it a caller reads the PREVIOUS probe's ops (the Notes screen's 4
// texts) and mistakes them for the current run's.
function latestOps(b, sinceLines = 0) {
  const lines = logLines(b.logPath).slice(sinceLines);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/HOST headless ops (\{.*\})$/);
    if (m) {
      try {
        return JSON.parse(m[1]);
      } catch {
        // The guest writes long ops lines in pieces; a line caught
        // mid-flush is unparseable. Do NOT fall back to an older
        // complete line — it is a stale screen from a previous app
        // (CI: the Store check read the Calendar's 44-text ops).
        // Return null so the caller retries until THIS run's line
        // finishes flushing.
        return null;
      }
    }
  }
  return null;
}
// Centre of a text rect (exact match, or first of several).
function textCenter(ops, text) {
  const t = (ops?.texts || []).find((t) => t.t === text);
  if (!t) return null;
  return { x: t.x + t.w / 2, y: t.y + t.h / 2 };
}
// Centre of the pressable rect containing a point (a button's
// Pressable wraps its label text; clicking the text alone does not
// hit-test). Falls back to the point itself.
// The pressable containing a point. Returns the SMALLEST containing
// pressable (the most specific / topmost element): the first match can
// be a full-screen overlay (check 47: the "Double tap to like"
// overlay, 800x400, contains the End button's point and was returned
// instead of the 44x32 End button itself).
function pressableFor(ops, x, y) {
  let best = null;
  for (const p of ops?.press || []) {
    if (x >= p.x && x <= p.x + p.w && y >= p.y && y <= p.y + p.h) {
      if (!best || p.w * p.h < best.w * best.h) best = p;
    }
  }
  if (best) return { x: best.x + best.w / 2, y: best.y + best.h / 2 };
  return { x, y };
}
// Tap point for a button whose label sits under a smaller overlapping
// pressable from another pager page. The (tabs) pager mounts the Live
// and Feed pages at the same layout origin in the host's presented
// ops, Feed drawn after (on top of) Live — so pressableFor's
// smallest-containing centre for "Start a Live Stream" lands on the
// Feed page's "Create Post" button (head3: tap (400,691) -> nodeId
// 260, which opened the post editor; the editor then threw in
// FullscreenMediaEditor and blanked the app). The label belongs to
// the containing pressable overlapping the label rect most; tap the
// widest strip of that button that no other pressable covers at the
// label's height. Returns null when no such strip verifies, so the
// caller can fall back to the other go-live entry instead of tapping
// the wrong button.
// --- M9 helpers: pointer drags, colour boxes, ESP + feed ---
// Type a command and wait for a specific exit code (termCmd only
// matches -> 0; the wifi no-hardware state exits 1 by design).
async function termCmdCode(b, cmd, code, timeoutMs = 180000) {
  await typeText(b.qmp, cmd);
  await keyTap(b.qmp, "ret");
  const esc = cmd.slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return waitForLog(
    b.logPath,
    new RegExp(`EXEC sevyn ${esc}.* -> ${code}`),
    timeoutMs,
    0,
  );
}

// Absolute-pointer move on the usb-tablet (axes 0..32767) with NO
// button press — a pure hover (a drag would press the tile and launch
// the app instead). Hover is static (highlight + tooltip only) —
// see the dock section.
async function pointerMove(qmp, W, H, x, y) {
  const ax = Math.max(0, Math.min(32767, Math.round((x / W) * 32767)));
  const ay = Math.max(0, Math.min(32767, Math.round((y / H) * 32767)));
  await qmp.input([
    { type: "abs", data: { axis: "x", value: ax } },
    { type: "abs", data: { axis: "y", value: ay } },
  ]);
}

async function moveAbs(qmp, W, H, x, y) {
  const ax = Math.max(0, Math.min(32767, Math.round((x / W) * 32767)));
  const ay = Math.max(0, Math.min(32767, Math.round((y / H) * 32767)));
  await qmp.input([
    { type: "abs", data: { axis: "x", value: ax } },
    { type: "abs", data: { axis: "y", value: ay } },
  ]);
}

// A press is only proven delivered when a host logs it: every host
// logs "HOST pointer down (x,y) -> nodeId N" for every delivered
// button press, hit or not (sevyn-rn-host.cc dispatchPointer). QMP
// accepts input-send-event even when the press never reaches any
// client — the lost-press family (the m9 drag press at (839,436),
// the #203 restore press, the m9 top-bar press) — so a bare send is
// not proof. Wait for a fresh marker after the press and re-send the
// press once if it never appears. The match is coordinate-free on
// purpose: app hosts log SURFACE-LOCAL coords (a press at global
// (682,70) on the Files window logs as (400,22)), so an exact-coord
// match can never confirm an app-window press — and the harness is
// the only input source, with presses sequential, so any fresh marker
// after our down is ours (sinceLines scoped, so a stale marker
// cannot false-positive). The 15 s window absorbs TCG slowness: a
// dock press on the first #212 head took ~11 s from send to host
// processing. Returns true when the press was confirmed. The caller
// keeps going on false — the assertions then fail loudly as before,
// with the WARNING in the log as the diagnostic.
async function pressConfirmed(qmp, logPath, W, H, x, y) {
  // The starting line count is captured ONCE, before the first
  // attempt: a marker that lands after attempt 1's window expires
  // but before the retry's capture would otherwise be excluded
  // from the retry's search (waitForLog slices from `before`).
  const before = logLines(logPath).length;
  for (let attempt = 0; attempt < 2; attempt++) {
    await moveAbs(qmp, W, H, x, y);
    await sleep(300);
    await qmp.input([{ type: "btn", data: { down: true, button: "left" } }]);
    const hit = await waitForLog(logPath, /HOST pointer down/, 15000, before);
    if (hit) return true;
    console.log(
      `m9-check: press at (${x},${y}) produced no HOST pointer down; re-sending once`,
    );
  }
  console.log(`m9-check: WARNING: press at (${x},${y}) still unconfirmed after retry`);
  return false;
}

// Absolute-pointer click on the usb-tablet (axes 0..32767): move,
// press left, release. A click on the shell's desktop area
// activates the shell surface; a click on a dock tile hits the
// tile's Pressable. With logPath the press is confirmed delivered
// (pressConfirmed); without it the press is sent bare.
async function pointerClick(qmp, W, H, x, y, logPath = null) {
  if (logPath) {
    await pressConfirmed(qmp, logPath, W, H, x, y);
  } else {
    await moveAbs(qmp, W, H, x, y);
    await sleep(300);
    await qmp.input([{ type: "btn", data: { down: true, button: "left" } }]);
  }
  await sleep(200);
  await qmp.input([{ type: "btn", data: { down: false, button: "left" } }]);
  await sleep(500);
}

// Absolute-pointer right-click on the usb-tablet (axes 0..32767):
// move, press right, release. The host translates a right-button
// press on a hit view with onContextMenu into the context-menu
// gesture (M6: the shell calls Sevyn.openMenu); a right-click on a
// view without onContextMenu does nothing. Sent bare — the caller
// judges it by the effect (the MENU open log line).
async function pointerRightClick(qmp, W, H, x, y) {
  await moveAbs(qmp, W, H, x, y);
  await sleep(300);
  await qmp.input([{ type: "btn", data: { down: true, button: "right" } }]);
  await sleep(200);
  await qmp.input([{ type: "btn", data: { down: false, button: "right" } }]);
  await sleep(500);
}

// Two clicks with no pointer move between them: the host's
// double-click window is 500ms. Sent blind and judged by the
// effect — confirming each press in turn (pressConfirmed waits up
// to 15s per press) would destroy the window, the same lesson as

// Absolute-pointer drag on the usb-tablet (axes 0..32767): move to
// the start, press left, step to the end, release. (S1: the host no
// longer turns a title-bar / edge press into an interactive move /
// resize — the compositor frame owns those. Drags here are for
// in-app gestures, e.g. the file drag, which JS handles.) With
// logPath the starting press is confirmed delivered
// (pressConfirmed); without it the press is sent bare (the tray
// shutdown drags).
async function pointerDrag(qmp, W, H, x0, y0, x1, y1, steps = 12, logPath = null) {
  const ax = (x) => Math.max(0, Math.min(32767, Math.round((x / W) * 32767)));
  const ay = (y) => Math.max(0, Math.min(32767, Math.round((y / H) * 32767)));
  if (logPath) {
    await pressConfirmed(qmp, logPath, W, H, x0, y0);
  } else {
    await qmp.input([
      { type: "abs", data: { axis: "x", value: ax(x0) } },
      { type: "abs", data: { axis: "y", value: ay(y0) } },
    ]);
    await sleep(300);
    await qmp.input([{ type: "btn", data: { down: true, button: "left" } }]);
  }
  await sleep(200);
  for (let i = 1; i <= steps; i++) {
    const x = Math.round(x0 + ((x1 - x0) * i) / steps);
    const y = Math.round(y0 + ((y1 - y0) * i) / steps);
    await qmp.input([
      { type: "abs", data: { axis: "x", value: ax(x) } },
      { type: "abs", data: { axis: "y", value: ay(y) } },
    ]);
    await sleep(80);
  }
  await qmp.input([{ type: "btn", data: { down: false, button: "left" } }]);
  await sleep(500);
}

// Bounding box of a colour in a frame (null when absent).
function colorBox(img, r, g, b, tol = 10, box = null) {
  const { width: W, height: H, pixels } = img;
  const x0 = box?.x0 ?? 0;
  const y0 = box?.y0 ?? 0;
  const x1 = box?.x1 ?? W;
  const y1 = box?.y1 ?? H;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -1;
  let maxY = -1;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * W + x) * 3;
      if (
        Math.abs(pixels[i] - r) <= tol &&
        Math.abs(pixels[i + 1] - g) <= tol &&
        Math.abs(pixels[i + 2] - b) <= tol
      ) {
        n++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (!n) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1, n };
}

// Locate an app window by the pixels its content changed between
// two frames (S2 harness fix — same primitive as m3/m13). S2
// removed the apps' own 40px title bars and the Weston guest draws
// no compositor frame, so there is no app-colour header band for a
// colour scan to find — the Calculator, whose keys are #111827 /
// #ffffff and whose display is white, has no violet anywhere, so
// the #8b5cf6 colorBox scan could never find it. The window is
// the bounding box of differing pixels inside the main area
// (below the 32px top bar, above the dock band). Returns
// {top, bottom, left, right, n} or null when fewer than
// `minChanged` pixels changed.
function diffWindowRect(before, after, minChanged = 2000) {
  const { width: W, height: H, pixels: a } = before;
  const { pixels: b } = after;
  const y0 = 32;
  const y1 = H - 96; // above the dock (its tile changes on launch)
  let top = -1;
  let bottom = -1;
  let left = W;
  let right = -1;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      const d =
        Math.abs(a[i] - b[i]) +
        Math.abs(a[i + 1] - b[i + 1]) +
        Math.abs(a[i + 2] - b[i + 2]);
      if (d > 30) {
        n++;
        if (top < 0) top = y;
        bottom = y;
        if (x < left) left = x;
        if (x > right) right = x;
      }
    }
  }
  if (n < minChanged) return null;
  return { top, bottom, left, right, n };
}

// The Terminal command-line inputs: solid #1f2937 strips, 28px high,
// spanning most of their window's width. A plain bounding box of the
// colour also catches the frost wallpaper's dark pixels (tol 12
// matches them), but the wallpaper never forms a 300px solid run at
// tol 4 — and the other apps' inputs are white/light, so #1f2937 is
// Terminal-only. Returns every bar {x, y, w, h} with h 24..32 and
// w >= minW, sorted by y (topmost first).
function findInputBars(img, minW = 300) {
  const { width: W, height: H, pixels } = img;
  const rows = [];
  // Scan to the bottom edge, not just above the dock: the compositor
  // cascades a new window far down-right (Terminal 2 landed at
  // (982,510), its input bar at y=974), so a bar can overlap the
  // dock zone. The dock itself never matches: it is ~86px tall and
  // the bars below require h 24..32, and its icons are not #1f2937.
  // (Verified on the head-5 union shot: full-height scan finds
  // exactly the two Terminal bars, no dock false positive.)
  for (let y = 32; y < H; y++) {
    let best = null;
    let runX = 0;
    let runLen = 0;
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      const hit =
        Math.abs(pixels[i] - 31) <= 4 &&
        Math.abs(pixels[i + 1] - 41) <= 4 &&
        Math.abs(pixels[i + 2] - 55) <= 4;
      if (hit) {
        if (runLen === 0) runX = x;
        runLen++;
      } else {
        if (runLen >= minW && (!best || runLen > best.len)) {
          best = { x: runX, len: runLen };
        }
        runLen = 0;
      }
    }
    if (runLen >= minW && (!best || runLen > best.len)) {
      best = { x: runX, len: runLen };
    }
    if (best) rows.push({ y, x: best.x, w: best.len });
  }
  // Group consecutive rows into bars (edge rows blend and may run
  // short — group on y alone, keep the widest run and its x).
  const bars = [];
  for (const r of rows) {
    const last = bars[bars.length - 1];
    if (last && r.y <= last.y + last.h + 1) {
      last.h = r.y - last.y + 1;
      if (r.w > last.w) {
        last.w = r.w;
        last.x = r.x;
      }
    } else {
      bars.push({ x: r.x, y: r.y, w: r.w, h: 1 });
    }
  }
  return bars.filter((bar) => bar.h >= 24 && bar.h <= 32 && bar.w >= minW);
}

// --- ESP + data partition surgery (host-side, rootless) ---
// The GPT image's partitions are addressed by byte offset (mtools
// @@offset for the FAT ESP; dd extract + debugfs for the ext4 data
// partition — debugfs cannot take an offset).
function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function partRange(partNum) {
  const out = await execAsync("sgdisk", ["-p", IMAGE]);
  const line = out.split("\n").find((l) => new RegExp(`^\\s*${partNum}\\s`).test(l));
  if (!line) throw new Error(`sgdisk: no partition ${partNum} in ${IMAGE}`);
  const cols = line.trim().split(/\s+/);
  const start = Number(cols[1]);
  const end = Number(cols[2]);
  if (!start || !end || end < start) throw new Error(`sgdisk: bad range: ${line}`);
  return { startByte: start * 512, sectors: end - start + 1 };
}

const MTOOLS_ENV = { ...process.env, MTOOLS_SKIP_CHECK: "1" };

async function espRead(guestPath, outPath) {
  const { startByte } = await partRange(1);
  await execAsync("mcopy", ["-i", `${IMAGE}@@${startByte}`, `::${guestPath}`, outPath], {
    env: MTOOLS_ENV,
  });
  return outPath;
}

async function espWrite(hostPath, guestPath) {
  const { startByte } = await partRange(1);
  await execAsync(
    "mcopy",
    ["-o", "-i", `${IMAGE}@@${startByte}`, hostPath, `::${guestPath}`],
    { env: MTOOLS_ENV },
  );
}

async function dataExtract() {
  const { startByte, sectors } = await partRange(2);
  const part = join(OUT, "m9-data-part.img");
  await execAsync("dd", [
    `if=${IMAGE}`,
    `of=${part}`,
    "bs=512",
    `skip=${startByte / 512}`,
    `count=${sectors}`,
    "status=none",
  ]);
  return part;
}

async function dataWriteBack(part) {
  const { startByte } = await partRange(2);
  await execAsync("dd", [
    `if=${part}`,
    `of=${IMAGE}`,
    "bs=512",
    `seek=${startByte / 512}`,
    "conv=notrunc",
    "status=none",
  ]);
}

async function dataRead(guestPath) {
  const part = await dataExtract();
  return execAsync("debugfs", ["-R", `cat ${guestPath}`, part]);
}

async function dataWrite(hostPath, guestPath) {
  const part = await dataExtract();
  // Replay the ext4 journal before the debugfs write. debugfs edits
  // the partition image directly and bypasses the journal; the guest's
  // mount then replays the journal, which still holds the OLD file
  // content (the esp-boot daemon's write) and silently reverts the
  // debugfs change — the daemon reads attempts=0 and the fallback
  // never triggers (run13/run15). e2fsck -fy replays + clears the
  // journal so the guest mounts a clean filesystem and sees the
  // debugfs write. e2fsck exits 1 when it corrected something
  // (a journal replay), so tolerate 0/1 and fail only above that.
  await execAsync("sh", ["-c", `e2fsck -fy ${part} || [ $? -le 1 ]`]);
  // debugfs `write` refuses to overwrite an existing file ("Ext2 file
  // already exists", exit 0 — a silent no-op), so remove it first.
  // The rm fails when the file is absent; that is fine, the write
  // creates it. Without the rm the fallback's tampered state never
  // lands and the daemon reads attempts=0 (run11).
  await execAsync("debugfs", ["-w", "-R", `rm ${guestPath}`, part]).catch(() => {});
  await execAsync("debugfs", ["-w", "-R", `write ${hostPath} ${guestPath}`, part]);
  // Verify the write landed on the extracted partition before writing
  // it back: a silent debugfs no-op must fail loudly here, not surface
  // later as a fallback that never triggers (run12).
  const want = readFileSync(hostPath, "utf8");
  const got = await execAsync("debugfs", ["-R", `cat ${guestPath}`, part]);
  if (got !== want) {
    throw new Error(
      `dataWrite: read-back mismatch for ${guestPath} (wanted ${JSON.stringify(want)}, got ${JSON.stringify(got)})`,
    );
  }
  await dataWriteBack(part);
}

// Parse the committed anchor. Returns { anchor } on success or
// { error } when it is missing, malformed, or empty — a malformed
// anchor is refused, never trusted (the image build refuses it too).
function readAnchor() {
  let anchor;
  try {
    anchor = JSON.parse(readFileSync(ANCHOR_FILE, "utf8"));
  } catch (e) {
    return { error: `committed anchor is not valid JSON: ${e.message}` };
  }
  if (
    !anchor ||
    typeof anchor !== "object" ||
    !Array.isArray(anchor.keys) ||
    anchor.keys.length === 0
  ) {
    return { error: "committed anchor needs a non-empty keys array" };
  }
  for (const entry of anchor.keys) {
    const kid = entry?.keyId;
    const jwk = entry?.publicKeyJwk;
    if (typeof kid !== "string" || kid.length === 0) {
      return { error: "anchor entry without a keyId" };
    }
    if (
      !jwk ||
      jwk.kty !== "OKP" ||
      jwk.crv !== "Ed25519" ||
      typeof jwk.x !== "string" ||
      jwk.x.length === 0
    ) {
      return {
        error: `anchor key ${kid}: publicKeyJwk is not an Ed25519 OKP JWK`,
      };
    }
    if (Buffer.from(jwk.x, "base64url").length !== 32) {
      return { error: `anchor key ${kid}: public key is not 32 bytes` };
    }
  }
  return { anchor };
}

// Extract the trust anchor staged in the built initramfs and compare
// it byte-for-byte with the committed anchor. The image must trust
// exactly the committed key(s) — nothing else, nothing malformed.
async function stagedAnchorEqualsCommitted() {
  const tmp = join(OUT, "anchor-extract");
  await execAsync("mkdir", ["-p", tmp]);
  try {
    await execAsync("sh", [
      "-c",
      `zstd -dc "${join(OUT, "initramfs.cpio.gz")}" | (cd "${tmp}" && cpio -id --quiet)`,
    ]);
    const staged = readFileSync(
      join(tmp, "usr", "share", "sevyn", "trusted-update-keys.json"),
    );
    return staged.equals(readFileSync(ANCHOR_FILE));
  } finally {
    await execAsync("rm", ["-rf", tmp]);
  }
}

// Build the test feed: the built kernel + a marker initramfs (the
// built initramfs plus /m9-esp-marker), signed with the build's TEST
// keypair, served over HTTP from the host. The guest reaches the
// host at 10.0.2.2 (slirp). Returns the feed facts the assertions
// need. The server stays up until the caller closes it.
async function buildTestFeed() {
  const feedDir = join(OUT, "m9-test-feed");
  rmSync(feedDir, { recursive: true, force: true });
  mkdirSync(feedDir, { recursive: true });
  const markerDir = join(OUT, "m9-marker-initramfs");
  rmSync(markerDir, { recursive: true, force: true });
  mkdirSync(markerDir, { recursive: true });
  await execAsync("sh", [
    "-c",
    `zstd -dc ${join(OUT, "initramfs.cpio.gz")} | (cd ${markerDir} && cpio -id --quiet)`,
  ]);
  writeFileSync(join(markerDir, "m9-esp-marker"), "M9-ESP-TEST-2\n");
  // ESP-sync geometry padding (M12 Genesis): the old sync preserved
  // .prev FIRST, so its peak held THREE copies of the boot set
  // (old + .prev + temp-new) on the 1152 MiB ESP. The M9 image's
  // initramfs is small enough that three copies still fit, so the
  // esp-apply phase would pass against the OLD daemon too and the
  // regression would ship silently — exactly how the fd584a34
  // in-place update died on the GF65. Pad the marker initramfs with
  // incompressible random bytes so the old peak overflows the ESP
  // while the reworked two-copy peak still lands with headroom.
  //   old peak = 3K + 2I + I_new + E   (K kernel, I old initramfs,
  //                                     I_new padded initramfs,
  //                                     E other ESP contents)
  //   new peak = 2K + I + I_new + E    (plus the daemon's 32 MiB
  //                                     pre-check margin)
  // The padding must also fit the data partition's two slots
  // (2K + I + I_new). If the initramfs is already big enough that
  // the old peak overflows on its own, no padding is needed.
  const MiB = 1024 * 1024;
  const kernSize = statSync(join(OUT, "vmlinuz")).size;
  const initSize = statSync(join(OUT, "initramfs.cpio.gz")).size;
  const espTotal = (await partRange(1)).sectors * 512;
  const dataTotal = (await partRange(2)).sectors * 512;
  const ESP_OTHER = 32 * MiB; // shim + GRUB + BOOTX64.EFI + grub.cfg
  const oldPeakNoPad = 3 * kernSize + 3 * initSize + ESP_OTHER;
  let padding = 0;
  if (oldPeakNoPad <= espTotal) {
    const lower = espTotal - oldPeakNoPad + 16 * MiB; // old peak must exceed the ESP by >= 16 MiB
    const upper = Math.min(
      espTotal - (2 * kernSize + 2 * initSize + ESP_OTHER) - 96 * MiB, // new peak + 32 margin + 64 headroom
      dataTotal - 16 * MiB - (2 * kernSize + 2 * initSize), // data slots fit
    );
    if (lower > upper) {
      throw new Error(
        `m9 ESP geometry has no padding window: kernel ${(kernSize / MiB).toFixed(1)} MiB, ` +
          `initramfs ${(initSize / MiB).toFixed(1)} MiB, ESP ${(espTotal / MiB).toFixed(1)} MiB, ` +
          `data ${(dataTotal / MiB).toFixed(1)} MiB — need padding ${(lower / MiB).toFixed(1)}..${(upper / MiB).toFixed(1)} MiB`,
      );
    }
    padding = Math.floor((lower + upper) / 2 / MiB) * MiB;
    await execAsync("dd", [
      "if=/dev/urandom",
      `of=${join(markerDir, "m9-esp-padding")}`,
      "bs=1M",
      `count=${padding / MiB}`,
      "status=none",
    ]);
  }
  console.log(
    `m9 esp geometry: kernel ${(kernSize / MiB).toFixed(1)} MiB, initramfs ${(initSize / MiB).toFixed(1)} MiB, ` +
      `ESP ${(espTotal / MiB).toFixed(1)} MiB, padding ${(padding / MiB).toFixed(0)} MiB`,
  );
  // The marker initramfs must report the FEED version (m9-test-2),
  // not the build version: the daemon's check_health syncs the slot
  // state's version to the running OS version, so a marker that still
  // says the build version would clobber m9-test-2 back to it on boot
  // and the fallback's tampered state would not match.
  writeFileSync(join(markerDir, "usr", "share", "sevyn", "os-version"), "m9-test-2\n");
  await execAsync("sh", [
    "-c",
    `(cd ${markerDir} && find . | cpio -o -H newc --quiet | gzip -9 > ${join(feedDir, "initramfs.cpio.gz")})`,
  ]);
  copyFileSync(join(OUT, "vmlinuz"), join(feedDir, "vmlinuz"));
  // Prove the geometry with the MEASURED padded initramfs (the
  // repack can shift gzip size by a few KB): the old three-copy peak
  // must overflow the ESP — so the phase fails against the old
  // daemon — while the new two-copy peak fits with headroom.
  const newInitSize = statSync(join(feedDir, "initramfs.cpio.gz")).size;
  const oldPeak = 3 * kernSize + 2 * initSize + newInitSize + ESP_OTHER;
  const newPeak = 2 * kernSize + initSize + newInitSize + ESP_OTHER;
  check(
    "esp: test geometry — old three-copy peak overflows the ESP",
    padding > 0 ? oldPeak > espTotal + 16 * MiB : oldPeak > espTotal,
    `old peak ${(oldPeak / MiB).toFixed(1)} MiB vs ESP ${(espTotal / MiB).toFixed(1)} MiB (padding ${(padding / MiB).toFixed(0)} MiB)`,
  );
  check(
    "esp: test geometry — new two-copy peak fits with headroom",
    newPeak + 32 * MiB + 64 * MiB <= espTotal,
    `new peak ${(newPeak / MiB).toFixed(1)} MiB, ESP ${(espTotal / MiB).toFixed(1)} MiB`,
  );
  check(
    "esp: test geometry — data slots fit the new initramfs",
    2 * kernSize + initSize + newInitSize <= dataTotal - 16 * MiB,
    `slots ${((2 * kernSize + initSize + newInitSize) / MiB).toFixed(1)} MiB vs data ${(dataTotal / MiB).toFixed(1)} MiB`,
  );
  // In anchor mode the signing key is the harness throwaway keypair
  // (generated by the anchor-mode setup before this runs); in
  // test-key mode it is the build-time TEST keypair.
  const keyFile = signKeyFile;
  if (!existsSync(keyFile)) {
    throw new Error(
      `no signing key at ${keyFile} — ` +
        (ANCHOR_MODE
          ? `anchor mode needs the harness throwaway keypair`
          : `the build uses a committed anchor; the M9 check needs the build-time TEST keypair`),
    );
  }
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url.split("?")[0]).replace(/^\/+/, "");
    const file = join(feedDir, name);
    if (!name || !file.startsWith(feedDir) || !existsSync(file)) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(readFileSync(file));
  });
  const port = await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
  const feed = {
    version: "m9-test-2",
    channel: "nightly",
    publishedAt: new Date().toISOString(),
    releaseNotes: "SevynOS M9 ESP-sync test.",
    artifacts: [
      {
        kind: "vmlinuz",
        url: `http://10.0.2.2:${port}/vmlinuz`,
        sha256: sha256File(join(feedDir, "vmlinuz")),
        sizeBytes: statSync(join(feedDir, "vmlinuz")).size,
      },
      {
        kind: "initramfs",
        url: `http://10.0.2.2:${port}/initramfs.cpio.gz`,
        sha256: sha256File(join(feedDir, "initramfs.cpio.gz")),
        sizeBytes: statSync(join(feedDir, "initramfs.cpio.gz")).size,
      },
    ],
  };
  writeFileSync(join(feedDir, "updates.json"), JSON.stringify(feed, null, 2) + "\n");
  await execAsync("node", [
    join(ROOT, "..", "tools", "update-signing", "sign-feed.mjs"),
    "--feed",
    join(feedDir, "updates.json"),
    "--key-file",
    keyFile,
  ]);
  return {
    dir: feedDir,
    port,
    server,
    url: `http://10.0.2.2:${port}/updates.json`,
    kernHash: feed.artifacts[0].sha256,
    initHash: feed.artifacts[1].sha256,
    origKernHash: sha256File(join(OUT, "vmlinuz")),
    origInitHash: sha256File(join(OUT, "initramfs.cpio.gz")),
  };
}

async function main() {
  const t0 = Date.now();
  const timeout = setTimeout(() => {
    console.error(`M9 check timed out after ${TIMEOUT_S}s`);
    process.exit(2);
  }, TIMEOUT_S * 1000);
  timeout.unref();

  // Setup: data disk (slot A = the built image) + the GPT disk image.
  for (const f of ["vmlinuz", "initramfs.cpio.gz", "os-version", "sevynos.img"]) {
    if (!existsSync(join(OUT, f))) {
      console.error(
        `error: missing ${join(OUT, f)} — run v2/image/build-m9-image.sh first`,
      );
      process.exit(1);
    }
  }
  const versionV1 = readFileSync(join(OUT, "os-version"), "utf8").trim();
  await execAsync("python3", [
    join(ROOT, "image", "make-data-disk.py"),
    "--kernel",
    join(OUT, "vmlinuz"),
    "--initramfs",
    join(OUT, "initramfs.cpio.gz"),
    "--version",
    versionV1,
    "--out",
    DISK,
    "--label",
    "SEVYN_DATA",
  ]);
  check("setup: data disk created (slot A = built image)", existsSync(DISK));
  // The disk image's partition table (verified again by the UEFI boot
  // itself, which only works if the table + ESP are right).
  let sgdiskOut = "";
  try {
    sgdiskOut = await execAsync("sgdisk", ["-p", IMAGE]);
  } catch (e) {
    sgdiskOut = String(e);
  }
  check(
    "setup: sevynos.img is a GPT disk (EFI System + Sevyn data)",
    sgdiskOut.includes("EFI System") && sgdiskOut.includes("Sevyn data"),
    sgdiskOut.split("\n").slice(0, 3).join(" | "),
  );
  const state0 = await readState();
  check(
    "setup: slot state starts at A/A/0",
    state0.active === "A" &&
      state0.good === "A" &&
      state0.attempts === 0 &&
      state0.version === versionV1,
    JSON.stringify(state0),
  );

  const b = await boot("main");
  await connectSockets(b);

  // Boot: the M5 stack still intact.
  const ready = await waitForLog(b.logPath, /SEVYNOS_M5_READY/, 300000);
  check("boot: SEVYNOS_M5_READY", !!ready);
  const ready45 = await waitForLog(b.logPath, /SEVYNOS_M4_5_READY/, 30000);
  check("boot: SEVYNOS_M4_5_READY (M4.5 stack intact)", !!ready45);
  const ping = await appdCmd(b, "PING", /APPD PONG/);
  check("appd: PING -> PONG", !!ping);

  // M7: the init changes, proved on the regression boot. The lease
  // line carries the address: `sevyn net
  // status` prints it to the Terminal window, not the serial log,
  // so the init echoes it in the lease line.
  const dhcp = await waitForLog(
    b.logPath,
    /M7 init: DHCP lease on eth0 \(10\.0\.2\.15\)/,
    30000,
  );
  check("m9: DHCP lease on eth0 with address 10.0.2.15", !!dhcp);
  const dataMount = await waitForLog(
    b.logPath,
    /M7 init: data disk mounted \(\/dev\/vda\)/,
    30000,
  );
  check("m9: data disk mounted (/dev/vda fallback path)", !!dataMount);
  const modulesLine = await waitForLog(b.logPath, /M7 init: loaded modules:/, 30000);
  const modulesOk =
    !!modulesLine &&
    / i915 /.test(modulesLine) &&
    / iwlwifi /.test(modulesLine) &&
    / nvme /.test(modulesLine);
  check(
    "m9: real-hardware modules loaded (i915, iwlwifi, nvme)",
    modulesOk,
    modulesLine ? modulesLine.slice(0, 200) : "no modules line",
  );

  const settled = await screenSettled(b, 60000);
  check("shell: top bar + dock settled on screen", !!settled);

  // M9: full screen — the settled frame is 1920x1080 (the GPU's
  // preferred mode), the top bar reaches the right edge, and the
  // dock sits at the bottom of the frame.
  const fsOk = !!settled && settled.width === 1920 && settled.height === 1080;
  check(
    "m9: desktop is full screen at 1920x1080",
    fsOk,
    settled ? `${settled.width}x${settled.height}` : "no settled frame",
  );
  let fsEdge = false;
  if (settled) {
    // Top-right corner: inside the violet aura circle, so the glass
    // composite there is (66,68,84) — aura rgba(139,156,254,0.20)
    // over the flat base is (32,37,62), then grain veil, ring, fill:
    // the same two-layer stack as the flat band, over the aura
    // instead of the base. Measured on the m4.5 run's final frame.
    fsEdge =
      countColor(settled, 66, 68, 84, 10, {
        x0: 1728,
        y0: 0,
        x1: 1920,
        y1: 32,
      }) > 1000;
  }
  check("m9: top bar spans the full 1920 width", fsEdge);

  // Diagnostic for the dock: ask appd for its LIST over the control
  // serial and count the apps it reports. The icons check below
  // proves what the DOCK shows; this proves what appd KNOWS — if
  // appd lists 15 incl. messages but the dock shows fewer, the gap is
  // between appd and the dock (host/renderer/shell), not the
  // registry. The serial log duplicates lines, so ids are deduped.
  const listBefore = logLines(b.logPath).length;
  b.appd.write("LIST\n");
  const listOk = await waitForLog(b.logPath, /APPD LIST OK/, 15000, listBefore);
  const listIds = new Set();
  for (const l of logLines(b.logPath).slice(listBefore)) {
    const idx = l.indexOf("APPD LIST ");
    if (idx < 0 || l.includes("APPD LIST OK")) continue;
    listIds.add(l.slice(idx + 10).split("|")[0]);
  }
  check(
    "appd LIST returns 16 apps incl. messages and video",
    !!listOk && listIds.size === 16 && listIds.has("messages") && listIds.has("video"),
    `${listIds.size} apps: ${[...listIds].sort().join(",")}`,
  );

  // App icons (direction C): every dock tile paints its staged icon —
  // a vertical gradient in the app colour with a white glyph — instead
  // of the flat tile + monogram. The gradient is the proof: a flat
  // tile would read the same colour at its top and bottom edges, while
  // the icon reads lightened at the top and darkened at the bottom.
  //
  // Live dock order is appd's alphabetical seed order (sevyn-appd.c
  // seed_from_pristine qsorts the *.sevyn names), NOT the apps.ts
  // fallback order. The icons check below finds each tile by its
  // gradient top colour, so it does not depend on positions at all —
  // the dock holds 15 apps (the 15 stock registry apps incl. video
  // and installer — tokrah is out
  // of the build for now), and any app missing from the dock fails
  // its own entry, not its neighbour.
  const ICON_APPS = [
    ["browser", "#0ea5e9"],
    ["calculator", "#8b5cf6"],
    ["calendar", "#ef4444"],
    ["calls", "#7c3aed"],
    ["camera", "#14b8a6"],
    ["files", "#3b82f6"],
    ["installer", "#2563eb"],
    ["messages", "#22c55e"],
    ["music", "#ec4899"],
    ["notes", "#eab308"],
    ["photos", "#f59e0b"],
    ["settings", "#6b7280"],
    ["store", "#f97316"],
    ["terminal", "#111827"],
    ["video", "#6366f1"],
  ];
  const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const lighten = (rgb, f) =>
    rgb.map((c) => Math.min(255, Math.round(c + (255 - c) * f)));
  const darken = (rgb, f) => rgb.map((c) => Math.max(0, Math.round(c * (1 - f))));
  const pxAt = (img, x, y) => {
    const i = (y * img.width + x) * 3;
    return [img.pixels[i], img.pixels[i + 1], img.pixels[i + 2]];
  };
  const closeTo = (a, b, tol) => a.every((v, i) => Math.abs(v - b[i]) <= tol);
  const whiteIn = (img, x0, y0, x1, y1) => {
    let n = 0;
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) {
        const i = (y * img.width + x) * 3;
        if (img.pixels[i] > 200 && img.pixels[i + 1] > 200 && img.pixels[i + 2] > 200)
          n++;
      }
    return n;
  };
  // Find a dock tile by its gradient (position-free). Gradient
  // tiles never contain the exact base colour, so a finder on the
  // base colour returns null for every tile. The finder tries the
  // lightened TOP colour in the top band AND the darkened BOTTOM
  // colour in the bottom band, and takes the longer run: a window
  // can cover the TOP of the dock (its bottom edge lands mid-tile),
  // hiding the top rows — the bottom rows stay visible. Returns
  // {x, yTop} (tile centre x, tile top row) or null. Both colours
  // are pairwise distinct at tol 8 across all 15 apps, so the
  // lookup is unambiguous — but the find itself uses at most tol 8:
  // in a gradient's middle rows a neighbour's top colour can come
  // within 14 of another's mid-gradient, while a true tile still
  // matches >=6 rows at tol 8 and the closest cross-app approach
  // in the scan band is 9+.
  const findDockTile = (img, r, g, bl, tol = 14) => {
    const ftol = Math.min(tol, 8);
    const { width: W, height: H, pixels } = img;
    const y0 = H - 96;
    const scanBand = (want, yStart, yEnd) => {
      const colCount = new Array(W).fill(0);
      for (let y = yStart; y <= yEnd; y++) {
        for (let x = 0; x < W; x++) {
          const i = (y * W + x) * 3;
          if (
            Math.abs(pixels[i] - want[0]) <= ftol &&
            Math.abs(pixels[i + 1] - want[1]) <= ftol &&
            Math.abs(pixels[i + 2] - want[2]) <= ftol
          ) {
            colCount[x]++;
          }
        }
      }
      let best = null;
      let runStart = -1;
      for (let x = 0; x <= W; x++) {
        const dense = x < W && colCount[x] >= 4;
        if (dense && runStart < 0) runStart = x;
        if (!dense && runStart >= 0) {
          const run = { x0: runStart, x1: x - 1 };
          if (!best || run.x1 - run.x0 > best.x1 - best.x0) best = run;
          runStart = -1;
        }
      }
      if (!best || best.x1 - best.x0 < 40) return null;
      return best;
    };
    const wantTop = lighten([r, g, bl], 0.22);
    const wantBottom = darken([r, g, bl], 0.14);
    const topRun = scanBand(wantTop, y0 + 6, y0 + 21);
    const botRun = scanBand(wantBottom, y0 + 50, y0 + 68);
    let run = null;
    let fromTop = true;
    if (topRun && botRun) {
      if (botRun.x1 - botRun.x0 > topRun.x1 - topRun.x0) {
        run = botRun;
        fromTop = false;
      } else {
        run = topRun;
      }
    } else if (topRun) {
      run = topRun;
    } else if (botRun) {
      run = botRun;
      fromTop = false;
    }
    if (!run) return null;
    const cx = Math.round((run.x0 + run.x1) / 2);
    let yTop = -1;
    if (fromTop) {
      // Tile top: first row at the centre column matching the top colour.
      for (let y = y0; y <= y0 + 26; y++) {
        const i = (y * W + cx) * 3;
        if (
          Math.abs(pixels[i] - wantTop[0]) <= ftol &&
          Math.abs(pixels[i + 1] - wantTop[1]) <= ftol &&
          Math.abs(pixels[i + 2] - wantTop[2]) <= ftol
        ) {
          yTop = y;
          break;
        }
      }
    } else {
      // Tile top from the bottom edge: last row matching the bottom
      // colour at the centre column, minus the 56px tile height.
      let yBot = -1;
      for (let y = y0 + 50; y <= y0 + 70; y++) {
        const i = (y * W + cx) * 3;
        if (
          Math.abs(pixels[i] - wantBottom[0]) <= ftol &&
          Math.abs(pixels[i + 1] - wantBottom[1]) <= ftol &&
          Math.abs(pixels[i + 2] - wantBottom[2]) <= ftol
        ) {
          yBot = y;
        }
      }
      if (yBot >= 0) yTop = yBot - 55;
    }
    if (yTop < 0) return null;
    return { x: cx, yTop };
  };
  let iconsOk = !!settled;
  const iconDetail = [];
  // Gradient-finder positions, reused by the dock section below: the
  // icons check already proves every tile paints, so the dock checks
  // below only need the end tiles' positions (no second scan).
  const foundTiles = {};
  if (settled) {
    ICON_APPS.forEach(([id, color]) => {
      const [r, g, b] = hexRgb(color);
      const tile = findDockTile(settled, r, g, b, 14);
      if (!tile) {
        iconsOk = false;
        iconDetail.push(`${id}: NOT FOUND in dock`);
        return;
      }
      foundTiles[id] = tile;
      const { x: cx, yTop } = tile;
      // Samples sit inside the 56px glass-pill tile (yTop=1001):
      // top +5, bottom +50, glyph band +7..+49.
      const top = pxAt(settled, cx, yTop + 5);
      const bottom = pxAt(settled, cx, yTop + 50);
      const wantTop = lighten(hexRgb(color), 0.22);
      const wantBottom = darken(hexRgb(color), 0.14);
      const glyph = whiteIn(settled, cx - 24, yTop + 7, cx + 24, yTop + 49);
      const ok =
        closeTo(top, wantTop, 14) && closeTo(bottom, wantBottom, 14) && glyph > 100;
      if (!ok) iconsOk = false;
      iconDetail.push(`${id}: top=${top} bottom=${bottom} white=${glyph}`);
    });
  }
  check(
    "icons: all 15 dock tiles paint their gradient icon + white glyph",
    iconsOk,
    settled ? iconDetail.join(" | ") : "no settled frame",
  );
  // Diagnosability (M9 race): the shell's snapshot line lives only
  // in the guest log inside the ~387 MB artifact. When the icons
  // check fails, surface it in the job log so the next occurrence is
  // diagnosable without downloading the artifact — it pins the gap
  // to appd still seeding (snapshot 0 apps) vs the dock.
  if (!iconsOk) {
    const snapLines = logLines(b.logPath).filter(
      (l) => l.includes("apps snapshot") || l.includes("HOST listApps"),
    );
    for (const l of snapLines.slice(-4)) console.log(`  guest: ${l.trim()}`);
  }
  // Dock redesign: the dock is a floating glass pill (macOS 27 style),
  // not a full-width bar. 15 apps at 56px tiles (slice 1): pill 968
  // wide, ring 970, pill x476..1444, tiles y1001..1057. First tile
  // Browser at x484..540 (centre 512), last tile Video at
  // x1380..1436 (centre 1408), Calculator x548..604 (centre 576).
  //
  // The tiles are gradient icons (#102), so the old solid base-colour
  // counts read 0 for every tile — a finder on the base colour returns
  // null. The end tiles are proven by the gradient finder instead:
  // the icons check above already found each tile, and a tile is
  // fully visible only if its found centre sits inside its expected
  // box. The chevron count is likewise scoped to the pill's padding
  // strips: the old whole-band count matched dark icon gradients
  // (969px), while a chevron — if one were drawn — would sit in the
  // padding, where only glass lives.
  if (settled) {
    const glassLeft = countColor(settled, 34, 36, 43, 10, {
      x0: 0,
      y0: 984,
      x1: 200,
      y1: 1080,
    });
    const glassRight = countColor(settled, 34, 36, 43, 10, {
      x0: 1720,
      y0: 984,
      x1: 1920,
      y1: 1080,
    });
    check(
      "dock: floating pill, no glass at the far edges",
      glassLeft < 100 && glassRight < 100,
      `glassLeft=${glassLeft} glassRight=${glassRight}`,
    );
    const first = foundTiles["browser"];
    check(
      "dock: first tile fully visible (Browser gradient)",
      !!first && first.x >= 484 && first.x <= 540 && Math.abs(first.yTop - 1001) <= 4,
      first
        ? `browser tile centre x=${first.x} yTop=${first.yTop}`
        : "browser tile not found",
    );
    const last = foundTiles["video"];
    check(
      "dock: last tile fully visible (Video gradient)",
      !!last && last.x >= 1380 && last.x <= 1436 && Math.abs(last.yTop - 1001) <= 4,
      last ? `video tile centre x=${last.x} yTop=${last.yTop}` : "video tile not found",
    );
    const chevron =
      countColor(settled, 31, 41, 55, 10, {
        x0: 476,
        y0: 992,
        x1: 484,
        y1: 1072,
      }) +
      countColor(settled, 31, 41, 55, 10, {
        x0: 1436,
        y0: 992,
        x1: 1444,
        y1: 1072,
      });
    check(
      "dock: no scroll chevron in the dock band",
      chevron < 100,
      `chevron pixels=${chevron}`,
    );
  } else {
    check("dock: floating pill, no glass at the far edges", false, "no settled frame");
    check("dock: first tile fully visible (Browser gradient)", false, "no settled frame");
    check("dock: last tile fully visible (Video gradient)", false, "no settled frame");
    check("dock: no scroll chevron in the dock band", false, "no settled frame");
  }

  // Dock hover: hovering the Calculator tile must NOT magnify it
  // (removed 2026-12-20 — surrounding icons appeared to move).
  // Only a highlight ring + tooltip appear, so the tile's
  // gradient-top count stays at its resting value.
  // (No true backdrop blur is claimed: the glass is a translucent
  // fill + highlight, see the PR body.)
  // The baseline is a fresh pre-hover shot, not the settled frame,
  // so the comparison holds even if the settle poll was slow.
  //
  // The counted colour is the Calculator icon's gradient TOP,
  // lighten(#8b5cf6, 0.22) = (165,128,248) — measured (160,122,243)
  // on the settled frame. Thresholds are relative on purpose: only
  // the tile's top ~11 rows match the top colour at rest
  // (~400-500px), so hovered must stay near the resting count:
  // growth past +20% would mean magnification crept back.
  {
    const hoverRegion = { x0: 496, y0: 940, x1: 656, y1: 1080 };
    const calcTop = (img) => countColor(img, 165, 128, 248, 12, hoverRegion);
    const baseImg = await shot(b.qmp, join(OUT, "m9-shot-dock-base.ppm"));
    const before = calcTop(baseImg);
    await pointerMove(b.qmp, 1920, 1080, 576, 1029);
    await sleep(800);
    const hoverImg = await shot(b.qmp, join(OUT, "m9-shot-dock-hover.ppm"));
    const hovered = calcTop(hoverImg);
    check(
      "dock: hover does not magnify the tile (Calculator gradient-top static)",
      before > 100 && hovered > before * 0.8 && hovered < before * 1.2,
      `calc-top before=${before} hovered=${hovered}`,
    );
    await pointerMove(b.qmp, 1920, 1080, 960, 500);
    await sleep(800);
    const awayImg = await shot(b.qmp, join(OUT, "m9-shot-dock-away.ppm"));
    const restored = calcTop(awayImg);
    check(
      "dock: moving away leaves the flat dock",
      restored > 50 && restored < before * 1.3 + 100,
      `calc-top restored=${restored} (before=${before})`,
    );
  }

  // Dock drag (the #237 follow-up): the dragged tile must follow
  // the pointer mid-drag. #237 coalesced motion renders through a
  // setTimeout flush that never presented on the real host, so the
  // icon stayed in its slot while drops still reordered — and m9
  // had no dock-drag check at all, so it shipped green. The fix
  // renders synchronously, throttled to one commit per ~16ms. This
  // drags Browser (slot 0) right across Calculator and Calendar (2
  // neighbours), screenshots mid-drag to prove the float tracks the
  // pointer and the neighbours slid aside to the live slot, releases
  // to prove the new order, then drags Browser back so the rest of
  // the run sees the seed order.
  if (settled) {
    const dragY = 1029;
    const browserX = foundTiles["browser"]?.x ?? 512;
    const calcX = foundTiles["calculator"]?.x ?? 576;
    const calX = foundTiles["calendar"]?.x ?? 640;
    // Step the pointer in the pointerDrag cadence (80ms between
    // motions — wider than the 16ms throttle, so every step
    // commits) without releasing the button.
    const dragStep = async (x0, x1, steps) => {
      for (let i = 1; i <= steps; i++) {
        const x = Math.round(x0 + ((x1 - x0) * i) / steps);
        await moveAbs(b.qmp, 1920, 1080, x, dragY);
        await sleep(80);
      }
    };
    const tileAt = (img, color) => {
      const [r, g, bl] = hexRgb(color);
      return findDockTile(img, r, g, bl, 14);
    };
    const near = (v, want, tol) => v !== null && Math.abs(v - want) <= tol;
    // The float is the dragged tile's gradient centred on the
    // pointer; the neighbours slide one slot left when the live
    // index moves past them.
    const midX = calX + 12; // past Calendar's centre: live index 2
    const endX = midX + 28;
    const pressed = await pressConfirmed(b.qmp, b.logPath, 1920, 1080, browserX, dragY);
    if (!pressed) {
      // The press was sent (and may have been delivered — the
      // marker can exist even when confirmation missed it), so
      // release the button: leaving it down would make the next
      // shell-surface press read as a duplicate down and be
      // filtered. (pressConfirmed itself never releases.)
      await b.qmp.input([{ type: "btn", data: { down: false, button: "left" } }]);
      check(
        "dock drag: dragged tile floats at the pointer mid-drag",
        false,
        "press unconfirmed",
      );
      check(
        "dock drag: neighbours slide aside to the live slot mid-drag",
        false,
        "press unconfirmed",
      );
      check(
        "dock drag: release lands Browser at index 2 and order persists",
        false,
        "press unconfirmed",
      );
      check(
        "dock drag: restore drag returns Browser to slot 0",
        false,
        "press unconfirmed",
      );
    } else {
      await dragStep(browserX, midX, 8);
      await sleep(600);
      const midImg = await shot(b.qmp, join(OUT, "m9-shot-dock-drag-mid.ppm"));
      const floatTile = tileAt(midImg, "#0ea5e9");
      check(
        "dock drag: dragged tile floats at the pointer mid-drag",
        !!floatTile &&
          near(floatTile.x, midX, 24) &&
          Math.abs(floatTile.yTop - 1001) <= 8,
        floatTile
          ? `browser float centre x=${floatTile.x} yTop=${floatTile.yTop} (pointer x=${midX})`
          : "browser tile not found mid-drag",
      );
      const midCalc = tileAt(midImg, "#8b5cf6");
      const midCal = tileAt(midImg, "#ef4444");
      check(
        "dock drag: neighbours slide aside to the live slot mid-drag",
        !!midCalc &&
          near(midCalc.x, browserX, 12) &&
          !!midCal &&
          near(midCal.x, calcX, 12),
        `calculator x=${midCalc?.x} (want ${browserX}) calendar x=${midCal?.x} (want ${calcX})`,
      );
      const reorderBefore = logLines(b.logPath).length;
      await dragStep(midX, endX, 2);
      await b.qmp.input([{ type: "btn", data: { down: false, button: "left" } }]);
      await sleep(500);
      const dropped = await waitForLog(
        b.logPath,
        /DOCK reorder browser to 2/,
        15000,
        reorderBefore,
      );
      // Pointer out of the dock band so the hover highlight /
      // tooltip clear before measuring tile centres.
      await pointerMove(b.qmp, 1920, 1080, 960, 500);
      await sleep(500);
      const afterImg = await shot(b.qmp, join(OUT, "m9-shot-dock-drag-after.ppm"));
      const afterBrowser = tileAt(afterImg, "#0ea5e9");
      const afterCalc = tileAt(afterImg, "#8b5cf6");
      const afterCal = tileAt(afterImg, "#ef4444");
      const orderOk =
        !!afterBrowser &&
        near(afterBrowser.x, calX, 12) &&
        !!afterCalc &&
        near(afterCalc.x, browserX, 12) &&
        !!afterCal &&
        near(afterCal.x, calcX, 12);
      await sleep(2000);
      const persistImg = await shot(b.qmp, join(OUT, "m9-shot-dock-drag-persist.ppm"));
      const persistBrowser = tileAt(persistImg, "#0ea5e9");
      check(
        "dock drag: release lands Browser at index 2 and order persists",
        !!dropped && orderOk && !!persistBrowser && near(persistBrowser.x, calX, 12),
        `reorder logged=${!!dropped} browser x=${afterBrowser?.x} (want ${calX}) ` +
          `calculator x=${afterCalc?.x} (want ${browserX}) calendar x=${afterCal?.x} (want ${calcX}) ` +
          `persist browser x=${persistBrowser?.x}`,
      );
      // Restore the seed order: drag Browser back left past
      // Calendar and Calculator to slot 0, so the rest of the run
      // (and any later dock assumption) sees the seed order.
      const backPressed = await pressConfirmed(b.qmp, b.logPath, 1920, 1080, calX, dragY);
      let restored = false;
      let restoreDetail = "press unconfirmed";
      if (backPressed) {
        const restoreBefore = logLines(b.logPath).length;
        await dragStep(calX, browserX - 16, 8);
        await b.qmp.input([{ type: "btn", data: { down: false, button: "left" } }]);
        await sleep(500);
        // Wait for the drop to land (like the first drag above):
        // the restore screenshots 500ms after release, but under
        // TCG the release itself can still be queued, leaving the
        // float/spacer on screen at screenshot time.
        const restoreDropped = await waitForLog(
          b.logPath,
          /DOCK reorder browser to 0/,
          15000,
          restoreBefore,
        );
        await pointerMove(b.qmp, 1920, 1080, 960, 500);
        await sleep(500);
        const backImg = await shot(b.qmp, join(OUT, "m9-shot-dock-drag-restored.ppm"));
        const backBrowser = tileAt(backImg, "#0ea5e9");
        const backCalc = tileAt(backImg, "#8b5cf6");
        const backCal = tileAt(backImg, "#ef4444");
        restored =
          !!restoreDropped &&
          !!backBrowser &&
          near(backBrowser.x, browserX, 12) &&
          !!backCalc &&
          near(backCalc.x, calcX, 12) &&
          !!backCal &&
          near(backCal.x, calX, 12);
        restoreDetail =
          `reorder logged=${!!restoreDropped} ` +
          `browser x=${backBrowser?.x} (want ${browserX}) ` +
          `calculator x=${backCalc?.x} (want ${calcX}) calendar x=${backCal?.x} (want ${calX})`;
      }
      check("dock drag: restore drag returns Browser to slot 0", restored, restoreDetail);
    }
  } else {
    check(
      "dock drag: dragged tile floats at the pointer mid-drag",
      false,
      "no settled frame",
    );
    check(
      "dock drag: neighbours slide aside to the live slot mid-drag",
      false,
      "no settled frame",
    );
    check(
      "dock drag: release lands Browser at index 2 and order persists",
      false,
      "no settled frame",
    );
    check("dock drag: restore drag returns Browser to slot 0", false, "no settled frame");
  }

  // The Terminal app: open it once; every headless run is typed here.
  const term = await appdCmd(b, "LAUNCH terminal", /APPD LAUNCH OK terminal/);
  check("terminal: launch", !!term);
  await sleep(5000);

  // M7: the DHCP address is visible to the CLI (the updater + the
  // browser use this path). The address itself is asserted on the
  // init's DHCP lease line (see above) — `net status` prints it to
  // the Terminal window, not the serial log, so it cannot be waited
  // for here.
  const netOk = await termCmd(b, "net status");
  check("m9: sevyn net status runs", !!netOk);

  // M9: wifi no-hardware state — QEMU has no wlan device, so scan
  // and status must fail CLEANLY (exit 1, "wifi: unavailable") rather
  // than crashing or hanging. The message text itself is not on the
  // serial log (it prints to the Terminal window); the exit code is
  // the harness-visible proof. Real association is Kevon's GF65
  // verification.
  const wifiStatus = await termCmdCode(b, "net wifi status", 1);
  check("m9: sevyn net wifi status exits 1 (no wireless interface)", !!wifiStatus);
  const wifiScan = await termCmdCode(b, "net wifi scan", 1);
  check("m9: sevyn net wifi scan exits 1 (no wireless interface)", !!wifiScan);

  // M9: app screens via `sevyn app run --headless` (the host logs
  // compact ops ONLY in headless mode — windowed apps cannot be
  // probed from the ops log, and a display digit cannot be proven
  // from pixels). Each run's ops land in the serial log; latestOps
  // reads the newest screen.
  const appRun = async (id, extra, seconds = 8, waitComplete = false, height = 500) => {
    const before = logLines(b.logPath).length;
    const ok = await termCmd(
      b,
      `app run ${id} --seconds ${seconds} --width 800 --height ${height} --out /tmp/m9-ops-${id}.json ${extra}`,
    );
    if (!ok) return null;
    if (waitComplete) {
      // The run's input taps land mid-run; the first ops line is
      // the pre-tap screen. Wait for the run to finish, then read
      // the latest (final) screen.
      await waitForLog(b.logPath, /HOST headless run complete/, 120000, before);
    } else {
      await waitForLog(b.logPath, /HOST headless ops /, 60000, before);
    }
    // The ops line is written in pieces; waitForLog matches its
    // prefix as soon as the first piece flushes, so the newest line
    // may be unparseable mid-flush. latestOps returns null then (it
    // never falls back to an older complete line — a stale screen
    // from the previous app; CI: the Store check read the Calendar's
    // 44-text ops). Retry until a parseable ops line from THIS run
    // appears; never accept a stale line.
    //
    // Anchor the read to THIS run: the host logs `HOST loading bundle
    // /var/lib/sevyn/apps/<id>/app.hbc` when the run starts. Scoping
    // latestOps to after that line (rather than only to `before`, a
    // line count taken before the run started) means a stale ops line
    // from a previous app can never be returned, even if `before` was
    // measured before that line flushed. Falls back to `before` when
    // the anchor is absent.
    const bundleAnchor = (() => {
      const lines = logLines(b.logPath);
      const needle = `HOST loading bundle /var/lib/sevyn/apps/${id}/app.hbc`;
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].includes(needle)) return i + 1;
      }
      return before;
    })();
    const opsDeadline = Date.now() + 30000;
    let ops = null;
    while (Date.now() < opsDeadline) {
      ops = latestOps(b, bundleAnchor);
      if (ops) break;
      await sleep(1000);
    }
    return ops;
  };
  const opsTexts = (ops) => (ops?.texts || []).map((t) => t.t);
  // Two-pane redesign: the sections live in sidebar panes — the
  // default pane is Wi-Fi, and Software Update / Power need a tap on
  // their nav row. Three headless runs at height 800 (the whole
  // ~744px sidebar fits, so no scrolling is needed to reach Power):
  // run 1 is the default Wi-Fi pane; run 2 taps Software Update and
  // asserts the channel line; run 3 taps Power and asserts the
  // power buttons. The no-✕ check stays on run 1.
  const settingsOps = await appRun(
    "settings",
    "--name Settings --color #6b7280 --glyph S --permissions cli.exec",
    8,
    false,
    800,
  );
  const settingsTexts = opsTexts(settingsOps);
  check(
    "m9: Settings shows the Wi-Fi section",
    !!settingsOps &&
      settingsTexts.includes("Wi-Fi") &&
      settingsTexts.includes("Scan") &&
      // QEMU has no wlan device, so the status line reads "No Wi-Fi
      // hardware on this device." — on real hardware it reads
      // "Not connected" (or the SSID). Either status line proves
      // the section renders; real association is Kevon's GF65 check.
      settingsTexts.some(
        (t) => t.includes("Not connected") || t.includes("No Wi-Fi hardware"),
      ),
    settingsOps ? `${settingsTexts.length} texts` : "no ops",
  );
  // Software Update pane: tap the nav row (coords from run 1's ops),
  // read the channel line off the final screen.
  const channelCenter = settingsOps ? textCenter(settingsOps, "Software Update") : null;
  const channelTap = channelCenter
    ? pressableFor(settingsOps, channelCenter.x, channelCenter.y)
    : null;
  let channelTexts = [];
  if (channelTap) {
    await termCmd(
      b,
      `files write /tmp/m9-in-settings-channel.txt 1000 tap ${Math.round(channelTap.x)} ${Math.round(channelTap.y)}`,
    );
    const channelOps = await appRun(
      "settings",
      "--name Settings --color #6b7280 --glyph S --permissions cli.exec --input /tmp/m9-in-settings-channel.txt",
      10,
      true,
      800,
    );
    channelTexts = opsTexts(channelOps);
  }
  check(
    "m9: Settings shows the update channel in its pane",
    channelTexts.some((t) => t.includes("Channel: nightly")),
    `${channelTexts.length} texts`,
  );
  // Power pane: same tap-then-read pattern.
  const powerCenter = settingsOps ? textCenter(settingsOps, "Power") : null;
  const powerTap = powerCenter
    ? pressableFor(settingsOps, powerCenter.x, powerCenter.y)
    : null;
  let powerTexts = [];
  if (powerTap) {
    await termCmd(
      b,
      `files write /tmp/m9-in-settings-power.txt 1000 tap ${Math.round(powerTap.x)} ${Math.round(powerTap.y)}`,
    );
    const powerOps = await appRun(
      "settings",
      "--name Settings --color #6b7280 --glyph S --permissions cli.exec --input /tmp/m9-in-settings-power.txt",
      10,
      true,
      800,
    );
    powerTexts = opsTexts(powerOps);
  }
  check(
    "shutdown: Settings shows the Power section (Shut Down + Restart)",
    powerTexts.includes("Power") &&
      powerTexts.includes("Shut Down") &&
      powerTexts.includes("Restart"),
    `${powerTexts.length} texts`,
  );
  // Icons: the title-bar close is a drawn symbol now, not a ✕ text —
  // the headless ops carry no ✕ text anywhere in the Settings screen.
  check(
    "icons: Settings title-bar close is a drawn symbol, not text",
    !!settingsOps && !settingsTexts.includes("✕"),
    settingsOps ? `${settingsTexts.length} texts` : "no ops",
  );
  const calcProbe = await appRun(
    "calculator",
    "--name Calculator --color #8b5cf6 --glyph =",
  );
  const calcKeys = ["2", "+", "3", "="].map((k) => {
    const c = calcProbe ? textCenter(calcProbe, k) : null;
    return c ? pressableFor(calcProbe, c.x, c.y) : null;
  });
  check(
    "m9: Calculator keys found in ops",
    calcKeys.every(Boolean),
    calcKeys.map((k) => JSON.stringify(k)).join(" "),
  );
  if (calcKeys.every(Boolean)) {
    const inCalc = [
      `1000 tap ${Math.round(calcKeys[0].x)} ${Math.round(calcKeys[0].y)}`,
      `1500 tap ${Math.round(calcKeys[1].x)} ${Math.round(calcKeys[1].y)}`,
      `2000 tap ${Math.round(calcKeys[2].x)} ${Math.round(calcKeys[2].y)}`,
      `2500 tap ${Math.round(calcKeys[3].x)} ${Math.round(calcKeys[3].y)}`,
    ].join(";");
    // The file's content is not verified by a log read-back:
    // `files cat` prints into the Terminal window, never to the
    // serial log, so a log read-back of the content can never match.
    // The write itself is proven by termCmd (EXEC ... -> 0); the
    // content is proven by the display-5 check below — the second
    // run reads this file and taps 2 + 3 = 5 only if every line
    // landed.
    await termCmd(b, `files write /tmp/m9-in-calc.txt ${inCalc}`);
    const calcOps = await appRun(
      "calculator",
      "--name Calculator --color #8b5cf6 --glyph = --input /tmp/m9-in-calc.txt",
      10,
      true,
    );
    const displayFive = (calcOps?.texts || []).some((t) => t.t === "5" && t.y < 144);
    check(
      "m9: Calculator 2 + 3 = 5 (display reads 5)",
      displayFive,
      calcOps ? `${calcOps.texts.length} texts` : "no ops",
    );
  } else {
    check("m9: Calculator 2 + 3 = 5 (display reads 5)", false, "keys not found");
  }
  const monthName = new Date().toLocaleString("en-US", { month: "long" });
  const calOps = await appRun("calendar", "--name Calendar --color #ef4444 --glyph C");
  const calTexts = opsTexts(calOps);
  check(
    "m9: Calendar shows the current month",
    !!calOps &&
      calTexts.some(
        (t) => t.includes(monthName) && t.includes(String(new Date().getFullYear())),
      ),
    calOps ? calTexts.filter((t) => t.includes(monthName)).join(",") : "no ops",
  );
  const storeOps = await appRun("store", "--name Store --color #f97316 --glyph S");
  const storeTexts = opsTexts(storeOps);
  check(
    "m9: Store lists installed apps",
    !!storeOps &&
      storeTexts.includes("Installed apps") &&
      storeTexts.includes("Settings") &&
      storeTexts.includes("Terminal"),
    storeOps ? `${storeTexts.length} texts` : "no ops",
  );
  // Notes: seed one real note, then the headless run must list it.
  await termCmd(b, "files mkdir /data/notes");
  await termCmd(b, "files write /data/notes/hello.txt Hello M9");
  // Desktop folder: /data/Desktop is not seeded in this image —
  // the shell ensures it on mount (DesktopIcons), so the test must
  // NOT create it here: listing it below proves the shell did
  // (GF65, 2026-11-30: the folder was missing on a real install
  // and the desktop creates failed silently). (S3: the file-drag
  // setup that used to live here — writing drag-me.txt and the
  // headless probe for its row — moved to genesis-check §1m with
  // the drag test itself.)
  const desktopListed = await termCmd(b, "files list /data/Desktop", 60000);
  check("m9: desktop folder exists (shell ensures /data/Desktop)", !!desktopListed);
  // Notes shipped permissions: the GF65 bug was Notes' bundle manifest
  // granting ZERO permissions, so Sevyn.exec refused its only
  // content-read call and the editor opened blank. The old check
  // hand-granted --permissions cli.exec, which hid the missing shipped
  // grant. (1) Manifest proof: verify the pristine bundle and assert
  // its permissions include cli.exec. (2) Runtime proof: launch Notes
  // with exactly the verified permissions — no hand-grant — and assert
  // the seeded note lists. (3) Open-path proof: launch with --open on
  // the seeded file and assert its content text appears.
  const verifyBefore = logLines(b.logPath).length;
  const verifyOk = await termCmd(b, "app verify /usr/share/sevyn/pristine/notes.sevyn");
  const permsLine = logLines(b.logPath)
    .slice(verifyBefore)
    .find((l) => l.includes("permissions="));
  const notesPerms = permsLine ? permsLine.split("permissions=")[1].trim() : "";
  check(
    "m9: Notes shipped bundle grants cli.exec (sevyn app verify)",
    !!verifyOk && notesPerms.split(",").includes("cli.exec"),
    permsLine || "no permissions= line",
  );
  const notesExtra =
    "--name Notes --color #eab308 --glyph N" +
    (notesPerms ? ` --permissions ${notesPerms}` : "");
  const notesOps = await appRun("notes", notesExtra);
  const notesTexts = opsTexts(notesOps);
  check(
    "m9: Notes lists a real note from /data/notes",
    !!notesOps && notesTexts.some((t) => t.includes("hello")),
    notesOps ? `${notesTexts.length} texts` : "no ops",
  );
  const notesOpenOps = await appRun(
    "notes",
    `${notesExtra} --open /data/notes/hello.txt`,
    8,
    true,
  );
  const notesOpenTexts = opsTexts(notesOpenOps);
  check(
    "m9: Notes opens a seeded note and shows its content",
    !!notesOpenOps && notesOpenTexts.some((t) => t.includes("Hello M9")),
    notesOpenOps ? `${notesOpenTexts.length} texts` : "no ops",
  );

  // .sevyn double-click install (Option B): opening a bundle in
  // Files verifies it, asks in a confirm dialog, and installs on
  // Install — the same install the terminal `app install` below
  // performs, driven through the Files UI instead. The UI runs
  // headless here (windowed apps log no ops): a probe run finds
  // the bundle row, a dialog-probe run opens it and reads the
  // Install button's rect off the dialog screen, and the install
  // run taps that rect — the Calculator probe-then-input pattern,
  // extended across the dialog boundary, because the button rect
  // is only known once the dialog is open. This sits BEFORE the
  // terminal installs below, so the Files UI performs the FIRST
  // install of tictactoe-rn (the terminal install that follows is
  // a reinstall, which the loader allows — it moves the existing
  // install aside first). What this does NOT prove: the windowed
  // double-click itself (pointer path + compositor frame) — the
  // headless taps drive the same pressEntry / openFileEntry /
  // dialog handlers the windowed UI uses, but the physical
  // double-click timing is not exercised here.
  const sevynStaged = await termCmd(
    b,
    "files copy /usr/share/sevyn/test-bundles/tictactoe-rn.sevyn /data/tictactoe-rn.sevyn",
  );
  check("files: stage tictactoe-rn bundle into /data", !!sevynStaged);
  const filesProbe = await appRun(
    "files",
    "--name Files --color #3b82f6 --glyph F --permissions cli.exec",
  );
  const filesProbeTexts = opsTexts(filesProbe);
  const bundleCenter = filesProbe ? textCenter(filesProbe, "tictactoe-rn.sevyn") : null;
  const bundleRow = bundleCenter
    ? pressableFor(filesProbe, bundleCenter.x, bundleCenter.y)
    : null;
  // The redesign's selection header: the first tap selects the row
  // and the 40px header appears above the list, so the row sits
  // 40px lower for the second (open) tap.
  const bundleRowOpenY = bundleRow ? Math.round(bundleRow.y) + 40 : 0;
  check(
    "files: .sevyn bundle listed in Files (/data)",
    !!filesProbe && !!bundleRow,
    filesProbe ? `${filesProbeTexts.length} texts` : "no ops",
  );
  // The dialog probe: tap the row twice (select-again-to-open —
  // the first tap selects, the second opens) and read the dialog
  // off the final screen.
  let installButton = null;
  if (bundleRow) {
    await termCmd(
      b,
      `files write /tmp/m9-in-files-dialog.txt 1000 tap ${Math.round(bundleRow.x)} ${Math.round(bundleRow.y)};2500 tap ${Math.round(bundleRow.x)} ${bundleRowOpenY}`,
    );
    const filesDialogOps = await appRun(
      "files",
      "--name Files --color #3b82f6 --glyph F --permissions cli.exec --input /tmp/m9-in-files-dialog.txt",
      10,
      true,
    );
    const filesDialogTexts = opsTexts(filesDialogOps);
    const installCenter = filesDialogOps ? textCenter(filesDialogOps, "Install") : null;
    installButton = installCenter
      ? pressableFor(filesDialogOps, installCenter.x, installCenter.y)
      : null;
    check(
      "files: opening .sevyn shows the install dialog",
      !!filesDialogOps &&
        filesDialogTexts.some((t) => t.includes("Install Tic Tac Toe (RN)?")) &&
        filesDialogTexts.some((t) => t.includes("Version 1.0.0")) &&
        filesDialogTexts.some((t) => t.includes("No permissions requested.")) &&
        !!installButton,
      filesDialogOps ? `${filesDialogTexts.length} texts` : "no ops",
    );
  } else {
    check(
      "files: opening .sevyn shows the install dialog",
      false,
      "bundle row not found",
    );
  }
  // The install run: select, open, then tap Install (the button
  // rect the dialog probe read). The 2 s gap after the open tap
  // leaves room for the synchronous verify before the Install tap
  // lands; the 12 s run leaves room for the install itself.
  if (installButton) {
    await termCmd(
      b,
      `files write /tmp/m9-in-files-install.txt 1000 tap ${Math.round(bundleRow.x)} ${Math.round(bundleRow.y)};2500 tap ${Math.round(bundleRow.x)} ${bundleRowOpenY};4500 tap ${Math.round(installButton.x)} ${Math.round(installButton.y)}`,
    );
    const filesInstallOps = await appRun(
      "files",
      "--name Files --color #3b82f6 --glyph F --permissions cli.exec --input /tmp/m9-in-files-install.txt",
      12,
      true,
    );
    const filesInstallTexts = opsTexts(filesInstallOps);
    check(
      "files: Install installs the bundle (status line)",
      !!filesInstallOps &&
        filesInstallTexts.some((t) => t.includes("Installed Tic Tac Toe (RN)")) &&
        !filesInstallTexts.some((t) => t.includes("Install Tic Tac Toe (RN)?")),
      filesInstallOps ? `${filesInstallTexts.length} texts` : "no ops",
    );
  } else {
    check(
      "files: Install installs the bundle (status line)",
      false,
      "Install button not found",
    );
  }
  // Registry proof: the app installed through the UI mounts
  // headlessly — the same mount the terminal install asserts below.
  const filesInstalledOps = await appRun(
    "tictactoe-rn",
    "--name Tictactoe --color #5B5BD6 --glyph X",
  );
  const filesInstalledTexts = opsTexts(filesInstalledOps);
  check(
    "files: bundle installed via Files runs (in the registry)",
    !!filesInstalledOps &&
      filesInstalledTexts.includes("Tic Tac Toe") &&
      filesInstalledTexts.includes("X's turn"),
    filesInstalledOps ? `${filesInstalledTexts.length} texts` : "no ops",
  );

  // P1-C: the Phase 1 React Native test apps — built at image-build
  // time from v2/apps/test/rn-*/ and staged into test-bundles/ (the m9
  // image has no app-build toolchain on-device, so they cannot be
  // built in the guest). Install them from the staged bundles, then
  // run them headlessly: mount + one tap is the CI gate for the
  // promoted react-native shim (P1-A/P1-B) — the shim had no CI gate
  // since the M6 job was deleted.
  const rnTttInstall = await termCmd(
    b,
    "app install /usr/share/sevyn/test-bundles/tictactoe-rn.sevyn",
  );
  check("rn: install tictactoe-rn test bundle", !!rnTttInstall);
  const rnStubsInstall = await termCmd(
    b,
    "app install /usr/share/sevyn/test-bundles/rn-stubs.sevyn",
  );
  check("rn: install rn-stubs test bundle", !!rnStubsInstall);
  const rnTttOps = await appRun(
    "tictactoe-rn",
    "--name Tictactoe --color #5B5BD6 --glyph X",
  );
  const rnTttTexts = opsTexts(rnTttOps);
  check(
    "rn: Tic Tac Toe (RN) mounts from react-native imports",
    !!rnTttOps && rnTttTexts.includes("Tic Tac Toe") && rnTttTexts.includes("X's turn"),
    rnTttOps ? `${rnTttTexts.length} texts` : "no ops",
  );
  // One tap: the 9 board cells are the h=96 pressables (the "New
  // game" button is h=44); tap the top-left cell and the mark + the
  // turn change must show on the final screen.
  const rnCells = (rnTttOps?.press || [])
    .filter((p) => p.h >= 90 && p.h <= 102)
    .sort((a, b) => a.y - b.y || a.x - b.x);
  check(
    "rn: Tic Tac Toe board has 9 tappable cells",
    rnCells.length === 9,
    `${rnCells.length} cell pressables`,
  );
  if (rnCells.length === 9) {
    const cell = rnCells[0];
    await termCmd(
      b,
      `files write /tmp/m9-in-tictactoe.txt 1000 tap ${Math.round(cell.x + cell.w / 2)} ${Math.round(cell.y + cell.h / 2)}`,
    );
    const rnTttAfter = await appRun(
      "tictactoe-rn",
      "--name Tictactoe --color #5B5BD6 --glyph X --input /tmp/m9-in-tictactoe.txt",
      10,
      true,
    );
    const rnTttAfterTexts = opsTexts(rnTttAfter);
    check(
      "rn: Tic Tac Toe tap marks X and passes the turn",
      !!rnTttAfter &&
        rnTttAfterTexts.includes("X") &&
        rnTttAfterTexts.includes("O's turn"),
      rnTttAfter ? `${rnTttAfterTexts.length} texts` : "no ops",
    );
  } else {
    check("rn: Tic Tac Toe tap marks X and passes the turn", false, "no cells");
  }
  const rnStubsOps = await appRun("rn-stubs", "--name Stubs --color #5B5BD6 --glyph S");
  const rnStubsTexts = opsTexts(rnStubsOps);
  check(
    "rn: RN stubs app mounts (SafeAreaView renders, not null)",
    !!rnStubsOps &&
      rnStubsTexts.includes("P1-B stubs") &&
      rnStubsTexts.includes("Tap me") &&
      rnStubsTexts.includes("top inset 0 · shared 0 · taps 0"),
    rnStubsOps ? `${rnStubsTexts.length} texts` : "no ops",
  );
  // SafeAreaView's 32px top inset (P1-B): the title is the first child
  // of the SafeAreaView, so its rect top must sit at y=32, not y=0.
  // The status line's "top inset 0" is the safe-area-context STUB
  // reporting zero insets (see v2/app-build/README.md) — the two
  // disagree by design until a real inset host function lands.
  const rnTitle = (rnStubsOps?.texts || []).find((t) => t.t === "P1-B stubs");
  check(
    "rn: SafeAreaView applies the 32px top-bar inset",
    !!rnTitle && rnTitle.y >= 32,
    rnTitle ? `title y=${rnTitle.y}` : "no title text",
  );
  // Button tap: the "Tap me" Button is a Pressable + Text; tapping it
  // must count (the stub's Gesture tap is inert by design and is not
  // what this proves).
  const rnTapMe = rnStubsOps ? textCenter(rnStubsOps, "Tap me") : null;
  const rnButton = rnTapMe ? pressableFor(rnStubsOps, rnTapMe.x, rnTapMe.y) : null;
  if (rnButton) {
    await termCmd(
      b,
      `files write /tmp/m9-in-rnstubs.txt 1000 tap ${Math.round(rnButton.x)} ${Math.round(rnButton.y)}`,
    );
    const rnStubsAfter = await appRun(
      "rn-stubs",
      "--name Stubs --color #5B5BD6 --glyph S --input /tmp/m9-in-rnstubs.txt",
      10,
      true,
    );
    const rnStubsAfterTexts = opsTexts(rnStubsAfter);
    check(
      "rn: Button tap counts (taps 1)",
      !!rnStubsAfter && rnStubsAfterTexts.includes("top inset 0 · shared 0 · taps 1"),
      rnStubsAfter ? `${rnStubsAfterTexts.length} texts` : "no ops",
    );
  } else {
    check("rn: Button tap counts (taps 1)", false, "no Tap me button");
  }

  // B0/W4: the Metro-built Tic Tac Toe — the same source, bundled by
  // Metro against the vendored real react-native 0.88 package
  // (tictactoe-rn-metro.sevyn, staged into test-bundles/ at
  // image-build time). Same app id as the esbuild bundle, so the
  // install replaces it (the loader installs-or-replaces, atomically);
  // the headless run below therefore executes the Metro bundle.
  // Mount + one tap is the CI gate for the Metro path — the host can
  // run what Metro builds.
  const rnMetroInstall = await termCmd(
    b,
    "app install /usr/share/sevyn/test-bundles/tictactoe-rn-metro.sevyn",
  );
  check("rn: install Metro tictactoe-rn test bundle", !!rnMetroInstall);
  const rnMetroOps = await appRun(
    "tictactoe-rn",
    "--name Tictactoe --color #5B5BD6 --glyph X",
  );
  const rnMetroTexts = opsTexts(rnMetroOps);
  check(
    "rn: Metro Tic Tac Toe (RN) mounts from real react-native",
    !!rnMetroOps &&
      rnMetroTexts.includes("Tic Tac Toe") &&
      rnMetroTexts.includes("X's turn"),
    rnMetroOps ? `${rnMetroTexts.length} texts` : "no ops",
  );
  // One tap: same board geometry as the esbuild case (the 9 cells
  // are the h=96 pressables); tap the top-left cell and the mark +
  // the turn change must show on the final screen.
  const rnMetroCells = (rnMetroOps?.press || [])
    .filter((p) => p.h >= 90 && p.h <= 102)
    .sort((a, b) => a.y - b.y || a.x - b.x);
  check(
    "rn: Metro Tic Tac Toe board has 9 tappable cells",
    rnMetroCells.length === 9,
    `${rnMetroCells.length} cell pressables`,
  );
  if (rnMetroCells.length === 9) {
    const cell = rnMetroCells[0];
    await termCmd(
      b,
      `files write /tmp/m9-in-tictactoe-metro.txt 1000 tap ${Math.round(cell.x + cell.w / 2)} ${Math.round(cell.y + cell.h / 2)}`,
    );
    const rnMetroAfter = await appRun(
      "tictactoe-rn",
      "--name Tictactoe --color #5B5BD6 --glyph X --input /tmp/m9-in-tictactoe-metro.txt",
      10,
      true,
    );
    const rnMetroAfterTexts = opsTexts(rnMetroAfter);
    check(
      "rn: Metro Tic Tac Toe tap marks X and passes the turn",
      !!rnMetroAfter &&
        rnMetroAfterTexts.includes("X") &&
        rnMetroAfterTexts.includes("O's turn"),
      rnMetroAfter ? `${rnMetroAfterTexts.length} texts` : "no ops",
    );
  } else {
    check("rn: Metro Tic Tac Toe tap marks X and passes the turn", false, "no cells");
  }

  // B1c: the Fabric hello-world — the same bundle shape as the Metro
  // case, but renderer "fabric": the host mounts it through Fabric
  // (not the reconciler) and presents it through the same pipeline.
  // The gate is B1's gate, headless half: mount (assertion 2) + tap
  // (assertion 3). The marker check is the proof the mount went
  // through Fabric — pixels alone cannot distinguish Fabric from the
  // reconciler (the #237 vacuous-pass lesson).
  const fabricInstall = await termCmd(
    b,
    "app install /usr/share/sevyn/test-bundles/rn-fabric-hello.sevyn",
  );
  check("fabric: install Fabric hello-world test bundle", !!fabricInstall);
  const fabricBefore = logLines(b.logPath).length;
  const fabricOps = await appRun(
    "rn-fabric-hello",
    "--name Fabric --color #5B5BD6 --glyph F",
  );
  const fabricTexts = opsTexts(fabricOps);
  // The hello text wraps to two lines at the surface width: the two
  // line ops join (with a space) to the full string, at different y.
  // The tap counter is a separate text.
  const fabricHello = (fabricOps?.texts || []).filter((t) => !t.t.startsWith("Taps:"));
  const fabricHelloJoined = fabricHello.map((t) => t.t).join(" ");
  check(
    "fabric: hello-world mounts through Fabric (View + Text on screen)",
    !!fabricOps &&
      fabricHelloJoined === "Hello, SevynOS — Fabric is live" &&
      fabricHello.length === 2 &&
      fabricHello[0].y !== fabricHello[1].y &&
      fabricTexts.includes("Taps: 0"),
    fabricOps ? `${fabricTexts.length} texts` : "no ops",
  );
  // The Fabric-only marker, logged by the mount path after the
  // present. The ops above prove the content; this proves the path.
  const fabricMarker = await waitForLog(
    b.logPath,
    /FABRIC mount committed surface 1/,
    60000,
    fabricBefore,
  );
  check("fabric: Fabric-only mount marker logged", !!fabricMarker);
  // One tap on the Pressable: same input-file pattern as the
  // tictactoe tap (write the tap coordinates, relaunch with
  // --input). The counter text must change.
  const fabricTap = fabricOps ? textCenter(fabricOps, "Taps: 0") : null;
  const fabricButton = fabricTap
    ? pressableFor(fabricOps, fabricTap.x, fabricTap.y)
    : null;
  if (fabricButton) {
    await termCmd(
      b,
      `files write /tmp/m9-in-fabric.txt 1000 tap ${Math.round(fabricButton.x)} ${Math.round(fabricButton.y)}`,
    );
    const fabricAfter = await appRun(
      "rn-fabric-hello",
      "--name Fabric --color #5B5BD6 --glyph F --input /tmp/m9-in-fabric.txt",
      10,
      true,
    );
    const fabricAfterTexts = opsTexts(fabricAfter);
    check(
      "fabric: Pressable tap changes the text",
      !!fabricAfter && fabricAfterTexts.includes("Taps: 1"),
      fabricAfter ? `${fabricAfterTexts.length} texts` : "no ops",
    );
  } else {
    check("fabric: Pressable tap changes the text", false, "no Fabric button");
  }
  // Windowed screenshot: launch the app and prove the hello text's
  // pixels are on screen through the real present path (Genesis /
  // the compositor), not just in the headless ops dump. The button
  // is #5B5BD6; the hello text is #111827 in the card above it.
  // Closed right after, so the window cannot overlap later checks.
  const fabricLaunch = await appdCmd(
    b,
    "LAUNCH rn-fabric-hello",
    /APPD LAUNCH OK rn-fabric-hello/,
  );
  check("fabric: hello-world launches windowed", !!fabricLaunch);
  if (fabricLaunch) {
    await waitForLog(b.logPath, /HOST app running .* rn-fabric-hello/, 60000);
    await sleep(3000);
    const fabricShot = await shot(b.qmp, join(OUT, "m9-shot-fabric.ppm"));
    const fabricBtnBox = colorBox(fabricShot, 91, 91, 214, 12, {
      x0: 0,
      y0: 32,
      x1: fabricShot.width,
      y1: fabricShot.height - 96, // above the dock (its icon is #5B5BD6 too)
    });
    const fabricBtnShape =
      !!fabricBtnBox &&
      fabricBtnBox.h >= 40 &&
      fabricBtnBox.h <= 48 &&
      fabricBtnBox.w > 300;
    const fabricTextN = fabricBtnShape
      ? countColor(fabricShot, 17, 24, 39, 12, {
          x0: fabricBtnBox.x,
          y0: Math.max(32, fabricBtnBox.y - 110),
          x1: fabricBtnBox.x + fabricBtnBox.w,
          y1: fabricBtnBox.y - 4,
        })
      : 0;
    check(
      "fabric: hello text pixels on screen (windowed)",
      fabricBtnShape && fabricTextN > 50,
      fabricBtnBox
        ? `button=${JSON.stringify(fabricBtnBox)} textPixels=${fabricTextN}`
        : "no button box",
    );
    await appdCmd(b, "CLOSE rn-fabric-hello", /APPD CLOSE OK rn-fabric-hello/);
  } else {
    check("fabric: hello text pixels on screen (windowed)", false, "no launch");
  }

  // W6: Tokrah through Fabric — the done-line gate. Installs tokrah.sevyn
  // from pristine, drives login -> feed -> go-live -> host -> end live
  // against the mock API (started in-process on 127.0.0.1:7070, reachable
  // from the guest at 10.0.2.2:7070 — the slirp host address), then
  // launches windowed and screenshots. Depends on the TextInput PR
  // (login typing — the email/password fields are Fabric TextInputs)
  // and W5 #415 (Animated — Tokrah's UI animates). WebSocket #417 is
  // NOT required: Live works over XHR polling (proven M6).
  //
  // Each stage is a separate headless run (the app restarts per run, so
  // login is re-driven each time); the mock is reset between runs that
  // start a live, so a still-LIVE session never shifts the next run.
  // The mock's events array is the wire proof — each stage records its
  // length first and asserts only on the events after it.
  const mockApi = requireCjs("../tokrah/harness/mock-api.js");
  await mockApi.start();
  const mockPost = (path) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: 7070, path, method: "POST" },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        },
      );
      req.on("error", reject);
      req.end();
    });
  const mockHas = (evts, method, path) =>
    evts.some((e) => e.kind === "http" && e.method === method && e.path === path);
  const mockSocketHas = (evts, event) =>
    evts.some((e) => e.kind === "socket" && e.event === event);
  // Centre of the LOWEST text matching `text` (the login screen has two
  // "Sign In" texts — the title and the submit button; the submit is the
  // lowest). Returns null when the text is absent.
  const lowestTextCenter = (ops, text) => {
    const hits = (ops?.texts || []).filter((t) => t.t === text);
    if (!hits.length) return null;
    const t = hits.reduce((a, b) => (b.y > a.y ? b : a));
    return { x: t.x + t.w / 2, y: t.y + t.h / 2 };
  };
  // Tap the widest strip of a button's label that no other pressable
  // covers at the label's height. The (tabs) pager mounts the Live and
  // Feed pages at the same layout origin, Feed drawn after (on top of)
  // Live — so pressableFor's smallest-containing centre for "Start a
  // Live Stream" can land on the Feed page's "Create Post" button
  // instead. The button is the pressable overlapping the label rect
  // most; the tap is the widest horizontal gap inside it at the
  // label's height that no other pressable covers. Returns null when
  // no usable strip exists, so the caller fails loudly instead of
  // tapping the wrong button.
  const uncoveredTap = (ops, text) => {
    const label = (ops?.texts || []).find((t) => t.t === text);
    if (!label) return null;
    const cy = label.y + label.h / 2;
    let button = null;
    let bestOverlap = 0;
    for (const p of ops?.press || []) {
      if (cy < p.y || cy > p.y + p.h) continue;
      const ox = Math.max(
        0,
        Math.min(label.x + label.w, p.x + p.w) - Math.max(label.x, p.x),
      );
      if (ox > bestOverlap) {
        bestOverlap = ox;
        button = p;
      }
    }
    if (!button || bestOverlap <= 0) return null;
    // Covered intervals inside the button at the label's height.
    const covered = [];
    for (const p of ops?.press || []) {
      if (p === button) continue;
      if (cy < p.y || cy > p.y + p.h) continue;
      const x0 = Math.max(button.x, p.x);
      const x1 = Math.min(button.x + button.w, p.x + p.w);
      if (x1 > x0) covered.push([x0, x1]);
    }
    covered.sort((a, b) => a[0] - b[0]);
    let best = null;
    let cur = button.x;
    for (const [x0, x1] of covered) {
      if (x0 - cur > (best ? best[1] - best[0] : 0)) best = [cur, x0];
      cur = Math.max(cur, x1);
    }
    if (button.x + button.w - cur > (best ? best[1] - best[0] : 0)) {
      best = [cur, button.x + button.w];
    }
    if (!best || best[1] - best[0] < 8) return null;
    return { x: Math.round((best[0] + best[1]) / 2), y: Math.round(cy) };
  };
  // Write a timed input file into the guest (one line, `;`-separated
  // events — the host's input format) and return its guest path.
  const writeGuestInput = async (name, events) => {
    const content = events.join(";");
    const guestPath = `/tmp/${name}.txt`;
    await termCmd(b, `files write ${guestPath} '${content}'`);
    return guestPath;
  };
  // The login keystrokes, as input events timed from a run's start.
  // `coords` is { email, password, signIn } (centres from the probe
  // run). Typing is 30ms/char, so the next event is spaced after the
  // text lands.
  const loginEvents = (coords, at = 0) => [
    `${at + 2000} tap ${Math.round(coords.email.x)} ${Math.round(coords.email.y)}`,
    `${at + 3000} type m6@sevynos.test`,
    `${at + 4500} tap ${Math.round(coords.password.x)} ${Math.round(coords.password.y)}`,
    `${at + 5500} type M6pass123!`,
    `${at + 6500} tap ${Math.round(coords.signIn.x)} ${Math.round(coords.signIn.y)}`,
  ];

  const tokrahInstall = await termCmd(
    b,
    "app install /usr/share/sevyn/pristine/tokrah.sevyn",
  );
  check("tokrah: install tokrah.sevyn from pristine", !!tokrahInstall);
  // Probe the login screen for the field/button coordinates.
  const tokrahProbe = await appRun("tokrah", "", 10, false);
  const tokrahProbeTexts = opsTexts(tokrahProbe);
  const tokrahEmail = tokrahProbe ? textCenter(tokrahProbe, "you@example.com") : null;
  const tokrahPassword = tokrahProbe
    ? textCenter(tokrahProbe, "Enter your password")
    : null;
  const tokrahSignIn = tokrahProbe ? lowestTextCenter(tokrahProbe, "Sign In") : null;
  check(
    "tokrah: login screen mounts (Sign In to Tokrah + fields)",
    !!tokrahProbe &&
      tokrahProbeTexts.includes("Sign In to Tokrah") &&
      !!tokrahEmail &&
      !!tokrahPassword &&
      !!tokrahSignIn,
    tokrahProbe ? `${tokrahProbeTexts.length} texts` : "no ops",
  );
  if (tokrahEmail && tokrahPassword && tokrahSignIn) {
    const tokrahCoords = {
      email: tokrahEmail,
      password: tokrahPassword,
      signIn: tokrahSignIn,
    };
    // Login: the Live tab renders after sign-in, the auth POST fires,
    // and the feed fetches (the feed mounts behind the Live tab).
    // Post-login taps wait 12s (not 9s): the app fires auth + user +
    // filter + profile + feed + live-active after sign-in, and a tap
    // that lands before the Live tab renders misses.
    const tokrahLoginInput = await writeGuestInput(
      "m9-in-tokrah-login",
      loginEvents(tokrahCoords),
    );
    const tokrahLoginMark = mockApi.events.length;
    const tokrahLoginOps = await appRun(
      "tokrah",
      `--input ${tokrahLoginInput}`,
      30,
      true,
    );
    const tokrahLoginTexts = opsTexts(tokrahLoginOps);
    const tokrahLoginEvts = mockApi.events.slice(tokrahLoginMark);
    check(
      "tokrah: login signs in (Live tab renders)",
      !!tokrahLoginOps && tokrahLoginTexts.includes("Start a Live Stream"),
      tokrahLoginOps ? `${tokrahLoginTexts.length} texts` : "no ops",
    );
    check(
      "tokrah: POST /v1/auth/login fired",
      mockHas(tokrahLoginEvts, "POST", "/v1/auth/login"),
    );
    check(
      "tokrah: POST /v1/post/feed fired (feed fetched)",
      mockHas(tokrahLoginEvts, "POST", "/v1/post/feed"),
    );
    // Feed: the home tab is the leftmost pressable in the bottom tab
    // bar. Tap it and assert the mock post text renders — the feed
    // renders with items, and its remote images go through B2's
    // Image fetch (the mock serves them at /mock/*.png).
    const tokrahTabBar = (tokrahLoginOps?.press || []).filter(
      (p) => p.y > 440 && p.h < 80,
    );
    const tokrahHomeTab =
      tokrahTabBar.length > 0 ? tokrahTabBar.reduce((a, b) => (b.x < a.x ? b : a)) : null;
    if (tokrahHomeTab) {
      const tokrahFeedInput = await writeGuestInput("m9-in-tokrah-feed", [
        ...loginEvents(tokrahCoords),
        `12000 tap ${Math.round(tokrahHomeTab.x + tokrahHomeTab.w / 2)} ${Math.round(tokrahHomeTab.y + tokrahHomeTab.h / 2)}`,
      ]);
      const tokrahFeedOps = await appRun(
        "tokrah",
        `--input ${tokrahFeedInput}`,
        30,
        true,
      );
      const tokrahFeedTexts = opsTexts(tokrahFeedOps);
      check(
        "tokrah: feed renders with items (mock post text on screen)",
        !!tokrahFeedOps && tokrahFeedTexts.includes("M6 test post - Fabric feed proof"),
        tokrahFeedOps ? `${tokrahFeedTexts.length} texts` : "no ops",
      );
    } else {
      check(
        "tokrah: feed renders with items (mock post text on screen)",
        false,
        "no tab-bar pressable in the login ops",
      );
    }
    // Go-live: from the Live tab, tap "Start a Live Stream" (the
    // uncovered-strip tap — the Feed page's "Create Post" overlaps
    // it) and assert the go-live screen.
    const tokrahGoLiveTap = tokrahLoginOps
      ? uncoveredTap(tokrahLoginOps, "Start a Live Stream")
      : null;
    if (tokrahGoLiveTap) {
      const tokrahGoLiveInput = await writeGuestInput("m9-in-tokrah-golive", [
        ...loginEvents(tokrahCoords),
        `12000 tap ${tokrahGoLiveTap.x} ${tokrahGoLiveTap.y}`,
      ]);
      const tokrahGoLiveOps = await appRun(
        "tokrah",
        `--input ${tokrahGoLiveInput}`,
        30,
        true,
      );
      const tokrahGoLiveTexts = opsTexts(tokrahGoLiveOps);
      check(
        "tokrah: go-live screen renders (Go Live + Start Live)",
        !!tokrahGoLiveOps &&
          tokrahGoLiveTexts.includes("Go Live") &&
          tokrahGoLiveTexts.includes("Start Live"),
        tokrahGoLiveOps ? `${tokrahGoLiveTexts.length} texts` : "no ops",
      );
      // Start live: fill the title, confirm 18+, tap Start Live.
      // The host screen renders and the wire fires (POST /v1/live +
      // socket live:join).
      const tokrahTitle = tokrahGoLiveOps
        ? textCenter(tokrahGoLiveOps, "What’s happening?")
        : null;
      const tokrahAge = tokrahGoLiveOps
        ? textCenter(tokrahGoLiveOps, "I confirm I’m at least 18 years old.")
        : null;
      const tokrahStartLive = tokrahGoLiveOps
        ? lowestTextCenter(tokrahGoLiveOps, "Start Live")
        : null;
      // The go-live screen's outer scroller (content ~1387px) puts the
      // Start Live button below the fold in the 800x500 window, so the
      // start/end/confirm runs scroll it into view before tapping.
      // scrollBy adds dy to scrollY (positive dy = content moves up =
      // below-fold content revealed), clamped at the content edge.
      // The scroll happens after the title + age taps (which use the
      // unscrolled coordinates), and the Start Live tap uses the
      // post-scroll coordinate. When the button is already visible
      // (y < 440) no scroll is needed.
      const tokrahStartLiveY = tokrahStartLive ? tokrahStartLive.y : 0;
      const tokrahScrollDy = Math.max(0, Math.round(tokrahStartLiveY - 300));
      const tokrahStartTapY = Math.round(tokrahStartLiveY - tokrahScrollDy);
      // The go-live + start keystrokes shared by the start, end and
      // confirm runs: login, enter go-live, fill the title, confirm
      // 18+, scroll Start Live into view, tap it.
      const goLiveStartEvents = (coords) => [
        ...loginEvents(coords),
        `12000 tap ${tokrahGoLiveTap.x} ${tokrahGoLiveTap.y}`,
        `15000 tap ${Math.round(tokrahTitle.x)} ${Math.round(tokrahTitle.y)}`,
        `16000 type M6 test live`,
        `17500 tap ${Math.round(tokrahAge.x)} ${Math.round(tokrahAge.y)}`,
        ...(tokrahScrollDy > 0 ? [`19000 scroll 400 250 0 ${tokrahScrollDy}`] : []),
        `${tokrahScrollDy > 0 ? 20500 : 18500} tap ${Math.round(tokrahStartLive.x)} ${tokrahStartTapY}`,
      ];
      if (tokrahTitle && tokrahAge && tokrahStartLive) {
        await mockPost("/v1/live/reset");
        const tokrahStartMark = mockApi.events.length;
        const tokrahStartInput = await writeGuestInput(
          "m9-in-tokrah-start",
          goLiveStartEvents(tokrahCoords),
        );
        const tokrahStartOps = await appRun(
          "tokrah",
          `--input ${tokrahStartInput}`,
          40,
          true,
        );
        const tokrahStartTexts = opsTexts(tokrahStartOps);
        const tokrahStartEvts = mockApi.events.slice(tokrahStartMark);
        check(
          "tokrah: host screen renders after Start Live (End)",
          !!tokrahStartOps && tokrahStartTexts.includes("End"),
          tokrahStartOps ? `${tokrahStartTexts.length} texts` : "no ops",
        );
        check(
          "tokrah: POST /v1/live fired",
          mockHas(tokrahStartEvts, "POST", "/v1/live"),
        );
        check(
          "tokrah: socket live:join fired",
          mockSocketHas(tokrahStartEvts, "live:join"),
        );
        // End live: tap End, confirm "End live", and assert the
        // wire (POST /v1/live/:id/end) and the mock's live ENDED.
        const tokrahEnd = tokrahStartOps ? lowestTextCenter(tokrahStartOps, "End") : null;
        if (tokrahEnd) {
          const tokrahEndInput = await writeGuestInput("m9-in-tokrah-end", [
            ...goLiveStartEvents(tokrahCoords),
            `23000 tap ${Math.round(tokrahEnd.x)} ${Math.round(tokrahEnd.y)}`,
          ]);
          // The confirm modal's "End live" button needs its own
          // coordinates — the end run's final ops carry the modal.
          const tokrahEndOps = await appRun(
            "tokrah",
            `--input ${tokrahEndInput}`,
            40,
            true,
          );
          const tokrahEndLive = tokrahEndOps
            ? lowestTextCenter(tokrahEndOps, "End live")
            : null;
          if (tokrahEndLive) {
            const tokrahConfirmInput = await writeGuestInput("m9-in-tokrah-confirm", [
              ...goLiveStartEvents(tokrahCoords),
              `23000 tap ${Math.round(tokrahEnd.x)} ${Math.round(tokrahEnd.y)}`,
              `26000 tap ${Math.round(tokrahEndLive.x)} ${Math.round(tokrahEndLive.y)}`,
            ]);
            const tokrahConfirmMark = mockApi.events.length;
            await appRun("tokrah", `--input ${tokrahConfirmInput}`, 40, true);
            const tokrahConfirmEvts = mockApi.events.slice(tokrahConfirmMark);
            const tokrahEndPost = tokrahConfirmEvts.some(
              (e) =>
                e.kind === "http" &&
                e.method === "POST" &&
                /^\/v1\/live\/[^/]+\/end$/.test(e.path),
            );
            check("tokrah: POST /v1/live/:id/end fired", tokrahEndPost);
            check(
              "tokrah: live ENDED on the mock",
              mockApi.live === null || (mockApi.live && mockApi.live.status === "ENDED"),
            );
          } else {
            check(
              "tokrah: POST /v1/live/:id/end fired",
              false,
              "no End live confirm in the end-run ops",
            );
            check("tokrah: live ENDED on the mock", false, "no confirm tap");
          }
        } else {
          check("tokrah: POST /v1/live/:id/end fired", false, "no End button");
          check("tokrah: live ENDED on the mock", false, "no End button");
        }
      } else {
        check(
          "tokrah: host screen renders after Start Live (End)",
          false,
          "no title/age/Start Live in the go-live ops",
        );
        check("tokrah: POST /v1/live fired", false, "no go-live coords");
        check("tokrah: socket live:join fired", false, "no go-live coords");
        check("tokrah: POST /v1/live/:id/end fired", false, "no go-live coords");
        check("tokrah: live ENDED on the mock", false, "no go-live coords");
      }
    } else {
      check(
        "tokrah: go-live screen renders (Go Live + Start Live)",
        false,
        "no uncovered tap strip for Start a Live Stream",
      );
      check("tokrah: host screen renders after Start Live (End)", false, "no go-live");
      check("tokrah: POST /v1/live fired", false, "no go-live");
      check("tokrah: socket live:join fired", false, "no go-live");
      check("tokrah: POST /v1/live/:id/end fired", false, "no go-live");
      check("tokrah: live ENDED on the mock", false, "no go-live");
    }
    // Windowed screenshot: launch Tokrah and prove the window is on
    // screen through the real present path, then close it so the
    // window cannot overlap later checks.
    const tokrahLaunch = await appdCmd(b, "LAUNCH tokrah", /APPD LAUNCH OK tokrah/);
    check("tokrah: launches windowed", !!tokrahLaunch);
    if (tokrahLaunch) {
      await waitForLog(b.logPath, /HOST app running .* tokrah/, 60000);
      await sleep(3000);
      const tokrahShot = await shot(b.qmp, join(OUT, "m9-shot-tokrah.ppm"));
      // The login screen is a light surface; the window is present
      // when the shot has a large non-black region above the dock.
      const tokrahPixels = countColor(tokrahShot, 255, 255, 255, 12, {
        x0: 0,
        y0: 32,
        x1: tokrahShot.width,
        y1: tokrahShot.height - 96,
      });
      check(
        "tokrah: window pixels on screen (windowed)",
        tokrahPixels > 10000,
        `whitePixels=${tokrahPixels}`,
      );
      await appdCmd(b, "CLOSE tokrah", /APPD CLOSE OK tokrah/);
    } else {
      check("tokrah: window pixels on screen (windowed)", false, "no launch");
    }
  } else {
    check("tokrah: login signs in (Live tab renders)", false, "no login coords");
    check("tokrah: POST /v1/auth/login fired", false, "no login coords");
    check("tokrah: POST /v1/post/feed fired (feed fetched)", false, "no login coords");
    check(
      "tokrah: feed renders with items (mock post text on screen)",
      false,
      "no login coords",
    );
    check(
      "tokrah: go-live screen renders (Go Live + Start Live)",
      false,
      "no login coords",
    );
    check("tokrah: host screen renders after Start Live (End)", false, "no login coords");
    check("tokrah: POST /v1/live fired", false, "no login coords");
    check("tokrah: socket live:join fired", false, "no login coords");
    check("tokrah: POST /v1/live/:id/end fired", false, "no login coords");
    check("tokrah: live ENDED on the mock", false, "no login coords");
    check("tokrah: launches windowed", false, "no login coords");
    check("tokrah: window pixels on screen (windowed)", false, "no login coords");
  }
  await mockApi.stop();

  // M9: calculator launch + window-found (S1). The move / resize /
  // clamp drags that used to follow are DELETED: the host no longer
  // initiates move/resize grabs (the compositor frame owns them),
  // so there is nothing on Weston to drag. Launch + window-found +
  // close stay; the windowing coverage lives in genesis-check now
  // (D3(a) first step — S3 migrates it properly).
  const calcBefore = await shot(b.qmp, join(OUT, "m9-shot-calc-before.ppm"));
  const calcLaunch = await appdCmd(b, "LAUNCH calculator", /APPD LAUNCH OK calculator/);
  check("m9: calculator launches windowed", !!calcLaunch);
  await waitForLog(b.logPath, /HOST app running .* calculator/, 60000);
  await sleep(3000);
  const calcShot0 = await shot(b.qmp, join(OUT, "m9-shot-calc0.ppm"));
  // S2 harness fix: locate the window by the pixels its content
  // changed since before launch. The old colorBox scanned for
  // #8b5cf6, which was only ever the deleted title bar — the
  // Calculator UI has no violet anywhere.
  const calcRect = diffWindowRect(calcBefore, calcShot0);
  check("m9: calculator window found", !!calcRect, JSON.stringify(calcRect));
  const calcClose = await appdCmd(b, "CLOSE calculator", /APPD CLOSE OK calculator/);
  check("m9: calculator closes", !!calcClose);

  // Window (S3, D3(a)): the window tests moved to genesis-check.
  // This image runs WESTON — there is no Genesis frame here, and
  // after S2 there is no app-colour header band for a finder to
  // match (the apps' own headers are gone; Weston draws no frame
  // the checks can use). So the header-band finder (findHeader)
  // and its poller (waitHeader) are DELETED, along with every
  // check that located a window by its header band: the header-
  // found checks, the dock-click-focuses check, the two-apps-
  // coexist check, and the file-drag test (gap unit 15, which
  // needs the Files window's box). Those live in genesis-check
  // now (§1f/§1g/§1h/§1i/§1l frame coverage, §1m file drag),
  // where the compositor frame band locates windows. What stays
  // in m9 is what never needed a header band: dock-tile clicks
  // (colour-found in the dock band), the HOST FOCUS remap log,
  // and launch counts. The calculator is closed above, so launch
  // it fresh for these checks (a clean window at Weston's default
  // position).
  // Centre of a dock tile by its colour (the dock band only). The
  // tile is a gradient, so the finder matches the lightened TOP
  // colour (see findDockTile) instead of the base colour, which
  // never appears in the tile. Stray pixels of the same colour
  // elsewhere in the dock band stretch a plain bounding box and
  // skew its centre onto the wrong tile (in CI the store tile
  // caught both the settings and the terminal clicks) — hence the
  // column-density run, not a bounding box.
  const dockTile = (img, r, g, bl, tol = 12) => {
    const t = findDockTile(img, r, g, bl, tol);
    if (!t) return null;
    return { x: t.x, y: img.height - 48 };
  };
  // Dock clicks use the colour-found tile centre (dockTile), never a
  // hardcoded geometry: the dock centres its row, so installing apps
  // shifts every tile. The old flat geometry (15 apps, first centre
  // x=456) clicked the neighbour once the two RN test apps were
  // installed — m9 head 374f7e99: every dock click landed one tile to
  // the right (calculator→calendar, files→installer,
  // settings→store, terminal→video-calls) and 25 checks failed
  // downstream of the FOCUS click.
  const countLog = (substr) =>
    logLines(b.logPath).filter((l) => l.includes(substr)).length;
  // Distinct pids for "APPD launched <id> (pid N)" lines: the serial
  // log duplicates APPD lines, so a raw line count is 2x the real
  // launch count.
  const countLaunches = (id) => {
    const pids = new Set();
    const re = new RegExp(`APPD launched ${id} \\(pid (\\d+)\\)`);
    for (const l of logLines(b.logPath)) {
      const m = l.match(re);
      if (m) pids.add(m[1]);
    }
    return pids.size;
  };

  const calcLaunch2 = await appdCmd(b, "LAUNCH calculator", /APPD LAUNCH OK calculator/);
  check("window: calculator launches (focus checks)", !!calcLaunch2);
  await waitForLog(b.logPath, /HOST app running .* calculator/, 60000);
  await sleep(3000);
  // Focus restore (S3): the dock tile click below focuses the
  // window through the app host's remap (HOST FOCUS remap log).
  // The "dock click focuses the window" header check that used to
  // follow is DELETED: it located the window by its header band,
  // which is gone on Weston after S2. The remap log is the proof
  // here; the window-focuses-on-dock-click property is asserted
  // in genesis-check, where the frame band locates the window.
  // (The desktop/top-bar click assertions that used to live here
  // were removed earlier, not fixed: the shell's desktop surface
  // is a fullscreen View with onPress (marquee, unit 14) and
  // onContextMenu (unit 11), so the renderer emits a fullscreen
  // hit rect for it and the host's input region covers the whole
  // output; Weston 13 has no layer-shell, so the shell is a
  // fullscreen xdg_toplevel and Weston raises it over the app
  // windows on any pointer hit. The property is asserted in
  // genesis-check §1f instead, where the shell is a Background
  // layer surface and a click on it cannot cover a toplevel.)
  // Dock tile: the calculator tile is #8b5cf6 in the dock band.
  const calcShot = await shot(b.qmp, join(OUT, "m9-shot-win-calc-tile.ppm"));
  const tile = dockTile(calcShot, 139, 92, 246);
  check("window: calculator dock tile found", !!tile, JSON.stringify(tile));
  if (tile) {
    await pointerClick(b.qmp, calcShot.width, calcShot.height, tile.x, tile.y, b.logPath);
    const remap = await waitForLog(b.logPath, /HOST FOCUS remap calculator/, 30000);
    check("window: FOCUS remap logged by the app host", !!remap);
    await sleep(2000);
  } else {
    check("window: FOCUS remap logged by the app host", false, "no dock tile");
  }
  // (S1) The minimize + maximize/restore/fullscreen checks that
  // used to run here are DELETED: the host title-bar buttons they
  // clicked are gone (the compositor frame owns minimize, maximize
  // and fullscreen now). The coverage lives in genesis-check §1i,
  // which runs the Genesis image.
  // Multi-window + file drag (S3, D3(a)): MOVED to genesis-check.
  // The two-apps-coexist check and the file-drag test (gap unit
  // 15) both located windows by their header band (findHeader),
  // which is gone on Weston after S2 — the Files window has no
  // large blue region for a finder to match (its body is light
  // gray/white), and Weston draws no frame. So they cannot run
  // here. The coverage lives in genesis-check: §1l launches a
  // second window beside the Terminal (two windows coexist, and
  // the inactive one dims), and §1m is the file-drag test (same
  // drag, located by the compositor frame band). What stays here
  // is the Files launch itself — the multi-instance dock rule
  // below needs a running Files.
  const filesLaunch = await appdCmd(b, "LAUNCH files", /APPD LAUNCH OK files/);
  check("window: files launches", !!filesLaunch);
  await waitForLog(b.logPath, /HOST app running .* files/, 60000);
  await sleep(3000);
  // Single-instance (S3): Settings focuses on dock click, never
  // relaunches. The proof is the launch count (no new "APPD
  // launched settings" line) — the header-found check that used
  // to gate this is DELETED (no header band on Weston after S2);
  // the window-focuses-on-dock-click property is asserted in
  // genesis-check, where the frame band locates the window.
  const settingsLaunch = await appdCmd(b, "LAUNCH settings", /APPD LAUNCH OK settings/);
  check("window: settings launches", !!settingsLaunch);
  await waitForLog(b.logPath, /HOST app running .* settings/, 60000);
  await sleep(3000);
  const before = countLaunches("settings");
  const settingsShot = await shot(b.qmp, join(OUT, "m9-shot-win-settings-tile.ppm"));
  const settingsTile = dockTile(settingsShot, 107, 114, 128);
  check("window: settings dock tile found", !!settingsTile, JSON.stringify(settingsTile));
  if (settingsTile) {
    await pointerClick(
      b.qmp,
      settingsShot.width,
      settingsShot.height,
      settingsTile.x,
      settingsTile.y,
      b.logPath,
    );
    await sleep(2000);
    check(
      "window: dock click on a running single-instance app does not relaunch it",
      countLaunches("settings") === before,
      `launches=${countLaunches("settings")} before=${before}`,
    );
  } else {
    check(
      "window: dock click on a running single-instance app does not relaunch it",
      false,
      "no dock tile",
    );
  }
  // Multi-instance dock rule: a dock click on running Files opens a
  // NEW window (a second "APPD launched files" line).
  const filesLaunchesBefore = countLaunches("files");
  const filesShot = await shot(b.qmp, join(OUT, "m9-shot-win-files-tile.ppm"));
  const filesTile2 = dockTile(filesShot, 59, 130, 246);
  if (filesTile2) {
    const filesLinesBefore = logLines(b.logPath).length;
    await pointerClick(
      b.qmp,
      filesShot.width,
      filesShot.height,
      filesTile2.x,
      filesTile2.y,
      b.logPath,
    );
    const second = await waitForLog(
      b.logPath,
      /APPD launched files/,
      30000,
      filesLinesBefore,
    );
    check(
      "window: dock click on a running multi-instance app opens a new window",
      !!second && countLaunches("files") === filesLaunchesBefore + 1,
      `launches=${countLaunches("files")} before=${filesLaunchesBefore}`,
    );
  } else {
    check(
      "window: dock click on a running multi-instance app opens a new window",
      false,
      "no files tile",
    );
  }
  // Close the extra windows; the calculator close below settles
  // focus back onto the Terminal.
  await appdCmd(b, "CLOSE files", /APPD CLOSE OK files/);
  await appdCmd(b, "CLOSE settings", /APPD CLOSE OK settings/);
  await sleep(2000);
  // (S3) The desktop-icon check that used to run here ("dragged
  // file leaves a desktop icon") moved to genesis-check §1m with
  // the file-drag test — it verifies the drag's result, and no
  // file is dragged in this image any more.
  // Focus settles back onto the Terminal a beat after the close —
  // typing at once lost the first keys. Wait for the refocus before
  // the dock click below.
  await sleep(3000);

  // Keyboard focus: the Terminal is multi-instance, so a dock click
  // opens a NEW window — it never focuses the covered one (that is
  // the single-instance restore path, already proven with the
  // calculator above). Prove the new window takes keyboard focus.
  // Close the calculator first (still open from the focus checks),
  // and the old terminal too: CLOSE ends every instance of the id,
  // so the dock click below opens the ONLY terminal — the typed
  // command can only run there, which is what proves focus. (The
  // dock lists all installed apps, so the terminal tile stays.)
  // (S3) The "terminal window found" header gate that used to sit
  // between the launch and the typing is DELETED (no header band
  // on Weston after S2); the typed command running is itself the
  // proof of focus, and the old terminal is closed above, so only
  // the new window can produce the EXEC line.
  await appdCmd(b, "CLOSE calculator", /APPD CLOSE OK calculator/);
  await appdCmd(b, "CLOSE terminal", /APPD CLOSE OK terminal/);
  await sleep(2000);
  const termLaunchesBefore = countLaunches("terminal");
  const termShot0 = await shot(b.qmp, join(OUT, "m9-shot-win-term-tile0.ppm"));
  const termTile0 = dockTile(termShot0, 17, 24, 39, 8);
  check("window: terminal dock tile found", !!termTile0, JSON.stringify(termTile0));
  if (termTile0) {
    const termLinesBefore = logLines(b.logPath).length;
    await pointerClick(
      b.qmp,
      termShot0.width,
      termShot0.height,
      termTile0.x,
      termTile0.y,
      b.logPath,
    );
    const termLaunch = await waitForLog(
      b.logPath,
      /APPD launched terminal/,
      30000,
      termLinesBefore,
    );
    check(
      "window: dock click on the running terminal opens a new window",
      !!termLaunch && countLaunches("terminal") === termLaunchesBefore + 1,
      `launches=${countLaunches("terminal")} before=${termLaunchesBefore}`,
    );
    await sleep(2000);
    // `sevyn echo` is not a subcommand (exit 1) — the old check
    // failed even though typing reached a terminal. Use a real
    // command; the old terminal is closed above, so only the new
    // window can produce this EXEC line.
    const focusOk = await termCmd(b, "update status", 60000);
    check(
      "window: new terminal window takes keyboard focus (typed command runs)",
      !!focusOk,
    );
  } else {
    check(
      "window: dock click on the running terminal opens a new window",
      false,
      "no dock tile",
    );
    check(
      "window: new terminal window takes keyboard focus (typed command runs)",
      false,
      "no dock tile",
    );
  }

  // App close verb (`sevyn app close <id>`): the calculator is closed
  // above, so prove the negative first (closing a stopped app exits
  // 1), then launch it fresh through appd, close it through the CLI
  // in the focused Terminal, and prove it stops.
  const calcStoppedBefore = countLog("APP STOPPED calculator");
  const closeStopped = await termCmdCode(b, "app close calculator", 1);
  check("m9: app close verb: closing a stopped app exits 1", !!closeStopped);
  const calcLaunchClose = await appdCmd(
    b,
    "LAUNCH calculator",
    /APPD LAUNCH OK calculator/,
  );
  check("m9: app close verb: calculator launches (appd)", !!calcLaunchClose);
  if (calcLaunchClose) {
    // The launch steals keyboard focus — re-focus the Terminal
    // through appd, not by clicking a colour-derived box: the
    // dark (17,24,39) header colour also matches the frost
    // wallpaper, so findHeader's union box is not the window and
    // the old box.x+200, box.y+482 click landed on the desktop
    // (47px left of the Terminal), the close command never ran,
    // and termCmd burned its whole 180s timeout (#238 m9 re-run,
    // #239 m9 — same miss, byte-identical box). FOCUS removes the
    // geometry entirely (the +482 also assumed a 500px-tall
    // window). Verify focus before typing: the compositor logs
    // WAYLAND keyboard focus gained when the remap restores it.
    // If that line never comes, fail loudly here instead of
    // typing into the desktop.
    const focusLinesBefore = logLines(b.logPath).length;
    const termFocus = await appdCmd(b, "FOCUS terminal", /APPD FOCUS OK terminal/);
    const focusGained = termFocus
      ? await waitForLog(
          b.logPath,
          /WAYLAND keyboard focus gained/,
          30000,
          focusLinesBefore,
        )
      : null;
    check(
      "m9: app close verb: terminal regains keyboard focus (appd FOCUS)",
      !!focusGained,
      focusGained
        ? undefined
        : termFocus
          ? "no WAYLAND keyboard focus gained after FOCUS"
          : "FOCUS terminal failed",
    );
    if (focusGained) {
      await sleep(1000);
      const stoppedLinesBefore = logLines(b.logPath).length;
      const closeOk = await termCmd(b, "app close calculator");
      check("m9: app close verb: `sevyn app close calculator` exits 0", !!closeOk);
      const calcStopped = await waitForLog(
        b.logPath,
        /APP STOPPED calculator/,
        30000,
        stoppedLinesBefore,
      );
      check(
        "m9: app close verb: calculator stops (APP STOPPED)",
        !!calcStopped && countLog("APP STOPPED calculator") > calcStoppedBefore,
        `stopped=${countLog("APP STOPPED calculator")} before=${calcStoppedBefore}`,
      );
    } else {
      check(
        "m9: app close verb: `sevyn app close calculator` exits 0",
        false,
        "terminal did not regain keyboard focus",
      );
      check(
        "m9: app close verb: calculator stops (APP STOPPED)",
        false,
        "terminal did not regain keyboard focus",
      );
    }
  } else {
    check(
      "m9: app close verb: `sevyn app close calculator` exits 0",
      false,
      "calculator did not launch",
    );
    check(
      "m9: app close verb: calculator stops (APP STOPPED)",
      false,
      "calculator did not launch",
    );
  }

  // Text drag (gap unit 16, audit #19): drag the word "dragme" from
  // one Terminal window's command line into a second Terminal
  // window's command line. Terminal is the only TextInput-bearing
  // app in the image, so the cross-window proof is Terminal ->
  // Terminal.
  //
  // Geometry is derived from the input bars, not from the window
  // header colour: the Terminal header (#111827) is the same colour
  // as its content and as the other dark windows, so a bounding box
  // of it is the union of every dark window on screen (the first
  // version of this section read that union as the window and put
  // the second window on top of the first). The bars are found by
  // findInputBars (a solid #1f2937 run, tol 4 — the frost wallpaper
  // matches at tol 12 but never forms a solid run), and both windows
  // stay at the default 800x500, so every edge is known from the
  // bar: the bar sits at the bottom of its window (the "sevyn> "
  // prompt is 71px left of it, 8px of padding right of it, 8px
  // below it). The second window is moved clear of the first by a
  // title-bar drag — never resized, because resizing a Terminal
  // window to the 480x320 minimum makes its window vanish (see
  // winBox).
  //
  // The proof is the host log, the same as the file drag's DESKTOP
  // drop line: the target logs "TEXT drop inserted N chars", the
  // source logs "TEXT drag source cleared N chars" on the MOVE
  // dragend — and the Wayland layer logs the handoff ("WAYLAND text
  // drag started") and the cross-client receive ("WAYLAND text drop
  // received"), which the local same-window path alone would never
  // produce. N is read from the drop line and must match the
  // source-clear count (a QMP-dropped keystroke can make N 5
  // instead of 6; the move is proven by the match, not the exact
  // count).
  {
    const TEXT_DRAG_CHECKS = [
      "m9: text drag source input found (Terminal #1f2937 input)",
      "m9: text drag second terminal launches",
      "m9: text drag target window positioned clear of the source",
      "m9: text drag target input found (second Terminal #1f2937 input)",
      "m9: text drag source input still found after the move",
      "m9: text drag drops into the second Terminal (TEXT drop log)",
      "m9: text drag source clears on MOVE dragend (same count)",
      "m9: text drag hands off to Wayland (drag started log)",
      "m9: text drag crosses clients (drop received log)",
    ];
    // Mark every check from `from` onward false with `reason`, so a
    // failure early in the section never silently skips the rest.
    const failRest = (from, reason) => {
      for (let i = from; i < TEXT_DRAG_CHECKS.length; i++) {
        check(TEXT_DRAG_CHECKS[i], false, reason);
      }
    };
    // The window that owns a bar, at the default 800x500 size:
    // left is the prompt (71px, measured from the screenshots) left
    // of the bar, right is the bar's right edge + 8px padding,
    // bottom is the bar's bottom + 8px, top is the bottom minus the
    // known 500px height. No shrinking: resizing a Terminal window
    // to the 480x320 minimum makes its window VANISH (the resize
    // log shows 800x500 -> ... -> 480x320, then the desktop is
    // empty — yet the Terminal stays running, dock dot present,
    // just hidden; the calculator survives the same resize, so it
    // is Terminal-specific). The windows stay at 800x500 and are
    // separated by a title-bar move instead, which changes position
    // only and never re-renders at a new size.
    const winBox = (bar) => {
      const bottom = bar.y + bar.h + 8;
      const left = Math.max(0, bar.x - 71);
      return { x: left, y: bottom - 500, w: 800, h: 500 };
    };
    // 1. The source input (Terminal 1, focused by the
    // keyboard-focus section above).
    const srcShot = await shot(b.qmp, join(OUT, "m9-shot-textdrag-src.ppm"));
    let srcBar = findInputBars(srcShot)[0] || null;
    check(TEXT_DRAG_CHECKS[0], !!srcBar, JSON.stringify(srcBar));
    if (!srcBar) {
      failRest(1, "no source input");
    } else {
      // Terminal 1 stays at the default 800x500 (no shrink — see
      // winBox); its edges are known from the bar. The word is
      // typed + selected in step 3, after the drag direction is
      // chosen — the source may be either window (see step 3).
      {
        const win1 = winBox(srcBar);
        // 2. The second window: LAUNCH opens a new Terminal
        // (multi-instance), cascaded down-right over the first.
        const termLinesBefore = logLines(b.logPath).length;
        const term2Launch = await appdCmd(
          b,
          "LAUNCH terminal",
          /APPD LAUNCH OK terminal/,
        );
        check(TEXT_DRAG_CHECKS[1], !!term2Launch);
        if (!term2Launch) {
          failRest(2, "second terminal did not launch");
        } else {
          await waitForLog(
            b.logPath,
            /HOST app running .* terminal/,
            60000,
            termLinesBefore,
          );
          await sleep(3000);
          const unionShot = await shot(b.qmp, join(OUT, "m9-shot-textdrag-union.ppm"));
          const bars = findInputBars(unionShot);
          // Terminal 2's bar is the one that is not Terminal 1's
          // (the cascade puts it down-right).
          let dstBar =
            bars.find(
              (bar) => Math.abs(bar.y - srcBar.y) > 10 || Math.abs(bar.x - srcBar.x) > 10,
            ) || null;
          // Terminal 2 stays at the default 800x500 too (no shrink).
          if (!dstBar) {
            failRest(2, "no second terminal input");
          } else {
            const win2 = winBox(dstBar);
            // 3. Choose the drag direction from the cascade
            // geometry — there is NO title-bar move in this guest
            // (DIAGNOSIS2): the m9 image runs Weston, which draws
            // no frame, and S1 removed the host's xdg_toplevel_move,
            // so a frame drag has no owner here and the probe that
            // lived on it moves to genesis-check, where the frame
            // exists. The cascade already placed Terminal 2
            // somewhere; the drag runs in whichever direction the
            // geometry allows. Both directions are judged by the
            // same three rules (the #238 candidate-loop rules,
            // computed from the actual bars):
            //   (a) the drop point (target bar centre) is outside
            //       the source window, or the drag stays local;
            //   (b) the source bar's visible piece is >= 362px, so
            //       24+ rows still qualify after the ~62px the
            //       `sevyn> ` prompt eats (findInputBars needs
            //       h 24..32 at minW 300);
            //   (c) the two bars' row-bands are >= 32px apart, or
            //       findInputBars merges them into one bar.
            // Role A is Terminal 1 -> Terminal 2 (the original
            // direction); role B is Terminal 2 -> Terminal 1 (the
            // new window is the source). The first passing role
            // wins; neither passing fails loudly with the measured
            // geometry — a re-run lands the cascade elsewhere, but
            // a drag of a dead zone is never attempted. No window
            // is moved: the cascade already separated them.
            const roleOk = (src, dst, srcWin) => {
              const dropX = dst.x + Math.round(dst.w / 2);
              const dropY = dst.y + Math.round(dst.h / 2);
              const outside =
                dropX < srcWin.x ||
                dropX > srcWin.x + srcWin.w ||
                dropY < srcWin.y ||
                dropY > srcWin.y + srcWin.h;
              const bandsApart = Math.abs(dst.y - src.y) >= 32;
              const srcVisible = src.w >= 362;
              return {
                ok: outside && bandsApart && srcVisible,
                outside,
                bandsApart,
                srcVisible,
                drop: { x: dropX, y: dropY },
              };
            };
            const evalA = roleOk(srcBar, dstBar, win1);
            const evalB = roleOk(dstBar, srcBar, win2);
            console.log(
              `m9-check: text drag roles: A (T1->T2) ${JSON.stringify(evalA)}, ` +
                `B (T2->T1) ${JSON.stringify(evalB)}`,
            );
            if (!evalA.ok && !evalB.ok) {
              failRest(
                2,
                `no cascade geometry passes the drag rules: A=${JSON.stringify(evalA)} B=${JSON.stringify(evalB)}`,
              );
            } else {
              if (evalB.ok && !evalA.ok) {
                // Role B: the source is Terminal 2 (the new window),
                // the target Terminal 1. srcBar/dstBar are `let` —
                // rebind them so the rest of the section reads
                // source/target, whichever window that is.
                const tmpBar = srcBar;
                srcBar = dstBar;
                dstBar = tmpBar;
              }
              // Focus the source window and type + select the word
              // there. The just-launched window is already focused;
              // the other needs a click on its input bar first.
              const srcCY = srcBar.y + Math.round(srcBar.h / 2);
              await pointerClick(
                b.qmp,
                unionShot.width,
                unionShot.height,
                srcBar.x + Math.round(srcBar.w / 2),
                srcCY,
                b.logPath,
              );
              await typeText(b.qmp, "dragme");
              await sleep(500);
              // Drag-select the whole word: no Ctrl+A in the
              // renderer. The press 2px in maps to offset 0 and the
              // release 2px from the right edge maps to the end
              // (offsetAtPoint picks the nearest boundary).
              await pointerDrag(
                b.qmp,
                unionShot.width,
                unionShot.height,
                srcBar.x + 2,
                srcCY,
                srcBar.x + srcBar.w - 2,
                srcCY,
                12,
                b.logPath,
              );
              await sleep(500);
              await sleep(2000);
              // 4-5. Re-find both bars at their (unmoved) positions.
              const afterShot = await shot(
                b.qmp,
                join(OUT, "m9-shot-textdrag-after.ppm"),
              );
              const afterBars = findInputBars(afterShot);
              // S2 harness fix: the target bar is re-found by its
              // row (y within 40) plus horizontal overlap with the
              // original bar — not by its x, which moves. Clicking
              // the source input raises the source window over the
              // target bar, so the target's visible run shrinks
              // from the left (x801→x1010 in the base run, |dx|=209
              // > the old ±40 tolerance) while its y and its
              // overlap with the original bar stay. Matching by x
              // alone could never find it.
              const dstBar2 =
                afterBars.find(
                  (bar) =>
                    Math.abs(bar.y - dstBar.y) < 40 &&
                    bar.x < dstBar.x + dstBar.w &&
                    bar.x + bar.w > dstBar.x,
                ) || null;
              const srcBar2 =
                afterBars.find(
                  (bar) =>
                    Math.abs(bar.x - srcBar.x) < 10 && Math.abs(bar.y - srcBar.y) < 10,
                ) || null;
              // Check 2 is the geometric requirement itself — the
              // cascade positioned the target clear of the source
              // (or the roles were chosen so it is). No window was
              // moved; "positioned clear" is proven from the
              // re-found bars, not from a displacement.
              const win1b = srcBar2 ? winBox(srcBar2) : null;
              const dstCX = dstBar2 ? dstBar2.x + Math.round(dstBar2.w / 2) : 0;
              const dstCY = dstBar2 ? dstBar2.y + Math.round(dstBar2.h / 2) : 0;
              // S2 harness fix: check[2] must FAIL when the target
              // was not re-found — the old code defaulted the drop
              // to (0,0), which is trivially outside the source
              // window and passed vacuously.
              const outside =
                !!dstBar2 &&
                !!win1b &&
                (dstCX < win1b.x ||
                  dstCX > win1b.x + win1b.w ||
                  dstCY < win1b.y ||
                  dstCY > win1b.y + win1b.h);
              check(
                TEXT_DRAG_CHECKS[2],
                outside,
                `drop=(${dstCX},${dstCY}) sourceWin=${JSON.stringify(win1b)} target=${JSON.stringify(dstBar2)}`,
              );
              check(TEXT_DRAG_CHECKS[3], !!dstBar2, JSON.stringify(dstBar2));
              check(TEXT_DRAG_CHECKS[4], !!srcBar2, JSON.stringify(srcBar2));
              if (!dstBar2 || !srcBar2 || !outside) {
                failRest(
                  5,
                  !dstBar2 || !srcBar2
                    ? "no target/source input after the move"
                    : "target input still inside the source window",
                );
              } else {
                // The drop point must be outside Terminal 1's window,
                // or the pointer never leaves it and the drag stays
                // local (the check would fail on the logs, not the
                // geometry — say so here instead).
                const win1b = winBox(srcBar2);
                const dstCX = dstBar2.x + Math.round(dstBar2.w / 2);
                const dstCY = dstBar2.y + Math.round(dstBar2.h / 2);
                const outside =
                  dstCX < win1b.x ||
                  dstCX > win1b.x + win1b.w ||
                  dstCY < win1b.y ||
                  dstCY > win1b.y + win1b.h;
                if (!outside) {
                  failRest(5, "target input still inside the source window");
                } else {
                  // The drag: press inside the selected word (the
                  // input holds only the word, so any point in it maps
                  // to an offset inside [0, N]), motion past the
                  // threshold starts it, leaving the source window
                  // hands it to the compositor, release over the
                  // target input drops it.
                  const fromX = srcBar2.x + Math.round(srcBar2.w / 2);
                  const fromY = srcBar2.y + Math.round(srcBar2.h / 2);
                  const dragLinesBefore = logLines(b.logPath).length;
                  await pointerDrag(
                    b.qmp,
                    afterShot.width,
                    afterShot.height,
                    fromX,
                    fromY,
                    dstCX,
                    dstCY,
                    12,
                    b.logPath,
                  );
                  await sleep(2000);
                  const dropLine = await waitForLog(
                    b.logPath,
                    /TEXT drop inserted (\d+) chars/,
                    30000,
                    dragLinesBefore,
                  );
                  const dropped = dropLine ? Number(dropLine.match(/(\d+) chars/)[1]) : 0;
                  check(
                    TEXT_DRAG_CHECKS[5],
                    !!dropLine && dropped >= 5,
                    dropLine || "no drop line",
                  );
                  const clearLine = await waitForLog(
                    b.logPath,
                    /TEXT drag source cleared (\d+) chars/,
                    30000,
                    dragLinesBefore,
                  );
                  const cleared = clearLine
                    ? Number(clearLine.match(/(\d+) chars/)[1])
                    : 0;
                  check(
                    TEXT_DRAG_CHECKS[6],
                    !!clearLine && cleared === dropped && dropped >= 5,
                    clearLine || "no source-clear line",
                  );
                  const started = await waitForLog(
                    b.logPath,
                    /WAYLAND text drag started \(\d+ bytes\)/,
                    30000,
                    dragLinesBefore,
                  );
                  check(TEXT_DRAG_CHECKS[7], !!started, started || "no handoff line");
                  const received = await waitForLog(
                    b.logPath,
                    /WAYLAND text drop received \(\d+ bytes\)/,
                    30000,
                    dragLinesBefore,
                  );
                  check(TEXT_DRAG_CHECKS[8], !!received, received || "no receive line");
                }
              }
            }
          }
        }
      }
    }
  }

  // --- Shutdown/restart: the power verbs + clean teardown. ---
  // The Terminal may have lost focus to the app windows above, and a
  // re-LAUNCH of a running app is a no-op (no focus restore yet —
  // the window fix), so close it and launch it fresh: a fresh
  // launch is focused, and the typed commands land in it.
  const termClose = await appdCmd(b, "CLOSE terminal", /APPD CLOSE OK terminal/);
  check("shutdown: terminal closes before the reboot probe", !!termClose);
  const termReopen = await appdCmd(b, "LAUNCH terminal", /APPD LAUNCH OK terminal/);
  check("shutdown: terminal relaunches (focused) for the reboot probe", !!termReopen);
  await sleep(5000);
  // Which compositor runs in this guest? (DIAGNOSIS2: the m9 image
  // runs Weston, not sevyn-compositor, so /tmp/genesis.log never
  // exists here and the copy this replaces can never succeed.)
  // Prove it from inside the guest, best-effort, never failing the
  // check: `files cat` exits 0 iff the file is readable, and the
  // EXEC line carries the exit code into the boot log. A bare
  // `files list /tmp` cannot prove this — its output goes to the
  // Terminal screen, not the boot log. Expected: weston.log
  // present (exit 0), genesis.log absent (exit 1).
  const westonLog = await termCmd(b, "files cat /tmp/weston.log 1 1", 30000);
  console.log(
    `m9-check: compositor proof: /tmp/weston.log ${westonLog ? "present" : "MISSING (expected present)"}`,
  );
  const genesisLog = await termCmd(b, "files cat /tmp/genesis.log 1 1", 30000);
  console.log(
    `m9-check: compositor proof: /tmp/genesis.log ${genesisLog ? "PRESENT (unexpected — a Genesis compositor runs here)" : "absent (expected — Weston guest)"}`,
  );
  // Search the whole log, not just lines after `before`: the `before`
  // count overcounts by one when the file ends with "\n" (split yields
  // a trailing ""), so the first line written after capture is skipped
  // — the request line was in the log yet the scoped wait timed out
  // (the same race termCmd already works around). The patterns are
  // unique per boot log, so a stale match is impossible.
  await typeText(b.qmp, "reboot");
  await keyTap(b.qmp, "ret");
  const rebootReq = await waitForLog(b.logPath, /STATUSD power reboot requested/, 60000);
  check("shutdown: sevyn reboot reaches statusd", !!rebootReq);
  const rebootTeardown = await waitForLog(
    b.logPath,
    /SEVYNOS power: clean teardown done/,
    60000,
  );
  check(
    "shutdown: reboot teardown runs (daemons stopped, /data unmounted)",
    !!rebootTeardown,
  );
  const rebooted = await waitExit(b, 60000);
  check("shutdown: guest reboots on sevyn reboot (QEMU exits, -no-reboot)", rebooted);
  closeBoot(b);

  // The guest rebooted cleanly: boot it again and prove `sevyn
  // poweroff` from the Terminal ends it the same way.
  const b2 = await boot("power-off");
  await connectSockets(b2);
  const ready2 = await waitForLog(b2.logPath, /SEVYNOS_M5_READY/, 300000);
  check("shutdown: guest boots again after reboot", !!ready2);
  const settled2 = await screenSettled(b2, 60000);
  check("shutdown: shell settles after reboot", !!settled2);
  const term2 = await appdCmd(b2, "LAUNCH terminal", /APPD LAUNCH OK terminal/);
  check("shutdown: terminal launches after reboot", !!term2);
  await sleep(5000);
  await typeText(b2.qmp, "poweroff");
  await keyTap(b2.qmp, "ret");
  const offReq = await waitForLog(b2.logPath, /STATUSD power poweroff requested/, 60000);
  check("shutdown: sevyn poweroff reaches statusd", !!offReq);
  const offUnmount = await waitForLog(
    b2.logPath,
    /SEVYNOS power: \/data unmounted/,
    60000,
  );
  check("shutdown: poweroff teardown unmounts /data", !!offUnmount);
  const offDone = await waitForLog(
    b2.logPath,
    /SEVYNOS power: clean teardown done/,
    60000,
  );
  check("shutdown: poweroff teardown completes", !!offDone);
  const offExited = await waitExit(b2, 60000);
  check("shutdown: guest powers off on sevyn poweroff", offExited);
  closeBoot(b2);

  // System menu (M5): boot a third time, tap the SevynOS logo at
  // the top-left (the wordmark starts at padX 16 in the 32px bar
  // — tap 32,16, inside the wordmark), prove the shell fires the
  // logo pressable and attempts the Genesis menu-open, and prove
  // the Power button is gone. The menu itself is Genesis-drawn,
  // and this guest runs Weston, not Genesis (see the compositor
  // proof above), so no menu paints here and no Shut Down pick
  // can be tapped: the pick dispatch is proven by the shell e2e
  // test (mock menuPick -> `sevyn poweroff`) and the menu itself
  // on the GF65. The poweroff verb is proven by the Terminal
  // probe above (b2), so this boot leaves the guest up.
  const b3 = await boot("system-menu");
  await connectSockets(b3);
  const ready3 = await waitForLog(b3.logPath, /SEVYNOS_M5_READY/, 300000);
  check("shutdown: guest boots for the system-menu probe", !!ready3);
  const settled3 = await screenSettled(b3, 60000);
  check("shutdown: shell settles for the system-menu probe", !!settled3);
  // Power button gone: the old Power fill (#26262e) must not
  // paint in the top-right tray rect any more.
  let powerPx = 0;
  if (settled3) {
    powerPx = countColor(settled3, 38, 38, 46, 10, {
      x0: 1840,
      y0: 2,
      x1: 1904,
      y1: 30,
    });
  }
  check(
    "shutdown: Power button is gone (#26262e absent top-right)",
    powerPx < 50,
    `px=${powerPx}`,
  );
  await pointerDrag(b3.qmp, 1920, 1080, 32, 16, 32, 16);
  const logoTap = await waitForLog(
    b3.logPath,
    /POINTER nodeId \d+ inst Pressable onPress true testID topbar-logo/,
    30000,
  );
  check("shutdown: tapping the logo fires (onPress topbar-logo)", !!logoTap);
  // The shell logs the openMenu attempt (the Genesis open itself
  // fails here — no compositor socket under Weston — so the line
  // proves the attempt + the anchor, not the menu).
  const menuOpen = await waitForLog(b3.logPath, /JS MENU open system/, 30000);
  check("shutdown: logo tap attempts the system menu open", !!menuOpen);
  // Context menu (M6): right-click empty desktop space (1700, 900
  // — clear of the top-left icon grid, the centred dock pill, and
  // the bottom-right AI button) and prove the shell attempts the
  // Genesis context-menu open. Same Weston caveat as the system
  // menu above: the line proves the attempt + the anchor, not the
  // menu — the menu itself is proven by the shell e2e test (mock
  // openMenu + menuPick) and on the GF65.
  await pointerRightClick(b3.qmp, 1920, 1080, 1700, 900);
  const ctxMenuOpen = await waitForLog(b3.logPath, /JS MENU open desktop/, 30000);
  check("shutdown: desktop right-click attempts the Genesis context menu", !!ctxMenuOpen);
  closeBoot(b3);

  // --- Control Center (polish surface (i)): the control icon, the
  // panel, the mode switch, and the volume slider. A fourth boot:
  // the system-menu boot above leaves the guest up (its Shut Down
  // pick is Genesis-only); boot fresh for the control-center
  // probe. The control icon is rightmost in the bar now (M5
  // removed Power — 28px hit, centre 1890,16 at 1920); the panel
  // is 320 wide, anchored top 40 right 16 (left 1584 at
  // 1920), surface #1f2937 dark / #ffffff light. The mode segments
  // are centred at (1671,69) Light / (1816,69) Dark. The volume
  // slider's knob range is x 1679..1833 at row centre y 121; a tap
  // at 1802 sets 80 (100 is statusd's default — the slider shows
  // 100% at boot, matching Music's Volume 100%). The volume proof
  // is the AUDIOD ROUND-TRIP, not just the statusd write: the guest
  // runs audiod (staged + started by build-m9-image.sh, HDA card
  // from the boot's intel-hda device), so the tap must land in BOTH
  // places — statusd broadcasts volume 80 AND audiod logs
  // `mixer: 'Master' volume set to 80%`. What this does NOT prove:
  // audiod's STATUS mixerVolume field is never read back — the
  // Terminal's stdout is not in the serial log, so no primitive
  // here can see it; the mixer set line is audiod's own
  // confirmation that the hardware level moved. Brightness/Bluetooth
  // are dimmed SOON rows — no backend to prove, and the panel's SOON
  // labels are asserted by the shell e2e test, not here.
  const b4 = await boot("control-center");
  await connectSockets(b4);
  const ready4 = await waitForLog(b4.logPath, /SEVYNOS_M5_READY/, 300000);
  check("control center: guest boots for the probe", !!ready4);
  const settled4 = await screenSettled(b4, 60000);
  check("control center: shell settles for the probe", !!settled4);
  // (a) The hardware mixer sits at 100% at startup: audiod probes
  // card 0 (HDA Intel PCH analog — the boot's intel-hda device,
  // not HDMI) and unmutes Master/Speaker/PCM/Headphone to 100%
  // (0 dB) before the shell comes up; the shell's boot sync then
  // pushes statusd's 100 into the hardware Master the same way.
  // Both lines are already in the log once the shell is ready —
  // they must appear before the panel is even opened.
  const audioDev = await waitForLog(
    b4.logPath,
    /AUDIOD audio device default available \(card 0:/,
    30000,
  );
  check(
    "control center: audiod probed a hardware card at startup (card 0, not HDMI)",
    !!audioDev,
  );
  const mixer100 = await waitForLog(
    b4.logPath,
    /AUDIOD mixer: 'Master' volume set to 100%/,
    30000,
  );
  check(
    "control center: hardware Master at 100% at startup (AUDIOD mixer 'Master' 100%)",
    !!mixer100,
  );
  await pointerDrag(b4.qmp, 1920, 1080, 1890, 16, 1890, 16);
  const ccTap = await waitForLog(
    b4.logPath,
    /POINTER nodeId \d+ inst Pressable onPress true testID tray-control-center/,
    30000,
  );
  check(
    "control center: tapping the icon opens the panel (onPress tray-control-center)",
    !!ccTap,
  );
  await sleep(1000);
  let ccPx = 0;
  try {
    const ccShot = await shot(b4.qmp, join(OUT, "m9-shot-control-center.ppm"));
    ccPx = countColor(ccShot, 31, 41, 55, 10, {
      x0: 1584,
      y0: 40,
      x1: 1904,
      y1: 318,
    });
  } catch {}
  check("control center: panel paints (#1f2937)", ccPx > 40000, `panel=${ccPx}`);
  // Mode switch: Light flips the panel to the light surface.
  await pointerDrag(b4.qmp, 1920, 1080, 1671, 69, 1671, 69);
  const lightTap = await waitForLog(
    b4.logPath,
    /POINTER nodeId \d+ inst Pressable onPress true testID cc-mode-light/,
    30000,
  );
  check("control center: tapping Light fires (onPress cc-mode-light)", !!lightTap);
  await sleep(1000);
  let ccLightPx = 0;
  try {
    const ccLightShot = await shot(b4.qmp, join(OUT, "m9-shot-control-center-light.ppm"));
    ccLightPx = countColor(ccLightShot, 255, 255, 255, 10, {
      x0: 1584,
      y0: 40,
      x1: 1904,
      y1: 318,
    });
  } catch {}
  check(
    "control center: panel flips to light (#ffffff)",
    ccLightPx > 40000,
    `light=${ccLightPx}`,
  );
  // Dark restores it.
  await pointerDrag(b4.qmp, 1920, 1080, 1816, 69, 1816, 69);
  const darkTap = await waitForLog(
    b4.logPath,
    /POINTER nodeId \d+ inst Pressable onPress true testID cc-mode-dark/,
    30000,
  );
  check("control center: tapping Dark fires (onPress cc-mode-dark)", !!darkTap);
  await sleep(1000);
  let ccDarkPx = 0;
  let knob100 = 0;
  let fill100 = 0;
  try {
    const ccDarkShot = await shot(b4.qmp, join(OUT, "m9-shot-control-center-dark.ppm"));
    ccDarkPx = countColor(ccDarkShot, 31, 41, 55, 10, {
      x0: 1584,
      y0: 40,
      x1: 1904,
      y1: 318,
    });
    // (c) The slider shows 100 by default: the knob sits at the
    // track's right end (centre 1833,121 — 20x20 box 1823..1843 x
    // 111..131) and the violet fill reaches the track end (the
    // strip 1805..1822 x 118..124 is accent at 100%; at 80% the
    // fill only reaches 1802, so the strip holds knob/track and no
    // accent). Knob #fafafa (dark textPrimary), fill #8b8bff
    // (dark violet).
    knob100 = countColor(ccDarkShot, 250, 250, 250, 10, {
      x0: 1823,
      y0: 111,
      x1: 1843,
      y1: 131,
    });
    fill100 = countColor(ccDarkShot, 139, 139, 255, 10, {
      x0: 1805,
      y0: 118,
      x1: 1822,
      y1: 124,
    });
  } catch {}
  check(
    "control center: panel flips back to dark (#1f2937)",
    ccDarkPx > 40000,
    `dark=${ccDarkPx}`,
  );
  check(
    "control center: volume knob sits at the right end at the default 100 (#fafafa)",
    knob100 > 150,
    `knob=${knob100}`,
  );
  check(
    "control center: volume fill reaches the track end at the default 100 (#8b8bff)",
    fill100 > 30,
    `fill=${fill100}`,
  );
  // Volume: a tap at 1802 on the slider row (y 121) sets 80. 100 is
  // statusd's default, so the tap moves the value (tapping 100
  // would be a value no-op and statusd (correctly) would broadcast
  // nothing for an unchanged value). The commit is two writes —
  // `sevyn volume set 80` to statusd and MIXERVOLUME 80 to audiod —
  // and the check asserts both land.
  const volBefore = logLines(b4.logPath).length;
  await pointerDrag(b4.qmp, 1920, 1080, 1802, 121, 1802, 121);
  const volTap = await waitForLog(
    b4.logPath,
    /POINTER nodeId \d+ inst Pressable onPress true testID cc-volume-slider/,
    30000,
  );
  check(
    "control center: tapping the volume slider fires (onPress cc-volume-slider)",
    !!volTap,
  );
  const volWrite = await waitForLog(b4.logPath, /STATUSD broadcast volume 80/, 30000);
  check(
    "control center: volume tap writes statusd (STATUSD broadcast volume 80)",
    !!volWrite,
  );
  // (b) The same tap commits MIXERVOLUME 80 to audiod: audiod logs
  // the hardware Master set. Scoped to lines after the tap, so a
  // stale line can never false-positive (nothing else sets 80).
  const mixer80 = await waitForLog(
    b4.logPath,
    /AUDIOD mixer: 'Master' volume set to 80%/,
    30000,
    volBefore,
  );
  check(
    "control center: volume tap drives the hardware Master (AUDIOD mixer 'Master' 80%)",
    !!mixer80,
  );
  // The slider follows the tap visually: the knob moves to 80
  // (centre 1802,121 — 20x20 box 1792..1812 x 111..131).
  await sleep(1000);
  let knob80 = 0;
  try {
    const volShot = await shot(b4.qmp, join(OUT, "m9-shot-control-center-volume-80.ppm"));
    knob80 = countColor(volShot, 250, 250, 250, 10, {
      x0: 1792,
      y0: 111,
      x1: 1812,
      y1: 131,
    });
  } catch {}
  check(
    "control center: volume knob moves to 80 after the tap (#fafafa)",
    knob80 > 150,
    `knob=${knob80}`,
  );
  // Dismiss: Esc closes the panel.
  await pointerDrag(b4.qmp, 1920, 1080, 1890, 16, 1890, 16);
  const ccClose = await waitForLog(
    b4.logPath,
    /POINTER nodeId \d+ inst Pressable onPress true testID tray-control-center/,
    30000,
  );
  check(
    "control center: tapping the icon again closes the panel (onPress tray-control-center)",
    !!ccClose,
  );
  await sleep(1000);
  let ccGonePx = 0;
  try {
    const ccGoneShot = await shot(b4.qmp, join(OUT, "m9-shot-control-center-closed.ppm"));
    ccGonePx = countColor(ccGoneShot, 31, 41, 55, 10, {
      x0: 1584,
      y0: 40,
      x1: 1904,
      y1: 318,
    });
  } catch {}
  check(
    "control center: panel is gone after the second icon tap",
    ccGonePx < 5000,
    `panel=${ccGonePx}`,
  );
  closeBoot(b4);

  // --- UEFI boots: the ESP-sync installer proof (M9) ---
  // The test feed (m9-test-2, marker initramfs) is served from the
  // host; the update URL is written into the data partition's
  // update-config.json before the first UEFI boot. The plain UEFI
  // boot proof (shim + GRUB + kernel, data by label, DHCP, shell)
  // is folded into the apply boot — it boots the same unmodified
  // kernel from the same ESP, so a separate plain boot would prove
  // nothing new.
  if (ANCHOR_MODE) {
    // Anchor mode: no feed the harness can sign will verify, so the
    // positive flow (apply + ESP sync + post-apply + fallback +
    // post-restore) is unprovable here — it is proven later by the
    // real nightly feed + an in-place update on hardware. What this
    // mode proves instead: the image trusts exactly the committed
    // anchor, the image refuses a feed signed by an untrusted
    // throwaway key, and nothing changes.
    const { anchor, error } = readAnchor();
    check(
      "anchor: committed anchor is well-formed (non-empty keys, Ed25519 JWKs)",
      !error,
      error || `keyIds: ${anchor.keys.map((k) => k.keyId).join(", ")}`,
    );
    if (error) finish(false);
    await execAsync("node", [
      GEN_KEY,
      "--key-id",
      "throwaway",
      "--out",
      THROWAWAY_KEY_FILE,
    ]);
    signKeyFile = THROWAWAY_KEY_FILE;
    check(
      "anchor: throwaway signing key generated (harness-only)",
      existsSync(THROWAWAY_KEY_FILE),
    );
    let stagedMatches = false;
    let stagedDetail = "";
    try {
      stagedMatches = await stagedAnchorEqualsCommitted();
      stagedDetail = stagedMatches
        ? `keyIds: ${anchor.keys.map((k) => k.keyId).join(", ")}`
        : "staged anchor differs from the committed anchor";
    } catch (e) {
      stagedDetail = `could not extract staged anchor: ${e.message}`;
    }
    check(
      "anchor: staged anchor in image equals committed anchor",
      stagedMatches,
      stagedDetail,
    );
    if (!stagedMatches) finish(false);

    const feed = await buildTestFeed();
    const configPath = join(OUT, "m9-update-config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ channel: "nightly", url: feed.url }, null, 2) + "\n",
    );
    await dataWrite(configPath, "/update-config.json");
    check("esp: test feed URL written to the data partition", true);

    // Boot 2 (anchor mode): the UEFI boot proofs still hold, and
    // the APPLY of the throwaway-signed feed must be refused.
    const u = await boot("esp-apply", "uefi");
    await connectSockets(u);
    const uReady = await waitForLog(u.logPath, /SEVYNOS_M5_READY/, 600000);
    check("esp-apply: SEVYNOS_M5_READY (shim + GRUB + kernel verified)", !!uReady);
    check(
      "esp-apply: boot under Secure Boot OVMF (the whole chain verified)",
      !!uReady,
      "a bad shim/GRUB/kernel signature would have refused to boot",
    );
    const uData = await waitForLog(
      u.logPath,
      /M7 init: data disk mounted \(\/dev\/disk\/by-label\/SEVYN_DATA\)/,
      60000,
    );
    check("esp-apply: NVMe data partition mounts by label", !!uData);
    const uDhcp = await waitForLog(
      u.logPath,
      /M7 init: DHCP lease on eth0 \(10\.0\.2\.15\)/,
      60000,
    );
    check("esp-apply: DHCP lease on eth0 with address 10.0.2.15", !!uDhcp);
    const uUpdReady = await waitForLog(u.logPath, /UPDATE ready/, 60000);
    check("esp-apply: update daemon ready", !!uUpdReady);
    const beforeApply = logLines(u.logPath).length;
    u.upd.write("APPLY\n");
    const refused = await waitForLog(
      u.logPath,
      /UPDATE APPLY FAIL the feed carries no signature from a trusted key/,
      300000,
      beforeApply,
    );
    check(
      "negative: feed signed by an untrusted throwaway key is refused",
      !!refused,
      refused || "",
    );
    // The refusal must not have applied anything: the ESP still holds
    // the original kernel + initramfs, and the slot state is still A.
    u.ctl.write("POWEROFF\n");
    const uExited = await waitExit(u, 30000);
    check("esp-apply: guest powers off on request", uExited);
    closeBoot(u);
    const espKern = join(OUT, "m9-esp-vmlinuz");
    const espInit = join(OUT, "m9-esp-initramfs.cpio.gz");
    await espRead("/vmlinuz", espKern);
    await espRead("/initramfs.cpio.gz", espInit);
    check(
      "negative: refused APPLY left ESP /vmlinuz unchanged",
      sha256File(espKern) === feed.origKernHash,
    );
    check(
      "negative: refused APPLY left ESP /initramfs.cpio.gz unchanged",
      sha256File(espInit) === feed.origInitHash,
    );
    const stateAfter = JSON.parse(await dataRead("/slot-state.json"));
    check(
      "negative: refused APPLY left slot state on A",
      stateAfter.active === "A" &&
        stateAfter.good === "A" &&
        stateAfter.version === versionV1,
      JSON.stringify(stateAfter),
    );
    feed.server.close();
    finish(
      checks.every((c) => c.ok),
      {
        duration_s: Number(((Date.now() - t0) / 1000).toFixed(1)),
      },
    );
    return;
  }

  const feed = await buildTestFeed();
  const configPath = join(OUT, "m9-update-config.json");
  writeFileSync(
    configPath,
    JSON.stringify({ channel: "nightly", url: feed.url }, null, 2) + "\n",
  );
  await dataWrite(configPath, "/update-config.json");
  check("esp: test feed URL written to the data partition", true);

  // Boot 2: ESP-sync apply.
  const u = await boot("esp-apply", "uefi");
  await connectSockets(u);
  const uReady = await waitForLog(u.logPath, /SEVYNOS_M5_READY/, 600000);
  check("esp-apply: SEVYNOS_M5_READY (shim + GRUB + kernel verified)", !!uReady);
  check(
    "esp-apply: boot under Secure Boot OVMF (the whole chain verified)",
    !!uReady,
    "a bad shim/GRUB/kernel signature would have refused to boot",
  );
  const uData = await waitForLog(
    u.logPath,
    /M7 init: data disk mounted \(\/dev\/disk\/by-label\/SEVYN_DATA\)/,
    60000,
  );
  check("esp-apply: NVMe data partition mounts by label", !!uData);
  const uDhcp = await waitForLog(
    u.logPath,
    /M7 init: DHCP lease on eth0 \(10\.0\.2\.15\)/,
    60000,
  );
  check("esp-apply: DHCP lease on eth0 with address 10.0.2.15", !!uDhcp);
  const uUpdReady = await waitForLog(u.logPath, /UPDATE ready/, 60000);
  check("esp-apply: update daemon ready", !!uUpdReady);
  // Drive APPLY over the updater control serial (ttyS3, the upd
  // socket). The daemon fetches the test feed from the host,
  // verifies it, installs slot B, syncs the ESP, and ends
  // restart-pending (deferred reboot, update UI PR1); RESTART then
  // reboots — the VM exits on reboot -f (QEMU -no-reboot).
  const beforeApply = logLines(u.logPath).length;
  u.upd.write("APPLY\n");
  const applied = await waitForLog(
    u.logPath,
    /UPDATE APPLIED m9-test-2 slot=B/,
    300000,
    beforeApply,
  );
  check("esp-apply: UPDATE APPLIED m9-test-2 slot=B", !!applied);
  const uPending = await waitForLog(
    u.logPath,
    /UPDATE RESTART PENDING m9-test-2 slot=B/,
    60000,
    beforeApply,
  );
  check("esp-apply: restart-pending after APPLY", !!uPending);
  u.upd.write("RESTART\n");
  const uRebooted = await waitExit(u, 60000);
  check("esp-apply: guest reboots into the new slot", uRebooted);
  closeBoot(u);
  // Host-side proof of the ESP sync (before any further boot):
  const espKern = join(OUT, "m9-esp-vmlinuz");
  const espInit = join(OUT, "m9-esp-initramfs.cpio.gz");
  const espKernPrev = join(OUT, "m9-esp-vmlinuz.prev");
  const espInitPrev = join(OUT, "m9-esp-initramfs.prev.cpio.gz");
  const espGrub = join(OUT, "m9-esp-grub.cfg");
  await espRead("/vmlinuz", espKern);
  await espRead("/initramfs.cpio.gz", espInit);
  await espRead("/vmlinuz.prev", espKernPrev);
  await espRead("/initramfs.prev.cpio.gz", espInitPrev);
  await espRead("/EFI/ubuntu/grub.cfg", espGrub);
  check(
    "esp-apply: ESP /vmlinuz is the new kernel",
    sha256File(espKern) === feed.kernHash,
  );
  check(
    "esp-apply: ESP /initramfs.cpio.gz is the marker initramfs",
    sha256File(espInit) === feed.initHash,
  );
  check(
    "esp-apply: ESP /vmlinuz.prev preserves the old kernel",
    sha256File(espKernPrev) === feed.origKernHash,
  );
  check(
    "esp-apply: ESP /initramfs.prev.cpio.gz preserves the old initramfs",
    sha256File(espInitPrev) === feed.origInitHash,
  );
  const grubAfter = readFileSync(espGrub, "utf8");
  check(
    "esp-apply: grub.cfg default boots the new slot",
    grubAfter.includes("linux /vmlinuz console=tty0 console=ttyS0 sevyn.slot=B"),
    grubAfter.slice(0, 200),
  );
  check(
    "esp-apply: grub.cfg previous boots the good slot from .prev",
    grubAfter.includes("linux /vmlinuz.prev console=tty0 console=ttyS0 sevyn.slot=A") &&
      grubAfter.includes("initrd /initramfs.prev.cpio.gz"),
  );
  const stateAfter = JSON.parse(await dataRead("/slot-state.json"));
  check(
    "esp-apply: slot state flipped to B (good stays A)",
    stateAfter.active === "B" &&
      stateAfter.good === "A" &&
      stateAfter.version === "m9-test-2",
    JSON.stringify(stateAfter),
  );

  // Boot 3: post-apply — the NEW initramfs boots, the marker reads
  // back, the new slot marks itself good. The marker and the boot
  // slot are read from the serial log, not the Terminal: init prints
  // /m9-esp-marker (when present) and "M4 init: boot slot=B" during
  // boot, while `files cat` output renders to the Terminal window and
  // never reaches the serial log (run11).
  const u2 = await boot("esp-boot", "uefi");
  await connectSockets(u2);
  const u2Ready = await waitForLog(u2.logPath, /SEVYNOS_M5_READY/, 600000);
  check("esp-boot: SEVYNOS_M5_READY on the new slot", !!u2Ready);
  const u2Good = await waitForLog(u2.logPath, /UPDATE SLOT GOOD B/, 120000);
  check("esp-boot: new slot B marked good", !!u2Good);
  const marker = await waitForLog(u2.logPath, /M9-ESP-TEST-2/, 60000, 0);
  check("esp-boot: marker file reads back (the NEW initramfs booted)", !!marker);
  const stateLine = await waitForLog(u2.logPath, /M4 init: boot slot=B/, 60000, 0);
  check("esp-boot: slot state on the booted system is active B", !!stateLine);
  const u2Term = await appdCmd(u2, "LAUNCH terminal", /APPD LAUNCH OK terminal/);
  check("esp-boot: terminal launches", !!u2Term);
  u2.ctl.write("POWEROFF\n");
  const u2Exited = await waitExit(u2, 30000);
  check("esp-boot: guest powers off on request", u2Exited);
  closeBoot(u2);

  // Boot 4: fallback — tamper the state (attempts=2, active=B,
  // good=A) and boot. The daemon restores the ESP from A, flips
  // active back, and reboots; the VM exits. (grub.cfg already
  // defaults to slot B from the apply, so only the state needs
  // tampering.)
  const fbState = join(OUT, "m9-fallback-state.json");
  writeFileSync(
    fbState,
    JSON.stringify(
      { active: "B", good: "A", attempts: 2, version: "m9-test-2" },
      null,
      2,
    ) + "\n",
  );
  await dataWrite(fbState, "/slot-state.json");
  // Confirm the tamper persisted to the image before booting: a
  // silent dataWrite no-op would otherwise surface only as a fallback
  // that never triggers (run12).
  const fbStateBack = JSON.parse(await dataRead("/slot-state.json"));
  check(
    "esp-fallback: tampered state (attempts=2, good=A) persisted to disk",
    fbStateBack.active === "B" &&
      fbStateBack.good === "A" &&
      fbStateBack.attempts === 2 &&
      fbStateBack.version === "m9-test-2",
    JSON.stringify(fbStateBack),
  );
  const u3 = await boot("esp-fallback", "uefi");
  await connectSockets(u3);
  const restored = await waitForLog(
    u3.logPath,
    /UPDATE ESP restored from slot A/,
    300000,
  );
  check("esp-fallback: daemon restores the ESP from good slot A", !!restored);
  const u3Rebooted = await waitExit(u3, 60000);
  check("esp-fallback: guest reboots after the restore", u3Rebooted);
  closeBoot(u3);
  const espKernFb = join(OUT, "m9-esp-fb-vmlinuz");
  const espInitFb = join(OUT, "m9-esp-fb-initramfs.cpio.gz");
  await espRead("/vmlinuz", espKernFb);
  await espRead("/initramfs.cpio.gz", espInitFb);
  check(
    "esp-fallback: ESP /vmlinuz restored to the good kernel",
    sha256File(espKernFb) === feed.origKernHash,
  );
  check(
    "esp-fallback: ESP /initramfs.cpio.gz restored to the good initramfs",
    sha256File(espInitFb) === feed.origInitHash,
  );
  const stateFb = JSON.parse(await dataRead("/slot-state.json"));
  check(
    "esp-fallback: slot state flipped back to A (attempts 0)",
    stateFb.active === "A" && stateFb.good === "A" && stateFb.attempts === 0,
    JSON.stringify(stateFb),
  );

  // Boot 5: post-restore — the restored system boots clean.
  const u4 = await boot("esp-restored", "uefi");
  await connectSockets(u4);
  const u4Ready = await waitForLog(u4.logPath, /SEVYNOS_M5_READY/, 600000);
  check("esp-restored: SEVYNOS_M5_READY on the restored slot A", !!u4Ready);
  const u4Good = await waitForLog(u4.logPath, /UPDATE SLOT GOOD A/, 120000);
  check("esp-restored: slot A marked good again", !!u4Good);
  u4.ctl.write("POWEROFF\n");
  const u4Exited = await waitExit(u4, 30000);
  check("esp-restored: guest powers off on request", u4Exited);
  closeBoot(u4);
  feed.server.close();
  finish(
    checks.every((c) => c.ok),
    {
      duration_s: Number(((Date.now() - t0) / 1000).toFixed(1)),
    },
  );
}

function finish(ok, extra = {}) {
  finished = true;
  const result = {
    pass: ok,
    duration_s: Number(((Date.now() - started) / 1000).toFixed(1)),
    checks,
    ...extra,
  };
  writeFileSync(join(OUT, "m9-check.json"), JSON.stringify(result, null, 2));
  console.log(ok ? "M9 CHECK PASSED" : "M9 CHECK FAILED");
  // Stop the guest: an early finish() must not leave QEMU holding
  // the data disk's write lock for the next run.
  try {
    if (currentBoot) closeBoot(currentBoot);
  } catch {}
  // Snapshot this run's serial logs before exiting: the next check
  // run's boot() archives them, but a snapshot at the end is the
  // primary evidence for this run.
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    for (const src of [
      join(OUT, "m9-boot-main.log"),
      join(OUT, "m9-uefi-boot-uefi.log"),
    ]) {
      if (existsSync(src) && statSync(src).size > 0) {
        const base = src
          .split("/")
          .pop()
          .replace(/\.log$/, "");
        copyFileSync(src, join(OUT, `${base}-${stamp}.log`));
      }
    }
  } catch {}
  process.exit(ok ? 0 : 1);
}

// A silent exit must never read as a pass: if the event loop
// empties without finish() — a promise that never settled, e.g. a
// QMP write to a socket that closed mid-drag — fail loudly instead
// of exiting 0 with no verdict (the bisect false green, run
// 46166095132: job `success` with no m9-check.json). finish() and
// the main().catch handler both process.exit(), which never
// triggers beforeExit, so this only fires on the silent path.
process.on("beforeExit", () => {
  if (finished) return;
  console.error("M9 check exited without a verdict (finish() never ran)");
  try {
    if (currentBoot) closeBoot(currentBoot);
  } catch {}
  try {
    writeFileSync(
      join(OUT, "m9-check.json"),
      JSON.stringify(
        {
          pass: false,
          duration_s: Number(((Date.now() - started) / 1000).toFixed(1)),
          checks,
          error: "no verdict: harness exited without finish()",
        },
        null,
        2,
      ),
    );
  } catch {}
  process.exit(1);
});

main().catch((e) => {
  console.error("M9 check crashed:", e);
  try {
    if (currentBoot) closeBoot(currentBoot);
  } catch {}
  const result = {
    pass: false,
    duration_s: Number(((Date.now() - started) / 1000).toFixed(1)),
    checks,
    error: String(e),
  };
  try {
    writeFileSync(join(OUT, "m9-check.json"), JSON.stringify(result, null, 2));
  } catch {}
  process.exit(1);
});
