"use strict";
// Unit tests for Sevyn Underground pure logic
// (v2/apps/src/underground/game.ts): career/economy, race
// creation + AI progress, drift scoring, drag, traffic,
// scene instance bounds, net packing. Bundled with esbuild
// like runner-test.js; the engine TS API comes from the
// pinned tree (SEVYN_GAME_ENGINE_SRC overrides).
// Run: node test/underground-test.js (from v2/apps)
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

const engineTree = execFileSync(
  "sh",
  [path.join(__dirname, "..", "..", "image", "fetch-game-engine.sh"), "tree"],
  { encoding: "utf8" },
).trim();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-underground-test-"));
const entry = path.join(tmpDir, "entry.mjs");
const bundle = path.join(tmpDir, "bundle.cjs");
fs.writeFileSync(
  entry,
  "export * as game from " +
    JSON.stringify(path.join(__dirname, "..", "src", "underground", "game.ts")) +
    ";\nexport * as hartford from " +
    JSON.stringify(path.join(__dirname, "..", "src", "underground", "hartford.ts")) +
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
  alias: {
    "@sevynos/game-engine": path.join(engineTree, "ts", "engine.ts"),
  },
});
const { game, hartford, eng } = require(bundle);

const city = eng.generateCity();
const boxIndex = new game.BoxIndex(eng.cityCollisionBoxes(city));
const boxesNear = (x, z) => boxIndex.near(x, z);
const idle = {
  steer: 0,
  throttle: 0,
  brake: 0,
  handbrake: false,
  nitro: false,
  shiftUp: false,
  shiftDown: false,
};
const full = { ...idle, throttle: 1 };

function stepSeconds(state, seconds, input) {
  const steps = Math.round(seconds / (1 / 60));
  let last = null;
  for (let i = 0; i < steps; i++) {
    last = game.stepRace(state, city, input, 1 / 60, boxesNear);
  }
  return last;
}

// --- career / economy ------------------------------------------------
check("career: starts with Accord EX-L hero + 1500 credits, level 1", () => {
  const career = game.newCareer();
  assert.equal(career.cash, 1500);
  assert.equal(career.currentCar, "accord");
  assert.deepEqual(career.ownedCars, ["accord", "hatch"]);
  assert.equal(game.setupFor(career, "accord").wheel, 3);
  assert.equal(game.careerLevel(career), 1);
});

check("career: buy car respects cash, equips on buy", () => {
  const career = game.newCareer();
  assert.match(game.buyCar(career, "coupe"), /credits/);
  career.cash = 20000;
  assert.equal(game.buyCar(career, "coupe"), null);
  assert.equal(career.currentCar, "coupe");
  assert.equal(career.cash, 20000 - 8500);
  // Re-equipping an owned car is free.
  assert.equal(game.buyCar(career, "hatch"), null);
  assert.equal(career.cash, 20000 - 8500);
});

check("career: upgrades cost, cap at tier 3, change spec", () => {
  const career = game.newCareer();
  career.cash = 100000;
  const before = game.applyUpgrades(
    game.carById("accord"),
    game.setupFor(career, "accord"),
  );
  assert.equal(game.buyUpgrade(career, "engine"), null);
  assert.equal(game.buyUpgrade(career, "engine"), null);
  assert.equal(game.buyUpgrade(career, "engine"), null);
  assert.match(game.buyUpgrade(career, "engine"), /max/);
  const after = game.applyUpgrades(
    game.carById("accord"),
    game.setupFor(career, "accord"),
  );
  assert.ok(after.engineAccel > before.engineAccel);
  assert.ok(after.topSpeedScale > before.topSpeedScale);
});

check("career: save roundtrip + bad data rejected", () => {
  const career = game.newCareer();
  career.cash = 4321;
  career.rep = 500;
  career.shards = [1, 4, 9];
  career.eventBest = { "neon-circuit": 1 };
  const loaded = game.deserializeCareer(game.serializeCareer(career));
  assert.equal(loaded.cash, 4321);
  assert.equal(loaded.rep, 500);
  assert.deepEqual(loaded.shards, [1, 4, 9]);
  assert.equal(loaded.eventBest["neon-circuit"], 1);
  assert.equal(game.deserializeCareer("not-a-save"), null);
  assert.equal(game.deserializeCareer(""), null);
});

check("accord: default hero geometry, wheel-4, save migration", () => {
  const accord = game.carById("accord");
  assert.equal(game.CARS[0].id, "accord");
  assert.equal(accord.model, "car-accord.glb");
  assert.equal(accord.price, 0);
  assert.equal(accord.spec.wheelbase, 2.776);
  assert.equal(accord.halfTrack, 0.8);
  assert.equal(accord.wheelRadius, 0.334);
  assert.equal(game.wheelModelForStyle(3), 4);
  const career = game.newCareer();
  const vehicle = eng.newVehicle(0, 0, 0, accord.spec);
  const instances = game.carInstances(vehicle, {
    car: accord,
    setup: game.setupFor(career, "accord"),
  });
  assert.ok(instances[0].model.includes("car-accord.glb"));
  assert.ok(instances[1].model.includes("wheel-4.glb"));
  assert.ok(Math.abs(instances[1].pos[0] + 0.8) < 1e-9);
  assert.ok(Math.abs(instances[1].pos[2] - 1.388) < 1e-9);
  assert.ok(Math.abs(instances[1].pos[1] - (vehicle.y - 0.42 + 0.334)) < 1e-9);
  const far = game.carInstances(vehicle, {
    car: accord,
    setup: game.setupFor(career, "accord"),
  }, { lodDistance: 300 });
  assert.ok(far[0].model.includes("car-accord-lod2.glb"));
  assert.ok(far[1].model.includes("wheel-4-lod2.glb"));
  // Starter save migrates to the Accord; bought-car choice stays.
  const starter = game.newCareer();
  starter.ownedCars = ["hatch"];
  starter.currentCar = "hatch";
  delete starter.setups.accord;
  const migrated = game.deserializeCareer(game.serializeCareer(starter));
  assert.equal(migrated.currentCar, "accord");
  assert.ok(migrated.ownedCars.includes("accord"));
  const coupe = game.newCareer();
  coupe.ownedCars = ["hatch", "coupe"];
  coupe.currentCar = "coupe";
  const kept = game.deserializeCareer(game.serializeCareer(coupe));
  assert.equal(kept.currentCar, "coupe");
  assert.ok(kept.ownedCars.includes("accord"));
});

check("events: 8 events, all four modes, level gates rise", () => {
  assert.equal(game.EVENTS.length, 8);
  const modes = new Set(game.EVENTS.map((e) => e.mode));
  assert.deepEqual([...modes].sort(), ["circuit", "drag", "drift", "sprint"]);
  assert.ok(game.EVENTS.every((e) => e.reward > 0));
});

// --- races -------------------------------------------------------------
check("circuit: grid + countdown, AI makes progress", () => {
  const career = game.newCareer();
  const race = game.createRace(game.EVENTS[0], career);
  assert.equal(race.racers.length, 6);
  assert.equal(race.phase, "countdown");
  assert.ok(race.traffic.length > 0);
  stepSeconds(race, 4, idle);
  assert.equal(race.phase, "racing");
  const ai = race.racers.find((r) => !r.isPlayer);
  const startProgress = game.racerProgress(race, ai);
  stepSeconds(race, 20, idle);
  assert.ok(
    game.racerProgress(race, ai) > startProgress + 2,
    "AI should advance gates/laps",
  );
  assert.ok(eng.vehicleSpeed(ai.vehicle) > 5, "AI should be moving");
});

check("circuit: player throttle moves the car", () => {
  const career = game.newCareer();
  const race = game.createRace(game.EVENTS[0], career);
  stepSeconds(race, 4, full);
  stepSeconds(race, 5, full);
  const player = game.playerRacer(race);
  assert.ok(eng.vehicleSpeed(player.vehicle) > 15);
});

check("steering: right input yaws right, left yaws left", () => {
  // Forward = (sin, cos) in xz; facing +z, screen-right from
  // the chase camera is -x, so a right turn decreases heading
  // and moves the car toward -x. Regression: GF65 2026-12-29
  // right key turned the car left.
  for (const [steer, sign] of [[1, -1], [-1, 1]]) {
    const v = eng.newVehicle(0, 0, 0);
    v.vz = 22;
    v.gear = 3;
    for (let i = 0; i < 72; i++) {
      eng.stepVehicle(
        v,
        eng.STOCK_VEHICLE_SPEC,
        { ...idle, throttle: 0.6, steer },
        () => 0,
        1 / 60,
      );
      v.x += v.vx / 60;
      v.z += v.vz / 60;
    }
    assert.ok(
      Math.sign(v.heading) === sign && Math.abs(v.heading) > 0.5,
      `steer ${steer} heading ${v.heading}`,
    );
    assert.ok(
      Math.sign(v.x) === sign && Math.abs(v.x) > 3,
      `steer ${steer} x ${v.x}`,
    );
  }
});

check("drift: handbrake slide banks score", () => {
  const career = game.newCareer();
  const event = game.EVENTS.find((e) => e.mode === "drift");
  const race = game.createRace(event, career);
  stepSeconds(race, 4, full);
  const player = game.playerRacer(race);
  // Put the car at speed in the plaza, then yank the handbrake.
  player.vehicle.vx = Math.sin(player.vehicle.heading) * 24;
  player.vehicle.vz = Math.cos(player.vehicle.heading) * 24;
  let sawDrift = false;
  for (let i = 0; i < 60 * 6; i++) {
    const input = {
      ...full,
      steer: i < 40 ? 1 : -0.6,
      handbrake: i < 50,
    };
    game.stepRace(race, city, input, 1 / 60, boxesNear);
    if (player.vehicle.drifting) sawDrift = true;
  }
  assert.ok(sawDrift, "vehicle should register drifting");
  assert.ok(
    race.driftScore + race.driftChain > 0,
    "drift chain/score should accumulate",
  );
});

check("drag: full throttle + shifts finishes the strip", () => {
  const career = game.newCareer();
  career.cash = 50000;
  game.buyCar(career, "coupe");
  const event = game.EVENTS.find((e) => e.id === "south-drag");
  const race = game.createRace(event, career);
  // Rev during countdown, then launch and shift at redline.
  stepSeconds(race, 3.4, full);
  const player = game.playerRacer(race);
  for (let i = 0; i < 60 * 40 && !player.finished; i++) {
    const input = {
      ...full,
      nitro: player.vehicle.gear >= 3,
      shiftUp: player.vehicle.rpm > 7000,
    };
    game.stepRace(race, city, input, 1 / 60, boxesNear);
  }
  assert.ok(player.finished, "player should finish the drag strip");
  assert.ok(player.finishTime > 5 && player.finishTime < 40);
});

check("result: payout scales with position, rep + best recorded", () => {
  const career = game.newCareer();
  const race = game.createRace(game.EVENTS[0], career);
  const player = game.playerRacer(race);
  player.finished = true;
  player.finishTime = 100;
  player.lap = race.event.laps;
  for (const r of race.racers) {
    if (!r.isPlayer) {
      r.finished = true;
      r.finishTime = 110;
      r.lap = race.event.laps;
    }
  }
  const cashBefore = career.cash;
  const result = game.applyRaceResult(race, career);
  assert.equal(result.position, 1);
  assert.equal(result.won, true);
  assert.equal(result.cash, race.event.reward);
  assert.equal(career.cash, cashBefore + race.event.reward);
  assert.equal(career.wins, 1);
  assert.equal(career.eventBest[race.event.id], 1);
});

// --- free roam / traffic ----------------------------------------------
check("roam: drives, traffic moves, reset lands on road", () => {
  const career = game.newCareer();
  const roam = game.createRoam(career, city);
  assert.equal(roam.traffic.length, 10);
  const t0 = { x: roam.traffic[0].vehicle.x, z: roam.traffic[0].vehicle.z };
  for (let i = 0; i < 60 * 8; i++) {
    game.stepRoam(roam, city, full, 1 / 60, boxesNear);
  }
  assert.ok(eng.vehicleSpeed(roam.vehicle) > 8);
  const moved = Math.hypot(
    roam.traffic[0].vehicle.x - t0.x,
    roam.traffic[0].vehicle.z - t0.z,
  );
  assert.ok(moved > 5, "traffic should drive its lane");
  roam.vehicle.x = 30;
  roam.vehicle.z = 30;
  game.resetToRoad(roam.vehicle);
  assert.ok(eng.cityOnRoad(roam.vehicle.x, roam.vehicle.z));
});

// --- scene --------------------------------------------------------------
check("scene: static city instances bounded + under caps", () => {
  const instances = game.buildStaticInstances(city, 0, 0);
  assert.ok(instances.length > 150, "city should be dense");
  // Cap raised 700 -> 800 for the visual-overhaul sign/lamp-
  // pool density: daemon hard cap is 900, so 800 static still
  // leaves >=100 instances for dynamic cars/props. Tier-1
  // radii gate the additions; worst-centre scan below proves
  // no camera position blows the cap.
  assert.ok(
    instances.length <= 800,
    `static instances ${instances.length} must leave room under the 900 cap`,
  );
  let worstStatic = 0;
  for (let x = -266; x <= 266; x += 38) {
    for (let z = -266; z <= 266; z += 38) {
      worstStatic = Math.max(
        worstStatic,
        game.buildStaticInstances(city, x, z, 1).length,
      );
    }
  }
  assert.ok(worstStatic <= 800, `worst tier-1 static ${worstStatic}`);
  const models = new Set(instances.map((i) => i.model));
  assert.ok([...models].some((m) => m.includes("building-")));
  assert.ok([...models].some((m) => m.includes("road.glb")));
  assert.ok([...models].some((m) => m.includes("streetlight.glb")));
});

check("scene: car instances carry paint/neon slots + wheels", () => {
  const career = game.newCareer();
  const setup = game.setupFor(career, "hatch");
  setup.paint = 3;
  setup.neon = 1;
  setup.spoiler = 2;
  const vehicle = eng.newVehicle(0, 0, 0, eng.STOCK_VEHICLE_SPEC);
  const instances = game.carInstances(vehicle, {
    car: game.carById("hatch"),
    setup,
  });
  // body + 4 wheels + 2 headlight glow cones + spoiler
  // (taillight cones removed 1.11.5: orange blob at camera)
  assert.equal(instances.length, 8);
  assert.ok(
    instances.filter((i) => i.model.includes("glow-cone.glb")).length === 2,
    "headlight glow cones only",
  );
  assert.deepEqual(instances[0].paint, game.PAINTS[3].rgb);
  assert.deepEqual(instances[0].neon, game.NEONS[1].rgb);
  assert.ok(instances[0].model.includes("car-hatch.glb"));
  assert.ok(instances[7].model.includes("spoiler-1.glb"));
});

check("scene: night lights + sky quads", () => {
  const vehicle = eng.newVehicle(0, 0, 0, eng.STOCK_VEHICLE_SPEC);
  const lights = game.nightLights(city, vehicle);
  // Visual overhaul pools, tier 1: 8 sign neon + 6 storefront
  // warm + underglow + taillight = 16 points (clustered cap
  // 32/cluster at tier 1 absorbs them).
  assert.equal(lights.points.length, 16);
  // 5 nearest streetlight spots + 2 headlight spots (cap 8).
  assert.equal(lights.spots.length, 7);
  assert.ok(lights.spots.length <= 8, "spot budget respected");
  const quads = game.nightSkyQuads(1280, 720);
  assert.equal(quads[0].material, eng.Material.NightSky);
});

check("realism: wet atmosphere, props, rain + spray", () => {
  const vehicle = eng.newVehicle(0, 0, 0, eng.STOCK_VEHICLE_SPEC);
  const wet = game.nightLights(city, vehicle, 12.3, 1);
  assert.equal(wet.wetness, 0.92);
  assert.equal(wet.bloom, 0.7);
  assert.ok(wet.fog.density > 0 && wet.fog.density < 0.02);
  assert.equal(wet.time, 12.3);
  assert.equal(wet.points.length, 16, "tier-1 pool budget");
  // Sign pools carry explicit 16-22 m ranges, shops 13-17 m.
  for (const pool of wet.points.slice(0, 8)) {
    assert.ok(pool.range >= 16 && pool.range <= 22, `sign range ${pool.range}`);
  }
  for (const pool of wet.points.slice(8, 14)) {
    assert.ok(pool.range >= 13 && pool.range <= 17, `shop range ${pool.range}`);
  }
  // Tier-gated pool counts: 4+4+2 / 8+6+2 / 12+8+2.
  assert.equal(game.nightLights(city, vehicle, 0, 0).points.length, 10);
  assert.equal(game.nightLights(city, vehicle, 0, 2).points.length, 22);
  const dry = game.nightLights(city, vehicle, 0, 0);
  assert.equal(dry.wetness, 0);
  assert.equal(dry.bloom, 0);
  // 1.4.0 explicit wet-night wiring (tier 1 default).
  assert.equal(wet.quality.tier, 1);
  assert.equal(wet.quality.spotShadowCount, 4);
  assert.equal(wet.adaptive.enabled, true);
  assert.equal(wet.adaptive.drs, false); // app owns resolution (1.11.5)
  assert.equal(wet.adaptive.targetMs, 33.3);
  assert.equal(wet.groundY, 0);
  assert.equal(wet.clearcoat.amount, 1.0);
  assert.equal(wet.clearcoat.roughness, 0.04);
  assert.equal(wet.exposure, 1.3);
  assert.equal(wet.volumetric.strength, 1.0);
  // Ambient lifted off black-crush.
  assert.ok(wet.ambient.sky[2] >= 0.34 && wet.ambient.intensity >= 1.0);
  assert.ok(wet.fog.heightFalloff > 0, "height fog on");
  assert.equal(wet.planar.enabled, true);
  assert.ok(wet.volumetric.strength > 0);
  assert.equal(wet.motionBlurShutter, 0.5);
  assert.equal(game.nightLights(city, vehicle, 0, 1, 42).frameIndex, 42);
  // Tier 0 dry: planar/wet off, tier preset sent, still adaptive.
  assert.equal(dry.quality.tier, 0);
  assert.equal(dry.planar.enabled, false);
  assert.equal(dry.adaptive.enabled, true);
  // Tier 2 high.
  const high = game.nightLights(city, vehicle, 0, 2);
  assert.equal(high.quality.tier, 2);
  assert.equal(high.quality.spotShadowCount, 8);
  assert.equal(high.wetness, 0.92);
  // Static scene carries the realism props + skyline.
  const instances = game.buildStaticInstances(city, 0, 0);
  const models = instances.map((i) => i.model);
  for (const prop of [
    "skyline.glb",
    "traffic-light.glb",
    "storefront.glb",
    "bench.glb",
    "planter.glb",
  ]) {
    assert.ok(models.some((m) => m.includes(prop)), `static scene has ${prop}`);
  }
  assert.ok(instances.length < 900, `static draw count sane: ${instances.length}`);
  // Rain + spray honour the quality toggle.
  assert.equal(game.rainQuads(1280, 720, 1.0, 20, 1).length, 175);
  assert.equal(game.rainQuads(1280, 720, 1.0, 20, 2).length, 280);
  assert.equal(game.rainQuads(1280, 720, 1.0, 20, 0).length, 0);
  vehicle.vz = 24;
  assert.ok(game.sprayQuads(vehicle, 1280, 720, 1.0, 1).length > 10);
  assert.equal(game.sprayQuads(vehicle, 1280, 720, 1.0, 0).length, 0);
  // Wave 6 splash rings: tier-capped, ground-biased, fading.
  assert.equal(game.splashQuads(1280, 720, 1.0, 1).length, 55);
  assert.equal(game.splashQuads(1280, 720, 1.0, 2).length, 90);
  assert.equal(game.splashQuads(1280, 720, 1.0, 0).length, 0);
  assert.ok(game.splashQuads(1280, 720, 1.0, 2).every((q) => q.y > 720 * 0.55 && q.w > q.h));
  // Career default is wet quality on; old saves backfill it.
  assert.equal(game.newCareer().wetQuality, 1);
});

check("buildings: facade styles x height tiers, no window smear", () => {
  // City uses all six facade styles.
  const styles = new Set(city.buildings.map((b) => b.variant));
  assert.equal(styles.size, 6, `facade styles placed: ${[...styles]}`);
  // Tier scale stays near 1 across the city height range.
  for (let h = 11; h <= 68; h += 0.5) {
    const tier = eng.buildingTierForHeight(h);
    const scale = h / eng.buildingAuthoredHeight(tier);
    assert.ok(scale > 0.7 && scale < 1.32, `height ${h} scale ${scale}`);
  }
  // Static scene references style/tier building models only,
  // with Y-scale near 1 and both facings present.
  const instances = game.buildStaticInstances(city, 0, 0);
  const buildings = instances.filter((i) => i.model.includes("building-"));
  assert.ok(buildings.length > 40, `buildings streamed: ${buildings.length}`);
  for (const b of buildings) {
    assert.ok(/building-[0-5]-[0-3]\.glb$/.test(b.model), b.model);
    assert.ok(b.scale3[1] > 0.7 && b.scale3[1] < 1.32, `scaleY ${b.scale3[1]}`);
  }
  const facings = new Set(buildings.map((b) => Math.round((b.rotY || 0) * 10)));
  assert.ok(facings.size >= 2, "both building facings present");
  const tierModels = new Set(buildings.map((b) => b.model));
  assert.ok(tierModels.size >= 10, `style/tier variety: ${tierModels.size}`);
  // Quality 0 shrinks the prop stream but keeps buildings.
  const fast = game.buildStaticInstances(city, 0, 0, 0);
  assert.ok(fast.length < instances.length, "quality 0 fewer instances");
  assert.equal(
    fast.filter((i) => i.model.includes("building-")).length,
    buildings.length,
    "quality 0 keeps every building",
  );
  // Engine model list covers every streamed model file.
  assert.equal(eng.UNDERGROUND_MODELS.length, 64);
});

check("scene leap: parked cars + props density, solid collision", () => {
  const parked = game.parkedCarPlacements();
  assert.ok(parked.length > 150, `parked placements ${parked.length}`);
  // Deterministic + clear of intersections/lanes.
  assert.deepEqual(game.parkedCarPlacements(), parked);
  for (const p of parked) {
    const lineDist = Math.min(
      ...Array.from({ length: 8 }, (_, j) =>
        Math.min(
          Math.abs(p.x - eng.roadLine(j)),
          Math.abs(p.z - eng.roadLine(j)),
        ),
      ),
    );
    assert.ok(lineDist > 5.5, `parked clear of lanes ${lineDist}`);
  }
  const boxes = game.parkedCarCollisionBoxes();
  assert.equal(boxes.length, parked.length);
  const instances = game.buildStaticInstances(city, 0, 0);
  const parkedBodies = instances.filter((i) =>
    /car-(sedan|hatch|coupe)-lod[12]\.glb$/.test(i.model),
  );
  assert.ok(parkedBodies.length > 25, `parked streamed ${parkedBodies.length}`);
  const props = instances.filter((i) =>
    /(bench|planter|hydrant|bus-stop|dumpster|cone|barrier)\.glb$/.test(i.model),
  );
  assert.ok(props.length > 60, `street props ${props.length}`);
  const storefronts = instances.filter((i) => i.model.includes("storefront"));
  assert.ok(storefronts.length > 40, `storefronts ${storefronts.length}`);
  // Dense signage: primary + second-wall + blade signs, and
  // flattened glow-cone pools under the nearest lamps.
  const signs = instances.filter((i) => /sign-\d+\.glb$/.test(i.model));
  assert.ok(signs.length > 30, `signs ${signs.length}`);
  const blades = signs.filter((i) => i.rotZ);
  assert.ok(blades.length > 0, `blade signs ${blades.length}`);
  const lampPools = instances.filter(
    (i) => i.model.includes("glow-cone.glb") && i.neon,
  );
  assert.ok(lampPools.length > 10, `lamp glow pools ${lampPools.length}`);
  // Hartford parked cars: real-road curb parking, solid.
  assert.ok(
    hartford.HARTFORD_PARKED_CARS.length > 600,
    `hartford parked ${hartford.HARTFORD_PARKED_CARS.length}`,
  );
});

// --- 1.4.0 quality tier / adaptive profile / prev / LOD / shadows --------
check("quality: wetQuality maps to tier, default tier 1", () => {
  assert.equal(game.qualityTier(undefined), 1);
  assert.equal(game.qualityTier(0), 0);
  assert.equal(game.qualityTier(1), 1);
  assert.equal(game.qualityTier(2), 2);
  assert.equal(game.qualityTier(9), 2);
  assert.equal(game.newCareer().wetQuality, 1);
  assert.equal(game.GAME_VERSION, "1.13.0");
  assert.equal(game.ENGINE_VERSION, "0.28.0");
});

check("adaptive profile: key covers every component, change invalidates", () => {
  const career = game.newCareer();
  const base = {
    hardware: "GF65 GPU|Discrete|Vulkan|gpu",
    gameVersion: game.GAME_VERSION,
    engineVersion: game.ENGINE_VERSION,
    driver: "unknown",
    resolution: "1920x1080",
    refreshRate: "unknown",
    hdr: "unknown",
    vrr: "unknown",
  };
  const first = game.resolveAdaptiveProfile(career, base);
  assert.equal(first.cacheHit, false);
  assert.equal(first.profile.benchmarked, false);
  assert.equal(first.profile.tier, 1);
  // Same components: cache hit, benchmark records + persists.
  assert.equal(game.resolveAdaptiveProfile(career, base).cacheHit, true);
  const sample = {
    effectiveQuality: { tier: 1, renderScale: 0.85, spotShadowCount: 2 },
    frameMsEma: 21.5,
  };
  assert.equal(game.recordAdaptiveBenchmark(career, base, sample), true);
  assert.equal(career.adaptiveProfile.benchmarked, true);
  assert.equal(career.adaptiveProfile.effectiveQuality.renderScale, 0.85);
  // Identical sample again: no material change (no re-save churn).
  assert.equal(game.recordAdaptiveBenchmark(career, base, sample), false);
  // Every single component change invalidates + re-benchmarks.
  for (const change of [
    { hardware: "Other GPU|Integrated|Vulkan|gpu" },
    { gameVersion: "1.4.1" },
    { engineVersion: "0.13.0" },
    { driver: "i915 6.8.0" },
    { resolution: "2560x1440" },
    { refreshRate: "144000mhz" },
    { hdr: "hdr:pq:1000:on" },
    { vrr: "vrr:48-144:on" },
  ]) {
    const changed = { ...base, ...change };
    assert.notEqual(
      game.adaptiveProfileKey(changed),
      game.adaptiveProfileKey(base),
      JSON.stringify(change),
    );
    const resolved = game.resolveAdaptiveProfile(career, changed);
    assert.equal(resolved.cacheHit, false, JSON.stringify(change));
    assert.equal(resolved.profile.benchmarked, false);
    assert.equal(resolved.profile.effectiveQuality, null);
    // Restore the base profile for the next component.
    game.resolveAdaptiveProfile(career, base);
    game.recordAdaptiveBenchmark(career, base, sample);
  }
  // A stale sample for other components never records.
  assert.equal(
    game.recordAdaptiveBenchmark(
      career,
      { ...base, resolution: "1280x720" },
      sample,
    ),
    false,
  );
  // Ceiling-tier change re-benchmarks under the same key.
  career.wetQuality = 2;
  const retiered = game.resolveAdaptiveProfile(career, base);
  assert.equal(retiered.cacheHit, false);
  assert.equal(retiered.profile.tier, 2);
  // Profile survives the career save roundtrip.
  const loaded = game.deserializeCareer(game.serializeCareer(career));
  assert.equal(loaded.adaptiveProfile.key, career.adaptiveProfile.key);
  assert.deepEqual(loaded.adaptiveProfile.components, base);
});

check("display-status: driver/refresh/HDR/VRR parse + DRS target", () => {
  const info = game.displayProfileInfo(
    JSON.stringify({
      v: 1,
      ok: true,
      op: "display-status",
      outputs: [
        {
          name: "HDMI-A-1",
          primary: false,
          enabled: true,
          refresh: 60,
          refresh_mhz: 60000,
          hdr_capable: false,
          vrr_supported: false,
        },
        {
          name: "eDP-1",
          primary: true,
          enabled: true,
          refresh: 59,
          refresh_mhz: 59940,
          hdr_capable: true,
          hdr_signalled: true,
          hdr_peak_luminance: 1000,
          hdr_eotfs: ["pq"],
          vrr_supported: true,
          vrr_enabled: true,
          vrr_min_hz: 48,
          vrr_max_hz: 144,
          driver: { name: "i915", version: "6.8.0", date: "20240101" },
        },
      ],
    }),
  );
  assert.equal(info.driver, "i915 6.8.0");
  assert.equal(info.refreshRate, "59940mhz");
  assert.equal(info.refreshMhz, 59940);
  assert.equal(info.hdr, "hdr:pq:1000:on");
  assert.equal(info.vrr, "vrr:48-144:on");
  // Absent/malformed data keys honest, never guessed.
  for (const bad of ["", "not json", "{}", '{"outputs":[]}']) {
    const unknown = game.displayProfileInfo(bad);
    assert.equal(unknown.driver, "unknown");
    assert.equal(unknown.refreshRate, "unknown");
    assert.equal(unknown.hdr, "unknown");
    assert.equal(unknown.vrr, "unknown");
    assert.equal(unknown.refreshMhz, null);
  }
  const sdr = game.displayProfileInfo(
    '{"outputs":[{"primary":true,"enabled":true,"refresh":60,' +
      '"hdr_capable":false,"vrr_supported":false}]}',
  );
  assert.equal(sdr.hdr, "sdr");
  assert.equal(sdr.vrr, "fixed");
  assert.equal(sdr.refreshRate, "60hz");
  // DRS target: half-refresh, clamped to the shipped range.
  assert.equal(game.drsTargetMs(null), 33.3);
  assert.equal(game.drsTargetMs(60000), 33.3);
  assert.equal(game.drsTargetMs(59940), 33.3);
  assert.equal(game.drsTargetMs(120000), 16.7);
  assert.equal(game.drsTargetMs(90000), 22.2);
  assert.equal(game.drsTargetMs(240000), 16.7);
  assert.equal(game.drsTargetMs(30000), 33.3);
  const vehicle = eng.newVehicle(0, 0, 0, eng.STOCK_VEHICLE_SPEC);
  const fast = game.nightLights(city, vehicle, 0, 1, 7, 16.7);
  assert.equal(fast.adaptive.targetMs, 16.7);
  assert.equal(fast.adaptive.drs, false);
  assert.equal(fast.planar.budgetMs, 16.7);
});

check("prev transforms: cars carry prevPos/prevRot, teleport drops prev", () => {
  const career = game.newCareer();
  const setup = game.setupFor(career, "hatch");
  const vehicle = eng.newVehicle(0, 0, 0, eng.STOCK_VEHICLE_SPEC);
  const visual = { car: game.carById("hatch"), setup };
  // First frame: no prev anywhere.
  const first = game.carInstances(vehicle, visual);
  assert.ok(first.every((i) => i.prevPos === undefined));
  const prev = game.vehiclePose(vehicle);
  vehicle.x = 1.5;
  vehicle.z = 3;
  vehicle.heading = 0.2;
  vehicle.wheelSpin = 2.4;
  const next = game.carInstances(vehicle, visual, { prev });
  assert.ok(next.every((i) => Array.isArray(i.prevPos)));
  assert.deepEqual(next[0].prevPos, [0, vehicle.y - 0.42, 0]);
  assert.equal(next[0].prevRotY, 0);
  assert.ok(next[0].prevRotX === 0); // -0 ok
  assert.ok(next[0].prevRotZ === 0);
  // Wheels carry prev spin; body prev differs from current pos.
  assert.equal(next[1].prevRotX, 0);
  assert.notDeepEqual(next[0].prevPos, next[0].pos);
  // Teleport (>8 m): prev dropped, no cross-city smear.
  vehicle.x = 200;
  const teleported = game.carInstances(vehicle, visual, { prev });
  assert.ok(teleported.every((i) => i.prevPos === undefined));
  // Net car prev passthrough.
  const remote = {
    x: 10, y: 0.42, z: -20, heading: 0.5, speed: 12,
    carIndex: 0, paint: 1, neon: 0, progress: 0,
  };
  const ghost = game.netCarInstances(remote, {
    prev: game.netCarPose({ ...remote, z: -23 }),
  });
  assert.ok(ghost[0].prevPos && ghost[0].prevPos[2] === -23);
});

check("lod: distance pick hero/lod1/lod2 for body + wheels", () => {
  assert.equal(game.carLodForDistance(undefined), 0);
  assert.equal(game.carLodForDistance(10), 0);
  assert.equal(game.carLodForDistance(45), 0);
  assert.equal(game.carLodForDistance(46), 1);
  assert.equal(game.carLodForDistance(110), 1);
  assert.equal(game.carLodForDistance(111), 2);
  assert.equal(game.lodModelFile("car-hatch.glb", 0), "car-hatch.glb");
  assert.equal(game.lodModelFile("car-hatch.glb", 1), "car-hatch-lod1.glb");
  assert.equal(game.lodModelFile("wheel-2.glb", 2), "wheel-2-lod2.glb");
  const career = game.newCareer();
  const setup = game.setupFor(career, "coupe");
  const vehicle = eng.newVehicle(0, 0, 0, eng.STOCK_VEHICLE_SPEC);
  const visual = { car: game.carById("coupe"), setup };
  const near = game.carInstances(vehicle, visual, { lodDistance: 20 });
  assert.ok(near[0].model.includes("car-coupe.glb"));
  assert.ok(near[1].model.includes("wheel-"));
  assert.ok(!near[1].model.includes("-lod"));
  const mid = game.carInstances(vehicle, visual, { lodDistance: 80 });
  assert.ok(mid[0].model.includes("car-coupe-lod1.glb"));
  assert.ok(mid[1].model.includes("-lod1.glb"));
  const far = game.carInstances(vehicle, visual, { lodDistance: 300 });
  assert.ok(far[0].model.includes("car-coupe-lod2.glb"));
  assert.ok(far[1].model.includes("-lod2.glb"));
});

check("shadows: spot plan sums to tier budget, nearest lamps re-picked", () => {
  for (const [tier, budget] of [[0, 2], [1, 4], [2, 8]]) {
    const plan = game.shadowSpotPlan(tier);
    assert.equal(plan.streetlights + plan.headlights, budget);
    assert.equal(
      budget,
      eng.renderQualityForTier(tier).spotShadowCount,
    );
    const vehicle = eng.newVehicle(0, 0, 0, eng.STOCK_VEHICLE_SPEC);
    const lights = game.nightLights(city, vehicle, 0, tier);
    const shadowSpots = lights.spots.filter((s) => s.shadow);
    assert.equal(shadowSpots.length, budget, `tier ${tier}`);
    // Shadow spots lead the list (daemon maps first N flagged).
    assert.ok(
      lights.spots.slice(0, budget).every((s) => s.shadow),
      `tier ${tier} shadow spots first`,
    );
    // Headlight shadow always present (warm-white spot).
    assert.ok(
      shadowSpots.some((s) => s.color[0] === 1 && s.color[1] === 0.95),
      `tier ${tier} headlight shadow`,
    );
    if (plan.streetlights > 0) {
      // Shadow streetlights are the nearest lamps to the car.
      const nearest = [...city.streetlights].sort(
        (a, b) =>
          Math.hypot(a.x, a.z) - Math.hypot(b.x, b.z),
      )[0];
      assert.ok(
        shadowSpots.some(
          (s) => s.pos[0] === nearest.x && s.pos[2] === nearest.z,
        ),
        `tier ${tier} nearest streetlight casts`,
      );
    }
  }
  // Moving the car re-picks: shadow lamp follows the car.
  const lamp = city.streetlights[city.streetlights.length - 1];
  const vehicle = eng.newVehicle(lamp.x + 3, lamp.z + 3, 0, eng.STOCK_VEHICLE_SPEC);
  const lights = game.nightLights(city, vehicle, 0, 1);
  assert.ok(
    lights.spots.some(
      (s) => s.shadow && s.pos[0] === lamp.x && s.pos[2] === lamp.z,
    ),
    "shadow streetlight re-picked near moved car",
  );
});

check("realism wrapper: hartford-style rig gets tier/headlight shadows", () => {
  const rig = {
    spots: [
      { pos: [0, 1, 2], dir: [0, 0, 1] },
      { pos: [1, 1, 2], dir: [0, 0, 1] },
    ],
    fog: { color: [0.03, 0.045, 0.095], density: 0.0042 },
    wetness: 0.92,
    bloom: 0.55,
  };
  const out = game.applyRealismLights(rig, {
    tier: 2,
    frameIndex: 7,
    groundY: 12.5,
    shadowHeadlightSpots: game.shadowSpotPlan(2).headlights,
  });
  assert.equal(out.quality.tier, 2);
  assert.equal(out.groundY, 12.5);
  assert.equal(out.frameIndex, 7);
  assert.equal(out.fog.density, 0.0042, "rig fog density preserved");
  assert.ok(out.fog.heightFalloff > 0);
  assert.ok(out.spots.every((s) => s.shadow), "both headlights cast");
  assert.equal(out.clearcoat.amount, 1.0);
  assert.equal(out.exposure, 1.3, "shared exposure default");
  assert.equal(out.bloom, 0.7);
  // Engine v0.12.0 knobs: clustered + shadow atlas + probe
  // GI/SSR pinned per tier and mirrored on SceneLights.
  assert.equal(out.quality.clustered, true);
  assert.equal(out.quality.maxClusterLights, 64);
  assert.equal(out.quality.shadowAtlasSize, 4096);
  assert.equal(out.quality.probeGi, true);
  assert.equal(out.quality.ssrScale, 1);
  assert.equal(out.quality.ssrSteps, 64);
  assert.equal(out.probeGiStrength, 1.0);
  assert.equal(out.ssrStrength, 0.85);
});

check("engine v0.12 knobs: every tier real, monotone cost", () => {
  assert.equal(game.ENGINE_VERSION, "0.28.0");
  const tiers = [0, 1, 2].map((t) => game.engineQualityKnobs(t));
  for (const k of tiers) {
    assert.equal(k.clustered, true);
    assert.equal(k.probeGi, true);
    assert.ok(k.ssrScale > 0 && k.ssrSteps > 0, "SSR on");
    assert.ok(k.probeGiStrength > 0 && k.ssrStrength > 0);
  }
  assert.ok(tiers[0].maxClusterLights < tiers[1].maxClusterLights);
  assert.ok(tiers[1].maxClusterLights < tiers[2].maxClusterLights);
  assert.ok(tiers[0].shadowAtlasSize < tiers[2].shadowAtlasSize);
  // Knobs agree with the engine tier presets they pin.
  for (let t = 0; t <= 2; t++) {
    const preset = eng.renderQualityForTier(t);
    const k = game.engineQualityKnobs(t);
    assert.equal(k.clustered, preset.clustered);
    assert.equal(k.maxClusterLights, preset.maxClusterLights);
    assert.equal(k.shadowAtlasSize, preset.shadowAtlasSize);
    assert.equal(k.probeGi, preset.probeGi);
    assert.equal(k.ssrScale, preset.ssrScale);
    assert.equal(k.ssrSteps, preset.ssrSteps);
  }
  // Tier clamping matches qualityTier.
  assert.deepEqual(game.engineQualityKnobs(9), tiers[2]);
  assert.deepEqual(game.engineQualityKnobs(-3), tiers[0]);
});


check("engine v0.13 world knobs: terrain/water/sky/crowd/streaming per tier", () => {
  const tiers = [0, 1, 2].map((t) => game.engineWorldKnobs(t));
  // Exact mirrors of the Rust for_tier presets at pin 2da7f554.
  assert.equal(tiers[0].terrain.baseResolution, 33);
  assert.equal(tiers[1].terrain.baseResolution, 65);
  assert.equal(tiers[2].terrain.baseResolution, 129);
  assert.equal(tiers[0].waterSky.gerstnerEnabled, false);
  assert.equal(tiers[2].waterSky.maxGerstnerWaves, 8);
  assert.equal(tiers[1].vegetation.densityFactor, 0.65);
  assert.equal(tiers[2].crowdTraffic.maxPedestrians, 180);
  assert.equal(tiers[0].streaming.textureBudgetBytes, 128 * 1024 * 1024);
  assert.equal(tiers[2].streaming.hizEnabled, true);
  assert.ok(tiers[0].streaming.uploadBytesPerFrame < tiers[2].streaming.uploadBytesPerFrame);
  assert.deepEqual(game.engineWorldKnobs(9), tiers[2]);
  assert.deepEqual(game.engineWorldKnobs(-3), tiers[0]);
  // Terrain: flat downtown, hills outside, deterministic.
  assert.equal(game.terrainHeightAt(0, 0), 0);
  assert.equal(game.terrainHeightAt(100, -50), 0);
  const hills = [game.terrainHeightAt(900, 300), game.terrainHeightAt(-1200, 800), game.terrainHeightAt(1500, -600)];
  assert.ok(hills.some((h) => h > 1), "outskirts rise: " + hills);
  assert.equal(game.terrainHeightAt(900, 300), hills[0]);
  // Water: bounded, time-varying, tier wave counts differ.
  const w1 = game.waterHeightAt(10, 20, 0, 1);
  assert.ok(Math.abs(w1) < 0.3);
  assert.notEqual(game.waterHeightAt(10, 20, 2.5, 1), w1);
  // Crowd/traffic caps: density-scaled, monotone, hysteresis radii.
  const plans = [0, 1, 2].map((t) => game.crowdTrafficPlan(t));
  assert.equal(plans[0].vehicles, 12);
  assert.equal(plans[2].pedestrians, 180);
  assert.ok(plans[0].vehicles < plans[1].vehicles && plans[1].vehicles < plans[2].vehicles);
  for (const plan of plans) assert.ok(plan.despawnRadius > plan.spawnRadius);
});

// --- net ------------------------------------------------------------------
check("net: pack/unpack roundtrip + ghost instances", () => {
  const career = game.newCareer();
  const setup = game.setupFor(career, "hatch");
  setup.paint = 5;
  setup.neon = 2;
  const vehicle = eng.newVehicle(12, -40, 1.2, eng.STOCK_VEHICLE_SPEC);
  vehicle.vx = 3;
  vehicle.vz = 20;
  const packed = game.packNetCar(vehicle, game.carById("hatch"), setup, 42);
  const remote = game.unpackNetCar({
    pos: [12, 0.42, -40],
    rotY: 1.2,
    custom: packed,
  });
  assert.equal(remote.carIndex, 1); // Accord is index 0, hatch index 1
  assert.equal(remote.paint, 5);
  assert.equal(remote.neon, 2);
  assert.equal(remote.progress, 42);
  assert.ok(Math.abs(remote.speed - Math.hypot(3, 20)) < 0.01);
  const instances = game.netCarInstances(remote);
  assert.ok(instances.length >= 5);
  assert.ok(instances[0].model.includes("car-hatch.glb"));
});

// --- engine mirrors used by the game ---------------------------------------
check("engine: city deterministic + routes sane", () => {
  const again = eng.generateCity();
  assert.deepEqual(again.buildings, city.buildings);
  assert.equal(city.buildings.length, 192);
  assert.equal(city.shards.length, 20);
  for (const mode of ["circuit", "sprint", "drift", "drag"]) {
    assert.ok(game.routeForMode(mode).length >= 3, mode);
  }
});


// --- Hartford real-map free-roam ------------------------------------------
check("hartford: real OSM data, attribution, landmarks", () => {
  assert.ok(hartford.HARTFORD_ATTRIBUTION.includes("OpenStreetMap"));
  assert.ok(hartford.HARTFORD_ATTRIBUTION.includes("ODbL"));
  assert.equal(hartford.HARTFORD_COUNTS.roads, 4135);
  assert.equal(hartford.HARTFORD_COUNTS.buildings, 1142);
  const names = hartford.HARTFORD_LANDMARKS.map((l) => l.n);
  for (const name of [
    "Connecticut State Capitol",
    "Soldiers and Sailors Memorial Arch",
    "Old State House",
    "Travelers Tower",
    "Bushnell Park",
  ]) {
    assert.ok(names.includes(name), name);
  }
  assert.ok(hartford.HARTFORD_LANDMARKS.length >= 160);
});

check("hartford: real OSM businesses + highway guide signs", () => {
  const biz = hartford.HARTFORD_BUSINESSES;
  assert.ok(biz.length >= 180, `businesses ${biz.length}`);
  const names = biz.map((b) => b.n);
  // Real downtown Hartford POIs from OSM name tags.
  for (const name of ["Dunkin'", "Barnes & Noble", "The Capital Grille",
                      "Hartford Stage", "CVS Pharmacy"]) {
    assert.ok(names.includes(name), name);
  }
  for (const b of biz) {
    assert.ok(b.k.includes(":"), b.k);
    assert.ok(Number.isFinite(b.x) && Number.isFinite(b.z));
  }
  const near = hartford.nearestHartfordBusiness(0, 0);
  assert.ok(near && near.dist < 400, `nearest business ${near && near.dist}`);
  const guides = hartford.HARTFORD_GUIDE_SIGNS;
  assert.ok(guides.length >= 40, `guide signs ${guides.length}`);
  const dests = guides.flatMap((g) => g.dest);
  for (const dest of ["Boston", "Waterbury", "Springfield",
                      "New Haven", "Downtown Hartford"]) {
    assert.ok(dests.includes(dest), dest);
  }
  assert.ok(guides.some((g) => g.exit === "30" &&
    (g.ref || "").includes("I 84")), "exit 30 I-84 guide");
  assert.ok(guides.some((g) => (g.ref || "").includes("I 91")),
    "I-91 guide");
  assert.ok(hartford.HARTFORD_COUNTS.pois >= 200);
  assert.ok(hartford.HARTFORD_COUNTS.guides >= 50);
});

check("hartford: elevation is real NED shape (river low, Capitol high)", () => {
  const river = hartford.hartfordGroundY(650, 60); // Connecticut River
  const capitol = hartford.hartfordGroundY(-739, 185);
  assert.ok(river < 8, `river y ${river}`);
  assert.ok(capitol > river + 6, `capitol ${capitol} vs river ${river}`);
});

check("hartford: I-84/I-91 viaduct deck separation + drivable", () => {
  assert.ok(hartford.HARTFORD_DECK_STATS.elevatedKm > 10,
    `elevated ${hartford.HARTFORD_DECK_STATS.elevatedKm} km`);
  assert.ok(hartford.HARTFORD_DECK_STATS.maxOffsetM > 10);
  // Find an I-84 deck point by scanning the deck index.
  let hit = null;
  for (let x = -900; x < 900 && !hit; x += 15) {
    for (let z = -700; z < 700; z += 15) {
      const h = hartford.hartfordDeckY(x, z);
      if (h && h.ref && h.ref.startsWith("I 84") && h.offset > 5.5 &&
          Math.abs(h.lateral) < 2 && Math.abs(h.px) < 600 &&
          Math.abs(h.pz) < 500) { hit = h; break; }
    }
  }
  assert.ok(hit, "I-84 deck point found");
  const terrain = hartford.hartfordGroundY(hit.px, hit.pz);
  // Street underneath: surface is terrain, deck overhead.
  assert.ok(Math.abs(
    hartford.hartfordSurfaceY(hit.px, hit.pz, terrain) - terrain) < 0.6,
    "under-deck surface is terrain");
  // On the deck: surface is the deck, >5.5 m of separation.
  assert.ok(Math.abs(
    hartford.hartfordSurfaceY(hit.px, hit.pz, hit.y) - hit.y) < 0.6,
    "on-deck surface is deck");
  assert.ok(hit.y - terrain > 5.5, `separation ${hit.y - terrain}`);
  // Drive the viaduct: car stays on deck, travels.
  const state = hartford.createHartford(game.newCareer());
  const v = state.vehicle;
  v.x = hit.px; v.z = hit.pz; v.heading = hit.heading;
  v.y = hit.y + 0.42; v.prevGroundY = hit.y;
  v.vx = Math.sin(hit.heading) * 18;
  v.vz = Math.cos(hit.heading) * 18;
  const x0 = v.x, z0 = v.z;
  let minClear = Infinity;
  for (let i = 0; i < 360; i++) {
    hartford.stepHartford(state, full, 1 / 60);
    // First 2.5 s on the viaduct (later the road may grade
    // into the tunnel/ramp legitimately).
    if (i < 150) {
      minClear = Math.min(minClear,
        v.y - 0.42 - hartford.hartfordGroundY(v.x, v.z));
    }
  }
  assert.ok(Math.hypot(v.x - x0, v.z - z0) > 60, "travelled on I-84");
  assert.ok(minClear > 3.5, `stayed on deck, min clearance ${minClear}`);
  // Guardrail: aim across the deck, parapet keeps car on it.
  v.x = hit.px; v.z = hit.pz;
  v.heading = hit.heading + Math.PI / 2;
  v.y = hit.y + 0.42; v.prevGroundY = hit.y; v.grounded = true;
  v.vx = Math.sin(v.heading) * 10;
  v.vz = Math.cos(v.heading) * 10;
  for (let i = 0; i < 180; i++) hartford.stepHartford(state, full, 1 / 60);
  const after = hartford.hartfordDeckY(v.x, v.z, v.y - 0.42, 4);
  assert.ok(after && Math.abs(after.lateral) <= after.half + 0.6,
    `guardrail held, lateral ${after && after.lateral}`);
  assert.ok(v.y - 0.42 - hartford.hartfordGroundY(v.x, v.z) > 3.5,
    "still on deck after guardrail hit");
  // Reset on deck stays on deck; reset under deck stays street.
  hartford.resetHartfordToRoad(state);
  assert.ok(state.vehicle.y - 0.42 -
    hartford.hartfordGroundY(state.vehicle.x, state.vehicle.z) > 3.5,
    "reset kept deck level");
});

check("vehicle: slope gravity, crest + deck-edge airborne", () => {
  const spec = eng.STOCK_VEHICLE_SPEC;
  // Coast uphill (10% grade): speed bleeds faster than flat.
  const coast = (grade) => {
    const v = eng.newVehicle(0, 0, 0, spec);
    v.vz = 20; v.prevGroundY = 0;
    for (let i = 0; i < 180; i++) {
      eng.stepVehicle(v, spec, idle, (x, z) => z * grade, 1 / 60);
    }
    return Math.hypot(v.vx, v.vz);
  };
  assert.ok(coast(0.10) < coast(0) - 2,
    `uphill ${coast(0.10)} vs flat ${coast(0)}`);
  assert.ok(coast(-0.10) > coast(0) + 1, "downhill gains");
  // Crest: parabolic hill at speed -> airborne.
  const v = eng.newVehicle(0, -60, 0, spec);
  v.vz = 26; v.prevGroundY = -0.02 * 3600 / 10;
  let airborne = false;
  for (let i = 0; i < 360; i++) {
    eng.stepVehicle(v, spec, full,
      (x, z) => Math.max(0, 12 - 0.012 * z * z), 1 / 60);
    if (!v.grounded) airborne = true;
  }
  assert.ok(airborne, "crest launched the car");
  // Flat deck edge: ground drops 7 m, car falls, not snaps.
  const d = eng.newVehicle(0, -20, 0, spec);
  d.vz = 16; d.y = 7.42; d.prevGroundY = 7;
  let fell = false;
  for (let i = 0; i < 240; i++) {
    eng.stepVehicle(d, spec, full, (x, z) => (z < 0 ? 7 : 0), 1 / 60);
    if (!d.grounded && d.y > 2) fell = true;
  }
  assert.ok(fell, "deck edge: airborne fall");
  assert.ok(Math.abs(d.y - 0.42) < 0.3, `landed on street y=${d.y}`);
});

check("hartford: spawn on Main St, drives, streaming resident set sane", () => {
  const career = game.newCareer();
  const state = hartford.createHartford(career);
  const road = hartford.nearestHartfordRoad(state.vehicle.x, state.vehicle.z);
  assert.ok(road.dist < 2, `spawn dist to road ${road.dist}`);
  const stats = state.streaming.stats();
  assert.ok(stats.registeredCells >= 100, `cells ${stats.registeredCells}`);
  assert.ok(stats.residentCells > 3 && stats.residentCells <= 30,
    `resident ${stats.residentCells}`);
  assert.ok(stats.residentBytes <= 26 * 1024 * 1024, "budget");
  const instances = hartford.hartfordStaticInstances(state);
  const cells = instances.filter((i) => i.model.includes("hartford-cell-"));
  assert.equal(cells.length, stats.residentCells);
  // County ribbons (road.glb) + parked cars join the static scene.
  for (const i of instances) {
    assert.ok(
      i.model.includes("hartford-cell-") ||
        i.model.includes("road.glb") ||
        /car-(sedan|hatch|coupe)-lod[12]\.glb$/.test(i.model) ||
        /wheel-[0-2]-lod[12]\.glb$/.test(i.model) ||
        /building-[0-5]-[0-3]\.glb$/.test(i.model),
      i.model,
    );
  }
  assert.ok(
    instances.some((i) => /car-(sedan|hatch|coupe)-lod/.test(i.model)),
    "hartford parked cars streamed at spawn",
  );
  // Drive 6 s full throttle: car moves and stays finite/in bounds-ish.
  const x0 = state.vehicle.x;
  const z0 = state.vehicle.z;
  for (let i = 0; i < 360; i++) hartford.stepHartford(state, full, 1 / 60);
  assert.ok(Math.hypot(state.vehicle.x - x0, state.vehicle.z - z0) > 40,
    "car travelled");
  assert.ok(Number.isFinite(state.vehicle.y));
  // Teleport to the Capitol: streaming follows, landmark visits.
  state.vehicle.x = -739;
  state.vehicle.z = 185;
  state.vehicle.vx = 0;
  state.vehicle.vz = 0;
  const out = hartford.stepHartford(state, idle, 1 / 60);
  assert.ok(state.visited.includes("Connecticut State Capitol") || out.landmark);
  assert.ok(hartford.hartfordStatsLabel(state).includes("Streaming:"));
});

check("hartford: reset to nearest real road", () => {
  const state = hartford.createHartford(game.newCareer());
  state.vehicle.x += 55;
  state.vehicle.z += 40;
  hartford.resetHartfordToRoad(state);
  const road = hartford.nearestHartfordRoad(state.vehicle.x, state.vehicle.z);
  assert.ok(road.dist < 0.5, `reset dist ${road.dist}`);
  assert.equal(state.vehicle.vx, 0);
});

check("hartford wave3: suburb static scene + reset stays in West Hartford", () => {
  const career = game.newCareer();
  const state = hartford.createHartford(career);
  // Teleport to West Hartford centre (real town boundary centroid).
  const wh = hartford.COUNTY_TOWNS.find((t) => t.n === "West Hartford");
  state.vehicle.x = wh.x;
  state.vehicle.z = wh.z;
  hartford.resetHartfordToRoad(state);
  assert.equal(hartford.countyTownAt(state.vehicle.x, state.vehicle.z).n,
    "West Hartford");
  assert.ok(Math.hypot(state.vehicle.x - wh.x, state.vehicle.z - wh.z) < 400,
    "reset snapped to a nearby suburb street, not downtown");
  const instances = hartford.hartfordStaticInstances(state);
  const buildings = instances.filter((i) => /building-[0-5]-[0-3]\.glb$/.test(i.model));
  const ribbons = instances.filter((i) => i.model.includes("road.glb"));
  assert.ok(buildings.length > 50, `suburb buildings ${buildings.length}`);
  assert.ok(buildings.length <= 800, "building cap");
  assert.ok(ribbons.length > 20, `suburb ribbons ${ribbons.length}`);
  assert.ok(hartford.countyHudLabel(state).includes("West Hartford"));
  // Step the sim in the suburb: traffic/peds populate, finite state.
  const input = { throttle: 0.6, brake: 0, steer: 0, handbrake: false, nitro: false };
  for (let i = 0; i < 180; i++) hartford.stepHartford(state, input, 1 / 60);
  assert.ok(Number.isFinite(state.vehicle.x) && Number.isFinite(state.vehicle.z));
  assert.ok(state.county.traffic.length >= 4, "suburb traffic");
});

check("hartford: rigid props knock, fly, settle (TS bodies)", () => {
  const state = hartford.createHartford(game.newCareer());
  const cone = state.props[0];
  assert.equal(cone.body.kind, "dynamic");
  assert.ok(cone.body.sleeping);
  // Drive the car into the cone.
  state.vehicle.x = cone.body.position.x;
  state.vehicle.z = cone.body.position.z - 1.2;
  state.vehicle.vx = 0;
  state.vehicle.vz = 14;
  hartford.stepHartford(state, idle, 1 / 60);
  assert.ok(!cone.body.sleeping || Math.hypot(cone.body.velocity.x, cone.body.velocity.z) > 0,
    "cone woke/moved");
  const startX = cone.body.position.x;
  const startZ = cone.body.position.z;
  for (let i = 0; i < 600; i++) hartford.stepHartford(state, idle, 1 / 60);
  assert.ok(Math.hypot(cone.body.position.x - startX, cone.body.position.z - startZ) > 0.5
    || cone.body.sleeping, "cone travelled or settled");
  assert.ok(Number.isFinite(cone.body.position.y));
  const ground = hartford.hartfordGroundY(cone.body.position.x, cone.body.position.z);
  assert.ok(cone.body.position.y >= ground, "cone not under terrain");
});

check("hartford: ground probe + minimap + lights", () => {
  const state = hartford.createHartford(game.newCareer());
  const probe = hartford.hartfordGroundProbe(state);
  assert.ok(Math.abs(probe - hartford.hartfordGroundY(state.vehicle.x, state.vehicle.z)) < 1.5);
  const p = hartford.hartfordMinimapPoint(state.vehicle.x, state.vehicle.z, 148);
  assert.ok(p.left >= 0 && p.left <= 148 && p.top >= 0 && p.top <= 148);
  const lights = hartford.hartfordLights(state, 1, 1);
  // Visual overhaul: 2 headlights + 7 nearest derived
  // streetlight spots (was headlights only), shadow flags
  // sum to the tier-1 spot budget, commercial pools present.
  assert.equal(lights.spots.length, 9);
  assert.equal(lights.spots.filter((s) => s.shadow).length, 4);
  assert.ok(lights.points.length >= 8, `hartford points ${lights.points.length}`);
  assert.ok(lights.fog.density > 0);
  assert.ok(
    hartford.HARTFORD_STREETLAMPS.length > 400,
    `derived lamps ${hartford.HARTFORD_STREETLAMPS.length}`,
  );
  assert.ok(hartford.HARTFORD_COMMERCIAL_FRONTAGE.length > 300);
  // A derived lamp stands near spawn (Main St / Central Row).
  const nearLamp = Math.min(
    ...hartford.HARTFORD_STREETLAMPS.map((l) =>
      Math.hypot(l.x - state.vehicle.x, l.z - state.vehicle.z),
    ),
  );
  assert.ok(nearLamp < 40, `nearest lamp ${nearLamp} m from spawn`);
  // Tier-gated Hartford spot counts: 2+4 / 2+7 / 2+10.
  assert.equal(hartford.hartfordLights(state, 1, 0).spots.length, 6);
  assert.equal(hartford.hartfordLights(state, 1, 2).spots.length, 12);
});


check("1.6.0 damage persistence + adaptive knobs in career save", () => {
  const career = game.newCareer();
  game.storeDamage(career, "accord", { front: 0.7, rear: 0.1, left: 0, right: 2 });
  assert.equal(game.damageForCar(career, "accord").front, 0.7);
  assert.equal(game.damageForCar(career, "accord").right, 1, "clamped");
  career.contractStreak = 4;
  career.adaptiveKnobs = { mode: "quality", targetFps: 30, ssr: false, probeGi: true, clustered: true };
  const restored = game.deserializeCareer(game.serializeCareer(career));
  assert.equal(restored.damageByCar.accord.front, 0.7);
  assert.equal(restored.contractStreak, 4);
  assert.equal(restored.adaptiveKnobs.mode, "quality");
  assert.equal(restored.adaptiveKnobs.ssr, false);
  const resolved = game.resolveAdaptiveKnobs(restored.adaptiveKnobs, 1);
  assert.equal(resolved.ceilingTier, 2);
  assert.equal(resolved.targetMs, 33.3);
  assert.equal(game.cycleAdaptiveMode(restored.adaptiveKnobs).mode, "auto");
  assert.equal(game.sanitizeAdaptiveKnobs({ mode: "bogus" }).mode, "auto");
  // Hartford spawns with the persisted damage for the current car.
  const state = hartford.createHartford(restored);
  assert.equal(state.damage.front, 0.7);
  // Knobs reach the lights rig: SSR off zeroes strength.
  const rig = hartford.hartfordLights(state, 1, 1);
  const lit = game.applyRealismLights(rig, { tier: 1, knobs: restored.adaptiveKnobs });
  assert.equal(lit.ssrStrength, 0);
  assert.ok(lit.probeGiStrength > 0);
});

check("1.6.0 interior use through Hartford state", () => {
  const career = game.newCareer();
  const state = hartford.createHartford(career);
  state.vehicle.x = -738.5; state.vehicle.z = 184.8;
  state.vehicle.vx = 0; state.vehicle.vz = 0;
  state.damage.front = 0.8;
  hartford.stepHartford(state, idle, 1 / 60);
  assert.ok(state.interior, "parked inside capitol garage");
  const result = hartford.useCurrentInterior(state, 5000);
  assert.ok(result.repaired && result.cost > 0);
  assert.equal(state.damage.front, 0);
  assert.ok(hartford.countyHudLabel(state).includes("inside"));
});

check("1.11.5 adaptive perf: quantized scale, tier drop/recover, tick pacing", () => {
  let perf = game.initialUndergroundPerf(1);
  assert.equal(perf.scale, 0.75);
  assert.equal(perf.tierCap, 1);
  // Sustained 80 ms: scale steps down the quantized grid to
  // the 0.67 floor (dwell between steps, so TAA history
  // survives), then the tier cap drops and scale restores.
  for (let i = 0; i < 30; i++) perf = game.stepUndergroundPerf(perf, 80, 1);
  assert.equal(perf.scale, game.UNDERGROUND_SCALE_FLOOR);
  assert.equal(perf.tierCap, 1);
  while (perf.tierCap > 0) perf = game.stepUndergroundPerf(perf, 80, 1);
  assert.equal(perf.scale, 0.8); // tier drop restores scale
  // Headroom: scale recovers to 1, then tier restores.
  for (let i = 0; i < 400; i++) perf = game.stepUndergroundPerf(perf, 15, 1);
  assert.equal(perf.tierCap, 1);
  // User tier is the ceiling; tick pacing adds no latency.
  assert.equal(game.stepUndergroundPerf(perf, 15, 0).tierCap, 0);
  assert.equal(game.tickDelayMs(5), 11);
  assert.equal(game.tickDelayMs(33), 0);
  assert.equal(game.tickDelayMs(0), 16);
});

check("visual overhaul: underglow neon, taillight, shutter, FOV", () => {
  const vehicle = eng.newVehicle(0, 0, 0, eng.STOCK_VEHICLE_SPEC);
  // Underglow follows the garage neon colour (Magenta here).
  const magenta = game.nightLights(city, vehicle, 0, 1, undefined, undefined, 1);
  assert.deepEqual(magenta.points[14].color, game.NEONS[1].rgb);
  // Neon Off omits the underglow point entirely.
  const off = game.nightLights(
    city, vehicle, 0, 1, undefined, undefined, game.NEONS.length - 1,
  );
  assert.equal(off.points.length, 15);
  // Taillight pool sits behind the car (heading 0 = +z fwd).
  const tail = magenta.points[15];
  assert.ok(tail.pos[2] < vehicle.z && tail.color[0] === 1 && tail.range <= 7);
  // Motion-blur shutter widens with speed.
  assert.equal(magenta.motionBlurShutter, 0.5);
  vehicle.vz = 50;
  assert.equal(game.nightLights(city, vehicle, 0, 1).motionBlurShutter, 0.85);
  // Chase FOV lerps toward 62+14+nitro8, never snaps.
  vehicle.nitroActive = true;
  const rig = { x: 0, y: 4, z: -9, heading: 0 };
  const first = game.chaseCamera(rig, vehicle, 1 / 60, 0, 1);
  assert.ok(first.fov > 62 && first.fov < 84, `fov lerp ${first.fov}`);
  let cam = first;
  for (let i = 0; i < 240; i++) cam = game.chaseCamera(rig, vehicle, 1 / 60, 0, 1);
  assert.ok(Math.abs(cam.fov - 84) < 0.1, `fov settled ${cam.fov}`);
  // Speed shake is tier-gated: tier 0 eye is shake-free.
  const rigDry = { x: 0, y: 4, z: -9, heading: 0 };
  const dryCam = game.chaseCamera(rigDry, vehicle, 1 / 60, 0, 0);
  assert.equal(dryCam.eye[0], rigDry.x);
});

check("collision: polygon footprint, no AABB-corner invisible wall", () => {
  const ell = [[0, 20], [20, 20], [20, 30], [10, 30], [10, 40], [0, 40]];
  assert.ok(eng.polygonDistance(15, 35, ell) > 0, "notch is street");
  assert.ok(eng.polygonDistance(5, 30, ell) < 0, "centre is inside");
  const v = eng.newVehicle(15, 52, Math.PI, eng.STOCK_VEHICLE_SPEC);
  v.vz = -25;
  let hitInNotch = 0;
  for (let i = 0; i < 45; i++) {
    eng.stepVehicle(v, eng.STOCK_VEHICLE_SPEC, { ...idle, throttle: 0.6 }, () => 0, 1 / 60);
    const hit = eng.collideVehiclePolygons(v, eng.STOCK_VEHICLE_SPEC, [ell]);
    if (v.z > 34) hitInNotch = Math.max(hitInNotch, hit.strength);
  }
  assert.equal(hitInNotch, 0);
  assert.ok(v.z < 40, `drove into notch ${v.z}`);
});

check("collision: car-vs-car contacts at the body, not before", () => {
  const spec = eng.STOCK_VEHICLE_SPEC;
  const a = eng.newVehicle(0, 0, 0, spec);
  const b = eng.newVehicle(2.65, 0, 0, spec);
  a.vz = 20; b.vz = 20;
  assert.equal(eng.collideVehicles(a, spec, b, spec).strength, 0, "side gap is clear");
  const c = eng.newVehicle(0, 0, 0, spec);
  const d = eng.newVehicle(0, 4.4, 0, spec);
  c.vz = 25; d.vz = 5;
  const hit = eng.collideVehicles(c, spec, d, spec);
  assert.ok(hit.strength > 5, `rear-end contact ${hit.strength}`);
  assert.ok(d.vz > 5, "struck car pushed");
});

check("collision: every city prop placement has a collider + mesh", () => {
  const props = game.cityPropPlacements(city);
  const polys = game.cityCollisionPolygons(city);
  assert.ok(props.length > 700, `placements ${props.length}`);
  assert.ok(polys.length >= props.length, `polys ${polys.length}`);
  // Storefronts and poles are solid: drive at one of each.
  const polyIndex = new game.PolygonIndex(polys);
  const polysNear = (x, z) => polyIndex.near(x, z);
  for (const model of ["storefront.glb", "streetlight.glb", "bus-stop.glb"]) {
    const prop = props.find((p) => p.model === model);
    assert.ok(prop, model);
    const heading = prop.rotY + Math.PI;
    const v = eng.newVehicle(
      prop.x - Math.sin(prop.rotY) * 14,
      prop.z - Math.cos(prop.rotY) * 14,
      heading,
      eng.STOCK_VEHICLE_SPEC,
    );
    // Approach along the prop facing axis from the street side
    // for storefronts; head-on for poles/props.
    v.x = prop.x + Math.sin(prop.rotY) * 14;
    v.z = prop.z + Math.cos(prop.rotY) * 14;
    v.heading = prop.rotY + Math.PI;
    v.vx = Math.sin(v.heading) * 18;
    v.vz = Math.cos(v.heading) * 18;
    let worst = 0;
    for (let i = 0; i < 180; i++) {
      const hit = game.stepAndCollide(
        v, eng.STOCK_VEHICLE_SPEC, { ...idle, throttle: 0.8 },
        () => 0, 1 / 60, () => [], polysNear,
      );
      worst = Math.max(worst, hit.strength);
    }
    assert.ok(worst > 3, `${model} solid, impact ${worst}`);
  }
  // Arch legs stand at the curbs, never in a driving lane.
  const [gx, gz] = game.garageArchPos(city);
  for (const leg of game.archCollisionPolygons(gx, gz, Math.PI)) {
    for (const lane of [-4, 4]) {
      assert.ok(
        eng.polygonDistance(gx + lane, gz, leg) > 1.2,
        `garage arch leg clear of lane ${lane}`,
      );
    }
  }
});

check("collision: Hartford footprints, cook colliders, parked spacing", () => {
  assert.equal(hartford.HARTFORD_BUILDING_POLYS.length, 1142);
  assert.ok(hartford.HARTFORD_COOK_COLLIDERS > 4000,
    `cook colliders ${hartford.HARTFORD_COOK_COLLIDERS}`);
  const parked = hartford.HARTFORD_PARKED_CARS;
  for (let i = 0; i < parked.length; i++) {
    for (let j = i + 1; j < parked.length; j++) {
      const dx = parked[i].x - parked[j].x;
      const dz = parked[i].z - parked[j].z;
      assert.ok(dx * dx + dz * dz >= 16, "parked cars do not overlap");
    }
  }
  // No parked car inside a building footprint.
  const idx = new game.PolygonIndex(hartford.HARTFORD_BUILDING_POLYS, 64);
  for (const p of parked) {
    for (const poly of idx.near(p.x, p.z)) {
      assert.ok(eng.polygonDistance(p.x, p.z, poly) > 1.0,
        "parked clear of facade");
    }
  }
});

check("collision: Hartford roadblock cars are solid", () => {
  const state = hartford.createHartford(game.newCareer());
  const v = state.vehicle;
  state.wanted.level = 3;
  v.vx = Math.sin(v.heading) * 22;
  v.vz = Math.cos(v.heading) * 22;
  let worst = 0;
  let planted = null;
  for (let i = 0; i < 60 * 9; i++) {
    const out = hartford.stepHartford(state, { ...idle, throttle: 0.85 }, 1 / 60);
    worst = Math.max(worst, out.impact);
    if (!planted && state.roadblock.cars.length > 0) {
      planted = { ...state.roadblock.cars[1] };
    }
    if (planted && state.roadblock.cars.length > 0) {
      // Planted, not teleporting ahead of the player.
      assert.ok(
        Math.hypot(
          state.roadblock.cars[1].x - planted.x,
          state.roadblock.cars[1].z - planted.z,
        ) < 1,
        "roadblock stays planted",
      );
    }
    if (worst > 3) break;
  }
  assert.ok(planted, "roadblock planted at wanted 3");
  assert.ok(worst > 3, `roadblock/pursuer impact ${worst}`);
});

// --- wave 5 audio ---------------------------------------------------
check("audio: engine bed picks RPM bands with hysteresis + dwell", () => {
  // Cold start at idle, throttle closed: coast idle band.
  let pick = game.pickEngineBed(900, 0, null, 0);
  assert.equal(pick.sound, "engine-900-coast");
  // Full throttle pulls away: load variant, then bands climb.
  pick = game.pickEngineBed(1400, 1, pick.state, 1);
  assert.equal(pick.sound, "engine-1500");
  pick = game.pickEngineBed(4300, 1, pick.state, 2);
  assert.equal(pick.sound, "engine-3900");
  // Hovering just over the 3900/4800 midpoint (4327) by <5%
  // must not chatter into the next band.
  const hover = game.pickEngineBed(4400, 1, pick.state, 3);
  assert.equal(hover.sound, "engine-3900");
  assert.equal(hover.switched, false);
  // Clearly over: switches. Dwell blocks an instant switch back.
  const up = game.pickEngineBed(4700, 1, hover.state, 4);
  assert.equal(up.sound, "engine-4800");
  const dwell = game.pickEngineBed(3000, 1, up.state, 4.1);
  assert.equal(dwell.sound, "engine-4800");
  // Throttle lift -> coast variant of the same band; feathering
  // in the hysteresis zone (0.16..0.38) keeps coast.
  const lift = game.pickEngineBed(4600, 0, up.state, 5);
  assert.equal(lift.sound, "engine-4800-coast");
  const feather = game.pickEngineBed(4600, 0.25, lift.state, 6);
  assert.equal(feather.sound, "engine-4800-coast");
  const backOn = game.pickEngineBed(4600, 0.9, feather.state, 7);
  assert.equal(backOn.sound, "engine-4800");
  // Gear-shift rpm drop across 2+ bands switches immediately
  // (after dwell), landing on the lower band.
  const shifted = game.pickEngineBed(2400, 1, backOn.state, 8);
  assert.equal(shifted.sound, "engine-2200");
});

check("audio: volume default, sanitize, cycle, old-save migration", () => {
  assert.equal(game.newCareer().volume, 0.7);
  assert.equal(game.sanitizeVolume(undefined), 0.7);
  assert.equal(game.sanitizeVolume("loud"), 0.7);
  assert.equal(game.sanitizeVolume(2), 1);
  assert.equal(game.sanitizeVolume(-1), 0);
  assert.equal(game.cycleVolume(0.7), 0.85);
  assert.equal(game.cycleVolume(1), 0);
  assert.equal(game.cycleVolume(0), 0.25);
  // Old save without volume/muted fields loads with defaults.
  const old = game.newCareer();
  delete old.volume;
  delete old.muted;
  const loaded = game.deserializeCareer(game.serializeCareer(old));
  assert.equal(loaded.volume, 0.7);
  assert.equal(loaded.muted, false);
  const quiet = game.newCareer();
  quiet.volume = 0.25;
  quiet.muted = true;
  const reloaded = game.deserializeCareer(game.serializeCareer(quiet));
  assert.equal(reloaded.volume, 0.25);
  assert.equal(reloaded.muted, true);
});

check("audio: synth engine is audible-band, ambience is a quiet bed", () => {
  const stats = (pcm) => {
    let peak = 0, sum = 0, lp = 0, hf = 0;
    for (const v of pcm) {
      peak = Math.max(peak, Math.abs(v));
      sum += v * v;
      lp += 0.069 * (v - lp);
      hf += (v - lp) * (v - lp);
    }
    return { peak, rms: Math.sqrt(sum / pcm.length), hfShare: hf / sum };
  };
  // Old idle band: 1.6% of energy above 250 Hz (inaudible on
  // laptop speakers). New voice must carry real harmonic energy.
  for (const rpm of eng.ENGINE_BAND_RPMS) {
    const load = stats(eng.synthPcm(eng.engineSoundName(rpm, false), 1));
    const coast = stats(eng.synthPcm(eng.engineSoundName(rpm, true), 1));
    assert.ok(load.hfShare > 0.16, `engine-${rpm} hf share ${load.hfShare}`);
    assert.ok(coast.rms < load.rms * 0.71, `engine-${rpm} coast not quieter`);
    assert.ok(load.peak <= 0.82, `engine-${rpm} peak ${load.peak}`);
  }
  const ambience = stats(eng.synthPcm("city-ambience", 1));
  assert.ok(ambience.rms < 0.035 && ambience.peak < 0.25, "ambience not a bed");
  const night = stats(eng.synthPcm("night-loop", 1));
  assert.ok(night.peak < 0.36 && night.rms < 0.06, "night-loop still loud");
  const skid = stats(eng.synthPcm("skid", 1));
  assert.ok(skid.peak <= 0.4, "skid still piercing-hot");
  const crash = stats(eng.synthPcm("crash", 1));
  assert.ok(crash.peak > 0.4 && crash.hfShare < 0.25, "crash needs thud body");
  // Durations the scheduler retriggers on.
  assert.ok(Math.abs(eng.SOUND_DURATIONS["engine-3900"] - 4) < 0.05);
  assert.equal(eng.SOUND_DURATIONS["city-ambience"], 16);
  assert.equal(eng.SOUND_FILES["passby"], "passby.wav");
});

check("integration: cook colliders carry topY (deck vs pier)", () => {
  const pts = hartford.HARTFORD_COOK_COLLIDER_POINTS;
  assert.ok(pts.length > 4000);
  assert.ok(pts.every((c) => c.length === 4 && Number.isFinite(c[3])),
    "every cook collider has a topY");
  // Piers top out at deck underside: some colliders sit under
  // an elevated deck surface (car on deck must not hit them),
  // while towers/arch legs stay tall.
  let underDeck = 0;
  for (const [x, z, , topY] of pts) {
    const deck = hartford.hartfordDeckY(x, z);
    if (deck && deck.offset > 5 && topY < deck.y - 0.3) underDeck++;
  }
  assert.ok(underDeck > 100, `piers/props under deck ${underDeck}`);
});

console.log(`underground-test: ${passed} passed`);
