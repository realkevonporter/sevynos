"use strict";
// Unit tests for the Maps URL contract (v2/apps/src/maps-url.ts).
//
// The module is bundled with esbuild (zero new deps) into a temp
// CommonJS file and driven with node:assert. The tests pin both
// directions of the contract: parseMapUrl (what the hosted map
// page must accept) and buildMapUrl (what the RN shell produces),
// including the round-trip. The page's own parser mirrors these
// rules — keep the two in lockstep.
//
// Run: node test/maps-test.js   (from v2/apps, after install)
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-maps-test-"));
const entry = path.join(tmpDir, "entry.mjs");
const bundle = path.join(tmpDir, "bundle.cjs");
fs.writeFileSync(
  entry,
  "export * as maps from " +
    JSON.stringify(path.join(__dirname, "..", "src", "maps-url.ts")) +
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
const { maps } = require(bundle);

const PAGE = maps.MAP_PAGE_URL;
const STYLE = maps.DEFAULT_STYLE_URL;

check("config: page URL, default style, MapLibre pin", () => {
  assert.equal(PAGE, "https://maps.sevynos.org/");
  assert.equal(STYLE, "https://tiles.openfreemap.org/styles/liberty");
  // v5.24.1 is the last UMD line (v6 is ESM-only, WebGL2-only).
  assert.equal(maps.MAPLIBRE_VERSION, "5.24.1");
  assert.equal(maps.DEFAULT_ZOOM, 2);
  assert.deepEqual(maps.DEFAULT_CENTER, [0, 0]);
});

check("parse: bare page URL gives the default view", () => {
  assert.deepEqual(maps.parseMapUrl(PAGE), {
    center: [0, 0],
    zoom: 2,
    bearing: 0,
    pitch: 0,
    marker: null,
    pins: [],
    route: [],
    style: STYLE,
  });
  // No query at all, and a fragment, both parse the same.
  assert.deepEqual(maps.parseMapUrl(PAGE + "#top"), maps.parseMapUrl(PAGE));
});

check("parse: center is lng,lat order, zoom reads", () => {
  const view = maps.parseMapUrl(PAGE + "?center=-73.9857,40.7484&zoom=14");
  assert.deepEqual(view.center, [-73.9857, 40.7484]);
  assert.equal(view.zoom, 14);
});

check("parse: invalid center falls back to the default", () => {
  for (const bad of [
    "center=200,40",
    "center=-73,100",
    "center=abc,40",
    "center=-73",
    "center=-73,40,10",
    "center=",
  ]) {
    assert.deepEqual(maps.parseMapUrl(PAGE + "?" + bad).center, [0, 0], bad);
  }
});

check("parse: zoom clamps to 0..22, garbage keeps the default", () => {
  assert.equal(maps.parseMapUrl(PAGE + "?zoom=30").zoom, 22);
  assert.equal(maps.parseMapUrl(PAGE + "?zoom=-1").zoom, 0);
  assert.equal(maps.parseMapUrl(PAGE + "?zoom=abc").zoom, 2);
  assert.equal(maps.parseMapUrl(PAGE + "?zoom=12.5").zoom, 12.5);
});

check("parse: bearing normalises to -180..180, pitch clamps to 0..85", () => {
  assert.equal(maps.parseMapUrl(PAGE + "?bearing=270").bearing, -90);
  assert.equal(maps.parseMapUrl(PAGE + "?bearing=-270").bearing, 90);
  assert.equal(maps.parseMapUrl(PAGE + "?bearing=180").bearing, -180);
  assert.equal(maps.parseMapUrl(PAGE + "?bearing=abc").bearing, 0);
  assert.equal(maps.parseMapUrl(PAGE + "?pitch=100").pitch, 85);
  assert.equal(maps.parseMapUrl(PAGE + "?pitch=-5").pitch, 0);
});

check("parse: marker reads, invalid marker is ignored", () => {
  const view = maps.parseMapUrl(PAGE + "?marker=-74.006,40.7128");
  assert.deepEqual(view.marker, { lng: -74.006, lat: 40.7128 });
  assert.equal(maps.parseMapUrl(PAGE + "?marker=999,40").marker, null);
});

check("parse: pins read with labels, invalid entries skipped", () => {
  const view = maps.parseMapUrl(
    PAGE + "?pins=-74.006,40.7128:Home;-73.9857,40.7484:Coffee%20Shop;bad;10,20",
  );
  assert.deepEqual(view.pins, [
    { lng: -74.006, lat: 40.7128, label: "Home" },
    { lng: -73.9857, lat: 40.7484, label: "Coffee Shop" },
    { lng: 10, lat: 20 },
  ]);
  assert.deepEqual(maps.parseMapUrl(PAGE + "?pins=").pins, []);
  // A label may contain ":" (split on the first one only).
  assert.deepEqual(maps.parseMapUrl(PAGE + "?pins=10,20:A:B").pins, [
    { lng: 10, lat: 20, label: "A:B" },
  ]);
});

check("parse: route needs at least 2 valid points", () => {
  assert.deepEqual(
    maps.parseMapUrl(PAGE + "?route=-74.006,40.7128;-73.9857,40.7484").route,
    [
      [-74.006, 40.7128],
      [-73.9857, 40.7484],
    ],
  );
  assert.deepEqual(maps.parseMapUrl(PAGE + "?route=-74.006,40.7128").route, []);
  // An invalid middle point is dropped; two valid ones remain.
  assert.deepEqual(maps.parseMapUrl(PAGE + "?route=10,20;bad;30,40").route, [
    [10, 20],
    [30, 40],
  ]);
});

check("parse: style override reads, empty keeps the default", () => {
  const custom = "https://example.com/style.json";
  assert.equal(
    maps.parseMapUrl(PAGE + "?style=" + encodeURIComponent(custom)).style,
    custom,
  );
  assert.equal(maps.parseMapUrl(PAGE + "?style=").style, STYLE);
});

check("parse: unknown parameters are ignored", () => {
  const view = maps.parseMapUrl(PAGE + "?center=10,20&zoom=5&future=1");
  assert.deepEqual(view.center, [10, 20]);
  assert.equal(view.zoom, 5);
});

check("build: defaults give the bare page URL with center + zoom", () => {
  assert.equal(maps.buildMapUrl({}), PAGE + "?center=0,0&zoom=2");
  assert.equal(maps.buildMapUrl(), PAGE + "?center=0,0&zoom=2");
});

check("build: full view serialises in contract order", () => {
  assert.equal(
    maps.buildMapUrl({
      center: [-73.9857, 40.7484],
      zoom: 14,
      bearing: 45,
      pitch: 30,
      marker: { lng: -73.9857, lat: 40.7484 },
      pins: [{ lng: -74.006, lat: 40.7128, label: "Home" }],
      route: [
        [-74.006, 40.7128],
        [-73.9857, 40.7484],
      ],
    }),
    PAGE +
      "?center=-73.9857,40.7484&zoom=14&bearing=45&pitch=30" +
      "&marker=-73.9857,40.7484&pins=-74.006,40.7128:Home" +
      "&route=-74.006,40.7128;-73.9857,40.7484",
  );
});

check("build: defaults omitted, labels encoded", () => {
  assert.equal(
    maps.buildMapUrl({
      center: [10, 20],
      zoom: 5,
      pins: [{ lng: 10, lat: 20, label: "Coffee Shop" }],
    }),
    PAGE + "?center=10,20&zoom=5&pins=10,20:Coffee%20Shop",
  );
  // A style equal to the default is not emitted; a custom one is.
  assert.equal(
    maps.buildMapUrl({ center: [10, 20], zoom: 5, style: STYLE }),
    PAGE + "?center=10,20&zoom=5",
  );
  assert.equal(
    maps.buildMapUrl({
      center: [10, 20],
      zoom: 5,
      style: "https://example.com/s.json",
    }),
    PAGE + "?center=10,20&zoom=5&style=https%3A%2F%2Fexample.com%2Fs.json",
  );
});

check("build: out-of-range values normalise on the way out", () => {
  assert.equal(
    maps.buildMapUrl({ center: [200, 40], zoom: 30, pitch: 100 }),
    PAGE + "?center=0,0&zoom=22&pitch=85",
  );
  // A one-point route is dropped.
  assert.equal(
    maps.buildMapUrl({ center: [10, 20], zoom: 5, route: [[10, 20]] }),
    PAGE + "?center=10,20&zoom=5",
  );
});

check("round-trip: parse(build(view)) is the normalised view", () => {
  const view = {
    center: [-73.9857, 40.7484],
    zoom: 14,
    bearing: 45,
    pitch: 30,
    marker: { lng: -73.9857, lat: 40.7484 },
    pins: [
      { lng: -74.006, lat: 40.7128, label: "Home" },
      { lng: -73.9857, lat: 40.7484 },
    ],
    route: [
      [-74.006, 40.7128],
      [-73.9857, 40.7484],
    ],
    style: STYLE,
  };
  assert.deepEqual(maps.parseMapUrl(maps.buildMapUrl(view)), view);
  assert.deepEqual(maps.parseMapUrl(maps.buildMapUrl({})), maps.DEFAULT_VIEW);
});

check("parseLngLat: boundary values accepted, out-of-range refused", () => {
  assert.deepEqual(maps.parseLngLat("180,90"), [180, 90]);
  assert.deepEqual(maps.parseLngLat("-180,-90"), [-180, -90]);
  assert.equal(maps.parseLngLat("180.1,0"), null);
  assert.equal(maps.parseLngLat("0,90.1"), null);
  assert.equal(maps.parseLngLat(""), null);
  assert.equal(maps.parseLngLat(undefined), null);
});

console.log(`\nmaps units: ${passed} checks passed`);
