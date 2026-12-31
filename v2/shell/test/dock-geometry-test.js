"use strict";
// Node unit test for the dock pill geometry
// (v2/shell/src/dock-geometry.ts). Pure math — no host, no Sevyn
// global. The regression this pins: at 33 tiles on the GF65's 1920
// surface the old 40px tile floor widened the pill to 1792 (64px
// margin, under the AI launcher) instead of shrinking the tile to
// the computed 38 and keeping the 88px side margin.
//
// Run: node v2/shell/test/dock-geometry-test.js

const assert = require("node:assert/strict");
const esbuild = require("../node_modules/esbuild");
const path = require("node:path");

const built = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "..", "src", "dock-geometry.ts")],
  bundle: true,
  format: "cjs",
  platform: "node",
  write: false,
});
const compiled = new module.constructor();
compiled._compile(built.outputFiles[0].text, "dock-geometry.ts");
const g = compiled.exports;

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log("ok - " + name);
}

const margin = (n, axis, minimized = 0) =>
  (axis - g.restingGeometry(n, axis, minimized).pillLength) / 2;

check("33 tiles at 1920 keep the 88px margin (GF65 regression)", () => {
  const geo = g.restingGeometry(33, 1920);
  assert.equal(geo.tile, 38);
  assert.equal(geo.gap, 14);
  assert.equal(geo.pillLength, 1726);
  assert.ok(margin(33, 1920) >= g.DOCK_SIDE_MARGIN);
  assert.equal(g.restingTileSize(33, 1920), 38);
});

check("40 tiles at 1920 keep the 88px margin", () => {
  const geo = g.restingGeometry(40, 1920);
  assert.equal(geo.tile, 29);
  assert.equal(geo.gap, 14);
  assert.equal(geo.pillLength, 1730);
  assert.ok(margin(40, 1920) >= g.DOCK_SIDE_MARGIN);
});

check("gap shrinks before tiles drop below the minimum", () => {
  const at50 = g.restingGeometry(50, 1920);
  assert.equal(at50.tile, g.DOCK_MIN_TILE);
  assert.equal(at50.gap, 10);
  assert.ok(margin(50, 1920) >= g.DOCK_SIDE_MARGIN);
  const at60 = g.restingGeometry(60, 1920);
  assert.equal(at60.tile, g.DOCK_MIN_TILE);
  assert.equal(at60.gap, 4);
  assert.ok(margin(60, 1920) >= g.DOCK_SIDE_MARGIN);
});

check("tiles shrink below the minimum rather than eat the margin", () => {
  const geo = g.restingGeometry(80, 1920);
  assert.equal(geo.gap, g.DOCK_MIN_GAP);
  assert.ok(geo.tile < g.DOCK_MIN_TILE);
  assert.ok(margin(80, 1920) >= g.DOCK_SIDE_MARGIN);
});

check("margin holds for every count up to 120", () => {
  for (const axis of [1920, 1280, 1024]) {
    for (let n = 1; n <= 120; n += 1) {
      assert.ok(
        margin(n, axis) >= g.DOCK_SIDE_MARGIN,
        `n=${n} axis=${axis} margin=${margin(n, axis)}`,
      );
      assert.ok(
        margin(n, axis, 1) >= g.DOCK_SIDE_MARGIN,
        `n=${n} axis=${axis} minimized margin=${margin(n, axis, 1)}`,
      );
    }
  }
});

check("existing geometry unchanged at normal counts", () => {
  // 13 tiles on the 1024 mock surface (shell e2e) and 15 on the
  // 1280 CI frame: same tile/gap/pill as before the floor fix.
  assert.deepEqual(g.restingGeometry(13, 1024), {
    tile: 50,
    gap: 14,
    extraFixed: 0,
    pillLength: 842,
  });
  assert.deepEqual(g.restingGeometry(15, 1280), {
    tile: 56,
    gap: 14,
    extraFixed: 0,
    pillLength: 1060,
  });
});

check("vertical pill: 33 tiles on a 1080 height keep the margin", () => {
  const geo = g.restingGeometry(33, 1080);
  assert.equal(geo.tile, g.DOCK_MIN_TILE);
  assert.equal(geo.gap, g.DOCK_MIN_GAP);
  assert.equal(geo.pillLength, 880);
  assert.ok(margin(33, 1080) >= g.DOCK_SIDE_MARGIN);
  assert.equal(g.restingTileSizeVertical(33, 1080, 0, geo.gap), geo.tile);
  assert.equal(
    g.restingPillHeightVertical(33, geo.tile, 0, geo.gap),
    geo.pillLength,
  );
});

check("minimized separator costs one gap slot in the fit", () => {
  const geo = g.restingGeometry(34, 1920, 1);
  assert.equal(geo.extraFixed, geo.gap + g.DOCK_SEPARATOR_W);
  assert.ok(margin(34, 1920, 1) >= g.DOCK_SIDE_MARGIN);
  assert.equal(g.minimizedExtraWidth(0, geo.gap), 0);
  assert.equal(g.minimizedExtraWidth(2, geo.gap), geo.gap + 1);
});

check("centers space by tile + the shrunk gap", () => {
  const geo = g.restingGeometry(50, 1920);
  const centers = g.dockTileCenters(50, geo.tile, 1920, 50, 0, geo.gap);
  assert.equal(centers.length, 50);
  assert.equal(centers[1] - centers[0], geo.tile + geo.gap);
  const pillLeft = (1920 - geo.pillLength) / 2;
  assert.equal(centers[0], pillLeft + g.DOCK_PAD_X + geo.tile / 2);
  const vCenters = g.dockTileCentersVertical(50, geo.tile, 1920, 50, 0, geo.gap);
  assert.deepEqual(vCenters, centers);
});

console.log(`dock-geometry: ${passed} checks passed`);
