// M4 check: boot the SevynOS v2 M4 image in QEMU and prove the milestone.
//
//   1. Boot: SEVYNOS_M4_READY + slot/version marker + code-server
//      serving + slot marked good. The shell is on screen (top bar +
//      dock settled), appd answers PING (the M3 stack still works).
//   2. Terminal (the recovery path): launched via appd; typing
//      `code status` proves Sevyn Code is present and serving with
//      its terminal defaulting to the Sevyn CLI; `files cat` on the
//      code-server settings.json proves the terminal profile;
//      `update status` proves the CLI reaches the updater.
//   3. Shell recovery: `shell kill` from the Terminal drops the top
//      bar + dock from the screen; `shell start` brings the shell
//      back (top bar + dock settle again).
//   4. Settings: launched via appd; Tab to Stable + Enter changes
//      the update channel; the persisted value is read back over the
//      updater's control serial (STATUS), not just the UI. Then back
//      to nightly, verified the same way.
//   5. Files: a directory + file are created from the Terminal
//      (`files mkdir` / `files write`); the Files app is launched and
//      lists the real /data directory; clicking the new directory row
//      navigates into it and lists its one file.
//   6. Clean poweroff.
//
// Input is driven with QMP input-send-event (usb-tablet for absolute
// pointer, PS/2 keyboard). Screendumps use QMP screendump in PPM
// format. statusd takes commands on the first control serial (ttyS1);
// appd takes LAUNCH/CLOSE/LIST on the second (ttyS2); the updater
// takes STATUS/CHECK/APPLY on the third (ttyS3). Results go to
// m4-check.json; boot logs, screendumps and the data disk stay in the
// build dir as artifacts.
//
// Usage: node v2/image/m4-check.mjs
// Env: SEVYN_V2_BUILD_DIR (default v2/image/build),
//      SEVYN_V2_M4_TIMEOUT (seconds, default 900).
import { spawn, execFile } from "node:child_process";
import { createWriteStream, existsSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = process.env.SEVYN_V2_BUILD_DIR || join(ROOT, "image", "build");
const DISK = join(OUT, "m4-data.img");
const TIMEOUT_S = Number(process.env.SEVYN_V2_M4_TIMEOUT || 900);
const QEMU = process.env.SEVYN_V2_QEMU || "qemu-system-x86_64";
// QEMU accelerator: "tcg" in the sandbox (no /dev/kvm), "kvm" on a
// box with real KVM.
const ACCEL = process.env.SEVYN_V2_ACCEL || "tcg";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const started = Date.now();

const checks = [];
function check(name, ok, detail = "") {
  checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 300) });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

function execAsync(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 120000 }, (err, stdout, stderr) => {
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
  return readLog(path).split("\n");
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

// Find an app window's top band (a solid 40px band of the window
// body colour, 800px wide) and return its bounds.
//
// Weston guest, no Genesis frame: the m4/m4.5/m5 guests run Weston,
// not Genesis (build-m4-image.sh starts `weston
// --backend=drm-backend.so --renderer=pixman`, and the boot log
// prints "GENESIS unavailable; using CPU painter"), so no compositor
// frame is ever drawn. S2 removed the apps' own 40px headers and the
// S3 band this used to scan for — 40px of the app's registered
// colour, the Genesis frame title bar — does not exist in these
// guests. The windows ARE on screen (Settings/Files/Browser all
// paint, 800x500) but frameless: the client body starts at the
// window's top edge. The only solid band a window has is its own
// body, so the scan looks for that: every app's dark body is exactly
// #111827 (tokens.color.dark.appBody). The band is still CLAMPED to
// exactly 40 rows: the scan's last matching row runs into the body,
// so without the clamp the rect is the window body's extent, not
// its top band. The band is the geometry anchor the rest of the
// check clicks from — `top` is the window's top edge and `bottom`
// is top + 39 — so the offsets below are client offsets from the
// window top, NOT frame offsets: the client starts at the window
// top, 40px higher than the old frame model assumed.
// The match is TIGHT (tol=2, not 10): the wallpaper's dark band
// reads (17,24,42) — blue off by 3 — and at tol=10 it counts as
// body pixels across the full screen width (the m5 wallpaper
// pollution), so a loose match finds the wallpaper, not a window.
// At tol=2 the bare desktop has no matching row at all (verified on
// the failing runs' screenshots), while every window's top rows are
// exactly #111827. The Terminal kept passing under the old code only
// because its body IS #111827 — the old scan was matching its body,
// not a frame; Settings (#6b7280), Files (#3b82f6) and Browser
// (#0ea5e9) have no such band and could never match.
// Left/right come from the band rows only, and from each row's
// LONGEST body-colour run — not from the min/max over all matching
// pixels. Two reasons: a single stray wallpaper pixel in the body
// colour drags a min/max edge hundreds of px out (the Terminal's
// band rows on the failing runs carry exactly one such pixel each,
// e.g. x1132 on m4-shot-terminal.ppm), and text in the band splits
// the run, so the longest run is the window on most rows while a
// stray pixel never is. The min over rows of the longest run's left
// edge is the window's left (blank rows anchor it); the max of the
// longest run's right edge is its right. (The median of the longest
// runs would misplace a text-heavy band — m4.5's Terminal band
// medians to x343 instead of x103 — so min/max over the longest
// runs, not the median, is the rule here.)
// `before` (optional) is the frame from just before this app was
// launched. When it is given, the band must hold new body pixels —
// pixels that are body colour here but were not there — or the
// finder returns null: without it, a launch that never happened
// would still "match" the window already on screen (in m4.5 the
// Terminal is up under every Files launch). A real launch puts
// thousands of new body pixels in the band (measured 7640+ on the
// failing runs' screenshots, ~30000 with a fresh before-frame); a
// window that never launched puts ~0 there (a scrolling Terminal
// puts ~1000 at most across a whole section). Call sites that only
// ask "is the window still up" (the Terminal checks, the Files
// probe loop, the nightly re-find) pass no `before`.
const FRAME_TITLE_BAR_HEIGHT = 40;
const WINDOW_BODY = [17, 24, 39];
const WINDOW_BODY_TOL = 2;
const NEW_WINDOW_MIN_NEW_BODY_PX = 3000;
function isWindowBody(img, x, y) {
  const i = (y * img.width + x) * 3;
  return (
    Math.abs(img.pixels[i] - WINDOW_BODY[0]) <= WINDOW_BODY_TOL &&
    Math.abs(img.pixels[i + 1] - WINDOW_BODY[1]) <= WINDOW_BODY_TOL &&
    Math.abs(img.pixels[i + 2] - WINDOW_BODY[2]) <= WINDOW_BODY_TOL
  );
}
function findWindowHeader(img, before = null) {
  const { width: W, pixels } = img;
  const rows = [];
  let top = -1;
  for (let y = 48; y < 672; y++) {
    let n = 0;
    let bestRunLeft = W;
    let bestRunRight = -1;
    let bestRunLen = 0;
    let runStart = -1;
    // x === W is a sentinel that closes any open run.
    for (let x = 0; x <= W; x++) {
      let m = false;
      if (x < W) {
        const i = (y * W + x) * 3;
        m =
          Math.abs(pixels[i] - WINDOW_BODY[0]) <= WINDOW_BODY_TOL &&
          Math.abs(pixels[i + 1] - WINDOW_BODY[1]) <= WINDOW_BODY_TOL &&
          Math.abs(pixels[i + 2] - WINDOW_BODY[2]) <= WINDOW_BODY_TOL;
      }
      if (m) {
        n++;
        if (runStart < 0) runStart = x;
      } else if (runStart >= 0) {
        const runLen = x - runStart;
        if (runLen > bestRunLen) {
          bestRunLen = runLen;
          bestRunLeft = runStart;
          bestRunRight = x - 1;
        }
        runStart = -1;
      }
    }
    rows.push({ n, runLeft: bestRunLeft, runRight: bestRunRight });
    if (n > 700 && top < 0) top = y;
  }
  if (top < 0) return null;
  const bottom = top + FRAME_TITLE_BAR_HEIGHT - 1;
  let left = W;
  let right = -1;
  for (let y = top; y <= bottom; y++) {
    const row = rows[y - 48];
    if (row.n > 700) {
      if (row.runLeft < left) left = row.runLeft;
      if (row.runRight > right) right = row.runRight;
    }
  }
  if (before) {
    let fresh = 0;
    for (let y = top; y <= bottom; y++) {
      for (let x = left; x <= right; x++) {
        if (isWindowBody(img, x, y) && !isWindowBody(before, x, y)) fresh++;
      }
    }
    if (fresh < NEW_WINDOW_MIN_NEW_BODY_PX) return null;
  }
  return { top, bottom, left, right };
}

// Find the leftmost inactive (#374151) channel button in the Settings
// window, by scanning the screenshot for that colour in the button
// row. The channel buttons are 120x36 with a 12px gap, in a row
// below the "Channel:" text; their exact y shifts between images
// (M4 vs M4.5 layout, ScrollView position), so a hardcoded offset
// (+76, +135) can miss. Scanning for the colour finds the button
// wherever it actually is. The inactive fill is colors.hover in
// dark mode (#374151 — the old #e5e7eb was the light hover, and in
// dark mode no button renders it, so the finder never matched);
// the active fill is colors.textPrimary (#fafafa). Before Stable
// applies, the leftmost inactive button is Stable (Nightly is
// active); after Stable applies, it is Nightly (Stable is active).
// Measured on the failing run's m4-shot-settings.ppm: the Stable
// button is the only #374151 run in the band, y307-342 (window
// +192..+227). Returns the button centre {x, y} or null.
function findInactiveChannelButton(img, header) {
  const { width: W, pixels } = img;
  // The channel-buttons row sits below the Wi-Fi section +
  // "Update channel" heading + "Channel:" line. Its exact y shifts
  // between images (M4 vs M4.5 layout, ScrollView position, window
  // size) — M4.5's extra AI section pushes it further down than M4's,
  // so scan a generous band and take the TOPMOST button row: the
  // channel buttons are always above the AI buttons. In QEMU no
  // Wi-Fi is connected, so the Disconnect/Forget buttons (also
  // #374151 in dark mode) do not render; the Scan button is white
  // #fafafa when idle (textPrimary), so it never matches the
  // inactive scan either.
  const y0 = header.top + 90;
  const y1 = header.top + 320;
  const x0 = header.left + 8;
  const x1 = header.left + 300;
  // Collect the x-range of #374151 pixels per row, then find the
  // leftmost contiguous run wide enough to be a button (>= 60px).
  let best = null;
  for (let y = y0; y < y1; y++) {
    let runStart = -1;
    let runEnd = -1;
    for (let x = x0; x < x1; x++) {
      const i = (y * W + x) * 3;
      const isBtn =
        Math.abs(pixels[i] - 55) <= 10 &&
        Math.abs(pixels[i + 1] - 65) <= 10 &&
        Math.abs(pixels[i + 2] - 81) <= 10;
      if (isBtn) {
        if (runStart < 0) runStart = x;
        runEnd = x;
      } else if (runStart >= 0) {
        if (runEnd - runStart >= 60) {
          const cx = Math.round((runStart + runEnd) / 2);
          // Prefer the leftmost run; among rows, take the first hit
          // (the topmost row of the button).
          if (!best || cx < best.x) best = { x: cx, y };
        }
        runStart = -1;
        runEnd = -1;
      }
    }
    if (runStart >= 0 && runEnd - runStart >= 60) {
      const cx = Math.round((runStart + runEnd) / 2);
      if (!best || cx < best.x) best = { x: cx, y };
    }
    // Once we found a button row, the next rows are the same button;
    // keep the topmost y (first row) for the centre — but the centre
    // y should be mid-button, so add ~18 (half the 36px height).
    if (best) {
      best.y = y + 18;
      return best;
    }
  }
  return best;
}
class QMP {
  constructor(path) {
    this.path = path;
    this.buf = "";
    this.waiters = [];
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
  }
  ready() {
    return new Promise((resolve, reject) => {
      this.sock.once("connect", resolve);
      this.sock.once("error", reject);
    });
  }
  execute(cmd, args) {
    return new Promise((resolve, reject) => {
      this.waiters.push((msg) => {
        if (msg.error) reject(new Error(`${cmd}: ${JSON.stringify(msg.error)}`));
        else resolve(msg.return);
      });
      this.sock.write(JSON.stringify({ execute: cmd, arguments: args }) + "\n");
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
  const kern = join(OUT, `m4-boot-${tag}-vmlinuz`);
  const initrd = join(OUT, `m4-boot-${tag}-initramfs.cpio.gz`);
  await execAsync("debugfs", ["-R", `dump /slots/${slot}/vmlinuz ${kern}`, DISK]);
  await execAsync("debugfs", [
    "-R",
    `dump /slots/${slot}/initramfs.cpio.gz ${initrd}`,
    DISK,
  ]);
  return { kern, initrd };
}

// --- one QEMU boot ---
let currentBoot = null;

async function boot(tag) {
  const state = await readState();
  const bootSlot = state.active;
  const { kern, initrd } = await dumpSlot(bootSlot, tag);
  const logPath = join(OUT, `m4-boot-${tag}.log`);
  writeFileSync(logPath, "");
  const logStream = createWriteStream(logPath, { flags: "w" });
  const ctlSock = join(OUT, `m4-${tag}-ctl.sock`);
  const appdSock = join(OUT, `m4-${tag}-appd.sock`);
  const updSock = join(OUT, `m4-${tag}-upd.sock`);
  const qmpSock = join(OUT, `m4-${tag}-qmp.sock`);
  const qemu = spawn(
    QEMU,
    [
      "-machine",
      `q35,accel=${ACCEL}`,
      "-m",
      "2048",
      "-smp",
      "2",
      "-kernel",
      kern,
      "-initrd",
      initrd,
      "-append",
      `console=ttyS0 sevyn.slot=${bootSlot} sevyn.onboarding=0`,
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
      `socket,id=qmp,path=${qmpSock},server=on,wait=off`,
      "-mon",
      "chardev=qmp,mode=control",
      "-drive",
      `file=${DISK},format=raw,if=virtio,cache=writethrough`,
      "-device",
      "virtio-gpu-pci",
      "-device",
      "qemu-xhci",
      "-device",
      "usb-tablet",
      "-nic",
      "none",
      "-no-reboot",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  qemu.stdout.pipe(logStream);
  qemu.stderr.pipe(logStream);
  const b = {
    tag,
    qemu,
    logPath,
    ctlSock,
    appdSock,
    updSock,
    qmpSock,
    slot: bootSlot,
    exited: false,
    ctl: null,
    appd: null,
    upd: null,
    qmp: null,
  };
  qemu.on("exit", () => {
    b.exited = true;
  });
  currentBoot = b;
  return b;
}

function waitForSocketFile(path, timeoutMs = 30000) {
  // QEMU creates its chardev sockets a moment after spawn; connecting
  // before the file exists fails ENOENT.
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
  const qmpPath = join(OUT, `m4-${b.tag}-qmp.sock`);
  if (!(await waitForSocketFile(qmpPath))) {
    throw new Error(`QMP socket never appeared: ${qmpPath}`);
  }
  // The socket file can appear a beat before QEMU's monitor is
  // listening; retry the connect (a failed attempt is discarded).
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
    // The file can appear a beat before the listener is ready.
    const deadline = Date.now() + 10000;
    for (;;) {
      try {
        return await new Promise((resolve, reject) => {
          const s = net.connect(path);
          s.once("connect", () => resolve(s));
          s.once("error", reject);
        });
      } catch (e) {
        if (Date.now() >= deadline) throw e;
        await sleep(200);
      }
    }
  };
  b.ctl = await connect(join(OUT, `m4-${b.tag}-ctl.sock`));
  b.appd = await connect(join(OUT, `m4-${b.tag}-appd.sock`));
  b.upd = await connect(join(OUT, `m4-${b.tag}-upd.sock`));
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
  for (const s of [b.ctl, b.appd, b.upd]) {
    try {
      s?.destroy();
    } catch {}
  }
  try {
    b.qemu.kill("SIGKILL");
  } catch {}
}

// Wait for the M4 boot markers on the console.
async function waitReady(b, version) {
  const ready = await waitForLog(b.logPath, /SEVYNOS_M4_READY/, 300000);
  if (!ready) return null;
  const marker = await waitForLog(
    b.logPath,
    new RegExp(
      `SEVYNOS_M4_SLOT ${b.slot} VERSION ${version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
    ),
    30000,
  );
  const serving = await waitForLog(b.logPath, /M4 init: code-server serving/, 30000);
  const good = await waitForLog(
    b.logPath,
    new RegExp(`UPDATE SLOT GOOD ${b.slot}`),
    30000,
  );
  return { ready, marker, serving, good };
}

// Drive the updater over its control serial; replies arrive as
// UPDATE log lines on the console (the boot log).
async function updCmd(b, cmd, pattern, timeoutMs = 60000) {
  const before = logLines(b.logPath).length;
  b.upd.write(cmd + "\n");
  return waitForLog(b.logPath, pattern, timeoutMs, before);
}

async function appdCmd(b, cmd, pattern, timeoutMs = 15000) {
  const before = logLines(b.logPath).length;
  b.appd.write(cmd + "\n");
  return waitForLog(b.logPath, pattern, timeoutMs, before);
}

// Poll screendumps until the top bar + dock appear (the shell's first
// present can lag the mount by seconds under TCG; the m2-check
// render-timing flake). Returns the settled frame or null.
async function screenSettled(b, timeoutMs = 30000) {
  const shotPath = join(OUT, `m4-shot-${b.tag}.ppm`);
  const settleStart = Date.now();
  while (Date.now() - settleStart < timeoutMs) {
    try {
      const img = await shot(b.qmp, shotPath);
      const topBar = countColor(img, 52, 54, 59, 10, {
        x0: 0,
        y0: 0,
        x1: img.width,
        y1: 32,
      });
      const dockBg = countColor(img, 52, 54, 59, 10, {
        x0: 0,
        y0: 672,
        x1: img.width,
        y1: 768,
      });
      if (topBar > 10000 && dockBg > 2000) return img;
    } catch {
      // No readable frame yet; keep polling.
    }
    await sleep(1000);
  }
  return null;
}

async function main() {
  for (const f of ["vmlinuz", "initramfs.cpio.gz", "os-version"]) {
    if (!existsSync(join(OUT, f))) {
      console.error(
        `error: missing ${join(OUT, f)} — run v2/image/build-m4-image.sh first`,
      );
      process.exit(1);
    }
  }
  const versionV1 = readFileSync(join(OUT, "os-version"), "utf8").trim();

  // 0. Setup: data disk (slot A = the built image).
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

  // 1. Boot.
  const b = await boot("1");
  await connectSockets(b);
  check("boot: QMP + control serials connected", true);
  const r1 = await waitReady(b, versionV1);
  check("boot: Sevyn Code serving (SEVYNOS_M4_READY)", !!r1?.ready);
  check(
    "boot: slot/version marker (A, v1)",
    !!r1?.marker && r1.marker.includes(`VERSION ${versionV1}`),
    r1?.marker || "(no marker)",
  );
  check("boot: code-server serving", !!r1?.serving, r1?.serving || "(no serving line)");
  check("boot: slot A marked good", !!r1?.good);
  const img1 = await screenSettled(b);
  check(
    "boot: shell on screen (top bar + dock)",
    !!img1,
    img1 ? `${img1.width}x${img1.height}` : "no settled frame in 30s",
  );
  {
    const pong = await appdCmd(b, "PING", /APPD PONG/);
    check("boot: appd answers PING (M3 stack intact)", !!pong);
  }

  // Input helpers (QMP input-send-event, as m3-check).
  const toAbs = (px, size) => Math.round((px / size) * 32767);
  const moveTo = async (x, y, w, h) => {
    await b.qmp.input([
      { type: "abs", data: { axis: "x", value: toAbs(x, w) } },
      { type: "abs", data: { axis: "y", value: toAbs(y, h) } },
    ]);
  };
  const click = async () => {
    await b.qmp.input([{ type: "btn", data: { button: "left", down: true } }]);
    await sleep(120);
    await b.qmp.input([{ type: "btn", data: { button: "left", down: false } }]);
  };
  const keyDown = async (qcode) => {
    await b.qmp.input([
      { type: "key", data: { down: true, key: { type: "qcode", data: qcode } } },
    ]);
  };
  const keyUp = async (qcode) => {
    await b.qmp.input([
      { type: "key", data: { down: false, key: { type: "qcode", data: qcode } } },
    ]);
  };
  const keyTap = async (qcode) => {
    await keyDown(qcode);
    await sleep(120);
    await keyUp(qcode);
  };
  const key = async (qcode) => {
    await keyTap(qcode);
    await sleep(180);
  };
  // QKeyCode names for the characters the check types.
  const QCODE_FOR = {
    " ": "spc",
    "/": "slash",
    ".": "dot",
    "-": "minus",
  };
  for (const c of "abcdefghijklmnopqrstuvwxyz0123456789") QCODE_FOR[c] = c;
  const typeText = async (s) => {
    for (const ch of s) {
      if (ch >= "A" && ch <= "Z") {
        // Uppercase: hold left Shift (QKeyCode "shift") and tap the
        // lowercase key; the host tracks Shift and maps the shifted
        // character.
        await keyDown("shift");
        await keyTap(QCODE_FOR[ch.toLowerCase()]);
        await keyUp("shift");
        await sleep(60);
        continue;
      }
      const qc = QCODE_FOR[ch];
      if (!qc) throw new Error(`m4-check: no QKeyCode for ${JSON.stringify(ch)}`);
      await keyTap(qc);
      await sleep(60);
    }
  };
  // Type a command into the Terminal's input and submit it; wait for
  // the host's EXEC log line (proves the command ran) and, when
  // given, a JS marker pattern from the app.
  const termCmd = async (cmd, marker = null) => {
    const before = logLines(b.logPath).length;
    await typeText(cmd);
    await key("ret");
    const exec = await waitForLog(
      b.logPath,
      new RegExp(`EXEC sevyn ${cmd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} -> 0`),
      30000,
      before,
    );
    let hit = null;
    if (marker) {
      hit = await waitForLog(b.logPath, marker, 15000, before);
    }
    return { exec, hit };
  };

  // 2. Terminal: launch, click the input, prove Sevyn Code + the CLI.
  {
    const launched = await appdCmd(b, "LAUNCH terminal", /APPD LAUNCH OK terminal/);
    check("terminal: LAUNCH accepted", !!launched, launched || "");
    const appReady = await waitForLog(
      b.logPath,
      /HOST app running \(SEVYNOS_M3_APP_READY\) terminal/,
      30000,
    );
    check("terminal: host ready in its own runtime", !!appReady);
  }
  await sleep(800);
  const shotTerm = await shot(b.qmp, join(OUT, "m4-shot-terminal.ppm"));
  // The Terminal window header is #111827.
  const termHeader = findWindowHeader(shotTerm);
  check("terminal: window on screen (header found)", !!termHeader);
  if (termHeader) {
    // Click the prompt input (bottom row of the 800x500 window).
    await moveTo(
      termHeader.left + 200,
      termHeader.top + 482,
      shotTerm.width,
      shotTerm.height,
    );
    await sleep(300);
    await click();
    await sleep(300);
  }
  {
    // code-server is a 457 MB Node app; under TCG load its startup can
    // outrun the boot poll, so a single `code status` may catch it
    // before it is serving. Retry for up to ~120 s before failing.
    const deadline = Date.now() + 120000;
    let exec = null;
    let hit = null;
    while (!hit && Date.now() < deadline) {
      const r = await termCmd(
        "code status",
        /TERMINAL code-status running=yes serving=yes terminal-shell=\/usr\/local\/bin\/sevyn/,
      );
      exec = r.exec || exec;
      hit = r.hit;
      if (!hit && Date.now() < deadline) await sleep(5000);
    }
    check("terminal: `code status` runs (EXEC 0)", !!exec, exec || "");
    check(
      "terminal: Sevyn Code running + serving, terminal is the Sevyn CLI",
      !!hit,
      hit || "",
    );
  }
  {
    const { exec, hit } = await termCmd(
      "files cat /root/.local/share/code-server/User/settings.json",
      /TERMINAL settings-json defaultProfile=sevyn/,
    );
    check("terminal: `files cat` runs (EXEC 0)", !!exec, exec || "");
    check("terminal: code-server settings defaultProfile is sevyn", !!hit, hit || "");
  }
  {
    const { exec, hit } = await termCmd(
      "update status",
      /TERMINAL update-status channel=nightly/,
    );
    check("terminal: `update status` runs (EXEC 0)", !!exec, exec || "");
    check("terminal: update channel starts at nightly", !!hit, hit || "");
  }
  // Create the directory + file the Files app will open.
  {
    const { exec } = await termCmd("files mkdir /data/m4-files-test");
    check("terminal: `files mkdir /data/m4-files-test` runs", !!exec, exec || "");
  }
  {
    const { exec } = await termCmd("files write /data/m4-files-test/hello.txt hello m4");
    check("terminal: `files write` runs", !!exec, exec || "");
  }

  // 3. Shell recovery: kill the shell from the Terminal, prove the
  // shell is gone from the screen, then start it back.
  {
    const { exec } = await termCmd("shell kill");
    check("terminal: `shell kill` runs (EXEC 0)", !!exec, exec || "");
    await sleep(2000);
    const shotDead = await shot(b.qmp, join(OUT, "m4-shot-shell-dead.ppm"));
    const deadTop = countColor(shotDead, 52, 54, 59, 10, {
      x0: 0,
      y0: 0,
      x1: shotDead.width,
      y1: 32,
    });
    // The dock is a floating glass pill now, so its glass interior
    // (52,54,59) — over the default wallpaper's flat base #06080F —
    // IS distinguishable from Weston's desktop background
    // (16,16,16) at tolerance 10 — but the dock is still proven gone
    // by its tiles, which vanish with the shell: the first dock tile
    // is Browser blue #0ea5e9 (64x64 since the dock redesign).
    const deadTile = countColor(shotDead, 14, 165, 233, 12, {
      x0: 0,
      y0: 672,
      x1: shotDead.width,
      y1: 768,
    });
    check(
      "recovery: top bar + dock gone after `shell kill`",
      deadTop < 1000 && deadTile < 100,
      `topBar=${deadTop} dockTileBlue=${deadTile}`,
    );
    // Re-focus the Terminal input (the surface stays up; the click
    // re-activates it after the shell died).
    const shotTerm2 = await shot(b.qmp, join(OUT, "m4-shot-terminal-2.ppm"));
    const termHeader2 = findWindowHeader(shotTerm2);
    check("recovery: Terminal window still up after kill", !!termHeader2);
    if (termHeader2) {
      await moveTo(
        termHeader2.left + 200,
        termHeader2.top + 482,
        shotTerm2.width,
        shotTerm2.height,
      );
      await sleep(300);
      await click();
      await sleep(300);
    }
    const start = await termCmd("shell start");
    check("terminal: `shell start` runs (EXEC 0)", !!start.exec, start.exec || "");
    const imgBack = await screenSettled(b, 60000);
    check(
      "recovery: shell back on screen after `shell start`",
      !!imgBack,
      imgBack ? `${imgBack.width}x${imgBack.height}` : "no settled frame in 60s",
    );
  }
  {
    const closed = await appdCmd(b, "CLOSE terminal", /APPD CLOSE OK terminal/);
    check("terminal: CLOSE accepted", !!closed, closed || "");
  }

  // 4. Settings: launch, Tab to Stable + Enter, verify the persisted
  // channel over the updater's control serial; then back to nightly.
  // The before-frame is the finder's proof the window appeared for
  // this launch (see findWindowHeader).
  const shotBeforeSettings = await shot(b.qmp, join(OUT, "m4-shot-before-settings.ppm"));
  {
    const launched = await appdCmd(b, "LAUNCH settings", /APPD LAUNCH OK settings/);
    check("settings: LAUNCH accepted", !!launched, launched || "");
    const appReady = await waitForLog(
      b.logPath,
      /HOST app running \(SEVYNOS_M3_APP_READY\) settings/,
      30000,
    );
    check("settings: host ready in its own runtime", !!appReady);
  }
  // The Settings window's top band is its body colour (see
  // findWindowHeader — no frame is drawn in this guest).
  // Click the window's top area to activate the surface.
  // The first frame can lag APP_READY by more than the old 800ms
  // sleep under TCG load (PR #98's M4 run: no window at all in the
  // first shot, then the Tab fallback below walked the dock and
  // launched Calendar) — retry the screenshot up to 3x before
  // giving up, so a slow first paint doesn't cascade.
  let shotSettings = null;
  let settingsHeader = null;
  for (let attempt = 0; attempt < 3 && !settingsHeader; attempt++) {
    if (attempt > 0) await sleep(1000);
    else await sleep(800);
    shotSettings = await shot(b.qmp, join(OUT, "m4-shot-settings.ppm"));
    settingsHeader = findWindowHeader(shotSettings, shotBeforeSettings);
  }
  check("settings: window on screen (header found)", !!settingsHeader);
  if (settingsHeader) {
    await moveTo(
      settingsHeader.left + 100,
      settingsHeader.top + 20,
      shotSettings.width,
      shotSettings.height,
    );
    await sleep(300);
    await click();
    await sleep(300);
  }
  // M9: the Wi-Fi section comes first in Settings, so its Scan button
  // is focusable before the channel buttons — the focus order is now
  // [X, Scan, Nightly, Stable, Sync Now, Timezone, Apply, echo-ai,
  // plan-ai] (#134's Date & Time section sits after the channel
  // buttons, adding Sync Now, the timezone input, and Apply there),
  // and Tab x5 lands on Nightly, not Stable. Click the Stable button
  // directly: before
  // Stable applies, the channel is nightly, so Stable is the inactive
  // #374151 button and Nightly is the active #fafafa one — the
  // leftmost inactive button IS Stable. Scan for it by colour (the
  // row's exact y shifts between images), falling back to Tab x6 from
  // no-focus.
  const beforeStable = logLines(b.logPath).length;
  let clickedStable = false;
  if (settingsHeader) {
    const btn = findInactiveChannelButton(shotSettings, settingsHeader);
    if (btn) {
      await moveTo(btn.x, btn.y, shotSettings.width, shotSettings.height);
      await sleep(300);
      await click();
      await sleep(300);
      clickedStable = true;
    }
  }
  if (!clickedStable) {
    // Fallback: Tab x6 -> Stable (—, ▢, X, Scan, Nightly, Stable).
    await key("tab");
    await key("tab");
    await key("tab");
    await key("tab");
    await key("tab");
    await key("tab");
    await key("ret");
  }
  {
    const hit = await waitForLog(
      b.logPath,
      /SETTINGS channel=stable/,
      15000,
      beforeStable,
    );
    check("settings: Stable applies (SETTINGS channel=stable)", !!hit, hit || "");
    const st = await updCmd(b, "STATUS", /UPDATE STATUS .* channel=stable /);
    check("settings: persisted channel reads back as stable", !!st, st || "");
  }
  // Back to nightly — by CLICKING the Nightly button, not by counting
  // Tabs across the wrap. The Tab path flaked in CI (PR #91's
  // standalone M4 run): one Tab was lost under TCG load, focus landed
  // on X, and Enter closed the window instead of applying nightly —
  // no SETTINGS line at all, and the CLOSE after it failed because
  // the window was already gone. A pointer click cannot land on the
  // wrong button when it finds the button by colour: after Stable
  // applies, Nightly is the inactive #374151 button and Stable is the
  // active #fafafa one, so the leftmost inactive button IS Nightly.
  // M9: scan for the button instead of a hardcoded offset (+76, +135)
  // — the offset missed on the M4.5 image (different layout), which
  // is why the M4 regression failed there while standalone M4 passed.
  // The window was proven up for the Stable step, but a fresh shot
  // can still miss it (slow paint / dropped present under TCG load —
  // the wallpaper PR's M4.5 run: the window was absent from the first
  // nightly shot with no input in between). Retry the screenshot up
  // to 3x before concluding the window is gone, like the Settings
  // launch above. NEVER fall back to the Stable step's header: a
  // stale header makes the finder scan the bare desktop and the
  // "window still up" check pass falsely — and there is NO Tab
  // fallback here either. The Tab path from Stable to Nightly is
  // focus-order-dependent (the wallpaper PR's Appearance section
  // appends 4 style buttons after Apply, so the count moved again),
  // and when the window is gone the Tabs walk the SHELL's focus list
  // instead: the wallpaper PR's run Tabbed x4 onto the Browser tile
  // (the two new desktop actions sit before the dock) and launched
  // the browser instead of applying nightly. If the click finder
  // misses the button, the waitForLog below fails honestly.
  const beforeNightly = logLines(b.logPath).length;
  let shotNightly = null;
  let nightlyHeader = null;
  for (let attempt = 0; attempt < 3 && !nightlyHeader; attempt++) {
    if (attempt > 0) await sleep(1000);
    shotNightly = await shot(b.qmp, join(OUT, "m4-shot-settings-nightly.ppm"));
    nightlyHeader = findWindowHeader(shotNightly);
  }
  if (nightlyHeader) {
    const btn = findInactiveChannelButton(shotNightly, nightlyHeader);
    if (btn) {
      await moveTo(btn.x, btn.y, shotNightly.width, shotNightly.height);
      await sleep(300);
      await click();
      await sleep(300);
    }
  }
  check("settings: Settings window still up for the nightly step", !!nightlyHeader);
  {
    const hit = await waitForLog(
      b.logPath,
      /SETTINGS channel=nightly/,
      15000,
      beforeNightly,
    );
    check("settings: Nightly applies (SETTINGS channel=nightly)", !!hit, hit || "");
    const st = await updCmd(b, "STATUS", /UPDATE STATUS .* channel=nightly /);
    check("settings: persisted channel reads back as nightly", !!st, st || "");
  }
  {
    const closed = await appdCmd(b, "CLOSE settings", /APPD CLOSE OK settings/);
    check("settings: CLOSE accepted", !!closed, closed || "");
  }

  // 5. Files: launch, verify the real /data listing, navigate into
  // the directory the Terminal created.
  // The before-frame is the finder's proof the window appeared for
  // this launch (see findWindowHeader).
  const shotBeforeFiles = await shot(b.qmp, join(OUT, "m4-shot-before-files.ppm"));
  {
    const launched = await appdCmd(b, "LAUNCH files", /APPD LAUNCH OK files/);
    check("files: LAUNCH accepted", !!launched, launched || "");
    const appReady = await waitForLog(
      b.logPath,
      /HOST app running \(SEVYNOS_M3_APP_READY\) files/,
      30000,
    );
    check("files: host ready in its own runtime", !!appReady);
  }
  await sleep(800);
  {
    const listed = await waitForLog(b.logPath, /FILES listed \/data \(\d+\)/, 15000);
    check("files: lists the real /data directory", !!listed, listed || "");
  }
  const shotFiles = await shot(b.qmp, join(OUT, "m4-shot-files.ppm"));
  // The Files window's top band is its body colour (see
  // findWindowHeader — no frame is drawn in this guest).
  // Click the window's top area to activate the surface.
  const filesHeader = findWindowHeader(shotFiles, shotBeforeFiles);
  check("files: window on screen (header found)", !!filesHeader);
  if (filesHeader) {
    await moveTo(
      filesHeader.left + 100,
      filesHeader.top + 20,
      shotFiles.width,
      shotFiles.height,
    );
    await sleep(300);
    await click();
    await sleep(300);
  }
  // Navigate by pointer, not by Tab. The old probe counted Tabs from
  // an assumed no-focus position, but its only focus reset — clicking
  // the header title — lands on a non-focusable node (nodeId -1) and
  // never resets focus, so Tabs drifted through the chrome and
  // eventually Entered the X button, closing Files (m4 job
  // 142057787794). Pointer clicks do not depend on keyboard focus.
  // List geometry (Files.tsx: LIST_TOP + LIST_PAD_TOP, ROW_HEIGHT
  // 36, the ".." row takes the first row slot): the ".." row centre
  // is header.bottom + 55 and entry `entry`'s centre is one row
  // below it per entry — header.bottom + 91 + 36 * entry. The
  // offsets are 40 less than the old frame-model ones: the client
  // starts at the window top here (no frame — see
  // findWindowHeader), so LIST_TOP + LIST_PAD_TOP + ROW_HEIGHT / 2
  // (= 68 + 8 + 18 = 94) below the window top is the ".." centre,
  // i.e. header.bottom (top + 39) + 55. Measured on the failing
  // run's m4-shot-files.ppm: ".." at window +94, entries at +130,
  // +166, +202 (36px pitch). The ".."
  // click at (260, 134) in job 142057787794 and the icon-tile bands
  // in m4-shot-files.ppm confirm the 36px pitch. A fresh screenshot
  // is taken before every geometry-dependent click: the saved frame
  // and the live frame disagreed once (stale QMP screendump), so no
  // header from an earlier shot is ever reused. First click selects
  // the row, second opens it (tap-to-select, tap-again-to-open —
  // pressEntry's model); `FILES listed /data/<name> (...)` says
  // which directory opened. A file row never navigates, so a short
  // probe timeout means "file, move on". A wrong directory is left
  // via the ".." row, clicked by geometry from a fresh shot. One
  // re-click covers a single lost press (the m2 lost-press family);
  // the probe is bounded: /data is a handful of entries.
  const MAX_ENTRIES = 16;
  let navigated = null;
  let tried = 0;
  let wrongCount = null;
  let probeError = null;
  for (
    let entry = 0;
    entry < MAX_ENTRIES && !navigated && !wrongCount && !probeError;
    entry++
  ) {
    // Fresh frame for this row: fail fast if the Files window is
    // gone instead of clicking the desktop for 13 more iterations.
    const shotEntry = await shot(b.qmp, join(OUT, "m4-shot-files.ppm"));
    const entryHeader = findWindowHeader(shotEntry);
    if (!entryHeader) {
      probeError = "Files window closed during probe";
      break;
    }
    tried++;
    const rowY = entryHeader.bottom + 91 + 36 * entry;
    const before = logLines(b.logPath).length;
    // First click selects the row; the second opens it
    // (tap-to-select, tap-again-to-open — the #122 port's model).
    await moveTo(entryHeader.left + 260, rowY, shotEntry.width, shotEntry.height);
    await sleep(300);
    await click();
    await sleep(300);
    await click();
    await sleep(300);
    let hit = await waitForLog(
      b.logPath,
      /FILES listed \/data\/([^ ]+) \((\d+)\)/,
      8000,
      before,
    );
    if (!hit) {
      // No navigation: either a file row, or one press was lost.
      // One re-click from a fresh shot tells them apart — a lost
      // press opens the directory on the re-click, a file row never
      // navigates.
      const shotRetry = await shot(b.qmp, join(OUT, "m4-shot-files.ppm"));
      const retryHeader = findWindowHeader(shotRetry);
      if (!retryHeader) {
        probeError = "Files window closed during probe";
        break;
      }
      await moveTo(
        retryHeader.left + 260,
        retryHeader.bottom + 91 + 36 * entry,
        shotRetry.width,
        shotRetry.height,
      );
      await sleep(300);
      await click();
      await sleep(300);
      hit = await waitForLog(
        b.logPath,
        /FILES listed \/data\/([^ ]+) \((\d+)\)/,
        8000,
        before,
      );
    }
    if (!hit) continue;
    const [, name, count] = /FILES listed \/data\/([^ ]+) \((\d+)\)/.exec(hit);
    if (name === "m4-files-test" && count === "1") {
      navigated = hit;
      break;
    }
    if (name === "m4-files-test") {
      wrongCount = hit;
      break;
    }
    // Wrong directory — go back up via the ".." row (first list row),
    // clicked by geometry from a fresh shot, with one re-click for a
    // lost press.
    let back = null;
    for (let upTry = 0; upTry < 2 && !back && !probeError; upTry++) {
      const shotUp = await shot(b.qmp, join(OUT, "m4-shot-files-up.ppm"));
      const upHeader = findWindowHeader(shotUp);
      if (!upHeader) {
        probeError = "Files window closed during probe";
        break;
      }
      const beforeUp = logLines(b.logPath).length;
      await moveTo(
        upHeader.left + 260,
        upHeader.bottom + 55,
        shotUp.width,
        shotUp.height,
      );
      await sleep(300);
      await click();
      await sleep(300);
      back = await waitForLog(b.logPath, /FILES listed \/data \(\d+\)/, 10000, beforeUp);
    }
    if (!back && !probeError) {
      probeError = `could not return to /data from ${name}`;
      break;
    }
  }
  check(
    "files: navigates into m4-files-test (1 entry)",
    !!navigated,
    navigated ||
      wrongCount ||
      probeError ||
      `probed ${tried} entr${tried === 1 ? "y" : "ies"} without opening m4-files-test`,
  );
  {
    const closed = await appdCmd(b, "CLOSE files", /APPD CLOSE OK files/);
    check("files: CLOSE accepted", !!closed, closed || "");
  }

  // Final frame + clean poweroff.
  const shotFinal = join(OUT, "m4-shot-final.ppm");
  const imgFinal = await shot(b.qmp, shotFinal);
  const fTop = countColor(imgFinal, 52, 54, 59, 10, {
    x0: 0,
    y0: 0,
    x1: imgFinal.width,
    y1: 32,
  });
  const fDock = countColor(imgFinal, 52, 54, 59, 10, {
    x0: 0,
    y0: 672,
    x1: imgFinal.width,
    y1: 768,
  });
  check(
    "screen: shell still visible at end",
    fTop > 10000 && fDock > 2000,
    `topBar=${fTop} dockBg=${fDock}`,
  );
  b.ctl.write("POWEROFF\n");
  const exited = await waitExit(b, 30000);
  check("shutdown: guest powers off on request", exited);
  closeBoot(b);
  finish(
    checks.every((c) => c.ok),
    { screen: { width: imgFinal.width, height: imgFinal.height } },
  );
}

function finish(ok, extra = {}) {
  const result = {
    pass: ok,
    duration_s: Number(((Date.now() - started) / 1000).toFixed(1)),
    checks,
    ...extra,
  };
  writeFileSync(join(OUT, "m4-check.json"), JSON.stringify(result, null, 2));
  console.log(ok ? "M4 CHECK PASSED" : "M4 CHECK FAILED");
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error("M4 check crashed:", e);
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
    writeFileSync(join(OUT, "m4-check.json"), JSON.stringify(result, null, 2));
  } catch {}
  process.exit(1);
});
