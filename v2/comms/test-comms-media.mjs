// SevynOS v2 — commsd attachments + voice-note test.
//
// Spawns the mock Matrix homeserver + two commsd instances
// (alice + bob, null bridge) and proves the media path end to
// end over the control sockets:
//   plain room:    SENDFILE a png (path with spaces) -> MESSAGES
//                  shows msgtype m.image + mxc url -> bob
//                  DOWNLOAD round-trips the exact bytes, and a
//                  second DOWNLOAD is a cache hit (no fetch).
//   voice note:    SENDFILE --voice --duration-ms -> MESSAGES
//                  shows voice:true, durationMs, m.audio.
//   encrypted:     SENDFILE into the Megolm room -> bob's
//                  MESSAGES shows decrypted file{} (A256CTR) and
//                  NO url -> bob DOWNLOAD decrypts to the
//                  original bytes.
//   honest errors: missing file, oversize file, unknown event.
//
// Usage: node test-comms-media.mjs
// Exit 0 = full pass. Prints PASS/FAIL per assertion.

import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = process.env.SEVYN_MEDIA_TMP || `/tmp/sevyn-comms-media-test-${process.pid}`;
// Off the main suite's 7071 so both can run side by side.
const MATRIX_PORT = Number(process.env.SEVYN_MEDIA_MATRIX_PORT || 7171);
const PLAIN = "!dm-plain:test.local";
const ENC = "!dm-enc:test.local";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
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
  const tag = args[0]?.split("/").pop() || cmd;
  proc.stdout.on("data", (d) => process.stdout.write(`[${tag}] ${d}`));
  proc.stderr.on("data", (d) => process.stderr.write(`[${tag} err] ${d}`));
  return proc;
}

// One control-socket client: send a line, await one reply line
// (same shape as test-commsd.mjs).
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
        30000,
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

async function mockState() {
  const res = await fetch(`http://127.0.0.1:${MATRIX_PORT}/__state`);
  return res.json();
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
  };
  process.on("SIGINT", () => {
    killAll();
    process.exit(130);
  });

  try {
    procs.push(
      startProc("node", [path.join(HERE, "harness/mock-matrix.js")], {
        MOCK_MATRIX_PORT: String(MATRIX_PORT),
        MOCK_LOG: "0",
      }),
    );
    await waitForPort(MATRIX_PORT);
    console.log("mock up");

    async function spawnDaemon(name) {
      const data = path.join(TMP, name);
      const sock = path.join(TMP, `${name}.sock`);
      const proc = startProc("node", [
        path.join(HERE, "commsd.mjs"),
        "--data",
        data,
        "--socket",
        sock,
        "--mock-matrix",
        `http://127.0.0.1:${MATRIX_PORT}`,
        "--bridge",
        "null",
      ]);
      procs.push(proc);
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
      return { proc, c, data };
    }

    const alice = await spawnDaemon("alice");
    const bob = await spawnDaemon("bob");

    let r = await alice.c.cmd("LOGIN @alice:test.local testpass");
    check("alice login", r.ok && r.userId === "@alice:test.local", JSON.stringify(r));
    r = await bob.c.cmd("LOGIN @bob:test.local testpass");
    check("bob login", r.ok && r.userId === "@bob:test.local", JSON.stringify(r));
    await sleep(2000); // let the initial sync land

    // -- plain room attachment --------------------------------------
    // A real 1x1 PNG; the filename carries spaces to prove the
    // path is the rest of the line.
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
      "base64",
    );
    const pngPath = path.join(TMP, "my photo.png");
    await fs.writeFile(pngPath, pngBytes);
    r = await alice.c.cmd(`SENDFILE ${PLAIN} ${pngPath}`);
    check(
      "SENDFILE png to plain room",
      r.ok && r.msgtype === "m.image" && r.encrypted === false && !!r.eventId,
      JSON.stringify(r),
    );
    const pngEvent = r.eventId;
    const pngMsg = await waitFor(
      async () => {
        const m = await bob.c.cmd(`MESSAGES ${PLAIN} 20`);
        return m.ok ? m.messages.find((x) => x.eventId === pngEvent) : null;
      },
      10000,
      "bob to receive the png event",
    );
    check(
      "MESSAGES shows m.image + mxc url + filename body",
      pngMsg.msgtype === "m.image" &&
        typeof pngMsg.url === "string" &&
        pngMsg.url.startsWith("mxc://test.local/") &&
        pngMsg.body === "my photo.png" &&
        pngMsg.voice === false &&
        pngMsg.info?.mimetype === "image/png" &&
        pngMsg.info?.size === pngBytes.length,
      JSON.stringify(pngMsg),
    );
    r = await bob.c.cmd(`DOWNLOAD ${PLAIN} ${pngEvent}`);
    check(
      "DOWNLOAD plain png",
      r.ok && r.msgtype === "m.image" && r.size === pngBytes.length && !!r.path,
      JSON.stringify(r),
    );
    const gotPng = await fs.readFile(r.path);
    check("downloaded png bytes round-trip", gotPng.equals(pngBytes));
    const mode = (await fs.stat(r.path)).mode & 0o777;
    check("cache file is 0600", mode === 0o600, `mode=${mode.toString(8)}`);
    // Cache hit: a second DOWNLOAD must not fetch again.
    const downloadsBefore = (await mockState()).mediaDownloads;
    const r2 = await bob.c.cmd(`DOWNLOAD ${PLAIN} ${pngEvent}`);
    const downloadsAfter = (await mockState()).mediaDownloads;
    check(
      "second DOWNLOAD is a cache hit (no fetch)",
      r2.ok && r2.path === r.path && downloadsAfter === downloadsBefore,
      `downloads ${downloadsBefore} -> ${downloadsAfter}`,
    );

    // -- voice note ---------------------------------------------------
    const voiceBytes = Buffer.from("fake-m4a-voice-note-bytes-0123456789");
    const voicePath = path.join(TMP, "voice.m4a");
    await fs.writeFile(voicePath, voiceBytes);
    r = await alice.c.cmd(`SENDFILE ${PLAIN} --voice --duration-ms 1234 ${voicePath}`);
    check(
      "SENDFILE --voice",
      r.ok && r.msgtype === "m.audio" && r.voice === true && !!r.eventId,
      JSON.stringify(r),
    );
    const voiceEvent = r.eventId;
    const voiceMsg = await waitFor(
      async () => {
        const m = await bob.c.cmd(`MESSAGES ${PLAIN} 20`);
        return m.ok ? m.messages.find((x) => x.eventId === voiceEvent) : null;
      },
      10000,
      "bob to receive the voice note",
    );
    check(
      "MESSAGES shows voice:true + durationMs + m.audio",
      voiceMsg.voice === true &&
        voiceMsg.durationMs === 1234 &&
        voiceMsg.msgtype === "m.audio",
      JSON.stringify(voiceMsg),
    );
    r = await bob.c.cmd(`DOWNLOAD ${PLAIN} ${voiceEvent}`);
    const gotVoice = r.ok ? await fs.readFile(r.path) : Buffer.alloc(0);
    check(
      "voice DOWNLOAD round-trips + reports voice/duration",
      r.ok && r.voice === true && r.durationMs === 1234 && gotVoice.equals(voiceBytes),
      JSON.stringify(r),
    );

    // -- encrypted room attachment ------------------------------------
    const secretBytes = Buffer.from("secret attachment contents\n".repeat(40));
    const secretPath = path.join(TMP, "secret.txt");
    await fs.writeFile(secretPath, secretBytes);
    r = await alice.c.cmd(`SENDFILE ${ENC} ${secretPath}`);
    check(
      "SENDFILE to encrypted room",
      r.ok && r.msgtype === "m.file" && r.encrypted === true && !!r.eventId,
      JSON.stringify(r),
    );
    const secretEvent = r.eventId;
    const secretMsg = await waitFor(
      async () => {
        const m = await bob.c.cmd(`MESSAGES ${ENC} 20`);
        if (!m.ok) return null;
        const found = m.messages.find((x) => x.eventId === secretEvent);
        return found?.decrypted ? found : null;
      },
      20000,
      "bob to receive + decrypt the encrypted attachment event",
    );
    check(
      "encrypted MESSAGES: decrypted, file{} A256CTR, no url",
      secretMsg.encrypted === true &&
        secretMsg.decrypted === true &&
        secretMsg.msgtype === "m.file" &&
        !secretMsg.url &&
        typeof secretMsg.file?.url === "string" &&
        secretMsg.file.url.startsWith("mxc://test.local/") &&
        secretMsg.file.key?.alg === "A256CTR" &&
        secretMsg.file.key?.kty === "oct" &&
        !!secretMsg.file.iv &&
        !!secretMsg.file.hashes?.sha256 &&
        secretMsg.file.v === "v2",
      JSON.stringify(secretMsg),
    );
    r = await bob.c.cmd(`DOWNLOAD ${ENC} ${secretEvent}`);
    check("DOWNLOAD encrypted attachment", r.ok && !!r.path, JSON.stringify(r));
    const gotSecret = r.ok ? await fs.readFile(r.path) : Buffer.alloc(0);
    check(
      "encrypted DOWNLOAD decrypts to the original bytes",
      gotSecret.equals(secretBytes),
      `got ${gotSecret.length} of ${secretBytes.length} bytes`,
    );

    // -- honest errors --------------------------------------------------
    r = await alice.c.cmd(`SENDFILE ${PLAIN} ${path.join(TMP, "nope.png")}`);
    check("SENDFILE missing file errors", !r.ok, JSON.stringify(r));
    const bigPath = path.join(TMP, "big.bin");
    const big = await fs.open(bigPath, "w");
    await big.truncate(51 * 1024 * 1024); // sparse: stat size is what counts
    await big.close();
    r = await alice.c.cmd(`SENDFILE ${PLAIN} ${bigPath}`);
    check("SENDFILE oversize (>50MB) errors", !r.ok, JSON.stringify(r));
    r = await bob.c.cmd(`DOWNLOAD ${PLAIN} $nope:test.local`);
    check("DOWNLOAD unknown event errors", !r.ok, JSON.stringify(r));
    r = await alice.c.cmd("SENDFILE");
    check("SENDFILE without args errors", !r.ok, JSON.stringify(r));

    alice.c.close();
    bob.c.close();
  } finally {
    killAll();
    await sleep(500);
  }

  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(`FAIL harness: ${e?.stack || e}`);
  process.exit(1);
});
