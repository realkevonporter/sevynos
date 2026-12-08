// SevynOS v2 — native browser smoke test (Weston + fake bridge +
// stub `sevyn` CLI).
//
// Launches the real sevyn-browser under a headless Weston, drives
// it through its --headless-input file (the same handlers live
// input uses), and asserts the full loop: chrome paints, the CLI
// opens a real tab, the bridge adopts Chromium into the pinned
// content rect (0,80,800x392), tabs open/switch/close, Back
// returns to the Start Page, and closing quits Chromium.
//
// The bridge is a fake (a tiny node unix-socket server speaking
// bridge v1: {"v":1,"ok":true,"op":"<op>"}); the CLI is the stub
// (test-sevyn-browser-stub.mjs) with a sleeper as the "Chromium"
// pid, so the browser's /proc liveness check passes. No Chromium,
// no Genesis, no GF65 here — the GF65 proves the real adoption
// pixels; this proves the binary drives the contract.
//
// Run (needs a built sevyn-browser — see v2/rn/host/build-browser.sh;
// CI builds it):
//   node test-sevyn-browser.mjs --browser /tmp/sevyn-browser
//     [--weston <path>] [--timeout-ms <n>] [--keep-tmp]
//     [--wayland-display <name>]
//
// Exit code: 0 PASS, 1 FAIL, 2 setup error (missing browser/weston,
// compositor never came up, client crashed).
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:net";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SOCKET = "wayland-browser-test";
const TIMEOUT_MS_DEFAULT = 60000;

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}
function has(name) {
  return process.argv.includes(name);
}

const BROWSER = arg("--browser", "");
const WESTON = arg("--weston", "weston");
const TIMEOUT_MS =
  Number(arg("--timeout-ms", String(TIMEOUT_MS_DEFAULT))) || TIMEOUT_MS_DEFAULT;
const KEEP_TMP = has("--keep-tmp");
const SHARED_DISPLAY = arg("--wayland-display", "");

const failures = [];
function fail(msg) {
  failures.push(msg);
  console.log("FAIL - " + msg);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const got = pred();
    if (got) return got;
    await sleep(200);
  }
  return null;
}
function readLog(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

// The scripted drive: Ctrl+T (new tab), Ctrl+L + type + Enter
// (navigate the new tab), tap Back (22,22 — the fixed back-button
// centre), Ctrl+W (close the tab). Times are ms after run() starts.
const HEADLESS_INPUT = [
  "500 key 29 down",
  "530 key 20 down",
  "560 key 20 up",
  "580 key 29 up",
  "900 key 29 down",
  "930 key 38 down",
  "960 key 38 up",
  "980 key 29 up",
  "1100 type https://second.com",
  "2600 key 28 down",
  "2630 key 28 up",
  "3000 tap 22 22",
  "3400 key 29 down",
  "3430 key 17 down",
  "3460 key 17 up",
  "3480 key 29 up",
  "",
].join("\n");

// Fake bridge v1: one JSON object per line in, {"v":1,"ok":true,
// "op":"<op>"} out. Every request line is appended to the log so
// the test can assert adopt + resize + session + rect.
const FAKE_BRIDGE = `
const net = require("node:net");
const fs = require("node:fs");
const sock = process.argv[2];
const log = process.argv[3];
try { fs.unlinkSync(sock); } catch {}
const server = net.createServer((conn) => {
  let buf = "";
  conn.on("data", (d) => {
    buf += d.toString();
    let nl;
    while ((nl = buf.indexOf("\\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      fs.appendFileSync(log, line + "\\n");
      let op = "";
      const m = line.match(/"op"\\s*:\\s*"([^"]+)"/);
      if (m) op = m[1];
      conn.write(JSON.stringify({ v: 1, ok: true, op }) + "\\n");
    }
  });
});
server.listen(sock, () => {
  fs.appendFileSync(log, "BRIDGE listening\\n");
});
`;

async function main() {
  if (!BROWSER || !existsSync(BROWSER)) {
    console.error(
      "test-sevyn-browser: --browser <sevyn-browser> is required and must exist",
    );
    process.exit(2);
  }
  const stubPath = join(
    dirname(fileURLToPath(import.meta.url)),
    "test-sevyn-browser-stub.mjs",
  );
  if (!existsSync(stubPath)) {
    console.error("test-sevyn-browser: stub CLI missing: " + stubPath);
    process.exit(2);
  }

  const dir = mkdtempSync(join(tmpdir(), "sevyn-browser-test-"));
  const runtimeDir = join(dir, "runtime");
  mkdirSync(runtimeDir, { mode: 0o700 });
  const cleanup = () => {
    if (!KEEP_TMP) rmSync(dir, { recursive: true, force: true });
    else console.log("kept tmp dir: " + dir);
  };

  const stubState = join(dir, "stub-state.json");
  const stubCalls = join(dir, "stub-calls.log");
  const chromiumState = join(dir, "chromium.state");
  const bridgeSock = join(runtimeDir, "sevyn-compositor.sock");
  const bridgeLog = join(dir, "bridge.log");
  const browserLog = join(dir, "browser.log");
  const westonLog = join(dir, "weston.log");
  const inputFile = join(dir, "input.txt");
  writeFileSync(inputFile, HEADLESS_INPUT);
  const fakeBridgeJs = join(dir, "fake-bridge.cjs");
  writeFileSync(fakeBridgeJs, FAKE_BRIDGE);
  const stubBin = join(dir, "sevyn");
  writeFileSync(stubBin, readFileSync(stubPath, "utf8"));
  chmodSync(stubBin, 0o755);

  // The "Chromium" pid: a sleeper that stays alive for the run, so
  // the browser's /proc liveness check passes for the stub's pid.
  const sleeper = spawn("sleep", ["300"], { stdio: "ignore" });
  const chromiumPid = String(sleeper.pid);

  const env = {
    ...process.env,
    XDG_RUNTIME_DIR: runtimeDir,
    WAYLAND_DISPLAY: SHARED_DISPLAY || SOCKET,
    PATH: dir + ":" + process.env.PATH,
    SEVYN_BROWSER_CLI: stubBin,
    SEVYN_CHROMIUM_STATE: chromiumState,
    SEVYN_STUB_STATE: stubState,
    SEVYN_STUB_CALLS: stubCalls,
    SEVYN_STUB_CHROMIUM_PID: chromiumPid,
  };

  // Fake bridge first: the browser pings it during init.
  const bridge = spawn("node", [fakeBridgeJs, bridgeSock, bridgeLog], {
    env,
    stdio: ["ignore", "ignore", "ignore"],
  });
  const bridgeUp = await waitFor(
    () => readLog(bridgeLog).includes("BRIDGE listening"),
    10000,
  );
  if (!bridgeUp) {
    fail("fake bridge never came up");
    sleeper.kill("SIGKILL");
    cleanup();
    process.exit(2);
  }

  let weston = null;
  if (!SHARED_DISPLAY) {
    weston = spawn(
      WESTON,
      [
        "--backend=headless-backend.so",
        "--socket=" + SOCKET,
        "--no-config",
        "--log=" + westonLog,
      ],
      { env, stdio: ["ignore", "ignore", "ignore"] },
    );
    const socketUp = await waitFor(() => existsSync(join(runtimeDir, SOCKET)), 15000);
    if (!socketUp) {
      fail("compositor never came up (no socket at " + join(runtimeDir, SOCKET) + ")");
      bridge.kill("SIGKILL");
      sleeper.kill("SIGKILL");
      cleanup();
      process.exit(2);
    }
  }

  const browser = spawn(BROWSER, ["https://example.com", "--headless-input", inputFile], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  browser.stdout.on("data", (d) => {
    try {
      writeFileSync(browserLog, d, { flag: "a" });
    } catch {}
  });
  browser.stderr.on("data", (d) => {
    try {
      writeFileSync(browserLog, d, { flag: "a" });
    } catch {}
  });
  const stopBrowser = () => {
    if (browser.exitCode === null) {
      browser.kill("SIGTERM");
      setTimeout(() => {
        if (browser.exitCode === null) browser.kill("SIGKILL");
      }, 2000).unref();
    }
  };

  const deadline = Date.now() + TIMEOUT_MS;
  try {
    // 1. Chrome paints + the initial URL opens + adopts.
    if (
      !(await waitFor(
        () => readLog(browserLog).includes("BROWSER chrome painted 800x500"),
        15000,
      ))
    ) {
      fail("chrome never painted (no 'BROWSER chrome painted 800x500')");
    }
    if (
      !(await waitFor(
        () =>
          readLog(browserLog).includes(
            "BROWSER open title=Example url=https://example.com",
          ),
        15000,
      ))
    ) {
      fail(
        "initial URL never opened (no 'BROWSER open title=Example url=https://example.com')",
      );
    }
    if (
      !(await waitFor(
        () => readLog(browserLog).includes("BROWSER embedded yes 0,80,800x392"),
        15000,
      ))
    ) {
      fail("Chromium never adopted (no 'BROWSER embedded yes 0,80,800x392')");
    }
    // The bridge saw the adopt + the configure resize, for this
    // browser's session, at the pinned rect.
    const bridgeLines = () => readLog(bridgeLog);
    if (!(await waitFor(() => bridgeLines().includes('"op":"adopt"'), 5000))) {
      fail("bridge never saw an adopt op");
    }
    const adoptLine = bridgeLines()
      .split("\n")
      .find((l) => l.includes('"op":"adopt"'));
    if (adoptLine) {
      if (!adoptLine.includes(`"session":"runtime:${browser.pid}"`)) {
        fail("adopt session is not runtime:<browser pid>: " + adoptLine);
      }
      if (!adoptLine.includes(`"chromium_pid":${chromiumPid}`)) {
        fail("adopt chromium_pid is not the stub pid: " + adoptLine);
      }
      if (!adoptLine.includes('"rect":{"x":0,"y":80,"w":800,"h":392}')) {
        fail("adopt rect is not 0,80,800x392: " + adoptLine);
      }
    }
    if (!(await waitFor(() => bridgeLines().includes('"op":"resize"'), 5000))) {
      fail("bridge never saw the configure resize after adopt");
    }

    // 2. Ctrl+T opens a real new tab (Start Page shows, adoption
    // released).
    if (!(await waitFor(() => readLog(browserLog).includes("BROWSER tabs 2"), 15000))) {
      fail("Ctrl+T never opened a second tab (no 'BROWSER tabs 2')");
    }
    if (
      !(await waitFor(() => readLog(browserLog).includes("BROWSER embedded no"), 5000))
    ) {
      fail("new blank tab never released the adoption (no 'BROWSER embedded no')");
    }

    // 3. Ctrl+L + type + Enter navigates the new tab and re-adopts.
    if (
      !(await waitFor(
        () =>
          readLog(browserLog).includes(
            "BROWSER open title=Second url=https://second.com",
          ),
        15000,
      ))
    ) {
      fail(
        "address-bar navigation never opened (no 'BROWSER open title=Second url=https://second.com')",
      );
    }
    const embeddedYes = (
      readLog(browserLog).match(/BROWSER embedded yes 0,80,800x392/g) || []
    ).length;
    if (embeddedYes < 2) {
      fail(`expected 2 adoptions (initial + after navigation), saw ${embeddedYes}`);
    }

    // 4. Back returns to the Start Page entry (adoption released).
    if (
      !(await waitFor(
        () => readLog(browserLog).includes("BROWSER open title= url=about:blank"),
        15000,
      ))
    ) {
      fail(
        "Back never returned to the Start Page (no 'BROWSER open title= url=about:blank')",
      );
    }

    // 5. Ctrl+W closes the tab and activates the neighbour.
    if (!(await waitFor(() => readLog(browserLog).includes("BROWSER tabs 1"), 15000))) {
      fail("Ctrl+W never closed the tab (no 'BROWSER tabs 1')");
    }
    if (
      !(await waitFor(() => readLog(browserLog).includes("BROWSER activate id="), 10000))
    ) {
      fail("close never activated the neighbour (no 'BROWSER activate id=')");
    }
    if (
      !(await waitFor(
        () =>
          (readLog(browserLog).match(/BROWSER embedded yes 0,80,800x392/g) || [])
            .length >= 3,
        10000,
      ))
    ) {
      fail("neighbour activation never re-adopted");
    }
  } finally {
    // 6. Lifecycle: closing quits Chromium (the stub saw the quit).
    stopBrowser();
    await waitFor(() => browser.exitCode !== null, 10000);
    if (browser.exitCode !== 0 && browser.exitCode !== null) {
      fail(`browser exited ${browser.exitCode} instead of 0`);
    }
    if (!readLog(stubCalls).includes("browser quit")) {
      fail("close never quit Chromium (stub saw no 'browser quit')");
    }
    if (weston) weston.kill("SIGTERM");
    bridge.kill("SIGKILL");
    sleeper.kill("SIGKILL");
  }

  if (Date.now() > deadline) {
    fail("timed out");
  }
  if (failures.length > 0) {
    console.log(`FAIL test-sevyn-browser: ${failures.length} failure(s)`);
    cleanup();
    process.exit(1);
  }
  console.log("PASS test-sevyn-browser");
  cleanup();
  process.exit(0);
}

main().catch((e) => {
  console.error("test-sevyn-browser: " + (e && e.stack ? e.stack : String(e)));
  process.exit(2);
});
