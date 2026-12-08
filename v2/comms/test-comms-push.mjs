// SevynOS v2 M10 — P4 Messages host-push test (SUBSCRIBE).
//
// The isolated push round-trip: two commsd instances (alice + bob)
// against the mock Matrix homeserver. Bob SUBSCRIBEs on a socket he
// holds open; alice SENDs; the test asserts bob's subscribe socket
// receives the comms-event push line — with the exact contract shape
// {roomId, eventId, type, sender, body, ts} — WITHOUT bob ever
// sending MESSAGES (no poll anywhere in this file: grep for
// "MESSAGES" finds only this comment). Plain + encrypted both push;
// the encrypted push carries the decrypted body exactly once (the
// ciphertext Timeline event has no body and is skipped; the
// Decrypted re-fire pushes the real body); closing the subscribe
// socket unsubscribes (STATUS subscribers drops to 0).
//
// Usage: node test-comms-push.mjs
// Exit 0 = full pass. Prints PASS/FAIL per assertion.
import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = process.env.SEVYN_COMMS_PUSH_TMP || "/tmp/sevyn-comms-push-test";
const MATRIX_PORT = 7071;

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
  proc.stdout.on("data", (d) =>
    process.stdout.write(`[${args[0]?.split("/").pop() || cmd}] ${d}`),
  );
  proc.stderr.on("data", (d) =>
    process.stderr.write(`[${args[0]?.split("/").pop() || cmd} err] ${d}`),
  );
  return proc;
}

// One control-socket client: send a line, await one reply line.
// (Never subscribes, so it only ever sees verb replies.)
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

// A subscribe connection: SUBSCRIBE once, then collect every push
// line that arrives. Never sends a verb, so nothing here is a poll.
class Subscriber {
  constructor(sockPath) {
    this.sockPath = sockPath;
    this.buf = "";
    this.pushes = [];
    this.replyWaiter = null;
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
          if (this.replyWaiter) {
            const w = this.replyWaiter;
            this.replyWaiter = null;
            w(line);
          } else {
            try {
              this.pushes.push(JSON.parse(line));
            } catch {
              this.pushes.push({ _unparsed: line });
            }
          }
        }
      });
    });
  }
  subscribe() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("timeout waiting for SUBSCRIBE reply")),
        10000,
      );
      this.replyWaiter = (l) => {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(l));
        } catch (e) {
          reject(new Error(`bad SUBSCRIBE reply: ${l}`));
        }
      };
      this.socket.write("SUBSCRIBE\n");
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

async function waitForPush(sub, pred, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = sub.pushes.find(pred);
    if (found) return found;
    await sleep(200);
  }
  throw new Error(`timed out waiting for push: ${label}`);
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
      return { proc, c, sock };
    }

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

    const alice = await spawnDaemon("alice");
    const bob = await spawnDaemon("bob");
    try {
      let r = await alice.c.cmd("LOGIN @alice:test.local testpass");
      check("alice login", r.ok && r.userId === "@alice:test.local", JSON.stringify(r));
      r = await bob.c.cmd("LOGIN @bob:test.local testpass");
      check("bob login", r.ok && r.userId === "@bob:test.local", JSON.stringify(r));
      await sleep(2000); // let the initial sync land

      // -- subscribe ------------------------------------------------------
      const sub = new Subscriber(bob.sock);
      await sub.connect();
      r = await sub.subscribe();
      check(
        "bob SUBSCRIBE answers {ok:true, subscribed:true}",
        r.ok === true && r.subscribed === true,
        JSON.stringify(r),
      );
      // A second SUBSCRIBE on the same socket is a no-op success.
      r = await sub.subscribe();
      check("second SUBSCRIBE is a no-op success", r.ok === true, JSON.stringify(r));
      r = await bob.c.cmd("STATUS");
      check(
        "STATUS reports one subscriber",
        r.ok && r.subscribers === 1,
        JSON.stringify(r),
      );

      // -- plain message pushes, no poll ----------------------------------
      // Bob's side never sends MESSAGES in this test — the push below
      // can only arrive because commsd pushed it.
      const plainBody = `hello via push ${Date.now()}`;
      r = await alice.c.cmd(`SEND !dm-plain:test.local ${plainBody}`);
      check("alice sends plain", r.ok && !!r.eventId, JSON.stringify(r));
      const plain = await waitForPush(
        sub,
        (p) => p.kind === "comms-event" && p.body === plainBody,
        20000,
        "plain push",
      );
      check(
        "bob receives the plain push without polling",
        plain.roomId === "!dm-plain:test.local" &&
          plain.eventId === r.eventId &&
          plain.type === "m.room.message" &&
          plain.sender === "@alice:test.local" &&
          typeof plain.ts === "number",
        JSON.stringify(plain),
      );

      // -- encrypted message pushes the decrypted body, once -------------
      const secretBody = `secret via push ${Date.now()}`;
      r = await alice.c.cmd(`SEND !dm-enc:test.local ${secretBody}`);
      check("alice sends encrypted", r.ok && !!r.eventId, JSON.stringify(r));
      const secret = await waitForPush(
        sub,
        (p) => p.kind === "comms-event" && p.body === secretBody,
        20000,
        "encrypted push",
      );
      check(
        "bob receives the encrypted push decrypted",
        secret.roomId === "!dm-enc:test.local" &&
          secret.eventId === r.eventId &&
          secret.type === "m.room.message" &&
          secret.sender === "@alice:test.local",
        JSON.stringify(secret),
      );
      await sleep(1000); // a duplicate re-fire would land by now
      const secretCopies = sub.pushes.filter(
        (p) => p.kind === "comms-event" && p.body === secretBody,
      );
      check(
        "encrypted push delivered exactly once",
        secretCopies.length === 1,
        `${secretCopies.length} copies`,
      );

      // -- call state fans out to SUBSCRIBE sockets ----------------------
      // The same subscriber that gets message pushes also gets the
      // call events: alice calls, bob's socket sees call-incoming;
      // bob answers, the socket sees call-answered; alice hangs up,
      // the socket sees call-ended (via bob's remote-hangup path —
      // no local endCall runs on bob's side for a peer hangup).
      r = await alice.c.cmd("CALL !call:test.local --video");
      if (!r.ok && String(r.error || "").includes("still starting")) {
        await sleep(8000);
        r = await alice.c.cmd("CALL !call:test.local --video");
      }
      check("alice calls (video)", r.ok && r.state === "ringing", JSON.stringify(r));
      const pushCallId = r.callId;
      const incomingPush = await waitForPush(
        sub,
        (p) => p.kind === "call-incoming" && p.callId === pushCallId,
        20000,
        "call-incoming push",
      );
      check(
        "bob's subscriber receives call-incoming",
        incomingPush.roomId === "!call:test.local" &&
          incomingPush.peer === "@alice:test.local" &&
          incomingPush.video === true,
        JSON.stringify(incomingPush),
      );
      r = await bob.c.cmd(`ANSWER ${pushCallId}`);
      check("bob answers", r.ok && r.state === "connected", JSON.stringify(r));
      const answeredPush = await waitForPush(
        sub,
        (p) => p.kind === "call-answered" && p.callId === pushCallId,
        20000,
        "call-answered push",
      );
      check(
        "bob's subscriber receives call-answered",
        answeredPush.callId === pushCallId,
        JSON.stringify(answeredPush),
      );
      r = await alice.c.cmd(`HANGUP ${pushCallId}`);
      check("alice hangs up", r.ok && r.state === "ended", JSON.stringify(r));
      const endedPush = await waitForPush(
        sub,
        (p) => p.kind === "call-ended" && p.callId === pushCallId,
        20000,
        "call-ended push",
      );
      check(
        "bob's subscriber receives call-ended for the peer hangup",
        endedPush.callId === pushCallId && typeof endedPush.reason === "string",
        JSON.stringify(endedPush),
      );

      // -- closing the socket unsubscribes --------------------------------
      sub.close();
      await sleep(1000);
      r = await bob.c.cmd("STATUS");
      check(
        "STATUS reports zero subscribers after close",
        r.ok && r.subscribers === 0,
        JSON.stringify(r),
      );
    } finally {
      await stopDaemon(alice);
      await stopDaemon(bob);
    }
  } finally {
    killAll();
  }
  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
