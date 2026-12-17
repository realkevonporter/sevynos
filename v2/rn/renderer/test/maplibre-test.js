"use strict";
// Node test for the @sevynos/react-native-maplibre adapters
// (one-map-platform slice 1). Run: node test/maplibre-test.js
// (from v2/rn/renderer; pure adapters, no react needed — the
// component layer in maplibre/index.tsx ships this exact code).
const assert = require("node:assert/strict");
const A = require("../maplibre/adapters.js");

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}
function near(actual, expected, eps, label) {
  assert.ok(
    Math.abs(actual - expected) <= (eps || 1e-6),
    `${label}: ${actual} != ${expected}`,
  );
}

check("viewStateToCamera maps [lng,lat] center", () => {
  const c = A.viewStateToCamera({
    center: [-76.8, 18.0],
    zoom: 12,
    bearing: 30,
    pitch: 45,
  });
  assert.equal(c.longitude, -76.8);
  assert.equal(c.latitude, 18.0);
  assert.equal(c.zoom, 12);
  assert.equal(c.bearing, 30);
  assert.equal(c.pitch, 45);
});

check("viewStateToCamera falls back, never NaN", () => {
  const c = A.viewStateToCamera(undefined, undefined);
  for (const v of Object.values(c)) assert.ok(Number.isFinite(v));
  const c2 = A.viewStateToCamera({ zoom: 9 }, { latitude: 1, longitude: 2, zoom: 3 });
  assert.equal(c2.latitude, 1);
  assert.equal(c2.zoom, 9);
});

check("cameraToViewState round-trips", () => {
  const vs = A.cameraToViewState({
    latitude: 18,
    longitude: -76.8,
    zoom: 12,
    bearing: 5,
    pitch: 6,
  });
  assert.deepEqual(vs.center, [-76.8, 18]);
  assert.equal(vs.zoom, 12);
});

check("styleForMapStyle passes style URLs through", () => {
  const s = A.styleForMapStyle("https://tiles.openfreemap.org/styles/liberty");
  assert.equal(s.styleUrl, "https://tiles.openfreemap.org/styles/liberty");
  assert.equal(s.dark, false);
});

check("styleForMapStyle dark URL/object -> Liberty + dark scrim", () => {
  assert.equal(A.styleForMapStyle("https://example.com/styles/dark").dark, true);
  const obj = A.styleForMapStyle({ name: "Dark Matter", version: 8 });
  assert.equal(obj.styleUrl, A.DEFAULT_STYLE_URL);
  assert.equal(obj.dark, true);
  assert.equal(A.styleForMapStyle(undefined).styleUrl, A.DEFAULT_STYLE_URL);
});

check("markerToNative maps lngLat + id/title", () => {
  const m = A.markerToNative({ id: "a", lngLat: [-76.8, 18], title: "X" }, 0);
  assert.deepEqual(m, { id: "a", latitude: 18, longitude: -76.8, title: "X" });
  assert.equal(A.markerToNative({ lngLat: [0, 0] }, 3).id, "marker-3");
});

check("project/unproject round-trip at camera center", () => {
  const camera = { latitude: 18, longitude: -76.8, zoom: 12, bearing: 0, pitch: 0 };
  const size = { width: 800, height: 600 };
  const p = A.project([-76.8, 18], camera, size);
  near(p.x, 400, 1e-6, "center x");
  near(p.y, 300, 1e-6, "center y");
  const back = A.unproject([p.x, p.y], camera, size);
  near(back[0], -76.8, 1e-9, "lng");
  near(back[1], 18, 1e-9, "lat");
  const east = A.project([-76.7, 18], camera, size);
  assert.ok(east.x > p.x, "east projects right");
  const north = A.project([-76.8, 18.1], camera, size);
  assert.ok(north.y < p.y, "north projects up");
});

check("boundsForCamera contains center, ordered west<south<east<north", () => {
  const camera = { latitude: 18, longitude: -76.8, zoom: 12, bearing: 0, pitch: 0 };
  const [west, south, east, north] = A.boundsForCamera(camera, {
    width: 800,
    height: 600,
  });
  assert.ok(west < -76.8 && -76.8 < east);
  assert.ok(south < 18 && 18 < north);
});

check("cameraForBounds centers and zooms to fit", () => {
  const bounds = [-77, 17.9, -76.6, 18.1];
  const c = A.cameraForBounds(bounds, { width: 800, height: 600 }, 0);
  near(c.longitude, -76.8, 1e-9, "lng");
  near(c.latitude, 18.0, 1e-9, "lat");
  assert.ok(c.zoom > 8 && c.zoom < 14, `zoom ${c.zoom}`);
  const padded = A.cameraForBounds(bounds, { width: 800, height: 600 }, 100);
  assert.ok(padded.zoom < c.zoom, "padding zooms out");
});

check("regionEvent / pressEvent shapes Tokrah reads", () => {
  const r = A.regionEvent(
    { latitude: 18, longitude: -76.8, zoom: 12, bearing: 0, pitch: 0 },
    true,
  );
  assert.deepEqual(r.nativeEvent.center, [-76.8, 18]);
  assert.equal(r.nativeEvent.userInteraction, true);
  const p = A.pressEvent({ latitude: 18, longitude: -76.8, x: 10, y: 20 });
  assert.deepEqual(p.nativeEvent.lngLat, [-76.8, 18]);
  assert.deepEqual(p.nativeEvent.point, [10, 20]);
});

check("overlayShapes: point disc with paint, polygon path", () => {
  const data = {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        geometry: { type: "Point", coordinates: [-76.8, 18] },
        properties: {},
      },
      {
        type: "Feature",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-77, 17.9],
              [-76.6, 17.9],
              [-76.6, 18.1],
              [-77, 17.9],
            ],
          ],
        },
        properties: {},
      },
    ],
  };
  const shapes = A.overlayShapes(data, [
    { type: "circle", paint: { "circle-radius": 20, "circle-color": "red" } },
    { type: "line", paint: { "line-color": "blue", "line-width": 3 } },
  ]);
  const disc = shapes.find((s) => s.kind === "disc");
  assert.equal(disc.radius, 20);
  assert.equal(disc.color, "red");
  const path = shapes.find((s) => s.kind === "path");
  assert.equal(path.closed, true);
  assert.equal(path.points.length, 4);
});

check("overlayShapes tolerates empty/garbage data", () => {
  assert.deepEqual(A.overlayShapes(null, []), []);
  assert.deepEqual(A.overlayShapes({ type: "FeatureCollection", features: [] }, []), []);
});

check("densify fills long edges, keeps endpoints", () => {
  const camera = { latitude: 18, longitude: -76.8, zoom: 12, bearing: 0, pitch: 0 };
  const pts = A.densify(
    [
      [-77, 18],
      [-76.6, 18],
    ],
    false,
    camera,
    10,
  );
  assert.ok(pts.length > 10);
  assert.deepEqual(pts[0], [-77, 18]);
  assert.deepEqual(pts[pts.length - 1], [-76.6, 18]);
});

console.log(`\n${passed} maplibre adapter checks passed`);
