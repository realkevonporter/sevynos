// Unit tests for the Underground radar minimap (Wave 7):
// v2/apps/src/underground/minimap.ts — heading-up rotation,
// north-up mode, zoom levels, real-road tiering/styling
// (I-84/I-91 highlighted), segment culling/cap, shields,
// blips, and race-route preservation through radarProjectFn.
// Pure module, imported directly (Node type-stripping, like
// race-guidance-test.mjs). Real downtown Hartford data is read
// from hartford-data.ts for the network checks.
// Run: node test/minimap-test.mjs (from v2/apps)
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as m from "../src/underground/minimap.ts";
import * as g from "../src/underground/race-guidance.ts";

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}
const near = (a, b, eps = 0.6) => Math.abs(a - b) <= eps;
// Heading convention: forward = (sin h, cos h); PI = north,
// PI/2 = east, 0 = south. +x east, +z south.
const view = (heading, mode = "heading", radiusM = 280) => ({
  cx: 0,
  cz: 0,
  heading,
  mode,
  radiusM,
  size: 168,
});

// --- projection / rotation -------------------------------------------

check("heading-up: facing north, north is up and east is right", () => {
  const v = view(Math.PI);
  const n = m.projectRadarPoint(0, -140, v);
  assert.ok(near(n.left, 84) && near(n.top, 42), JSON.stringify(n));
  const e = m.projectRadarPoint(140, 0, v);
  assert.ok(near(e.left, 126) && near(e.top, 84), JSON.stringify(e));
  const c = m.projectRadarPoint(0, 0, v);
  assert.ok(near(c.left, 84) && near(c.top, 84) && c.onRadar);
});

check("heading-up: facing east, east is up and north is left (map rotates)", () => {
  const v = view(Math.PI / 2);
  const e = m.projectRadarPoint(140, 0, v);
  assert.ok(near(e.left, 84) && near(e.top, 42), JSON.stringify(e));
  const n = m.projectRadarPoint(0, -140, v);
  assert.ok(near(n.left, 42) && near(n.top, 84), JSON.stringify(n));
});

check("heading-up: facing south, south is up", () => {
  const s = m.projectRadarPoint(0, 140, view(0));
  assert.ok(near(s.left, 84) && near(s.top, 42), JSON.stringify(s));
});

check("rotation proof: same world point orbits centre as heading turns 90deg", () => {
  // Point 140 m north of the player.
  const a = m.projectRadarPoint(0, -140, view(Math.PI)); // facing north: up
  const b = m.projectRadarPoint(0, -140, view(Math.PI / 2)); // facing east: left
  const c = m.projectRadarPoint(0, -140, view(0)); // facing south: down
  assert.ok(near(a.top, 42) && near(b.left, 42) && near(c.top, 126));
  for (const p of [a, b, c]) assert.ok(near(Math.hypot(p.left - 84, p.top - 84), 42));
});

check("north-up: north stays up whatever the heading; arrow carries heading", () => {
  for (const h of [0, Math.PI / 2, Math.PI, -2]) {
    const n = m.projectRadarPoint(0, -140, view(h, "north"));
    assert.ok(near(n.left, 84) && near(n.top, 42));
  }
  assert.equal(m.playerArrowDeg(view(Math.PI, "north")), 0); // north: arrow up
  assert.equal(m.playerArrowDeg(view(Math.PI / 2, "north")), 90); // east: arrow right
  assert.equal(m.playerArrowDeg(view(0, "north")), 180); // south: arrow down
  assert.equal(m.playerArrowDeg(view(1.23, "heading")), 0); // heading-up: always up
});

check("rim clamp: off-radar target pulls onto rim along its bearing", () => {
  const p = m.projectRadarPoint(0, -5000, view(Math.PI), true);
  assert.equal(p.onRadar, false);
  assert.equal(p.clamped, true);
  assert.ok(near(Math.hypot(p.left - 84, p.top - 84), 75), JSON.stringify(p));
  assert.ok(p.top < 84 && near(p.left, 84)); // still due north/up
  const raw = m.projectRadarPoint(0, -5000, view(Math.PI));
  assert.equal(raw.clamped, false);
  assert.ok(raw.top < 0);
});

check("north indicator rides the rim opposite the heading", () => {
  const top = m.northIndicator(view(Math.PI));
  assert.ok(near(top.left, 84) && top.top < 20, JSON.stringify(top));
  const left = m.northIndicator(view(Math.PI / 2)); // facing east: north is left
  assert.ok(left.left < 20 && near(left.top, 84), JSON.stringify(left));
  const northUp = m.northIndicator(view(0.7, "north"));
  assert.ok(near(northUp.left, 84) && northUp.top < 20);
});

// --- zoom --------------------------------------------------------------

check("zoom levels street->city->county->region cycle with scale labels", () => {
  assert.deepEqual(
    m.RADAR_ZOOMS.map((z) => z.id),
    ["street", "city", "county", "region"],
  );
  assert.equal(m.radarZoom(m.cycleRadarZoom(3)).id, "street");
  assert.equal(m.defaultRadarZoom("hartford"), 1);
  assert.equal(m.defaultRadarZoom("race"), 0);
  assert.equal(m.radarScaleLabel(280), "280 m");
  assert.equal(m.radarScaleLabel(2400), "2.4 km");
});

check("speed expansion breathes the radar out, capped at +50%", () => {
  assert.equal(m.effectiveRadiusM(280, 0), 280);
  assert.equal(m.effectiveRadiusM(280, 15), 280);
  assert.ok(m.effectiveRadiusM(280, 40) > 280);
  assert.equal(m.effectiveRadiusM(280, 200), 420);
});

// --- road tiers / styling ----------------------------------------------

check("tiers: I-84/I-91 refs are interstate, classes map to tiers", () => {
  assert.equal(m.roadTier({ cls: "motorway", ref: "I 84", points: [] }), "interstate");
  assert.equal(
    m.roadTier({ cls: "motorway", ref: "I 91;CT 15", points: [] }),
    "interstate",
  );
  assert.equal(m.interstateLabel({ cls: "motorway", ref: "I 91", points: [] }), "I-91");
  assert.equal(m.roadTier({ cls: "motorway", ref: null, points: [] }), "highway");
  assert.equal(m.roadTier({ cls: "trunk", points: [] }), "highway");
  assert.equal(m.roadTier({ cls: "primary", points: [] }), "arterial");
  assert.equal(m.roadTier({ cls: "secondary", points: [] }), "arterial");
  assert.equal(m.roadTier({ cls: "residential", points: [] }), "street");
  assert.equal(m.roadTier({ cls: "service", points: [] }), "minor");
  assert.equal(m.isInterstate({ cls: "primary", ref: "CT 2", points: [] }), false);
});

check("styling: highways thicker/cased, minor+street fade at county/region", () => {
  const i = m.roadStyle("interstate", 280);
  const st = m.roadStyle("street", 280);
  assert.ok(i.widthPx > st.widthPx && i.casing && i.color !== st.color);
  assert.equal(m.roadStyle("minor", 2400), null);
  assert.equal(m.roadStyle("street", 8000), null);
  assert.ok(m.roadStyle("interstate", 8000));
  assert.ok(m.roadStyle("arterial", 8000));
});

const road = (cls, pts, ref = null) => ({ cls, ref, name: null, points: pts });

check("segments: culled to rim, capped keeping highways, drawn minor-first", () => {
  const roads = [
    road("residential", [
      [-100, 0],
      [100, 0],
    ]),
    road(
      "motorway",
      [
        [-100, -50],
        [100, -50],
      ],
      "I 84",
    ),
    road("primary", [
      [5000, 5000],
      [6000, 5000],
    ]), // far away: culled
    road("service", [
      [-100, 50],
      [100, 50],
    ]),
  ];
  const segs = m.buildRadarSegments(roads, view(Math.PI));
  assert.equal(segs.length, 3);
  assert.equal(segs[segs.length - 1].tier, "interstate"); // on top
  assert.equal(segs[0].tier, "minor"); // at the back
  const capped = m.buildRadarSegments(roads, view(Math.PI), 1);
  assert.equal(capped.length, 1);
  assert.equal(capped[0].tier, "interstate");
});

check("segments rotate with heading (eastbound: east-west road is vertical)", () => {
  const roads = [
    road("primary", [
      [-100, 0],
      [100, 0],
    ]),
  ];
  const north = m.buildRadarSegments(roads, view(Math.PI))[0];
  assert.ok(
    near(Math.abs(north.angleDeg), 0, 1) || near(Math.abs(north.angleDeg), 180, 1),
  );
  const east = m.buildRadarSegments(roads, view(Math.PI / 2))[0];
  assert.ok(near(Math.abs(east.angleDeg), 90, 1), String(east.angleDeg));
});

check("shields: one per interstate on-radar, none when off-radar", () => {
  const roads = [
    road(
      "motorway",
      [
        [-500, -100],
        [0, -100],
        [500, -100],
      ],
      "I 84",
    ),
    road(
      "motorway",
      [
        [100, -500],
        [100, 0],
        [100, 500],
      ],
      "I 91",
    ),
    road(
      "motorway",
      [
        [9000, 9000],
        [9500, 9000],
      ],
      "I 84",
    ),
  ];
  const shields = m.buildInterstateShields(roads, view(Math.PI, "heading", 700));
  assert.deepEqual(
    shields.map((s) => s.label),
    ["I-84", "I-91"],
  );
  assert.deepEqual(m.buildInterstateShields(roads, view(Math.PI, "heading", 50)), []);
});

check("procedural grid: 16 real avenues, circuit rectangle arterial", () => {
  const roads = m.proceduralCityRoads();
  assert.equal(roads.length, 16);
  assert.ok(roads.some((r) => r.cls === "primary"));
  assert.ok(roads.every((r) => r.ref === null)); // no invented highways
  const segs = m.buildRadarSegments(roads, view(Math.PI, "heading", 700));
  assert.ok(segs.length >= 16);
});

// --- blips ---------------------------------------------------------------

check("blips: towns county-only, landmarks city-only, mission blips clamp", () => {
  const blips = [
    { kind: "place", x: 100, z: 0, label: "Hartford" },
    { kind: "landmark", x: 50, z: 0, label: "Capitol" },
    { kind: "garage", x: 0, z: -600, label: "Garage" }, // off street radar: clamps
    { kind: "diner", x: 0, z: -600, label: "Diner" }, // ambient: dropped off-radar
    { kind: "board", x: 0, z: -9000, label: "Far" }, // >3x radius: dropped
  ];
  const street = m.projectBlips(blips, view(Math.PI, "heading", 280));
  assert.deepEqual(street.map((b) => b.kind).sort(), ["garage", "landmark"]);
  assert.equal(street.find((b) => b.kind === "garage").clamped, true);
  const county = m.projectBlips(blips, view(Math.PI, "heading", 2400));
  assert.ok(county.some((b) => b.kind === "place"));
  assert.ok(!county.some((b) => b.kind === "landmark"));
  assert.ok(county.some((b) => b.kind === "diner"));
});

check("blips: nearest first and capped, glyph+colour per kind", () => {
  const many = Array.from({ length: 30 }, (_, i) => ({
    kind: "landmark",
    x: 10 + i * 5,
    z: 0,
  }));
  const out = m.projectBlips(many, view(Math.PI), 5);
  assert.equal(out.length, 5);
  assert.ok(out[0].distM < out[4].distM);
  assert.equal(out[0].glyph, "★");
});

// --- race route preservation ----------------------------------------------

check("route: NEXT/FIN/numbered/done preserved through the radar projection", () => {
  const route = [
    { x: 0, z: 100, heading: Math.PI },
    { x: 0, z: -140, heading: Math.PI }, // next, dead ahead (north)
    { x: 140, z: -140, heading: Math.PI / 2 },
    { x: 140, z: 100, heading: 0 },
  ];
  const v = view(Math.PI);
  const { segments, markers } = g.minimapRoute(
    route,
    1,
    0,
    1,
    168,
    m.radarProjectFn(v),
    true,
  );
  assert.deepEqual(
    markers.map((mk) => mk.state),
    ["done", "next", "upcoming", "upcoming"],
  );
  // NEXT gate ahead of the car renders above centre.
  assert.ok(markers[1].top < 84 && near(markers[1].left, 84));
  assert.equal(segments.find((s) => s.state === "next") !== undefined, true);
  // Final lap, final gate targeted -> FIN state.
  const fin = g.minimapRoute(route, 3, 0, 1, 168, m.radarProjectFn(v), false);
  assert.equal(fin.markers[3].state, "final");
});

check("route: off-radar NEXT gate clamps to the rim in its bearing", () => {
  const route = [
    { x: 0, z: 0, heading: Math.PI },
    { x: 0, z: -4000, heading: Math.PI },
  ];
  const { markers } = g.minimapRoute(
    route,
    1,
    0,
    1,
    168,
    m.radarProjectFn(view(Math.PI)),
    false,
  );
  assert.ok(markers[1].top < 20 && near(markers[1].left, 84), JSON.stringify(markers[1]));
});

// --- real Hartford network --------------------------------------------------

check("real Hartford OSM network renders at street + city zoom, capped", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const raw = fs.readFileSync(
    path.join(here, "..", "src", "underground", "hartford-data.ts"),
    "utf8",
  );
  const data = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
  const roads = data.roads.map((r) => ({ cls: r.c, name: r.n, ref: null, points: r.p }));
  assert.ok(roads.length > 1500, "roads " + roads.length);
  const street = m.buildRadarSegments(roads, view(Math.PI, "heading", 280));
  assert.ok(street.length > 40 && street.length <= 460, "street segs " + street.length);
  const tiers = new Set(street.map((s) => s.tier));
  assert.ok(tiers.has("arterial") && tiers.has("street"), [...tiers].join(","));
  const city = m.buildRadarSegments(roads, view(Math.PI, "heading", 700));
  assert.ok(
    city.length > street.length && city.length <= 460,
    "city segs " + city.length,
  );
  // Downtown motorways (I-84/I-91 corridors) draw as highways.
  const wide = m.buildRadarSegments(roads, { ...view(Math.PI, "heading", 700), cx: 400 });
  assert.ok(
    wide.some((s) => s.tier === "highway"),
    "no highway tier downtown-east",
  );
});


check("phone-maps style: orange motorway, white arterial, blue route/puck", () => {
  assert.equal(m.roadStyle("interstate", 280).color, "#ff9f0a");
  assert.equal(m.roadStyle("arterial", 280).color, "#e8eaed");
  assert.equal(m.RADAR_COLORS.route, "#1a73e8");
  assert.equal(m.RADAR_COLORS.player, "#0a84ff");
  assert.equal(m.RADAR_COLORS.destination, "#ea4335");
});

check("street labels: named roads labelled along direction, deduped, capped", () => {
  const roads = [
    { cls: "primary", name: "Main Street", ref: null, points: [[-200, -60], [200, -60]] },
    { cls: "primary", name: "Main Street", ref: null, points: [[-200, 80], [200, 80]] },
    { cls: "residential", name: "Asylum Avenue", ref: null, points: [[-170, -200], [-170, 200]] },
    { cls: "service", name: "Alley", ref: null, points: [[-200, 0], [200, 0]] },
  ];
  const labels = m.buildRoadLabels(roads, view(Math.PI, "heading", 280));
  const names = labels.map((l) => l.text);
  assert.ok(names.includes("Main Street") && names.includes("Asylum Avenue"), names.join(","));
  assert.equal(names.filter((n) => n === "Main Street").length, 1);
  assert.ok(!names.includes("Alley"));
  for (const l of labels) assert.ok(Math.abs(l.angleDeg) <= 90);
});

console.log(`\nminimap-test: ${passed} checks passed`);
