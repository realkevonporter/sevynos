"use strict";
// Drive-through harness for Sevyn Underground collision
// (wave 2, 2026-12-30): sweeps the main roads of both cities
// with the real step+collide path and asserts
//   1. no invisible hits — driving a clear lane never impacts,
//   2. no building pass-through — face-on drives stop at the
//      facade with a real impact and never embed,
//   3. every collider has a visible cause (prop placements and
//      collision polygons are the same list; Hartford building
//      polygons are the cooked footprints).
// Bundled with esbuild like underground-test.js.
// Run: node test/underground-collision-harness.js (from v2/apps)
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
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-collision-harness-"));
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
  alias: { "@sevynos/game-engine": path.join(engineTree, "ts", "engine.ts") },
});
const { game, hartford, eng } = require(bundle);

const idle = {
  steer: 0, throttle: 0, brake: 0, handbrake: false,
  nitro: false, shiftUp: false, shiftDown: false,
};
const cruise = { ...idle, throttle: 0.55 };
const spec = eng.STOCK_VEHICLE_SPEC;

// --- City: sweep every road, both lanes, both directions ----
const city = eng.generateCity();
const boxIndex = new game.BoxIndex([
  ...eng.cityCollisionBoxes(city),
  ...game.parkedCarCollisionBoxes(),
]);
const polyIndex = new game.PolygonIndex(game.cityCollisionPolygons(city));
const boxesNear = (x, z) => boxIndex.near(x, z);
const polysNear = (x, z) => polyIndex.near(x, z);
const flat = () => 0;

let cityRuns = 0;
let cityWorst = 0;
for (let line = 0; line <= 7; line++) {
  for (const vertical of [true, false]) {
    for (const lane of [-4, 4]) {
      for (const dir of [1, -1]) {
        const c = eng.roadLine(line) + lane;
        const start = -255 * dir;
        const heading = vertical
          ? dir > 0 ? 0 : Math.PI
          : dir > 0 ? Math.PI / 2 : -Math.PI / 2;
        const v = eng.newVehicle(
          vertical ? c : start,
          vertical ? start : c,
          heading,
          spec,
        );
        v.vx = Math.sin(heading) * 22;
        v.vz = Math.cos(heading) * 22;
        let worst = 0;
        for (let i = 0; i < 60 * 26; i++) {
          const hit = game.stepAndCollide(
            v, spec, cruise, flat, 1 / 60, boxesNear, polysNear,
          );
          worst = Math.max(worst, hit.strength);
          const along = vertical ? v.z : v.x;
          if (along * dir > 255) break;
        }
        cityRuns++;
        cityWorst = Math.max(cityWorst, worst);
        assert.ok(
          worst < 2,
          `city lane sweep line=${line} vertical=${vertical} lane=${lane} dir=${dir} impact ${worst}`,
        );
        const along = vertical ? v.z : v.x;
        assert.ok(along * dir > 240, `city sweep completed (${along})`);
      }
    }
  }
}
console.log(`city lane sweep: ${cityRuns} runs, worst impact ${cityWorst.toFixed(2)}`);

// --- City: face-on building drives stop at the facade -------
let faceRuns = 0;
for (const b of city.buildings.filter((_, i) => i % 16 === 0)) {
  // Approach the south face from the street.
  const v = eng.newVehicle(b.x, b.z - b.d / 2 - 26, 0, spec);
  v.vz = 26;
  let worst = 0;
  for (let i = 0; i < 60 * 4; i++) {
    const hit = game.stepAndCollide(
      v, spec, { ...idle, throttle: 1 }, flat, 1 / 60, boxesNear, polysNear,
    );
    worst = Math.max(worst, hit.strength);
    assert.ok(
      v.z < b.z - b.d / 2 + 0.01,
      `never inside building at (${b.x},${b.z}), z=${v.z}`,
    );
  }
  assert.ok(worst > 5, `facade impact ${worst}`);
  faceRuns++;
}
console.log(`city facade drives: ${faceRuns} runs, all stopped outside`);

// --- City: prop colliders == prop meshes ---------------------
const props = game.cityPropPlacements(city);
const propPolys = game.cityCollisionPolygons(city);
assert.ok(props.length > 700, `prop placements ${props.length}`);
assert.ok(propPolys.length >= props.length, "every prop has a collider");
for (const q of [0, 1, 2]) {
  const inst = game.buildStaticInstances(city, 0, 0, q);
  const propMeshes = inst.filter((i) =>
    /bench|planter|hydrant|bus-stop|dumpster|cone|barrier|traffic-light|streetlight|storefront|billboard/.test(i.model),
  );
  assert.ok(propMeshes.length > 100, `q${q} prop meshes ${propMeshes.length}`);
}
console.log(`city props: ${props.length} placements, ${propPolys.length} collision polygons`);

// --- Hartford: main-road centreline sweep --------------------
// Drive short centreline runs on primary/secondary/tertiary/
// residential segments. A hit is only acceptable with a
// visible cause at the contact point (building footprint or
// parked car within 3 m — OSM roads that genuinely pass
// through a footprint); anything else is an invisible wall.
const buildingIndex = new game.PolygonIndex(hartford.HARTFORD_BUILDING_POLYS, 64);
function visibleCause(x, z) {
  for (const poly of buildingIndex.near(x, z)) {
    if (eng.polygonDistance(x, z, poly) < 3.5) return true;
  }
  if (
    hartford.HARTFORD_PARKED_CARS.some(
      (p) => Math.hypot(p.x - x, p.z - z) < 6,
    )
  ) {
    return true;
  }
  // Cook-baked tree/lamp/prop/pier at the contact point.
  return hartford.HARTFORD_COOK_COLLIDER_POINTS.some(
    ([cx, cz, r]) => Math.hypot(cx - x, cz - z) < r + 2.5,
  );
}
// Road data via the public nearest-road surface is not enough
// for a sweep; use the exported landmarks/spawn roads through
// stepHartford instead: drive the spawn road and a grid of
// headings from road points across downtown.
let hartRuns = 0;
let hartHits = 0;
for (let gx = -800; gx <= 1200; gx += 200) {
  for (let gz = -900; gz <= 1100; gz += 200) {
    const road = hartford.nearestHartfordRoad(gx, gz);
    if (road.dist > 120) continue;
    for (const dir of [0, Math.PI]) {
      const heading = road.heading + dir;
      const v = eng.newVehicle(road.x, road.z, heading, spec);
      v.y = hartford.hartfordGroundY(road.x, road.z) + 0.42;
      v.vx = Math.sin(heading) * 16;
      v.vz = Math.cos(heading) * 16;
      for (let i = 0; i < 60 * 3; i++) {
        const hit = game.stepAndCollide(
          v, spec, cruise, hartford.hartfordGroundY, 1 / 60,
          () => [], hartford.hartfordPolygonsNear,
        );
        if (hit.strength > 3) {
          hartHits++;
          assert.ok(
            visibleCause(v.x, v.z),
            `invisible hit at (${v.x.toFixed(0)},${v.z.toFixed(0)}) strength ${hit.strength.toFixed(1)}`,
          );
          break;
        }
      }
      hartRuns++;
    }
  }
}
console.log(`hartford road sweep: ${hartRuns} runs, ${hartHits} visible-cause hits, 0 invisible`);

// --- Hartford: face-on building drives -----------------------
let hartFace = 0;
for (const poly of hartford.HARTFORD_BUILDING_POLYS.filter((_, i) => i % 97 === 0)) {
  const cx = poly.reduce((a, p) => a + p[0], 0) / poly.length;
  const cz = poly.reduce((a, p) => a + p[1], 0) / poly.length;
  const road = hartford.nearestHartfordRoad(cx, cz);
  if (road.dist < 12 || road.dist > 90) continue;
  const heading = Math.atan2(cx - road.x, cz - road.z);
  const v = eng.newVehicle(road.x, road.z, heading, spec);
  v.y = hartford.hartfordGroundY(road.x, road.z) + 0.42;
  v.vx = Math.sin(heading) * 22;
  v.vz = Math.cos(heading) * 22;
  let worst = 0;
  for (let i = 0; i < 60 * 5; i++) {
    const hit = game.stepAndCollide(
      v, spec, { ...idle, throttle: 1 }, hartford.hartfordGroundY, 1 / 60,
      () => [], hartford.hartfordPolygonsNear,
    );
    worst = Math.max(worst, hit.strength);
    assert.ok(
      eng.polygonDistance(v.x, v.z, poly) > -0.01,
      `never embedded in footprint at (${cx.toFixed(0)},${cz.toFixed(0)})`,
    );
    if (worst > 5 && eng.vehicleSpeed(v) < 3) break;
  }
  assert.ok(worst > 3, `hartford facade impact ${worst} at (${cx},${cz})`);
  hartFace++;
}
console.log(`hartford facade drives: ${hartFace} runs, all stopped outside`);
console.log("underground-collision-harness: PASS");
