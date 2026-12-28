"use strict";
// World-protocol consumption tests (Underground 1.9.0 /
// Hero 0.6.0): payload carries the world object with the
// expected systems/actors, and worldLabel stays honest in
// all three states (daemon stats / ignored / no daemon).
// Bundled with esbuild like underground-test.js; engine TS
// from the pinned tree.
const assert = require("node:assert/strict");
const esbuild = require("esbuild");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const engineTree = execFileSync(
  "sh",
  [path.join(__dirname, "..", "..", "image", "fetch-game-engine.sh"), "tree"],
  { encoding: "utf8" },
).trim();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-game-world-test-"));
const entry = path.join(tmpDir, "entry.mjs");
const bundle = path.join(tmpDir, "bundle.cjs");
fs.writeFileSync(
  entry,
  "export * as world from " +
    JSON.stringify(path.join(__dirname, "..", "src", "game-world.ts")) +
    ";\nexport * as game from " +
    JSON.stringify(path.join(__dirname, "..", "src", "underground", "game.ts")) +
    ";\n",
);
esbuild.buildSync({
  entryPoints: [entry],
  bundle: true,
  format: "cjs",
  platform: "node",
  outfile: bundle,
  logLevel: "silent",
  alias: {
    "@sevynos/game-engine": path.join(engineTree, "ts", "engine.ts"),
  },
});
const { world, game } = require(bundle);
let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

check("undergroundWorld: systems + crowd counts from plan", () => {
  const plan = game.crowdTrafficPlan(1);
  const w = world.undergroundWorld({
    tier: 1,
    time: 3,
    center: [10, -20],
    pedestrians: plan.pedestrians,
    vehicles: plan.vehicles,
  });
  assert.equal(w.v, 1);
  assert.equal(w.tier, 1);
  assert.ok(w.terrain && w.water && w.sky && w.vegetation && w.streaming);
  assert.equal(w.crowd.pedestrians, plan.pedestrians);
  assert.equal(w.crowd.vehicles, plan.vehicles);
  assert.equal(game.GAME_VERSION, "1.11.3");
  // v0.16 residency: focus/radius/budget + stable grid cells.
  // Center quantized to the 25 m grid (daemon expansion
  // cache stability); vegetation flat-seated at groundY 0.
  assert.deepEqual(w.streaming.focus, [0, -25]);
  assert.equal(w.vegetation.groundY, 0);
  assert.deepEqual(w.vegetation.center, [0, -25]);
  const nudged = world.undergroundWorld({ tier: 1, time: 3, center: [12, -22] });
  assert.deepEqual(nudged.terrain.center, w.terrain.center);
  assert.deepEqual(nudged.vegetation.center, w.vegetation.center);
  assert.equal(w.streaming.radius, 320);
  assert.equal(w.streaming.budgetMb, 384);
  assert.ok(w.streaming.cells.length > 10);
  assert.ok(w.streaming.cells.every((c) => c.id > 0 && c.bytes > 0));
  const again = world.undergroundWorld({ tier: 1, time: 4, center: [10, -20] });
  assert.deepEqual(
    again.streaming.cells.map((c) => c.id),
    w.streaming.cells.map((c) => c.id),
  );
});

check("heroWorld: character/ragdoll/cloth actors", () => {
  const w = world.heroWorld({
    tier: 1,
    time: 1,
    heroPos: [0, 0, 0],
    ragdollBlend: 0.5,
    clothWind: [4, 0, 1],
    seq: 42,
    heroVel: [1, 0, 2],
    cinematic: world.heroIntroCinematic(2, 1.9),
  });
  assert.deepEqual(
    w.actors.map((a) => a.kind),
    ["character", "ragdoll", "cloth"],
  );
  assert.equal(w.actors[1].blend, 0.5);
  assert.deepEqual(w.actors[2].wind, [4, 0, 1]);
  // v0.16 sync ids/seq/vel + cinematic tracks + residency.
  assert.deepEqual(
    w.actors.map((a) => a.id),
    ["hero", "hero-ragdoll", "hero-cloth"],
  );
  assert.ok(w.actors.every((a) => a.seq === 42));
  assert.deepEqual(w.actors[0].vel, [1, 0, 2]);
  assert.equal(w.cinematic.duration, 6.5);
  assert.equal(w.cinematic.prevT, 1.9);
  assert.equal(w.cinematic.camera.length, 4);
  assert.ok(w.cinematic.subtitles.length && w.cinematic.events.length);
  assert.ok(w.cinematic.audio.length && w.cinematic.anim.length);
  assert.equal(w.streaming.cells.length, 1);
  // Arena-safe backdrop terrain (0.6.0): low amplitude, center
  // far behind the hero so hills never bury arena/fighters.
  assert.ok(w.terrain.amplitude <= 3);
  assert.ok(w.terrain.center[1] <= -100);
});

check("frameJsonWithWorld: payload carries world + camera", () => {
  const payload = JSON.parse(
    world.frameJsonWithWorld(
      [],
      800,
      600,
      [],
      { eye: [0, 5, 10], target: [0, 1, 0], fov: 60 },
      world.undergroundWorld({ tier: 2, time: 0 }),
    ),
  );
  assert.equal(payload.world.tier, 2);
  assert.ok(payload.camera3d, "camera present even with no meshes");
  assert.throws(() => world.frameJsonWithWorld([], 1, 1, [], null, {}));
});

check("worldLabel honesty: stats / ignored / no daemon", () => {
  assert.match(
    world.worldLabel({
      ok: true,
      world: { v: 1, tier: 1, terrainTris: 100, crowdPedestrians: 5, crowdVehicles: 2 },
    }),
    /daemon world tier 1: terrain 100 tris \+ crowd 5p\/2v/,
  );
  assert.match(
    world.worldLabel({
      ok: true,
      world: {
        v: 1,
        tier: 1,
        residentCells: 9,
        actorsTracked: 3,
        cinematicWeight: 0.5,
      },
    }),
    /resident 9 cells \+ sync 3 tracked \+ cinematic 50%/,
  );
  assert.match(world.worldLabel({ ok: true }), /knob-mirror fallback/);
  assert.match(world.worldLabel(null), /RN fallback/);
  assert.match(world.worldLabel({ ok: false }), /RN fallback/);
});

console.log(`game-world-test: ${passed} passed`);
