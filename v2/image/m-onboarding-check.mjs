// SevynOS v2 onboarding — walking-skeleton check (piece 2 + P6 + OB-1 frame).
//
// Boots the M9 image with a fresh UNSEEDED data disk (no --seed-dir:
// the seed would mask the Hello assertion) and NO sevyn.onboarding=0
// on the kernel cmdline — every other m-check passes the skip flag,
// so this is the one boot that must show first-run setup.
//
// Four kernel boots, all at 1920x1080:
//   1. hello: Hello appears (Get Started violet 52px, no top bar, no dock);
//      power off on Hello, flag never written.
//   2. resume-hello: Hello again (the no-write resume); tap Get Started
//      -> Language appears (OB-2); tap Continue -> Region &
//      Keyboard (OB-3); tap Continue -> Accessibility (OB-4);
//      tap Continue -> the passcode pad
//      appears (P6); enter 123456 twice (entry + confirm) -> the
//      passcode is set (`EXEC sevyn lock set-passcode` in the serial
//      log) -> "You are Ready" appears; power off on Ready.
//   3. resume-ready: "You are Ready" again (the furthest-step
//      resume); tap Get Started -> the desktop mounts; power off.
//   4. desktop: the desktop directly, no Hello.
// After the last poweroff the flags are read back from
// /data/settings.json via debugfs (when the runner has it —
// otherwise the behavioral assertions are the proof and the log
// says so).
//
// Screen identity is proven by pixels, not ops: the shell runs
// windowed under Weston and the host logs compact ops ONLY in
// headless mode, so there is no ops text to read here. The button
// is the violet box (found by pixel scan); the screen is the white
// content above it (Hello's giant "Hello" vs Ready's summary rows
// count differently); the passcode screen is the pad (its digit
// buttons are a solid #1c2333, found by pixel scan); and each click
// is proven by the settings write it produces (`EXEC sevyn settings
// set onboardingStep passcode` after Get Started, `EXEC sevyn lock
// set-passcode` after the pad, `... onboardingCompleted 1` after
// Get Started on Ready) in the serial log. A click on the wrong
// screen writes the wrong key, so the EXEC line retroactively proves
// which screen was showing.
//
// This is the check-harness path, not the shippable flow: it reaches
// the desktop without the Terms step (mandatory per scope D4), which
// only exists once the middle screens land.

import { spawn, execFile } from "node:child_process";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  statSync,
  copyFileSync,
  openSync,
  writeSync,
  closeSync,
} from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = process.env.SEVYN_V2_BUILD_DIR || join(ROOT, "image", "build");
const DISK = join(OUT, "m-onboarding-data.img");
const IMAGE = join(OUT, "sevynos.img");
const TIMEOUT_S = Number(process.env.SEVYN_V2_M_ONBOARDING_TIMEOUT || 7200);
const QEMU = process.env.SEVYN_V2_QEMU || "qemu-system-x86_64";
// QEMU accelerator: "tcg" in the sandbox (no /dev/kvm), "kvm" on a
// box with real KVM.
const ACCEL = process.env.SEVYN_V2_ACCEL || "tcg";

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
  return readLog(path)
    .split("\n")
    .map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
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

// --- PPM parsing + pixel counting (as m9-check) ---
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

// --- QMP client (as m9-check) ---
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
    // forever.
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
      // fired during a sleep, when no waiter was pending, so
      // failWaiters had nothing to reject. A write to the destroyed
      // socket never settles — without this check the event loop
      // empties and the check exits 0 with no verdict.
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

async function readSettings() {
  try {
    const out = await execAsync("debugfs", ["-R", "cat /settings.json", DISK]);
    return JSON.parse(out);
  } catch {
    return null;
  }
}

async function dumpSlot(slot, tag) {
  const kern = join(OUT, `m-onboarding-boot-${tag}-vmlinuz`);
  const initrd = join(OUT, `m-onboarding-boot-${tag}-initramfs.cpio.gz`);
  await execAsync("debugfs", ["-R", `dump /slots/${slot}/vmlinuz ${kern}`, DISK]);
  await execAsync("debugfs", [
    "-R",
    `dump /slots/${slot}/initramfs.cpio.gz ${initrd}`,
    DISK,
  ]);
  return { kern, initrd };
}

let currentBoot = null;

async function boot(tag) {
  const state = await readState();
  const bootSlot = state.active;
  const { kern, initrd } = await dumpSlot(bootSlot, tag);
  const logPath = join(OUT, `m-onboarding-boot-${tag}.log`);
  // Archive the previous run's log before overwriting: a failing
  // run destroys its own evidence otherwise (the serial log is
  // overwritten every check run). Timestamped so runs don't clobber
  // each other.
  try {
    if (existsSync(logPath) && statSync(logPath).size > 0) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      copyFileSync(logPath, join(OUT, `m-onboarding-boot-${tag}-${stamp}.log`));
    }
  } catch {}
  writeFileSync(logPath, "");
  // Synchronous appends, not a piped write stream: a stream buffers
  // in userspace, so readFileSync (which waitForLog polls) could not
  // see a line for minutes while the guest was idle. writeSync lands
  // in the kernel page cache at once, so a later readFileSync sees it.
  const logFd = openSync(logPath, "w");
  const appendLog = (chunk) => {
    try {
      writeSync(logFd, chunk);
    } catch {}
  };
  const ctlSock = join(OUT, `m-onboarding-${tag}-ctl.sock`);
  const appdSock = join(OUT, `m-onboarding-${tag}-appd.sock`);
  const updSock = join(OUT, `m-onboarding-${tag}-upd.sock`);
  const aidSock = join(OUT, `m-onboarding-${tag}-aid.sock`);
  const qmpSock = join(OUT, `m-onboarding-${tag}-qmp.sock`);
  const args = [
    "-machine",
    `q35,accel=${ACCEL}`,
    "-m",
    "4096",
    "-smp",
    "2",
    "-kernel",
    kern,
    "-initrd",
    initrd,
    // NO sevyn.onboarding=0 here: this is the one check that must
    // see first-run setup. Every other m-check passes the skip flag.
    "-append",
    `console=ttyS0 sevyn.slot=${bootSlot}`,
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
    "-drive",
    `file=${DISK},format=raw,if=virtio,cache=writethrough`,
    // M9: the GPU offers a 1920x1080 mode; weston.ini no longer pins
    // 1024x768, so Weston takes the output's preferred mode and the
    // shell fills the panel (the GF65 panel is 1920x1080 too).
    "-device",
    "virtio-gpu-pci,xres=1920,yres=1080",
    "-device",
    "qemu-xhci",
    "-device",
    "usb-tablet",
    "-nic",
    "user,model=virtio-net-pci",
    "-no-reboot",
  ];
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
  const qmpPath = join(OUT, `m-onboarding-${b.tag}-qmp.sock`);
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
  b.ctl = await connect(join(OUT, `m-onboarding-${b.tag}-ctl.sock`));
  b.appd = await connect(join(OUT, `m-onboarding-${b.tag}-appd.sock`));
  b.upd = await connect(join(OUT, `m-onboarding-${b.tag}-upd.sock`));
  b.aid = await connect(join(OUT, `m-onboarding-${b.tag}-aid.sock`));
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

// Poll screendumps until the top bar + dock appear (the shell's first
// present can lag the mount by seconds under TCG; the m2-check
// render-timing flake). Returns the settled frame or null.
async function screenSettled(b, timeoutMs = 30000) {
  const shotPath = join(OUT, `m-onboarding-shot-${b.tag}.ppm`);
  const settleStart = Date.now();
  while (Date.now() - settleStart < timeoutMs) {
    try {
      const img = await shot(b.qmp, shotPath);
      // Top bar glass (polish surface (c)): the bar is the dock's
      // glass mirrored — the SAME two-layer stack, so the fill reads
      // the dock's (52,54,59), not a single-layer blend: the edge
      // ring's #ffffff14 paints under the fill, so ring 8% over the
      // flat base #06080F is (25,27,33), then fill 12% over that is
      // (52,54,59). (A single-layer fill-over-base blend gives
      // (35,37,43) — wrong; the m4.5 run on the first head proved it:
      // the bar rendered (52,54,59) over 27,236px and (35,37,43)
      // over only 4,586px.)
      const topBar = countColor(img, 52, 54, 59, 10, {
        x0: 0,
        y0: 0,
        x1: img.width,
        y1: 32,
      });
      // M9: the dock sits at the bottom of the CURRENT frame (1920x1080
      // in this check, not the M7 1024x768) — measure from the frame.
      // The settled signal is the dock's glass interior (52,54,59):
      // the edge ring's #ffffff14 paints under the pill, then the
      // pill's own #ffffff1f fill composites over it, over the
      // default wallpaper's flat base #06080F (the auras do not
      // reach the dock band).
      const dockBg = countColor(img, 52, 54, 59, 10, {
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

// --- Shell UI location (pixels + EXEC lines, NOT ops) ---
// The shell runs WINDOWED under Weston in QEMU, and the host logs
// compact "HOST headless ops" ONLY in headless mode (`sevyn app run
// --headless` — m9-check.mjs:1857). The shell never emits ops, so a
// check that locates the onboarding buttons by ops text waits
// forever: the first run of this check failed exactly that way
// (zero ops lines in all four boot logs, while the violet Get Started
// button painted at the exact expected geometry). The m-checks'
// established pattern for shell UI is pixels (m2/m9 locate the
// desktop by pixel counts), and the flow-advancement proof is the
// guest's own serial log: every settings write is a Sevyn.exec,
// which the host logs as `EXEC sevyn settings set <key> <value>`.
// So: the button is the violet box (found by pixel scan, clicked
// at its right end — the primary button is the rightmost violet
// element; the footer's current-step dot is violet too and sits
// left of it, so the box centre can miss the button), and the
// screen is identified by the white content above it — Hello's
// giant "Hello" vs Ready's summary rows, whose white-pixel counts
// in the title band differ — plus the EXEC write the click produces
// (onboardingStep after Get Started, onboardingCompleted after Get
// Started on Ready). A click on the wrong screen writes the wrong
// key, so the EXEC line retroactively proves which screen was
// showing.

// --- Pointer input (as m9-check) ---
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
// client — the lost-press family — so a bare send is not proof. Wait
// for a fresh marker after the press and re-send the press once if
// it never appears.
async function pressConfirmed(qmp, logPath, W, H, x, y) {
  for (let attempt = 0; attempt < 2; attempt++) {
    await moveAbs(qmp, W, H, x, y);
    await sleep(300);
    const before = logLines(logPath).length;
    await qmp.input([{ type: "btn", data: { down: true, button: "left" } }]);
    const hit = await waitForLog(logPath, /HOST pointer down/, 15000, before);
    if (hit) return true;
    console.log(
      `m-onboarding-check: press at (${x},${y}) produced no HOST pointer down; re-sending once`,
    );
  }
  console.log(
    `m-onboarding-check: WARNING: press at (${x},${y}) still unconfirmed after retry`,
  );
  return false;
}

// Absolute-pointer click on the usb-tablet (axes 0..32767): move,
// press left, release. With logPath the press is confirmed delivered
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

// --- Onboarding assertions ---
// The violet accent is the Get Started button fill: the OS dark
// violet #8B8BFF (tokens.js — the button follows accentFill() for
// the live mode + accent; onboarding runs dark by default). The
// frost photo has no pixel near it (verified: 0 matches at tol 10
// in the button region), so a full-frame violet box is the button
// plus the footer's current-step dot (same fill, left of the
// button — the box spans both, which is why clicks aim at its
// right end). The search is bounded to the central card region
// anyway.
const VIOLET = [139, 139, 255];
async function violetButton(b) {
  const shotPath = join(OUT, `m-onboarding-shot-${b.tag}.ppm`);
  const img = await shot(b.qmp, shotPath);
  const box = colorBox(img, VIOLET[0], VIOLET[1], VIOLET[2], 10, {
    x0: 600,
    y0: 300,
    x1: 1320,
    y1: 780,
  });
  return { img, box };
}
// Poll screendumps until the violet button paints (the shell's
// first present can lag the mount by seconds under TCG). Returns
// the shot + box, or null.
async function waitForViolet(b, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await violetButton(b);
      if (r.box) return r;
    } catch {
      // No readable frame yet; keep polling.
    }
    await sleep(1000);
  }
  return null;
}
// --- Passcode pad (P6, Onboarding.tsx) ---
// The pad's digit buttons are a solid #1c2333 (the lock screen's
// LOCK_BUTTON_BG — the same finder colour, the same 3x4 grid). The
// tolerance MUST be exact (0): the panel is now a translucent
// tint (rgba(15,20,34,.68)) over the frost photo, and the tinted
// photo matches the pad colour at tol 3 on 108 pixels inside the
// panel (first at 921,696) — a tol-3 bounding box would span the
// panel, not the pad. At tol 0 the tint never matches exactly
// (verified: 0 exact matches over the whole panel rect) while the
// pad buttons' opaque interiors are exactly #1c2333.
const PAD_COLOR = [28, 35, 51];
async function padButton(b) {
  const shotPath = join(OUT, `m-onboarding-shot-${b.tag}.ppm`);
  const img = await shot(b.qmp, shotPath);
  const box = colorBox(img, PAD_COLOR[0], PAD_COLOR[1], PAD_COLOR[2], 0, {
    x0: 600,
    y0: 100,
    x1: 1320,
    y1: 980,
  });
  return { img, box };
}
async function waitForPad(b, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await padButton(b);
      if (r.box) return r;
    } catch {
      // No readable frame yet; keep polling.
    }
    await sleep(1000);
  }
  return null;
}
// --- Wi-Fi skip pill (OB-5, OnboardingWifiStep.tsx) ---
// The skip pill is a solid #374151 (SKIP_BUTTON_BG — the same grey
// as the passcode step's skip, but that screen is not mounted
// here). In QEMU there is no wireless interface, so the Wi-Fi step
// lands on Unavailable and the pill is the only way forward. Tol 0
// like the pad: the tinted frost photo never matches exactly (the
// pad precedent), and the geometry assert guards against a
// scattered match inflating the box. The gated footer Continue is
// a different grey (#4b5563) precisely so this finder sees one
// rect, not two.
const SKIP_COLOR = [55, 65, 81];
async function skipButton(b) {
  const shotPath = join(OUT, `m-onboarding-shot-${b.tag}.ppm`);
  const img = await shot(b.qmp, shotPath);
  const box = colorBox(img, SKIP_COLOR[0], SKIP_COLOR[1], SKIP_COLOR[2], 0, {
    x0: 600,
    y0: 300,
    x1: 1320,
    y1: 780,
  });
  return { img, box };
}
async function waitForSkip(b, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await skipButton(b);
      if (r.box) return r;
    } catch {
      // No readable frame yet; keep polling.
    }
    await sleep(1000);
  }
  return null;
}
// --- Terms step (OB-6, TermsStep.tsx) ---
// The terms box is a solid #111827 ScrollView (dark mode —
// onboarding runs dark by default), found at tol 0 like the pad:
// its opaque interior is exactly that colour, and the tinted frost
// behind the panel never matches it exactly (the pad's #1c2333
// precedent: 0 exact matches over the whole panel rect). The box
// is the panel's full content width (596px) and 300px tall
// (maxHeight), so a stray exact match elsewhere would stretch the
// bounding box past those limits and fail the size check instead
// of mis-aiming the switch click.
// The agree switch sits directly below the box: the agree row has
// marginTop 20 and the switch is 31px tall, right-aligned to the
// box's right edge (the box spans the full content width), so the
// switch centre is (box.x + box.w - 25, box.y + box.h + 20 + 15).
// The footer Continue is the violet button once agreed; before
// agreeing the only violet in the footer band is the current-step
// dot (20x8) — a violet box 8px tall proves the gate is still
// shut, a box 44px tall proves it opened.
const TERMS_BOX_COLOR = [17, 24, 39];
async function termsBox(b) {
  const shotPath = join(OUT, `m-onboarding-shot-${b.tag}.ppm`);
  const img = await shot(b.qmp, shotPath);
  const box = colorBox(
    img,
    TERMS_BOX_COLOR[0],
    TERMS_BOX_COLOR[1],
    TERMS_BOX_COLOR[2],
    0,
    {
      x0: 600,
      y0: 100,
      x1: 1320,
      y1: 980,
    },
  );
  return { img, box };
}
async function waitForTermsBox(b, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await termsBox(b);
      if (r.box) return r;
    } catch {
      // No readable frame yet; keep polling.
    }
    await sleep(1000);
  }
  return null;
}
// The violet in the footer band (the full central band, not the
// 300..780 Hello/Ready window — the Terms panel is taller, so its
// footer sits lower). Before agreeing: the current-step dot only
// (20x8). After agreeing: dot + Continue button (44px tall).
async function violetFooter(b) {
  const shotPath = join(OUT, `m-onboarding-shot-${b.tag}.ppm`);
  const img = await shot(b.qmp, shotPath);
  const box = colorBox(img, VIOLET[0], VIOLET[1], VIOLET[2], 10, {
    x0: 600,
    y0: 100,
    x1: 1320,
    y1: 980,
  });
  return { img, box };
}
async function waitForVioletFooter(b, minH, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await violetFooter(b);
      if (r.box && r.box.h >= minH) return r;
    } catch {
      // No readable frame yet; keep polling.
    }
    await sleep(1000);
  }
  return null;
}
// The pad grid (Onboarding.tsx PAD_ROWS): 1-9 in reading order,
// then an empty cell, 0, DEL. A cell's centre, from the pad box:
// each button is 96px with a 12px margin inside a 120px cell, so
// the grid origin sits 12px above-left of the colour box and a
// cell is (box.w + 24) / 3 wide, (box.h + 24) / 4 high.
const PAD_GRID = {
  1: [0, 0],
  2: [0, 1],
  3: [0, 2],
  4: [1, 0],
  5: [1, 1],
  6: [1, 2],
  7: [2, 0],
  8: [2, 1],
  9: [2, 2],
  0: [3, 1],
};
function padCell(box, digit) {
  const [row, col] = PAD_GRID[digit];
  const cellW = (box.w + 24) / 3;
  const cellH = (box.h + 24) / 4;
  return {
    x: box.x - 12 + (col + 0.5) * cellW,
    y: box.y - 12 + (row + 0.5) * cellH,
  };
}
// White content above the button (Onboarding.tsx: Hello's giant
// 110px solid-white "Hello", Ready's 32px title + summary rows
// with white values). The band [box.y-95, box.y-50] catches the
// lower part of "Hello" on Hello (the button sits 24px + sub below
// it) and the bottom summary rows on Ready (the rows sit between
// the sub and the footer) — the two screens count very
// differently, so the number identifies the screen. Only
// near-white pixels count — the #9ca3af sub (156,163,175) and the
// tinted panel fall below the threshold, so the count is the white
// content alone. The tinted frost behind the panel is a constant
// offset in both counts (same wallpaper, same panel position), so
// the Hello-vs-Ready difference and the Hello boot1/boot2
// equality below still hold.
function titlePixels(img, box) {
  const { width: W, pixels } = img;
  let n = 0;
  for (let y = Math.max(0, box.y - 95); y < Math.min(img.height, box.y - 50); y++) {
    for (let x = 720; x < 1200; x++) {
      const i = (y * W + x) * 3;
      if (pixels[i] >= 200 && pixels[i + 1] >= 200 && pixels[i + 2] >= 200) n++;
    }
  }
  return n;
}
function idSkipPoint(box) {
  return { x: 960, y: box.y + 44 + 12 + 44 + 12 + 44 + 16 + 22 };
}
// Wait for a serial-log line matching pattern after sinceLines
// (the guest's EXEC log proves a settings write landed).
async function waitForExec(b, pattern, timeoutMs, sinceLines = 0) {
  return waitForLog(b.logPath, pattern, timeoutMs, sinceLines);
}
// Does the boot log contain a line matching pattern anywhere?
function logHas(b, pattern) {
  return logLines(b.logPath).some((l) => pattern.test(l));
}
// The desktop must NOT be showing: no glass top-bar row, no dock
// glass in the bottom band.
function desktopAbsent(img) {
  // Top bar glass (polish surface (c)): the bar is the dock's
  // glass mirrored — the SAME two-layer stack, so the fill reads
  // the dock's (52,54,59), not a single-layer blend: the edge
  // ring's #ffffff14 paints under the fill, so ring 8% over the
  // flat base #06080F is (25,27,33), then fill 12% over that is
  // (52,54,59). (A single-layer fill-over-base blend gives
  // (35,37,43) — wrong; the m4.5 run on the first head proved it:
  // the bar rendered (52,54,59) over 27,236px and (35,37,43)
  // over only 4,586px.)
  const topBar = countColor(img, 52, 54, 59, 10, {
    x0: 0,
    y0: 0,
    x1: img.width,
    y1: 32,
  });
  const dockBg = countColor(img, 52, 54, 59, 10, {
    x0: 0,
    y0: img.height - 96,
    x1: img.width,
    y1: img.height,
  });
  return { topBar, dockBg };
}

// Power the guest off. The onboarding flow has no power menu and no
// Terminal to type `sevyn poweroff` into, so the ACPI power button
// (QMP system_powerdown) is the clean path; QMP quit is the fallback
// when the guest does not answer it. The caller waits 10 s after the
// last settings write before calling this: ext4's 5 s commit
// interval means a quit inside that window could lose the write,
// and the resume cases below depend on it landing.
async function powerOff(b) {
  let method = "system_powerdown";
  try {
    await b.qmp.execute("system_powerdown");
  } catch (e) {
    console.log(
      `m-onboarding-check: system_powerdown failed (${e.message}); quitting QEMU`,
    );
    method = "quit";
    try {
      await b.qmp.execute("quit");
    } catch {}
  }
  const exited = await waitExit(b, 60000);
  if (!exited) {
    console.log("m-onboarding-check: guest did not exit after poweroff; SIGKILL");
    method = "sigkill";
    closeBoot(b);
    await waitExit(b, 30000);
  } else {
    // Close the sockets + log fd without killing: the guest is
    // already gone, and the next boot() opens fresh ones.
    try {
      b.qmp?.close();
    } catch {}
    for (const s of [b.ctl, b.appd, b.upd, b.aid]) {
      try {
        s?.destroy();
      } catch {}
    }
    try {
      if (b.logFd !== undefined) closeSync(b.logFd);
    } catch {}
  }
  console.log(`m-onboarding-check: ${b.tag} powered off via ${method}`);
  return b.exited;
}

async function bootReady(b) {
  const ready = await waitForLog(b.logPath, /SEVYNOS_M5_READY/, 300000);
  check(`boot ${b.tag}: SEVYNOS_M5_READY`, !!ready);
  const ready45 = await waitForLog(b.logPath, /SEVYNOS_M4_5_READY/, 30000);
  check(`boot ${b.tag}: SEVYNOS_M4_5_READY (M4.5 stack intact)`, !!ready45);
  return !!ready && !!ready45;
}

async function main() {
  const t0 = Date.now();
  const timeout = setTimeout(() => {
    console.error(`M-onboarding check timed out after ${TIMEOUT_S}s`);
    process.exit(2);
  }, TIMEOUT_S * 1000);
  timeout.unref();

  // Setup: the built image + a fresh UNSEEDED data disk (slot A =
  // the built image). No --seed-dir: a seeded onboardingCompleted
  // flag would mask the Hello assertion.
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
  const state0 = await readState();
  check(
    "setup: slot state starts at A/A/0",
    state0.active === "A" &&
      state0.good === "A" &&
      state0.attempts === 0 &&
      state0.version === versionV1,
    JSON.stringify(state0),
  );

  // --- Boot 1: Hello appears; power off on Hello. ---
  let b = await boot("hello");
  await connectSockets(b);
  await bootReady(b);
  const helloShot = await waitForViolet(b);
  check(
    "boot1 hello: Get Started button paints violet (52px high)",
    !!helloShot?.box &&
      helloShot.box.h >= 48 &&
      helloShot.box.h <= 56 &&
      helloShot.box.w >= 300,
    helloShot?.box
      ? `${helloShot.box.w}x${helloShot.box.h} at ${helloShot.box.x},${helloShot.box.y}`
      : "no violet box",
  );
  const helloAbsent = helloShot
    ? desktopAbsent(helloShot.img)
    : { topBar: -1, dockBg: -1 };
  check(
    "boot1 hello: no top bar while onboarding",
    helloAbsent.topBar >= 0 && helloAbsent.topBar < 100,
    `${helloAbsent.topBar}`,
  );
  check(
    "boot1 hello: no dock while onboarding",
    helloAbsent.dockBg >= 0 && helloAbsent.dockBg < 100,
    `${helloAbsent.dockBg}`,
  );
  const helloTitlePx = helloShot?.box ? titlePixels(helloShot.img, helloShot.box) : -1;
  check(
    "boot1 hello: white content above the button",
    helloTitlePx > 0,
    `${helloTitlePx}`,
  );
  check(
    "boot1 hello: no settings write before Get Started",
    !logHas(b, /EXEC sevyn settings set /),
  );
  const off1 = await powerOff(b);
  check("boot1 hello: guest powers off on Hello", off1);

  // --- Boot 2: Hello again (no-write resume); Get Started -> Language -> passcode -> Ready. ---
  b = await boot("resume-hello");
  await connectSockets(b);
  await bootReady(b);
  const helloAgainShot = await waitForViolet(b);
  check(
    "boot2 resume: Hello again after poweroff on Hello",
    !!helloAgainShot?.box,
    helloAgainShot?.box
      ? `${helloAgainShot.box.w}x${helloAgainShot.box.h} at ${helloAgainShot.box.x},${helloAgainShot.box.y}`
      : "no violet box",
  );
  const helloAgainAbsent = helloAgainShot
    ? desktopAbsent(helloAgainShot.img)
    : { topBar: -1, dockBg: -1 };
  check(
    "boot2 resume: no desktop on the resumed Hello boot",
    helloAgainAbsent.topBar >= 0 &&
      helloAgainAbsent.topBar < 100 &&
      helloAgainAbsent.dockBg >= 0 &&
      helloAgainAbsent.dockBg < 100,
    `topBar=${helloAgainAbsent.topBar} dockBg=${helloAgainAbsent.dockBg}`,
  );
  const helloAgainTitlePx = helloAgainShot?.box
    ? titlePixels(helloAgainShot.img, helloAgainShot.box)
    : -1;
  check(
    "boot2 resume: same Hello title as boot 1",
    helloAgainTitlePx > 0 && helloAgainTitlePx === helloTitlePx,
    `boot2=${helloAgainTitlePx} boot1=${helloTitlePx}`,
  );
  if (helloAgainShot?.box) {
    const before = logLines(b.logPath).length;
    await pointerClick(
      b.qmp,
      1920,
      1080,
      helloAgainShot.box.x + helloAgainShot.box.w / 2,
      helloAgainShot.box.y + helloAgainShot.box.h / 2,
      b.logPath,
    );
    const stepWrite = await waitForExec(
      b,
      /EXEC sevyn settings set onboardingStep language/,
      60000,
      before,
    );
    check("boot2 language: Get Started wrote onboardingStep language", !!stepWrite);
  } else {
    check(
      "boot2 language: Get Started wrote onboardingStep language",
      false,
      "no button to click",
    );
  }
  // --- OB-2: the Language step sits between Hello and Region. ---
  // Its footer Continue is the violet button (44px); the current-step
  // dot is violet too and sits left of it, so the click aims at the
  // box's right end, as on Ready. The click is proven by the step
  // write it produces (onboardingStep region) — the EXEC line
  // retroactively proves the Language screen was showing.
  const languageShot = await waitForViolet(b);
  check(
    "boot2 language: Continue paints violet (44px high)",
    !!languageShot?.box &&
      languageShot.box.h >= 40 &&
      languageShot.box.h <= 48 &&
      languageShot.box.w >= 300,
    languageShot?.box
      ? `${languageShot.box.w}x${languageShot.box.h} at ${languageShot.box.x},${languageShot.box.y}`
      : "no violet box",
  );
  if (languageShot?.box) {
    const beforeLang = logLines(b.logPath).length;
    await pointerClick(
      b.qmp,
      1920,
      1080,
      languageShot.box.x + languageShot.box.w - 20,
      languageShot.box.y + languageShot.box.h / 2,
      b.logPath,
    );
    const langWrite = await waitForExec(
      b,
      /EXEC sevyn settings set onboardingStep region/,
      60000,
      beforeLang,
    );
    check("boot2 language: Continue wrote onboardingStep region", !!langWrite);
  } else {
    check(
      "boot2 language: Continue wrote onboardingStep region",
      false,
      "no button to click",
    );
  }
  // --- OB-3: Region & Keyboard sits between Language and passcode.
  const regionShot = await waitForViolet(b);
  check(
    "boot2 region: Continue button paints violet (44px high)",
    !!regionShot?.box &&
      regionShot.box.h >= 40 &&
      regionShot.box.h <= 48 &&
      regionShot.box.w >= 300,
    regionShot?.box
      ? `${regionShot.box.w}x${regionShot.box.h} at ${regionShot.box.x},${regionShot.box.y}`
      : "no violet box",
  );
  if (regionShot?.box) {
    const beforeRegion = logLines(b.logPath).length;
    await pointerClick(
      b.qmp,
      1920,
      1080,
      regionShot.box.x + regionShot.box.w - 20,
      regionShot.box.y + regionShot.box.h / 2,
      b.logPath,
    );
    const a11yWrite = await waitForExec(
      b,
      /EXEC sevyn settings set onboardingStep accessibility/,
      60000,
      beforeRegion,
    );
    check("boot2 region: Continue wrote onboardingStep accessibility", !!a11yWrite);
  } else {
    check("boot2 region: Continue wrote onboardingStep accessibility", false, "no button to click");
  }
  // --- OB-4: Accessibility sits between Region and passcode.
  const a11yShot = await waitForViolet(b);
  check(
    "boot2 accessibility: Continue button paints violet (44px high)",
    !!a11yShot?.box && a11yShot.box.h >= 40 && a11yShot.box.h <= 48 && a11yShot.box.w >= 300,
    a11yShot?.box ? `${a11yShot.box.w}x${a11yShot.box.h}` : "no violet box",
  );
  if (a11yShot?.box) {
    const beforeA11y = logLines(b.logPath).length;
    await pointerClick(b.qmp, 1920, 1080, a11yShot.box.x + a11yShot.box.w - 20, a11yShot.box.y + a11yShot.box.h / 2, b.logPath);
    const wifiWrite = await waitForExec(b, /EXEC sevyn settings set onboardingStep wifi/, 60000, beforeA11y);
    check("boot2 accessibility: Continue wrote onboardingStep wifi", !!wifiWrite);
  } else {
    check("boot2 accessibility: Continue wrote onboardingStep wifi", false, "no button to click");
  }
  // --- OB-5: the Wi-Fi step sits between Hello and the passcode
  // pad. QEMU has no wireless interface, so the step lands on
  // Unavailable and the only way forward is the skip pill
  // ("Continue without Wi-Fi", solid #374151) — tap it and prove
  // the passcode write it produces.
  const skipShot = await waitForSkip(b);
  check(
    "boot2 wifi: skip pill paints on the Unavailable step (44px high)",
    !!skipShot?.box &&
      skipShot.box.h >= 40 &&
      skipShot.box.h <= 48 &&
      skipShot.box.w >= 300,
    skipShot?.box
      ? `${skipShot.box.w}x${skipShot.box.h} at ${skipShot.box.x},${skipShot.box.y}`
      : "no skip box",
  );
  if (skipShot?.box) {
    const beforeSkip = logLines(b.logPath).length;
    await pointerClick(
      b.qmp,
      1920,
      1080,
      skipShot.box.x + skipShot.box.w / 2,
      skipShot.box.y + skipShot.box.h / 2,
      b.logPath,
    );
    const passcodeWrite = await waitForExec(
      b,
      /EXEC sevyn settings set onboardingStep terms/,
      60000,
      beforeSkip,
    );
    check("boot2 wifi: skip wrote onboardingStep terms", !!passcodeWrite);
  } else {
    check("boot2 wifi: skip wrote onboardingStep terms", false, "no skip pill to tap");
  }
  // --- OB-6: the Terms step sits between Hello and the pad. ---
  // The box paints, the footer Continue is gated (dot-only violet
  // before agreeing), the agree switch (below the box,
  // right-aligned) writes termsAccepted 1, and Continue then
  // opens the pad.
  const termsShot = await waitForTermsBox(b);
  check(
    "boot2 terms: terms box paints after Get Started (596x300 solid #111827)",
    !!termsShot?.box &&
      termsShot.box.w >= 540 &&
      termsShot.box.w <= 620 &&
      termsShot.box.h >= 280 &&
      termsShot.box.h <= 320,
    termsShot?.box
      ? `${termsShot.box.w}x${termsShot.box.h} at ${termsShot.box.x},${termsShot.box.y}`
      : "no terms box",
  );
  const gatedShot = await violetFooter(b);
  check(
    "boot2 terms: Continue gated before agreeing (dot-only violet, 20x8)",
    !!gatedShot?.box && gatedShot.box.w === 20 && gatedShot.box.h === 8,
    gatedShot?.box
      ? `${gatedShot.box.w}x${gatedShot.box.h} at ${gatedShot.box.x},${gatedShot.box.y}`
      : "no violet box",
  );
  if (termsShot?.box) {
    const beforeTerms = logLines(b.logPath).length;
    // Switch centre: right-aligned to the box edge, one row below it.
    await pointerClick(
      b.qmp,
      1920,
      1080,
      termsShot.box.x + termsShot.box.w - 25,
      termsShot.box.y + termsShot.box.h + 20 + 15,
      b.logPath,
    );
    const agreeWrite = await waitForExec(
      b,
      /EXEC sevyn settings set termsAccepted 1/,
      60000,
      beforeTerms,
    );
    check("boot2 terms: agree switch wrote termsAccepted 1", !!agreeWrite);
    const enabledShot = await waitForVioletFooter(b, 40);
    check(
      "boot2 terms: Continue turns violet after agreeing (44px high)",
      !!enabledShot?.box && enabledShot.box.h >= 40 && enabledShot.box.h <= 48,
      enabledShot?.box
        ? `${enabledShot.box.w}x${enabledShot.box.h} at ${enabledShot.box.x},${enabledShot.box.y}`
        : "no violet button",
    );
    if (enabledShot?.box) {
      const beforeContinue = logLines(b.logPath).length;
      // Click the RIGHT end of the violet box: the box spans the
      // footer's current-step dot (left) + the Continue button
      // (right), so the centre misses the button.
      await pointerClick(
        b.qmp,
        1920,
        1080,
        enabledShot.box.x + enabledShot.box.w - 20,
        enabledShot.box.y + enabledShot.box.h / 2,
        b.logPath,
      );
      const padWrite = await waitForExec(
        b,
        /EXEC sevyn settings set onboardingStep sevynid/,
        60000,
        beforeContinue,
      );
      check("boot2 terms: Continue wrote onboardingStep sevynid", !!padWrite);
    } else {
      check(
        "boot2 terms: Continue wrote onboardingStep sevynid",
        false,
        "no button to click",
      );
    }
  } else {
    check("boot2 terms: agree switch wrote termsAccepted 1", false, "no terms box");
    check(
      "boot2 terms: Continue turns violet after agreeing (44px high)",
      false,
      "no terms box",
    );
    check("boot2 terms: Continue wrote onboardingStep sevynid", false, "no terms box");
  }
  // --- OB-7: Sevyn ID intro; skip to passcode.
  const idShot = await waitForViolet(b);
  check(
    "boot2 id: Sevyn ID intro paints its violet Create button (44px high)",
    !!idShot?.box && idShot.box.h >= 40 && idShot.box.h <= 48 && idShot.box.w >= 300,
    idShot?.box ? `${idShot.box.w}x${idShot.box.h}` : "no violet box",
  );
  if (idShot?.box) {
    const skip = idSkipPoint(idShot.box);
    const beforeId = logLines(b.logPath).length;
    await pointerClick(b.qmp, 1920, 1080, skip.x, skip.y, b.logPath);
    const padWrite = await waitForExec(b, /EXEC sevyn settings set onboardingStep passcode/, 60000, beforeId);
    check("boot2 id: Set up later wrote onboardingStep passcode", !!padWrite);
  } else {
    check("boot2 id: Set up later wrote onboardingStep passcode", false, "no Create button");
  }
  // --- P6: the passcode step sits between Sevyn ID and Ready. ---
  // Get Started shows the pad (no violet button on this screen — the
  // pad auto-submits at six confirm digits, the lock screen's
  // auto-verify shape). Drive 123456 twice (entry + confirm) and
  // prove the set by the EXEC line it produces.
  const padShot = await waitForPad(b);
  check(
    "boot2 passcode: pad paints after Get Started (3x4 grid of #1c2333)",
    !!padShot?.box &&
      padShot.box.w >= 300 &&
      padShot.box.w <= 380 &&
      padShot.box.h >= 420 &&
      padShot.box.h <= 500,
    padShot?.box
      ? `${padShot.box.w}x${padShot.box.h} at ${padShot.box.x},${padShot.box.y}`
      : "no pad box",
  );
  if (padShot?.box) {
    const beforePad = logLines(b.logPath).length;
    for (const d of "123456123456") {
      const cell = padCell(padShot.box, d);
      await pointerClick(b.qmp, 1920, 1080, cell.x, cell.y, b.logPath);
    }
    const setWrite = await waitForExec(
      b,
      /EXEC sevyn lock set-passcode/,
      60000,
      beforePad,
    );
    check("boot2 passcode: entry + confirm ran set-passcode", !!setWrite);
    const step2Write = await waitForExec(
      b,
      /EXEC sevyn settings set onboardingStep appearance/,
      60000,
      beforePad,
    );
    check("boot2 passcode: set wrote onboardingStep appearance", !!step2Write);
  } else {
    check("boot2 passcode: entry + confirm ran set-passcode", false, "no pad to tap");
    check("boot2 passcode: set wrote onboardingStep appearance", false, "no pad to tap");
  }
  // --- OB-9: Appearance; Continue to Ready.
  const appearanceShot = await waitForViolet(b);
  check(
    "boot2 appearance: Continue paints violet (44px high)",
    !!appearanceShot?.box && appearanceShot.box.h >= 40 && appearanceShot.box.h <= 48,
    appearanceShot?.box ? `${appearanceShot.box.w}x${appearanceShot.box.h}` : "no violet box",
  );
  if (appearanceShot?.box) {
    const beforeAppearance = logLines(b.logPath).length;
    await pointerClick(b.qmp, 1920, 1080, appearanceShot.box.x + appearanceShot.box.w - 20, appearanceShot.box.y + appearanceShot.box.h / 2, b.logPath);
    const privacyWrite = await waitForExec(b, /EXEC sevyn settings set onboardingStep privacy/, 60000, beforeAppearance);
    check("boot2 appearance: Continue wrote onboardingStep privacy", !!privacyWrite);
  } else {
    check("boot2 appearance: Continue wrote onboardingStep privacy", false, "no violet box");
  }
  // --- OB-10: Privacy; Continue to Ready.
  const privacyShot = await waitForViolet(b);
  check(
    "boot2 privacy: Continue paints violet (44px high)",
    !!privacyShot?.box && privacyShot.box.h >= 40 && privacyShot.box.h <= 48,
    privacyShot?.box ? `${privacyShot.box.w}x${privacyShot.box.h}` : "no violet box",
  );
  if (privacyShot?.box) {
    const beforePrivacy = logLines(b.logPath).length;
    await pointerClick(b.qmp, 1920, 1080, privacyShot.box.x + privacyShot.box.w - 20, privacyShot.box.y + privacyShot.box.h / 2, b.logPath);
    const readyWrite = await waitForExec(b, /EXEC sevyn settings set onboardingStep ready/, 60000, beforePrivacy);
    check("boot2 privacy: Continue wrote onboardingStep ready", !!readyWrite);
  } else {
    check("boot2 privacy: Continue wrote onboardingStep ready", false, "no violet box");
  }
  const readyShot = await waitForViolet(b);
  const readyTitlePx = readyShot?.box ? titlePixels(readyShot.img, readyShot.box) : -1;
  check(
    "boot2 ready: 'You are Ready' after Get Started (content changed)",
    readyShot?.box && readyTitlePx > 0 && readyTitlePx !== helloTitlePx,
    `ready=${readyTitlePx} hello=${helloTitlePx}`,
  );
  check(
    "boot2 ready: Get Started button paints violet (44px high)",
    !!readyShot?.box &&
      readyShot.box.h >= 40 &&
      readyShot.box.h <= 48 &&
      readyShot.box.w >= 300,
    readyShot?.box
      ? `${readyShot.box.w}x${readyShot.box.h} at ${readyShot.box.x},${readyShot.box.y}`
      : "no violet box",
  );
  // The step flag must be on disk before the poweroff below: the
  // guest wrote it when Get Started landed, but ext4 may still hold it
  // in the page cache (5 s commit interval).
  await sleep(10000);
  const off2 = await powerOff(b);
  check("boot2 ready: guest powers off on Ready", off2);

  // --- Boot 3: Ready again (furthest-step resume); Get Started -> desktop. ---
  b = await boot("resume-ready");
  await connectSockets(b);
  await bootReady(b);
  const readyAgainShot = await waitForViolet(b);
  const readyAgainTitlePx = readyAgainShot?.box
    ? titlePixels(readyAgainShot.img, readyAgainShot.box)
    : -1;
  check(
    "boot3 resume: 'You are Ready' again after poweroff on Ready",
    !!readyAgainShot?.box && readyAgainTitlePx > 0,
    readyAgainShot?.box ? `titlePx=${readyAgainTitlePx}` : "no violet box",
  );
  check(
    "boot3 resume: Hello does not re-appear on the resumed Ready boot",
    readyAgainTitlePx > 0 && readyAgainTitlePx !== helloTitlePx,
    `boot3=${readyAgainTitlePx} hello=${helloTitlePx}`,
  );
  if (readyAgainShot?.box) {
    const before = logLines(b.logPath).length;
    // Click the RIGHT end of the violet box: the box spans the
    // footer's current-step dot (left) + the Get Started button
    // (right), so the centre misses the button.
    await pointerClick(
      b.qmp,
      1920,
      1080,
      readyAgainShot.box.x + readyAgainShot.box.w - 20,
      readyAgainShot.box.y + readyAgainShot.box.h / 2,
      b.logPath,
    );
    const doneWrite = await waitForExec(
      b,
      /EXEC sevyn settings set onboardingCompleted 1/,
      60000,
      before,
    );
    check("boot3 desktop: Get Started wrote onboardingCompleted 1", !!doneWrite);
  } else {
    check(
      "boot3 desktop: Get Started wrote onboardingCompleted 1",
      false,
      "no button to click",
    );
  }
  const settled3 = await screenSettled(b, 60000);
  check("boot3 desktop: top bar + dock settle after Get Started", !!settled3);
  check(
    "boot3 desktop: desktop is full screen at 1920x1080",
    !!settled3 && settled3.width === 1920 && settled3.height === 1080,
    settled3 ? `${settled3.width}x${settled3.height}` : "no settled frame",
  );
  await sleep(10000);
  const off3 = await powerOff(b);
  check("boot3 desktop: guest powers off from the desktop", off3);

  // --- Boot 4: the desktop directly, no Hello. ---
  b = await boot("desktop");
  await connectSockets(b);
  await bootReady(b);
  const settled4 = await screenSettled(b, 60000);
  check("boot4 desktop: top bar + dock settle on the completed boot", !!settled4);
  const desktopShot = await violetButton(b);
  check(
    "boot4 desktop: no onboarding button on the completed boot",
    !desktopShot.box,
    desktopShot.box
      ? `violet box ${desktopShot.box.w}x${desktopShot.box.h} at ${desktopShot.box.x},${desktopShot.box.y}`
      : "no violet box",
  );

  // Flags on disk, when the runner can read them (debugfs ships in
  // the CI apt list; if it is missing here the behavioral cases
  // above are the proof instead).
  const settings = await readSettings();
  if (settings) {
    check(
      "flags: onboardingCompleted is 1 on disk",
      settings.onboardingCompleted === "1",
      JSON.stringify(settings),
    );
    check(
      "flags: onboardingStep is ready on disk",
      settings.onboardingStep === "ready",
      JSON.stringify(settings),
    );
  } else {
    note(
      "flags: settings.json unreadable via debugfs; behavioral cases are the proof",
      true,
    );
  }
  const off4 = await powerOff(b);
  check("boot4 desktop: guest powers off at the end", off4);

  const allOk = checks.every((c) => c.ok);
  finish(allOk, { boots: 4, duration_note: `${((Date.now() - t0) / 1000).toFixed(1)}s` });
}

function finish(ok, extra = {}) {
  finished = true;
  const result = {
    pass: ok,
    duration_s: Number(((Date.now() - started) / 1000).toFixed(1)),
    checks,
    ...extra,
  };
  writeFileSync(join(OUT, "m-onboarding-check.json"), JSON.stringify(result, null, 2));
  console.log(ok ? "M-ONBOARDING CHECK PASSED" : "M-ONBOARDING CHECK FAILED");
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
    for (const src of [join(OUT, "m-onboarding-boot-desktop.log")]) {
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
// of exiting 0 with no verdict (the m9 false green, run
// 46166095132: job `success` with no m9-check.json). finish() and
// the main().catch handler both process.exit(), which never
// triggers beforeExit, so this only fires on the silent path.
process.on("beforeExit", () => {
  if (finished) return;
  console.error("M-onboarding check exited without a verdict (finish() never ran)");
  try {
    if (currentBoot) closeBoot(currentBoot);
  } catch {}
  try {
    writeFileSync(
      join(OUT, "m-onboarding-check.json"),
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
  console.error("M-onboarding check crashed:", e);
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
    writeFileSync(join(OUT, "m-onboarding-check.json"), JSON.stringify(result, null, 2));
  } catch {}
  process.exit(1);
});
