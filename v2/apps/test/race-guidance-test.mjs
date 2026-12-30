// Unit tests for Underground race guidance
// (v2/apps/src/underground/race-guidance.ts): checkpoint
// order, wrong-way detection + hysteresis, minimap route
// projection + heading wedge, road chevrons / beacon
// instances, HUD labels. Pure module, imported directly
// (Node type-stripping, like hero-test.mjs).
// Run: node test/race-guidance-test.mjs (from v2/apps)
import assert from "node:assert/strict";
import * as g from "../src/underground/race-guidance.ts";
let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

// Square circuit, gates in travel order. Heading = direction
// of travel through the gate (forward = sin h, cos h):
// gate0 northbound start, gate1 eastbound, gate2 southbound,
// gate3 westbound.
const route = [
  { x: 0, z: -100, heading: 0 },
  { x: 100, z: -100, heading: Math.PI / 2 },
  { x: 100, z: 100, heading: Math.PI },
  { x: -100, z: 100, heading: -Math.PI / 2 },
];
const car = (x, z, heading, vx = 0, vz = 0) => ({ x, z, heading, vx, vz });

// --- checkpoint order -------------------------------------------------

check("order: gate is next, earlier done, later upcoming, numbered", () => {
  const ordered = g.checkpointOrder(route, 2, 0, 3);
  assert.deepEqual(
    ordered.map((o) => o.state),
    ["done", "done", "next", "upcoming"],
  );
  assert.deepEqual(
    ordered.map((o) => o.number),
    [1, 2, 3, 4],
  );
});

check("order: remaining gates are hit in route order", () => {
  assert.deepEqual(g.remainingGateOrder(4, 1), [1, 2, 3]);
  assert.deepEqual(g.remainingGateOrder(4, 3), [3]);
  assert.deepEqual(g.remainingGateOrder(4, 4), []);
});

check("order: last gate on last lap is the finish, not before", () => {
  assert.equal(g.checkpointOrder(route, 3, 2, 3)[3].state, "final");
  assert.equal(g.checkpointOrder(route, 3, 0, 3)[3].state, "next");
  assert.equal(g.checkpointOrder(route, 3, 0, 1)[3].state, "final");
});

check("order: new lap (gate wraps to 0) clears done states", () => {
  const ordered = g.checkpointOrder(route, 0, 1, 3);
  assert.deepEqual(
    ordered.map((o) => o.state),
    ["next", "upcoming", "upcoming", "upcoming"],
  );
});

check("distance remaining: sprint legs + circuit laps", () => {
  // At gate0 heading for gate1 (100 m east leg), sprint:
  // 100 (to g1) + 200 (g1->g2) + 200 (g2->g3) = 500.
  assert.equal(
    Math.round(g.routeDistanceRemaining(route, 1, 0, 1, car(0, -100, 0), false)),
    500,
  );
  // Circuit, lap 1 of 2, same spot: 500 + 224 close (g3->g0
  // diagonal) + one whole 724 m lap = 1447.
  assert.equal(
    Math.round(g.routeDistanceRemaining(route, 1, 0, 2, car(0, -100, 0), true)),
    1447,
  );
  // Final lap: no whole laps added.
  assert.equal(
    Math.round(g.routeDistanceRemaining(route, 1, 1, 2, car(0, -100, 0), true)),
    724,
  );
});

// --- turn cue -----------------------------------------------------------

check("cue: straight / left / right / hairpin by relative bearing", () => {
  // Target gate1 is east of gate0. Facing east = straight.
  assert.equal(g.guidanceCue(route, 1, car(0, -100, Math.PI / 2)).turn, "straight");
  // Heading 0 faces +z (south on the minimap, z down): target
  // east (+x) is the driver's left. Heading increases turning
  // left in this engine (steer +1 = right = heading decreases).
  const left = g.guidanceCue(route, 1, car(0, -100, 0));
  assert.equal(left.turn, "left");
  assert.equal(left.glyph, "◀");
  // Facing -z (north), target east is driver's right.
  const right = g.guidanceCue(route, 1, car(0, -100, Math.PI));
  assert.equal(right.turn, "right");
  assert.equal(right.glyph, "▶");
  // Facing west, target behind-east = hairpin.
  assert.match(g.guidanceCue(route, 1, car(0, -100, -Math.PI / 2)).turn, /hairpin/);
  assert.equal(Math.round(g.guidanceCue(route, 1, car(0, -100, 0)).distanceM), 100);
});

// --- wrong way ----------------------------------------------------------

check("wrong-way: driving away from next gate at speed flags", () => {
  // Next gate east; velocity west at 20 m/s.
  assert.equal(g.isDrivingWrongWay(route, 1, car(0, -100, -Math.PI / 2, -20, 0)), true);
  // Velocity east toward the gate: fine.
  assert.equal(g.isDrivingWrongWay(route, 1, car(0, -100, Math.PI / 2, 20, 0)), false);
  // Slow reverse out of a spin: never flags.
  assert.equal(g.isDrivingWrongWay(route, 1, car(0, -100, Math.PI / 2, -3, 0)), false);
  // Sideways drift (no component along route): no flag.
  assert.equal(g.isDrivingWrongWay(route, 1, car(0, -100, 0, 0, 25)), false);
});

check("wrong-way: near the gate, gate heading is the reference", () => {
  // 10 m west of gate1 (eastbound gate), moving west: wrong
  // even though the gate is right there.
  assert.equal(g.isDrivingWrongWay(route, 1, car(90, -100, -Math.PI / 2, -15, 0)), true);
  // Just past the gate line moving east (through it): fine.
  assert.equal(g.isDrivingWrongWay(route, 1, car(105, -100, Math.PI / 2, 15, 0)), false);
});

check("wrong-way: hysteresis needs 0.8 s sustained, clears in 0.3 s", () => {
  const wrong = car(0, -100, -Math.PI / 2, -20, 0);
  const right = car(0, -100, Math.PI / 2, 20, 0);
  let s = g.initialWrongWay();
  for (let i = 0; i < 7; i++) s = g.stepWrongWay(s, route, 1, wrong, 0.1, true);
  assert.equal(s.flagged, false, "0.7 s is not enough");
  s = g.stepWrongWay(s, route, 1, wrong, 0.1, true);
  assert.equal(s.flagged, true, "0.8 s flags");
  // One correct flick does not clear it.
  s = g.stepWrongWay(s, route, 1, right, 0.1, true);
  assert.equal(s.flagged, true);
  s = g.stepWrongWay(s, route, 1, wrong, 0.1, true);
  assert.equal(s.flagged, true);
  for (let i = 0; i < 3; i++) s = g.stepWrongWay(s, route, 1, right, 0.1, true);
  assert.equal(s.flagged, false, "0.3 s correct clears");
  // Not racing (countdown/finished) never flags.
  s = g.initialWrongWay();
  for (let i = 0; i < 20; i++) s = g.stepWrongWay(s, route, 1, wrong, 0.1, false);
  assert.equal(s.flagged, false);
});

// --- minimap projection -------------------------------------------------

// Same projection contract as game.ts minimapPoint (city half
// 274 m): x -> left, z -> top, clamped to the square.
const project = (x, z, size) => {
  const frac = (v) => Math.max(0, Math.min(1, (v + 274) / 548));
  return { left: frac(x) * size, top: frac(z) * size };
};

check("minimap: markers project x->left, z->top with order states", () => {
  const { markers } = g.minimapRoute(route, 2, 0, 3, 148, project, true);
  assert.equal(markers.length, 4);
  // gate0 (0,-100): centre-x, upper area. gate2 (100,100): right, lower.
  assert.ok(Math.abs(markers[0].left - 74) < 0.01);
  assert.ok(markers[0].top < 74);
  assert.ok(markers[2].left > 74 && markers[2].top > 74);
  assert.deepEqual(
    markers.map((m) => m.state),
    ["done", "done", "next", "upcoming"],
  );
  assert.deepEqual(
    markers.map((m) => m.number),
    [1, 2, 3, 4],
  );
});

check("minimap: segment into next gate is next; circuit closes loop", () => {
  const circuit = g.minimapRoute(route, 2, 0, 3, 148, project, true);
  assert.equal(circuit.segments.length, 4, "closing leg included");
  assert.deepEqual(
    circuit.segments.map((s) => s.state),
    ["done", "next", "upcoming", "upcoming"],
  );
  const sprint = g.minimapRoute(route, 2, 0, 1, 148, project, false);
  assert.equal(sprint.segments.length, 3, "open route has no closing leg");
  // Segment geometry: gate1 (100,-100) -> gate2 (100,100) is
  // vertical on the map: length = 200/548*148 px, angle 90deg.
  const leg = circuit.segments[1];
  assert.ok(Math.abs(leg.length - (200 / 548) * 148) < 0.01);
  assert.ok(Math.abs(leg.angleDeg - 90) < 0.01);
});

check("minimap: heading wedge points the car's nose on the map", () => {
  // Map: x right, z down. Heading 0 = +z = down on map, so an
  // up-triangle rotates 180deg. Heading PI/2 = +x = right = 90.
  assert.equal(g.headingWedgeDeg(0), 180);
  assert.equal(g.headingWedgeDeg(Math.PI / 2), 90);
  assert.equal(g.headingWedgeDeg(Math.PI), 0);
  assert.equal(g.headingWedgeDeg(-Math.PI / 2), 270);
});

// --- 3D instances ---------------------------------------------------------

check("instances: chevrons lead to gate, beacon over it, capped count", () => {
  const model = (f) => "models/" + f;
  const out = g.guidanceInstances({
    route,
    gate: 1,
    lap: 0,
    laps: 3,
    vehicle: car(-60, -100, Math.PI / 2, 30, 0),
    loop: true,
    pulse: 0,
    model,
  });
  const barriers = out.filter((i) => i.model.endsWith("barrier.glb"));
  assert.ok(barriers.length >= 4 && barriers.length % 2 === 0, "chevron bar pairs");
  assert.ok(barriers.length <= 18, "chevron cap keeps dynamic count small");
  // Chevrons sit on the road (flattened) between car and gate.
  for (const b of barriers) {
    assert.ok(b.scale3[1] < 0.2, "flattened to a road marking");
    assert.ok(b.pos[1] < 0.2);
  }
  const arch = out.find((i) => i.model.endsWith("arch.glb"));
  // Arch centre snaps to the road centreline (z=-114) so its
  // legs stand at the curbs, not in a driving lane.
  assert.deepEqual([arch.pos[0], arch.pos[2]], [100, -114]);
  const beam = out.find((i) => i.model.endsWith("glow-cone.glb") && i.scale3[2] >= 4);
  assert.ok(beam, "vertical beacon beam present");
  assert.deepEqual([beam.pos[0], beam.pos[2]], [100, -100]);
  assert.ok(Math.abs(beam.rotX + Math.PI / 2) < 1e-9, "beam stands up");
  assert.ok(
    out.some((i) => i.model.endsWith("shard.glb")),
    "diamond marker",
  );
});

check("instances: chevron apex points along travel heading", () => {
  // Eastbound chevron at origin: both wing bars trail west of
  // the apex (centres at x<0), spread north/south.
  const bars = g.roadChevron("barrier.glb", 0, 0, Math.PI / 2, 1.5, [1, 1, 1]);
  assert.equal(bars.length, 2);
  for (const b of bars) assert.ok(b.pos[0] < 0, "wings sweep back");
  assert.ok(bars[0].pos[2] * bars[1].pos[2] < 0, "wings spread both sides");
});

// --- HUD ------------------------------------------------------------------

check("hud: distance/position/lap/checkpoint labels", () => {
  const hud = g.guidanceHud({
    route,
    gate: 1,
    lap: 1,
    laps: 3,
    mode: "circuit",
    position: 2,
    fieldSize: 6,
    vehicle: car(0, -100, Math.PI / 2),
  });
  assert.equal(hud.distanceLabel, "100 m");
  assert.equal(hud.checkpointLabel, "Checkpoint 2/4");
  assert.equal(hud.positionLabel, "P2/6");
  assert.equal(hud.lapLabel, "Lap 2/3");
  assert.match(hud.remainingLabel, /km to go/);
  const sprint = g.guidanceHud({
    route,
    gate: 3,
    lap: 0,
    laps: 1,
    mode: "sprint",
    position: 1,
    fieldSize: 6,
    vehicle: car(100, 100, -Math.PI / 2),
  });
  assert.equal(sprint.checkpointLabel, "FINISH");
  assert.equal(sprint.lapLabel, "");
});

check("palette: Okabe-Ito blue/orange, not red/green dependent", () => {
  assert.equal(g.GUIDANCE_COLORS.next, "#56B4E9");
  assert.equal(g.GUIDANCE_COLORS.wrongWay, "#E69F00");
});

console.log(`race-guidance: ${passed} checks passed`);
