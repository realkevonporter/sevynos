// M5 check: boot the SevynOS v2 M5 image in QEMU and prove the
// milestone — connectivity + the Chromium browser.
//
//   1. Boot: SEVYNOS_M5_READY + the M4.5 stack still intact
//      (SEVYNOS_M4_5_READY, SEVYNOS_M4_READY, code-server serving,
//      slot marked good). The shell is on screen (top bar + dock
//      settled), appd answers PING, aid answers PING on its control
//      serial. The init net probe reports interface eth0.
//   2. Network via the Terminal: `net status` reports eth0 /
//      10.0.2.15 / gateway 10.0.2.2 / DNS 10.0.2.3 / wifi on; `net dns
//      localhost` resolves; `net dns example.com` resolves (gated:
//      the sandbox has no guest internet, so this step is skipped
//      when SEVYN_V2_M5_INTERNET=0 and CI is the gate for it).
//   3. The old build's named failure — "wifi connected, browser
//      dead" — is the acceptance test: `browser open` a page served
//      by the host over the guest network (10.0.2.2:<ephemeral port>), then
//      prove it RENDERS: the tab title arrives over CDP AND the
//      page's red viewport is visible as pixels in Chromium's
//      window. A fetch alone would not count.
//   4. A real public page (gated like step 2): first a `net fetch`
//      probe — a raw socket GET to http://example.com from the guest
//      CLI, bypassing Chromium — which settles whether guest external
//      TCP works at all; then a plain-HTTP `browser open
//      http://example.com` probe (same "Example Domain" title over
//      CDP) and `browser open https://example.com`, the title over
//      CDP plus a white page on screen — the browser loads a real
//      page over the internet, not just the local test server.
//   5. Sevyn Code paints in a window (the M4 open item): `browser
//      open http://127.0.0.1:8080/` — the IDE workbench title over
//      CDP plus the dark workbench on screen.
//   6. Close-tab (was: tab switching — CANNOT work under the
//      single-tab contract: the red tab from step 3 was closed
//      when example.com opened, and every open since replaced the
//      tab again; there is no first tab left to switch back to):
//      close the current (only) tab and `browser tabs` reports 0
//      tabs. Whether Chromium stays running with zero tabs is
//      recorded, not asserted.
//   7. The Browser app (tabs + address bar): launch it, type the
//      second test page's URL into its address bar, and the green
//      page renders in Chromium (the app drove the browser).
//   8. Clean poweroff.
//
// Single-tab contract (M13, shared `sevyn browser` CLI): a warm
// `browser open` leaves exactly ONE tab — the new one. After PUT
// /json/new it closes every other page tab and activates the new
// tab. Each `browser open` replaces the current tab; closing the
// last tab empties the browser (`browser tabs` n=0). Tab ids
// recorded earlier in the run are stale by the next open and are
// never carried across steps.
//
// Input is driven with QMP input-send-event (usb-tablet for absolute
// pointer, PS/2 keyboard). Screendumps use QMP screendump in PPM
// format. statusd takes commands on the first control serial (ttyS1);
// appd takes LAUNCH/CLOSE/LIST on the second (ttyS2); the updater
// takes STATUS/CHECK/APPLY on the third (ttyS3); aid takes
// PING/LIST/SELECT/STATUS/ASK on the fourth (ttyS4). The host serves
// the test pages on an ephemeral 127.0.0.1 port — the guest reaches
// them at 10.0.2.2:<port> through QEMU user networking (virtio-net).
// Results go to m5-check.json; boot logs, screendumps and the data disk stay
// in the build dir as artifacts.
//
// Usage: node v2/image/m5-check.mjs
// Env: SEVYN_V2_BUILD_DIR (default v2/image/build),
//      SEVYN_V2_M5_TIMEOUT (seconds, default 1200),
//      SEVYN_V2_M5_INTERNET (1 = prove the public page, 0 = skip
//      the internet steps; default 1. The sandbox has no guest
//      internet, so local runs use 0 and CI is the gate).
import { spawn, execFile } from "node:child_process";
import { createWriteStream, existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = process.env.SEVYN_V2_BUILD_DIR || join(ROOT, "image", "build");
const DISK = join(OUT, "m5-data.img");
const TIMEOUT_S = Number(process.env.SEVYN_V2_M5_TIMEOUT || 1200);
const QEMU = process.env.SEVYN_V2_QEMU || "qemu-system-x86_64";
// QEMU accelerator: "tcg" in the sandbox (no /dev/kvm), "kvm" on a
// box with real KVM.
const ACCEL = process.env.SEVYN_V2_ACCEL || "tcg";
const INTERNET = process.env.SEVYN_V2_M5_INTERNET !== "0";
// The host test-page server binds an EPHEMERAL port (listen(0)):
// m5 and m13 share the KVM box, and two concurrent jobs binding
// the old fixed 18080 collided with EADDRINUSE (run 44803329836).
// The actual port is read back after the server starts; the guest
// reaches it at 10.0.2.2:<port> through QEMU user networking, so
// every guest URL below is built from HTTP_PORT.
let HTTP_PORT = 0;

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

// Round 9 (PR #117, run 43720789371, head 242ad0ba): a
// Terminal-SCOPED EXEC wait. The shared boot log carries EXEC lines
// from every app, and the Browser app's refresh loop emits the
// SAME `EXEC sevyn browser status/tabs/open` lines the Terminal
// emits — so waitForLog on an EXEC pattern "verifies" focus and
// "proves" a command ran while the Terminal never received input
// at all (m5 check 43: zero `JS TERMINAL` lines after frame
// 420000, yet every verifyFocus + exec-wait passed on the
// Browser app's own traffic for ~8 minutes). The discriminator,
// proven on both 242ad0ba boot logs: the Terminal echoes every
// command it runs as `JS TERMINAL <app>-<verb> ...` 2–46 ms
// after its EXEC line, while the Browser app echoes `JS BROWSER
// ...` after its own. So an EXEC line counts as
// Terminal-originated ONLY when its own verb's `JS TERMINAL`
// echo follows it within 16 log lines and 5000 guest-ms (the
// serial log duplicates every line, so 16 lines is ~8 logical
// lines; the echo is normally 1–2). A `JS BROWSER` line first
// ends the search for that EXEC — the echo belongs to a later
// Terminal command, not this one. Returns the EXEC line, or null
// on timeout. Callers that pass no echoRe (verbs the Browser app
// never emits) keep using waitForLog directly.
async function waitForTerminalExec(path, execRe, echoRe, timeoutMs, sinceLines = 0) {
  const deadline = Date.now() + timeoutMs;
  const guestMs = (line) => {
    const m = line.match(/^\[(\d+)\]/);
    return m ? parseInt(m[1], 10) : null;
  };
  while (Date.now() < deadline) {
    const lines = logLines(path).slice(sinceLines);
    for (let i = 0; i < lines.length; i++) {
      if (!execRe.test(lines[i])) continue;
      for (let j = i + 1; j < Math.min(i + 17, lines.length); j++) {
        if (/JS BROWSER /.test(lines[j])) break;
        if (echoRe.test(lines[j])) {
          const eMs = guestMs(lines[i]);
          const tMs = guestMs(lines[j]);
          if (eMs === null || tMs === null || (tMs - eMs >= 0 && tMs - eMs <= 5000))
            return lines[i];
          break;
        }
      }
    }
    await sleep(500);
  }
  return null;
}

// The Terminal app's per-command echo, scoped by the command's OWN
// app token (first word) and verb (second word): the Terminal
// echoes every command it runs as `JS TERMINAL <app>-<verb> ...`
// a few ms after its EXEC line. Round 9 keyed on the verb alone,
// so `net status` was scoped to the `browser-status` echo it can
// never produce — m5 check 18 on head 96d36141 burned its full
// 120 s timeout on an EXEC that ran fine (boot log: `[48797]
// EXEC sevyn net status -> 0`, `[48812] JS TERMINAL net-status
// interface=eth0 wifi=on`, 15 ms later). Echo formats below are
// read off the 96d36141 boot logs, not guessed: `net dns ...` ->
// `JS TERMINAL net-dns ...` (EXEC [175714] -> echo [175717]);
// `browser open` -> `JS TERMINAL browser-open` (EXEC [201942] ->
// echo [201947]); `browser status` / `browser tabs` as before.
// Verbs with no echo return null and keep the plain wait:
// `activate` / `close` (no `JS TERMINAL` echo of their own
// follows their EXEC lines in either 96d36141 boot log) and
// `quit` (m13 log: the quit EXEC [867509] is followed by JS
// POINTER / GENESIS lines, no `JS TERMINAL browser-quit`) — but
// no other app runs those verbs either (the Browser app only ever
// runs open/status/tabs), so their EXEC lines are already
// Terminal-specific and need no scoping. `quit` is likewise never
// waited on via termCmd.
function terminalEchoRe(cmd) {
  const [app, verb] = cmd.split(" ");
  if (app === "browser") {
    if (verb === "status") return /JS TERMINAL browser-status/;
    if (verb === "tabs") return /JS TERMINAL browser-tabs/;
    if (verb === "open") return /JS TERMINAL browser-open/;
  }
  if (app === "net") {
    if (verb === "status") return /JS TERMINAL net-status/;
    if (verb === "dns") return /JS TERMINAL net-dns/;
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

// Find an app window's header bar (a solid 40px band of the given
// colour, 800px wide) and return its bounds.
//
// Round 7 (run 43709802164, dbdda2ae): `left`/`right` are taken
// ONLY from rows in the header band itself (top..top+43) that
// clear the 700px bar — NOT from every matching row in the frame.
// The old code took the min/max over all matching rows, so
// another window's same-colour body pixels in LOWER rows polluted
// the rect: in the dbdda2ae refocus-fresh frame the dragged-aside
// Browser window's dark body puts #111827 pixels at x0..14 on
// rows y545..552, merging with the Terminal's own rows, so the
// rect came back left=0 instead of left=103 — a 103px jump that
// fails the REFOCUS_JUMP_PX consistency gate and refuses the
// first-attempt clicks on a perfectly visible Terminal.
// `top`/`bottom` are unchanged (first/last row over 700px);
// `bottom` is still the band end, not the window's true bottom
// edge (see refocusFirstAttemptSafe).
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
// The per-row longest-run tracking and the >1000px median
// fallback below are unchanged: they guard the band's left/right
// against a second window's body in the band rows (the wallpaper
// pollution they were built for is gone at tol=2, but the
// same-colour-window case is not).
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
  let top = -1;
  let bottom = -1;
  // Per-row match extents, kept so left/right can be recomputed
  // from the header band only (see below). Each row also records
  // its longest contiguous run of matching pixels (runLeft /
  // runRight): the window is one large block of its colour, while
  // a wallpaper band in the same colour range is either
  // full-width (a horizon band) or a short stray run (an aura).
  const rows = [];
  for (let y = 48; y < 672; y++) {
    let n = 0;
    let rowLeft = W;
    let rowRight = -1;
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
        if (x < rowLeft) rowLeft = x;
        if (x > rowRight) rowRight = x;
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
    if (n > 700) {
      if (top < 0) top = y;
      bottom = y;
    }
    rows.push({
      n,
      left: rowLeft,
      right: rowRight,
      runLeft: bestRunLeft,
      runRight: bestRunRight,
    });
  }
  if (top < 0) return null;
  // The top band is exactly FRAME_TITLE_BAR_HEIGHT rows:
  // clamp the band so the body below it cannot extend it
  // (see the header comment).
  bottom = top + FRAME_TITLE_BAR_HEIGHT - 1;
  // Left/right start as the min/max over the band rows' longest
  // runs — the window's edges, not the min/max over all matching
  // pixels (see the header comment: a single stray wallpaper pixel
  // in the body colour would drag a min/max edge hundreds of px
  // out, and text in the band splits the run, so the longest run
  // is the window on most rows).
  let left = W;
  let right = -1;
  for (let y = top; y <= bottom; y++) {
    const row = rows[y - 48];
    if (row.n > 700) {
      if (row.runLeft < left) left = row.runLeft;
      if (row.runRight > right) right = row.runRight;
    }
  }
  // A rect over 1000px wide is two windows' bodies merged into
  // one run on the band rows (a window under this one, contiguous
  // in x with it), not a window — these app windows are ~800px
  // wide: fall back to the median of the header band's per-row
  // longest run, which is the window on most rows (the merged rows
  // are a minority of the band). The fallback runs ONLY for a
  // polluted rect — an unpolluted window keeps its min/max rect
  // exactly, because a longest-run median would misplace a band
  // whose text splits the run (the Terminal band medians to x343
  // instead of x103 on m4.5-shot-terminal-b.ppm).
  if (right - left > 1000) {
    const bandLefts = [];
    const bandRights = [];
    for (let y = top; y <= bottom; y++) {
      const row = rows[y - 48];
      if (row.n > 700) {
        bandLefts.push(row.runLeft);
        bandRights.push(row.runRight);
      }
    }
    if (bandLefts.length > 0) {
      const median = (xs) => {
        const s = [...xs].sort((a, b) => a - b);
        const mid = Math.floor(s.length / 2);
        return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
      };
      left = median(bandLefts);
      right = median(bandRights);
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

// Partial frame band (round 8, shared with m13): a window whose
// header is covered keeps a visible body fragment, but its rows
// hold fewer than the 700px findWindowHeader requires — the
// strict scan returns null even though the window is plainly on
// screen (m13 run 43715706248: the Terminal fragment holds
// ~304px/row at x599-902). This scan takes the longest
// consecutive run of rows holding >100 body-colour px as the
// band and returns its rect. It is used ONLY to derive a
// fragment raise point (see refocusFragmentRaisePointPartial),
// never to gate a focus click: a fragment header must never
// gate a focus click. Returns null when no band of >=10 rows
// exists. The band is the visible part of the window's top band,
// so it is clamped to FRAME_TITLE_BAR_HEIGHT rows — a taller
// band means the body leaked in below the top band.
function findWindowHeaderPartial(img) {
  const { width: W, pixels } = img;
  let best = null;
  let cur = null;
  const close = () => {
    if (cur && (!best || cur.bottom - cur.top > best.bottom - best.top)) best = cur;
    cur = null;
  };
  for (let y = 48; y < 672; y++) {
    let n = 0;
    let rowLeft = W;
    let rowRight = -1;
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      if (
        Math.abs(pixels[i] - WINDOW_BODY[0]) <= WINDOW_BODY_TOL &&
        Math.abs(pixels[i + 1] - WINDOW_BODY[1]) <= WINDOW_BODY_TOL &&
        Math.abs(pixels[i + 2] - WINDOW_BODY[2]) <= WINDOW_BODY_TOL
      ) {
        n++;
        if (x < rowLeft) rowLeft = x;
        if (x > rowRight) rowRight = x;
      }
    }
    if (n > 100) {
      if (!cur) cur = { top: y, bottom: y, left: rowLeft, right: rowRight };
      else {
        cur.bottom = y;
        if (rowLeft < cur.left) cur.left = rowLeft;
        if (rowRight > cur.right) cur.right = rowRight;
      }
    } else {
      close();
    }
  }
  close();
  if (!best || best.bottom - best.top + 1 < 10) return null;
  best.bottom = Math.min(best.bottom, best.top + FRAME_TITLE_BAR_HEIGHT - 1);
  return best;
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
  const kern = join(OUT, `m5-boot-${tag}-vmlinuz`);
  const initrd = join(OUT, `m5-boot-${tag}-initramfs.cpio.gz`);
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
  const logPath = join(OUT, `m5-boot-${tag}.log`);
  writeFileSync(logPath, "");
  const logStream = createWriteStream(logPath, { flags: "w" });
  const ctlSock = join(OUT, `m5-${tag}-ctl.sock`);
  const appdSock = join(OUT, `m5-${tag}-appd.sock`);
  const updSock = join(OUT, `m5-${tag}-upd.sock`);
  const aidSock = join(OUT, `m5-${tag}-aid.sock`);
  const qmpSock = join(OUT, `m5-${tag}-qmp.sock`);
  const qemu = spawn(
    QEMU,
    [
      "-machine",
      `q35,accel=${ACCEL}`,
      // Chromium + code-server need the headroom: the M4/M4.5 boots
      // ran -m 2048; the M5 boot notes say -m 4096.
      "-m",
      "4096",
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
      // User networking with the virtio NIC: the guest gets eth0
      // (10.0.2.15, gateway 10.0.2.2, slirp DNS 10.0.2.3). The plain
      // `-nic user` default is an e1000 with no guest driver — no
      // eth0 at all. The host's test-page server is reachable by the
      // guest at 10.0.2.2:<port> (ephemeral; see HTTP_PORT).
      "-nic",
      "user,model=virtio-net-pci",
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
  const qmpPath = join(OUT, `m5-${b.tag}-qmp.sock`);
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
  b.ctl = await connect(join(OUT, `m5-${b.tag}-ctl.sock`));
  b.appd = await connect(join(OUT, `m5-${b.tag}-appd.sock`));
  b.upd = await connect(join(OUT, `m5-${b.tag}-upd.sock`));
  b.aid = await connect(join(OUT, `m5-${b.tag}-aid.sock`));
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

// Wait for the M5 boot markers on the console. SEVYNOS_M5_READY is
// last in init (after the net probe), so waiting for it first implies
// the M4.5 markers are already in the log.
async function waitReady(b, version) {
  const ready5 = await waitForLog(b.logPath, /SEVYNOS_M5_READY/, 300000);
  if (!ready5) return null;
  const ready45 = await waitForLog(b.logPath, /SEVYNOS_M4_5_READY/, 30000);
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
  const netIf = await waitForLog(b.logPath, /M5 init: interface: eth0/, 30000);
  return { ready5, ready45, ready, marker, serving, good, netIf };
}

// Drive appd over its control serial; replies arrive as APPD log
// lines on the console (the boot log).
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

// Poll screendumps until the top bar + dock appear (the shell's first
// present can lag the mount by seconds under TCG; the m2-check
// render-timing flake). Returns the settled frame or null.
async function screenSettled(b, timeoutMs = 30000) {
  const shotPath = join(OUT, `m5-shot-${b.tag}.ppm`);
  const settleStart = Date.now();
  while (Date.now() - settleStart < timeoutMs) {
    try {
      const img = await shot(b.qmp, shotPath);
      const topBar = countColor(img, 34, 36, 43, 10, {
        x0: 0,
        y0: 0,
        x1: img.width,
        y1: 32,
      });
      const dockBg = countColor(img, 34, 36, 43, 10, {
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

// Poll screendumps until `pred(img)` returns a truthy count, or time
// out. Returns { count, img } on success, null on timeout.
async function pollPixels(b, name, pred, timeoutMs = 120000) {
  const shotPath = join(OUT, `m5-shot-${name}.ppm`);
  const deadline = Date.now() + timeoutMs;
  let last = 0;
  while (Date.now() < deadline) {
    try {
      const img = await shot(b.qmp, shotPath);
      const n = pred(img);
      last = n;
      if (n) return { count: n, img };
    } catch {
      // No readable frame yet; keep polling.
    }
    await sleep(2000);
  }
  return { count: last, img: null };
}

// --- the host test-page server ------------------------------------------
// Serves the two test pages on an ephemeral 127.0.0.1 port; the guest
// reaches them at 10.0.2.2:<port>. Both pages paint their FULL viewport one flat
// colour (red / green): any visible sliver of the Chromium window is
// detectable in a screendump and clickable to raise it, even with
// the Terminal window on top — the old build's "browser dead" failure
// would show nothing at all. The white heading proves text paints
// too. Page A is the render proof; page B is the Browser-app
// navigation proof.
const PAGE_A = `<!doctype html><html><head><title>SevynOS M5 Test Page</title><style>
body { margin: 0; background: #ff0000; font-family: sans-serif; }
h1 { color: #ffffff; font-size: 28px; margin: 24px 0 0 50px; }
</style></head><body><h1>SevynOS M5 Test Page</h1></body></html>`;
const PAGE_B = `<!doctype html><html><head><title>Second Page</title><style>
body { margin: 0; background: #00c853; font-family: sans-serif; }
h1 { color: #ffffff; font-size: 28px; margin: 24px 0 0 50px; }
</style></head><body><h1>Second Page</h1></body></html>`;

function startTestServer() {
  const server = http.createServer((req, res) => {
    if (req.url === "/m5-page.html") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(PAGE_A);
    } else if (req.url === "/m5-page2.html") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(PAGE_B);
    } else {
      res.writeHead(404);
      res.end("not found");
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

// Count a colour inside `rect`, skipping the pixels inside
// `exclude` (used to count the IDE workbench inside Chromium's
// viewport while the Terminal window sits on top of part of it).
function countColorInRect(img, r, g, b, tol, rect, exclude = null) {
  const { width: W, pixels } = img;
  let n = 0;
  for (let y = rect.y0; y < rect.y1; y++) {
    for (let x = rect.x0; x < rect.x1; x++) {
      if (
        exclude &&
        x >= exclude.x0 &&
        x < exclude.x1 &&
        y >= exclude.y0 &&
        y < exclude.y1
      ) {
        continue;
      }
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

// Bounding box of a colour in the frame (null when absent), plus
// the matching-pixel count `n`. The test pages paint the full
// viewport one flat colour, so the box is the visible part of
// Chromium's viewport — a LOCATOR only, never a click target
// (round 4: a single-colour bbox centre is the wrong target — the
// page strip is a thin band and stray pixels inflate the bbox, so
// the centre is usually bare desktop; click points come from
// findSolidRunPoint, which requires actual page pixels).
function findColorBBox(img, r, g, b, tol = 10, box = null) {
  const { width: W, height: H, pixels } = img;
  // Round 7: `box` restricts the scan to a rect {x0, y0, x1, y1}
  // (e.g. the link text's white pixels inside the blue viewport);
  // null scans the full frame, so existing callers are unaffected.
  const bx0 = box?.x0 ?? 0;
  const by0 = box?.y0 ?? 0;
  const bx1 = box?.x1 ?? W - 1;
  const by1 = box?.y1 ?? H - 1;
  let x0 = W;
  let y0 = H;
  let x1 = -1;
  let y1 = -1;
  let n = 0;
  for (let y = by0; y <= by1; y++) {
    for (let x = bx0; x <= bx1; x++) {
      const i = (y * W + x) * 3;
      if (
        Math.abs(pixels[i] - r) <= tol &&
        Math.abs(pixels[i + 1] - g) <= tol &&
        Math.abs(pixels[i + 2] - b) <= tol
      ) {
        n++;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;
  return { x0, y0, x1, y1, n };
}

// All visible fragments of `box` (a viewport rect) on a W x H
// screen, after removing every `covers` rect (windows sitting on top
// of it — at minimum the Terminal rect). Rect subtraction splits a
// fragment into up to four pieces. Empty when no part of the box is
// visible at all — the caller must then report the raise as failed,
// never click a point it cannot see. A fragment is safe to click
// whatever the stacking order is: when the covered window is
// actually behind, the fragment is still Chromium pixels; when it
// is in front, the fragment is the only Chromium left showing.
//
// Round 2 (run 14149910945): the strip formula assumed the visible
// viewport sticks out LEFT of the Terminal, so it clicked the
// midpoint of (viewport.x0, termPos.left) — (503,430) — which is
// INSIDE the Terminal when the only visible part is the RIGHT
// sliver (903-1080). The fragment is computed from the rect that
// is actually visible, so the click can never land inside the
// covering window.
function visibleFragments(box, covers, W, H) {
  if (!box) return [];
  let frags = [
    {
      x0: Math.max(box.x0, 0),
      y0: Math.max(box.y0, 0),
      x1: Math.min(box.x1, W - 1),
      y1: Math.min(box.y1, H - 1),
    },
  ];
  if (frags[0].x1 < frags[0].x0 || frags[0].y1 < frags[0].y0) return [];
  for (const cRaw of covers) {
    if (!cRaw) continue;
    // Covers arrive in either rect shape: window rects
    // ({left, top, right, bottom} from findWindowHeader) or colour
    // bboxes ({x0, y0, x1, y1} from findColorBBox). Normalise here
    // — the subtraction below reads x0/y0/x1/y1 only.
    const c = {
      x0: cRaw.x0 ?? cRaw.left,
      y0: cRaw.y0 ?? cRaw.top,
      x1: cRaw.x1 ?? cRaw.right,
      y1: cRaw.y1 ?? cRaw.bottom,
    };
    const next = [];
    for (const f of frags) {
      if (c.x1 < f.x0 || c.x0 > f.x1 || c.y1 < f.y0 || c.y0 > f.y1) {
        next.push(f);
        continue;
      }
      if (f.x0 < c.x0)
        next.push({ x0: f.x0, y0: f.y0, x1: Math.min(f.x1, c.x0 - 1), y1: f.y1 });
      if (f.x1 > c.x1)
        next.push({ x0: Math.max(f.x0, c.x1 + 1), y0: f.y0, x1: f.x1, y1: f.y1 });
      if (f.y0 < c.y0)
        next.push({
          x0: Math.max(f.x0, c.x0),
          y0: f.y0,
          x1: Math.min(f.x1, c.x1),
          y1: Math.min(f.y1, c.y0 - 1),
        });
      if (f.y1 > c.y1)
        next.push({
          x0: Math.max(f.x0, c.x0),
          y0: Math.max(f.y0, c.y1 + 1),
          x1: Math.min(f.x1, c.x1),
          y1: f.y1,
        });
    }
    frags = next;
    if (!frags.length) return [];
  }
  return frags;
}

// Largest visible fragment of `box` (see visibleFragments). Null
// when no part of the box is visible at all.
function visibleFragment(box, covers, W, H) {
  let best = null;
  let bestArea = -1;
  for (const f of visibleFragments(box, covers, W, H)) {
    const area = (f.x1 - f.x0 + 1) * (f.y1 - f.y0 + 1);
    if (area > bestArea) {
      bestArea = area;
      best = f;
    }
  }
  return best;
}

// MIN_SOLID_RUN_PX: a raise click must land on a solid run of page
// pixels at least this long (contiguous horizontally). Measured on
// the failed runs' frames, the real example.com strip's #eeeeee
// runs are 753px (rows y 272-285, x 129-881) and its white runs
// 768px — a 100px bar sits far below any real page strip and far
// above anything stray pixels form (they never run contiguously).
const MIN_SOLID_RUN_PX = 100;

// Centre of the LARGEST SOLID RUN of the target colour inside the
// given visible fragments — the round-4 raise target. A
// single-colour bbox centre is the WRONG target: the page strip is
// a thin horizontal band and stray pixels inflate the bbox, so the
// centre is usually NOT on the page (m13 run 43694717539: bbox
// (19,17)-(1183,788), centre (601,400) on bare desktop; m5 run
// 43694717554: bbox centre (503,152) on bare desktop, ~8px above
// the real band). The run is a cluster of ACTUAL page pixels, so
// its centre is on the page by construction. Ties (several rows
// share the longest run, e.g. a solid viewport) resolve to the
// median such row, i.e. the vertical centre of the solid block.
// Returns { x, y, run } or null when no run reaches
// MIN_SOLID_RUN_PX — the caller must then NOT click at all and
// report the raise as failed. The run is searched ONLY within the
// fragments (visible page area), never the whole screen.
function findSolidRunPoint(img, r, g, b, frags, tol = 10) {
  const { width: W, pixels } = img;
  const matches = (x, y) => {
    const i = (y * W + x) * 3;
    return (
      Math.abs(pixels[i] - r) <= tol &&
      Math.abs(pixels[i + 1] - g) <= tol &&
      Math.abs(pixels[i + 2] - b) <= tol
    );
  };
  let bestLen = 0;
  let bestRuns = [];
  for (const f of frags ?? []) {
    for (let y = f.y0; y <= f.y1; y++) {
      let run = 0;
      let start = f.x0;
      for (let x = f.x0; x <= f.x1 + 1; x++) {
        if (x <= f.x1 && matches(x, y)) {
          if (run === 0) start = x;
          run++;
        } else {
          if (run > bestLen) {
            bestLen = run;
            bestRuns = [{ x0: start, y, len: run }];
          } else if (run === bestLen && run > 0) {
            bestRuns.push({ x0: start, y, len: run });
          }
          run = 0;
        }
      }
    }
  }
  if (bestLen < MIN_SOLID_RUN_PX) return null;
  const mid = bestRuns[Math.floor((bestRuns.length - 1) / 2)];
  return { x: mid.x0 + Math.floor((mid.len - 1) / 2), y: mid.y, run: mid.len };
}

// Whether the pixel at (x, y) matches the colour — a point
// verification for click targets derived another way (e.g. the
// link-page click, whose point is the blue bbox centre because the
// link is flex-centred there).
function pixelMatches(img, x, y, r, g, b, tol = 10) {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return false;
  const i = (y * img.width + x) * 3;
  return (
    Math.abs(img.pixels[i] - r) <= tol &&
    Math.abs(img.pixels[i + 1] - g) <= tol &&
    Math.abs(img.pixels[i + 2] - b) <= tol
  );
}

// REFOCUS_JUMP_PX: the largest per-edge move accepted as "the same
// window" when a fresh header is compared with the last known good
// one. Windows do move mid-run, but only by a few px; a covered
// header jumps by hundreds.
const REFOCUS_JUMP_PX = 60;

// First-attempt refocus click gate (round 4, m5 run 43694717554):
// the title/input clicks may run ONLY when the Terminal header was
// freshly detected in the current frame AND the clicks land inside
// the detected window. The m5 failure clicked stale termPos points
// (title (153,301), input (303,768)) when NO Terminal was on
// screen at all — the input click hit the dock and launched
// Calendar (nodeId 43). `fresh` is this frame's findWindowHeader
// result (null when nothing was detected); `known` is the last
// known good rect (null on the very first refocus). The title point
// (left+50, top+15) must lie inside the fresh rect. The input point
// is (left+200, top+482): its x must lie inside the fresh rect and
// its y must be on screen — its y-containment is the fresh top
// itself (the input row is top+482 by construction), NOT
// findWindowHeader's bottom: its scan stops at y=672 while the
// window actually runs to ~top+499, so `bottom` is not the window's
// bottom edge. The 50/15/200/482 offsets must match
// clickTitleAndInput below. False means: do NOT click — the caller
// falls through to the guarded second attempt (or fails fast when
// no fresh header exists at all).
function refocusFirstAttemptSafe(fresh, known, W, H) {
  if (!fresh) return false;
  if (known) {
    if (
      Math.abs(fresh.top - known.top) > REFOCUS_JUMP_PX ||
      Math.abs(fresh.left - known.left) > REFOCUS_JUMP_PX ||
      Math.abs(fresh.bottom - known.bottom) > REFOCUS_JUMP_PX ||
      Math.abs(fresh.right - known.right) > REFOCUS_JUMP_PX
    ) {
      return false;
    }
  }
  const titleX = fresh.left + 50;
  const titleY = fresh.top + 15;
  if (titleX > fresh.right || titleY > fresh.bottom) return false;
  const inputX = fresh.left + 200;
  const inputY = fresh.top + 482;
  if (inputX > fresh.right || inputY < 0 || inputY >= H) return false;
  return true;
}

// Round 5 (runs 43699446057/43699446209): the refocus recovery
// helpers. The round-4 second attempt clicked the visible Terminal
// fragment centre ONCE and then verified — but that click raises
// the window at the compositor level while landing on the Terminal
// BODY, not the TextInput, so focus never transferred and the
// verify still failed. The recovery must therefore be two-phase:
// raise, then RE-DERIVE the header from a fresh frame, then click
// the input and verify. These pure helpers are the recovery's
// decisions, so the harness unit test can extract and drive them
// against the real failed-run frames.
//
// Geometry the guards rest on (measured from the aaef509c frames,
// 1280x800):
// - The Terminal window's TRUE bottom is top+499 (the window runs
//   to y~785 for a top of 286); findWindowHeader's `bottom` is
//   only the #111827 band's end (671 — its scan stops at y=672),
//   so it must never be used as the window's bottom edge.
// - The dock pill spans y~702-792 and its icons y~709-790; the
//   Terminal's input row (top+482, e.g. y=769) sits INSIDE the
//   dock's y-band. A click at the input point that misses the
//   Terminal therefore hits a dock icon: (303,768) is the red C
//   icon in this run's refocus frame. DOCK_ICON_TOP_Y=740 is the
//   dock-band threshold (established in round 4): no blind click
//   may land at y>=740 unless the current frame proves Terminal
//   pixels are at that exact point.
// - A click on bare desktop HIDES all windows (this run: the IDE
//   step's stale-viewport click at (992,430) hit desktop and the
//   next two shots show the bare "Welcome to SevynOS" desktop —
//   Terminal and Chromium both gone). So a recovery click must
//   land on verified Terminal pixels (or the Terminal's own dock
//   icon), never on desktop.
const TERMINAL_WINDOW_HEIGHT_PX = 499;
const DOCK_BAND_TOP_Y = 700;
const DOCK_ICON_TOP_Y = 740;
const MIN_DOCK_ICON_RUN_PX = 20;
// Stage 5: a run longer than a dock icon can be is a window
// sliver, not the icon — the Terminal's own bottom rows show
// below Chromium in the dock band (a 864px run at y=791 in the
// M5 IDE-refocus crash frames, run 45803769258), and the merge
// below centres on the longest run, so the sliver dragged the
// "icon" point to (731,746), inside Chromium — a no-op click
// that raised nothing. Dock icons are ~64px wide (measured
// runs up to 64px); 100px caps the icon with margin while
// excluding any window sliver.
const MAX_DOCK_ICON_RUN_PX = 100;
// The input row's background colour (#1f2937): the neighbourhood
// check in refocusInputPointSafe counts it around the click point.
const TERMINAL_INPUT_RGB = [31, 41, 55];

// Guarded centre of the visible Terminal fragment (round-4 second
// attempt, factored out unchanged): the fresh fragment
// INTERSECTED with the last known good window rect. Returns
// {x, y} or null when the intersection is empty or the centre
// would leave the known rect / the frame / the dock band. The
// centre is inside termPos, whose bottom (<=671) is far above the
// dock row, so it can never land on a dock icon; it may still
// land on Chromium where Chromium covers the fragment's centre —
// harmless (no RN Pressable there) — and the verify arbitrates.
function refocusFragmentRaisePoint(fresh, known, W, H) {
  if (!fresh || !known) return null;
  const ix0 = Math.max(fresh.left, known.left);
  const iy0 = Math.max(fresh.top, known.top);
  const ix1 = Math.min(fresh.right, known.right);
  const iy1 = Math.min(fresh.bottom, known.bottom);
  const cx = Math.round((ix0 + ix1) / 2);
  const cy = Math.round((iy0 + iy1) / 2);
  const safePoint =
    ix0 <= ix1 &&
    iy0 <= iy1 &&
    cx >= known.left &&
    cx <= known.right &&
    cy >= known.top &&
    cy <= known.bottom &&
    cy < DOCK_ICON_TOP_Y &&
    cx >= 0 &&
    cx < W &&
    cy >= 0 &&
    cy < H;
  return safePoint ? { x: cx, y: cy } : null;
}

// Raise point from a PARTIAL Terminal fragment (round 8, run
// 43715706248, head 0f82d7d9): the strict scan returns null when
// the header is covered, but the Terminal body still shows as a
// fragment — in the crash run, ~304px of #111827 at x599-902 on
// rows y492+ (the dragged-aside Browser window + raised Chromium
// cover the header). The fragment's rect comes from
// findWindowHeaderPartial; this helper finds the longest run of
// Terminal-colour pixels inside (fragment ∩ known window) and
// returns its centre — a VERIFIED Terminal pixel, so the raise
// click lands on the Terminal, never on the covering window.
// The plain intersection centre is NOT enough: the partial rect
// merges the fragment with the covering Browser window's own
// dark pixels — left=0 in the crash frame — so its centre
// (502,581) is Browser body (measured [229,231,235], not
// #111827), and clicking it would raise the Browser instead.
// Returns null when no run reaches 20px, when the point would
// leave the known rect / the frame / the dock band, or when
// either rect is null. Among the longest rows the one closest
// to the fragment's vertical centre wins, so the click lands
// mid-fragment, not on its edge.
function refocusFragmentRaisePointPartial(partial, known, img, W, H) {
  if (!partial || !known) return null;
  const ix0 = Math.max(partial.left, known.left);
  const iy0 = Math.max(partial.top, known.top);
  const ix1 = Math.min(partial.right, known.right);
  const iy1 = Math.min(partial.bottom, known.bottom);
  if (ix0 > ix1 || iy0 > iy1) return null;
  const midY = (iy0 + iy1) / 2;
  let best = null;
  for (let y = iy0; y <= iy1; y++) {
    let s = -1;
    for (let x = ix0; x <= ix1 + 1; x++) {
      const m = x <= ix1 && pixelMatches(img, x, y, 17, 24, 39);
      if (m && s < 0) s = x;
      if (!m && s >= 0) {
        const len = x - s;
        if (
          !best ||
          len > best.len ||
          (len === best.len && Math.abs(y - midY) < Math.abs(best.y - midY))
        ) {
          best = { x0: s, x1: x - 1, y, len };
        }
        s = -1;
      }
    }
  }
  if (!best || best.len < 20) return null;
  const cx = Math.round((best.x0 + best.x1) / 2);
  const cy = best.y;
  const safePoint =
    cx >= known.left &&
    cx <= known.right &&
    cy >= known.top &&
    cy <= known.bottom &&
    cy < DOCK_ICON_TOP_Y &&
    cx >= 0 &&
    cx < W &&
    cy >= 0 &&
    cy < H;
  return safePoint ? { x: cx, y: cy } : null;
}

// The Terminal's dock icon, found in the CURRENT frame: the only
// #111827 block in the dock band. The Terminal icon is dark navy
// (its window colour); every other dock icon is a bright colour
// and the dock background is #39393b, so a >=20px run of #111827
// in the dock band is the icon — measured on this run's refocus
// frame, where the icon is the unique such block (x968-1031,
// y709-772, runs up to 64px; scattered matches are <10px).
// `known` is the last known good window rect (null when there is
// none): pixels inside its constructed rect (top..top+499) are the
// window itself, not the icon, and are excluded. Returns the icon
// bbox centre {x, y} or null when no such block is visible.
// Clicking it raises the running Terminal's window (the dot under
// the icon marks it running); it is the ONLY on-screen affordance
// for the Terminal when no window is visible at all.
function findTerminalDockIcon(img, known) {
  const { width: W, height: H } = img;
  const runs = [];
  for (let y = DOCK_BAND_TOP_Y; y < H; y++) {
    let s = -1;
    for (let x = 0; x < W; x++) {
      const inWindow =
        known &&
        x >= known.left &&
        x <= known.right &&
        y >= known.top &&
        y <= known.top + TERMINAL_WINDOW_HEIGHT_PX;
      const m = !inWindow && pixelMatches(img, x, y, 17, 24, 39);
      if (m && s < 0) s = x;
      if (!m && s >= 0) {
        // Stage 5: drop over-long runs — a window sliver, not an
        // icon (see MAX_DOCK_ICON_RUN_PX above). Without the cap
        // the sliver becomes the longest run and the bbox merge
        // centres on it instead of on the icon.
        if (x - s >= MIN_DOCK_ICON_RUN_PX && x - s <= MAX_DOCK_ICON_RUN_PX)
          runs.push({ x0: s, x1: x - 1, y });
        s = -1;
      }
    }
    if (s >= 0 && W - s >= MIN_DOCK_ICON_RUN_PX && W - s <= MAX_DOCK_ICON_RUN_PX) {
      runs.push({ x0: s, x1: W - 1, y });
    }
  }
  if (runs.length === 0) return null;
  let longest = runs[0];
  for (const r of runs) {
    if (r.x1 - r.x0 > longest.x1 - longest.x0) longest = r;
  }
  // The icon's bbox: every qualifying run overlapping the longest
  // run's x-range (the white ">" glyph splits the icon's middle
  // rows into two shorter runs, which still overlap it).
  let x0 = longest.x0;
  let x1 = longest.x1;
  let y0 = longest.y;
  let y1 = longest.y;
  for (const r of runs) {
    if (r.x0 <= x1 + 10 && r.x1 >= x0 - 10) {
      if (r.x0 < x0) x0 = r.x0;
      if (r.x1 > x1) x1 = r.x1;
      if (r.y < y0) y0 = r.y;
      if (r.y > y1) y1 = r.y;
    }
  }
  return { x: Math.round((x0 + x1) / 2), y: Math.round((y0 + y1) / 2) };
}

// Last-known-good input-click guard (round 5). The input point
// (left+200, top+482) is returned ONLY when the CURRENT frame
// proves the Terminal's input row is on screen at that exact
// point: the point must lie inside the constructed window rect
// (left..right, top..top+499 — the true bottom, not
// findWindowHeader's band end) and inside the frame, AND at least
// half the pixels in a 41x11 box around it must be the input-row
// background colour OR the Terminal body colour. That last clause
// is what makes the dock-band overlap safe: the input row sits in
// the dock's y-band, so a blind click there would hit a dock icon
// (this run's (303,768) is the red C icon when the Terminal is
// hidden — measured 0/451 input-row pixels there, vs 0.82-0.92
// when the row is present). When the Terminal is absent the frame
// shows the dock icon, not input-row pixels, so the guard refuses
// and the caller fails fast instead of launching an app.
// Stage 5: the input row counts the body colour too. The
// unfocused input row renders as the window body colour
// (#111827), not #1f2937 — the M5 crash frames (runs 45803769258
// + 45811879516) measure 0/451 #1f2937 in the guard box but
// 301-342/451 #111827 when the row is present, and 0/451 #111827
// on the bare desktop (the point lands on the red C icon there),
// so the body colour discriminates just as well. Returns
// {x, y} or null.
// Visible fragment of the Terminal's TITLE BAR within the known
// window rect (round 7, M5 run 45833879589). When Chromium covers
// the header the strict scan returns null, but the bar still peeks
// out where Chromium does not overlap in x — in the crash run, a
// solid 79px run of #111827 at x103-181 over y286-332. The scan
// covers the header band (top..top+43, the band
// refocusFirstAttemptSafe uses) and returns the centre of the
// longest run of header-colour pixels, preferring the row closest
// to the band's vertical centre among the longest runs (the title
// text splits some rows). Runs whose centre falls in the window
// controls zone (within 120px of the right edge) are rejected —
// the peek must never click minimize/maximize/close. Returns null
// when no run reaches 20px. The point is always above the dock
// band, so the click reaches the Terminal, never the dock.
function findTitlePeekPoint(known, img, W, H) {
  if (!known) return null;
  const y0 = Math.max(known.top, 48);
  const y1 = Math.min(known.top + 43, known.bottom, H - 1);
  const x0 = Math.max(known.left, 0);
  const x1 = Math.min(known.right, W - 1);
  if (y0 > y1 || x0 > x1) return null;
  const midY = (y0 + y1) / 2;
  let best = null;
  for (let y = y0; y <= y1; y++) {
    let s = -1;
    for (let x = x0; x <= x1 + 1; x++) {
      // tol=2: the title bar is exactly #111827; the wallpaper
      // gradient reads (17,24,42) — blue off by 3 — and must not
      // count as a peek (verified on the run-7 frames).
      const m = x <= x1 && pixelMatches(img, x, y, 17, 24, 39, 2);
      if (m && s < 0) s = x;
      if (!m && s >= 0) {
        const len = x - s;
        const cx = Math.round((s + x - 1) / 2);
        // Round 10 (M5 run 45870060146): the visible title sliver
        // can be as narrow as 11px — the Browser window's left edge
        // (x122) leaves only x103-113 of exact #111827, the rest
        // fading through an ~8px edge gradient — so a 20px minimum
        // misses it and the raise never runs. 8px keeps the run well
        // above single-pixel noise while tol=2 still excludes the
        // wallpaper gradient (blue off by 3); the scan is confined
        // to the known Terminal rect, and a full-band scan of the
        // crash frame shows the 11px sliver is the ONLY run >=6px
        // in the band, so the only exact-#111827 surface here is
        // the Terminal header itself.
        if (
          len >= 8 &&
          cx < known.right - 120 &&
          (!best ||
            len > best.len ||
            (len === best.len && Math.abs(y - midY) < Math.abs(best.y - midY)))
        ) {
          best = { x0: s, x1: x - 1, y, len };
        }
        s = -1;
      }
    }
  }
  if (!best) return null;
  const cx = Math.round((best.x0 + best.x1) / 2);
  const cy = best.y;
  if (cx < known.left || cx > known.right || cy < known.top || cy > known.bottom)
    return null;
  if (cy >= DOCK_ICON_TOP_Y) return null;
  return { x: cx, y: cy };
}

function refocusInputPointSafe(known, img, W, H) {
  if (!known) return null;
  const x = known.left + 200;
  const y = known.top + 482;
  if (
    x < known.left ||
    x > known.right ||
    y < known.top ||
    y > known.top + TERMINAL_WINDOW_HEIGHT_PX ||
    x < 0 ||
    x >= W ||
    y < 0 ||
    y >= H
  ) {
    return null;
  }
  let n = 0;
  let tot = 0;
  for (let yy = Math.max(0, y - 5); yy <= Math.min(H - 1, y + 5); yy++) {
    for (let xx = Math.max(0, x - 20); xx <= Math.min(W - 1, x + 20); xx++) {
      tot++;
      if (
        pixelMatches(
          img,
          xx,
          yy,
          TERMINAL_INPUT_RGB[0],
          TERMINAL_INPUT_RGB[1],
          TERMINAL_INPUT_RGB[2],
        ) ||
        pixelMatches(img, xx, yy, 17, 24, 39)
      ) {
        n++;
      }
    }
  }
  return tot > 0 && n / tot >= 0.5 ? { x, y } : null;
}

async function main() {
  for (const f of ["vmlinuz", "initramfs.cpio.gz", "os-version"]) {
    if (!existsSync(join(OUT, f))) {
      console.error(
        `error: missing ${join(OUT, f)} — run v2/image/build-m5-image.sh first`,
      );
      process.exit(1);
    }
  }
  const versionV1 = readFileSync(join(OUT, "os-version"), "utf8").trim();
  let internetSkipped = false;

  // 0. Setup: data disk (slot A = the built image) + the host
  // test-page server.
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
  const server = await startTestServer();
  HTTP_PORT = server.address().port;
  check(`setup: host test-page server on 127.0.0.1:${HTTP_PORT}`, true);

  // 1. Boot.
  const b = await boot("1");
  await connectSockets(b);
  check("boot: QMP + control serials connected", true);
  const r1 = await waitReady(b, versionV1);
  check("boot: M5 ready (SEVYNOS_M5_READY)", !!r1?.ready5);
  check("boot: M4.5 stack intact (SEVYNOS_M4_5_READY)", !!r1?.ready45);
  check("boot: M4 stack intact (SEVYNOS_M4_READY)", !!r1?.ready);
  check(
    "boot: slot/version marker (A, v1)",
    !!r1?.marker && r1.marker.includes(`VERSION ${versionV1}`),
    r1?.marker || "(no marker)",
  );
  check("boot: code-server serving", !!r1?.serving, r1?.serving || "(no serving line)");
  check("boot: slot A marked good", !!r1?.good);
  check("boot: init net probe found eth0", !!r1?.netIf, r1?.netIf || "(no M5 init line)");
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
  // QKeyCode names for the characters the check types. Shifted
  // characters hold left Shift while tapping the base key.
  const QCODE_FOR = {
    " ": "spc",
    "/": "slash",
    ".": "dot",
    "-": "minus",
  };
  const SHIFT_QCODE_FOR = {
    ":": "semicolon",
    "?": "slash",
    "=": "equal",
    "&": "7",
    "%": "5",
  };
  for (const c of "abcdefghijklmnopqrstuvwxyz0123456789") QCODE_FOR[c] = c;
  const typeText = async (s) => {
    for (const ch of s) {
      if (ch >= "A" && ch <= "Z") {
        await keyDown("shift");
        await keyTap(QCODE_FOR[ch.toLowerCase()]);
        await keyUp("shift");
        await sleep(60);
        continue;
      }
      const shiftQc = SHIFT_QCODE_FOR[ch];
      if (shiftQc) {
        await keyDown("shift");
        await keyTap(shiftQc);
        await keyUp("shift");
        await sleep(60);
        continue;
      }
      const qc = QCODE_FOR[ch];
      if (!qc) throw new Error(`m5-check: no QKeyCode for ${JSON.stringify(ch)}`);
      await keyTap(qc);
      await sleep(60);
    }
  };
  // Type a command into the Terminal's input and submit it; wait for
  // the host's EXEC log line (proves the command ran) and, when
  // given, a JS marker pattern from the app. The EXEC wait is 120 s:
  // typing under TCG is slow. `browser open` returns in seconds now
  // (launch-and-return: "opened" on a fast start, "launched" on a
  // slow one — the caller polls `browser status` / `browser tabs`
  // for readiness), so the 120 s is typing headroom, not a CDP wait.
  // execRe overrides the expected EXEC line (the default is `-> 0`);
  // pass /-> [01]/ when the command legitimately exits 1, e.g.
  // `browser status` while Chromium is still starting.
  // Round 9 (PR #117, run 43720789371, head 242ad0ba): re-click
  // the Terminal's input immediately before typing a command. The
  // refocus click that verified focus can LAND (nodeId 56,
  // TextInput) and the typed text still go nowhere — in the
  // failing run the Terminal never executed `browser tabs` in 8
  // minutes while the refocus click had landed, most plausibly
  // lost to a focus transition while Chromium was still
  // mapping/raising. So the click that focuses the input for THIS
  // command is taken from a FRESH frame right before typing,
  // guarded by refocusInputPointSafe (the point must provably be
  // the input row — a blind click at the last-known point can land
  // on a dock icon when the Terminal is hidden). When the guard
  // refuses, the command is typed anyway (same as before — the
  // caller already refocused); the re-click is best-effort, never
  // a gate.
  const clickTerminalInputNow = async () => {
    if (!termPos) return false;
    const frame = await shot(b.qmp, join(OUT, "m5-shot-termcmd-input.ppm"));
    const pt = refocusInputPointSafe(termPos, frame, frame.width, frame.height);
    if (!pt) return false;
    await moveTo(pt.x, pt.y, frame.width, frame.height);
    await sleep(300);
    await click();
    await sleep(300);
    return true;
  };
  const termCmd = async (cmd, marker = null, execRe = null, execTimeoutMs = 120000) => {
    const before = logLines(b.logPath).length;
    // Round 3 (run 43690022156): CLEAR the input before typing.
    // The Terminal app clears its input in submit() (setInput("")),
    // but only when a command is SUBMITTED — text typed while focus
    // was lost (Chromium steals focus as its window maps,
    // mid-typing) sits un-submitted in the input, and the next
    // command concatenates onto it: the failed run logged
    // `EXEC sevyn browser stabrowser status -> 1` ("browser sta"
    // left over from an interrupted typing + "browser status").
    // Ctrl+U / select-all are NOT used: the Terminal app has no key
    // handler for them and the host TextInput's control-key support
    // is unverified — but the app's own submit-clear IS proven, so
    // the harness flushes with Enter (an empty input submits "" and
    // only echoes, per run() — harmless) and waits 2 s for the
    // submit to settle. The typed command is queued after the clear
    // in the update order, so even a slow stale command cannot wipe
    // it. This is a harness workaround for a Terminal product bug
    // (the input does not reliably clear / focus loss leaves
    // partial text); the Terminal app itself is untouched.
    await key("ret");
    await sleep(2000);
    await clickTerminalInputNow();
    await typeText(cmd);
    await key("ret");
    // Round 9: the EXEC wait is Terminal-scoped (see
    // waitForTerminalExec) — an unscoped wait passes on the
    // Browser app's refresh-loop traffic while the Terminal never
    // ran the command. Verbs with no Terminal echo (activate,
    // close) are never emitted by any other app, so they keep the
    // plain wait.
    const execPattern =
      execRe ??
      new RegExp(`EXEC sevyn ${cmd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} -> 0`);
    const echoRe = terminalEchoRe(cmd);
    const exec = echoRe
      ? await waitForTerminalExec(b.logPath, execPattern, echoRe, execTimeoutMs, before)
      : await waitForLog(b.logPath, execPattern, execTimeoutMs, before);
    let hit = null;
    if (marker) {
      hit = await waitForLog(b.logPath, marker, 15000, before);
    }
    return { exec, hit };
  };
  // Poll `browser status` until the marker reports Chromium running
  // (the open returns "launched" on a slow start, so the check must
  // wait for CDP before asserting on tabs or pixels). Retries up to
  // `attempts` times; returns the marker line or null.
  const pollBrowserReady = async (attempts = 6) => {
    for (let i = 0; i < attempts; i++) {
      // Chromium takes keyboard focus when its window opens, so the
      // Terminal must be raised + refocused before typing into it.
      await refocusTerminal();
      const { hit } = await termCmd(
        "browser status",
        /TERMINAL browser-status running=yes/,
        /EXEC sevyn browser status -> [01]/,
        20000,
      );
      if (hit) return hit;
      await sleep(5000);
    }
    return null;
  };
  // Run `browser tabs` until the marker line matches `pattern`
  // (the title arrives over CDP once the page loads). Retries up to
  // `attempts` times; returns the marker line or null. execRe
  // overrides the expected EXEC line (the default is `-> 0`); pass
  // /-> [01]/ when the command legitimately exits 1, e.g. `browser
  // tabs` after closing the last tab stopped Chromium.
  const pollTabsTitle = async (pattern, attempts = 4, execRe = null) => {
    for (let i = 0; i < attempts; i++) {
      const { hit } = await termCmd("browser tabs", pattern, execRe);
      if (hit) return hit;
      await sleep(5000);
    }
    return null;
  };
  const parseTabsMarker = (line) => {
    // Titles contain spaces ('SevynOS M5 Test Page'), so [^ ]* would
    // stop at the first one and the tab id would never be recorded.
    const titles = line.match(/titles=(.*?) ids=/)?.[1]?.split("|") ?? [];
    const ids = line.match(/ids=(\S+)/)?.[1]?.split("|") ?? [];
    return { titles, ids };
  };
  // Click the Terminal's input row to give it keyboard focus again
  // (Chromium's window takes focus when it opens). The click lands
  // INSIDE the TextInput (left+200): left+50 misses it and lands on
  // the `sevyn>` prompt label (round 3 — see clickTitleAndInput).
  //
  // ROUND 2 (m13 run 14150434065 — same helper, same failure mode):
  // findWindowHeader matches #111827, the Terminal's BODY colour
  // — the window's top band. Once Chromium covers the Terminal's
  // top band, the first visible #111827 row drops hundreds of px, so
  // the title click lands mid-body and the input click lands
  // off-screen, and neither focuses the TextInput — while every
  // later refocus repeats the same broken geometry and no typed
  // command ever runs. So a fresh position is trusted ONLY when it
  // is consistent with the last known good one, the clicks are
  // clamped into the frame, and focus is VERIFIED: a cheap
  // `browser status` must produce an EXEC line within 25 s, or the
  // run fails fast with HARNESS FAILURE instead of burning 120 s
  // per step. A failed refocus throws: no later step can pass
  // without a focusable Terminal, and the main().catch handler
  // records the failure in m5-check.json.
  //
  // RED_MIN_WIDTH_PX: a rendered page's visible viewport must be
  // at least this wide — the full Chromium window measures 768
  // wide, while a Terminal-covered sliver is ~178 wide (round 2).
  const RED_MIN_WIDTH_PX = 400;
  // REFOCUS_JUMP_PX lives at the top level (used by the
  // refocusFirstAttemptSafe gate as well as the consistency check
  // below).
  let termPos = null;
  const refocusTerminal = async () => {
    // Round 4 (M5 run 45817659596): refocus decisions are logged
    // so the next failure is diagnosable from the job log alone —
    // no 365 MB artifact download to see which branch ran.
    const diag = (msg) => console.log(`refocus: ${msg}`);
    const shotNow = await shot(b.qmp, join(OUT, "m5-shot-refocus.ppm"));
    const termFresh = findWindowHeader(shotNow);
    if (termFresh) {
      if (!termPos) {
        termPos = termFresh;
      } else {
        // Accept the fresh rect only if it is the same window
        // (small delta on every edge) AND the input click it
        // implies lands inside the frame and inside the detected
        // window rect. A covered header fails both: the visible
        // #111827 fragment starts hundreds of px below the real
        // top, and top+482 lands past the frame / past the rect.
        const freshInputY = termFresh.top + 482;
        const consistent =
          Math.abs(termFresh.top - termPos.top) <= REFOCUS_JUMP_PX &&
          Math.abs(termFresh.left - termPos.left) <= REFOCUS_JUMP_PX &&
          Math.abs(termFresh.bottom - termPos.bottom) <= REFOCUS_JUMP_PX &&
          Math.abs(termFresh.right - termPos.right) <= REFOCUS_JUMP_PX &&
          freshInputY >= 0 &&
          freshInputY < shotNow.height &&
          freshInputY <= termFresh.bottom;
        if (consistent) termPos = termFresh;
        // else: keep the last known good position — the fresh rect
        // is a covered fragment, not the window.
      }
    }
    diag(
      `start fresh=${termFresh ? `${termFresh.left},${termFresh.top}-${termFresh.right},${termFresh.bottom}` : "null"} known=${termPos ? `${termPos.left},${termPos.top}-${termPos.right},${termPos.bottom}` : "null"} gate=${refocusFirstAttemptSafe(termFresh, termPos, shotNow.width, shotNow.height)}`,
    );
    if (!termPos) {
      throw new Error(
        "HARNESS FAILURE: refocus failed — no Terminal header detected in the current frame and no known window position; the Terminal never regained focus, so no typed command can run",
      );
    }
    const clampX = (x) => Math.max(0, Math.min(x, shotNow.width - 1));
    const clampY = (y) => Math.max(0, Math.min(y, shotNow.height - 1));
    const clickTitleAndInput = async () => {
      // Raise first: Chromium's window is cascaded on top of the
      // Terminal when it opens, so the input row may be covered. The
      // title bar peeks out above the cascaded window — clicking it
      // raises the Terminal. The title click is a BEST-EFFORT
      // compositor raise only: the title bar has NO focusable target
      // (the title text is a non-pressable Text node — the failed
      // run logged nodeId -1 for it — and the only Pressables up
      // there are the window controls, which must never be clicked).
      // Focus comes from the input click below + the verify after
      // it, never from this click. Both clicks are clamped into the
      // frame — an off-screen click can never focus anything.
      await moveTo(
        clampX(termPos.left + 50),
        clampY(termPos.top + 15),
        shotNow.width,
        shotNow.height,
      );
      await sleep(300);
      await click();
      await sleep(300);
      // Input click: INSIDE the TextInput. Its left edge is ~left+69
      // (the yellow focus border starts at x=172 for a window at
      // left=103, measured from the failed run's screendumps);
      // left+50 lands on the `sevyn>` prompt label, ~19px short of
      // the input (nodeId -1 in both failed runs). left+200 is
      // proven: the launch click at left+200 hit the TextInput
      // (nodeId 56) and every command typed after it ran.
      await moveTo(
        clampX(termPos.left + 200),
        clampY(termPos.top + 482),
        shotNow.width,
        shotNow.height,
      );
      await sleep(300);
      await click();
      await sleep(300);
    };
    // Verify focus: type a cheap read-only command and require its
    // EXEC line within 25 s. `browser status` also confirms the CLI
    // path. Without this, a missed focus burns 120 s in the next
    // termCmd — and every step after it.
    // Round 7 (run 43709802164, dbdda2ae): the window was 10 s and
    // the run crashed on it three times in a row — every refocus
    // click LANDED on the TextInput (nodeId 56) and every EXEC
    // arrived, but 15.1–15.3 s after its click (1016055→1031307,
    // 1033113→1048189, 1051215→1066459), past the 10 s window.
    // Round 5 saw the same shape at 15.8 s. The guest is not
    // losing focus late in the run — its EXEC latency grows to
    // ~15 s with Chromium + the Browser app resident — so the
    // window is 25 s: it covers the worst observed latency
    // (15.8 s) with margin, and a genuinely lost focus still
    // fails fast instead of burning 120 s per step. If a future
    // run shows an EXEC later than 25 s, that is new evidence
    // for a late-EXEC re-check, not for another blind extension.
    // Round 6 (M5 run 45829947853): the probe is `net status`,
    // not `browser status`. The refocus must prove FOCUS, and
    // `browser status` on this branch is the slowest CLI call in
    // the harness: 2 CDP requests + the new Stage 5 runtime
    // roundtrip, against the host's 10 s exec kill — ~3 s when
    // Chromium is idle, over budget after the warm-open relaunch
    // + page load (SIGKILL, exit 124, which the [01] pattern
    // rejects). `net status` is local (no CDP, no runtime socket)
    // and Terminal-scoped (see terminalEchoRe), so a failed verify
    // now means the input never ran, not that the browser CLI was
    // slow. On failure the discriminator below tells the two
    // apart directly: a Terminal-scoped EXEC with ANY exit code
    // means the command ran (focus worked) and was killed/slow;
    // no such line means the command was never typed (focus
    // broken). The Browser app never runs `net status`, so the
    // EXEC line is Terminal-specific even before scoping.
    const verifyFocus = async () => {
      const before = logLines(b.logPath).length;
      const { exec } = await termCmd(
        "net status",
        null,
        /EXEC sevyn net status -> [01]/,
        25000,
      );
      if (!exec) {
        const ran = await waitForTerminalExec(
          b.logPath,
          /EXEC sevyn net status -> \d+/,
          /JS TERMINAL net-status/,
          2000,
          before,
        );
        diag(`verify exec=false ran=${ran ? ran.trim() : "no-exec-line"}`);
        return false;
      }
      diag(`verify exec=true`);
      return true;
    };
    // Round 8 (m13 run 43715706248, head 0f82d7d9 — same refocus
    // code here): wait for a Terminal RELAUNCHED from the dock
    // to become ready — and only then let the caller start a
    // verify window. In the crash run the dock click relaunched
    // Terminal (new pid 1290) and the harness gave up ~3.5 s
    // later, while the fresh app was still loading its bundle
    // and initializing EGL/llvmpipe: the fresh frame showed no
    // header at all (zero #111827 rows over 100px). A verify
    // window started at the dock click expires while the app is
    // still booting, so the clock must restart AFTER readiness:
    // poll fresh frames until the window is frame-proven ready
    // — a strict header the first-attempt gate accepts, or a
    // guarded input row — up to 30 s. A relaunched window is a
    // NEW window, so its header is adopted as termPos outright:
    // the old position cannot constrain it (the consistency
    // jump check is skipped by passing null as `known`).
    // Returns the ready frame, or null on timeout.
    const waitForRelaunchedTerminal = async (timeoutMs = 30000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const frame = await shot(b.qmp, join(OUT, "m5-shot-refocus-fresh.ppm"));
        const header = findWindowHeader(frame);
        if (header && refocusFirstAttemptSafe(header, null, frame.width, frame.height)) {
          termPos = header;
          return frame;
        }
        if (refocusInputPointSafe(termPos, frame, frame.width, frame.height)) {
          return frame;
        }
        if (Date.now() >= deadline) return null;
        await sleep(2000);
      }
    };
    // Round 4: the first-attempt clicks run ONLY when the gate
    // passes (fresh header detected this frame, consistent with the
    // known window, clicks inside the detected rect). When the gate
    // fails the clicks are SKIPPED, not attempted blind — the
    // recovery below is the path for a covered header, and a
    // missing header fails fast at the end instead of clicking
    // bare desktop / the dock (run 43694717554 launched Calendar
    // this way).
    if (refocusFirstAttemptSafe(termFresh, termPos, shotNow.width, shotNow.height)) {
      await clickTitleAndInput();
      if (await verifyFocus()) return true;
      // Round 5: a failed verify is NOT proof of lost focus. The
      // m13 run 43699446057's clicks LANDED on the TextInput
      // (boot log: pointer down (200,482) -> nodeId 56) and the
      // EXEC still arrived — 15.8 s after the click, past the 10 s
      // verify window, because the guest was starved by
      // Chromium's startup. So fall through to the recovery: it
      // re-clicks and re-verifies with a fresh window, once the
      // spike has passed, instead of throwing on the first late
      // EXEC.
    }
    // Round 5 recovery, TWO PHASES — reordered in round 6 (m13
    // run 43705517505). Phase 0 (round 6) — guarded input click
    // FIRST: when the current frame proves the Terminal's input
    // row is on screen at the last-known-good point (see
    // refocusInputPointSafe), click it and re-verify — the
    // Terminal is focusable without touching the dock at all. The
    // dock icon MUST NOT go first: in the m13 run the Terminal
    // was the focused app with its header fully covered by the
    // Browser window (phase 1 skipped, no fragment raise point),
    // and clicking its dock icon HID all windows (the dock
    // toggles the focused app off) instead of raising it. The
    // proof must be current: the first-attempt verify can take
    // 25 s, so the guard below runs on a FRESH shot, not
    // shotNow — a stale frame could put the click on a dock
    // icon. Phase 1 — raise: click the centre of the visible
    // Terminal fragment (guarded: inside the known rect, above
    // the dock band) to raise the window; when NO fragment is
    // visible at all (this run's crash frame: bare "Welcome to
    // SevynOS" desktop, no window on screen — a desktop click
    // hid them) raise via the Terminal's dock icon instead. The
    // dock icon runs ONLY when the guard refuses (input row not
    // visible) AND no fragment exists — i.e. the Terminal is
    // verifiably not focused/visible, so the toggle-hide cannot
    // fire. There is no third raise path: a blind click at the
    // last-known-good input point would land on a dock icon (the
    // input row is in the dock's y-band), and a click on bare
    // desktop hides the windows, so neither is ever attempted.
    // Phase 2 — re-derive: take a FRESH settled frame (the raise
    // changes what is on top) and accept its header only when it
    // is consistent with the known window; then click title +
    // input and re-verify. Only if the header is STILL
    // undetectable after the raise does the guarded
    // last-known-good input click run — and only when the fresh
    // frame itself proves the input row is on screen at that
    // point (see refocusInputPointSafe). Anything else fails fast
    // with HARNESS FAILURE, as before.
    // Round 9 (M5 run 45842258167): a guarded input click that
    // failed its verify proves the guarded point does not focus
    // the Terminal in this call — the toggle-hide guard below
    // must not keep treating that point as "the Terminal is
    // visible". Set wherever a guarded click + verify fails.
    let guardedClickFailed = false;
    const shotRecovery = await shot(b.qmp, join(OUT, "m5-shot-refocus-recovery.ppm"));
    let guardedNow = refocusInputPointSafe(
      termPos,
      shotRecovery,
      shotRecovery.width,
      shotRecovery.height,
    );
    diag(`recovery guard=${guardedNow ? `${guardedNow.x},${guardedNow.y}` : "null"}`);
    // Round 7 (M5 run 45833879589): title-peek raise. The guarded
    // input click NEVER produced an EXEC — not in this run, not in
    // runs 45817659596 / 45824409192 / 45829947853 — although the
    // guard proves Terminal pixels at the point: the click sits in
    // the dock band (y768) where the dock pill swallows it (the
    // boot log shows zero pointer lines after the browser open,
    // and all four refocus frames are pixel-identical). Title
    // clicks ABOVE the dock band are the proven path (the
    // first-attempt verifies pass on them). When Chromium covers
    // the header, the title bar still peeks out where Chromium
    // does not overlap in x — in the crash run, a solid 79px run
    // of #111827 at x103-181, y286-332. Click the peek: it raises
    // the window, then the title+input clicks below run on the
    // known rect (the window did not move — only its stacking
    // changed). If the raise did not take, the title click lands
    // on Chromium (harmless) and the verify fails, and the
    // recovery below runs as before.
    // Round 9 (M5 run 45842258167): the peek is a single-frame
    // read — the title bar's visible fragment can be absent in
    // one frame (Chromium mid-move, a redraw tearing under TCG
    // load) and present in the next. The peek worked 3 of 4
    // attempts in that run and the single null skipped the raise
    // path and crashed the harness. Re-shot once after a settle
    // and retry the peek before giving up on it — a null peek is
    // not proof the fragment is gone. The guard is refreshed
    // from the retry frame too: the shotRecovery guard is stale
    // by the time the peek + its 25 s verify finish.
    let peekPoint = findTitlePeekPoint(
      termPos,
      shotRecovery,
      shotRecovery.width,
      shotRecovery.height,
    );
    diag(`title peek=${peekPoint ? `${peekPoint.x},${peekPoint.y}` : "null"}`);
    let peekFrame = shotRecovery;
    if (!peekPoint) {
      await sleep(2000);
      const shotPeekRetry = await shot(
        b.qmp,
        join(OUT, "m5-shot-refocus-peek-retry.ppm"),
      );
      peekPoint = findTitlePeekPoint(
        termPos,
        shotPeekRetry,
        shotPeekRetry.width,
        shotPeekRetry.height,
      );
      diag(`title peek retry=${peekPoint ? `${peekPoint.x},${peekPoint.y}` : "null"}`);
      if (peekPoint) {
        peekFrame = shotPeekRetry;
        guardedNow = refocusInputPointSafe(
          termPos,
          shotPeekRetry,
          shotPeekRetry.width,
          shotPeekRetry.height,
        );
        diag(
          `recovery guard retry=${guardedNow ? `${guardedNow.x},${guardedNow.y}` : "null"}`,
        );
      }
    }
    if (peekPoint) {
      await moveTo(peekPoint.x, peekPoint.y, peekFrame.width, peekFrame.height);
      await sleep(300);
      await click();
      await sleep(300);
      await clickTitleAndInput();
      if (await verifyFocus()) return true;
    }
    if (guardedNow) {
      await moveTo(guardedNow.x, guardedNow.y, peekFrame.width, peekFrame.height);
      await sleep(300);
      await click();
      await sleep(300);
      if (await verifyFocus()) return true;
      guardedClickFailed = true;
      // A failed verify after a guarded click is NOT proof of
      // lost focus (round-5 slow-EXEC) — fall through to the
      // raise below, which re-clicks with a fresh window.
    }
    let raised = false;
    let relaunched = false;
    // Round 8: when the strict scan finds no header, the
    // Terminal may still be on screen as a fragment (see
    // refocusFragmentRaisePointPartial) — the m13 crash run's
    // refocus frame shows ~304px of Terminal body at x599-902
    // on rows y492+, with the header covered. The fragment is
    // derived from shotNow, the same frame the strict scan and
    // the dock-icon search use — never from a stale frame.
    const termPartial = findWindowHeaderPartial(shotNow);
    const raisePoint =
      refocusFragmentRaisePoint(termFresh, termPos, shotNow.width, shotNow.height) ??
      refocusFragmentRaisePointPartial(
        termPartial,
        termPos,
        shotNow,
        shotNow.width,
        shotNow.height,
      );
    diag(
      `raise point=${raisePoint ? `${raisePoint.x},${raisePoint.y}` : "null"} partial=${termPartial ? `${termPartial.left},${termPartial.top}-${termPartial.right},${termPartial.bottom}` : "null"}`,
    );
    if (raisePoint) {
      await moveTo(raisePoint.x, raisePoint.y, shotNow.width, shotNow.height);
      await sleep(300);
      await click();
      await sleep(300);
      raised = true;
    } else {
      const dockIcon = findTerminalDockIcon(shotNow, termPos);
      diag(`dock icon=${dockIcon ? `${dockIcon.x},${dockIcon.y}` : "null"}`);
      if (dockIcon) {
        // Round 8: record the log position BEFORE the click, so
        // the code below can tell a RELAUNCH (a fresh `APPD
        // launched terminal` line — the app was not running, or
        // the dock launched a new instance) from a plain raise
        // of the running window. A relaunch needs the readiness
        // wait below; a raise does not.
        const dockClickLines = logLines(b.logPath).length;
        await moveTo(dockIcon.x, dockIcon.y, shotNow.width, shotNow.height);
        await sleep(300);
        await click();
        await sleep(1000);
        raised = true;
        relaunched = !!(await waitForLog(
          b.logPath,
          /APPD launched terminal \(pid \d+\)/,
          5000,
          dockClickLines,
        ));
        diag(`dock click relaunched=${relaunched}`);
      }
    }
    // The post-raise attempt loop, shared by the primary raise and
    // the fix-v3 dock fallback below: re-derive the header from a
    // fresh frame (the raise changes what is on top) and accept it
    // only when it is consistent with the known window; then click
    // title + input and re-verify. Only if the header is STILL
    // undetectable after the raise does the guarded last-known-good
    // input click run — and only when the fresh frame itself proves
    // the input row is on screen at that point (see
    // refocusInputPointSafe). Returns true when focus is verified.
    // The window needs a moment to come forward; re-shot once if
    // the first fresh frame still shows no header.
    const tryRefocusAttempts = async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const shotFresh = await shot(b.qmp, join(OUT, "m5-shot-refocus-fresh.ppm"));
        const fresh2 = findWindowHeader(shotFresh);
        if (fresh2) {
          const freshInputY = fresh2.top + 482;
          const consistent =
            Math.abs(fresh2.top - termPos.top) <= REFOCUS_JUMP_PX &&
            Math.abs(fresh2.left - termPos.left) <= REFOCUS_JUMP_PX &&
            Math.abs(fresh2.bottom - termPos.bottom) <= REFOCUS_JUMP_PX &&
            Math.abs(fresh2.right - termPos.right) <= REFOCUS_JUMP_PX &&
            freshInputY >= 0 &&
            freshInputY < shotFresh.height &&
            freshInputY <= fresh2.bottom;
          if (consistent) termPos = fresh2;
          if (
            refocusFirstAttemptSafe(fresh2, termPos, shotFresh.width, shotFresh.height)
          ) {
            await clickTitleAndInput();
            if (await verifyFocus()) return true;
          }
        }
        const guarded = refocusInputPointSafe(
          termPos,
          shotFresh,
          shotFresh.width,
          shotFresh.height,
        );
        diag(
          `attempt ${attempt} fresh=${fresh2 ? `${fresh2.left},${fresh2.top}-${fresh2.right},${fresh2.bottom}` : "null"} guard=${guarded ? `${guarded.x},${guarded.y}` : "null"}`,
        );
        if (guarded) {
          await moveTo(guarded.x, guarded.y, shotFresh.width, shotFresh.height);
          await sleep(300);
          await click();
          await sleep(300);
          if (await verifyFocus()) return true;
          guardedClickFailed = true;
        }
        if (attempt === 0) await sleep(2000);
      }
      return false;
    };
    // Round 8: when the dock click relaunched Terminal, do NOT
    // enter the attempt loop yet — the fresh app is still booting,
    // and the loop's two attempts + 25 s verify windows would
    // expire before it paints. Wait for readiness first (up to
    // 30 s); the 25 s verify window in verifyFocus then starts
    // FRESH, after the window is frame-proven ready. A readiness
    // timeout fails fast with its own message, not the generic
    // refocus one.
    const waitForRelaunchReady = async () => {
      const readyFrame = await waitForRelaunchedTerminal();
      if (!readyFrame) {
        throw new Error(
          "HARNESS FAILURE: refocus failed — Terminal relaunched from the dock but its window never became ready within 30s (no header the first-attempt gate accepts and no guarded input row); the relaunched Terminal never became focusable, so no typed command can run",
        );
      }
    };
    if (raised) {
      if (relaunched) await waitForRelaunchReady();
      if (await tryRefocusAttempts()) return true;
    }
    // Fix v3 (m13 run 45000107835) + round 5 (M5 run
    // 45824409192): the fragment raise demonstrably does not
    // always raise — in the m13 run the click landed on a verified
    // Terminal body pixel (751,495) and the stacking did not change
    // (frame diff: only the cursor moved). And the primary dock
    // raise can HIDE the Terminal instead: the round-5 diagnostics
    // show the guarded input click focused it (guard=303,768) and
    // the dock click then hid it (relaunched=false, both loop
    // verifies false) — the fix-v3 fallback never ran because it
    // was gated on raisedViaFragment while the raise came from the
    // dock. Last resort: the Terminal's dock icon, tried on a
    // FRESH frame. It runs whenever the Terminal is STILL
    // undetectable on that fresh frame — no header AND no guarded
    // input row — regardless of which path raised first. The
    // undetectable check IS the toggle-hide guard: when the
    // Terminal is visible a dock click could hide a focused window,
    // so the fallback never fires; when nothing is visible the
    // icon can only raise or re-show it (or no-op). A hide (no
    // APPD launched line) falls through to the same throw below;
    // a raise re-enters the attempt loop, and a relaunch waits
    // for readiness first.
    {
      const dockFrame = await shot(b.qmp, join(OUT, "m5-shot-refocus-dock.ppm"));
      const dockFresh = findWindowHeader(dockFrame);
      const dockGuarded = refocusInputPointSafe(
        termPos,
        dockFrame,
        dockFrame.width,
        dockFrame.height,
      );
      diag(
        `dock fallback check fresh=${dockFresh ? `${dockFresh.left},${dockFresh.top}-${dockFresh.right},${dockFresh.bottom}` : "null"} guard=${dockGuarded ? `${dockGuarded.x},${dockGuarded.y}` : "null"}`,
      );
      // Round 9 (M5 run 45842258167): the old gate refused the
      // fallback whenever the guarded point existed — but that
      // point sits in the dock band (y768), where the dock pill
      // swallows the click (round 7: it NEVER produced an EXEC),
      // so "guarded point exists" is not proof the Terminal is
      // focusable. When a guarded click already failed its verify
      // in this call, the Terminal provably did not receive the
      // typed command, so a dock click cannot hide a focused
      // window — it can only raise or re-show it — and the
      // fallback is allowed to run.
      if (!dockFresh && (!dockGuarded || guardedClickFailed)) {
        const dockIcon2 = findTerminalDockIcon(dockFrame, termPos);
        diag(
          `dock fallback icon=${dockIcon2 ? `${dockIcon2.x},${dockIcon2.y}` : "null"}`,
        );
        if (dockIcon2) {
          const dockClickLines = logLines(b.logPath).length;
          await moveTo(dockIcon2.x, dockIcon2.y, dockFrame.width, dockFrame.height);
          await sleep(300);
          await click();
          await sleep(1000);
          const relaunched2 = !!(await waitForLog(
            b.logPath,
            /APPD launched terminal \(pid \d+\)/,
            5000,
            dockClickLines,
          ));
          diag(`dock fallback click relaunched=${relaunched2}`);
          if (relaunched2) await waitForRelaunchReady();
          if (await tryRefocusAttempts()) return true;
        }
      }
    }
    throw new Error(
      "HARNESS FAILURE: refocus failed — no fresh Terminal header was detected in the current frame, or `browser status` produced no EXEC line within 25s after the refocus clicks; the Terminal never regained focus, so no typed command can run",
    );
  };
  // Raise Chromium by clicking a VERIFIED page pixel (round 4):
  // the centre of the largest solid run of the viewport colour
  // inside the visible fragments (see findSolidRunPoint). A
  // bbox-centre click is wrong for a thin strip (the centre is
  // usually bare desktop). Returns the post-click frame + colour
  // count, or null when the colour is nowhere on screen or forms
  // no solid run — the caller then fails honestly, never clicks.
  const raiseChromium = async (r, g, bl, name) => {
    // Poll for the colour: the page may not have painted yet when
    // the navigation confirms. Retry for ~60s before giving up.
    let before = null;
    let box = null;
    for (let i = 0; i < 12; i++) {
      before = await shot(b.qmp, join(OUT, `m5-shot-${name}-before.ppm`));
      box = findColorBBox(before, r, g, bl);
      if (box) break;
      await sleep(5000);
    }
    if (!box) return null;
    // Click a verified page pixel: the largest solid run of the
    // colour inside the visible fragments (viewport minus the
    // Terminal rect). A fragment centre is still a bbox centre by
    // another name — when the Terminal covers part of the viewport
    // the bbox spans the covered strip too, and stray pixels can
    // inflate it onto bare desktop. No solid run means the raise
    // fails — never click a point that is not Chromium.
    const frags = visibleFragments(box, [termPos], before.width, before.height);
    const run = findSolidRunPoint(before, r, g, bl, frags);
    if (!run) return null;
    await moveTo(run.x, run.y, before.width, before.height);
    await sleep(300);
    await click();
    await sleep(1000);
    const after = await shot(b.qmp, join(OUT, `m5-shot-${name}.ppm`));
    return { img: after, count: countColor(after, r, g, bl) };
  };

  // 2. Network via the Terminal.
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
  const shotTerm = await shot(b.qmp, join(OUT, "m5-shot-terminal.ppm"));
  // The Terminal window header is #111827.
  const termHeader = findWindowHeader(shotTerm);
  check("terminal: window on screen (header found)", !!termHeader);
  if (termHeader) {
    termPos = termHeader;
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
      "net status",
      /TERMINAL net-status interface=eth0 wifi=on/,
    );
    check("net: `net status` runs (EXEC 0)", !!exec, exec || "");
    check(
      "net: eth0 up, wifi on",
      !!hit,
      hit || "(no net-status marker — check the interface/gateway in the log)",
    );
  }
  {
    const { exec, hit } = await termCmd(
      "net dns localhost",
      /TERMINAL net-dns host=localhost ip=127\.0\.0\.1/,
    );
    check("net: `net dns localhost` runs (EXEC 0)", !!exec, exec || "");
    check("net: localhost resolves to 127.0.0.1", !!hit, hit || "");
  }
  if (INTERNET) {
    const { exec, hit } = await termCmd(
      "net dns example.com",
      /TERMINAL net-dns host=example\.com ip=\d+\.\d+\.\d+\.\d+/,
    );
    check("net: `net dns example.com` runs (EXEC 0)", !!exec, exec || "");
    check("net: example.com resolves over the guest DNS", !!hit, hit || "");
    // Round 11 (PR #121, M13 att1 run 45378133178): the plain-HTTP
    // browser probe ALSO stalls, so TLS is ruled out — but a browser
    // probe cannot separate "guest external TCP blocked" from
    // "Chromium / the relaunch path stalls". `net fetch` is a raw
    // socket connect + HTTP GET from the guest CLI itself (sevyn.c,
    // in-tree, compiled into /usr/local/bin/sevyn by
    // build-m13-image.sh): it bypasses Chromium entirely. Exit 0 =
    // an HTTP response arrived, so guest external TCP works and the
    // stall is Chromium-side; exit 1 (or no EXEC line — the fetch
    // hung and the host exec killed it) = the transport itself
    // failed, so external TCP is blocked (environmental) and no
    // browser change can fix it. Placed here, before Chromium is
    // even launched, so it measures pure guest TCP.
    // Round 12: the verdict is a regex, NOT endsWith — boot-log
    // lines end with CR (logLines splits on \n only), so `-> 0\r`
    // failed endsWith in M5 round 11 even though the fetch exited
    // 0 (the M5 boot log shows `-> 0^M`).
    {
      const { exec: fetchExec } = await termCmd(
        "net fetch --method GET http://example.com",
        null,
        /EXEC sevyn net fetch --method GET http:\/\/example\.com -> ([01])/,
      );
      check(
        "net: guest external TCP works (net fetch http://example.com — raw socket, no Chromium)",
        !!fetchExec && /-> 0\s*$/.test(fetchExec),
        fetchExec || "(no EXEC line — the fetch hung or was killed)",
      );
    }
  } else {
    internetSkipped = true;
    check(
      "net: `net dns example.com` SKIPPED (SEVYN_V2_M5_INTERNET=0 — no guest internet in the sandbox; CI is the gate)",
      true,
      "skipped",
    );
    check(
      "net: guest external TCP probe SKIPPED (SEVYN_V2_M5_INTERNET=0)",
      true,
      "skipped",
    );
  }

  // 3. The acceptance test: the local page must RENDER.
  // `browser open` launches Chromium and returns at once
  // ("opened" on a fast start, "launched" on a slow one — the URL
  // opens as Chromium's first tab once it is up); the check polls
  // `browser status` until CDP answers, then polls the screen for
  // the red viewport. The page is served by the host over the guest
  // network. Chromium takes focus when it opens, so the red viewport
  // is polled straight after the open — before the Terminal is
  // refocused. The viewport box is recorded for the IDE step.
  let chromiumViewport = null;
  // No redTabId is kept: under the single-tab contract the tab
  // opened here is closed by the very next warm `browser open`,
  // so any id recorded here would be dead by the time a later
  // step could use it. Step 6 re-reads the current tab's id
  // fresh.
  {
    const { exec } = await termCmd(
      `browser open http://10.0.2.2:${HTTP_PORT}/m5-page.html`,
    );
    check("browser: `browser open` the local page runs (EXEC 0)", !!exec, exec || "");
  }
  {
    const ready = await pollBrowserReady();
    check(
      "browser: Chromium answers CDP after the open",
      !!ready,
      ready || "(browser status never reported running=yes)",
    );
  }
  {
    // Round 3 (run 43690022156): polling pixels alone can never
    // pass this gate. Chromium opens BEHIND the Terminal (the
    // Terminal was raised to type `browser open`), so the red
    // viewport shows only as a ~178px sliver past the Terminal's
    // right edge (red bbox x 903-1080) and the 400px width gate
    // never passes, however long the poll runs (180s, red=0px —
    // and no raise was ever attempted: the only click in that
    // window was the refocus fragment click, which raises the
    // TERMINAL). The sliver must be CLICKED to bring Chromium
    // forward: raiseChromium clicks the centre of the visible red
    // fragment (the bbox minus the Terminal rect), so the click
    // lands on Chromium pixels, never the Terminal — a nodeId of
    // -1 for that click is EXPECTED (Chromium is not an RN app, so
    // the host reports no node); the raise is judged by the NEXT
    // shot's pixels, never by nodeId. Up to three raises,
    // re-polling after each; no red at all means the page never
    // painted, and the check fails honestly.
    const redWide = (img) => {
      const n = countColor(img, 255, 0, 0);
      if (n > 40000) {
        const box = findColorBBox(img, 255, 0, 0);
        // Round 2: a 178px sliver of the red page (the part
        // sticking out past the Terminal's right edge) holds
        // 40050 red px — over the bare count threshold — while
        // the page is never actually visible. The visible
        // viewport must be a real window width (full window
        // measures 768), not a sliver.
        if (box && box.x1 - box.x0 + 1 >= RED_MIN_WIDTH_PX) {
          chromiumViewport = box;
          return n;
        }
      }
      return 0;
    };
    let found = await pollPixels(b, "red", redWide, 60000);
    for (let r = 0; r < 3 && !found?.img; r++) {
      // Null when no red is on screen at all: nothing to click, so
      // the next poll just waits for the page to paint.
      await raiseChromium(255, 0, 0, "red");
      found = await pollPixels(b, "red", redWide, 60000);
    }
    check(
      "browser: the local page RENDERS (red viewport on screen)",
      !!found?.img,
      found?.img
        ? `red=${found.count}px`
        : `red=${found?.count ?? 0}px after raises (visible red never reached ${RED_MIN_WIDTH_PX}px wide — a sliver past the Terminal does not count)`,
    );
    // Re-record the viewport from a settled frame: the poll's first
    // over-threshold frame can be a half-painted one. Same width
    // gate — a settled sliver must not replace the good rect.
    if (found?.img) {
      const settled = await shot(b.qmp, join(OUT, "m5-shot-red-settled.ppm"));
      const box = findColorBBox(settled, 255, 0, 0);
      if (box && box.x1 - box.x0 + 1 >= RED_MIN_WIDTH_PX) chromiumViewport = box;
    }
  }
  await refocusTerminal();
  {
    const marker = await pollTabsTitle(
      /TERMINAL browser-tabs n=\d+ titles=.*SevynOS M5 Test Page/,
    );
    check(
      "browser: CDP sees the local page's title",
      !!marker,
      marker || "(no tabs marker with the title)",
    );
  }
  {
    const { exec, hit } = await termCmd(
      "browser status",
      /TERMINAL browser-status running=yes tabs=1/,
    );
    check("browser: `browser status` runs (EXEC 0)", !!exec, exec || "");
    check("browser: Chromium running, 1 tab", !!hit, hit || "");
  }

  // 4. A real public page over the internet (gated like step 2).
  if (INTERNET) {
    // 4a. Discriminating probe for the example.com stall (M13/M5
    // att1+att2 on head 6f376e9d, M13 att1 on head 4174b959): guest
    // DNS resolves example.com but the HTTPS navigation never
    // commits on the warm-open relaunch — and the plain-HTTP open
    // stalls too, so TLS is ruled out. Whether guest external TCP
    // works at all was already settled above by the `net fetch`
    // probe (raw socket, no Chromium): if that passed, this step
    // tests the relaunch + Chromium path specifically; if it
    // failed, this step is expected to stall the same way and the
    // cause is environmental, not the browser. A plain-HTTP open
    // exercises the same relaunch + external-TCP path without TLS
    // — example.com serves the same "Example Domain" title over
    // HTTP, so the CDP check is identical.
    {
      const { exec } = await termCmd("browser open http://example.com");
      check(
        "browser: `browser open` http://example.com runs (EXEC 0)",
        !!exec,
        exec || "",
      );
    }
    await sleep(15000);
    await refocusTerminal();
    {
      const marker = await pollTabsTitle(
        /TERMINAL browser-tabs n=\d+ titles=.*Example Domain/,
      );
      check(
        "net: guest external HTTP works (plain-http example.com loads — Example Domain over CDP)",
        !!marker,
        marker ||
          "(no tabs marker with the title — external TCP or the relaunch path stalls even without TLS)",
      );
    }
    {
      const { exec } = await termCmd("browser open https://example.com");
      check("browser: `browser open` example.com runs (EXEC 0)", !!exec, exec || "");
    }
    // The page loads over the internet — give it time, then confirm
    // the title over CDP before looking at pixels.
    await sleep(15000);
    await refocusTerminal();
    let exampleTabId = null;
    {
      const marker = await pollTabsTitle(
        /TERMINAL browser-tabs n=\d+ titles=.*Example Domain/,
      );
      check(
        "browser: CDP sees the Example Domain title",
        !!marker,
        marker || "(no tabs marker with the title)",
      );
      // Explicitly activate the example.com tab. Under the
      // single-tab contract it is the ONLY tab (the open closed
      // the red one), so this is a harmless no-op that exercises
      // the verb — the activation cannot race the load into
      // showing red, because there is no red tab anymore.
      if (marker) {
        const { titles, ids } = parseTabsMarker(marker);
        const idx = titles.findIndex((t) => t.includes("Example Domain"));
        if (idx >= 0 && ids[idx]) exampleTabId = ids[idx];
      }
    }
    if (exampleTabId) {
      const { exec } = await termCmd(`browser activate ${exampleTabId}`);
      check(
        "browser: `browser activate` the example.com tab runs (EXEC 0)",
        !!exec,
        exec || "",
      );
      await sleep(2000);
      await refocusTerminal();
    }
    // Opening a new tab in an already-running Chromium does not raise
    // its window above the Terminal, so a full-screen white poll sees
    // the Terminal instead of the page. Click a VERIFIED page pixel
    // — the largest solid run of #eeeeee inside the visible
    // fragment (round 4, see findSolidRunPoint) — to raise it, then
    // count white (same pattern as the IDE step below).
    // Round 2 (run 14149910945): the old strip formula assumed the
    // visible viewport sticks out LEFT of the Terminal and clicked
    // the midpoint of (viewport.x0, termPos.left) = (503,430) —
    // INSIDE the Terminal, because the only visible part was the
    // RIGHT sliver (903-1080). The fragment is computed from the
    // rect that is actually visible, so the click can never land
    // inside the Terminal. The fresh Terminal re-detection is gone
    // too: refocusTerminal (called just above) already refreshes
    // termPos under its consistency gate — an unguarded fresh
    // findWindowHeader here was the same covered-header bug.
    // M9: the shell flex-sizes to the surface (no longer a fixed
    // 1024x768), so the screen is 1280x800 here — scale by the
    // real frame size.
    if (chromiumViewport && termPos) {
      const shotFresh = await shot(b.qmp, join(OUT, "m5-shot-strip-fresh.ppm"));
      const eeeBox = findColorBBox(shotFresh, 238, 238, 238);
      // Round 4 (run 43694717554): the old code clicked the centre
      // of the visible fragment of the #eeeeee bbox — (503,152),
      // #0b0b0f bare desktop ~8px above the real page band — and
      // both windows then left the screen for the whole 180 s poll.
      // The bbox is inflated by stray pixels; its centre is not a
      // page pixel. The click point is now the largest solid run of
      // #eeeeee inside the visible fragments: a cluster of actual
      // page pixels (753px on the failed run's frame). No solid run
      // means no click at all — the white poll below then fails
      // honestly instead of clicking bare desktop / Terminal.
      const frags = visibleFragments(
        eeeBox,
        [termPos],
        shotFresh.width,
        shotFresh.height,
      );
      const run = findSolidRunPoint(shotFresh, 238, 238, 238, frags);
      if (run) {
        await moveTo(run.x, run.y, shotFresh.width, shotFresh.height);
        await sleep(300);
        await click();
        await sleep(1000);
        // If the first click only focused Chromium without raising it
        // above the Terminal, click the run point once more.
        await moveTo(run.x, run.y, shotFresh.width, shotFresh.height);
        await sleep(300);
        await click();
        await sleep(1000);
      }
      const found = await pollPixels(
        b,
        "example",
        (img) => {
          // example.com's background is #eeeeee (238,238,238), not
          // pure white — count both and take the larger, across the
          // FULL screen (not just the recorded viewport): the window
          // can shift when Chromium is raised for the new tab, so a
          // stale viewport rect would miss the rendered page even
          // though it is on screen.
          const n = Math.max(
            countColor(img, 255, 255, 255),
            countColor(img, 238, 238, 238),
          );
          return n > 100000 ? n : 0;
        },
        180000,
      );
      check(
        "browser: example.com renders (white page on screen)",
        !!found?.img,
        found?.img
          ? `white=${found.count}px in viewport ${JSON.stringify(chromiumViewport)}`
          : `white=${found?.count ?? 0}px after 180s`,
      );
    } else {
      check(
        "browser: example.com renders (white page on screen)",
        false,
        "no recorded Chromium viewport (the red page never rendered)",
      );
    }
    // The strip-click above gave Chromium keyboard focus — hand it
    // back to the Terminal so the IDE open below lands in its input.
    await refocusTerminal();
  } else {
    check(
      "net: guest external HTTP probe SKIPPED (SEVYN_V2_M5_INTERNET=0)",
      true,
      "skipped",
    );
    check("browser: example.com open SKIPPED (SEVYN_V2_M5_INTERNET=0)", true, "skipped");
    check(
      "browser: example.com render SKIPPED (SEVYN_V2_M5_INTERNET=0)",
      true,
      "skipped",
    );
    check(
      "browser: Example Domain title SKIPPED (SEVYN_V2_M5_INTERNET=0)",
      true,
      "skipped",
    );
  }

  // 5. Sevyn Code paints in a window (the M4 open item): the IDE
  // workbench over loopback, through the same Chromium/CDP path.
  // The workbench is a heavy JS app — give it time to paint, then
  // read its title over CDP and count its dark workbench inside
  // Chromium's recorded viewport (excluding the Terminal window,
  // which sits on top of part of it).
  {
    const { exec } = await termCmd("browser open http://127.0.0.1:8080/");
    check("browser: `browser open` the IDE runs (EXEC 0)", !!exec, exec || "");
  }
  await sleep(60000);
  await refocusTerminal();
  {
    const marker = await pollTabsTitle(
      /TERMINAL browser-tabs n=\d+ titles=.*(Visual Studio Code|code-server)/,
      12,
    );
    check(
      "ide: CDP sees the workbench title",
      !!marker,
      marker || "(no tabs marker with a workbench title)",
    );
  }
  // 5b. Sevyn Code editor path (2026-12-25): the workbench must
  // load through webd/WPE — the surface Sevyn Code actually
  // embeds — not only Chromium/CDP. Open the workbench as a webd
  // tab and poll `web tabs` until the page title arrives from
  // WPE. Title = proof the JS workbench booted in WPE.
  {
    const { exec } = await termCmd(
      "web open-tab http://127.0.0.1:8080/?folder=/data/Projects",
    );
    check("ide: `web open-tab` the workbench runs (EXEC 0)", !!exec, exec || "");
  }
  await sleep(30000);
  await refocusTerminal();
  {
    let marker = null;
    for (let i = 0; i < 12 && !marker; i++) {
      const { hit } = await termCmd(
        "web tabs",
        /TERMINAL web-tabs n=\d+ titles=.*(Visual Studio Code|code-server)/,
      );
      marker = hit;
      if (!marker) await sleep(5000);
    }
    check(
      "ide: webd/WPE sees the workbench title",
      !!marker,
      marker || "(no web-tabs marker with a workbench title)",
    );
  }
  if (chromiumViewport && termPos) {
    // Raise Chromium: click a VERIFIED Chromium pixel so the
    // workbench comes forward. Round 5 (run 43699446209): the old
    // code clicked the centre of the VISIBLE fragment of the
    // RECORDED viewport — but the window had moved since the
    // viewport was recorded (the strip-ide frame shows Chromium's
    // chrome at y~205-285, x~130-900, behind the Terminal, while
    // the recorded viewport is (313,318)-(1080,542)), so the
    // "fragment" was the bare-desktop sliver x903-1080 and the
    // click at (992,430) hit desktop — which HIDES all windows
    // (the next two shots show the bare "Welcome to SevynOS"
    // desktop). The workbench itself has no flat colour to
    // re-derive the viewport from, but Chromium's chrome does:
    // its tab + address bars are solid white (measured: a 768px
    // solid white run at (512,270) in the strip-ide frame). So
    // the click target is the solid-run point of white inside the
    // visible fragments (white bbox minus the Terminal rect) —
    // the round-4 verified-pixel discipline, never a rect centre.
    // No solid white run means no click at all: the paint check
    // below then fails honestly instead of clicking desktop.
    // M9: scale by the real frame size (see the example.com strip
    // click above) — the screen is 1280x800, not 1024x768.
    const shotStripIde = await shot(b.qmp, join(OUT, "m5-shot-strip-ide.ppm"));
    const whiteBox = findColorBBox(shotStripIde, 255, 255, 255);
    const whiteRun = whiteBox
      ? findSolidRunPoint(
          shotStripIde,
          255,
          255,
          255,
          visibleFragments(whiteBox, [termPos], shotStripIde.width, shotStripIde.height),
        )
      : null;
    if (whiteRun) {
      await moveTo(whiteRun.x, whiteRun.y, shotStripIde.width, shotStripIde.height);
      await sleep(300);
      await click();
      await sleep(1000);
    }
    const shotIde = await shot(b.qmp, join(OUT, "m5-shot-ide.ppm"));
    // The workbench renders LIGHT (white) in this image, not dark —
    // count both and pass when either paints the viewport.
    const dark = countColorInRect(shotIde, 30, 30, 30, 15, chromiumViewport);
    const light = countColorInRect(shotIde, 255, 255, 255, 15, chromiumViewport);
    check(
      "ide: the workbench paints inside Chromium's viewport",
      Math.max(dark, light) > 20000,
      `dark=${dark}px light=${light}px in viewport ${JSON.stringify(chromiumViewport)}`,
    );
  } else {
    check(
      "ide: the workbench paints inside Chromium's viewport",
      false,
      "no recorded Chromium viewport (the red page never rendered)",
    );
  }

  // 6. Close-tab (was: tab switching — CANNOT work under the
  // single-tab contract: the red tab from step 3 was closed when
  // example.com opened, and the IDE open replaced the tab again;
  // there is no first tab left to switch back to). Close the
  // current (only) tab — the IDE tab, its id re-read fresh here,
  // never carried across steps — and assert `browser tabs`
  // reports 0 tabs. Whether Chromium stays running with zero tabs
  // is RECORDED, not asserted: closing the last tab may leave it
  // running with an empty tab list, or stop it outright.
  {
    await refocusTerminal();
    const tabsMarker = await pollTabsTitle(/TERMINAL browser-tabs n=\d+/);
    const tabId = tabsMarker ? (parseTabsMarker(tabsMarker).ids[0] ?? null) : null;
    check(
      "tabs: current tab id re-read fresh (single-tab: earlier ids are stale)",
      !!tabId,
      tabId || "(no tabs marker — Chromium may already be gone)",
    );
    if (tabId) {
      await refocusTerminal();
      const { exec } = await termCmd(`browser close ${tabId}`);
      check("tabs: `browser close` the current tab runs (EXEC 0)", !!exec, exec || "");
      const zero = await pollTabsTitle(
        /TERMINAL browser-tabs n=0/,
        4,
        /EXEC sevyn browser tabs -> [01]/,
      );
      check(
        "tabs: closing the last tab empties the browser (browser tabs n=0)",
        !!zero,
        zero || "(browser tabs never reported n=0)",
      );
      await refocusTerminal();
      const { hit: statusHit } = await termCmd(
        "browser status",
        /TERMINAL browser-status running=(yes|no)/,
        /EXEC sevyn browser status -> [01]/,
        20000,
      );
      const runningAfterClose = statusHit?.match(/running=(yes|no)/)?.[1] ?? "unknown";
      check(
        "tabs: Chromium liveness after the last tab closes (recorded — either outcome is accepted)",
        true,
        `running=${runningAfterClose} (${
          runningAfterClose === "no"
            ? "closing the last tab stopped Chromium"
            : runningAfterClose === "yes"
              ? "Chromium still running with 0 tabs"
              : "no status marker — could not be determined"
        })`,
      );
    } else {
      check("tabs: `browser close` the current tab runs (EXEC 0)", false, "no tab id");
      check(
        "tabs: closing the last tab empties the browser (browser tabs n=0)",
        false,
        "no tab id",
      );
      check(
        "tabs: Chromium liveness after the last tab closes (recorded — either outcome is accepted)",
        true,
        "running=unknown (no tab id to close)",
      );
    }
  }

  // 7. The Browser app (tabs + address bar) drives the browser:
  // launch it, type the second test page's URL into its address
  // bar, and the green page renders in Chromium.
  // The before-frame is the finder's proof the window appeared for
  // this launch (see findWindowHeader).
  const shotBeforeBrowser = await shot(b.qmp, join(OUT, "m5-shot-before-browser.ppm"));
  {
    const launched = await appdCmd(b, "LAUNCH browser", /APPD LAUNCH OK browser/);
    check("browser-app: LAUNCH accepted", !!launched, launched || "");
    const appReady = await waitForLog(
      b.logPath,
      /HOST app running \(SEVYNOS_M3_APP_READY\) browser/,
      30000,
    );
    check("browser-app: host ready in its own runtime", !!appReady);
  }
  await sleep(800);
  const shotBrowser = await shot(b.qmp, join(OUT, "m5-shot-browser.ppm"));
  // The Browser window's top band is its body colour (see
  // findWindowHeader — no frame is drawn in this guest).
  const browserHeader = findWindowHeader(shotBrowser, shotBeforeBrowser);
  check("browser-app: window on screen (header found)", !!browserHeader);
  if (browserHeader) {
    // Address input: toolbar FIRST (44px), input centred in it
    // -> top + 22. (No 40px frame above the client here — see
    // findWindowHeader.) The 2026-12-07 redesign put the toolbar
    // above the 36px tab strip; the old pin (top + 58) landed in
    // the tab strip.
    const page2Url = `http://10.0.2.2:${HTTP_PORT}/m5-page2.html`;
    await moveTo(
      browserHeader.left + 200,
      browserHeader.top + 22,
      shotBrowser.width,
      shotBrowser.height,
    );
    await sleep(300);
    await click();
    await sleep(300);
    await typeText(page2Url);
    const before = logLines(b.logPath).length;
    await key("ret");
    // Single-tab contract: the address bar runs `sevyn browser
    // open`, which closes the previous tab — after the navigation
    // there is exactly 1 tab, whatever ran before (red, IDE, and
    // example.com when the internet steps ran). But the app logs
    // its tab count exactly ONCE per go(), in the refresh() that
    // runs ~0.1 s after `browser open` returns, and at that
    // instant the count is TRANSIENT, not the steady state (runs
    // 43709802296 / 43709802164, head dbdda2ae — the same failure
    // in m5 and m13):
    //   - cold start (m5): Chromium is still starting and CDP is
    //     down, so `browser tabs` exits 1 and the refresh logs
    //     `BROWSER tabs 0` — 75 ms after the open returned — and
    //     the app never refreshes again (refresh runs only on
    //     mount / go() / closeTab()), so `BROWSER tabs 1` NEVER
    //     appears even though the page loads (green=171376px).
    //   - warm open (m13): the open creates the new tab and
    //     closes the old one, but the close is still in flight
    //     when the refresh lists tabs ~140 ms later, so it logs
    //     `BROWSER tabs 2` — and never re-logs, although CDP
    //     later reports n=1 (TERMINAL browser-tabs n=1
    //     titles=Second Page). A literal `BROWSER tabs 1` poll
    //     therefore waits 60 s for a line the app cannot emit on
    //     this build. Gate instead on what the app CAN emit —
    //     its own post-go confirmation — and verify the
    //     single-tab contract where it IS measurable, in steady
    //     state over CDP (the second leg below):
    //   1. `BROWSER open title=... url=<page2>` (go() matched the
    //      opened tab), or any post-go `BROWSER tabs N` with
    //      N>=1 (the refresh ran and saw a live tab list);
    //   2. `TERMINAL browser-tabs n=1` with the Second Page
    //      title (the steady-state single tab).
    // If no app marker arrives within 15 s, re-go ONCE: click
    // the address bar (the input still holds the URL — go()
    // set it) and press Return. The re-go is a warm open
    // (Chromium is up by then), so its refresh sees a live tab
    // list and go() logs the open line. A re-go cannot produce
    // a stale `tabs 1` by itself — every warm open's refresh
    // samples the transient 2 — which is exactly why the gate
    // accepts the open line, not the count.
    // PRODUCT NOTE (stale — the fix already shipped): an earlier
    // version of this comment said the app's refresh() runs once
    // and never re-samples, and proposed re-refreshing in go().
    // Browser.tsx already does that: settleOpenedTab() calls
    // refresh() in a loop (~10 s max) until the opened tab
    // appears with a real title, and refresh() logs `BROWSER
    // tabs N` on every call — so `BROWSER tabs 1` DOES appear
    // in steady state. The gate below still accepts the open
    // line (not only the literal `BROWSER tabs 1`) because the
    // FIRST refresh's sample is transient — see above — and the
    // open line is the app's own post-go confirmation.
    const appMarkerRe = new RegExp(
      `BROWSER (open title=.* url=${page2Url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}|tabs [1-9][0-9]*)`,
    );
    let appMarker = await waitForLog(b.logPath, appMarkerRe, 15000, before);
    let regoed = false;
    if (!appMarker) {
      const shotAgain = await shot(b.qmp, join(OUT, "m5-shot-browser-again.ppm"));
      const headerAgain = findWindowHeader(shotAgain, shotBeforeBrowser);
      if (headerAgain) {
        regoed = true;
        await moveTo(
          headerAgain.left + 200,
          headerAgain.top + 22, // toolbar-first: address input centred at top + 22
          shotAgain.width,
          shotAgain.height,
        );
        await sleep(300);
        await click();
        await sleep(300);
        await key("ret");
        appMarker = await waitForLog(b.logPath, appMarkerRe, 30000, before);
      }
    }
    // Raise Chromium FIRST, before refocusTerminal: the fresh
    // --app window is on top when it launches, and raising it
    // now keeps it there for the green check. refocusTerminal
    // (below) raises the Terminal OVER Chromium, so a raise after
    // it can only see a sliver of green behind the Terminal /
    // Browser windows and fails the solid-run gate (run
    // 43992687404: green=678px in a 3px sliver, no run >=100px —
    // the page HAD loaded, the window was just covered). m13
    // raises first and passes (green=389011px); m5 is reordered
    // to match. No drag-aside fallback here: the
    // raise-before-refocus order is the proven one, and the
    // fallback stays m13-only until a KVM run shows otherwise.
    const raised = await raiseChromium(0, 200, 83, "green");
    check(
      "browser-app: the green page renders in Chromium",
      !!raised && raised.count > 40000,
      raised ? `green=${raised.count}px` : "no green on screen",
    );
    // Steady-state single-tab proof over CDP: the app's own count
    // is transient (see above), so the contract is verified here,
    // after the open has settled — n=1 with the Second Page
    // title. The poll retries, so a transient n=2 settles; a
    // stuck n=2 fails honestly as a single-tab violation.
    // The poll gets 8 attempts, not the default 4: tab closes
    // from earlier steps land slowly under TCG load, and on
    // #148 M5 att1 CDP still reported 3 tabs after the default
    // window (att2 passed with the same code, so the contract
    // holds eventually — the closes are slow, not stuck). If it
    // still fails after the longer poll, the close path needs a
    // product investigation, not a longer poll.
    await refocusTerminal();
    const cdpMarker = await pollTabsTitle(
      /TERMINAL browser-tabs n=1 titles=.*Second Page/,
      8,
    );
    check(
      "browser-app: the address bar opens the second page (BROWSER open + CDP tabs 1)",
      !!appMarker && !!cdpMarker,
      `app=${appMarker ?? "(no BROWSER open/tabs marker)"}${regoed ? " (after one re-go)" : ""} cdp=${cdpMarker ?? "(no TERMINAL browser-tabs n=1 Second Page)"}`,
    );
  } else {
    check(
      "browser-app: the address bar opens the second page",
      false,
      "no Browser window",
    );
    check("browser-app: the green page renders in Chromium", false, "no Browser window");
  }

  // Final frame + clean poweroff.
  const shotFinal = join(OUT, "m5-shot-final.ppm");
  const imgFinal = await shot(b.qmp, shotFinal);
  const fTop = countColor(imgFinal, 34, 36, 43, 10, {
    x0: 0,
    y0: 0,
    x1: imgFinal.width,
    y1: 32,
  });
  const fDock = countColor(imgFinal, 34, 36, 43, 10, {
    x0: 0,
    y0: 672,
    x1: imgFinal.width,
    y1: 768,
  });
  // The shell-liveness signal at the end is the TOP BAR only.
  // (Round 11, M5 run 45946754239, head 191b95a8): this check
  // failed on the dock half (topBar=26985 dockBg=993) while the
  // shell was provably alive — the refocus just before verified
  // exec=true and the top bar is visible. The dock is covered by
  // the test's own end state: the adopted Chromium viewport
  // (1018x657 at x148-1165) spans the dock band, and the Terminal
  // raised by the final refocus covers the rest of the pill, so
  // only its right end (x1166-1200) shows. The dock count is
  // cascade-dependent (the Browser window's cascade offset moves
  // its right edge), so no absolute dock threshold is stable
  // here — on main the same check passes with dockBg=4220 only
  // because the standalone Chromium window ends up hidden behind
  // the Terminal (green=678px at the end) and leaves the pill's
  // right end clear. The top bar and the dock are the same shell
  // surface, so the top bar alone proves the shell is alive and
  // no window went fullscreen; the dock count is still recorded
  // in the detail so a shell that loses its dock entirely stays
  // visible in the log. The boot-time screenSettled thresholds
  // above are untouched — there the desktop is bare and the full
  // pill is visible.
  check(
    "screen: shell still visible at end",
    fTop > 10000,
    `topBar=${fTop} dockBg=${fDock}`,
  );
  b.ctl.write("POWEROFF\n");
  const exited = await waitExit(b, 30000);
  check("shutdown: guest powers off on request", exited);
  closeBoot(b);
  try {
    server.close();
  } catch {}
  finish(
    checks.every((c) => c.ok),
    {
      internet: INTERNET,
      internet_skipped: internetSkipped,
      screen: { width: imgFinal.width, height: imgFinal.height },
    },
  );
}

function finish(ok, extra = {}) {
  const result = {
    pass: ok,
    duration_s: Number(((Date.now() - started) / 1000).toFixed(1)),
    checks,
    ...extra,
  };
  writeFileSync(join(OUT, "m5-check.json"), JSON.stringify(result, null, 2));
  console.log(ok ? "M5 CHECK PASSED" : "M5 CHECK FAILED");
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error("M5 check crashed:", e);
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
    writeFileSync(join(OUT, "m5-check.json"), JSON.stringify(result, null, 2));
  } catch {}
  process.exit(1);
});
