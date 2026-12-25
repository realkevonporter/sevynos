"use strict";
// Unit tests for Sevyn Runner pure logic (v2/apps/src/runner/runner.ts):
// game step (steer/jump/collision/score/pause) and tester state
// mapping (permission/error/empty/connected, pad-event merge).
// Bundled with esbuild like solitaire-test.js.
// Run: node test/runner-test.js   (from v2/apps, after install)
const assert = require("node:assert/strict");
const esbuild = require("esbuild");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-runner-test-"));
const entry = path.join(tmpDir, "entry.mjs");
const bundle = path.join(tmpDir, "bundle.cjs");
fs.writeFileSync(
  entry,
  "export * as run from " +
    JSON.stringify(path.join(__dirname, "..", "src", "runner", "runner.ts")) +
    ";\n",
);
esbuild.buildSync({
  entryPoints: [entry],
  bundle: true,
  format: "cjs",
  platform: "node",
  outfile: bundle,
  logLevel: "silent",
});
const { run } = require(bundle);

function pad(over = {}) {
  return {
    index: 0,
    name: "Xbox Wireless Controller",
    buttons: new Array(17).fill(false),
    buttonValues: new Array(17).fill(0),
    axes: [0, 0, 0, 0],
    ...over,
  };
}
function running(over = {}) {
  return { ...run.newRunner(7), status: "running", ...over };
}

// --- tester states -------------------------------------------------
check("tester: no permission is honest, no fake pad", () => {
  const s = run.testerStatus(false, null, []);
  assert.equal(s.kind, "no-permission");
  assert.match(s.message, /gamepad/);
});
check("tester: daemon error surfaces verbatim", () => {
  const s = run.testerStatus(true, "connect refused", []);
  assert.equal(s.kind, "error");
  assert.match(s.message, /connect refused/);
});
check("tester: daemon up, no pads", () => {
  assert.equal(run.testerStatus(true, null, []).kind, "no-pads");
});
check("tester: connected counts pads", () => {
  const s = run.testerStatus(true, null, [pad(), pad({ index: 1 })]);
  assert.equal(s.kind, "connected");
  assert.match(s.message, /2 controllers/);
});
check("formatAxis clamps and signs", () => {
  assert.equal(run.formatAxis(0), "+0.00");
  assert.equal(run.formatAxis(-0.5), "-0.50");
  assert.equal(run.formatAxis(4), "+1.00");
  assert.equal(run.formatAxis(undefined), "+0.00");
});

// --- pad input ------------------------------------------------------
check("steer: dpad wins, stick deadzone applies", () => {
  const left = pad();
  left.buttons[14] = true;
  assert.equal(run.steerFromPad(left), -1);
  assert.equal(run.steerFromPad(pad({ axes: [0.2, 0, 0, 0] })), 0);
  assert.equal(run.steerFromPad(pad({ axes: [0.9, 0, 0, 0] })), 1);
  assert.equal(run.steerFromPad(null), 0);
});
check("input: A/Start/B are edge-triggered", () => {
  const held = pad();
  held.buttons[0] = true;
  held.buttons[9] = true;
  const first = run.inputFromPad(held, null);
  assert.equal(first.jump, true);
  assert.equal(first.pause, true);
  const second = run.inputFromPad(held, held.buttons);
  assert.equal(second.jump, false);
  assert.equal(second.pause, false);
  assert.equal(run.inputFromPad(null, null).back, false);
});
check("applyPadEvent: watch/connect/state/disconnect", () => {
  let pads = run.applyPadEvent([], { type: "watch", pads: [pad()] });
  assert.equal(pads.length, 1);
  pads = run.applyPadEvent(pads, {
    type: "connected",
    pad: pad({ index: 1 }),
  });
  assert.deepEqual(
    pads.map((p) => p.index),
    [0, 1],
  );
  const pressed = new Array(17).fill(false);
  pressed[0] = true;
  pads = run.applyPadEvent(pads, {
    type: "state",
    index: 1,
    buttonPressed: pressed,
    axes: [0.5, 0, 0, 0],
  });
  assert.equal(pads[1].buttons[0], true);
  assert.equal(pads[1].axes[0], 0.5);
  assert.equal(pads[0].buttons[0], false);
  pads = run.applyPadEvent(pads, { type: "disconnected", index: 0 });
  assert.deepEqual(
    pads.map((p) => p.index),
    [1],
  );
  // Unknown event never fabricates a pad.
  assert.equal(run.applyPadEvent([], { type: "bogus" }).length, 0);
});

// --- game -----------------------------------------------------------
check("new game is ready, centred, empty track", () => {
  const g = run.newRunner();
  assert.equal(g.status, "ready");
  assert.equal(g.lane, 1);
  assert.equal(g.obstacles.length, 0);
});
check("step does nothing until running / while paused", () => {
  const g = run.newRunner();
  assert.equal(run.stepRunner(g, 0.05, { steer: 1, jump: true }), g);
  const paused = run.togglePause(running());
  assert.equal(paused.status, "paused");
  assert.equal(run.stepRunner(paused, 0.05, { steer: 0, jump: false }), paused);
  assert.equal(run.togglePause(paused).status, "running");
});
check("steer moves target lane, clamped to track", () => {
  let g = running();
  g = run.stepRunner(g, 0.016, { steer: -1, jump: false });
  assert.equal(g.lane, 0);
  g = run.stepRunner(g, 0.016, { steer: -1, jump: false });
  assert.equal(g.lane, 0);
  // Smoothed position follows.
  for (let i = 0; i < 30; i++) {
    g = run.stepRunner(g, 0.016, { steer: 0, jump: false });
  }
  assert.ok(Math.abs(g.playerX - 0) < 0.01);
});
check("jump rises above clear height then lands", () => {
  let g = running({ nextSpawnIn: 99 });
  g = run.stepRunner(g, 0.016, { steer: 0, jump: true });
  let peak = g.jumpY;
  for (let i = 0; i < 80 && (g.jumpY > 0 || g.vy !== 0); i++) {
    g = run.stepRunner(g, 0.016, { steer: 0, jump: false });
    peak = Math.max(peak, g.jumpY);
  }
  assert.ok(peak > run.CLEAR_HEIGHT, "peak " + peak);
  assert.equal(g.jumpY, 0);
  assert.equal(g.vy, 0);
});
check("collision ends the game in the same lane", () => {
  const g = running({
    obstacles: [{ id: 1, lane: 1, z: 0.95, passed: false }],
  });
  const after = run.stepRunner(g, 0.016, { steer: 0, jump: false });
  assert.equal(after.status, "over");
});
check("jumping clear or dodging avoids collision, pass scores", () => {
  const jumping = running({
    jumpY: 0.8,
    vy: 0.5,
    obstacles: [{ id: 1, lane: 1, z: 0.95, passed: false }],
  });
  assert.equal(
    run.stepRunner(jumping, 0.016, { steer: 0, jump: false }).status,
    "running",
  );
  let dodged = running({
    lane: 0,
    playerX: 0,
    obstacles: [{ id: 1, lane: 2, z: 1.05, passed: false }],
  });
  const before = dodged.score;
  dodged = run.stepRunner(dodged, 0.1, { steer: 0, jump: false });
  assert.equal(dodged.status, "running");
  assert.ok(dodged.score >= before + 25, "pass bonus");
});
check("obstacles spawn deterministically, one free lane always", () => {
  let a = running();
  let b = running();
  for (let i = 0; i < 600; i++) {
    // Keep the player jumping/dodging clear of collisions by
    // parking in a lane with no near obstacle each step.
    const dodge = (g) => {
      const near = g.obstacles.find((o) => o.z > 0.7 && o.z < 1.1);
      if (near && near.lane === g.lane) {
        return { steer: g.lane === 0 ? 1 : -1, jump: true };
      }
      return { steer: 0, jump: false };
    };
    a = run.stepRunner(a, 0.016, dodge(a));
    b = run.stepRunner(b, 0.016, dodge(b));
    const lanesAtZ = new Set(a.obstacles.filter((o) => o.z > 0.9).map((o) => o.lane));
    assert.ok(lanesAtZ.size < 3, "never a full wall");
  }
  assert.deepEqual(
    a.obstacles.map((o) => [o.lane, o.z.toFixed(4)]),
    b.obstacles.map((o) => [o.lane, o.z.toFixed(4)]),
  );
  assert.ok(a.score > 0);
  assert.ok(a.speed > 0.55, "speed ramps");
});
check("restart from game over resets score and track", () => {
  const over = { ...running(), status: "over", score: 500 };
  const again = run.startRunner(over);
  assert.equal(again.status, "running");
  assert.equal(again.score, 0);
  assert.equal(again.obstacles.length, 0);
});
check("step is pure: input state not mutated", () => {
  const g = running({
    obstacles: [{ id: 1, lane: 0, z: 0.5, passed: false }],
  });
  run.stepRunner(g, 0.05, { steer: 1, jump: true });
  assert.equal(g.lane, 1);
  assert.equal(g.obstacles[0].z, 0.5);
});

// --- wiring guards ----------------------------------------------------
check("bundle wiring: Fabric embed, manifest permissions, version", () => {
  const bundles = fs.readFileSync(path.join(__dirname, "..", "make-bundles.py"), "utf8");
  assert.match(bundles, /--runner-hbc/);
  assert.match(bundles, /"id": "runner"/);
  assert.match(bundles, /"name": "Sevyn Runner"/);
  assert.match(bundles, /"version": "1.1.0"/);
  assert.match(bundles, /"permissions": \["gamepad", "browser", "cli.exec"\]/);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "src", "runner", "manifest.json"), "utf8"),
  );
  assert.equal(manifest.renderer, "fabric");
  assert.deepEqual(manifest.permissions, ["gamepad", "browser", "cli.exec"]);
  const ui = fs.readFileSync(
    path.join(__dirname, "..", "src", "runner", "RunnerApp.tsx"), "utf8");
  assert.match(ui, /getGamepads/);
  assert.match(ui, /subscribeGamepad/);
  assert.match(ui, /SevynWebView/);
  assert.match(ui, /games\.sevynos\.org\/runner/);
  assert.match(ui, /sevyn web open-tab/);
  assert.doesNotMatch(ui, /Sevyn\.onKey\(/);
});

console.log(`\nrunner units: ${passed} checks passed`);
