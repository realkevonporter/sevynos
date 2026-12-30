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
  COUNTY_INTERIORS,
  interiorAt,
  nearestInterior,
  useInteriorService,
  applyHeatDelta,
  pursuerRole,
  pursuerTarget,
  roadblockPlan,
  spikeHit,
  trafficReaction,
  pedestrianReaction,
  serializeDamage,
  deserializeDamage,
  landmarkRepReward,
  COUNTY_TOWNS,
  COUNTY_HIGHWAYS,
  COUNTY_MAX_BUILDINGS,
  COUNTY_MAX_RIBBONS,
  countyBuildings,
  countyBuildingsNear,
  countyRaceRoute,
  countyResidentEstimate,
  countySpawn,
  countyTownAt,
  inHartfordCounty,
  nearestCountyRoad,
} = require(bundle);

test("county data is real OSM county scale with ODbL attribution", () => {
  assert.match(COUNTY_ATTRIBUTION, /OpenStreetMap/);
  assert.match(COUNTY_ATTRIBUTION, /ODbL/);
  assert.ok(COUNTY_COUNTS.roads > 10000, "roads " + COUNTY_COUNTS.roads);
  // Wave 3: clipped to the real county polygon (the old bbox
  // layer counted out-of-county places/roads). 66 real
  // city/town/village/suburb place nodes inside the county.
  assert.ok(COUNTY_PLACES.length >= 60, "places " + COUNTY_PLACES.length);
  assert.equal(COUNTY_COUNTS.towns, 29);
  assert.ok(COUNTY_COUNTS.buildings > 100000);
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
  assert.ok(graph.cells.size > 1400, "cells " + graph.cells.size);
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

test("1.6.0 interiors: landmark + county sites, services, cooldown", () => {
  assert.ok(COUNTY_INTERIORS.length >= 25);
  const garage = COUNTY_INTERIORS.find((i) => i.id === "capitol-garage");
  assert.equal(interiorAt(garage.x, garage.z, 0).id, "capitol-garage");
  assert.equal(interiorAt(garage.x, garage.z, 20), null, "drive-by is not inside");
  assert.ok(nearestInterior(0, 0).dist < 600);
  const damage = { front: 0.8, rear: 0, left: 0, right: 0 };
  const repair = useInteriorService(garage, "repair", { cash: 5000, damage, wanted: newWanted() });
  assert.ok(repair.ok && repair.repair);
  assert.ok(repair.cost < repairCost(damage), "garage discount");
  const wanted = newWanted(); addOffence(wanted, "collision"); addOffence(wanted, "collision");
  const diner = COUNTY_INTERIORS.find((i) => i.kind === "diner");
  const cool = useInteriorService(diner, "cooldown", { cash: 500, damage: newDamage(), wanted });
  assert.ok(cool.ok && cool.heatDelta < 0);
  applyHeatDelta(wanted, cool.heatDelta);
  assert.ok(wanted.level < 2);
  assert.equal(landmarkRepReward("historic:district"), 30);
  assert.ok(landmarkRepReward("park") > landmarkRepReward("building:yes"));
});

test("1.6.0 pursuer tactics: roles, aim points, roadblock + spikes", () => {
  assert.equal(pursuerRole(1, 1), "chase");
  assert.equal(pursuerRole(2, 1), "block");
  assert.equal(pursuerRole(3, 2), "roadblock");
  assert.equal(pursuerRole(4, 3), "pit");
  const player = { x: 0, z: 0, heading: 0, speed: 20 };
  assert.ok(pursuerTarget("block", player, 1).z > 30, "blocker aims ahead");
  assert.ok(pursuerTarget("pit", player, 3).z < 0, "PIT aims at rear quarter");
  assert.equal(roadblockPlan(2, player).cars.length, 0);
  const plan = roadblockPlan(4, player);
  assert.equal(plan.cars.length, 3);
  assert.ok(plan.spikes);
  assert.ok(spikeHit(plan, plan.spikeAt.x, plan.spikeAt.z, 20) > 0);
  assert.equal(spikeHit(plan, plan.spikeAt.x, plan.spikeAt.z, 2), 0);
});

test("1.6.0 traffic/ped reactions + damage persistence + contract kinds", () => {
  const player = { x: 0, z: 0, heading: 0, speed: 22, horn: true };
  const ahead = trafficReaction({ x: 0, z: 18, heading: 0 }, player);
  assert.ok(ahead.yielding && ahead.alert > 0.5);
  const behind = trafficReaction({ x: 0, z: -18, heading: 0 }, player);
  assert.equal(behind.yielding, false);
  assert.ok(pedestrianReaction({ x: 3, z: 4 }, player).startle);
  const round = deserializeDamage(serializeDamage({ front: 1.4, rear: -1, left: 0.5, right: 0.25 }));
  assert.deepEqual(round, { front: 1, rear: 0, left: 0.5, right: 0.25 });
  assert.deepEqual(deserializeDamage("junk"), newDamage());
  const offers = courierContracts(0, 0, 42, 3);
  for (const o of offers) assert.ok(["standard", "fragile", "hot", "timed"].includes(o.kind));
  const fragile = { ...offers[0], kind: "fragile" };
  const pristine = completeContract(fragile, 10, { damageTaken: 0, streak: 3 });
  const damaged = completeContract(fragile, 10, { damageTaken: 0.3, streak: 3 });
  assert.ok(pristine.reward > damaged.reward);
  const hot = { ...offers[0], kind: "hot" };
  assert.ok(completeContract(hot, 10, { wantedLevel: 2 }).reward >
            completeContract(hot, 10, { wantedLevel: 0 }).reward);
});

test("wave3: county boundary + 29 towns, inner tier honest", () => {
  assert.equal(COUNTY_TOWNS.length, 29);
  const inner = COUNTY_TOWNS.filter((t) => t.tier === "inner").map((t) => t.n);
  assert.deepEqual(inner.sort(), [
    "Bloomfield", "East Hartford", "Hartford", "Newington",
    "West Hartford", "Wethersfield", "Windsor",
  ]);
  for (const t of COUNTY_TOWNS) {
    assert.ok(t.roads > 0 && t.roadKm > 0, t.n + " roads");
    if (t.tier === "inner") assert.ok(t.buildings > 5000, t.n);
    else assert.ok(t.buildings < 100, t.n + " outer buildings " + t.buildings);
  }
  assert.equal(countyTownAt(0, 0).n, "Hartford");
  assert.ok(inHartfordCounty(0, 0));
  // New Haven direction is outside the county polygon.
  assert.equal(inHartfordCounty(0, 45000), false);
  assert.equal(countyTownAt(0, 45000), null);
  // No out-of-county place names from the old bbox layer.
  assert.ok(!COUNTY_PLACES.some((p) => p.n === "Meriden"));
  assert.ok(!COUNTY_PLACES.some((p) => p.n === "Wallingford"));
});

test("wave3: highways I-84/I-91/I-291/Route 2/5/44 present with race checkpoints", () => {
  for (const ref of ["I 84", "I 91", "I 291", "CT 2", "US 5", "US 44"]) {
    const h = countyRaceRoute(ref);
    assert.ok(h, ref);
    assert.ok(h.km > 10, ref + " km " + h.km);
    assert.ok(h.checkpoints.length >= 3, ref + " checkpoints");
    for (const [x, z] of h.checkpoints) {
      assert.ok(Number.isFinite(x) && Number.isFinite(z));
    }
  }
  assert.equal(COUNTY_HIGHWAYS.length, 6);
});

test("wave3: suburb streets + buildings stream within caps", () => {
  const graph = laneGraph();
  const store = countyBuildings();
  assert.equal(store.count, COUNTY_COUNTS.buildings);
  for (const name of ["West Hartford", "East Hartford", "Wethersfield",
                      "Windsor", "Bloomfield", "Newington"]) {
    const spawn = countySpawn(graph, name);
    assert.ok(spawn, name);
    assert.equal(countyTownAt(spawn.x, spawn.z).n, name);
    const buildings = countyBuildingsNear(spawn.x, spawn.z);
    assert.ok(buildings.length > 50, name + " buildings " + buildings.length);
    assert.ok(buildings.length <= COUNTY_MAX_BUILDINGS);
    for (const b of buildings.slice(0, 20)) {
      assert.ok(b.w >= 3 && b.d >= 3 && b.h >= 2 && b.h <= 120);
    }
    const resident = countyResidentEstimate(graph, spawn.x, spawn.z);
    assert.ok(resident.ribbons <= COUNTY_MAX_RIBBONS, name);
    assert.ok(resident.buildings <= COUNTY_MAX_BUILDINGS, name);
    assert.ok(resident.instanceBytes < 1024 * 1024, name + " resident bytes");
    // Residential streets exist in the lane graph here.
    const near = edgesNear(graph, spawn.x, spawn.z, 900);
    assert.ok(near.some((e) => e.cls === "residential"), name + " residential");
  }
  // Outer town: roads + spawn work, no building massing (tier).
  const enfield = countySpawn(graph, "Enfield");
  assert.ok(enfield);
  assert.equal(countyBuildingsNear(enfield.x, enfield.z).length, 0);
});

test("wave3: suburb traffic/peds + reset snap stay in town", () => {
  const graph = laneGraph();
  const spawn = countySpawn(graph, "West Hartford");
  const sim = newCountySim();
  const player = { x: spawn.x, z: spawn.z, speed: 0, heading: 0 };
  for (let i = 0; i < 240; i++) stepCountySim(sim, graph, player, 1 / 30);
  assert.ok(sim.traffic.length >= 8, "traffic " + sim.traffic.length);
  assert.ok(sim.pedestrians.length >= 8, "peds " + sim.pedestrians.length);
  const road = nearestCountyRoad(graph, spawn.x + 40, spawn.z - 30);
  assert.ok(road && road.dist < 120, "reset snap " + (road && road.dist));
  assert.notEqual(road.cls, "motorway");
});
