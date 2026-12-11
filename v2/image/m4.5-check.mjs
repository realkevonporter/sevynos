// M4.5 check: boot the SevynOS v2 M4.5 image in QEMU and prove the
// milestone — the AI connector.
//
//   1. Boot: SEVYNOS_M4_5_READY + AID READY (backends keyword-ai,
//      planner-ai, selected keyword-ai) + the M4 stack still intact
//      (SEVYNOS_M4_READY, code-server serving, slot marked good).
//      The shell is on screen (top bar + dock settled), appd answers
//      PING, aid answers PING on its control serial.
//   2. Backend A (keyword-ai, the default) via the Terminal: `ai
//      status` selects keyword-ai; `ai ask set volume 42` drives a
//      system value through the permission (STATUSD SET + the shell
//      tray repaints); `ai ask launch files` launches an app through
//      the permission (APPD LAUNCH OK + the Files window on screen).
//   3. The permission boundary: `ai ask uninstall files and reboot`
//      is refused (allowed=0 denied=2, AID DENIED lines for
//      app.uninstall + system.reboot), nothing reaches appd, and
//      files is still installed.
//   4. Swap through the Settings UI: the AI Assistant pane is opened
//      from the sidebar, then the planner-ai pill is clicked (found by
//      colour); the SETTINGS ai=planner-ai log line, and the aid control
//      serial reads the new selection back (STATUS).
//   5. Backend B (planner-ai) via the Terminal, same boot, no rebuild:
//      `ai ask list open files and set the volume to 55` plans the goal
//      differently (allowed=3: LIST + LAUNCH + SET) and drives it.
//   6. Backend C (muse-ai, P0) via the Terminal: a fake key is saved
//      (`ai key --file`), muse-ai is selected, and `ai ask launch
//      files` drives the mock Muse API on loopback (sevyn.mockmuse=1)
//      — the mock logs the request, the backend returns the tool
//      call, the daemon allows it (allowed=1) and appd launches
//      Files. Without a key the backend fails closed (allowed=0).
//   7. Clean poweroff.
//
// Input is driven with QMP input-send-event (usb-tablet for absolute
// pointer, PS/2 keyboard). Screendumps use QMP screendump in PPM
// format. statusd takes commands on the first control serial (ttyS1);
// appd takes LAUNCH/CLOSE/LIST on the second (ttyS2); the updater
// takes STATUS/CHECK/APPLY on the third (ttyS3); aid takes
// PING/LIST/SELECT/STATUS/ASK on the fourth (ttyS4). Results go to
// m4.5-check.json; boot logs, screendumps and the data disk stay in
// the build dir as artifacts.
//
// Usage: node v2/image/m4.5-check.mjs
// Env: SEVYN_V2_BUILD_DIR (default v2/image/build),
//      SEVYN_V2_M4_5_TIMEOUT (seconds, default 900).
import { spawn, execFile } from "node:child_process";
import { createWriteStream, existsSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = process.env.SEVYN_V2_BUILD_DIR || join(ROOT, "image", "build");
const DISK = join(OUT, "m4.5-data.img");
const TIMEOUT_S = Number(process.env.SEVYN_V2_M4_5_TIMEOUT || 900);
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
  // Drop the phantom empty element split() leaves when the file ends
  // with a newline; without this, every `before = logLines().length`
  // offset is one too large and the first line appended after the
  // offset is skipped. That hid the single (non-duplicated)
  // MUSE-MOCK POST line from the muse-ai check while the duplicated
  // APPD lines beside it were still found by their second copy.
  const lines = readLog(path).split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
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

// Two-pane redesign: the AI backends live in the AI Assistant pane
// as discrete option pills — 32px tall, the active pill
// accent-filled, the inactive ones hover-filled (#374151 in dark
// mode). The pills sit in one row: keyword-ai (active), Muse, planner-ai.
// Find the pills row (the topmost #374151 run in the band below the
// pane title) and take its LAST run — planner-ai, the rightmost
// inactive pill. The band is the content pane only (x from the
// sidebar's right edge), so the sidebar's search input (also
// #374151) never matches; the key-entry buttons below the pills sit
// outside the band. Measured on the mock render: pills app y
// 98..130 (planner-ai pill wider than the old stub label;
// the colour-run finder measures it live). Returns
// the pill centre {x, y} or null.
function findPlannerAiButton(img, header) {
  const { width: W, pixels } = img;
  const y0 = header.top + 100;
  const y1 = header.top + 260;
  const x0 = header.left + 220;
  const x1 = header.left + 700;
  for (let y = y0; y < y1; y++) {
    let lastRun = null;
    let runStart = -1;
    let runEnd = -1;
    for (let x = x0; x <= x1; x++) {
      let isBtn = false;
      if (x < x1) {
        const i = (y * W + x) * 3;
        isBtn =
          Math.abs(pixels[i] - 55) <= 10 &&
          Math.abs(pixels[i + 1] - 65) <= 10 &&
          Math.abs(pixels[i + 2] - 81) <= 10;
      }
      if (isBtn) {
        if (runStart < 0) runStart = x;
        runEnd = x;
      } else if (runStart >= 0) {
        if (runEnd - runStart >= 40) {
          lastRun = { x: Math.round((runStart + runEnd) / 2), y };
        }
        runStart = -1;
        runEnd = -1;
      }
    }
    if (lastRun) {
      lastRun.y = y + 16;
      return lastRun;
    }
  }
  return null;
}

// --- QMP client ---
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
  const kern = join(OUT, `m4.5-boot-${tag}-vmlinuz`);
  const initrd = join(OUT, `m4.5-boot-${tag}-initramfs.cpio.gz`);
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
  const logPath = join(OUT, `m4.5-boot-${tag}.log`);
  writeFileSync(logPath, "");
  const logStream = createWriteStream(logPath, { flags: "w" });
  const ctlSock = join(OUT, `m4.5-${tag}-ctl.sock`);
  const appdSock = join(OUT, `m4.5-${tag}-appd.sock`);
  const updSock = join(OUT, `m4.5-${tag}-upd.sock`);
  const aidSock = join(OUT, `m4.5-${tag}-aid.sock`);
  const qmpSock = join(OUT, `m4.5-${tag}-qmp.sock`);
  const qemu = spawn(
    QEMU,
    [
      "-machine",
      `q35,accel=${ACCEL}`,
      "-m",
      // 4096 (was 2048): the M5 image carries Chromium + code-server,
      // so its initramfs cannot decompress in 2 GB — the guest
      // panics with 'VFS: Unable to mount root fs'. The m5-check
      // already boots the same image at -m 4096.
      "4096",
      "-smp",
      "2",
      "-kernel",
      kern,
      "-initrd",
      initrd,
      "-append",
      // sevyn.mockmuse=1 starts the mock Muse API on loopback
      // (127.0.0.1:7071) for the muse-ai section below, and
      // sevyn.mockrelay=1 starts the mock relay for the §9 relay
      // section — test doubles, never system services.
      `console=ttyS0 sevyn.slot=${bootSlot} sevyn.mockmuse=1 sevyn.mockrelay=1 sevyn.onboarding=0`,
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
      // The AI daemon's control serial (ttyS4): PING/LIST/SELECT/
      // STATUS/ASK, replies as AID log lines on the console. QEMU's
      // q35 machine caps ISA serial ports at 4 (ttyS0-3 are already
      // taken), so aid rides a PCI serial card — the guest kernel
      // has 8250_pci built in, and PCI UARTs enumerate as ttyS4+.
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
  const qmpPath = join(OUT, `m4.5-${b.tag}-qmp.sock`);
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
  b.ctl = await connect(join(OUT, `m4.5-${b.tag}-ctl.sock`));
  b.appd = await connect(join(OUT, `m4.5-${b.tag}-appd.sock`));
  b.upd = await connect(join(OUT, `m4.5-${b.tag}-upd.sock`));
  b.aid = await connect(join(OUT, `m4.5-${b.tag}-aid.sock`));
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
}

// Wait for the M4.5 boot markers on the console. SEVYNOS_M4_5_READY
// is last in init (after the AI probe), so waiting for it first
// implies the M4 markers are already in the log.
async function waitReady(b, version) {
  const ready45 = await waitForLog(b.logPath, /SEVYNOS_M4_5_READY/, 300000);
  if (!ready45) return null;
  const aidReady = await waitForLog(
    b.logPath,
    /AID ready .*backends=keyword-ai,muse-ai,planner-ai selected=keyword-ai/,
    30000,
  );
  const ready = await waitForLog(b.logPath, /SEVYNOS_M4_READY/, 30000);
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
  return { ready45, aidReady, ready, marker, serving, good };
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

// Drive aid over its control serial; replies arrive as AID log
// lines on the console (the boot log).
async function aidCmd(b, cmd, pattern, timeoutMs = 15000) {
  const before = logLines(b.logPath).length;
  b.aid.write(cmd + "\n");
  return waitForLog(b.logPath, pattern, timeoutMs, before);
}

// Count pixels that differ between two frames inside a box (any
// channel > 10 apart). The tray repaint check: the volume text in
// the shell's top bar changes when the AI sets a new volume, so the
// top-bar region must differ between the before/after shots.
function diffPixels(a, b, box) {
  const { width: W, pixels: pa } = a;
  const { pixels: pb } = b;
  let n = 0;
  for (let y = box.y0; y < box.y1; y++) {
    for (let x = box.x0; x < box.x1; x++) {
      const i = (y * W + x) * 3;
      if (
        Math.abs(pa[i] - pb[i]) > 10 ||
        Math.abs(pa[i + 1] - pb[i + 1]) > 10 ||
        Math.abs(pa[i + 2] - pb[i + 2]) > 10
      ) {
        n++;
      }
    }
  }
  return n;
}

// Poll screendumps until the top bar differs from `before` by more
// than `minDiff` pixels (the shell repainted the tray), or time out.
async function trayRepainted(b, before, minDiff = 50, timeoutMs = 10000) {
  const shotPath = join(OUT, `m4.5-shot-tray.ppm`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const img = await shot(b.qmp, shotPath);
      const d = diffPixels(before, img, {
        x0: 0,
        y0: 0,
        x1: img.width,
        y1: 32,
      });
      if (d > minDiff) return d;
    } catch {
      // No readable frame yet; keep polling.
    }
    await sleep(1000);
  }
  return 0;
}

// Poll screendumps until the top bar + dock appear (the shell's first
// present can lag the mount by seconds under TCG; the m2-check
// render-timing flake). Returns the settled frame or null.
async function screenSettled(b, timeoutMs = 30000) {
  const shotPath = join(OUT, `m4.5-shot-${b.tag}.ppm`);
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
        `error: missing ${join(OUT, f)} — run v2/image/build-m4.5-image.sh first`,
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
  check("boot: AI daemon ready (SEVYNOS_M4_5_READY)", !!r1?.ready45);
  check(
    "boot: aid found both backends, keyword-ai selected",
    !!r1?.aidReady,
    r1?.aidReady || "(no AID READY line)",
  );
  check("boot: M4 stack intact (SEVYNOS_M4_READY)", !!r1?.ready);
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
  {
    const pong = await aidCmd(b, "PING", /AID PONG/);
    check("boot: aid answers PING on its control serial", !!pong);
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
      if (!qc) throw new Error(`m4.5-check: no QKeyCode for ${JSON.stringify(ch)}`);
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
      // 60 s, not 30: typing a long command under TCG is slow (each
      // QMP key event is a round trip), and the ASK itself spawns a
      // host for the LAUNCH before the exec returns.
      60000,
      before,
    );
    let hit = null;
    if (marker) {
      hit = await waitForLog(b.logPath, marker, 15000, before);
    }
    return { exec, hit };
  };

  // 2. Backend A (keyword-ai, the default) via the Terminal.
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
  const shotTerm = await shot(b.qmp, join(OUT, "m4.5-shot-terminal.ppm"));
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
    const { exec, hit } = await termCmd(
      "ai status",
      /TERMINAL ai-status selected=keyword-ai/,
    );
    check("ai-a: `ai status` runs (EXEC 0)", !!exec, exec || "");
    check("ai-a: keyword-ai is the selected backend", !!hit, hit || "");
  }
  // The tray repaint check needs a settled before-shot of the top bar
  // (taken now, with the volume still at its boot value).
  const imgBeforeVol = await shot(b.qmp, join(OUT, "m4.5-shot-tray-before.ppm"));
  {
    const { exec, hit } = await termCmd(
      "ai ask set volume 42",
      /TERMINAL ai-ask allowed=1 denied=0/,
    );
    check("ai-a: `ai ask set volume 42` runs (EXEC 0)", !!exec, exec || "");
    check("ai-a: keyword-ai allowed the SET (allowed=1 denied=0)", !!hit, hit || "");
    const setLine = await waitForLog(b.logPath, /STATUSD SET volume 42/, 15000);
    check("ai-a: statusd got SET volume 42", !!setLine, setLine || "");
    const repainted = await trayRepainted(b, imgBeforeVol);
    check(
      "ai-a: shell tray repainted on the new volume",
      repainted > 50,
      `changed=${repainted}px`,
    );
  }
  // The before-frame is the finder's proof the Files window
  // appeared for this launch (see findWindowHeader).
  const shotBeforeFilesA = await shot(b.qmp, join(OUT, "m4.5-shot-before-files-a.ppm"));
  {
    // Capture `before` first: the launch wait must find THIS launch,
    // not the stale line from the earlier step (waitForLog defaults
    // to searching the whole log).
    const beforeLaunch = logLines(b.logPath).length;
    const { exec, hit } = await termCmd(
      "ai ask launch files",
      /TERMINAL ai-ask allowed=1 denied=0/,
    );
    check("ai-a: `ai ask launch files` runs (EXEC 0)", !!exec, exec || "");
    check("ai-a: keyword-ai allowed the LAUNCH (allowed=1 denied=0)", !!hit, hit || "");
    const launched = await waitForLog(
      b.logPath,
      // launch_app logs this for every launch, whatever path drove
      // it. (The "APPD LAUNCH OK" line is control-serial-only; a
      // socket launch — the path the AI daemon uses — replies OK
      // launched without logging it.)
      /APPD launched files \(pid \d+\)/,
      15000,
      beforeLaunch,
    );
    check("ai-a: appd launched files for the AI", !!launched, launched || "");
    // Wait for the app to mount in its own runtime BEFORE the shot:
    // the LAUNCH line fires when appd forks the host, and the window
    // does not exist until the bundle loads and presents (the first
    // run's 800 ms sleep raced it).
    const appReady = await waitForLog(
      b.logPath,
      /HOST app running \(SEVYNOS_M3_APP_READY\) files/,
      30000,
      beforeLaunch,
    );
    check("ai-a: Files host ready in its own runtime", !!appReady);
  }
  await sleep(800);
  const shotFilesA = await shot(b.qmp, join(OUT, "m4.5-shot-files-a.ppm"));
  // The Files window's top band is its body colour (see
  // findWindowHeader — no frame is drawn in this guest).
  const filesHeaderA = findWindowHeader(shotFilesA, shotBeforeFilesA);
  check("ai-a: Files window on screen after the AI launch", !!filesHeaderA);
  {
    const closed = await appdCmd(b, "CLOSE files", /APPD CLOSE OK files/);
    check("ai-a: CLOSE files accepted", !!closed, closed || "");
  }

  // 3. The permission boundary: uninstall + reboot are refused, and
  // nothing outside the grant ever reaches appd. Re-click the
  // Terminal input first: closing Files stole keyboard focus, and
  // typing straight after the CLOSE drops the first keystrokes (the
  // first run lost "ai " this way and executed a bare `ask`).
  const shotTermB = await shot(b.qmp, join(OUT, "m4.5-shot-terminal-b.ppm"));
  const termHeaderB = findWindowHeader(shotTermB);
  check("boundary: Terminal window still up for the boundary step", !!termHeaderB);
  if (termHeaderB) {
    await moveTo(
      termHeaderB.left + 200,
      termHeaderB.top + 482,
      shotTermB.width,
      shotTermB.height,
    );
    await sleep(300);
    await click();
    await sleep(300);
  }
  {
    const before = logLines(b.logPath).length;
    const { exec, hit } = await termCmd(
      "ai ask uninstall files and reboot",
      /TERMINAL ai-ask allowed=0 denied=2/,
    );
    check(
      "boundary: `ai ask uninstall files and reboot` runs (EXEC 0)",
      !!exec,
      exec || "",
    );
    check(
      "boundary: nothing allowed, both refused (allowed=0 denied=2)",
      !!hit,
      hit || "",
    );
    const deniedUn = await waitForLog(
      b.logPath,
      /AID DENIED keyword-ai UNINSTALL files \(app\.uninstall\)/,
      15000,
      before,
    );
    check("boundary: UNINSTALL refused as app.uninstall", !!deniedUn, deniedUn || "");
    const deniedRb = await waitForLog(
      b.logPath,
      /AID DENIED keyword-ai REBOOT \(system\.reboot\)/,
      15000,
      before,
    );
    check("boundary: REBOOT refused as system.reboot", !!deniedRb, deniedRb || "");
    const afterLines = logLines(b.logPath).slice(before);
    check(
      "boundary: nothing reached appd (no APPD UNINSTALL)",
      !afterLines.some((l) => /APPD UNINSTALL/.test(l)),
    );
    // The control-serial LIST logs "APPD LIST <id>|..." per app on
    // the console (the socket reply format "APP <id>|..." never
    // reaches the log).
    const listed = await appdCmd(b, "LIST", /APPD LIST files\|/);
    check("boundary: files is still installed", !!listed, listed || "");
  }

  // 4. Swap through the Settings UI: click planner-ai in the AI Assistant
  // pane, then read the new selection back over the aid control serial.
  // The before-frame is the finder's proof the window appeared for
  // this launch (see findWindowHeader).
  const shotBeforeSettings = await shot(
    b.qmp,
    join(OUT, "m4.5-shot-before-settings.ppm"),
  );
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
  await sleep(800);
  const shotSettings = await shot(b.qmp, join(OUT, "m4.5-shot-settings.ppm"));
  // The Settings window's top band is its body colour (see
  // findWindowHeader — no frame is drawn in this guest).
  // Click the window's top area to activate the surface.
  const settingsHeader = findWindowHeader(shotSettings, shotBeforeSettings);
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
  // Two-pane redesign: the AI backends live in the AI Assistant pane,
  // not the default Wi-Fi pane — click its sidebar row first (row
  // centre measured on the mock render: app (110, 364), i.e. 404px
  // below the window top with the 40px title bar), then re-shoot and
  // click the planner-ai pill found by colour. Click, don't Tab-count:
  // M4's own comments document Tab-counting flaking under TCG load,
  // and the focus order changed with the redesign (the sidebar search
  // + 16 nav rows precede the content pane). If the finder misses the
  // pill, the waitForLog below fails honestly — no Tab fallback.
  if (settingsHeader) {
    await moveTo(
      settingsHeader.left + 110,
      settingsHeader.top + 404,
      shotSettings.width,
      shotSettings.height,
    );
    await sleep(300);
    await click();
    await sleep(300);
  }
  {
    const before = logLines(b.logPath).length;
    const shotAi = await shot(b.qmp, join(OUT, "m4.5-shot-settings-ai.ppm"));
    const aiHeader = findWindowHeader(shotAi, shotBeforeSettings);
    if (aiHeader) {
      const btn = findPlannerAiButton(shotAi, aiHeader);
      if (btn) {
        await moveTo(btn.x, btn.y, shotAi.width, shotAi.height);
        await sleep(300);
        await click();
        await sleep(300);
      }
    }
    const hit = await waitForLog(b.logPath, /SETTINGS ai=planner-ai/, 15000, before);
    check("settings: planner-ai applies (SETTINGS ai=planner-ai)", !!hit, hit || "");
    const st = await aidCmd(
      b,
      "STATUS",
      /AID STATUS selected=planner-ai backends=keyword-ai,muse-ai,planner-ai/,
    );
    check("settings: aid reads the new selection back (STATUS)", !!st, st || "");
  }
  {
    const closed = await appdCmd(b, "CLOSE settings", /APPD CLOSE OK settings/);
    check("settings: CLOSE accepted", !!closed, closed || "");
  }

  // 5. Backend B (planner-ai) via the Terminal: same boot, no rebuild,
  // no code change — the same connector, a different AI.
  const shotTerm2 = await shot(b.qmp, join(OUT, "m4.5-shot-terminal-2.ppm"));
  const termHeader2 = findWindowHeader(shotTerm2);
  check("ai-b: Terminal window still up after the swap", !!termHeader2);
  if (termHeader2) {
    // Re-focus the Terminal input (Settings was on top).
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
  // The before-frame is the finder's proof the Files window
  // appeared for this launch (see findWindowHeader).
  const shotBeforeFilesB = await shot(b.qmp, join(OUT, "m4.5-shot-before-files-b.ppm"));
  {
    const beforeLaunch = logLines(b.logPath).length;
    const { exec, hit } = await termCmd(
      // "list" first so planner-ai plans all three actions (LIST +
      // LAUNCH + SET = allowed=3): the plan shape, not just the
      // keyword shape.
      "ai ask list open files and set the volume to 55",
      /TERMINAL ai-ask allowed=3 denied=0/,
    );
    check(
      "ai-b: `ai ask list open files and set the volume to 55` runs (EXEC 0)",
      !!exec,
      exec || "",
    );
    check(
      "ai-b: planner-ai planned all three actions (allowed=3 denied=0)",
      !!hit,
      hit || "",
    );
    const launched = await waitForLog(
      b.logPath,
      /APPD launched files \(pid \d+\)/,
      15000,
      beforeLaunch,
    );
    check("ai-b: appd launched files for planner-ai", !!launched, launched || "");
    const setLine = await waitForLog(b.logPath, /STATUSD SET volume 55/, 15000);
    check("ai-b: statusd got SET volume 55", !!setLine, setLine || "");
    const appReady = await waitForLog(
      b.logPath,
      /HOST app running \(SEVYNOS_M3_APP_READY\) files/,
      30000,
      beforeLaunch,
    );
    check("ai-b: Files host ready in its own runtime", !!appReady);
  }
  await sleep(800);
  const shotFilesB = await shot(b.qmp, join(OUT, "m4.5-shot-files-b.ppm"));
  const filesHeaderB = findWindowHeader(shotFilesB, shotBeforeFilesB);
  check("ai-b: Files window on screen after planner-ai's launch", !!filesHeaderB);
  {
    const closed = await appdCmd(b, "CLOSE files", /APPD CLOSE OK files/);
    check("ai-b: CLOSE files accepted", !!closed, closed || "");
  }

  // 6. Backend C (muse-ai, P0) via the Terminal: the real backend
  //    against the mock Muse API on loopback (sevyn.mockmuse=1).
  //    The mock returns one tool call (LAUNCH files); the check
  //    proves the backend really called the API (the mock logs the
  //    request on the console) and the daemon really executed the
  //    action it returned (allowed=1, Files window on screen). The
  //    key is a fake one — the mock never validates it; without any
  //    key the backend fails closed (no actions), which is the point.
  const shotTerm3 = await shot(b.qmp, join(OUT, "m4.5-shot-terminal-3.ppm"));
  const termHeader3 = findWindowHeader(shotTerm3);
  check("muse-ai: Terminal window still up", !!termHeader3);
  if (termHeader3) {
    // Re-focus the Terminal input (Files was on top).
    await moveTo(
      termHeader3.left + 200,
      termHeader3.top + 482,
      shotTerm3.width,
      shotTerm3.height,
    );
    await sleep(300);
    await click();
    await sleep(300);
  }
  {
    // The mock starts at boot (gated by sevyn.mockmuse=1) and logs
    // its listen line to the console.
    const mockUp = await waitForLog(
      b.logPath,
      /MUSE-MOCK listening on 127\.0\.0\.1:7071/,
      15000,
    );
    check("muse-ai: mock Muse API is listening", !!mockUp, mockUp || "");
    // A key must exist or muse-ai fails closed (no key -> no API
    // call -> allowed=0). The mock never validates it.
    const { exec: wExec } = await termCmd("files write /tmp/muse-key.tmp guest-test-key");
    check("muse-ai: fake key written to a temp file", !!wExec, wExec || "");
    const { exec: kExec } = await termCmd("ai key --file /tmp/muse-key.tmp");
    check("muse-ai: `ai key --file` saves the key (EXEC 0)", !!kExec, kExec || "");
  }
  {
    const { exec } = await termCmd("ai select muse-ai");
    check("muse-ai: `ai select muse-ai` runs (EXEC 0)", !!exec, exec || "");
    const { exec: stExec, hit } = await termCmd(
      "ai status",
      /TERMINAL ai-status selected=muse-ai/,
    );
    check("muse-ai: `ai status` runs (EXEC 0)", !!stExec, stExec || "");
    check("muse-ai: muse-ai is the selected backend", !!hit, hit || "");
  }
  // The before-frame is the finder's proof the Files window
  // appeared for this launch (see findWindowHeader).
  const shotBeforeFilesC = await shot(b.qmp, join(OUT, "m4.5-shot-before-files-c.ppm"));
  {
    const beforeLaunch = logLines(b.logPath).length;
    const { exec, hit } = await termCmd(
      "ai ask launch files",
      /TERMINAL ai-ask allowed=1 denied=0/,
    );
    check("muse-ai: `ai ask launch files` runs (EXEC 0)", !!exec, exec || "");
    check("muse-ai: muse-ai allowed the LAUNCH (allowed=1 denied=0)", !!hit, hit || "");
    const launched = await waitForLog(
      b.logPath,
      /APPD launched files \(pid \d+\)/,
      15000,
      beforeLaunch,
    );
    check("muse-ai: appd launched files for the AI", !!launched, launched || "");
    const appReady = await waitForLog(
      b.logPath,
      /HOST app running \(SEVYNOS_M3_APP_READY\) files/,
      30000,
      beforeLaunch,
    );
    check("muse-ai: Files host ready in its own runtime", !!appReady);
    // The mock proves the backend really called the API (not a stub
    // or a fallback): it logs every request to the console.
    const mockHit = await waitForLog(
      b.logPath,
      /MUSE-MOCK POST \/v1\/chat\/completions model=muse-spark-1.3/,
      15000,
      beforeLaunch,
    );
    check("muse-ai: mock Muse API was called", !!mockHit, mockHit || "");
  }
  await sleep(800);
  const shotFilesC = await shot(b.qmp, join(OUT, "m4.5-shot-files-c.ppm"));
  const filesHeaderC = findWindowHeader(shotFilesC, shotBeforeFilesC);
  check("muse-ai: Files window on screen after muse-ai's launch", !!filesHeaderC);
  {
    const closed = await appdCmd(b, "CLOSE files", /APPD CLOSE OK files/);
    check("muse-ai: CLOSE files accepted", !!closed, closed || "");
  }

  // 7. Session protocol (P1, §1.4.1) via the Terminal: the mock
  //    scripts the model for a "session fix" task — read the
  //    settings, try to write a fix, read again to re-check, then
  //    stop. The write is DENIED under the standard grant (no
  //    file.write), so the session proves the loop ran grant-checked
  //    at every step (allowed=2 for the two READs, denied=1 for the
  //    WRITE) and the settings file is untouched. The mock logs each
  //    of the session's API calls on the console.
  {
    // Re-focus the Terminal input first: CLOSE files (via appd,
    // above) shifts focus away from the Terminal, and without this
    // the typed command goes nowhere — the session never starts
    // (M4.5 failed on the first round for exactly this).
    const shotTerm4 = await shot(b.qmp, join(OUT, "m4.5-shot-terminal-4.ppm"));
    const termHeader4 = findWindowHeader(shotTerm4);
    check("muse-ai session: Terminal window still up", !!termHeader4);
    if (termHeader4) {
      await moveTo(
        termHeader4.left + 200,
        termHeader4.top + 482,
        shotTerm4.width,
        shotTerm4.height,
      );
      await sleep(300);
      await click();
      await sleep(300);
    }
  }
  {
    // /data/settings.json does not exist on a fresh system (the
    // shell falls back to defaults when it is missing), so the
    // session's READs would fail instead of being allowed — the
    // first round failed exactly this way (allowed=0 denied=1
    // failed=2). Create it first with known content; the session
    // then reads it, is denied the write, and re-reads it
    // unchanged. The content is "volume 42", not "volume=42":
    // the check's typeText has no QKeyCode for "=" (the second
    // round crashed typing it). And the command is "files write
    // ...", not "sevyn files write ...": termCmd prepends "sevyn "
    // itself, so the extra "sevyn" made the verb invalid (the
    // third round's write never returned EXEC 0).
    const { exec: writeExec } = await termCmd(
      "files write /data/settings.json volume 42",
    );
    check(
      "muse-ai session: settings file created for the session",
      !!writeExec,
      writeExec || "",
    );
  }
  {
    const beforeSession = logLines(b.logPath).length;
    const { exec, hit } = await termCmd(
      "ai session session fix the settings",
      /TERMINAL ai-session allowed=2 denied=1/,
    );
    check("muse-ai session: `ai session ...` runs (EXEC 0)", !!exec, exec || "");
    check(
      "muse-ai session: read -> denied write -> re-read (allowed=2 denied=1)",
      !!hit,
      hit || "",
    );
    const denied = await waitForLog(
      b.logPath,
      /AID DENIED muse-ai WRITE \/data\/settings\.json .*\(file\.write\)/,
      15000,
      beforeSession,
    );
    check("muse-ai session: WRITE denial logged", !!denied, denied || "");
    const sessionOk = await waitForLog(
      b.logPath,
      /AID SESSION backend=muse-ai .*allowed=2 denied=1 failed=0/,
      15000,
      beforeSession,
    );
    check(
      "muse-ai session: daemon logged the session outcome",
      !!sessionOk,
      sessionOk || "",
    );
  }

  // 7.5 Chat transport (phase 3, B1) via the Terminal: the daemon
  //    holds the conversation and passes the history to muse-ai
  //    each turn; the model's prose comes back as the turn's TEXT.
  //    Turn 1 lists the apps (the mock answers in prose — 3
  //    messages, no history yet); turn 2 asks which ones play
  //    music (the mock's answer only makes sense if it saw turn
  //    1 — 5 messages); turn 3 launches Music (the mock's LAUNCH
  //    — 7 messages) and appd confirms the launch. The mock is
  //    already up and muse-ai is already selected (§6/§7); the
  //    chat id is chat-1 (a fresh daemon, the first CHAT NEW in
  //    the guest). The turns avoid "?" (typeText has no QKeyCode
  //    for it).
  {
    // Re-focus the Terminal input first (same as §7: a typed
    // command that goes nowhere fails silently).
    const shotTerm6 = await shot(b.qmp, join(OUT, "m4.5-shot-terminal-6.ppm"));
    const termHeader6 = findWindowHeader(shotTerm6);
    check("chat: Terminal window still up", !!termHeader6);
    if (termHeader6) {
      await moveTo(
        termHeader6.left + 200,
        termHeader6.top + 482,
        shotTerm6.width,
        shotTerm6.height,
      );
      await sleep(300);
      await click();
      await sleep(300);
    }
  }
  {
    const beforeChat = logLines(b.logPath).length;
    const { exec: newExec } = await termCmd("ai chat new");
    check("chat: `ai chat new` runs (EXEC 0)", !!newExec, newExec || "");
    const newOk = await waitForLog(
      b.logPath,
      /AID CHAT NEW chat=chat-1/,
      15000,
      beforeChat,
    );
    check("chat: daemon opened chat-1", !!newOk, newOk || "");
  }
  {
    const beforeTurn1 = logLines(b.logPath).length;
    const { exec, hit } = await termCmd(
      "ai chat chat-1 list all installed apps",
      /AID CHAT TEXT You have 16 apps installed/,
    );
    check("chat turn 1: `ai chat chat-1 ...` runs (EXEC 0)", !!exec, exec || "");
    check("chat turn 1: prose TEXT returned (16 apps)", !!hit, hit || "");
    const mock1 = await waitForLog(
      b.logPath,
      /MUSE-MOCK POST \/v1\/chat\/completions .*messages=3 roles=system,system,user/,
      15000,
      beforeTurn1,
    );
    check("chat turn 1: API saw 3 messages (no history yet)", !!mock1, mock1 || "");
  }
  {
    const beforeTurn2 = logLines(b.logPath).length;
    const { exec, hit } = await termCmd(
      "ai chat chat-1 which ones can play music",
      /AID CHAT TEXT Just Music/,
    );
    check("chat turn 2: `ai chat chat-1 ...` runs (EXEC 0)", !!exec, exec || "");
    check("chat turn 2: memory-aware prose TEXT returned", !!hit, hit || "");
    const mock2 = await waitForLog(
      b.logPath,
      /MUSE-MOCK POST \/v1\/chat\/completions .*messages=5 roles=system,system,user,assistant,user/,
      15000,
      beforeTurn2,
    );
    check(
      "chat turn 2: API saw 5 messages (turn 1 in the history)",
      !!mock2,
      mock2 || "",
    );
  }
  {
    const beforeTurn3 = logLines(b.logPath).length;
    const { exec } = await termCmd("ai chat chat-1 launch the Music app");
    check("chat turn 3: `ai chat chat-1 ...` runs (EXEC 0)", !!exec, exec || "");
    const mock3 = await waitForLog(
      b.logPath,
      /MUSE-MOCK POST \/v1\/chat\/completions .*messages=7 roles=system,system,user,assistant,user,assistant,user/,
      15000,
      beforeTurn3,
    );
    check(
      "chat turn 3: API saw 7 messages (both turns in the history)",
      !!mock3,
      mock3 || "",
    );
    const launched = await waitForLog(
      b.logPath,
      /APPD launched music \(pid \d+\)/,
      15000,
      beforeTurn3,
    );
    check("chat turn 3: Music launched", !!launched, launched || "");
    const chatOk = await waitForLog(
      b.logPath,
      /AID CHAT backend=muse-ai chat=chat-1 .*allowed=1 denied=0 failed=0/,
      15000,
      beforeTurn3,
    );
    check("chat turn 3: daemon logged the turn (allowed=1)", !!chatOk, chatOk || "");
  }
  {
    // Turn 3's launch put the Music window on top of the Terminal
    // and covered its header — the Terminal is unfocusable by the
    // header-anchored click §8 uses (findWindowHeader would read
    // the body's dark band as the header and click off-screen),
    // and typing would go to Music, not the Terminal. Close Music
    // via appd, like §6 closes Files after its launch check, so
    // the Terminal is the top window again.
    const closed = await appdCmd(b, "CLOSE music", /APPD CLOSE OK music/);
    check("chat turn 3: CLOSE music accepted", !!closed, closed || "");
  }
  {
    // Re-focus the Terminal input now that it is on top again
    // (same as §7: without this the typed command goes nowhere).
    const shotTerm7 = await shot(b.qmp, join(OUT, "m4.5-shot-terminal-7.ppm"));
    const termHeader7 = findWindowHeader(shotTerm7);
    check("chat: Terminal window still up after closing Music", !!termHeader7);
    if (termHeader7) {
      await moveTo(
        termHeader7.left + 200,
        termHeader7.top + 482,
        shotTerm7.width,
        shotTerm7.height,
      );
      await sleep(300);
      await click();
      await sleep(300);
    }
  }
  {
    const { exec } = await termCmd("ai chat end chat-1");
    check("chat: `ai chat end chat-1` runs (EXEC 0)", !!exec, exec || "");
  }

  // 8. God Mode (P2) via the Terminal: the two-step confirm, the
  //    god grant, the protected-apps guard, and the audit log. The
  //    guest never executes a REBOOT (the host test proves that
  //    executor); the INSTALL here targets a bundle that does not
  //    exist, so the executor runs and the action fails without
  //    destroying anything. The muse-ai model checks prove the
  //    MODEL layer too: with god off the model refuses the god
  //    tools (nothing reaches the daemon), with god on the same
  //    tasks run and the executor fails them (testapp / the bundle
  //    does not exist). God mode ends OFF, so the final frame
  //    is clean.
  {
    // Re-focus the Terminal input first (same as §7: a typed
    // command that goes nowhere fails silently).
    const shotTerm5 = await shot(b.qmp, join(OUT, "m4.5-shot-terminal-5.ppm"));
    const termHeader5 = findWindowHeader(shotTerm5);
    check("god mode: Terminal window still up", !!termHeader5);
    if (termHeader5) {
      await moveTo(
        termHeader5.left + 200,
        termHeader5.top + 482,
        shotTerm5.width,
        shotTerm5.height,
      );
      await sleep(300);
      await click();
      await sleep(300);
    }
  }
  {
    // God mode is off on a fresh boot: STATUS reports it.
    const { exec, hit } = await termCmd(
      "ai status",
      /TERMINAL ai-status selected=muse-ai god_mode=off/,
    );
    check("god mode: `ai status` runs (EXEC 0)", !!exec, exec || "");
    check("god mode: off on a fresh boot", !!hit, hit || "");
  }
  {
    // A bare `god on` refuses (the two-step confirm, D1): exit 1,
    // and god mode stays off. termCmd requires exit 0, so this one
    // is typed by hand.
    const before = logLines(b.logPath).length;
    await typeText("ai god on");
    await key("ret");
    const refused = await waitForLog(
      b.logPath,
      /EXEC sevyn ai god on -> 1/,
      30000,
      before,
    );
    check("god mode: bare `ai god on` refused (EXEC 1)", !!refused, refused || "");
    const { hit } = await termCmd(
      "ai status",
      /TERMINAL ai-status selected=muse-ai god_mode=off/,
    );
    check("god mode: still off after the bare enable", !!hit, hit || "");
  }
  {
    // God OFF, muse-ai still selected: the mock routes this task
    // to an uninstall tool call, but the MODEL layer refuses it —
    // no action reaches the daemon, and no UNINSTALL line is
    // logged anywhere. (The mock was called: the model asked.)
    const before = logLines(b.logPath).length;
    const { exec, hit } = await termCmd(
      "ai ask uninstall the test app",
      /TERMINAL ai-ask allowed=0 denied=0/,
    );
    check("god mode: `ai ask uninstall the test app` runs (EXEC 0)", !!exec, exec || "");
    check("god mode: uninstall refused with god off (0/0)", !!hit, hit || "");
    const mockCalled = await waitForLog(
      b.logPath,
      /MUSE-MOCK POST \/v1\/chat\/completions model=muse-spark-1.3/,
      15000,
      before,
    );
    check("god mode: the mock was called (model asked)", !!mockCalled, mockCalled || "");
    const afterLines = logLines(b.logPath).slice(before);
    check(
      "god mode: no UNINSTALL reached the daemon (god off)",
      !afterLines.some((l) => /UNINSTALL testapp/.test(l)),
    );
  }
  {
    // `god on --confirm` enables: the daemon reloads under the
    // 11-permission god grant.
    const beforeGod = logLines(b.logPath).length;
    const { exec } = await termCmd("ai god on --confirm");
    check("god mode: `ai god on --confirm` runs (EXEC 0)", !!exec, exec || "");
    const active = await waitForLog(b.logPath, /AID god mode active/, 15000, beforeGod);
    check("god mode: daemon logged god mode active", !!active, active || "");
    const { hit } = await termCmd(
      "ai status",
      /TERMINAL ai-status selected=muse-ai god_mode=on/,
    );
    check("god mode: on after the confirm", !!hit, hit || "");
  }
  {
    // God ON, muse-ai still selected: the model now HAS the god
    // tools, so the same uninstall task runs — the executor runs
    // and FAILS (testapp is not installed). The install of the
    // missing bundle fails the same way. No reboot in the guest.
    const before = logLines(b.logPath).length;
    const { exec, hit } = await termCmd(
      "ai ask uninstall the test app",
      /TERMINAL ai-ask allowed=0 denied=0/,
    );
    check(
      "god mode: `ai ask uninstall the test app` runs, god on (EXEC 0)",
      !!exec,
      exec || "",
    );
    check("god mode: uninstall ran, god on (allowed=0 denied=0)", !!hit, hit || "");
    const failed = await waitForLog(
      b.logPath,
      /AID EXEC FAIL muse-ai UNINSTALL testapp/,
      15000,
      before,
    );
    check("god mode: UNINSTALL failure logged (executor ran)", !!failed, failed || "");
  }
  {
    const before = logLines(b.logPath).length;
    const { exec, hit } = await termCmd(
      "ai ask install the missing bundle",
      /TERMINAL ai-ask allowed=0 denied=0/,
    );
    check(
      "god mode: `ai ask install the missing bundle` runs (EXEC 0)",
      !!exec,
      exec || "",
    );
    check("god mode: install ran (allowed=0 denied=0)", !!hit, hit || "");
    const failed = await waitForLog(
      b.logPath,
      /AID EXEC FAIL muse-ai INSTALL \/nonexistent\.sevyn/,
      15000,
      before,
    );
    check("god mode: INSTALL failure logged (executor ran)", !!failed, failed || "");
  }
  {
    // The selected backend is muse-ai after §6/§7, so select
    // keyword-ai first: it is the stub that emits UNINSTALL/INSTALL.
    const { exec } = await termCmd("ai select keyword-ai");
    check("god mode: `ai select keyword-ai` runs (EXEC 0)", !!exec, exec || "");
    const { hit } = await termCmd(
      "ai status",
      /TERMINAL ai-status selected=keyword-ai god_mode=on/,
    );
    check("god mode: keyword-ai selected, still on", !!hit, hit || "");
  }
  {
    // The protected-apps guard: UNINSTALL terminal is a denial
    // under god mode too, never reaches appd.
    const before = logLines(b.logPath).length;
    const { exec, hit } = await termCmd(
      "ai ask uninstall terminal",
      /TERMINAL ai-ask allowed=0 denied=1/,
    );
    check("god mode: `ai ask uninstall terminal` runs (EXEC 0)", !!exec, exec || "");
    check("god mode: UNINSTALL terminal denied (protected app)", !!hit, hit || "");
    const denied = await waitForLog(
      b.logPath,
      /AID DENIED keyword-ai UNINSTALL terminal \(protected app\)/,
      15000,
      before,
    );
    check("god mode: protected-app denial logged", !!denied, denied || "");
  }
  {
    // INSTALL of a bundle that does not exist: the executor runs
    // (appd says not-installed) and the action FAILS — the INSTALL
    // path is proven without destroying anything.
    const before = logLines(b.logPath).length;
    const { exec, hit } = await termCmd(
      "ai ask install /nonexistent.sevyn",
      /TERMINAL ai-ask allowed=0 denied=0/,
    );
    check(
      "god mode: `ai ask install /nonexistent.sevyn` runs (EXEC 0)",
      !!exec,
      exec || "",
    );
    check("god mode: INSTALL ran (allowed=0 denied=0)", !!hit, hit || "");
    const failed = await waitForLog(
      b.logPath,
      /AID EXEC FAIL keyword-ai INSTALL \/nonexistent\.sevyn/,
      15000,
      before,
    );
    check("god mode: INSTALL failure logged (executor ran)", !!failed, failed || "");
  }
  {
    // The audit log has entries (every action since boot is
    // audited), and `ai audit` prints them.
    const { exec, hit } = await termCmd("ai audit", /TERMINAL ai-audit lines=[1-9]\d*/);
    check("god mode: `ai audit` runs (EXEC 0)", !!exec, exec || "");
    check("god mode: audit log has entries", !!hit, hit || "");
  }
  {
    // God mode off again, so the final frame is clean.
    const { exec } = await termCmd("ai god off");
    check("god mode: `ai god off` runs (EXEC 0)", !!exec, exec || "");
    const { hit } = await termCmd(
      "ai status",
      /TERMINAL ai-status selected=keyword-ai god_mode=off/,
    );
    check("god mode: off again at the end", !!hit, hit || "");
  }

  // 9. Mock relay (Phase 2) via the Terminal: the mock relay (started
  //    at boot by sevyn.mockrelay=1) speaks the relay protocol to the
  //    REAL sevyn-relay agent on loopback, so the guest proves a real
  //    task over the real agent with no network and no real cloud.
  //    The check enables the agent on loopback, the mock's first
  //    contact demands pairing, the check approves it via the CLI, and
  //    the mock then runs the §7 task ("session fix the settings")
  //    through the relay — the same read -> denied write -> re-read
  //    counts, now marked via=relay. The mock is started by init, not
  //    by the check: the Terminal can only exec `sevyn`, never node, so
  //    there is no way for the check to launch the mock itself. (The
  //    mock waits up to 30 min for the agent + the approval, so a slow
  //    run-up to this section is fine.)
  {
    // Re-focus the Terminal input first (same as §7/§8).
    const shotTerm6 = await shot(b.qmp, join(OUT, "m4.5-shot-terminal-6.ppm"));
    const termHeader6 = findWindowHeader(shotTerm6);
    check("relay: Terminal window still up", !!termHeader6);
    if (termHeader6) {
      await moveTo(
        termHeader6.left + 200,
        termHeader6.top + 482,
        shotTerm6.width,
        shotTerm6.height,
      );
      await sleep(300);
      await click();
      await sleep(300);
    }
  }
  {
    // The mock prints its ready line at boot; waitForLog scans the
    // whole log, so it is found even though boot was minutes ago.
    const ready = await waitForLog(b.logPath, /RELAY-MOCK ready/, 15000);
    check("relay: mock relay started at boot", !!ready, ready || "");
  }
  {
    // muse-ai must be selected again (§8 left keyword-ai selected): only
    // the mock Muse API scripts the "session fix" read/write/re-read
    // sequence, so only muse-ai gives allowed=2 denied=1.
    const { exec } = await termCmd("ai select muse-ai");
    check("relay: `ai select muse-ai` runs (EXEC 0)", !!exec, exec || "");
    const { hit } = await termCmd(
      "ai status",
      /TERMINAL ai-status selected=muse-ai god_mode=off/,
    );
    check("relay: muse-ai selected, god mode off", !!hit, hit || "");
  }
  {
    // Enable the agent on loopback. The fingerprint + pairing-code
    // lines print to the Terminal scrollback only (no Terminal marker
    // exists for relay verbs), so this asserts EXEC 0; the mock's
    // hello-ok line below proves the fingerprint end to end.
    const beforeRelay = logLines(b.logPath).length;
    const { exec } = await termCmd("ai relay on --confirm --bind 127.0.0.1");
    check(
      "relay: `ai relay on --confirm --bind 127.0.0.1` runs (EXEC 0)",
      !!exec,
      exec || "",
    );
    const pairing = await waitForLog(
      b.logPath,
      /RELAY-MOCK pairing-required code=[0-9a-f]{6}/,
      120000,
      beforeRelay,
    );
    check("relay: mock's first contact demands pairing", !!pairing, pairing || "");
  }
  {
    // Approve the pairing via the CLI; the mock then reconnects and
    // runs the task. The hello-ok line carries the device fingerprint
    // (first 16 hex chars); the session-end line carries the counts.
    const beforePair = logLines(b.logPath).length;
    const { exec } = await termCmd("ai relay pair --confirm");
    check("relay: `ai relay pair --confirm` runs (EXEC 0)", !!exec, exec || "");
    const helloOk = await waitForLog(
      b.logPath,
      /RELAY-MOCK hello-ok device=[0-9a-f]{16}/,
      120000,
      beforePair,
    );
    check("relay: mock completed the handshake (hello-ok)", !!helloOk, helloOk || "");
    const sessionEnd = await waitForLog(
      b.logPath,
      /RELAY-MOCK session-end allowed=2 denied=1 failed=0/,
      180000,
      beforePair,
    );
    let sessionDetail = sessionEnd || "";
    if (!sessionEnd) {
      // Surface what the mock actually saw: on a counts mismatch
      // the mock prints its real session-end (or FATAL) line, and
      // the 180 s wait otherwise fails silent with no clue.
      const actual = await waitForLog(
        b.logPath,
        /RELAY-MOCK (session-end allowed=\d+ denied=\d+ failed=\d+|FATAL .*)/,
        5000,
        beforePair,
      );
      if (actual) sessionDetail = `mock said: ${actual}`;
    }
    check(
      "relay: task ran over the relay (allowed=2 denied=1 failed=0)",
      !!sessionEnd,
      sessionDetail,
    );
    const sessionLog = await waitForLog(
      b.logPath,
      /AID SESSION backend=muse-ai via=relay task="session fix the settings" allowed=2 denied=1 failed=0/,
      15000,
      beforePair,
    );
    check(
      "relay: daemon logged the session with via=relay",
      !!sessionLog,
      sessionLog || "",
    );
    const relayOn = await waitForLog(
      b.logPath,
      /STATUSD SET ai\.relay on/,
      15000,
      beforePair,
    );
    check("relay: ai.relay went on for the session", !!relayOn, relayOn || "");
    const relayIdle = await waitForLog(
      b.logPath,
      /STATUSD SET ai\.relay idle/,
      15000,
      beforePair,
    );
    check(
      "relay: ai.relay went idle when the session ended",
      !!relayIdle,
      relayIdle || "",
    );
  }
  {
    // The audit log has the relay session's entries; `ai audit 5`
    // prints the last five (the count is all the Terminal marker
    // carries — the lines themselves are asserted from the data disk
    // after poweroff, below).
    const { exec, hit } = await termCmd("ai audit 5", /TERMINAL ai-audit lines=[1-9]\d*/);
    check("relay: `ai audit 5` runs (EXEC 0)", !!exec, exec || "");
    check("relay: audit log has entries after the relay session", !!hit, hit || "");
  }
  {
    // `ai relay status` shows the agent state (enabled, running,
    // paired fingerprint, daemon relay state) — its lines print to the
    // Terminal scrollback only, so EXEC 0 is the assertion here; the
    // session state itself was proven by the STATUSD SET lines above.
    const { exec } = await termCmd("ai relay status");
    check("relay: `ai relay status` runs (EXEC 0)", !!exec, exec || "");
  }

  // Final frame + clean poweroff.
  const shotFinal = join(OUT, "m4.5-shot-final.ppm");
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
  {
    // The audit log lives on the data disk: read it back read-only
    // (the readState precedent) and prove the relay session's actions
    // were audited with via=relay. The Terminal only logs the ai-audit
    // count, never the lines themselves, so this is the only place the
    // file's contents are observable.
    let audit = "";
    try {
      audit = await execAsync("debugfs", ["-R", "cat /logs/ai-audit.log", DISK]);
    } catch {
      audit = "";
    }
    const relayLines = audit.split("\n").filter((l) => l.includes("via=relay")).length;
    check(
      "relay: audit log has via=relay entries",
      relayLines > 0,
      audit ? `${relayLines} relay lines` : "debugfs read failed",
    );
  }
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
  writeFileSync(join(OUT, "m4.5-check.json"), JSON.stringify(result, null, 2));
  console.log(ok ? "M4.5 CHECK PASSED" : "M4.5 CHECK FAILED");
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error("M4.5 check crashed:", e);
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
    writeFileSync(join(OUT, "m4.5-check.json"), JSON.stringify(result, null, 2));
  } catch {}
  process.exit(1);
});
