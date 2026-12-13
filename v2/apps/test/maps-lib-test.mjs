// Unit tests for the Maps pure library
// (v2/apps/src/maps/maps-lib.ts): persisted state, saved places,
// the interim service contracts (Photon / Nominatim / OSRM URL
// builders + response parsers against fixtures shaped like the
// live responses), camera fitting, and formatters. This replaces
// the reconciler maps URL-contract test (the Fabric app itself is
// proven headlessly by v2/rn/host/test-fabric-maps.sh).
//
// Run with node 24 from v2/apps (native TS type-stripping):
//   node test/maps-lib-test.mjs

import assert from "node:assert/strict";
import {
  addRecent,
  cameraFittingPoints,
  distanceMeters,
  emptyMapsState,
  favoritesOf,
  formatCoordinate,
  formatDistance,
  formatDuration,
  homeOf,
  isSaved,
  navBannerText,
  navProgress,
  pointAlongRoute,
  projectOntoRoute,
  netFetchCommand,
  nominatimReverseUrl,
  osrmRouteUrl,
  parseMapsState,
  parseNetFetchJson,
  parseNominatimReverse,
  parseOsrmRoute,
  parsePhotonResults,
  photonSearchUrl,
  quoteArg,
  removeSaved,
  reverseCacheKey,
  savePlace,
  scaleBar,
  serializeMapsState,
  workOf,
  zoomForPlace,
} from "../src/maps/maps-lib.ts";

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

const KINGSTON = {
  id: "osm:N53371112",
  name: "Kingston",
  subtitle: "Jamaica",
  latitude: 17.9712148,
  longitude: -76.7928128,
};
const HOME = {
  id: "place:home",
  name: "12 Hope Road",
  subtitle: "Kingston, Jamaica",
  latitude: 18.017,
  longitude: -76.79,
};

check("state round-trips through serialize/parse", () => {
  let state = emptyMapsState();
  state = savePlace(state, HOME, "home");
  state = savePlace(state, KINGSTON, "favorite");
  state = addRecent(state, KINGSTON);
  state = {
    ...state,
    myLocation: HOME,
    lastCamera: { latitude: 18, longitude: -76.8, zoom: 12, bearing: 30, pitch: 10 },
  };
  const parsed = parseMapsState(serializeMapsState(state));
  assert.deepEqual(parsed, state);
});

check("corrupt state degrades to empty, never throws", () => {
  assert.deepEqual(parseMapsState("not json"), emptyMapsState());
  assert.deepEqual(parseMapsState("[]"), emptyMapsState());
  assert.deepEqual(parseMapsState('{"saved":[{"name":1}]}'), emptyMapsState());
  const partial = parseMapsState(
    '{"saved":[{"id":"x","name":"A","latitude":1,"longitude":2,"kind":"bogus"}]}',
  );
  assert.equal(partial.saved.length, 1);
  assert.equal(partial.saved[0].kind, "favorite");
});

check("home/work are singletons; favorites accumulate", () => {
  let state = emptyMapsState();
  state = savePlace(state, HOME, "home");
  state = savePlace(state, KINGSTON, "home");
  assert.equal(homeOf(state).name, "Kingston");
  assert.equal(state.saved.length, 1);
  state = savePlace(state, HOME, "work");
  assert.equal(workOf(state).name, "12 Hope Road");
  state = savePlace(state, HOME, "favorite");
  state = savePlace(state, KINGSTON, "favorite");
  assert.equal(favoritesOf(state).length, 2);
  assert.ok(isSaved(state, HOME));
  state = removeSaved(state, HOME.id);
  assert.equal(favoritesOf(state).length, 1);
});

check("recents dedupe, newest first, capped", () => {
  let state = emptyMapsState();
  for (let i = 0; i < 20; i++) {
    state = addRecent(state, { ...KINGSTON, id: "p" + i, name: "P" + i });
  }
  assert.equal(state.recents.length, 12);
  assert.equal(state.recents[0].name, "P19");
  state = addRecent(state, { ...KINGSTON, id: "p15", name: "P15" });
  assert.equal(state.recents[0].name, "P15");
  assert.equal(state.recents.filter((p) => p.id === "p15").length, 1);
});

check("quoteArg double-quotes (host bridge strips only double quotes)", () => {
  assert.equal(quoteArg('a"b'), '"a\\"b"');
  assert.equal(quoteArg("plain"), '"plain"');
  assert.equal(quoteArg("a'b"), "\"a'b\"");
  const cmd = netFetchCommand("https://photon.komoot.io/api/?q=a%20b&limit=8");
  assert.ok(cmd.startsWith('sevyn net fetch --method GET "https://'));
  assert.ok(cmd.includes('--header "User-Agent:SevynMaps%2F2.0'));
});

check("parseNetFetchJson reads status/headers/body", () => {
  assert.deepEqual(parseNetFetchJson('200\n{}\n{"a":1}'), { a: 1 });
  assert.equal(parseNetFetchJson('404\n{}\n{"a":1}'), null);
  assert.equal(parseNetFetchJson("garbage"), null);
  assert.equal(parseNetFetchJson("200\n{}\nnot json"), null);
});

check("photon URL carries query, limit, bias", () => {
  const url = photonSearchUrl("Hope Road", { latitude: 18.017, longitude: -76.79 });
  assert.ok(url.startsWith("https://photon.komoot.io/api/?q=Hope%20Road"));
  assert.ok(url.includes("limit=8"));
  assert.ok(url.includes("lat=18.01700&lon=-76.79000"));
});

check("photon results parse (live-shaped fixture)", () => {
  const json = {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: {
          osm_type: "N",
          osm_id: 53371112,
          osm_key: "place",
          osm_value: "city",
          name: "Kingston",
          county: "Kingston",
          country: "Jamaica",
        },
        geometry: { type: "Point", coordinates: [-76.7928128, 17.9712148] },
      },
      {
        type: "Feature",
        properties: {
          osm_type: "W",
          osm_id: 123,
          name: "Café Blue",
          housenumber: "12",
          street: "Hope Road",
          city: "Kingston",
          country: "Jamaica",
        },
        geometry: { type: "Point", coordinates: [-76.79, 18.017] },
      },
      { type: "Feature", properties: {}, geometry: { coordinates: [999, 999] } },
      { type: "Feature", properties: { name: "No geometry" } },
    ],
  };
  const places = parsePhotonResults(json);
  assert.equal(places.length, 2);
  assert.equal(places[0].id, "osm:N53371112");
  assert.equal(places[0].name, "Kingston");
  assert.equal(places[0].subtitle, "Jamaica");
  assert.equal(places[1].subtitle, "12 Hope Road, Kingston, Jamaica");
  assert.deepEqual(parsePhotonResults(null), []);
  assert.deepEqual(parsePhotonResults({ features: "no" }), []);
});

check("nominatim reverse URL + parse keeps the tapped coordinate", () => {
  const coord = { latitude: 17.997, longitude: -76.797 };
  const url = nominatimReverseUrl(coord);
  assert.ok(url.includes("format=jsonv2&lat=17.997000&lon=-76.797000"));
  assert.equal(reverseCacheKey(coord), "17.9970,-76.7970");
  const json = {
    name: "Television Jamaica",
    display_name: "Television Jamaica, 32, Lyndhurst Road, Kingston, Jamaica",
    address: {
      house_number: "32",
      road: "Lyndhurst Road",
      city: "Kingston",
      country: "Jamaica",
    },
  };
  const place = parseNominatimReverse(json, coord);
  assert.equal(place.name, "Television Jamaica");
  assert.equal(place.subtitle, "32 Lyndhurst Road, Kingston, Jamaica");
  assert.equal(place.latitude, coord.latitude);
  assert.equal(parseNominatimReverse({ error: "Unable to geocode" }, coord), null);
});

check("osrm URL per mode", () => {
  const from = { latitude: 17.997, longitude: -76.797 };
  const to = { latitude: 18.0, longitude: -76.79 };
  assert.ok(
    osrmRouteUrl("car", from, to).startsWith(
      "https://routing.openstreetmap.de/routed-car/route/v1/driving/-76.797000,17.997000;-76.790000,18.000000",
    ),
  );
  assert.ok(osrmRouteUrl("bike", from, to).includes("/routed-bike/"));
  assert.ok(osrmRouteUrl("foot", from, to).includes("/routed-foot/"));
  assert.ok(osrmRouteUrl("car", from, to).includes("geometries=geojson&steps=true"));
});

check("osrm route parses with steps + instructions", () => {
  const json = {
    code: "Ok",
    routes: [
      {
        distance: 1180.9,
        duration: 129.6,
        geometry: {
          type: "LineString",
          coordinates: [
            [-76.797, 17.997],
            [-76.794, 17.9985],
            [-76.79, 18.0],
          ],
        },
        legs: [
          {
            summary: "Lyndhurst Road, Half Way Tree Road",
            steps: [
              {
                name: "Lyndhurst Road",
                distance: 400,
                duration: 50,
                maneuver: { type: "depart", modifier: "right" },
              },
              {
                name: "Half Way Tree Road",
                distance: 780.9,
                duration: 79.6,
                maneuver: { type: "turn", modifier: "left" },
              },
              {
                name: "",
                distance: 0,
                duration: 0,
                maneuver: { type: "arrive" },
              },
            ],
          },
        ],
      },
    ],
  };
  const route = parseOsrmRoute(json, "car");
  assert.equal(route.points.length, 3);
  assert.equal(route.points[0].latitude, 17.997);
  assert.equal(route.summary, "Lyndhurst Road, Half Way Tree Road");
  assert.equal(route.steps[0].instruction, "Head out on Lyndhurst Road");
  assert.equal(route.steps[1].instruction, "Turn left onto Half Way Tree Road");
  assert.equal(route.steps[2].instruction, "Arrive at your destination");
  assert.equal(parseOsrmRoute({ code: "NoRoute", routes: [] }, "car"), null);
  assert.equal(parseOsrmRoute(null, "foot"), null);
});

check("camera fitting frames the points", () => {
  const camera = cameraFittingPoints(
    [
      { latitude: 17.997, longitude: -76.797 },
      { latitude: 18.0, longitude: -76.79 },
    ],
    800,
    500,
  );
  assert.ok(Math.abs(camera.latitude - 17.9985) < 0.001);
  assert.ok(camera.zoom > 12 && camera.zoom <= 17, "zoom " + camera.zoom);
  const world = cameraFittingPoints(
    [
      { latitude: -60, longitude: -170 },
      { latitude: 70, longitude: 170 },
    ],
    800,
    500,
  );
  assert.ok(world.zoom >= 2 && world.zoom < 4);
  assert.deepEqual(cameraFittingPoints([], 800, 500).zoom, 13);
});

check("distance + formatters", () => {
  const d = distanceMeters(
    { latitude: 17.997, longitude: -76.797 },
    { latitude: 18.0, longitude: -76.79 },
  );
  assert.ok(d > 700 && d < 900, "distance " + d);
  assert.equal(formatDistance(450), "450 m");
  assert.equal(formatDistance(1180.9), "1.2 km");
  assert.equal(formatDistance(25400), "25 km");
  assert.equal(formatDuration(129.6), "2 min");
  assert.equal(formatDuration(3900), "1 hr 5 min");
  assert.equal(formatDuration(7200), "2 hr");
  assert.equal(
    formatCoordinate({ latitude: 17.997, longitude: -76.797 }),
    "17.99700° N, 76.79700° W",
  );
});

check("scale bar picks a nice length", () => {
  const bar = scaleBar(17.997, 14);
  assert.ok([100, 200, 500, 1000].includes(bar.meters), "meters " + bar.meters);
  assert.ok(bar.widthPx > 30 && bar.widthPx < 220);
  assert.equal(bar.label, formatDistance(bar.meters));
});

check("zoom for place by specificity", () => {
  assert.equal(zoomForPlace(HOME), 17);
  assert.equal(zoomForPlace(KINGSTON), 14);
});

check("turn-by-turn: progress, next maneuver, ETA, arrival", () => {
  const route = {
    mode: "car",
    distanceMeters: 1000,
    durationSeconds: 120,
    points: [
      { latitude: 17.997, longitude: -76.797 },
      { latitude: 18.0, longitude: -76.797 },
      { latitude: 18.0, longitude: -76.793 },
    ],
    steps: [
      {
        instruction: "Head out on Lyndhurst Road",
        distanceMeters: 334,
        durationSeconds: 40,
        road: "Lyndhurst Road",
      },
      {
        instruction: "Turn right onto Half Way Tree Road",
        distanceMeters: 666,
        durationSeconds: 80,
        road: "Half Way Tree Road",
      },
      {
        instruction: "Arrive at your destination",
        distanceMeters: 0,
        durationSeconds: 0,
        road: "",
      },
    ],
    summary: "",
  };
  const start = navProgress(route, route.points[0]);
  assert.equal(start.nextStepIndex, 1);
  assert.ok(start.distanceToNextMeters > 300 && start.distanceToNextMeters < 370);
  assert.ok(start.remainingMeters > 900);
  assert.equal(start.arrived, false);
  assert.ok(navBannerText(route, start).includes("Turn right"));
  const mid = pointAlongRoute(route.points, 500);
  const midProgress = navProgress(route, mid);
  assert.ok(
    midProgress.distanceAlongMeters > 450 && midProgress.distanceAlongMeters < 550,
  );
  assert.ok(midProgress.etaSeconds < start.etaSeconds);
  const end = navProgress(route, route.points[2]);
  assert.equal(end.arrived, true);
  assert.equal(navBannerText(route, end), "You have arrived");
});

check("turn-by-turn: off-route distance drives recalculation", () => {
  const points = [
    { latitude: 17.997, longitude: -76.797 },
    { latitude: 18.0, longitude: -76.797 },
  ];
  const onRoute = projectOntoRoute(points, { latitude: 17.9985, longitude: -76.797 });
  assert.ok(onRoute.offRoute < 5, "offRoute " + onRoute.offRoute);
  const detour = projectOntoRoute(points, { latitude: 17.9985, longitude: -76.79 });
  assert.ok(detour.offRoute > 60, "offRoute " + detour.offRoute);
  assert.ok(Math.abs(detour.snapped.longitude - -76.797) < 0.0001);
});

console.log(`maps-lib-test: ${passed} passed`);
