"use strict";
// Node unit test for the lock-screen triggers
// (v2/shell/src/lock-triggers.ts).
//
// The triggers are pure (injected exec/execAsync/host/timers), so no
// host and no Sevyn global are needed: the test bundles the
// TypeScript source with the repo's esbuild and drives it against a
// fake host with fake timers (the 30 s poll never waits on the
// clock). Nothing here calls the real Sevyn object.
//
// Run: node v2/shell/test/lock-triggers-test.js (from anywhere;
// paths are __dirname-relative).

const assert = require("node:assert/strict");
const esbuild = require("../node_modules/esbuild");
const path = require("node:path");

const built = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "..", "src", "lock-triggers.ts")],
  bundle: true,
  format: "cjs",
  platform: "node",
  write: false,
});
const compiled = new module.constructor();
compiled._compile(built.outputFiles[0].text, "lock-triggers.ts");
const triggers = compiled.exports;

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}
async function checkAsync(name, fn) {
  await fn();
  passed++;
  console.log("ok - " + name);
}

// Fake timers: setTimeoutFn records the callback + delay; runAll
// fires every pending callback once (in order), runNext fires one.
function fakeTimers() {
  const timers = [];
  return {
    timers,
    setTimeoutFn(fn, ms) {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimeoutFn(t) {
      t.cleared = true;
    },
    runAll() {
      for (const t of timers.splice(0)) if (!t.cleared) t.fn();
    },
    runNext() {
      const t = timers.shift();
      if (t && !t.cleared) t.fn();
      return t;
    },
  };
}

// Fake host: exec answers canned by command prefix; execAsync
// records engages and resolves with a canned exit code; the idle
// clock and the locked state are settable.
function fakeHost(overrides) {
  const o = overrides || {};
  const clock = fakeTimers();
  let now = 1000000;
  const host = {
    execCalls: [],
    engageCalls: [],
    idleSecs: o.idleSecs !== undefined ? o.idleSecs : -1,
    // Tri-state like the real host: true/false, or null = unknown.
    locked: o.locked === undefined ? false : o.locked,
    logs: [],
    lockTimeout: o.lockTimeout !== undefined ? o.lockTimeout : "7",
    lockAtBoot: o.lockAtBoot !== undefined ? o.lockAtBoot : "1",
    passcode: o.passcode !== undefined ? o.passcode : "yes",
    engageCode: o.engageCode !== undefined ? o.engageCode : 124,
    clock,
    exec(cmd) {
      this.execCalls.push(cmd);
      if (cmd === "sevyn lock status") return "0\npasscode: " + this.passcode + "\n";
      if (cmd === "sevyn settings get lockTimeout")
        return "0\nlockTimeout=" + this.lockTimeout + "\n";
      if (cmd === "sevyn settings get lockAtBoot")
        return "0\nlockAtBoot=" + this.lockAtBoot + "\n";
      return "0\n";
    },
    execAsync(cmd) {
      this.engageCalls.push(cmd);
      if (o.deferEngage) {
        return new Promise((resolve) => {
          this.resolveEngage = () => resolve(String(this.engageCode) + "\n");
        });
      }
      return Promise.resolve(String(this.engageCode) + "\n");
    },
    getIdleSecs() {
      return this.idleSecs;
    },
    isLocked() {
      return this.locked;
    },
    log(m) {
      this.logs.push(m);
    },
    nowMs() {
      return now;
    },
    advance(ms) {
      now += ms;
    },
  };
  host.deps = {
    exec: (c) => host.exec(c),
    execAsync: (c) => host.execAsync(c),
    getIdleSecs: () => host.getIdleSecs(),
    isLocked: () => host.isLocked(),
    setTimeoutFn: (fn, ms) => clock.setTimeoutFn(fn, ms),
    clearTimeoutFn: (t) => clock.clearTimeoutFn(t),
    log: (m) => host.log(m),
    nowMs: () => host.nowMs(),
  };
  return host;
}

// parseLockField: the leading exit-code line is skipped.
check("parseLockField: skips the exit-code line", () => {
  assert.equal(triggers.parseLockField("0\nlockTimeout=15\n", "lockTimeout"), "15");
  assert.equal(triggers.parseLockField("0\n", "lockTimeout"), null);
  assert.equal(triggers.parseLockField("1\nerror\n", "passcode"), null);
});

// hasPasscode / lockTimeoutMinutes / lockAtBootOn.
check("hasPasscode: yes/no/corrupt", () => {
  assert.equal(triggers.hasPasscode(fakeHost({ passcode: "yes" }).deps), true);
  assert.equal(triggers.hasPasscode(fakeHost({ passcode: "no" }).deps), false);
  assert.equal(triggers.hasPasscode(fakeHost({ passcode: "corrupt" }).deps), false);
});
check("lockTimeoutMinutes: default 7, reads the setting, 0 = never", () => {
  assert.equal(triggers.lockTimeoutMinutes(fakeHost({ lockTimeout: "7" }).deps), 7);
  assert.equal(triggers.lockTimeoutMinutes(fakeHost({ lockTimeout: "15" }).deps), 15);
  assert.equal(triggers.lockTimeoutMinutes(fakeHost({ lockTimeout: "0" }).deps), 0);
  assert.equal(triggers.lockTimeoutMinutes(fakeHost({ lockTimeout: "abc" }).deps), 7);
});
check("lockAtBootOn: default on, 0 = off", () => {
  assert.equal(triggers.lockAtBootOn(fakeHost({ lockAtBoot: "1" }).deps), true);
  assert.equal(triggers.lockAtBootOn(fakeHost({ lockAtBoot: "0" }).deps), false);
});

// Boot lock (D-L1): engages only when onboarding was done at
// mount, lockAtBoot is on, a passcode exists, and it is not locked.
check("checkBootLock: engages when everything lines up", () => {
  const host = fakeHost();
  const t = triggers.createLockTriggers(host.deps);
  assert.equal(t.checkBootLock(true), true);
  assert.deepEqual(host.engageCalls, ["sevyn lock"]);
});
check("checkBootLock: stays quiet when onboarding was not done at mount", () => {
  const host = fakeHost();
  const t = triggers.createLockTriggers(host.deps);
  assert.equal(t.checkBootLock(false), false);
  assert.deepEqual(host.engageCalls, []);
});
check("checkBootLock: stays quiet when lockAtBoot is off", () => {
  const host = fakeHost({ lockAtBoot: "0" });
  const t = triggers.createLockTriggers(host.deps);
  assert.equal(t.checkBootLock(true), false);
  assert.deepEqual(host.engageCalls, []);
});
check("checkBootLock: stays quiet with no passcode", () => {
  const host = fakeHost({ passcode: "no" });
  const t = triggers.createLockTriggers(host.deps);
  assert.equal(t.checkBootLock(true), false);
  assert.deepEqual(host.engageCalls, []);
});
check("checkBootLock: stays quiet when already locked", () => {
  const host = fakeHost({ locked: true });
  const t = triggers.createLockTriggers(host.deps);
  assert.equal(t.checkBootLock(true), false);
  assert.deepEqual(host.engageCalls, []);
  assert.equal(host.clock.timers.length, 0);
});

// Unknown (null) is not unlocked: the boot check retries a bounded
// number of times, engages only on a known-unlocked answer, and
// fails open (no engage, one log line) if it never learns.
check("checkBootLock: unknown retries, then engages once known-unlocked", () => {
  const host = fakeHost({ locked: null });
  const t = triggers.createLockTriggers(host.deps);
  assert.equal(t.checkBootLock(true), false);
  assert.deepEqual(host.engageCalls, []);
  assert.equal(host.clock.timers.length, 1);
  assert.equal(host.clock.timers[0].ms, triggers.LOCK_BOOT_UNKNOWN_RETRY_MS);
  host.locked = false;
  host.clock.runAll();
  assert.deepEqual(host.engageCalls, ["sevyn lock"]);
  assert.equal(host.clock.timers.length, 0);
});
check("checkBootLock: unknown then already-locked stays quiet", () => {
  const host = fakeHost({ locked: null });
  const t = triggers.createLockTriggers(host.deps);
  assert.equal(t.checkBootLock(true), false);
  host.locked = true;
  host.clock.runAll();
  assert.deepEqual(host.engageCalls, []);
  assert.equal(host.clock.timers.length, 0);
});
check("checkBootLock: unknown forever fails open after bounded retries", () => {
  const host = fakeHost({ locked: null });
  const t = triggers.createLockTriggers(host.deps);
  assert.equal(t.checkBootLock(true), false);
  for (let i = 0; i < triggers.LOCK_BOOT_UNKNOWN_MAX_RETRIES; i++) {
    assert.equal(host.clock.timers.length, 1);
    host.clock.runAll();
  }
  assert.deepEqual(host.engageCalls, []);
  assert.equal(host.clock.timers.length, 0);
  assert.ok(
    host.logs.some((m) => m.includes("failing open")),
    "expected a fail-open log line, got: " + host.logs.join(" | "),
  );
});

// Idle poll (D-L2): the 30 s tick engages only past the timeout,
// and only with a passcode, unlocked, and a desktop showing.
check("idle poll: engages once idle >= timeout*60", async () => {
  const host = fakeHost({ idleSecs: 420 }); // 7 min, the default
  const t = triggers.createLockTriggers(host.deps);
  const stop = t.startIdlePoll(() => true);
  host.clock.runAll();
  assert.deepEqual(host.engageCalls, ["sevyn lock"]);
  stop();
});
check("idle poll: quiet below the timeout", async () => {
  const host = fakeHost({ idleSecs: 419 });
  const t = triggers.createLockTriggers(host.deps);
  const stop = t.startIdlePoll(() => true);
  host.clock.runAll();
  assert.deepEqual(host.engageCalls, []);
  stop();
});
check("idle poll: quiet when the timeout is 0 (never)", async () => {
  const host = fakeHost({ idleSecs: 99999, lockTimeout: "0" });
  const t = triggers.createLockTriggers(host.deps);
  const stop = t.startIdlePoll(() => true);
  host.clock.runAll();
  assert.deepEqual(host.engageCalls, []);
  stop();
});
check("idle poll: quiet with no passcode", async () => {
  const host = fakeHost({ idleSecs: 99999, passcode: "no" });
  const t = triggers.createLockTriggers(host.deps);
  const stop = t.startIdlePoll(() => true);
  host.clock.runAll();
  assert.deepEqual(host.engageCalls, []);
  stop();
});
check("idle poll: quiet when the lock state is unknown (null)", async () => {
  const host = fakeHost({ idleSecs: 99999, locked: null });
  const t = triggers.createLockTriggers(host.deps);
  const stop = t.startIdlePoll(() => true);
  host.clock.runAll();
  assert.deepEqual(host.engageCalls, []);
  // The next tick re-asks: once known-unlocked it engages.
  host.locked = false;
  host.clock.runAll();
  assert.deepEqual(host.engageCalls, ["sevyn lock"]);
  stop();
});
check("idle poll: quiet when already locked", async () => {
  const host = fakeHost({ idleSecs: 99999, locked: true });
  const t = triggers.createLockTriggers(host.deps);
  const stop = t.startIdlePoll(() => true);
  host.clock.runAll();
  assert.deepEqual(host.engageCalls, []);
  stop();
});
check("idle poll: quiet when the idle clock is unknown (-1)", async () => {
  const host = fakeHost({ idleSecs: -1 });
  const t = triggers.createLockTriggers(host.deps);
  const stop = t.startIdlePoll(() => true);
  host.clock.runAll();
  assert.deepEqual(host.engageCalls, []);
  stop();
});
check(
  "idle poll: quiet while onboarding is showing, live once the desktop mounts",
  async () => {
    const host = fakeHost({ idleSecs: 99999 });
    const t = triggers.createLockTriggers(host.deps);
    let desktop = false;
    const stop = t.startIdlePoll(() => desktop);
    host.clock.runAll();
    assert.deepEqual(host.engageCalls, []);
    desktop = true;
    host.clock.runAll();
    assert.deepEqual(host.engageCalls, ["sevyn lock"]);
    stop();
  },
);
check("idle poll: stop() cancels the next tick", async () => {
  const host = fakeHost({ idleSecs: 99999 });
  const t = triggers.createLockTriggers(host.deps);
  const stop = t.startIdlePoll(() => true);
  stop();
  host.clock.runAll();
  assert.deepEqual(host.engageCalls, []);
});
check(
  "idle poll: re-reads the timeout every tick (a Settings change takes effect)",
  async () => {
    const host = fakeHost({ idleSecs: 300 }); // 5 min
    const t = triggers.createLockTriggers(host.deps);
    const stop = t.startIdlePoll(() => true);
    host.lockTimeout = "7";
    host.clock.runAll(); // 5 min < 7 min: quiet
    assert.deepEqual(host.engageCalls, []);
    host.lockTimeout = "5";
    host.clock.runAll(); // 5 min >= 5 min: engages
    assert.deepEqual(host.engageCalls, ["sevyn lock"]);
    stop();
  },
);

// Engage: a fast failure (exit 1) retries once after 5 s; the
// expected 124 (deadline kill, the client carries on) does not.
(async () => {
  await checkAsync("engage: fast failure retries once, then stops", async () => {
    const host = fakeHost({ engageCode: 1 });
    const t = triggers.createLockTriggers(host.deps);
    t.checkBootLock(true);
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(host.engageCalls, ["sevyn lock"]);
    assert.equal(host.clock.timers.length, 1);
    assert.equal(host.clock.timers[0].ms, 5000);
    host.clock.runAll();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(host.engageCalls, ["sevyn lock", "sevyn lock"]);
    assert.equal(host.clock.timers.length, 0);
  });
  await checkAsync("engage: 124 (deadline kill) is success, no retry", async () => {
    const host = fakeHost({ engageCode: 124 });
    const t = triggers.createLockTriggers(host.deps);
    t.checkBootLock(true);
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(host.engageCalls, ["sevyn lock"]);
    assert.equal(host.clock.timers.length, 0);
  });
  await checkAsync("engage: a slow failure (past 5 s) does not retry", async () => {
    const host = fakeHost({ engageCode: 1, deferEngage: true });
    const t = triggers.createLockTriggers(host.deps);
    t.checkBootLock(true);
    assert.deepEqual(host.engageCalls, ["sevyn lock"]);
    host.advance(6000);
    host.resolveEngage();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(host.clock.timers.length, 0);
  });

  console.log("lock-triggers-test: " + passed + " checks passed");
  process.exit(0);
})();
