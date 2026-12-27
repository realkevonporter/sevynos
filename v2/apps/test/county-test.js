"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
// Bundled with esbuild (county.ts imports county-data extensionless,
// like the app bundle). Run: node test/county-test.js
const esbuild = require("esbuild");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-county-test-"));
const bundle = path.join(tmpDir, "bundle.cjs");
esbuild.buildSync({
  entryPoints: [path.join(__dirname, "..", "src", "underground", "county.ts")],
  bundle: true,
  format: "cjs",
  platform: "node",
  outfile: bundle,
  logLevel: "silent",
});
const {
  COUNTY_ATTRIBUTION,
  COUNTY_COUNTS,
  COUNTY_PLACES,
  addOffence,
  applyImpact,
  completeContract,
  countyRibbons,
  countyRoads,
  courierContracts,
  damageDerate,
  edgesNear,
  laneGraph,
  nearestCountyPlace,
  newCountySim,
  newDamage,
  newCountyStreaming,
  newWanted,
  pursuerCount,
  repairCost,
  repairDamage,
  signalStateAt,
  stepCountySim,
  stepWanted,
  updateCountyStreaming,
} = require(bundle);

test("county data is real OSM county scale with ODbL attribution", () => {
  assert.match(COUNTY_ATTRIBUTION, /OpenStreetMap/);
  assert.match(COUNTY_ATTRIBUTION, /ODbL/);
  assert.ok(COUNTY_COUNTS.roads > 10000, "roads " + COUNTY_COUNTS.roads);
  assert.ok(COUNTY_PLACES.length >= 100);
  const roads = countyRoads();
  assert.equal(roads.length, COUNTY_COUNTS.roads);
  assert.ok(
    roads.some((r) => r.ref && (r.ref.includes("I 91") || r.ref.includes("I 84"))),
  );
  assert.ok(roads.some((r) => r.name === "Main Street"));
  const hartford = nearestCountyPlace(0, 0);
  assert.equal(hartford.place.n, "Hartford");
  assert.ok(COUNTY_PLACES.some((p) => p.n === "New Britain"));
  assert.ok(COUNTY_PLACES.some((p) => p.n === "Bristol"));
});

test("lane graph, cells and signals build from county roads", () => {
  const graph = laneGraph();
  assert.ok(graph.nodes.length > 10000);
  assert.ok(graph.edges.length > 20000);
  assert.ok(graph.cells.size > 1500);
  const signals = graph.nodes.filter((n) => n.signal);
  assert.ok(signals.length > 50, "signals " + signals.length);
  const near = edgesNear(graph, 0, 0, 900);
  assert.ok(near.length > 10);
  // Signal phases: NS and EW are never both green at once.
  const node = signals[0];
  for (let t = 0; t < 36; t += 1.5) {
    const ns = signalStateAt(node, 0, t);
    const ew = signalStateAt(node, Math.PI / 2, t);
    assert.ok(!(ns === "green" && ew === "green"), "both green at " + t);
  }
  const streaming = newCountyStreaming();
  const first = updateCountyStreaming(streaming, graph, 0, 0);
  assert.ok(first.loaded.length > 0);
  const moved = updateCountyStreaming(streaming, graph, -14000, 11000);
  assert.ok(moved.loaded.length > 0 && moved.unloaded.length > 0);
});

test("traffic and pedestrians populate and move around player", () => {
  const graph = laneGraph();
  const sim = newCountySim();
  const player = { x: 0, z: 0, speed: 0, heading: 0 };
  for (let i = 0; i < 240; i++) stepCountySim(sim, graph, player, 1 / 30);
  assert.ok(sim.traffic.length >= 8, "traffic " + sim.traffic.length);
  assert.ok(sim.pedestrians.length >= 8, "peds " + sim.pedestrians.length);
  const before = sim.traffic.map((a) => a.x + a.z);
  for (let i = 0; i < 60; i++) stepCountySim(sim, graph, player, 1 / 30);
  const moved = sim.traffic.some((a, i) => Math.abs(a.x + a.z - (before[i] ?? 0)) > 0.5);
  assert.ok(moved, "traffic moves");
  for (const ped of sim.pedestrians) {
    assert.ok(Number.isFinite(ped.x) && Number.isFinite(ped.z));
  }
});

test("wanted escalates, pursuers scale, escape and bust work", () => {
  const wanted = newWanted();
  addOffence(wanted, "collision");
  addOffence(wanted, "pedestrian-scare");
  assert.ok(wanted.level >= 2);
  assert.equal(pursuerCount(0), 0);
  assert.ok(pursuerCount(5) > pursuerCount(2));
  // Unseen long enough -> escape.
  let escaped = false;
  for (let i = 0; i < 60 * 90 && !escaped; i++) {
    escaped = stepWanted(wanted, 1 / 60, 9999, 20).escaped;
  }
  assert.ok(escaped);
  assert.equal(wanted.level, 0);
  assert.equal(wanted.escapes, 1);
  // Slow with pursuer close -> bust.
  const w2 = newWanted();
  addOffence(w2, "collision");
  addOffence(w2, "collision");
  let busted = false;
  for (let i = 0; i < 60 * 10 && !busted; i++) {
    busted = stepWanted(w2, 1 / 60, 6, 0).busted;
  }
  assert.ok(busted);
  assert.equal(w2.busts, 1);
});

test("damage zones, derate and repair", () => {
  const damage = newDamage();
  const zone = applyImpact(damage, 14, 0, 0);
  assert.equal(zone, "front");
  assert.ok(damage.front > 0.2);
  const derate = damageDerate(damage);
  assert.ok(derate.topSpeed < 1 && derate.accel < 1);
  assert.ok(repairCost(damage) > 0);
  const cost = repairDamage(damage);
  assert.ok(cost > 0);
  assert.equal(repairCost(damage), 0);
});

test("courier contracts go to real county places with bonus", () => {
  const offers = courierContracts(0, 0, 7, 3);
  assert.equal(offers.length, 3);
  for (const offer of offers) {
    assert.ok(offer.distanceKm > 2);
    assert.ok(offer.reward > 200);
    assert.ok(COUNTY_PLACES.some((p) => p.n === offer.to));
  }
  const fast = completeContract(offers[0], 10);
  const slow = completeContract(offers[0], offers[0].parSeconds + 100);
  assert.ok(fast.bonus && fast.reward > slow.reward);
});

test("county ribbons skip downtown clip and appear outside it", () => {
  const graph = laneGraph();
  const downtown = countyRibbons(graph, 0, 0, 400);
  assert.equal(downtown.length, 0);
  const outside = countyRibbons(graph, -8800, 11500, 900);
  assert.ok(outside.length > 5, "ribbons " + outside.length);
});
