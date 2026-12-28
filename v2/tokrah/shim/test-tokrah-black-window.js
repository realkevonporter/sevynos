"use strict";
// Tokrah build46 black-window regression (2026-12-28, GF65 photo:
// window opens pure black). Two proven root causes, both SevynOS-side:
//  1. queueMicrotask infinite recursion: env.js installs
//     globalThis.queueMicrotask = Promise.then; vendored setUpTimers
//     polyfillGlobal then replaces the global with rn-core's
//     microtasksModule().queueMicrotask, which delegated back to
//     globalThis.queueMicrotask (marker never set, host defines
//     none) — unbounded self-call on first React scheduler flush,
//     RangeError before any Fabric commit, presents=0.
//  2. expo-updates unmapped: real package throws at module scope
//     (requireNativeModule('ExpoUpdates')); Tokrah ErrorBoundary
//     imports it and _layout renders it first — fatal black.
// Run: node v2/tokrah/shim/test-tokrah-black-window.js
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..", "..", "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // --- 1. polyfillGlobal simulation, both rn-core copies ------------
  for (const rel of [
    "v2/tokrah/shim/rn-core.js",
    "v2/app-build/stubs/rn-core.js",
  ]) {
    const core = require(path.join(root, rel));
    const mod = core.microtasksModule();
    const saved = globalThis.queueMicrotask;
    try {
      // env.js step: Promise-based global (host defines none).
      globalThis.queueMicrotask = (fn) => Promise.resolve().then(fn);
      // setUpTimers polyfillGlobal step: global becomes the shim.
      globalThis.queueMicrotask = mod.queueMicrotask;
      let fired = 0;
      // Must not recurse (pre-fix: RangeError synchronously here).
      globalThis.queueMicrotask(() => {
        fired++;
      });
      mod.queueMicrotask(() => {
        fired++;
      });
      await sleep(30);
      assert.equal(fired, 2, rel + ": both callbacks fired exactly once");
      assert.throws(() => mod.queueMicrotask(null), TypeError);
    } finally {
      globalThis.queueMicrotask = saved;
    }
    console.log("ok - no queueMicrotask recursion after polyfillGlobal: " + rel);
  }

  // --- 1b. captured-channel safety: fresh rn-core loads --------------
  // (a) Only a promise/setimmediate-style polyfill Promise exists at
  // load and setUpTimers then installs the module as the global:
  // scheduling must poison the channel and degrade to a macrotask,
  // exactly-once, never recurse. (b) env.js captured the native
  // Promise and marked its shim: real microtask ordering (before
  // timers) with no recursion.
  for (const rel of ["v2/tokrah/shim/rn-core.js", "v2/app-build/stubs/rn-core.js"]) {
    const corePath = path.join(root, rel);
    const savedQM = globalThis.queueMicrotask;
    const savedPromise = globalThis.Promise;
    const savedNative = globalThis.__sevynNativePromise;
    try {
      for (const scenario of ["polyfill", "env-capture"]) {
        delete require.cache[corePath];
        delete globalThis.__sevynNativePromise;
        if (scenario === "polyfill") {
          delete globalThis.queueMicrotask;
          const RealPromise = savedPromise;
          globalThis.Promise = class extends RealPromise {
            static resolve(v) {
              const p = super.resolve(v);
              p.then = (cb) => {
                setImmediate(() => cb(v));
                return p;
              };
              return p;
            }
          };
        } else {
          globalThis.__sevynNativePromise = savedPromise;
          const shim = (fn) => savedPromise.resolve().then(fn);
          shim.__sevynQueueMicrotaskShim = true;
          globalThis.queueMicrotask = shim;
          globalThis.Promise = savedPromise;
        }
        const core = require(corePath);
        const mod = core.microtasksModule();
        globalThis.queueMicrotask = mod.queueMicrotask;
        globalThis.setImmediate = (cb) => globalThis.queueMicrotask(cb);
        let fired = 0;
        const order = [];
        setTimeout(() => order.push("timer"), 0);
        mod.queueMicrotask(() => {
          fired++;
          order.push("micro");
        });
        mod.queueMicrotask(() => {
          fired++;
        });
        await sleep(50);
        assert.equal(fired, 2, rel + " " + scenario + ": exactly-once");
        assert.deepEqual(
          order,
          scenario === "env-capture" ? ["micro", "timer"] : ["timer", "micro"],
          rel + " " + scenario + ": ordering",
        );
        console.log("ok - microtask channel " + scenario + ": " + rel);
      }
    } finally {
      globalThis.queueMicrotask = savedQM;
      globalThis.Promise = savedPromise;
      if (savedNative) globalThis.__sevynNativePromise = savedNative;
      else delete globalThis.__sevynNativePromise;
      delete require.cache[corePath];
    }
  }

  // --- 2. expo-updates stub, both copies byte-identical -------------
  const a = fs.readFileSync(path.join(__dirname, "stub-expo-updates.js"));
  const b = fs.readFileSync(
    path.join(root, "v2/app-build/stubs/stub-expo-updates.js"),
  );
  assert.ok(a.equals(b), "stub-expo-updates copies byte-identical");
  const coreA = fs.readFileSync(path.join(__dirname, "rn-core.js"));
  const coreB = fs.readFileSync(
    path.join(root, "v2/app-build/stubs/rn-core.js"),
  );
  assert.ok(coreA.equals(coreB), "rn-core copies byte-identical");
  console.log("ok - parity stub-expo-updates + rn-core");

  const Updates = require("./stub-expo-updates.js");
  assert.equal(Updates.isEnabled, false);
  assert.equal(Updates.isEmbeddedLaunch, true);
  assert.equal(Updates.isEmergencyLaunch, false);
  assert.equal(Updates.updateId, null);
  assert.equal(Updates.channel, null);
  assert.equal(Updates.checkAutomatically, "NEVER");
  assert.deepEqual(Updates.manifest, {});
  for (const name of [
    "reloadAsync",
    "checkForUpdateAsync",
    "fetchUpdateAsync",
    "getExtraParamsAsync",
    "setExtraParamAsync",
    "readLogEntriesAsync",
    "clearLogEntriesAsync",
  ]) {
    await assert.rejects(
      Updates[name](),
      (e) => e && e.code === "ERR_SEVYNOS_UNSUPPORTED",
      name + " rejects ERR_SEVYNOS_UNSUPPORTED (no fake success)",
    );
  }
  console.log("ok - expo-updates disabled state + honest rejects");

  // Listener registration: real unsubscribe, idempotent, never fires.
  let calls = 0;
  const sub = Updates.addListener(() => {
    calls++;
  });
  const sub2 = Updates.addUpdatesStateChangeListener(() => {
    calls++;
  });
  assert.equal(typeof sub.remove, "function");
  sub.remove();
  sub.remove();
  sub2.remove();
  await sleep(10);
  assert.equal(calls, 0);
  const state = Updates.useUpdates();
  assert.equal(state.isUpdateAvailable, false);
  assert.equal(state.isUpdatePending, false);
  assert.equal(state.currentlyRunning.isEmbeddedLaunch, true);
  console.log("ok - expo-updates listeners + useUpdates disabled state");

  // --- wiring: both metro configs + esbuild alias map the stub ------
  for (const rel of [
    "v2/tokrah/metro.config.js",
    "v2/app-build/metro.config.js",
    "v2/app-build/build-user-app.mjs",
  ]) {
    const src = fs.readFileSync(path.join(root, rel), "utf8");
    assert.match(
      src,
      /"expo-updates":\s*(?:join\([^)]*,\s*)?"stub-expo-updates\.js"/,
      rel + " maps expo-updates to the stub",
    );
  }
  console.log("ok - expo-updates mapped in tokrah + app-build configs");
  console.log("tokrah black-window regression: ok");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
