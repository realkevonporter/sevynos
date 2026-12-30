"use strict";
// Unit tests for Sevyn Runner pure logic (v2/apps/src/runner/runner.ts):
// game step (steer/jump/collision/score/pause) and tester state
// mapping (permission/error/empty/connected, pad-event merge).
// Bundled with esbuild like solitaire-test.js.
// Run: node test/runner-test.js   (from v2/apps, after install)
const assert = require("node:assert/strict");
const esbuild = require("esbuild");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

// The engine TS API lives in realkevonporter/sevyn-game-engine
// (split 2026-12-25); fetch the pinned tree (digest-verified,
// SEVYN_GAME_ENGINE_SRC overrides with a local checkout) instead
// of importing a vendored copy.
const engineTree = execFileSync(
  "sh",
  [path.join(__dirname, "..", "..", "image", "fetch-game-engine.sh"), "tree"],
  { encoding: "utf8" },
).trim();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-runner-test-"));
const entry = path.join(tmpDir, "entry.mjs");
const bundle = path.join(tmpDir, "bundle.cjs");
fs.writeFileSync(
  entry,
  "export * as run from " +
    JSON.stringify(path.join(__dirname, "..", "src", "runner", "runner.ts")) +
    ";\nexport * as eng from " +
    JSON.stringify(path.join(engineTree, "ts", "engine.ts")) +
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
const { run, eng } = require(bundle);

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
  assert.match(bundles, /"version": "1.4.0"/);
  assert.match(bundles, /"permissions": \["gamepad", "game", "browser", "cli.exec"\]/);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "src", "runner", "manifest.json"), "utf8"),
  );
  assert.equal(manifest.renderer, "fabric");
  assert.deepEqual(manifest.permissions, ["gamepad", "game", "browser", "cli.exec"]);
  const ui = fs.readFileSync(
    path.join(__dirname, "..", "src", "runner", "RunnerApp.tsx"),
    "utf8",
  );
  assert.match(ui, /getGamepads/);
  assert.match(ui, /subscribeGamepad/);
  assert.match(ui, /SevynWebView/);
  assert.match(ui, /games\.sevynos\.org\/runner/);
  assert.match(ui, /sevyn web open-tab/);
  assert.doesNotMatch(ui, /Sevyn\.onKey\(/);
});

// --- native engine slice (@sevynos/game-engine ts/engine.ts) -----
function nativeRunning(seed = 7) {
  const s = eng.newNativeRunner(seed, 0);
  eng.advanceNative(s, 0, { ...eng.NO_INPUT, start: true });
  return s;
}
check("native: determinism — same seed, same track and score", () => {
  const a = nativeRunning(42);
  const b = nativeRunning(42);
  for (let i = 0; i < 360; i++) {
    eng.advanceNative(a, eng.FIXED_DT, eng.NO_INPUT);
    eng.advanceNative(b, eng.FIXED_DT, eng.NO_INPUT);
  }
  assert.equal(a.status, b.status);
  assert.equal(eng.nativeScore(a), eng.nativeScore(b));
  assert.deepEqual(
    a.entities.map((e) => [e.kind, e.z.toFixed(4)]),
    b.entities.map((e) => [e.kind, e.z.toFixed(4)]),
  );
});
check("native: every row leaves a free lane; long run survives", () => {
  const s = nativeRunning(7);
  for (let i = 0; i < 60 * 30 && s.status === "running"; i++) {
    const rows = new Map();
    for (const e of s.entities) {
      if (e.kind.startsWith("obstacle")) {
        const key = Math.round(e.z * 10);
        rows.set(key, (rows.get(key) || 0) + 1);
      }
    }
    for (const n of rows.values()) assert.ok(n < 3, "row blocked all lanes");
    const blocked = new Set(
      s.entities
        .filter((e) => e.kind.startsWith("obstacle") && e.z > -16 && e.z < 2)
        .map((e) => eng.LANE_X.indexOf(e.x)),
    );
    const free = [0, 1, 2].find((l) => !blocked.has(l));
    const steer = free === undefined || free === s.lane ? 0 : free < s.lane ? -1 : 1;
    eng.advanceNative(s, eng.FIXED_DT, {
      ...eng.NO_INPUT,
      steer,
      jump: true,
      slide: true,
    });
  }
  assert.ok(s.distance > 100, "distance " + s.distance);
});
check("native: low=jump, high=slide, full=crash", () => {
  const cases = [
    ["obstacle-low", { jump: true }, true],
    ["obstacle-low", {}, false],
    ["obstacle-high", { slide: true }, true],
    ["obstacle-high", {}, false],
    ["obstacle-full", { jump: true }, false],
  ];
  for (const [kind, act, survives] of cases) {
    const s = nativeRunning(3);
    s.entities.push({ id: 999, kind, x: 0, y: 0, z: -6 });
    let acted = false;
    for (let i = 0; i < 120 && s.status === "running"; i++) {
      const near = s.entities.some((e) => e.kind === kind && e.z > -5.2);
      const input = near && !acted ? { ...eng.NO_INPUT, ...act } : eng.NO_INPUT;
      if (near) acted = true;
      eng.advanceNative(s, eng.FIXED_DT, input);
    }
    assert.equal(s.status !== "over", survives, kind + " survives=" + survives);
  }
});
check("native: coin +25, score = floor(distance) + coins*25, speed 14 ramps", () => {
  const s = nativeRunning(5);
  assert.equal(s.speed, 14);
  s.entities.push({ id: 998, kind: "coin", x: 0, y: 0.9, z: -3 });
  for (let i = 0; i < 30; i++) eng.advanceNative(s, eng.FIXED_DT, eng.NO_INPUT);
  assert.equal(s.coins, 1);
  assert.equal(eng.nativeScore(s), Math.floor(s.distance) + 25);
  assert.ok(s.speed > 14);
});
check("native: draw-list painter-sorted with player; pause holds distance", () => {
  const s = nativeRunning(11);
  for (let i = 0; i < 120; i++) eng.advanceNative(s, eng.FIXED_DT, eng.NO_INPUT);
  const quads = eng.nativeDrawList(s, 960, 640);
  assert.ok(quads.length > 40);
  for (let i = 1; i < quads.length; i++) assert.ok(quads[i - 1].z <= quads[i].z);
  assert.ok(quads.some((q) => q.color === "#2563eb"));
  eng.advanceNative(s, 0, { ...eng.NO_INPUT, pause: true });
  const d = s.distance;
  for (let i = 0; i < 60; i++) eng.advanceNative(s, eng.FIXED_DT, eng.NO_INPUT);
  assert.equal(s.distance, d);
});
check("native wiring: Native tab beside Embed + Tester", () => {
  const ui = fs.readFileSync(
    path.join(__dirname, "..", "src", "runner", "RunnerApp.tsx"),
    "utf8",
  );
  assert.match(ui, /label="Native"/);
  assert.match(ui, /label="Embed"/);
  assert.match(ui, /label="Tester"/);
  const native = fs.readFileSync(
    path.join(__dirname, "..", "src", "runner", "NativeRunner.tsx"),
    "utf8",
  );
  assert.match(native, /getGamepads/);
  assert.match(native, /GamepadButton\.A/);
  assert.match(native, /runnerBest/);
});

check("slice3: drawListJson shape for sevyn-gamed (material+phase)", () => {
  const s = nativeRunning(3);
  const quads = eng.nativeDrawList(s, 800, 600);
  const parsed = JSON.parse(eng.drawListJson(quads, 800, 600));
  assert.equal(parsed.w, 800);
  assert.equal(parsed.h, 600);
  assert.equal(parsed.quads.length, quads.length);
  for (const q of parsed.quads) {
    assert.equal(q.length, 9);
    assert.match(q[4], /^#[0-9a-f]{6}([0-9a-f]{2})?$/);
    assert.ok(Number.isInteger(q[7]) && q[7] >= 0 && q[7] <= 13, "material id");
  }
  const mats = new Set(parsed.quads.map((q) => q[7]));
  for (const m of [
    eng.Material.Asphalt,
    eng.Material.Grass,
    eng.Material.Sky,
    eng.Material.Player,
  ])
    assert.ok(mats.has(m), "material " + m + " present");
});
check("slice2: arrow keys + WASD map, unused keys null", () => {
  assert.deepEqual(eng.keyToInput(105), { steer: -1 }); // Left
  assert.deepEqual(eng.keyToInput(106), { steer: 1 }); // Right
  assert.deepEqual(eng.keyToInput(103), { jump: true, start: true }); // Up
  assert.deepEqual(eng.keyToInput(108), { slide: true }); // Down
  assert.deepEqual(eng.keyToInput(30), { steer: -1 }); // A
  assert.deepEqual(eng.keyToInput(57), { jump: true, start: true }); // Space
  assert.equal(eng.keyToInput(48), null); // B unused
});
check("slice2: surface label honest (software + fallback)", () => {
  assert.match(
    eng.surfaceLabel({ ok: true, backend: "Gl", device: "llvmpipe", software: true }),
    /wgpu Gl.*llvmpipe.*software/,
  );
  assert.match(
    eng.surfaceLabel({ ok: true, backend: "Vulkan", device: "RTX", software: false }),
    /GPU/,
  );
  assert.match(
    eng.surfaceLabel({ ok: false, error: "no adapter" }),
    /no wgpu adapter: no adapter/,
  );
  assert.match(
    eng.surfaceLabel({
      ok: false,
      code: "game-unavailable",
      error: "Cannot reach the game service.",
    }),
    /game service unreachable — retrying/,
  );
  assert.match(
    eng.surfaceLabel({ ok: false, code: "probing", error: "probing" }),
    /probing GPU adapter — retrying/,
  );
});
check("slice2 wiring: wgpu surface, rumble, arrows, no capture field", () => {
  const native = fs.readFileSync(
    path.join(__dirname, "..", "src", "runner", "NativeRunner.tsx"),
    "utf8",
  );
  assert.match(native, /SevynGameView/);
  assert.match(native, /gameRender/);
  assert.match(native, /rumbleGamepad/);
  assert.match(native, /Sevyn\.onKey/);
  assert.doesNotMatch(native, /tap for WASD/);
  const app = fs.readFileSync(
    path.join(__dirname, "..", "src", "runner", "RunnerApp.tsx"),
    "utf8",
  );
  assert.match(app, /Test rumble/);
});

// --- slice 3: materials / juice / physics-lite / audio ---------
check("slice3: coin burst particles + landing squash + events", () => {
  const s = nativeRunning(5);
  s.entities.push({ id: 997, kind: "coin", x: 0, y: 0.9, z: -1 });
  let burst = false;
  for (let i = 0; i < 30; i++) {
    eng.advanceNative(s, eng.FIXED_DT, eng.NO_INPUT);
    if (s.coinEvent && s.entities.filter((e) => e.kind === "particle").length >= 8)
      burst = true;
  }
  assert.ok(burst, "coin particle burst");
  const j = nativeRunning(5);
  eng.advanceNative(j, eng.FIXED_DT, { ...eng.NO_INPUT, jump: true });
  assert.equal(j.jumpEvent, true);
  let landed = false;
  for (let i = 0; i < 90 && !landed; i++) {
    eng.advanceNative(j, eng.FIXED_DT, eng.NO_INPUT);
    if (j.landEvent) {
      landed = true;
      assert.ok(j.squashLeft > 0, "landing squash");
    }
  }
  assert.ok(landed);
});
check("slice3: buffered jump + slam slide + spring lane", () => {
  const j = nativeRunning(7);
  eng.advanceNative(j, eng.FIXED_DT, { ...eng.NO_INPUT, jump: true });
  let pressed = false;
  let rejumped = false;
  for (let i = 0; i < 90; i++) {
    const press = !pressed && j.playerY > 0 && j.playerY < 0.55 && j.vy < 0;
    if (press) pressed = true;
    eng.advanceNative(j, eng.FIXED_DT, { ...eng.NO_INPUT, jump: press });
    if (pressed && j.jumpEvent) {
      rejumped = true;
      break;
    }
  }
  assert.ok(rejumped, "buffered jump fires on landing");
  const r = nativeRunning(7);
  eng.advanceNative(r, eng.FIXED_DT, { ...eng.NO_INPUT, steer: 1 });
  for (let i = 0; i < 40; i++) {
    eng.advanceNative(r, eng.FIXED_DT, eng.NO_INPUT);
    assert.ok(r.playerX <= 2.2 + 1e-4, "spring no overshoot");
  }
  assert.equal(r.playerX, 2.2);
});
check("slice3: swept AABB cannot tunnel; FOV kicks with speed", () => {
  const player = eng.aabbFromBase(0, 0, 0, 0.72, 1.64, 0.7);
  const obstacle = eng.aabbFromBase(0, 0, -3, 1.9, 0.85, 0.6);
  assert.ok(
    eng.sweptToi(obstacle, [0, 0, 360], player, [0, 0, 0], eng.FIXED_DT) !== null,
  );
  const side = eng.aabbFromBase(2.2, 0, -3, 1.9, 0.85, 0.6);
  assert.equal(eng.sweptToi(side, [0, 0, 360], player, [0, 0, 0], eng.FIXED_DT), null);
  const s = nativeRunning(7);
  assert.ok(Math.abs(eng.nativeFov(s) - 62) < 0.01);
  s.speed = eng.MAX_SPEED;
  assert.ok(eng.nativeFov(s) > 67);
});
check("slice3: procedural audio synth + honest states", () => {
  for (const name of Object.keys(eng.SOUND_DURATIONS)) {
    const pcm = eng.synthPcm(name, 1);
    let peak = 0;
    for (const v of pcm) peak = Math.max(peak, Math.abs(v));
    // Wave 5 sane defaults: quiet beds/coast bands are
    // allowed to be quiet; nothing peaks near full scale.
    assert.ok(peak > 0.1 && peak <= 0.82, name + " peak " + peak);
    const wav = eng.synthWavBytes(name, 0.9);
    assert.equal(String.fromCharCode(...wav.slice(0, 4)), "RIFF");
    assert.equal(wav.length, 44 + pcm.length * 2);
  }
  const audio = eng.newGameAudio();
  assert.equal(eng.planSound(audio, "coin").ok, true);
  audio.muted = true;
  assert.equal(eng.planSound(audio, "coin").ok, false);
  assert.match(eng.audioLabel(audio), /Sound off/);
  audio.muted = false;
  audio.unavailable = "no audiod";
  assert.match(eng.audioLabel(audio), /unavailable/);
  assert.equal(eng.keyToAudioAction(50), "mute");
  assert.equal(
    eng.soundAssetPath("runner", "coin"),
    "/var/lib/sevyn/apps/runner/assets/sounds/coin.wav",
  );
});
check("slice3: bundled sound WAVs match synth durations", () => {
  const dir = path.join(__dirname, "..", "assets", "runner");
  // Runner bundles its own 8 sounds (make-bundles.py runner
  // expected set); the rest of the catalog is Underground's.
  const runnerSounds = ["coin", "jump", "slide", "land", "crash", "ui", "start", "loop"];
  for (const name of runnerSounds) {
    const file = eng.SOUND_FILES[name];
    const data = fs.readFileSync(path.join(dir, file));
    assert.equal(data.subarray(0, 4).toString(), "RIFF", file);
    const expected = 44 + Math.round(eng.SOUND_DURATIONS[name] * eng.SAMPLE_RATE) * 2;
    assert.equal(data.length, expected, file + " size");
  }
});
check("slice3 wiring: audio in NativeRunner, bundle", () => {
  const native = fs.readFileSync(
    path.join(__dirname, "..", "src", "runner", "NativeRunner.tsx"),
    "utf8",
  );
  assert.match(native, /audioPlay/);
  assert.match(native, /soundAssetPath/);
  assert.match(native, /toggleMute/);
  assert.match(native, /engine completion/);
  const bundles = fs.readFileSync(path.join(__dirname, "..", "make-bundles.py"), "utf8");
  assert.match(bundles, /"build": 8/);
  assert.match(bundles, /assets\/sounds/);
});

check("slice4: glTF coin mesh instances + frame JSON", () => {
  const s = nativeRunning(7);
  for (let i = 0; i < 240; i++) eng.advanceNative(s, eng.FIXED_DT, eng.NO_INPUT);
  const meshes = eng.coinMeshInstances(s, eng.coinModelPath("runner"));
  assert.ok(meshes.length > 0, "coins on track");
  assert.equal(meshes[0].model, "/var/lib/sevyn/apps/runner/assets/models/coin.glb");
  const quads = eng.nativeDrawList(s, 960, 640);
  assert.ok(quads.some((q) => q.material === eng.Material.Coin));
  const filtered = eng.withoutCoinQuads(quads);
  assert.ok(!filtered.some((q) => q.material === eng.Material.Coin));
  assert.ok(filtered.length < quads.length);
  const frame = JSON.parse(
    eng.frameJson(filtered, 960, 640, meshes, eng.runnerCamera3d(s)),
  );
  assert.equal(frame.meshes.length, meshes.length);
  assert.equal(frame.camera3d.fov > 60, true);
  assert.throws(() => eng.frameJson(filtered, 960, 640, meshes));
  // Quads-only form stays slice-3 compatible.
  const legacy = JSON.parse(eng.drawListJson(quads, 960, 640));
  assert.equal(legacy.meshes, undefined);
});
check("slice4: scene + manifest contracts, mesh label honesty", () => {
  const parsed = eng.parseSceneJson(
    JSON.stringify({
      name: "main",
      entities: [
        { name: "coin", model: "assets/models/coin.glb", position: [0, 0.9, -8] },
      ],
    }),
  );
  assert.ok("scene" in parsed);
  const instances = eng.sceneMeshInstances(
    parsed.scene,
    (m) => "/data/Projects/game/" + m,
  );
  assert.equal(instances[0].model, "/data/Projects/game/assets/models/coin.glb");
  assert.ok("error" in eng.parseSceneJson('{"entities":[{"position":[0,0]}]}'));
  assert.ok("error" in eng.parseSceneJson("not json"));
  const manifest = eng.parseAssetManifest(
    JSON.stringify({ version: 1, totalBytes: 10, assets: [] }),
  );
  assert.ok("manifest" in manifest);
  assert.match(eng.meshLabel({ ok: false, error: "no model" }, null), /coin quads/);
  assert.match(
    eng.meshLabel(
      { ok: true, models: [{ path: "/x/coin.glb", tris: 112, warnings: [] }] },
      null,
    ),
    /112 tris/,
  );
  const orbit = eng.orbitCamera([0, 0, 0], 0, 0, 5);
  assert.deepEqual(orbit.eye, [0, 0, 5]);
});
check("slice4: bundled coin.glb + cooked manifest hash match", () => {
  const crypto = require("node:crypto");
  const dir = path.join(__dirname, "..", "assets", "runner");
  const glb = fs.readFileSync(path.join(dir, "coin.glb"));
  assert.equal(glb.subarray(0, 4).toString(), "glTF");
  const manifest = JSON.parse(
    fs.readFileSync(path.join(dir, "asset-manifest.json"), "utf8"),
  );
  const entry = manifest.assets.find((a) => a.path === "assets/models/coin.glb");
  assert.ok(entry, "coin in manifest");
  assert.equal(entry.sha256, crypto.createHash("sha256").update(glb).digest("hex"));
  assert.equal(entry.triangles, 112);
  const native = fs.readFileSync(
    path.join(__dirname, "..", "src", "runner", "NativeRunner.tsx"),
    "utf8",
  );
  assert.match(native, /coinMeshInstances/);
  assert.match(native, /frameJson/);
  assert.match(native, /meshLabel/);
  const bundles = fs.readFileSync(path.join(__dirname, "..", "make-bundles.py"), "utf8");
  assert.match(bundles, /assets\/models\/coin\.glb/);
  assert.match(bundles, /"version": "1\.6\.0"/);
});

check("completion: animated player, lights, ghost net, session code", () => {
  const s = nativeRunning(7);
  for (let i = 0; i < 120; i++) eng.advanceNative(s, eng.FIXED_DT, eng.NO_INPUT);
  const mixer = eng.newAnimationMixer();
  eng.mixerUpdate(mixer, 0.25);
  const player = eng.playerMeshInstance(s, mixer, eng.runnerModelPath("runner"));
  assert.equal(player.model, "/var/lib/sevyn/apps/runner/assets/models/runner.glb");
  assert.ok(["run", "jump", "slide", "idle"].includes(player.anim.clip));
  assert.equal(player.castShadow, true);
  const lights = eng.runnerLights(s);
  assert.equal(lights.sun.shadow, true);
  const frame = JSON.parse(
    eng.frameJson([], 960, 640, [player], eng.runnerCamera3d(s), lights),
  );
  assert.equal(frame.lights.sun.shadow, true);
  assert.equal(frame.meshes[0].anim.clip, player.anim.clip);
  const code = eng.sessionCode("192.168.1.42:47921");
  assert.equal(eng.parseSessionCode(code), "192.168.1.42:47921");
  const entity = eng.playerNetEntity(s, 1);
  const ghost = eng.ghostMeshInstance(
    { ...entity, custom: [s.distance + 5, 10, 0, 1] },
    s.distance,
    eng.runnerModelPath("runner"),
  );
  assert.ok(Math.abs(ghost.pos[2] + 5) < 1e-6);
  assert.equal(ghost.tint[3], 0.55);
  const glb = fs.readFileSync(
    path.join(__dirname, "..", "assets", "runner", "runner.glb"),
  );
  assert.equal(glb.subarray(0, 4).toString(), "glTF");
  const manifest = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "..", "assets", "runner", "asset-manifest.json"),
      "utf8",
    ),
  );
  const entry = manifest.assets.find((a) => a.path === "assets/models/runner.glb");
  assert.equal(
    entry.sha256,
    require("node:crypto").createHash("sha256").update(glb).digest("hex"),
  );
  const native = fs.readFileSync(
    path.join(__dirname, "..", "src", "runner", "NativeRunner.tsx"),
    "utf8",
  );
  assert.match(native, /playerMeshInstance/);
  assert.match(native, /runnerLights/);
  assert.match(native, /gameNet/);
  assert.match(native, /gamePresent/);
  assert.match(native, /Host ghost/);
});

console.log(`\nrunner units: ${passed} checks passed`);
