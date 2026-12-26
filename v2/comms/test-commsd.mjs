// SevynOS v2 M10 — host-side commsd test (the m10-check step-0 gate).
//
// Spawns the mock Matrix homeserver + mock ACS, then two commsd
// instances (alice + bob) and drives them over their control sockets:
//   login -> rooms -> plain send/receive -> encrypted send/receive
//   -> video call signaling (invite/answer/hangup) -> RCS probe.
// With SEVYN_M10_CHROME=<chromium binary> (+ the bridge page next to
// it), the call phase also runs with the real Chromium bridge and
// asserts media actually flows (both sides framesReceived > 0);
// without it, the null bridge proves signaling only and media stays
// "none" — never faked.
//
// Usage: node test-commsd.mjs
// Exit 0 = full pass. Prints PASS/FAIL per assertion.

import { spawn, execSync } from "node:child_process";
import net from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { startLiveKitServer } from "./harness/livekit-server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHROME = process.env.SEVYN_M10_CHROME || "";
const BRIDGE_PAGE = path.join(HERE, "bridge.html");
const TMP = process.env.SEVYN_M10_TMP || "/tmp/sevyn-m10-test";
const MATRIX_PORT = 7071;
const MAS_PORT = 7072;
const MAS_CLIENT_ID = "mock-mas-client";
// MatrixRTC (P5): the mock lk-jwt-service. The transports endpoint
// on the mock homeserver advertises this URL, and the daemons get
// it as their --rtc-livekit-url fallback too.
const RTC_PORT = 7073;
const RTC_URL = `http://127.0.0.1:${RTC_PORT}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
}

// The sandbox blocks UDP sends entirely (even loopback — `send
// EPERM`), which kills WebRTC ICE (STUN checks never leave). The
// guest and the KVM box do not have this restriction, so the media
// loopback is proven in-guest by m10-check; the host test detects
// the block here and skips the frames assertion instead of failing
// on an environment limit.
async function udpBlocked() {
  const dgram = await import("node:dgram");
  return new Promise((resolve) => {
    const server = dgram.createSocket("udp4");
    server.on("error", () => resolve(true));
    server.bind(0, "127.0.0.1", () => {
      const port = server.address().port;
      const client = dgram.createSocket("udp4");
      client.send("ping", port, "127.0.0.1", (err) => {
        client.close();
        server.close();
        resolve(!!err);
      });
    });
    setTimeout(() => {
      try {
        server.close();
      } catch {
        /* already closed */
      }
      resolve(true);
    }, 3000).unref?.();
  });
}

function waitForPort(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const s = net.connect(port, "127.0.0.1");
      s.on("connect", () => {
        s.end();
        resolve();
      });
      s.on("error", () => {
        if (Date.now() > deadline) reject(new Error(`port ${port} never opened`));
        else setTimeout(tryOnce, 200);
      });
    };
    tryOnce();
  });
}

function startProc(cmd, args, env = {}) {
  const proc = spawn(cmd, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  proc.stdout.on("data", (d) =>
    process.stdout.write(`[${args[0]?.split("/").pop() || cmd}] ${d}`),
  );
  proc.stderr.on("data", (d) =>
    process.stderr.write(`[${args[0]?.split("/").pop() || cmd} err] ${d}`),
  );
  return proc;
}

// One control-socket client: send a line, await one reply line.
class Commsd {
  constructor(sockPath) {
    this.sockPath = sockPath;
    this.buf = "";
    this.waiters = [];
  }
  connect() {
    return new Promise((resolve, reject) => {
      this.socket = net.connect(this.sockPath);
      this.socket.on("connect", resolve);
      this.socket.on("error", reject);
      this.socket.on("data", (d) => {
        this.buf += d.toString("utf8");
        let i;
        while ((i = this.buf.indexOf("\n")) >= 0) {
          const line = this.buf.slice(0, i);
          this.buf = this.buf.slice(i + 1);
          const w = this.waiters.shift();
          if (w) w(line);
        }
      });
    });
  }
  cmd(line) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timeout waiting for reply to ${line}`)),
        20000,
      );
      this.waiters.push((l) => {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(l));
        } catch (e) {
          reject(new Error(`bad reply to ${line}: ${l}`));
        }
      });
      this.socket.write(`${line}\n`);
    });
  }
  close() {
    try {
      this.socket.end();
    } catch {
      /* already closed */
    }
  }
}

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function main() {
  await fs.rm(TMP, { recursive: true, force: true });
  await fs.mkdir(TMP, { recursive: true });
  const procs = [];
  const killAll = () => {
    for (const p of procs) {
      try {
        p.kill("SIGTERM");
      } catch {
        /* already gone */
      }
    }
    // Belt and braces: the bridge kills its Chromium group on close,
    // but a hard-killed daemon can still orphan one. Only the
    // bridge's headless instances match (remote-debugging-port=9xxx).
    try {
      execSync('pkill -f "remote-debugging-port=9" 2>/dev/null || true', {
        stdio: "ignore",
      });
    } catch {
      /* no chromes to kill */
    }
  };
  process.on("SIGINT", () => {
    killAll();
    process.exit(130);
  });

  // MatrixRTC (P5): the real livekit-server for the Chromium
  // run. The mock lk-jwt-service hands out wss://mock.livekit/ws,
  // which resolves nowhere — the Chromium bridge dials it, the
  // join fails, and the daemon fails the call closed (by design)
  // and retracts the membership, so the peer never sees the call
  // (m10: "timed out waiting for bob to see the incoming RTC
  // call"). The null run keeps the fake values: its NullBridge
  // never dials, and the native fail-closed section below needs
  // the unreachable URL. Declared here so the outer finally can
  // stop the server on every exit path.
  let livekitServer = null;

  // Mock homeserver + mock ACS. Everything below is inside the
  // outer try/finally so a startup failure still kills the mocks
  // (a previous run leaked a mock-acs UDP socket this way).
  try {
    if (CHROME) {
      livekitServer = await startLiveKitServer();
      console.log(`livekit-server up: ${livekitServer.url}`);
    }
    procs.push(
      startProc("node", [path.join(HERE, "harness/mock-matrix.js")], {
        MOCK_LOG: "0",
        MOCK_RTC_PORT: String(RTC_PORT),
      }),
    );
    procs.push(
      startProc("node", [path.join(HERE, "harness/mock-acs.js")], { MOCK_LOG: "0" }),
    );
    procs.push(
      startProc("node", [path.join(HERE, "harness/mock-mas.js")], { MOCK_LOG: "0" }),
    );
    procs.push(
      startProc("node", [path.join(HERE, "harness/mock-rtc.js")], {
        MOCK_LOG: "0",
        MOCK_RTC_PORT: String(RTC_PORT),
        ...(livekitServer ? { MOCK_LIVEKIT_URL: livekitServer.url } : {}),
      }),
    );
    await waitForPort(MATRIX_PORT);
    await waitForPort(5060); // SIP (TCP) + MSRP 5061, both bound by mock-acs
    await waitForPort(MAS_PORT); // mock MAS (OIDC provider for P3)
    await waitForPort(RTC_PORT); // mock lk-jwt-service (LiveKit JWTs for P5)
    console.log("mocks up");

    const bridge = CHROME ? "chromium" : "null";
    console.log(`bridge mode: ${bridge}${CHROME ? ` (${CHROME})` : ""}`);

    async function spawnDaemon(name, extraArgs = []) {
      const data = path.join(TMP, name);
      const sock = path.join(TMP, `${name}.sock`);
      const args = [
        path.join(HERE, "commsd.mjs"),
        "--data",
        data,
        "--socket",
        sock,
        "--mock-matrix",
        `http://127.0.0.1:${MATRIX_PORT}`,
        "--rtc-livekit-url",
        RTC_URL,
        "--bridge",
        bridge,
        ...extraArgs,
      ];
      if (CHROME)
        args.push("--chrome", CHROME, "--bridge-page", BRIDGE_PAGE, "--fake-media", "1");
      const proc = startProc("node", args);
      procs.push(proc);
      // Capture the daemon's output (in addition to startProc's
      // echo) so tests can assert on log lines — e.g. that the
      // SDK handled a 401 without commsd's fallback path running,
      // or that the startup re-sign-in notice fired.
      const logBuf = { text: "" };
      proc.stdout.on("data", (d) => {
        logBuf.text += d.toString("utf8");
      });
      proc.stderr.on("data", (d) => {
        logBuf.text += d.toString("utf8");
      });
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        try {
          await fs.access(sock);
          break;
        } catch {
          await sleep(200);
        }
      }
      const c = new Commsd(sock);
      await c.connect();
      return { proc, c, sock, logBuf };
    }

    // P7: stop a daemon cleanly (SHUTDOWN exits the process) and
    // drop the stale socket file — the daemon never unlinks it, so
    // a respawn's wait-for-sock would otherwise see the dead one.
    // Waits for the process to actually exit: the LevelDB crypto
    // store takes an exclusive lock, so a respawn must not open
    // the store while the old process still holds it.
    async function stopDaemon(d) {
      try {
        await d.c.cmd("SHUTDOWN");
      } catch {
        /* already gone */
      }
      d.c.close();
      const deadline = Date.now() + 15000;
      while (d.proc.exitCode === null && Date.now() < deadline) await sleep(200);
      if (d.proc.exitCode === null) {
        try {
          d.proc.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }
      await fs.rm(d.sock, { force: true });
    }

    let alice = await spawnDaemon("alice");
    let bob = await spawnDaemon("bob");

    try {
      // -- login ------------------------------------------------------------
      let r = await alice.c.cmd("STATUS");
      check("alice starts logged out", r.ok && r.loggedIn === false);
      r = await alice.c.cmd("LOGIN @alice:test.local testpass");
      check("alice login", r.ok && r.userId === "@alice:test.local", JSON.stringify(r));
      r = await bob.c.cmd("LOGIN @bob:test.local testpass");
      check("bob login", r.ok && r.userId === "@bob:test.local", JSON.stringify(r));

      // -- rooms ------------------------------------------------------------
      await sleep(2000); // let the initial sync land
      r = await alice.c.cmd("ROOMS");
      check(
        "alice sees 3 rooms",
        r.ok && r.rooms.length === 3,
        r.ok ? r.rooms.map((x) => x.roomId).join(",") : JSON.stringify(r),
      );
      const enc = r.rooms.find((x) => x.roomId === "!dm-enc:test.local");
      check("encrypted room flagged", !!enc && enc.encrypted === true);

      // -- DM verb (new message flow) --------------------------------------
      // DM resolves (or creates) the 2-member DM room for a user id
      // and returns its room id — the app calls this from the
      // "New message" block, then opens the room so the composer
      // appears. A room id passes through unchanged.
      r = await alice.c.cmd("DM @bob:test.local");
      check(
        "DM finds the existing DM",
        r.ok &&
          (r.roomId === "!dm-plain:test.local" || r.roomId === "!dm-enc:test.local"),
        JSON.stringify(r),
      );
      r = await alice.c.cmd("DM @carol:test.local");
      check(
        "DM creates a new DM room",
        r.ok &&
          !!r.roomId &&
          !["!dm-plain:test.local", "!dm-enc:test.local", "!call:test.local"].includes(
            r.roomId,
          ),
        JSON.stringify(r),
      );
      const dmRoom = r.roomId;
      r = await alice.c.cmd(`SEND ${dmRoom} hello in the new DM`);
      check("alice sends into the new DM room", r.ok && !!r.eventId, JSON.stringify(r));
      r = await alice.c.cmd("DM");
      check("DM without a target errors", !r.ok, JSON.stringify(r));
      r = await alice.c.cmd("DM !dm-plain:test.local");
      check(
        "DM passes a room id through",
        r.ok && r.roomId === "!dm-plain:test.local",
        JSON.stringify(r),
      );

      // -- plain message ------------------------------------------------------
      r = await alice.c.cmd("SEND !dm-plain:test.local hello from alice");
      check("alice sends plain", r.ok && !!r.eventId, JSON.stringify(r));
      const plain = await waitFor(
        async () => {
          const m = await bob.c.cmd("MESSAGES !dm-plain:test.local 10");
          return m.ok ? m.messages.find((x) => x.body === "hello from alice") : null;
        },
        10000,
        "bob to receive plain message",
      );
      check("bob receives plain message", !!plain, JSON.stringify(plain));

      // -- encrypted message --------------------------------------------------
      r = await alice.c.cmd("SEND !dm-enc:test.local secret hello");
      check("alice sends encrypted", r.ok && !!r.eventId, JSON.stringify(r));
      const secret = await waitFor(
        async () => {
          const m = await bob.c.cmd("MESSAGES !dm-enc:test.local 10");
          return m.ok
            ? m.messages.find(
                (x) => x.body === "secret hello" && x.encrypted && x.decrypted,
              )
            : null;
        },
        20000,
        "bob to receive + decrypt the secret",
      );
      check(
        "bob receives + decrypts encrypted message",
        !!secret,
        JSON.stringify(secret),
      );

      // -- video call signaling ----------------------------------------------
      // The daemon pre-warms its bridge at start, but a first call
      // that lands mid-warmup fails fast with "media engine still
      // starting" (the host's 10 s exec timeout forbids hanging for
      // a cold Chromium) — retry once after the warmup lands.
      // --legacy: CALL is RTC-first since 2026-12-08, and this
      // section proves the legacy signaling path (invite version,
      // answer, connected) — the RTC-first routing is proven by
      // its own checks below.
      r = await alice.c.cmd("CALL !call:test.local --video --legacy");
      if (!r.ok && String(r.error || "").includes("still starting")) {
        await sleep(8000);
        r = await alice.c.cmd("CALL !call:test.local --video --legacy");
      }
      check(
        "alice calls (video)",
        r.ok && r.state === "ringing" && r.rtc === false && r.transport === "legacy",
        JSON.stringify(r),
      );
      const callId = r.callId;
      const incoming = await waitFor(
        async () => {
          const c = await bob.c.cmd("CALLS");
          return c.ok
            ? c.calls.find((x) => x.callId === callId && x.state === "incoming")
            : null;
        },
        10000,
        "bob to see the incoming call",
      );
      check("bob sees incoming video call", !!incoming, JSON.stringify(incoming));
      // The invite's `version` must be the STRING "1" (MSC2746):
      // commsd used to send the NUMBER 1, and Element X's Rust
      // SDK (ruma) rejects any integer other than 0 with
      // "invalid VoIP version ID: UInt value is not 0", so the
      // invite showed as "Unsupported event" (2026-12-04). The
      // M10 mock never validates the version type, so only this
      // assertion on the received event catches it.
      check(
        'call invite carries version "1" as a string (MSC2746)',
        incoming?.versions?.invite === "1",
        `version=${JSON.stringify(incoming?.versions?.invite)}`,
      );
      r = await bob.c.cmd(`ANSWER ${callId}`);
      check("bob answers", r.ok && r.state === "connected", JSON.stringify(r));
      const aliceConnected = await waitFor(
        async () => {
          const c = await alice.c.cmd("CALLS");
          return c.ok
            ? c.calls.find((x) => x.callId === callId && x.state === "connected")
            : null;
        },
        10000,
        "alice to see connected",
      );
      check("alice sees connected", !!aliceConnected, JSON.stringify(aliceConnected));
      check(
        'call answer carries version "1" as a string (MSC2746)',
        aliceConnected?.versions?.answer === "1",
        `version=${JSON.stringify(aliceConnected?.versions?.answer)}`,
      );

      if (bridge === "chromium") {
        // Real media: both bridges must report frames flowing — unless
        // this environment blocks UDP (the sandbox does), in which
        // case ICE can never connect here and the media gate is the
        // in-guest m10-check. The bridge still proves SDP + candidate
        // exchange; only the frames assertion is skipped.
        const noUdp = await udpBlocked();
        if (noUdp) {
          console.log(
            "SKIP media frames assertion — this environment blocks UDP sends (sandbox); media is proven in-guest by m10-check",
          );
          const a = await alice.c.cmd("CALLS");
          const ac = a.ok ? a.calls.find((x) => x.callId === callId) : null;
          check(
            "chromium bridge drives SDP + candidates (signaling connected)",
            ac?.state === "connected",
            `state=${ac?.state} media=${ac?.media}`,
          );
          // The candidate exchange itself IS provable without UDP:
          // both bridges must see the peer's candidates and form
          // pairs (ICE "checking"), or the answerer's PC never got
          // them — the exact bug that left ICE at "new" in-guest.
          // Frames still need UDP, so they stay in-guest-only.
          const ice = await waitFor(
            async () => {
              const aa = await alice.c.cmd("CALLS");
              const bb = await bob.c.cmd("CALLS");
              const a2 = aa.ok ? aa.calls.find((x) => x.callId === callId) : null;
              const b2 = bb.ok ? bb.calls.find((x) => x.callId === callId) : null;
              const ok2 =
                a2?.ice?.remoteCandidates > 0 &&
                a2?.ice?.pairs > 0 &&
                b2?.ice?.remoteCandidates > 0 &&
                b2?.ice?.pairs > 0;
              return ok2 ? { a2, b2 } : null;
            },
            // 30 s, not 15: under a 2-core constraint the answerer's
            // drain + Chrome's candidate processing lag past 15 s
            // (reproduced with taskset -c 0,1). This branch only
            // runs where UDP is blocked (the sandbox); CI takes the
            // frames branch below.
            30000,
            "both bridges to see remote candidates + pairs",
          );
          check(
            "ICE pairs form both ways (candidates exchanged, incl. answerer's queued batch)",
            !!ice,
            ice
              ? `alice remote=${ice.a2.ice.remoteCandidates} pairs=${ice.a2.ice.pairs}; bob remote=${ice.b2.ice.remoteCandidates} pairs=${ice.b2.ice.pairs}`
              : "a side still shows 0 remote candidates / 0 pairs",
          );
        } else {
          const media = await waitFor(
            async () => {
              const a = await alice.c.cmd("CALLS");
              const b = await bob.c.cmd("CALLS");
              const ac = a.ok ? a.calls.find((x) => x.callId === callId) : null;
              const bc = b.ok ? b.calls.find((x) => x.callId === callId) : null;
              return ac?.media === "connected" && bc?.media === "connected"
                ? { ac, bc }
                : null;
            },
            // 180 s, not 60: a cold Chromium (first launch on the box,
            // right after an image build) needs the headroom — the
            // 2026-11-10 KVM run tripped the 30 s limit under load
            // while both bridges were still gathering — and CI's
            // 2-vCPU runner tripped the 60 s limit the same way
            // (PR #101 round 1: the frames wait timed out at 60 s
            // while media was still setting up). The box proves the
            // same code flows frames in ~20 s; this is a harness
            // timeout for slow hosts, not a product change. A call
            // that is genuinely stuck still times out — just later.
            180000,
            "both bridges to report media connected (frames flowing)",
          );
          check(
            "media flows both ways (framesReceived > 0)",
            !!media,
            media ? `alice=${media.ac.media} bob=${media.bc.media}` : "never connected",
          );
        }
      } else {
        const a = await alice.c.cmd("CALLS");
        const ac = a.ok ? a.calls.find((x) => x.callId === callId) : null;
        check(
          "null bridge reports media none (not faked)",
          ac?.media === "none",
          `media=${ac?.media}`,
        );
      }

      r = await alice.c.cmd(`HANGUP ${callId}`);
      check("alice hangs up", r.ok && r.state === "ended", JSON.stringify(r));
      const bobEnded = await waitFor(
        async () => {
          const c = await bob.c.cmd("CALLS");
          return c.ok
            ? c.calls.find((x) => x.callId === callId && x.state === "ended")
            : null;
        },
        10000,
        "bob to see ended",
      );
      check("bob sees ended", !!bobEnded, JSON.stringify(bobEnded));
      check(
        'call hangup carries version "1" as a string (MSC2746)',
        bobEnded?.versions?.hangup === "1",
        `versions=${JSON.stringify(bobEnded?.versions)}`,
      );
      // Candidates only flow with the real Chromium bridge — the
      // null bridge's takeCandidates() returns [], so no
      // m.call.candidates event exists in this run. Assert the
      // type only when one was received (in-guest, with Chromium,
      // candidates do flow and this fires).
      if (bobEnded?.versions?.candidates !== undefined) {
        check(
          'call candidates carry version "1" as a string (MSC2746)',
          bobEnded.versions.candidates === "1",
          `versions=${JSON.stringify(bobEnded.versions)}`,
        );
      }
      {
        const a = await alice.c.cmd("CALLS");
        const ac = a.ok ? a.calls.find((x) => x.callId === callId) : null;
        if (ac?.versions?.candidates !== undefined) {
          check(
            'alice received candidates with version "1" as a string (MSC2746)',
            ac.versions.candidates === "1",
            `versions=${JSON.stringify(ac.versions)}`,
          );
        }
      }

      // -- call by user id (the app's call screen sends a user id) -----
      // The DM lookup must find the 2-member DM room — and the invite
      // must ring even when that room is the ENCRYPTED one (the
      // Decrypted listener routes the decrypted invite to the call
      // state machine; without it, encrypted-room invites are dropped
      // as ciphertext at Timeline time).
      r = await alice.c.cmd("CALL @bob:test.local --audio --legacy");
      check(
        "alice calls by user id (audio)",
        r.ok &&
          r.state === "ringing" &&
          (r.roomId === "!dm-plain:test.local" || r.roomId === "!dm-enc:test.local"),
        JSON.stringify(r),
      );
      const callId2 = r.callId;
      const incoming2 = await waitFor(
        async () => {
          const c = await bob.c.cmd("CALLS");
          return c.ok
            ? c.calls.find((x) => x.callId === callId2 && x.state === "incoming")
            : null;
        },
        15000,
        "bob to see the user-targeted incoming call",
      );
      check(
        "bob sees incoming audio call (user-targeted)",
        !!incoming2,
        JSON.stringify(incoming2),
      );
      r = await bob.c.cmd(`ANSWER ${callId2}`);
      check(
        "bob answers the audio call",
        r.ok && r.state === "connected",
        JSON.stringify(r),
      );
      r = await alice.c.cmd(`HANGUP ${callId2}`);
      check(
        "alice hangs up the audio call",
        r.ok && r.state === "ended",
        JSON.stringify(r),
      );

      // -- call in the ENCRYPTED room ---------------------------------------
      // The invite is Megolm-encrypted; bob's Timeline sees ciphertext
      // (ignored) and the Decrypted listener must route the decrypted
      // invite to the call state machine — without it this never rings.
      r = await alice.c.cmd("CALL !dm-enc:test.local --video --legacy");
      check(
        "alice calls in the encrypted room",
        r.ok && r.state === "ringing",
        JSON.stringify(r),
      );
      const callId3 = r.callId;
      const incoming3 = await waitFor(
        async () => {
          const c = await bob.c.cmd("CALLS");
          return c.ok
            ? c.calls.find((x) => x.callId === callId3 && x.state === "incoming")
            : null;
        },
        15000,
        "bob to see the encrypted-room incoming call",
      );
      check(
        "bob sees incoming call from the encrypted room",
        !!incoming3,
        JSON.stringify(incoming3),
      );
      r = await bob.c.cmd(`ANSWER ${callId3}`);
      check(
        "bob answers the encrypted-room call",
        r.ok && r.state === "connected",
        JSON.stringify(r),
      );
      r = await alice.c.cmd(`HANGUP ${callId3}`);
      check(
        "alice hangs up the encrypted-room call",
        r.ok && r.state === "ended",
        JSON.stringify(r),
      );

      // -- Calls finish: pins/blocked/presence/directory/mute --------
      // Pins + blocked persist in <data>/calls-state.json (0600);
      // a blocked peer cannot be called and their incoming legacy
      // invite is auto-rejected (never rings, logged call-blocked);
      // presence/directory ride the mock's new routes; mute/camera
      // route to the live call's engine (Chromium) or fail honestly
      // (NullBridge — record must NOT flip); HISTORYCLEAR drops
      // ended records and keeps the live one.
      r = await alice.c.cmd("PINS");
      check("PINS starts empty", r.ok && r.pins.length === 0, JSON.stringify(r));
      r = await alice.c.cmd("PIN @bob:test.local");
      check(
        "PIN bob",
        r.ok && r.pins.length === 1 && r.pins[0] === "@bob:test.local",
        JSON.stringify(r),
      );
      r = await alice.c.cmd("PIN @bob:test.local");
      check("PIN is idempotent", r.ok && r.pins.length === 1, JSON.stringify(r));
      r = await alice.c.cmd("PIN not-a-user");
      check("PIN rejects a bad user id", r.ok === false, JSON.stringify(r));
      r = await alice.c.cmd("PIN @carol:test.local");
      check("PIN carol", r.ok && r.pins.length === 2, JSON.stringify(r));
      r = await alice.c.cmd("UNPIN @carol:test.local");
      check(
        "UNPIN carol",
        r.ok && r.pins.length === 1 && r.pins[0] === "@bob:test.local",
        JSON.stringify(r),
      );
      {
        const statePath = path.join(TMP, "alice", "calls-state.json");
        const st = await fs.stat(statePath);
        const onDisk = JSON.parse(await fs.readFile(statePath, "utf8"));
        check(
          "calls-state.json persists pins at 0600",
          (st.mode & 0o777) === 0o600 &&
            onDisk.pins.includes("@bob:test.local") &&
            Array.isArray(onDisk.blocked),
          `mode=${(st.mode & 0o777).toString(8)} disk=${JSON.stringify(onDisk)}`,
        );
      }
      r = await alice.c.cmd("PRESENCE @bob:test.local @nobody:test.local");
      check(
        "PRESENCE: bob online, unknown user honestly unknown",
        r.ok &&
          r.presence.length === 2 &&
          r.presence[0].userId === "@bob:test.local" &&
          r.presence[0].presence === "online" &&
          r.presence[1].presence === "unknown",
        JSON.stringify(r),
      );
      r = await alice.c.cmd("PRESENCE");
      check("PRESENCE with no user is a usage error", r.ok === false, JSON.stringify(r));
      r = await alice.c.cmd("DIRECTORY bob");
      check(
        "DIRECTORY finds bob with display name + avatar field",
        r.ok &&
          r.results.some(
            (u) =>
              u.userId === "@bob:test.local" &&
              u.displayName === "Bob" &&
              "avatarUrl" in u,
          ),
        JSON.stringify(r),
      );
      r = await alice.c.cmd("DIRECTORY");
      check("DIRECTORY with no term is a usage error", r.ok === false, JSON.stringify(r));

      r = await alice.c.cmd("BLOCK @bob:test.local");
      check(
        "BLOCK bob",
        r.ok && r.blocked.length === 1 && r.blocked[0] === "@bob:test.local",
        JSON.stringify(r),
      );
      r = await alice.c.cmd("CALL @bob:test.local --audio --legacy");
      check(
        "outgoing CALL to a blocked peer fails",
        r.ok === false && String(r.error || "").includes("blocked"),
        JSON.stringify(r),
      );
      r = await alice.c.cmd("CALL !call:test.local --audio --legacy");
      check(
        "outgoing CALL into a blocked peer's room fails",
        r.ok === false && String(r.error || "").includes("blocked"),
        JSON.stringify(r),
      );
      r = await alice.c.cmd("RTCCALL @bob:test.local --audio");
      check(
        "outgoing RTCCALL to a blocked peer fails",
        r.ok === false && String(r.error || "").includes("blocked"),
        JSON.stringify(r),
      );
      // Incoming from the blocked peer: auto-rejected, never rings.
      r = await bob.c.cmd("CALL !call:test.local --audio --legacy");
      check(
        "bob calls alice (blocked there)",
        r.ok && r.state === "ringing",
        JSON.stringify(r),
      );
      const blockedCallId = r.callId;
      const bobRejected = await waitFor(
        async () => {
          const c = await bob.c.cmd("CALLS");
          return c.ok
            ? c.calls.find((x) => x.callId === blockedCallId && x.state === "ended")
            : null;
        },
        15000,
        "bob's blocked call to be auto-rejected",
      );
      check("blocked incoming call is auto-rejected (bob sees ended)", !!bobRejected);
      {
        const c = await alice.c.cmd("CALLS");
        check(
          "blocked call never rings on alice (no record)",
          c.ok && !c.calls.some((x) => x.callId === blockedCallId),
          JSON.stringify(c.calls.map((x) => x.callId)),
        );
        check(
          "blocked call is logged call-blocked",
          alice.logBuf.text.includes('"kind":"call-blocked"'),
        );
      }
      r = await alice.c.cmd("UNBLOCK @bob:test.local");
      check("UNBLOCK bob", r.ok && r.blocked.length === 0, JSON.stringify(r));
      r = await alice.c.cmd("BLOCKED");
      check(
        "BLOCKED is empty after unblock",
        r.ok && r.blocked.length === 0,
        JSON.stringify(r),
      );

      // Mute/camera on a live legacy call + HISTORYCLEAR keeps live.
      r = await alice.c.cmd("CALL !call:test.local --video --legacy");
      check(
        "alice calls bob for mute/camera",
        r.ok && r.state === "ringing",
        JSON.stringify(r),
      );
      const muteCallId = r.callId;
      check(
        "fresh call record is unmuted, camera on",
        r.muted === false && r.cameraOff === false,
        JSON.stringify(r),
      );
      const muteIncoming = await waitFor(
        async () => {
          const c = await bob.c.cmd("CALLS");
          return c.ok
            ? c.calls.find((x) => x.callId === muteCallId && x.state === "incoming")
            : null;
        },
        10000,
        "bob to see the mute/camera incoming call",
      );
      check("bob sees the mute/camera call", !!muteIncoming);
      r = await bob.c.cmd(`ANSWER ${muteCallId}`);
      check(
        "bob answers the mute/camera call",
        r.ok && r.state === "connected",
        JSON.stringify(r),
      );
      r = await alice.c.cmd("HISTORYCLEAR");
      check(
        "HISTORYCLEAR clears ended, keeps the live call",
        r.ok &&
          r.cleared >= 1 &&
          r.calls.some((x) => x.callId === muteCallId) &&
          !r.calls.some((x) => x.state === "ended"),
        JSON.stringify(r),
      );
      r = await alice.c.cmd("CALLMUTE on");
      if (bridge === "chromium") {
        check(
          "CALLMUTE on mutes via the bridge (record flips)",
          r.ok && r.callId === muteCallId && r.muted === true,
          JSON.stringify(r),
        );
        r = await alice.c.cmd("CALLCAM off");
        check(
          "CALLCAM off turns the camera off via the bridge",
          r.ok && r.cameraOff === true && r.muted === true,
          JSON.stringify(r),
        );
        r = await alice.c.cmd("CALLMUTE off");
        check("CALLMUTE off unmutes", r.ok && r.muted === false, JSON.stringify(r));
        r = await alice.c.cmd("CALLCAM on");
        check(
          "CALLCAM on restores the camera",
          r.ok && r.cameraOff === false,
          JSON.stringify(r),
        );
      } else {
        check(
          "CALLMUTE on a NullBridge box fails honestly",
          r.ok === false && String(r.error || "").includes("media engine unavailable"),
          JSON.stringify(r),
        );
        const c = await alice.c.cmd("CALLS");
        const live = c.ok ? c.calls.find((x) => x.callId === muteCallId) : null;
        check(
          "failed mute does not flip the record (muted stays false in CALLS)",
          !!live && live.muted === false && live.cameraOff === false,
          JSON.stringify(live),
        );
        r = await alice.c.cmd("CALLCAM off");
        check(
          "CALLCAM on a NullBridge box fails honestly",
          r.ok === false && String(r.error || "").includes("media engine unavailable"),
          JSON.stringify(r),
        );
      }
      r = await alice.c.cmd("CALLMUTE bogus");
      check(
        "CALLMUTE with a bad value is a usage error",
        r.ok === false,
        JSON.stringify(r),
      );
      r = await alice.c.cmd(`HANGUP ${muteCallId}`);
      check(
        "alice hangs up the mute/camera call",
        r.ok && r.state === "ended",
        JSON.stringify(r),
      );
      r = await alice.c.cmd("CALLMUTE on");
      check(
        "CALLMUTE with no live call fails",
        r.ok === false && String(r.error || "").includes("no active call"),
        JSON.stringify(r),
      );
      r = await alice.c.cmd("HISTORYCLEAR");
      check(
        "HISTORYCLEAR after hangup clears the ended record",
        r.ok && r.cleared >= 1 && !r.calls.some((x) => x.callId === muteCallId),
        JSON.stringify(r),
      );

      // -- MatrixRTC (P5): full lifecycle against the mock backend ----
      // The mock homeserver now serves the MSC4143 transports
      // endpoint (advertising the mock lk-jwt-service), the OpenID
      // endpoint, and the PUT state-event route for
      // org.matrix.msc3401.call.member, and mock-rtc.js stands in
      // for the lk-jwt-service — so the whole signaling lifecycle
      // runs here: membership wire format, get_token shape,
      // RTCCALL -> peer membership -> connected (signaling-level;
      // media stays "none" under the NullBridge, never faked),
      // RTCLEAVE clearing the membership, and the return direction
      // ringing on an incoming membership. The verb surface +
      // routing guards above it still run first, unchanged.
      r = await alice.c.cmd("RTCCALL");
      check(
        "RTCCALL with no target is a usage error",
        r.ok === false && String(r.error || "").includes("usage: RTCCALL"),
        JSON.stringify(r),
      );
      r = await bob.c.cmd("RTCJOIN sevyn-no-such-call");
      check(
        "RTCJOIN on an unknown call fails",
        r.ok === false && String(r.error || "").includes("no such call"),
        JSON.stringify(r),
      );
      r = await bob.c.cmd("RTCLEAVE sevyn-no-such-call");
      check(
        "RTCLEAVE on an unknown call fails",
        r.ok === false && String(r.error || "").includes("no such call"),
        JSON.stringify(r),
      );
      // RTCJOIN/RTCLEAVE must refuse a legacy call — the routing
      // guards, not a silent no-op.
      r = await alice.c.cmd("CALL !call:test.local --audio --legacy");
      check(
        "legacy call up for the RTC guard checks",
        r.ok && r.state === "ringing" && r.rtc === false,
        JSON.stringify(r),
      );
      const callId4 = r.callId;
      const incoming4 = await waitFor(
        async () => {
          const c = await bob.c.cmd("CALLS");
          return c.ok
            ? c.calls.find((x) => x.callId === callId4 && x.state === "incoming")
            : null;
        },
        10000,
        "bob to see the guard-check incoming call",
      );
      check(
        "bob sees the guard-check incoming call",
        !!incoming4,
        JSON.stringify(incoming4),
      );
      r = await bob.c.cmd(`RTCJOIN ${callId4}`);
      check(
        "RTCJOIN on a legacy call fails (not an RTC call)",
        r.ok === false && String(r.error || "").includes("not an RTC call"),
        JSON.stringify(r),
      );
      r = await bob.c.cmd(`RTCLEAVE ${callId4}`);
      check(
        "RTCLEAVE on a legacy call fails (not an RTC call)",
        r.ok === false && String(r.error || "").includes("not an RTC call"),
        JSON.stringify(r),
      );
      r = await bob.c.cmd(`ANSWER ${callId4}`);
      check(
        "ANSWER still routes the legacy call (not hijacked by RTC)",
        r.ok && r.state === "connected",
        JSON.stringify(r),
      );
      r = await alice.c.cmd(`HANGUP ${callId4}`);
      check(
        "HANGUP still routes the legacy call",
        r.ok && r.state === "ended",
        JSON.stringify(r),
      );

      // Test introspection helpers for the two mocks.
      async function matrixState() {
        const res = await fetch(`http://127.0.0.1:${MATRIX_PORT}/__state`);
        return res.json();
      }
      async function rtcState() {
        const res = await fetch(`http://127.0.0.1:${RTC_PORT}/__state`);
        return res.json();
      }
      async function rtcControl(body) {
        const res = await fetch(`http://127.0.0.1:${RTC_PORT}/__control`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return res.json();
      }
      // The membership state key embeds the daemon's device id,
      // which login generates — read it from STATUS.
      const aliceStatus = await alice.c.cmd("STATUS");
      const bobStatus = await bob.c.cmd("STATUS");
      const aliceDeviceId = aliceStatus.deviceId;
      const bobDeviceId = bobStatus.deviceId;
      check(
        "alice + bob report device ids (membership state keys need them)",
        typeof aliceDeviceId === "string" &&
          aliceDeviceId.length > 0 &&
          typeof bobDeviceId === "string" &&
          bobDeviceId.length > 0,
        `alice=${aliceDeviceId} bob=${bobDeviceId}`,
      );
      const RTC_ROOM = "!call:test.local";
      const aliceStateKey = `_@alice:test.local_${aliceDeviceId}_m.call`;
      const bobStateKey = `_@bob:test.local_${bobDeviceId}_m.call`;
      const membershipsFor = (events, stateKey) =>
        (events || []).filter(
          (e) => e.type === "org.matrix.msc3401.call.member" && e.stateKey === stateKey,
        );
      const keysOf = (o) =>
        Object.keys(o || {})
          .sort()
          .join(",");
      // Chromium run: the bridge dials the LiveKit URL the mock
      // hands out, so the mock must serve the real server URL + a
      // real JWT for these legs (mode "real"). The token_500 leg
      // below restores "ok", which the native fail-closed section
      // needs (it asserts on the unreachable mock URL).
      if (CHROME) await rtcControl({ mode: "real" });
      // An RTC join engages the media engine: with the Chromium
      // bridge + a real SFU the joined call reads "connecting"
      // (or "connected" once frames flow), never "none". The null
      // run stays "none" — its NullBridge never dials. A peer
      // that has not joined yet still reads "none" in both runs
      // (its bridge has no live LiveKit room).
      const rtcJoinMediaOk = (m) =>
        bridge === "chromium" ? m === "connecting" || m === "connected" : m === "none";

      r = await alice.c.cmd("RTCCALL !call:test.local --video");
      check(
        "alice RTCCALLs (video, MatrixRTC)",
        r.ok &&
          r.state === "ringing" &&
          r.rtc === true &&
          r.transport === "matrixrtc" &&
          rtcJoinMediaOk(r.media),
        JSON.stringify(r),
      );
      const rtcCallId = r.callId;
      // Membership wire format: the mock recorded exactly what
      // the daemon sent — type, leading-underscore state key, and
      // the join content matching the real Synapse event.
      {
        const m = await matrixState();
        const mine = membershipsFor(m.stateEvents, aliceStateKey);
        check(
          "mock recorded alice's RTC membership state event",
          mine.length === 1 && mine[0].roomId === RTC_ROOM,
          JSON.stringify(mine),
        );
        const join = mine[0]?.content;
        check(
          "membership wire format matches the real event",
          !!join &&
            join.application === "m.call" &&
            join.call_id === "" &&
            join.scope === "m.room" &&
            join.device_id === aliceDeviceId &&
            join.membershipID === `@alice:test.local:${aliceDeviceId}` &&
            join.expires === 14400000 &&
            join["m.call.intent"] === "video" &&
            join.focus_active?.type === "livekit" &&
            join.focus_active?.focus_selection === "multi_sfu" &&
            Array.isArray(join.foci_preferred) &&
            join.foci_preferred.length === 1 &&
            join.foci_preferred[0].type === "livekit" &&
            join.foci_preferred[0].livekit_alias === RTC_ROOM &&
            join.foci_preferred[0].livekit_service_url === RTC_URL &&
            !("created_ts" in join),
          JSON.stringify(join),
        );
        check(
          "the transports endpoint was consulted (not just the fallback)",
          m.transportsHits >= 1,
          `hits=${m.transportsHits}`,
        );
        check(
          "the OpenID endpoint was consulted for the token",
          m.openidHits >= 1,
          `hits=${m.openidHits}`,
        );
      }
      // get_token request shape: exactly the expected fields, no
      // extras (the mock 400s on unknown fields, so a successful
      // RTCCALL already proves the shape — this asserts it
      // explicitly against the recorded body).
      {
        const t = await rtcState();
        check(
          "mock lk-jwt-service saw the get_token call",
          t.calls >= 1 && t.lastError === null,
          `calls=${t.calls} lastError=${t.lastError}`,
        );
        const tok = t.lastBody;
        check(
          "get_token request has exactly the expected fields (no extras)",
          !!tok &&
            keysOf(tok) === "member,openid_token,room_id,slot_id" &&
            tok.room_id === RTC_ROOM &&
            tok.slot_id === "m.call#ROOM" &&
            keysOf(tok.openid_token) ===
              "access_token,expires_in,matrix_server_name,token_type" &&
            tok.openid_token.access_token === "mock-openid-token" &&
            tok.openid_token.token_type === "Bearer" &&
            tok.openid_token.matrix_server_name === "mock.matrix" &&
            tok.openid_token.expires_in === 3600 &&
            keysOf(tok.member) === "claimed_device_id,claimed_user_id,id" &&
            tok.member.id === `@alice:test.local:${aliceDeviceId}` &&
            tok.member.claimed_user_id === "@alice:test.local" &&
            tok.member.claimed_device_id === aliceDeviceId,
          JSON.stringify(tok),
        );
      }
      const bobIncoming = await waitFor(
        async () => {
          const c = await bob.c.cmd("CALLS");
          return c.ok
            ? c.calls.find(
                (x) => x.rtc === true && x.state === "incoming" && x.roomId === RTC_ROOM,
              )
            : null;
        },
        10000,
        "bob to see the incoming RTC call",
      );
      check(
        "bob sees the incoming RTC call (peer membership rings)",
        !!bobIncoming &&
          bobIncoming.peer === "@alice:test.local" &&
          bobIncoming.transport === "matrixrtc" &&
          bobIncoming.media === "none",
        JSON.stringify(bobIncoming),
      );
      const bobRtcCallId = bobIncoming?.callId;
      r = await bob.c.cmd(`RTCJOIN ${bobRtcCallId}`);
      check(
        "bob RTCJOINs (MatrixRTC)",
        r.ok && r.state === "connected" && r.rtc === true && rtcJoinMediaOk(r.media),
        JSON.stringify(r),
      );
      const aliceRtcConnected = await waitFor(
        async () => {
          const c = await alice.c.cmd("CALLS");
          return c.ok
            ? c.calls.find((x) => x.callId === rtcCallId && x.state === "connected")
            : null;
        },
        10000,
        "alice to see the RTC call connected",
      );
      check(
        "alice sees the RTC call connected (peer membership joined)",
        !!aliceRtcConnected,
        JSON.stringify(aliceRtcConnected),
      );
      // Bob's join sent his own membership + fetched his own JWT.
      {
        const m = await matrixState();
        const his = membershipsFor(m.stateEvents, bobStateKey);
        check(
          "mock recorded bob's RTC membership too",
          his.length === 1 && his[0].content["m.call.intent"] === "video",
          JSON.stringify(his),
        );
        const t = await rtcState();
        check(
          "bob's RTCJOIN fetched its own LiveKit JWT",
          t.calls >= 2,
          `calls=${t.calls}`,
        );
      }
      r = await alice.c.cmd(`RTCLEAVE ${rtcCallId}`);
      check("alice RTCLEAVEs", r.ok && r.state === "ended", JSON.stringify(r));
      {
        // rtcLeave marks the call ended and sends the clearing
        // membership in the background (best-effort), so the verb
        // can return before the PUT lands — poll the mock's record
        // until the empty-content event shows up.
        const aliceLeave = await waitFor(
          async () => {
            const m = await matrixState();
            const mine = membershipsFor(m.stateEvents, aliceStateKey);
            const last = mine[mine.length - 1];
            return mine.length >= 2 && last && Object.keys(last.content).length === 0
              ? last
              : null;
          },
          10000,
          "the mock to record alice's empty-content leave",
        );
        check(
          "RTCLEAVE clears the membership (empty-content state event)",
          !!aliceLeave,
          JSON.stringify(aliceLeave),
        );
      }
      const bobRtcEnded = await waitFor(
        async () => {
          const c = await bob.c.cmd("CALLS");
          return c.ok
            ? c.calls.find((x) => x.callId === bobRtcCallId && x.state === "ended")
            : null;
        },
        10000,
        "bob to see the RTC call end",
      );
      check(
        "bob sees the RTC call end when alice leaves",
        !!bobRtcEnded,
        JSON.stringify(bobRtcEnded),
      );

      // -- return direction: incoming membership ringing --------------
      // Bob calls back (audio, so the intent is m.ring); alice's
      // daemon must ring on the membership alone, and ANSWER must
      // route the RTC call to RTCJOIN.
      r = await bob.c.cmd("RTCCALL !call:test.local --audio");
      check(
        "bob RTCCALLs back (audio, MatrixRTC)",
        r.ok && r.state === "ringing" && r.rtc === true && r.transport === "matrixrtc",
        JSON.stringify(r),
      );
      const rtcCallId2 = r.callId;
      const aliceIncoming2 = await waitFor(
        async () => {
          const c = await alice.c.cmd("CALLS");
          return c.ok
            ? c.calls.find(
                (x) => x.rtc === true && x.state === "incoming" && x.roomId === RTC_ROOM,
              )
            : null;
        },
        10000,
        "alice to see the incoming RTC call",
      );
      check(
        "alice sees the incoming RTC call from bob's membership",
        !!aliceIncoming2 &&
          aliceIncoming2.peer === "@bob:test.local" &&
          aliceIncoming2.video === false,
        JSON.stringify(aliceIncoming2),
      );
      {
        const m = await matrixState();
        const his = membershipsFor(m.stateEvents, bobStateKey);
        const last = his[his.length - 1];
        check(
          "bob's audio membership uses the m.ring intent",
          his.length >= 1 && last?.content["m.call.intent"] === "m.ring",
          JSON.stringify(last?.content),
        );
      }
      r = await alice.c.cmd(`ANSWER ${aliceIncoming2.callId}`);
      check(
        "alice ANSWERS the incoming RTC call (routes to RTCJOIN)",
        r.ok && r.state === "connected" && r.rtc === true && rtcJoinMediaOk(r.media),
        JSON.stringify(r),
      );
      const bobConnected2 = await waitFor(
        async () => {
          const c = await bob.c.cmd("CALLS");
          return c.ok
            ? c.calls.find((x) => x.callId === rtcCallId2 && x.state === "connected")
            : null;
        },
        10000,
        "bob to see the return RTC call connected",
      );
      check(
        "bob sees the return RTC call connected",
        !!bobConnected2,
        JSON.stringify(bobConnected2),
      );
      r = await bob.c.cmd(`RTCLEAVE ${rtcCallId2}`);
      check(
        "bob RTCLEAVEs the return call",
        r.ok && r.state === "ended",
        JSON.stringify(r),
      );
      const aliceEnded2 = await waitFor(
        async () => {
          const c = await alice.c.cmd("CALLS");
          return c.ok
            ? c.calls.find(
                (x) => x.callId === aliceIncoming2.callId && x.state === "ended",
              )
            : null;
        },
        10000,
        "alice to see the return RTC call end",
      );
      check(
        "alice sees the return RTC call end",
        !!aliceEnded2,
        JSON.stringify(aliceEnded2),
      );

      // -- CALL routes RTC-first (2026-12-08) -------------------------
      // The app calls `call`, never `rtccall` — the daemon must
      // route it to MatrixRTC (Element X peers have no legacy
      // stack). The room is shared with the RTCCALL lifecycle
      // above (the mock only knows !call:test.local), but every
      // call there has ended (RTCLEAVE); hang up right after the
      // assertion so no live RTC call lingers into the
      // fail-closed checks below. This sits after the
      // return-direction section on purpose: an RTC call here
      // leaves a membership + leave that a following RTCCALL
      // would race with through the sync long-poll (runs 3/6).
      const rtcFirstMembershipsBefore = membershipsFor(
        (await matrixState()).stateEvents,
        aliceStateKey,
      ).length;
      r = await alice.c.cmd("CALL !call:test.local --video");
      check(
        "CALL routes to MatrixRTC first (rtc, matrixrtc, ringing)",
        r.ok && r.rtc === true && r.transport === "matrixrtc" && r.state === "ringing",
        JSON.stringify(r),
      );
      const rtcFirstCallId = r.callId;
      r = await alice.c.cmd(`HANGUP ${rtcFirstCallId}`);
      check(
        "RTC-first call hangs up cleanly",
        r.ok && r.state === "ended",
        JSON.stringify(r),
      );
      {
        // rtcLeave clears the membership in the background — the
        // verb can return before the PUT lands. Poll until the
        // mock records the empty leave, like the RTCLEAVE check
        // above does.
        const aliceLeave = await waitFor(
          async () => {
            const m = await matrixState();
            const mine = membershipsFor(m.stateEvents, aliceStateKey);
            const last = mine[mine.length - 1];
            return mine.length >= rtcFirstMembershipsBefore + 2 &&
              last &&
              Object.keys(last.content).length === 0
              ? last
              : null;
          },
          10000,
          "the mock to record alice's empty-content leave",
        );
        check(
          "RTC-first hangup clears the membership (empty-content state event)",
          !!aliceLeave,
          JSON.stringify(aliceLeave),
        );
        // The leave has landed in the mock's state, but the
        // daemons learn memberships through the sync long-poll
        // (~2s cycle) — a sync already in flight can still
        // deliver the pre-leave snapshot, so a peer calling back
        // immediately would briefly see [peer, alice]
        // (connected) and then [peer] when the leave arrives
        // (peer left), ending its call before anyone answers —
        // exactly the run-3/run-6 failure. Two sync cycles for
        // every daemon's sync to see the leave. Same idiom as
        // the "let the sync land" sleeps elsewhere in this file.
        await sleep(4000);
      }

      // -- fail-closed: the token service is down ----------------------
      // The old "no RTC backend" check assumed the mock had none;
      // the mock HAS one now, so the fail-closed proof moves to
      // the token service failing: RTCCALL must fail with no live
      // RTC call left behind and no membership sent.
      const aliceMembershipsBefore = membershipsFor(
        (await matrixState()).stateEvents,
        aliceStateKey,
      ).length;
      await rtcControl({ mode: "token_500" });
      r = await alice.c.cmd("RTCCALL !call:test.local --video");
      check(
        "RTCCALL fails when the LiveKit token service fails",
        r.ok === false && typeof r.error === "string" && r.error.length > 0,
        JSON.stringify(r),
      );
      {
        const c = await alice.c.cmd("CALLS");
        const live = c.ok
          ? c.calls.find(
              (x) =>
                x.rtc === true && ["ringing", "incoming", "connected"].includes(x.state),
            )
          : { callId: "(CALLS failed)" };
        check(
          "a failed RTCCALL leaves no live RTC call",
          c.ok && !live,
          JSON.stringify(live),
        );
        const after = membershipsFor(
          (await matrixState()).stateEvents,
          aliceStateKey,
        ).length;
        check(
          "a failed RTCCALL sends no membership",
          after === aliceMembershipsBefore,
          `before=${aliceMembershipsBefore} after=${after}`,
        );
      }
      // CALL with the token service down falls back to the legacy
      // invite instead of failing the call (RTC-first routing,
      // 2026-12-08): the RTC setup throws before any call object
      // or membership exists, and the legacy path rings. Hang up
      // right after — the token_500 mode stays on until the
      // restore below, so this must not need RTC to succeed.
      r = await alice.c.cmd("CALL !call:test.local --video");
      check(
        "CALL falls back to legacy when RTC setup fails",
        r.ok && r.rtc === false && r.transport === "legacy" && r.state === "ringing",
        JSON.stringify(r),
      );
      check(
        "fallback call carries rtcError naming the RTC failure",
        typeof r.rtcError === "string" && r.rtcError.length > 0,
        JSON.stringify(r),
      );
      const rtcFallbackCallId = r.callId;
      r = await alice.c.cmd(`HANGUP ${rtcFallbackCallId}`);
      check(
        "fallback legacy call hangs up cleanly",
        r.ok && r.state === "ended",
        JSON.stringify(r),
      );
      await rtcControl({ mode: "ok", reset: true });
      // CALL --legacy skips MatrixRTC even when it works: the
      // escape hatch for a legacy-only peer.
      r = await alice.c.cmd("CALL !call:test.local --video --legacy");
      check(
        "CALL --legacy skips MatrixRTC (legacy invite)",
        r.ok && r.rtc === false && r.transport === "legacy" && r.state === "ringing",
        JSON.stringify(r),
      );
      const legacyFlagCallId = r.callId;
      r = await alice.c.cmd(`HANGUP ${legacyFlagCallId}`);
      check(
        "legacy-flag call hangs up cleanly",
        r.ok && r.state === "ended",
        JSON.stringify(r),
      );
      // Bare handle resolves to @handle:<account domain> and finds
      // the existing DM room instead of ringing a room named
      // "bob" (2026-12-17: dialing shan_tell_ never resolved).
      r = await alice.c.cmd("CALL bob --audio --legacy");
      check(
        "CALL with a bare handle resolves to the DM room",
        r.ok && r.peer === "@bob:test.local" && r.state === "ringing",
        JSON.stringify(r),
      );
      const bareHandleCallId = r.callId;
      r = await alice.c.cmd(`HANGUP ${bareHandleCallId}`);
      check(
        "bare-handle call hangs up cleanly",
        r.ok && r.state === "ended",
        JSON.stringify(r),
      );
      r = await alice.c.cmd("DM bob");
      check(
        "DM with a bare handle resolves to a room",
        r.ok && typeof r.roomId === "string" && r.roomId.startsWith("!"),
        JSON.stringify(r),
      );
      // -- native media mode (DESIGN.md §6–§7): MEDIA verb + native join -----
      // The mock's LiveKit URL (wss://mock.livekit/ws) resolves
      // nowhere, so a native RTCCALL can never connect here — it
      // must fail closed exactly like the bridge one above, and the
      // failure must prove WHICH path was attempted:
      //   * null bridge: the native join is attempted and fails,
      //     and there is no bridge to fall back to.
      //   * Chromium bridge: the native join fails, the bridge is
      //     tried once as the §7.2 fallback, and that fails too.
      // The real media flow is proven by test-native-media.mjs
      // (real server, real frames); this section proves the
      // commsd wiring: the MEDIA verb, the mode switch, the
      // fallback, and the fail-closed behaviour.
      r = await alice.c.cmd("MEDIA");
      check(
        "MEDIA reports the default mode (chromium)",
        r.ok && r.media === "chromium",
        JSON.stringify(r),
      );
      r = await alice.c.cmd("MEDIA native");
      check(
        "MEDIA native switches the mode live",
        r.ok && r.media === "native",
        JSON.stringify(r),
      );
      r = await alice.c.cmd("STATUS");
      check(
        "STATUS reports media: native",
        r.ok && r.media === "native",
        `media=${r.media}`,
      );
      const nativeMembershipsBefore = membershipsFor(
        (await matrixState()).stateEvents,
        aliceStateKey,
      ).length;
      r = await alice.c.cmd("RTCCALL !call:test.local --video");
      check(
        "native RTCCALL fails closed (mock LiveKit URL is unreachable)",
        r.ok === false &&
          typeof r.error === "string" &&
          r.error.includes("LiveKit join failed"),
        JSON.stringify(r),
      );
      if (bridge === "chromium") {
        check(
          "native join failure falls back to the bridge once (§7.2)",
          r.ok === false &&
            r.error.includes("native join failed") &&
            r.error.includes("bridge fallback failed") &&
            !r.error.includes("no media engine"),
          JSON.stringify(r),
        );
      } else {
        // Null bridge: the fallback is the signals-only no-op,
        // which reports ok:false ("no media engine") — it must
        // NOT count as a join. The call fails closed with the
        // combined error, not a silent ringing call with no media.
        check(
          "native join failure has no media engine to fall back to (null bridge)",
          r.ok === false &&
            r.error.includes("native LiveKit join failed") &&
            r.error.includes("bridge fallback failed") &&
            r.error.includes("no media engine"),
          JSON.stringify(r),
        );
      }
      {
        const c = await alice.c.cmd("CALLS");
        const live = c.ok
          ? c.calls.find(
              (x) =>
                x.rtc === true && ["ringing", "incoming", "connected"].includes(x.state),
            )
          : { callId: "(CALLS failed)" };
        check(
          "a failed native RTCCALL leaves no live RTC call",
          c.ok && !live,
          JSON.stringify(live),
        );
        const after = membershipsFor((await matrixState()).stateEvents, aliceStateKey);
        const last = after[after.length - 1];
        check(
          "a failed native RTCCALL retracts its membership (join + empty leave)",
          after.length === nativeMembershipsBefore + 2 &&
            last &&
            Object.keys(last.content || {}).length === 0,
          `before=${nativeMembershipsBefore} after=${after.length} last=${JSON.stringify(last?.content)}`,
        );
      }
      r = await alice.c.cmd("MEDIA chromium");
      check(
        "MEDIA chromium restores the default mode",
        r.ok && r.media === "chromium",
        JSON.stringify(r),
      );
      r = await alice.c.cmd("STATUS");
      check(
        "STATUS reports media: chromium again",
        r.ok && r.media === "chromium",
        `media=${r.media}`,
      );
      // bridgeState ("ready" | "starting" | "failed"): "ready" on
      // the null bridge (no warmup); the chromium bridge is warm
      // by now, but the assertion stays loose — the field's
      // contract is the value set, not the warm timing.
      check(
        "STATUS reports bridgeState",
        r.ok &&
          (bridge === "chromium"
            ? ["ready", "starting", "failed"].includes(r.bridgeState)
            : r.bridgeState === "ready"),
        `bridgeState=${r.bridgeState}`,
      );
      // -- RCS skeleton ---------------------------------------------------------
      r = await alice.c.cmd("RCS STATUS");
      check(
        "RCS reports staged",
        r.ok && r.staged === true && r.state === "no carrier backend",
        JSON.stringify(r),
      );
      r = await alice.c.cmd("RCS PROBE");
      check(
        "RCS probe: REGISTER + OPTIONS + INVITE + MSRP + BYE vs mock ACS",
        r.ok &&
          r.probe &&
          r.probe.register &&
          r.probe.options &&
          r.probe.invite &&
          r.probe.msrp &&
          r.probe.bye,
        JSON.stringify(r.probe || r),
      );

      // -- P7: durable crypto store --------------------------------------
      // The Olm identity + Megolm sessions persist in the LevelDB
      // crypto store under the daemon's DATA_DIR, so a restart
      // must NOT change the device fingerprint, and an encrypted
      // message received before the restart must still decrypt
      // after it. Both daemons go down for the restart check, so
      // no live peer can re-share a key and rescue a fresh
      // identity — and the SDK disables room key requests anyway
      // (roomKeyRequestsEnabled = false), so the old message below
      // decrypts from the persisted inbound session or not at
      // all. (The mock delivers each to_device message once, so
      // the room key is NOT re-delivered on re-sync either.)
      const aliceStatusBefore = await alice.c.cmd("STATUS");
      const bobStatusBefore = await bob.c.cmd("STATUS");
      const aliceFpBefore = aliceStatusBefore.deviceEd25519;
      const bobFpBefore = bobStatusBefore.deviceEd25519;
      const aliceDeviceBefore = aliceStatusBefore.deviceId;
      check(
        "STATUS exposes the own device Ed25519 fingerprint",
        typeof aliceFpBefore === "string" &&
          aliceFpBefore.length > 0 &&
          typeof bobFpBefore === "string" &&
          bobFpBefore.length > 0 &&
          aliceFpBefore !== bobFpBefore,
        `alice=${aliceFpBefore} bob=${bobFpBefore}`,
      );
      await stopDaemon(alice);
      await stopDaemon(bob);
      bob = await spawnDaemon("bob");
      const bobStatusAfter = await waitFor(
        async () => {
          const s = await bob.c.cmd("STATUS");
          return s.ok && s.loggedIn === true ? s : null;
        },
        15000,
        "bob to auto-start from its account after restart",
      );
      check(
        "bob's device fingerprint is identical after restart",
        bobStatusAfter.deviceEd25519 === bobFpBefore,
        `before=${bobFpBefore} after=${bobStatusAfter.deviceEd25519}`,
      );
      const secretAfterRestart = await waitFor(
        async () => {
          const m = await bob.c.cmd("MESSAGES !dm-enc:test.local 10");
          return m.ok
            ? m.messages.find(
                (x) => x.body === "secret hello" && x.encrypted && x.decrypted,
              )
            : null;
        },
        20000,
        "bob to decrypt the pre-restart encrypted message after restart",
      );
      check(
        "bob still decrypts the pre-restart encrypted message (Megolm session persisted)",
        !!secretAfterRestart,
        JSON.stringify(secretAfterRestart),
      );
      alice = await spawnDaemon("alice");
      const aliceStatusAfter = await waitFor(
        async () => {
          const s = await alice.c.cmd("STATUS");
          return s.ok && s.loggedIn === true ? s : null;
        },
        15000,
        "alice to auto-start from its account after restart",
      );
      check(
        "alice's device fingerprint is identical after restart",
        aliceStatusAfter.deviceEd25519 === aliceFpBefore,
        `before=${aliceFpBefore} after=${aliceStatusAfter.deviceEd25519}`,
      );
      await sleep(2000); // let alice's initial sync land before the logout phase

      // -- logout / stable-device re-login ------------------------------------
      // LOGOUT forgets the account but KEEPS the device registry +
      // crypto stores, and the next LOGIN passes the known
      // device_id, so re-login is the SAME Matrix device with the
      // SAME identity and history still decrypts. (Pre-2026-12-25
      // every re-login minted a fresh device with an empty store:
      // "Couldn't decrypt — key unavailable" after every update.)
      r = await alice.c.cmd("LOGOUT");
      check(
        "alice logout keeps the device registry + crypto stores",
        r.ok === true && r.keptDeviceRegistry === true && r.keptCryptoStores === true,
        JSON.stringify(r),
      );
      r = await alice.c.cmd("STATUS");
      check("alice logged out after logout", r.ok && r.loggedIn === false);
      r = await alice.c.cmd("RTCCALL !call:test.local --video");
      check(
        "RTCCALL while logged out fails",
        r.ok === false && String(r.error || "").includes("not logged in"),
        JSON.stringify(r),
      );
      r = await alice.c.cmd("LOGIN @alice:test.local testpass");
      check(
        "alice re-login after logout reuses the SAME device",
        r.ok && r.deviceId === aliceDeviceBefore,
        JSON.stringify(r),
      );
      const aliceRelogin = await waitFor(
        async () => {
          const s = await alice.c.cmd("STATUS");
          return s.ok && s.loggedIn === true && s.deviceEd25519 ? s : null;
        },
        15000,
        "re-logged-in alice to report a fingerprint",
      );
      check(
        "re-logged-in alice keeps the same device fingerprint",
        aliceRelogin.deviceEd25519 === aliceFpBefore,
        `old=${aliceFpBefore} new=${aliceRelogin.deviceEd25519}`,
      );
      const secretAfterRelogin = await waitFor(
        async () => {
          const m = await alice.c.cmd("MESSAGES !dm-enc:test.local 10");
          return m.ok
            ? m.messages.find(
                (x) => x.body === "secret hello" && x.encrypted && x.decrypted,
              )
            : null;
        },
        20000,
        "re-logged-in alice to decrypt the pre-logout encrypted message",
      );
      check(
        "re-logged-in alice still decrypts the pre-logout encrypted message",
        !!secretAfterRelogin,
        JSON.stringify(secretAfterRelogin),
      );
      await sleep(2000); // let the re-logged-in sync land

      // -- Phase 2 Step 1: decryption-failure readout -------------------
      // A daemon with a FRESH data dir has no registry, so its
      // login allocates a genuinely new device: the encrypted
      // "secret hello" was sent under a Megolm session that device
      // never held, the SDK disables room key requests and no key
      // backup is configured yet, so no path can rescue it. What
      // Step 1 must prove is that MESSAGES now NAMES the failure
      // instead of collapsing it into the same body:null /
      // decrypted:false as a still-pending decryption.
      const aliceFresh = await spawnDaemon("alice-fresh");
      r = await aliceFresh.c.cmd("LOGIN @alice:test.local testpass");
      check(
        "fresh-data-dir alice login allocates a new device",
        r.ok && !!r.deviceId && r.deviceId !== aliceDeviceBefore,
        JSON.stringify(r),
      );
      const undecryptable = await waitFor(
        async () => {
          const m = await aliceFresh.c.cmd("MESSAGES !dm-enc:test.local 10");
          if (!m.ok) return null;
          const failed = m.messages.filter(
            (x) =>
              x.encrypted &&
              !x.decrypted &&
              typeof x.decryptionFailureReason === "string" &&
              x.decryptionFailureReason.length > 0,
          );
          return failed.length ? failed : null;
        },
        20000,
        "fresh alice to report a decryption failure reason for the encrypted message",
      );
      check(
        "MESSAGES names the decryption failure reason for the undecryptable encrypted message",
        Array.isArray(undecryptable) && undecryptable.length > 0,
        JSON.stringify(undecryptable?.[0]),
      );
      const failedMsg = undecryptable[0];
      check(
        "failed message reports isBeingDecrypted=false (permanent, not pending)",
        failedMsg.isBeingDecrypted === false,
        JSON.stringify(failedMsg),
      );
      check(
        "failed message reports its Megolm session_id + sender_key",
        typeof failedMsg.session_id === "string" &&
          failedMsg.session_id.length > 0 &&
          typeof failedMsg.sender_key === "string" &&
          failedMsg.sender_key.length > 0,
        JSON.stringify(failedMsg),
      );
      check(
        "failed message keeps the old wire shape (body null, decrypted false)",
        failedMsg.body === null && failedMsg.decrypted === false,
        JSON.stringify(failedMsg),
      );
      check(
        "commsd logs the decryption failure (reason + session identifiers, no plaintext)",
        aliceFresh.logBuf.text.includes('"kind":"decryption-failed"') &&
          aliceFresh.logBuf.text.includes(failedMsg.decryptionFailureReason),
        `reason=${failedMsg.decryptionFailureReason}`,
      );
      await stopDaemon(aliceFresh);
      // Happy-path control: bob still holds the session, so the same
      // message decrypts for him — and the new fields ride along
      // with no failure reason.
      const bobMsgs = await bob.c.cmd("MESSAGES !dm-enc:test.local 10");
      const secretForBob = bobMsgs.ok
        ? bobMsgs.messages.find(
            (x) => x.body === "secret hello" && x.encrypted && x.decrypted,
          )
        : null;
      check(
        "a decryptable message reports no failure reason and still exposes session_id/sender_key",
        !!secretForBob &&
          secretForBob.decryptionFailureReason === null &&
          secretForBob.isBeingDecrypted === false &&
          typeof secretForBob.session_id === "string" &&
          secretForBob.session_id.length > 0 &&
          typeof secretForBob.sender_key === "string" &&
          secretForBob.sender_key.length > 0,
        JSON.stringify(secretForBob),
      );

      // -- Sevyn ID sign-in via MAS (P3) --------------------------------------
      // A third daemon, pointed at the mock MAS (OIDC provider) and
      // the mock Matrix homeserver. The mock MAS issues the tokens
      // the mock Matrix pre-seeds for @alice, so the Sevyn ID login
      // lands as Alice and the mock rooms/sync work against it.
      // `let`, not `const`: the SDK-refresh test below restarts
      // this daemon on a corrupted access token and rebinds it.
      let sevynid = await spawnDaemon("sevynid", [
        "--mas-issuer",
        `http://127.0.0.1:${MAS_PORT}`,
        "--mas-client-id",
        MAS_CLIENT_ID,
        "--mas-homeserver",
        `http://127.0.0.1:${MATRIX_PORT}`,
      ]);
      // Fetch helper for the mock MAS control/state endpoints.
      async function masJson(method, pathname, body) {
        const res = await fetch(`http://127.0.0.1:${MAS_PORT}${pathname}`, {
          method,
          headers: { "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return res.json();
      }
      // Follow the authorize URL the way a browser would: the mock
      // MAS 302s to the loopback callback with the code + state.
      async function fetchCallback(authorizeUrl) {
        const res = await fetch(authorizeUrl, { redirect: "manual" });
        const location = res.headers.get("location") || "";
        const u = new URL(location);
        return {
          code: u.searchParams.get("code") || "",
          state: u.searchParams.get("state") || "",
        };
      }
      r = await sevynid.c.cmd("STATUS");
      check("sevynid daemon starts logged out", r.ok && r.loggedIn === false);
      const begin1 = await sevynid.c.cmd("SEVYNID BEGIN");
      check(
        "SEVYNID BEGIN returns a MAS authorize URL",
        begin1.ok &&
          typeof begin1.authorizeUrl === "string" &&
          begin1.authorizeUrl.startsWith(`http://127.0.0.1:${MAS_PORT}/authorize?`) &&
          begin1.authorizeUrl.includes(`client_id=${MAS_CLIENT_ID}`) &&
          begin1.authorizeUrl.includes("code_challenge_method=S256") &&
          begin1.authorizeUrl.includes("redirect_uri=") &&
          begin1.state,
        JSON.stringify(begin1).slice(0, 300),
      );
      // The authorize request must ask for the Matrix C-S API
      // scope (MSC2967): a token with only `openid` is valid at
      // MAS but Synapse refuses it for the C-S API, so /whoami
      // fails with 401 "Token doesn't grant access to the Matrix
      // C-S API" and the exchange fails even though MAS issued the
      // token — the on-device "code was rejected" failure,
      // 2026-12-04. The mock homeserver doesn't enforce scopes,
      // so only this assertion on the authorize URL catches it.
      {
        const scope = new URL(begin1.authorizeUrl).searchParams.get("scope") || "";
        check(
          "SEVYNID BEGIN requests the Matrix C-S API scope",
          scope.includes("urn:matrix:org.matrix.msc2967.client:api:*"),
          scope,
        );
      }
      // The authorize request must also ask for a device scope
      // (MSC2967): the CLIENT generates a device ID and requests
      // `urn:matrix:org.matrix.msc2967.client:device:<id>`; MAS
      // binds the token to that device. Without it MAS allocates
      // no device, /whoami returns 200 with device_id:null, and
      // the exchange throws "MAS login succeeded but the
      // homeserver gave no identity" — the second on-device "code
      // was rejected" failure, 2026-12-04.
      {
        const scope = new URL(begin1.authorizeUrl).searchParams.get("scope") || "";
        const deviceScope = scope
          .split(" ")
          .find((s) => s.startsWith("urn:matrix:org.matrix.msc2967.client:device:"));
        check(
          "SEVYNID BEGIN requests a device scope with a generated device ID",
          typeof deviceScope === "string" &&
            /^[A-Za-z0-9]{10}$/.test(deviceScope.split(":").pop() || ""),
          scope,
        );
      }
      // The authorize request must also ask for `offline_access`:
      // MAS only issues a refresh token when it is requested, and
      // without one the account is saved with masRefreshToken null
      // and every refresh path fails — the 2026-12-05 incident
      // (sync died 401 M_UNKNOWN_TOKEN, "Unable to refresh token -
      // no refresh token or OAuth2 client config"). This is the
      // assertion that would have caught it: it FAILS on the old
      // scope string, which had no offline_access.
      {
        const scope = new URL(begin1.authorizeUrl).searchParams.get("scope") || "";
        check(
          "SEVYNID BEGIN requests offline_access so MAS issues a refresh token",
          scope.split(" ").includes("offline_access"),
          scope,
        );
      }
      // A second BEGIN overwrites the pending login (single pending)
      // but reuses the SAME deviceId: the first BEGIN recorded its
      // mint in the registry, so the device identity is stable
      // even before any login completes.
      const begin2 = await sevynid.c.cmd("SEVYNID BEGIN");
      check(
        "a second SEVYNID BEGIN issues a fresh state",
        begin2.ok && begin2.state && begin2.state !== begin1.state,
      );
      check(
        "a second SEVYNID BEGIN reuses the same device ID",
        begin2.deviceId === begin1.deviceId &&
          new URL(begin2.authorizeUrl).searchParams
            .get("scope")
            .includes(`urn:matrix:org.matrix.msc2967.client:device:${begin1.deviceId}`),
        `begin1=${begin1.deviceId} begin2=${begin2.deviceId}`,
      );
      const cb2 = await fetchCallback(begin2.authorizeUrl);
      check(
        "the authorize redirect carries the code + the second state",
        cb2.code === "mock-mas-code" && cb2.state === begin2.state,
        JSON.stringify(cb2),
      );
      r = await sevynid.c.cmd(`SEVYNID EXCHANGE ${cb2.code} ${begin1.state}`);
      check(
        "SEVYNID EXCHANGE with the stale state fails closed",
        r.ok === false && String(r.error || "").includes("state mismatch"),
        JSON.stringify(r),
      );
      // Token-endpoint failure: a fresh BEGIN (the stale-state
      // attempt deleted the pending record), then the exchange
      // reaches the token endpoint and the 400 comes back as the
      // error — the user restarts the flow from a fresh BEGIN.
      const begin3 = await sevynid.c.cmd("SEVYNID BEGIN");
      const cb3 = await fetchCallback(begin3.authorizeUrl);
      check(
        "a fresh SEVYNID BEGIN after the stale-state failure issues a new state",
        begin3.ok && begin3.state && begin3.state !== begin2.state,
      );
      await masJson("POST", "/__control", { mode: "token_400" });
      r = await sevynid.c.cmd(`SEVYNID EXCHANGE ${cb3.code} ${cb3.state}`);
      check(
        "SEVYNID EXCHANGE fails when the token endpoint rejects the code",
        r.ok === false && String(r.error || "").includes("MAS token endpoint 400"),
        JSON.stringify(r),
      );
      await masJson("POST", "/__control", { mode: "ok", reset: true });
      const begin4 = await sevynid.c.cmd("SEVYNID BEGIN");
      const cb4 = await fetchCallback(begin4.authorizeUrl);
      check(
        "a fresh SEVYNID BEGIN after the failure issues a new state",
        begin4.ok && begin4.state && begin4.state !== begin3.state,
      );
      r = await sevynid.c.cmd(`SEVYNID EXCHANGE ${cb4.code} ${cb4.state}`);
      check(
        "SEVYNID EXCHANGE logs in as Alice",
        r.ok && r.userId === "@alice:test.local",
        JSON.stringify(r),
      );
      const masState = await masJson("GET", "/__state");
      check(
        "the mock MAS saw a real PKCE exchange (S256 verifier matches the challenge)",
        masState.tokenCalls >= 1 &&
          masState.pkceOk === true &&
          masState.lastTokenParams?.grant_type === "authorization_code" &&
          masState.lastTokenParams?.client_id === MAS_CLIENT_ID,
        JSON.stringify(masState).slice(0, 300),
      );
      r = await sevynid.c.cmd("STATUS");
      check(
        "STATUS reports the Sevyn ID session",
        r.ok &&
          r.loggedIn === true &&
          r.userId === "@alice:test.local" &&
          r.authMethod === "sevynid",
        JSON.stringify(r).slice(0, 300),
      );
      await sleep(2000); // let the initial sync land
      r = await sevynid.c.cmd("ROOMS");
      check(
        "the Sevyn ID session sees the mock rooms",
        r.ok &&
          ["!dm-plain:test.local", "!dm-enc:test.local", "!call:test.local"].every((id) =>
            r.rooms.some((x) => x.roomId === id),
          ),
        r.ok ? r.rooms.map((x) => x.roomId).join(",") : JSON.stringify(r),
      );
      // Refresh: the MAS refresh_token grant rotates the access
      // token, and the daemon restarts the client on it — the
      // session stays live and the rooms still read.
      r = await sevynid.c.cmd("SEVYNID REFRESH");
      check(
        "SEVYNID REFRESH succeeds",
        r.ok && r.userId === "@alice:test.local",
        JSON.stringify(r),
      );
      const masState2 = await masJson("GET", "/__state");
      check(
        "the refresh used the refresh_token grant",
        masState2.lastTokenParams?.grant_type === "refresh_token",
        JSON.stringify(masState2.lastTokenParams || {}),
      );
      r = await sevynid.c.cmd("STATUS");
      check(
        "STATUS still logged in after refresh",
        r.ok && r.loggedIn === true && r.userId === "@alice:test.local",
      );
      // The refresh restarts the client, so the initial sync must
      // land again before ROOMS reads — wait for it, the way the
      // first login waits, instead of reading a 0-room snapshot.
      const roomsAfterRefresh = await waitFor(
        async () => {
          const m = await sevynid.c.cmd("ROOMS");
          // The seeded rooms must be present; the count is not exact
          // — an earlier test (the DM verb) may have created one.
          const seeded =
            m.ok &&
            ["!dm-plain:test.local", "!dm-enc:test.local", "!call:test.local"].every(
              (id) => m.rooms.some((x) => x.roomId === id),
            );
          return seeded ? m.rooms : null;
        },
        10000,
        "rooms to land after refresh",
      );
      check(
        "rooms still read after refresh (rotated token accepted)",
        !!roomsAfterRefresh,
      );
      // The refreshed session sends + receives like any other.
      r = await sevynid.c.cmd("SEND !dm-plain:test.local hello from sevynid alice");
      check("sevynid session sends plain", r.ok && !!r.eventId, JSON.stringify(r));
      const viaSevynid = await waitFor(
        async () => {
          const m = await bob.c.cmd("MESSAGES !dm-plain:test.local 10");
          return m.ok
            ? m.messages.find((x) => x.body === "hello from sevynid alice")
            : null;
        },
        10000,
        "bob to receive the sevynid session's message",
      );
      check(
        "bob receives the sevynid session's message",
        !!viaSevynid,
        JSON.stringify(viaSevynid),
      );
      // SDK automatic refresh: the running client must self-heal
      // on a 401 without commsd's fallback path. Corrupt the
      // stored access token (the refresh token stays valid),
      // restart the daemon on the same data dir, and watch the SDK
      // refresh it from MAS and resume sync — no
      // sevynid-refresh-restart in the log, and the rotated tokens
      // persisted to the account file. If the SDK wiring were
      // absent, the sync 401 would trip SyncState.Error and
      // commsd's fallback would run (and log it) instead.
      {
        const sevynidDir = path.join(TMP, "sevynid");
        const accPath = path.join(sevynidDir, "account.json");
        const accBefore = JSON.parse(await fs.readFile(accPath, "utf8"));
        check(
          "the sevynid account carries a refresh token to heal with",
          typeof accBefore.masRefreshToken === "string" &&
            accBefore.masRefreshToken.length > 0,
        );
        await fs.writeFile(
          accPath,
          JSON.stringify({ ...accBefore, accessToken: "bogus-sdk-test-token" }),
        );
        await stopDaemon(sevynid);
        sevynid = await spawnDaemon("sevynid", [
          "--mas-issuer",
          `http://127.0.0.1:${MAS_PORT}`,
          "--mas-client-id",
          MAS_CLIENT_ID,
          "--mas-homeserver",
          `http://127.0.0.1:${MATRIX_PORT}`,
        ]);
        const roomsAfterSdkRefresh = await waitFor(
          async () => {
            const m = await sevynid.c.cmd("ROOMS");
            const seeded =
              m.ok &&
              ["!dm-plain:test.local", "!dm-enc:test.local", "!call:test.local"].every(
                (id) => m.rooms.some((x) => x.roomId === id),
              );
            return seeded ? m.rooms : null;
          },
          15000,
          "rooms to land after SDK refresh",
        );
        check(
          "SDK automatic refresh recovers sync after a dead access token",
          !!roomsAfterSdkRefresh,
        );
        const masState3 = await masJson("GET", "/__state");
        check(
          "the SDK recovery used the MAS refresh_token grant",
          masState3.lastTokenParams?.grant_type === "refresh_token",
          JSON.stringify(masState3.lastTokenParams || {}),
        );
        check(
          "commsd's fallback refresh did not run (the SDK handled the 401)",
          !sevynid.logBuf.text.includes("sevynid-refresh-restart") &&
            !sevynid.logBuf.text.includes("sevynid-refresh-failed"),
          sevynid.logBuf.text.slice(-400),
        );
        const accAfter = JSON.parse(await fs.readFile(accPath, "utf8"));
        check(
          "the SDK rotation persisted to the account file",
          accAfter.accessToken === "mas-mock-token-alice-2" &&
            accAfter.masRefreshToken === "mas-mock-refresh-alice-2",
          JSON.stringify({
            accessToken: accAfter.accessToken,
            hasRefresh: !!accAfter.masRefreshToken,
          }),
        );
      }
      r = await sevynid.c.cmd("LOGOUT");
      check(
        "sevynid logout keeps the device registry + crypto stores",
        r.ok === true && r.keptDeviceRegistry === true && r.keptCryptoStores === true,
        JSON.stringify(r),
      );
      r = await sevynid.c.cmd("STATUS");
      check("sevynid logged out after logout", r.ok && r.loggedIn === false);
      check(
        "STATUS exposes crypto.orphanStores",
        Array.isArray(r.crypto?.orphanStores),
        JSON.stringify(r.crypto),
      );
      // The next BEGIN must request the SAME device the exchange
      // landed on (SEVYNMASALICE in the mock), not a fresh random
      // one — that mint-every-time was the re-login bug.
      const beginAfterLogout = await sevynid.c.cmd("SEVYNID BEGIN");
      check(
        "SEVYNID BEGIN after logout reuses the last device ID",
        beginAfterLogout.ok && beginAfterLogout.deviceId === "SEVYNMASALICE",
        JSON.stringify(beginAfterLogout).slice(0, 200),
      );
      // -- Crypto: cross-signing, secret storage, backup, orphans -------
      // A dedicated daemon + data dir. Password-login alice (device
      // D1), send encrypted, CRYPTO SETUP (new secret storage +
      // cross-signing + key backup against the mock's
      // device_signing/account_data/room_keys endpoints), logout,
      // Sevyn ID login (mock whoami lands on SEVYNMASALICE, so D1's
      // store becomes a same-user orphan), IMPORT-ORPHANS rescues
      // its room keys, SETUP again unlocks the existing secret
      // storage with the persisted recovery key and cross-signs
      // the new device, VERIFY-OWN tracks + cancels, and a final
      // logout/login cycle proves the device is stable.
      {
        const cryptoDir = path.join(TMP, "crypto");
        let crypto = await spawnDaemon("crypto", [
          "--mas-issuer",
          `http://127.0.0.1:${MAS_PORT}`,
          "--mas-client-id",
          MAS_CLIENT_ID,
          "--mas-homeserver",
          `http://127.0.0.1:${MATRIX_PORT}`,
        ]);
        r = await crypto.c.cmd("LOGIN @alice:test.local testpass");
        check("crypto daemon alice login", r.ok && !!r.deviceId, JSON.stringify(r));
        const cryptoDevice1 = r.deviceId;
        const accMode =
          (await fs.stat(path.join(cryptoDir, "account.json"))).mode & 0o777;
        check(
          "account.json is 0600 (atomic write)",
          accMode === 0o600,
          `mode=${accMode.toString(8)}`,
        );
        const devMode =
          (await fs.stat(path.join(cryptoDir, "devices.json"))).mode & 0o777;
        check(
          "devices.json registry is 0600",
          devMode === 0o600,
          `mode=${devMode.toString(8)}`,
        );
        const registry1 = JSON.parse(
          await fs.readFile(path.join(cryptoDir, "devices.json"), "utf8"),
        );
        check(
          "registry remembers the last device + its store",
          registry1.last?.deviceId === cryptoDevice1 &&
            registry1.stores.some(
              (x) => x.deviceId === cryptoDevice1 && x.userId === "@alice:test.local",
            ),
          JSON.stringify(registry1),
        );
        await sleep(2000); // initial sync
        r = await crypto.c.cmd("SEND !dm-enc:test.local crypto orphan secret");
        check("crypto daemon sends encrypted", r.ok && !!r.eventId, JSON.stringify(r));
        r = await crypto.c.cmd("CRYPTO STATUS");
        check(
          "CRYPTO STATUS shape before setup",
          r.ok &&
            r.crossSigningReady === false &&
            r.secretStorageReady === false &&
            r.backupVersion === null &&
            r.ownDeviceVerified === false &&
            Array.isArray(r.orphanStores),
          JSON.stringify(r).slice(0, 400),
        );
        r = await crypto.c.cmd("CRYPTO SETUP");
        check(
          "CRYPTO SETUP bootstraps cross-signing + secret storage + backup",
          r.ok === true && typeof r.recoveryKey === "string" && r.recoveryKey.length > 0,
          JSON.stringify({
            ...r,
            recoveryKey: r.recoveryKey ? "<redacted>" : null,
          }).slice(0, 600),
        );
        const cryptoReady = await waitFor(
          async () => {
            const s = await crypto.c.cmd("CRYPTO STATUS");
            return s.ok &&
              s.crossSigningReady === true &&
              s.secretStorageReady === true &&
              s.backupVersion !== null &&
              s.ownDeviceVerified === true
              ? s
              : null;
          },
          20000,
          "crypto status to report cross-signing + secret storage + backup + verified device",
        );
        check(
          "CRYPTO STATUS after setup: ready, backup version, own device verified",
          !!cryptoReady,
          JSON.stringify(cryptoReady).slice(0, 400),
        );
        check(
          "recovery key persisted 0600 on disk",
          ((await fs.stat(path.join(cryptoDir, "recovery-key.json"))).mode & 0o777) ===
            0o600,
        );
        // Second SETUP: secret storage exists, persisted key unlocks
        // it, no new recovery key is minted or returned.
        r = await crypto.c.cmd("CRYPTO SETUP");
        check(
          "CRYPTO SETUP again unlocks existing secret storage (no new key)",
          r.ok === true && !r.recoveryKey && r.steps?.restoreKeyBackup !== undefined,
          JSON.stringify(r).slice(0, 600),
        );
        r = await crypto.c.cmd("LOGOUT");
        check(
          "crypto logout keeps registry + stores",
          r.ok === true && r.keptDeviceRegistry === true && r.deviceId === cryptoDevice1,
          JSON.stringify(r),
        );
        // Sevyn ID login: BEGIN reuses D1, but the mock MAS whoami
        // lands on SEVYNMASALICE — D1's store is now an orphan.
        const cBegin = await crypto.c.cmd("SEVYNID BEGIN");
        check(
          "crypto SEVYNID BEGIN reuses the password-login device",
          cBegin.ok && cBegin.deviceId === cryptoDevice1,
          `begin=${cBegin.deviceId} device1=${cryptoDevice1}`,
        );
        const cCb = await fetchCallback(cBegin.authorizeUrl);
        r = await crypto.c.cmd(`SEVYNID EXCHANGE ${cCb.code} ${cCb.state}`);
        check(
          "crypto SEVYNID EXCHANGE logs in (mock device SEVYNMASALICE)",
          r.ok && r.deviceId === "SEVYNMASALICE",
          JSON.stringify(r),
        );
        await sleep(2000); // sync: learn own cross-signing identity
        r = await crypto.c.cmd("STATUS");
        const orphan = r.crypto?.orphanStores?.find((o) => o.deviceId === cryptoDevice1);
        check(
          "STATUS names the orphaned D1 store with its known user",
          !!orphan && orphan.knownUser === "@alice:test.local",
          JSON.stringify(r.crypto),
        );
        r = await crypto.c.cmd("CRYPTO IMPORT-ORPHANS");
        const imported = r.results?.find((x) => x.deviceId === cryptoDevice1);
        check(
          "CRYPTO IMPORT-ORPHANS imports the orphan store's room keys",
          r.ok === true && imported?.ok === true && imported.imported >= 1,
          JSON.stringify(r).slice(0, 600),
        );
        // Existing secret storage + persisted recovery key: SETUP
        // imports the cross-signing private keys, cross-signs this
        // device, loads the backup key and restores the backup.
        r = await crypto.c.cmd("CRYPTO SETUP");
        check(
          "CRYPTO SETUP on the new device unlocks secret storage + restores backup",
          r.ok === true &&
            typeof r.steps?.restoreKeyBackup?.total === "number" &&
            typeof r.steps?.restoreKeyBackup?.imported === "number",
          JSON.stringify(r).slice(0, 800),
        );
        const verified2 = await waitFor(
          async () => {
            const s = await crypto.c.cmd("CRYPTO STATUS");
            return s.ok && s.ownDeviceVerified === true && s.secretStorageReady === true
              ? s
              : null;
          },
          20000,
          "new device to report verified after SETUP",
        );
        check("new device is cross-signed (ownDeviceVerified)", !!verified2);
        // Own-device verification request tracking (no peer answers
        // in the mock run; cancel cleans it up).
        r = await crypto.c.cmd("CRYPTO VERIFY-OWN");
        check(
          "CRYPTO VERIFY-OWN creates a tracked self-verification",
          r.ok === true && !!r.verification?.id && r.verification.isSelf === true,
          JSON.stringify(r).slice(0, 400),
        );
        const verifyId = r.verification?.id;
        r = await crypto.c.cmd("CRYPTO VERIFICATIONS");
        check(
          "CRYPTO VERIFICATIONS lists the request with phase + sas shape",
          r.ok &&
            r.verifications.some(
              (v) => v.id === verifyId && typeof v.phase === "string" && "sas" in v,
            ),
          JSON.stringify(r).slice(0, 400),
        );
        r = await crypto.c.cmd(`CRYPTO VERIFY-CANCEL ${verifyId}`);
        check(
          "CRYPTO VERIFY-CANCEL cancels it",
          r.ok === true,
          JSON.stringify(r).slice(0, 300),
        );
        // Stable device across a full logout/login cycle, with the
        // same fingerprint (same store reopened).
        const fpBefore = (await crypto.c.cmd("STATUS")).deviceEd25519;
        r = await crypto.c.cmd("LOGOUT");
        check("crypto second logout", r.ok === true);
        const cBegin2 = await crypto.c.cmd("SEVYNID BEGIN");
        check(
          "SEVYNID BEGIN after logout reuses SEVYNMASALICE",
          cBegin2.ok && cBegin2.deviceId === "SEVYNMASALICE",
          JSON.stringify(cBegin2).slice(0, 200),
        );
        const cCb2 = await fetchCallback(cBegin2.authorizeUrl);
        r = await crypto.c.cmd(`SEVYNID EXCHANGE ${cCb2.code} ${cCb2.state}`);
        check(
          "re-login lands on the SAME device",
          r.ok && r.deviceId === "SEVYNMASALICE",
          JSON.stringify(r),
        );
        const fpAfter = await waitFor(
          async () => {
            const s = await crypto.c.cmd("STATUS");
            return s.ok && s.loggedIn === true && s.deviceEd25519
              ? s.deviceEd25519
              : null;
          },
          15000,
          "re-logged-in crypto daemon to report a fingerprint",
        );
        check(
          "re-login keeps the same device fingerprint",
          fpAfter === fpBefore,
          `before=${fpBefore} after=${fpAfter}`,
        );
        await stopDaemon(crypto);
      }

      // The mock MAS must enforce the scope like real MAS: a code
      // grant without offline_access in the requested scope gets NO
      // refresh_token. The old mock returned one unconditionally
      // and hid the missing-scope bug (2026-12-05) — these direct
      // calls prove the mock can no longer be more generous than
      // the real server.
      {
        const b64u = (buf) => Buffer.from(buf).toString("base64url");
        async function mockTokenForScope(scope) {
          const verifier = b64u(randomBytes(32));
          const challenge = b64u(createHash("sha256").update(verifier, "ascii").digest());
          const authRes = await fetch(
            `http://127.0.0.1:${MAS_PORT}/authorize?` +
              new URLSearchParams({
                client_id: MAS_CLIENT_ID,
                response_type: "code",
                scope,
                redirect_uri: "http://127.0.0.1:8765/callback",
                code_challenge: challenge,
                code_challenge_method: "S256",
                state: "mock-scope-test",
              }),
            { redirect: "manual" },
          );
          const location = authRes.headers.get("location") || "";
          const code = new URL(location).searchParams.get("code") || "";
          const tokRes = await fetch(`http://127.0.0.1:${MAS_PORT}/oauth2/token`, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "authorization_code",
              code,
              redirect_uri: "http://127.0.0.1:8765/callback",
              client_id: MAS_CLIENT_ID,
              code_verifier: verifier,
            }).toString(),
          });
          return tokRes.json();
        }
        const noOffline = await mockTokenForScope(
          "openid urn:matrix:org.matrix.msc2967.client:api:* urn:matrix:org.matrix.msc2967.client:device:TESTSCOPE01",
        );
        check(
          "mock MAS issues no refresh token without offline_access",
          !("refresh_token" in noOffline) && typeof noOffline.access_token === "string",
          JSON.stringify(noOffline),
        );
        const withOffline = await mockTokenForScope(
          "openid offline_access urn:matrix:org.matrix.msc2967.client:api:* urn:matrix:org.matrix.msc2967.client:device:TESTSCOPE02",
        );
        check(
          "mock MAS issues a refresh token with offline_access",
          withOffline.refresh_token === "mas-mock-refresh-alice",
          JSON.stringify(withOffline),
        );
      }
      // A login whose MAS grant carries no refresh token (the
      // 2026-12-05 shape: the token was never issued) must fail
      // refresh closed with "no Sevyn ID session to refresh" and
      // surface the re-sign-in notice at startup — not spin, not
      // silently die at the next expiry.
      {
        await masJson("POST", "/__control", { mode: "no_refresh", reset: true });
        let norefresh = await spawnDaemon("sevynid-norefresh", [
          "--mas-issuer",
          `http://127.0.0.1:${MAS_PORT}`,
          "--mas-client-id",
          MAS_CLIENT_ID,
          "--mas-homeserver",
          `http://127.0.0.1:${MATRIX_PORT}`,
        ]);
        const nb = await norefresh.c.cmd("SEVYNID BEGIN");
        const ncb = await fetchCallback(nb.authorizeUrl);
        r = await norefresh.c.cmd(`SEVYNID EXCHANGE ${ncb.code} ${ncb.state}`);
        check(
          "SEVYNID EXCHANGE logs in even when MAS issues no refresh token",
          r.ok && r.userId === "@alice:test.local",
          JSON.stringify(r),
        );
        r = await norefresh.c.cmd("STATUS");
        check(
          "STATUS flags the session as needing re-sign-in (no refresh token)",
          r.ok && r.reSignInNeeded === true && r.hasMasRefreshToken === false,
          JSON.stringify(r),
        );
        r = await norefresh.c.cmd("SEVYNID REFRESH");
        check(
          "SEVYNID REFRESH fails closed with no refresh token",
          r.ok === false &&
            String(r.error || "").includes("no Sevyn ID session to refresh"),
          JSON.stringify(r),
        );
        // Restart on the same data dir: the startup notice must
        // surface in the daemon log.
        await stopDaemon(norefresh);
        norefresh = await spawnDaemon("sevynid-norefresh", [
          "--mas-issuer",
          `http://127.0.0.1:${MAS_PORT}`,
          "--mas-client-id",
          MAS_CLIENT_ID,
          "--mas-homeserver",
          `http://127.0.0.1:${MATRIX_PORT}`,
        ]);
        await sleep(2000); // let autostart log the notice
        check(
          "startup surfaces the re-sign-in notice for a tokenless session",
          norefresh.logBuf.text.includes("sevynid-no-refresh-token") &&
            norefresh.logBuf.text.includes("re-sign-in needed for durable sessions"),
          norefresh.logBuf.text.slice(-400),
        );
        await masJson("POST", "/__control", { mode: "ok", reset: true });
        try {
          await norefresh.c.cmd("SHUTDOWN");
        } catch {
          /* already gone */
        }
        norefresh.c.close();
      }
      try {
        await sevynid.c.cmd("SHUTDOWN");
      } catch {
        /* already gone */
      }
      sevynid.c.close();
    } finally {
      try {
        await alice.c.cmd("SHUTDOWN");
      } catch {
        /* already gone */
      }
      try {
        await bob.c.cmd("SHUTDOWN");
      } catch {
        /* already gone */
      }
      alice.c.close();
      bob.c.close();
      await sleep(500);
      killAll();
    }

    console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
    process.exit(failures === 0 ? 0 : 1);
  } finally {
    if (livekitServer) {
      await livekitServer.stop().catch(() => {
        /* already gone */
      });
    }
    killAll();
  }
}

main().catch((e) => {
  console.error(`TEST HARNESS ERROR: ${e?.stack || e}`);
  process.exit(2);
});
