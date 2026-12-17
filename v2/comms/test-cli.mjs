// SevynOS v2 M10 — CLI smoke test for `sevyn comms` (sevyn.c).
//
// The in-guest m10-check trusts the CLI's exit code as the verb's
// success signal (termCmd waits for `EXEC ... -> 0`). This proves
// that contract on the host, before QEMU: a successful verb exits 0
// and prints its JSON; a failed verb (bad login, failed RCS probe,
// unreachable daemon) exits 1. The daemon answers bare JSON, not
// the "OK "/"ERR " lines the other daemons speak — print_reply
// prints it verbatim, and comms_roundtrip maps {"ok":false,...}
// to exit 1.
//
// Run: node v2/comms/test-cli.mjs   (needs gcc for sevyn.c)
// Exit 0 = full pass.
import { spawn, execFile } from "node:child_process";
import { mkdtempSync, rmSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const TMP = mkdtempSync(join(tmpdir(), "m10-cli-"));
const SOCK = join(TMP, "comms.sock");
const BIN = join(TMP, "sevyn");
const ACS_PORT = 5060;

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

function run(cmd, args, env = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, out: stdout, err: stderr });
    });
  });
}

function spawnQuiet(cmd, args, env = {}) {
  const p = spawn(cmd, args, { stdio: "ignore", env: { ...process.env, ...env } });
  return p;
}

// Wait for a TCP port to accept connections (a fixed sleep is a
// flake: under load Node takes longer than 1 s to bind — the
// 2026-11-10 failure mode where the mock ACS was still starting
// when the probe ran and the probe got ECONNREFUSED).
async function waitForPort(port, timeoutMs = 15000) {
  const net = await import("node:net");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await new Promise((resolve, reject) => {
        const s = net.createConnection(port, "127.0.0.1");
        s.on("connect", () => {
          s.end();
          resolve();
        });
        s.on("error", reject);
      });
      return true;
    } catch {
      await sleep(200);
    }
  }
  return false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForSocket(path, timeoutMs = 10000) {
  const { createConnection } = await import("node:net");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await new Promise((resolve, reject) => {
        const s = createConnection(path);
        s.on("connect", () => {
          s.end();
          resolve();
        });
        s.on("error", reject);
      });
      return true;
    } catch {
      await sleep(200);
    }
  }
  return false;
}

async function main() {
  // Compile sevyn.c (the same flags the image build uses).
  await new Promise((resolve, reject) => {
    execFile(
      "gcc",
      [
        "-O2",
        "-Wall",
        "-Wextra",
        "-o",
        BIN,
        join(ROOT, "update", "sevyn.c"),
        "-lssl",
        "-lcrypto",
        "-lz",
      ],
      (err, _out, stderr) => (err ? reject(new Error(stderr || String(err))) : resolve()),
    );
  });
  check("sevyn.c compiles clean (gcc -O2 -Wall -Wextra)", true);

  const env = { SEVYN_COMMS_SOCK: SOCK };
  // Daemon up, no mocks yet: status works, the RCS probe must fail
  // (no ACS listening) and exit 1 — not silently succeed.
  // The daemon's stderr goes to a file: if it never listens, the
  // failure is diagnosable instead of a silent timeout (the
  // 2026-11-10 failure mode — stdio "ignore" hid the cause).
  const daemonErr = openSync(join(TMP, "commsd.err"), "w");
  const daemon = spawn(
    "node",
    [
      join(HERE, "commsd.mjs"),
      "--socket",
      SOCK,
      "--data",
      join(TMP, "data"),
      "--bridge",
      "null",
    ],
    { stdio: ["ignore", "ignore", daemonErr] },
  );
  if (!(await waitForSocket(SOCK))) {
    let errTail = "";
    try {
      errTail = readFileSync(join(TMP, "commsd.err"), "utf8").slice(-500);
    } catch {}
    check("commsd listens on its socket", false, errTail.trim());
    daemon.kill();
    rmSync(TMP, { recursive: true, force: true });
    process.exit(1);
  }
  check("commsd listens on its socket", true);

  let r = await run(BIN, ["comms", "status"], env);
  check(
    "status exits 0 with JSON",
    r.code === 0 && r.out.includes('"loggedIn":false'),
    `code=${r.code} out=${r.out.trim().slice(0, 80)}`,
  );

  r = await run(BIN, ["comms", "rcs", "probe"], env);
  check(
    "rcs probe vs dead ACS exits 1",
    r.code === 1 && r.out.includes('"ok":false'),
    `code=${r.code} out=${r.out.trim().slice(0, 80)}`,
  );

  // Mock ACS up: the probe must now pass and exit 0. Wait for both
  // ports, not a fixed sleep — under load the mock takes longer
  // than 1 s to bind, and a too-early probe fails ECONNREFUSED.
  const acs = spawnQuiet("node", [join(HERE, "harness", "mock-acs.js")]);
  const acsUp = (await waitForPort(ACS_PORT)) && (await waitForPort(5061));
  check("mock ACS listens on 5060 + 5061", acsUp);
  r = await run(BIN, ["comms", "rcs", "probe"], env);
  check(
    "rcs probe vs mock ACS exits 0",
    r.code === 0 && r.out.includes('"ok":true'),
    `code=${r.code} out=${r.out.trim().slice(0, 120)}`,
  );

  // Bad login (no mock homeserver on 7071): the daemon answers
  // {ok:false}, so the CLI must exit 1.
  r = await run(
    BIN,
    ["comms", "login", "@nobody:test.local", "wrongpass", "http://127.0.0.1:7071"],
    env,
  );
  check(
    "bad login exits 1",
    r.code === 1,
    `code=${r.code} out=${r.out.trim().slice(0, 80)}`,
  );

  // MatrixRTC + DM forwarders (P5/#295 gap): the daemon is up but
  // not logged in, so a forwarded verb comes back as the daemon's
  // {"ok":false,"error":"not logged in"} JSON. Before the fix the
  // CLI fell through to usage() for rtccall/rtcjoin/rtcleave/dm —
  // exit 1 with empty stdout and usage on stderr — so the app saw
  // "Could not start the call" before the daemon ever saw the verb.
  // The "not logged in" JSON is the proof the verb reached the
  // daemon; the exit code is still 1 (the verb failed), which is
  // the contract the app relies on.
  const forwarded = (name, args) =>
    run(BIN, ["comms", ...args], env).then((res) => {
      check(
        `${name} reaches the daemon (not usage)`,
        res.code === 1 &&
          res.out.includes('"ok":false') &&
          res.out.includes("not logged in"),
        `code=${res.code} out=${res.out.trim().slice(0, 80)}`,
      );
    });
  await forwarded("rtccall --video", ["rtccall", "@alice:test.local", "--video"]);
  await forwarded("rtccall --audio", ["rtccall", "@alice:test.local", "--audio"]);
  await forwarded("dm", ["dm", "@alice:test.local"]);
  await forwarded("rtcjoin", ["rtcjoin", "somecallid"]);
  await forwarded("rtcleave", ["rtcleave"]);

  // `call` forwarding (2026-12-08): the daemon routes CALL
  // RTC-first with legacy fallback, and --legacy skips RTC. The
  // CLI must forward the flag, not fall through to usage() —
  // the "not logged in" JSON is the proof the verb reached the
  // daemon, same as rtccall above.
  await forwarded("call --video", ["call", "@alice:test.local", "--video"]);
  await forwarded("call --audio", ["call", "@alice:test.local", "--audio"]);
  await forwarded("call --video --legacy", [
    "call",
    "@alice:test.local",
    "--video",
    "--legacy",
  ]);

  // Native media path (DESIGN.md §6–§7): `comms media` reports the
  // RTC media path and `comms media native|chromium` switches it
  // live. Unlike the verbs above, MEDIA needs no login — it just
  // reports/sets the daemon's mode — so a successful forward is
  // exit 0 with the daemon's JSON, not the "not logged in" error.
  // (The in-guest m10 native section drives the mode through this
  // forwarder; without it `comms media native` fell through to
  // usage and the mode could not be switched from the Terminal.)
  const mediaOk = async (name, args, want) => {
    const res = await run(BIN, ["comms", ...args], env);
    check(
      name,
      res.code === 0 && res.out.includes(`"media":"${want}"`),
      `code=${res.code} out=${res.out.trim().slice(0, 80)}`,
    );
  };
  await mediaOk("media reports the default mode (chromium)", ["media"], "chromium");
  await mediaOk("media native switches the mode live", ["media", "native"], "native");
  await mediaOk(
    "media chromium restores the default mode",
    ["media", "chromium"],
    "chromium",
  );
  r = await run(BIN, ["comms", "media", "bogus"], env);
  check(
    "media with an unknown mode is a usage error",
    r.code === 1 && r.out.trim() === "" && r.err.includes("sevyn comms"),
    `code=${r.code} out=${r.out.trim().slice(0, 40)}`,
  );

  // Calls finish forwarders: pin/unpin/pins/block/unblock/blocked/
  // history-clear/presence/directory/mute/camera. The daemon is up
  // but not logged in: pins/blocked/history are device-local and
  // succeed, presence answers honestly "unknown", directory needs
  // a session ("not logged in" JSON proves the forward), and mute
  // with no live call fails in the daemon — none may fall through
  // to usage().
  const cliOk = async (name, args, needle) => {
    const res = await run(BIN, ["comms", ...args], env);
    check(
      name,
      res.code === 0 && res.out.includes(needle),
      `code=${res.code} out=${res.out.trim().slice(0, 120)}`,
    );
  };
  await cliOk("pin forwards", ["pin", "@bob:test.local"], '"pins":["@bob:test.local"]');
  await cliOk("pins forwards", ["pins"], '"pins":["@bob:test.local"]');
  await cliOk(
    "block forwards",
    ["block", "@carol:test.local"],
    '"blocked":["@carol:test.local"]',
  );
  await cliOk("blocked forwards", ["blocked"], '"blocked":["@carol:test.local"]');
  await cliOk("unblock forwards", ["unblock", "@carol:test.local"], '"blocked":[]');
  await cliOk("history-clear forwards", ["history-clear"], '"cleared":0');
  await cliOk(
    "presence forwards (unknown when not logged in)",
    ["presence", "@bob:test.local"],
    '"presence":"unknown"',
  );
  await forwarded("directory", ["directory", "bob"]);
  r = await run(BIN, ["comms", "mute", "on"], env);
  check(
    "mute on reaches the daemon (no active call)",
    r.code === 1 && r.out.includes("no active call"),
    `code=${r.code} out=${r.out.trim().slice(0, 120)}`,
  );
  r = await run(BIN, ["comms", "camera", "off"], env);
  check(
    "camera off reaches the daemon (no active call)",
    r.code === 1 && r.out.includes("no active call"),
    `code=${r.code} out=${r.out.trim().slice(0, 120)}`,
  );
  r = await run(BIN, ["comms", "mute", "bogus"], env);
  check(
    "mute with an unknown value is a usage error",
    r.code === 1 && r.out.trim() === "" && r.err.includes("sevyn comms"),
    `code=${r.code} out=${r.out.trim().slice(0, 40)}`,
  );
  // Persistence: restart commsd on the same data dir — the pin
  // must survive (calls-state.json), proving the state is durable,
  // not daemon memory.
  daemon.kill();
  await sleep(500);
  const daemon2 = spawn(
    "node",
    [
      join(HERE, "commsd.mjs"),
      "--socket",
      SOCK,
      "--data",
      join(TMP, "data"),
      "--bridge",
      "null",
    ],
    { stdio: ["ignore", "ignore", daemonErr] },
  );
  check("commsd restarts on the same data dir", await waitForSocket(SOCK));
  await cliOk(
    "pin survives a commsd restart (persistent calls state)",
    ["pins"],
    '"pins":["@bob:test.local"]',
  );
  await cliOk("unpin forwards", ["unpin", "@bob:test.local"], '"pins":[]');
  daemon2.kill();
  await sleep(500);

  // An unknown verb still falls through to usage: exit 1, empty
  // stdout, usage on stderr.
  r = await run(BIN, ["comms", "frobnicate"], env);
  check(
    "unknown verb is a usage error",
    r.code === 1 && r.out.trim() === "" && r.err.includes("sevyn comms"),
    `code=${r.code} out=${r.out.trim().slice(0, 40)}`,
  );

  // Unreachable daemon (bad socket): exit 1.
  r = await run(BIN, ["comms", "--socket", "/nonexistent.sock", "status"], {});
  check("unreachable daemon exits 1", r.code === 1, `code=${r.code}`);

  // --socket with no path: usage, exit 1 (nonzero).
  r = await run(BIN, ["comms", "--socket"], {});
  check("--socket with no path is a usage error", r.code !== 0, `code=${r.code}`);

  daemon.kill();
  acs.kill();
  await sleep(500);
  try {
    execFile("fuser", ["-k", `${ACS_PORT}/tcp`], () => {});
  } catch {}
  rmSync(TMP, { recursive: true, force: true });
  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("test-cli crashed:", e);
  process.exit(1);
});
