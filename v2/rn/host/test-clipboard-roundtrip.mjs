// SevynOS v2 — two-client text-clipboard round-trip check (clipboard fix 4b).
//
// The missing test the scan named: copy in client A, paste in client B
// through a REAL compositor (Weston here; Genesis on the GF65). Every
// clipboard test before this one ran against an in-memory mock, so a
// compositor-side drop of the selection was invisible — and
// clipboardWrite used to return true unconditionally, so nothing even
// logged it. This check proves the Wayland round-trip end to end:
//
//   1. client A (a sevyn-rn-host with the copier bundle) writes a
//      sentinel to the clipboard while it holds keyboard focus;
//   2. client B (a second host with the reader bundle) starts after
//      the offer, takes focus, and reads the clipboard;
//   3. PASS iff B reads the exact sentinel back.
//
// The bundles are plain JS using only the Sevyn global (clipboardRead/
// Write, log, setTimeout) — no React, no renderer — so the check
// exercises the host + Wayland path and nothing else. The sentinel
// itself is never logged: A logs only whether clipboardWrite reported
// success, B logs only match/length/attempts.
//
// Run (needs a built sevyn-rn-host — see v2/rn/host/build-host.sh;
// CI builds it, the sandbox cannot: build-deps.sh says the Hermes
// build OOMs there):
//   node test-clipboard-roundtrip.mjs --host <sevyn-rn-host>
//     [--hermesc <path>] [--weston <path>] [--timeout-ms <n>]
//     [--keep-tmp] [--wayland-display <name>]
//
//   --hermesc compiles the bundles to .hbc first (what the host
//     loads in production); without it the host evaluates the plain
//     .js source, which Hermes also accepts.
//   --wayland-display reuses a running compositor (the GF65 under
//     Genesis) instead of starting a headless Weston; the hosts then
//     need a display to map on, so run it from a session that has one.
//
// On failure the script names the link the logs finger, using the
// scan's discriminating markers:
//   A never logs "WAYLAND clipboard copy offered"      -> A never offered
//   A logs "copy dropped: no data device"              -> no data device
//   A logs "offered while unfocused"                   -> focus link
//   A logs "offered with no input serial yet"          -> serial link
//   B never logs "selection received mime=text/plain"  -> offer never
//     delivered to B (compositor dropped it between the clients)
//   B logs "selection received" but the read mismatches -> the offer
//     arrived but the bytes never landed (onDataDeviceSelection
//     cache/read failure, or the source never answered the receive)
//
// Exit code: 0 PASS, 1 FAIL (round-trip broken), 2 setup error
// (missing host/weston, compositor never came up, client crashed).
import { spawn, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SENTINEL = "sevyn-clipboard-roundtrip-7f3a9c1e";
const SOCKET = "wayland-clipboard-test";
const TIMEOUT_MS_DEFAULT = 45000;

const COPY_BUNDLE = `// Clipboard round-trip check, client A (copier). Plain JS on the
// Sevyn global only: write the sentinel once, a second after load
// (the surface is up and focused by then), and log whether the host
// reports the copy as landed. The sentinel itself is never logged.
setTimeout(function () {
  var ok = false;
  try {
    ok = Sevyn.clipboardWrite(${JSON.stringify(SENTINEL)});
  } catch (e) {
    Sevyn.log("ROUNDTRIP offered error: " + (e && e.message ? e.message : String(e)));
  }
  Sevyn.log("ROUNDTRIP offered ok=" + (ok ? "true" : "false"));
}, 1000);
`;

const READ_BUNDLE = `// Clipboard round-trip check, client B (reader). Plain JS on the
// Sevyn global only: poll the clipboard until the sentinel arrives
// or the attempts run out, then log match/length/attempts — never
// the contents.
var EXPECTED = ${JSON.stringify(SENTINEL)};
var attempts = 0;
function probe() {
  attempts++;
  var text = "";
  try {
    text = Sevyn.clipboardRead();
  } catch (e) {}
  if (text === EXPECTED) {
    Sevyn.log("ROUNDTRIP read match=true len=" + text.length + " attempts=" + attempts);
    return;
  }
  if (attempts >= 10) {
    Sevyn.log("ROUNDTRIP read match=false len=" + text.length + " attempts=" + attempts);
    return;
  }
  setTimeout(probe, 500);
}
setTimeout(probe, 500);
`;

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}
function has(name) {
  return process.argv.includes(name);
}

const HOST = arg("--host", "");
const HERMESC = arg("--hermesc", "");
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
async function waitFor(pred, timeoutMs, label) {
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

async function main() {
  if (!HOST || !existsSync(HOST)) {
    console.error(
      "test-clipboard-roundtrip: --host <sevyn-rn-host> is required and must exist",
    );
    process.exit(2);
  }
  if (HERMESC && !existsSync(HERMESC)) {
    console.error("test-clipboard-roundtrip: --hermesc path does not exist: " + HERMESC);
    process.exit(2);
  }

  const dir = mkdtempSync(join(tmpdir(), "sevyn-clipboard-roundtrip-"));
  const runtimeDir = join(dir, "runtime");
  mkdirSync(runtimeDir, { mode: 0o700 });
  const cleanup = () => {
    if (!KEEP_TMP) rmSync(dir, { recursive: true, force: true });
    else console.log("kept tmp dir: " + dir);
  };

  // Bundles: compile to .hbc when hermesc is available (the
  // production shape), else plain .js (Hermes evaluates source too).
  const copyJs = join(dir, "copy.js");
  const readJs = join(dir, "read.js");
  writeFileSync(copyJs, COPY_BUNDLE);
  writeFileSync(readJs, READ_BUNDLE);
  let copyBundle = copyJs;
  let readBundle = readJs;
  if (HERMESC) {
    copyBundle = join(dir, "copy.hbc");
    readBundle = join(dir, "read.hbc");
    execFileSync(HERMESC, ["-emit-binary", "-out", copyBundle, copyJs], {
      stdio: "inherit",
    });
    execFileSync(HERMESC, ["-emit-binary", "-out", readBundle, readJs], {
      stdio: "inherit",
    });
  }

  const env = {
    ...process.env,
    XDG_RUNTIME_DIR: runtimeDir,
    WAYLAND_DISPLAY: SHARED_DISPLAY || SOCKET,
  };

  // Compositor: reuse a running one when --wayland-display names it,
  // else start a headless Weston on our own socket.
  let weston = null;
  const westonLog = join(dir, "weston.log");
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
    const socketUp = await waitFor(
      () => existsSync(join(runtimeDir, SOCKET)),
      15000,
      "weston socket",
    );
    if (!socketUp) {
      fail("compositor never came up (no socket at " + join(runtimeDir, SOCKET) + ")");
      weston.kill("SIGKILL");
      cleanup();
      process.exit(2);
    }
  }

  // Each client logs to its own file (stdout+stderr merged — logLine
  // writes to stderr as well as /dev/console). WAYLAND_DEBUG=1 keeps
  // the protocol trace for diagnosis when the offer never arrives.
  function startClient(name, bundle, appId) {
    const log = join(dir, name + ".log");
    const proto = join(dir, name + "-wayland-debug.log");
    const childEnv = { ...env, WAYLAND_DEBUG: "1" };
    const child = spawn(
      HOST,
      ["--bundle", bundle, "--app", appId, "--width", "800", "--height", "600"],
      { env: childEnv, stdio: ["ignore", "pipe", "pipe"] },
    );
    child.stdout.on("data", (d) => {
      try {
        writeFileSync(log, d, { flag: "a" });
      } catch {}
    });
    child.stderr.on("data", (d) => {
      try {
        writeFileSync(log, d, { flag: "a" });
        writeFileSync(proto, d, { flag: "a" });
      } catch {}
    });
    return { child, log, name };
  }
  function stop(child) {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 2000).unref();
    }
  }

  const deadline = Date.now() + TIMEOUT_MS;
  let verdict = null;
  try {
    // Client A first: it maps, takes focus, and offers the selection
    // while focused. Client B starts only after the offer, so the
    // compositor hands it the current selection when it takes focus.
    const a = startClient("client-a", copyBundle, "clipboard-a");
    const offered = await waitFor(
      () => readLog(a.log).includes("ROUNDTRIP offered"),
      Math.max(5000, deadline - Date.now()),
      "client A offer",
    );
    if (!offered) {
      fail("client A never offered (no ROUNDTRIP offered line; host log: " + a.log + ")");
      if (a.child.exitCode !== null)
        fail("client A exited early with code " + a.child.exitCode);
      verdict = 2;
    } else {
      const b = startClient("client-b", readBundle, "clipboard-b");
      const read = await waitFor(
        () => {
          const m = readLog(b.log).match(/ROUNDTRIP read match=(true|false)/);
          return m ? m[1] : null;
        },
        Math.max(5000, deadline - Date.now()),
        "client B read",
      );
      if (read === "true") {
        console.log("ok - two-client clipboard round-trip: B read A's sentinel");
        verdict = 0;
      } else if (read === "false") {
        fail("client B read, but not the sentinel (match=false)");
        verdict = 1;
      } else {
        fail(
          "client B never reported a read (no ROUNDTRIP read line; host log: " +
            b.log +
            ")",
        );
        if (b.child.exitCode !== null)
          fail("client B exited early with code " + b.child.exitCode);
        verdict = 1;
      }

      // Link analysis from the host logs (the scan's markers).
      const aLog = readLog(a.log);
      const bLog = readLog(b.log);
      if (!aLog.includes("WAYLAND clipboard copy offered"))
        fail("link: A never logged 'WAYLAND clipboard copy offered' — A never offered");
      if (aLog.includes("copy dropped: no data device"))
        fail("link: A logged 'copy dropped: no data device' — no data device");
      if (aLog.includes("offered while unfocused"))
        fail("link: A logged 'offered while unfocused' — focus link");
      if (aLog.includes("offered with no input serial yet"))
        fail("link: A logged 'offered with no input serial yet' — serial link");
      if (!bLog.includes("WAYLAND clipboard selection received mime=text/plain"))
        fail(
          "link: B never logged 'selection received mime=text/plain' — offer never delivered",
        );
      else if (verdict !== 0)
        fail(
          "link: B received the offer but the read mismatched — cache/read failure in onDataDeviceSelection, or the source never answered the receive",
        );
      stop(b.child);
    }
    stop(a.child);
  } finally {
    if (weston) stop(weston);
  }

  if (verdict === 0) {
    console.log("test-clipboard-roundtrip: PASS");
  } else {
    console.log("test-clipboard-roundtrip: FAIL (" + failures.length + " failure lines)");
    console.log("logs kept in: " + dir + " (rerun with --keep-tmp to keep them)");
  }
  cleanup();
  process.exit(verdict === 0 ? 0 : verdict === 2 ? 2 : 1);
}

main().catch((e) => {
  console.error(
    "test-clipboard-roundtrip: crashed: " + (e && e.stack ? e.stack : String(e)),
  );
  process.exit(2);
});
