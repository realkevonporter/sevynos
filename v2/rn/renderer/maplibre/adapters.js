"use strict";
// SevynOS one-map-platform slice 1 — pure adapters between the
// React Native MapLibre API (@maplibre/maplibre-react-native v11
// shapes: lngLat [lng, lat] tuples, viewState, GeoJSON sources)
// and the native SevynMapView surface (sevyn-map-view.tsx:
// {latitude, longitude, zoom, bearing, pitch} cameras, markers[]).
//
// Plain CommonJS with no react / react-native imports so the node
// test (test/maplibre-test.js) exercises the exact code the
// wrapper ships. index.tsx is the component layer over this.

const DEFAULT_STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";
const MAX_LAT = 85.05112878;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function isLngLat(value) {
  return (
    Array.isArray(value) &&
    value.length >= 2 &&
    typeof value[0] === "number" &&
    typeof value[1] === "number" &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1])
  );
}

/** RN MapLibre viewState {center:[lng,lat],zoom,bearing,pitch}
 * (or a Camera props object carrying those fields directly) ->
 * native camera. Missing fields fall back, never NaN. */
function viewStateToCamera(viewState, fallback) {
  const base = fallback || {};
  const vs = viewState || {};
  const center = isLngLat(vs.center) ? vs.center : null;
  return {
    latitude: center ? center[1] : (base.latitude ?? 17.997),
    longitude: center ? center[0] : (base.longitude ?? -76.797),
    zoom: typeof vs.zoom === "number" ? vs.zoom : (base.zoom ?? 14),
    bearing: typeof vs.bearing === "number" ? vs.bearing : (base.bearing ?? 0),
    pitch: typeof vs.pitch === "number" ? vs.pitch : (base.pitch ?? 0),
  };
}

/** Native camera -> RN MapLibre viewState. */
function cameraToViewState(camera) {
  const c = camera || {};
  return {
    center: [c.longitude ?? -76.797, c.latitude ?? 17.997],
    zoom: c.zoom ?? 14,
    bearing: c.bearing ?? 0,
    pitch: c.pitch ?? 0,
  };
}

/** Map mapStyle prop -> native styleUrl + dark treatment.
 * A style URL passes through (the native engine loads real
 * MapLibre style JSON — OpenFreeMap Liberty by default). A
 * dark-named URL/object keeps Liberty under a dark scrim until
 * a dark vector style is bundled; a style OBJECT (inline spec)
 * is not loadable by the host yet, so it falls back to Liberty
 * honestly rather than failing the map. */
function styleForMapStyle(mapStyle) {
  if (typeof mapStyle === "string" && /^https?:\/\//.test(mapStyle)) {
    return { styleUrl: mapStyle, dark: /dark/i.test(mapStyle) };
  }
  const name =
    typeof mapStyle === "string"
      ? mapStyle
      : mapStyle && typeof mapStyle === "object"
        ? String(mapStyle.name || "")
        : "";
  return { styleUrl: DEFAULT_STYLE_URL, dark: /dark/i.test(name) };
}

/** Marker props -> native pin marker (slice 1: markers without
 * custom children render as native pins). */
function markerToNative(props, index) {
  const lngLat = isLngLat(props && props.lngLat) ? props.lngLat : [0, 0];
  return {
    id: String((props && props.id) ?? `marker-${index}`),
    latitude: lngLat[1],
    longitude: lngLat[0],
    title: props && typeof props.title === "string" ? props.title : undefined,
  };
}

// Web Mercator, MapLibre 512px-tile convention (world width =
// 512 * 2^zoom px) — matches the native engine's zoom so the
// interim JS overlay (custom marker children, GeoJSON discs)
// projects onto the vector map underneath. Bearing/pitch are
// not modelled: the overlay is exact at bearing 0 / pitch 0
// (Tokrah's Events map) and approximate while rotated, until
// slice 3 host annotation views replace it.
function worldSize(zoom) {
  return 512 * Math.pow(2, zoom);
}
function lngLatToWorld(lng, lat, zoom) {
  const size = worldSize(zoom);
  const clampedLat = clamp(lat, -MAX_LAT, MAX_LAT);
  const sin = Math.sin((clampedLat * Math.PI) / 180);
  return {
    x: ((lng + 180) / 360) * size,
    y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * size,
  };
}
function worldToLngLat(x, y, zoom) {
  const size = worldSize(zoom);
  const lng = (x / size) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / size;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return [lng, clamp(lat, -MAX_LAT, MAX_LAT)];
}

/** Project [lng,lat] to map-local pixels for camera + viewport. */
function project(lngLat, camera, size) {
  const c = lngLatToWorld(camera.longitude, camera.latitude, camera.zoom);
  const p = lngLatToWorld(lngLat[0], lngLat[1], camera.zoom);
  return {
    x: p.x - c.x + size.width / 2,
    y: p.y - c.y + size.height / 2,
  };
}

/** Map-local pixel -> [lng,lat] (getCoordinateFromView). */
function unproject(point, camera, size) {
  const c = lngLatToWorld(camera.longitude, camera.latitude, camera.zoom);
  return worldToLngLat(
    c.x - size.width / 2 + point[0],
    c.y - size.height / 2 + point[1],
    camera.zoom,
  );
}

/** Visible bounds [west, south, east, north] (getBounds). */
function boundsForCamera(camera, size) {
  const c = lngLatToWorld(camera.longitude, camera.latitude, camera.zoom);
  const [west, north] = worldToLngLat(
    c.x - size.width / 2,
    c.y - size.height / 2,
    camera.zoom,
  );
  const [east, south] = worldToLngLat(
    c.x + size.width / 2,
    c.y + size.height / 2,
    camera.zoom,
  );
  return [west, south, east, north];
}

function zoomForBounds(bounds, width, height) {
  const [west, south, east, north] = bounds;
  const lngSpan = Math.max(0.000001, east - west);
  const zoomX = Math.log2((width / 512) * (360 / lngSpan));
  const yNorth = lngLatToWorld(0, north, 0).y;
  const ySouth = lngLatToWorld(0, south, 0).y;
  const zoomY = Math.log2(
    height / 512 / (Math.max(0.000001, Math.abs(ySouth - yNorth)) / 512),
  );
  return clamp(Math.min(zoomX, zoomY), 0, 19);
}

/** fitBounds([west,south,east,north], padding) -> native camera. */
function cameraForBounds(bounds, size, padding) {
  const pad = typeof padding === "number" ? padding : 0;
  const width = Math.max(1, size.width - pad * 2);
  const height = Math.max(1, size.height - pad * 2);
  return {
    latitude: (bounds[1] + bounds[3]) / 2,
    longitude: (bounds[0] + bounds[2]) / 2,
    zoom: zoomForBounds(bounds, width, height),
    bearing: 0,
    pitch: 0,
  };
}

/** Native onRegionChange camera -> RN MapLibre region event. */
function regionEvent(camera, userInteraction) {
  const vs = cameraToViewState(camera);
  return {
    nativeEvent: {
      userInteraction: !!userInteraction,
      center: vs.center,
      zoom: vs.zoom,
      bearing: vs.bearing,
      pitch: vs.pitch,
    },
  };
}

/** Native onPress {latitude,longitude,x,y} -> RN MapLibre press
 * event ({nativeEvent:{lngLat, point}} — Tokrah reads lngLat). */
function pressEvent(native) {
  const e = native || {};
  return {
    nativeEvent: {
      lngLat: [e.longitude ?? 0, e.latitude ?? 0],
      point: [e.x ?? 0, e.y ?? 0],
    },
  };
}

function featuresOf(data) {
  if (!data || typeof data !== "object") return [];
  if (data.type === "FeatureCollection") return data.features || [];
  if (data.type === "Feature") return [data];
  if (data.type && data.coordinates)
    return [{ type: "Feature", geometry: data, properties: {} }];
  return [];
}

function paintColor(paint, keys, fallback) {
  if (paint && typeof paint === "object") {
    for (const key of keys) {
      if (typeof paint[key] === "string") return paint[key];
    }
  }
  return fallback;
}

/** GeoJSONSource data + its Layer children -> interim overlay
 * shapes (slice 1; slice 2 moves these into native mbgl layers
 * via setGeoJSONSource). Points become discs, lines/polygons
 * become vertex+edge dot trails — readable, honest interim,
 * never a fake vector layer. */
function overlayShapes(data, layers) {
  const shapes = [];
  const layerList =
    Array.isArray(layers) && layers.length ? layers : [{ type: "circle" }];
  for (const feature of featuresOf(data)) {
    const g = feature && feature.geometry;
    if (!g) continue;
    for (const layer of layerList) {
      const paint = layer && layer.paint;
      if (g.type === "Point" && isLngLat(g.coordinates)) {
        shapes.push({
          kind: "disc",
          lngLat: g.coordinates,
          radius:
            paint && typeof paint["circle-radius"] === "number"
              ? paint["circle-radius"]
              : 8,
          color: paintColor(
            paint,
            ["circle-color", "fill-color"],
            "rgba(37,99,235,0.35)",
          ),
          stroke: paintColor(paint, ["circle-stroke-color"], "rgba(37,99,235,0.9)"),
        });
      } else if (
        (g.type === "Polygon" || g.type === "MultiPolygon" || g.type === "LineString") &&
        Array.isArray(g.coordinates)
      ) {
        const rings =
          g.type === "LineString"
            ? [g.coordinates]
            : g.type === "Polygon"
              ? g.coordinates
              : g.coordinates.flat();
        for (const ring of rings) {
          if (!Array.isArray(ring)) continue;
          shapes.push({
            kind: "path",
            points: ring.filter(isLngLat),
            closed: g.type !== "LineString",
            color: paintColor(
              paint,
              ["line-color", "fill-outline-color", "fill-color"],
              "rgba(37,99,235,0.9)",
            ),
            width:
              paint && typeof paint["line-width"] === "number" ? paint["line-width"] : 2,
          });
        }
      }
    }
  }
  return shapes;
}

/** Densify a path's edges so dot-trail rendering reads as a
 * continuous outline at any zoom (max step in world px). */
function densify(points, closed, camera, maxStepPx) {
  if (!Array.isArray(points) || points.length < 2) return points || [];
  const step = maxStepPx || 10;
  const out = [];
  const segments = closed ? points.length : points.length - 1;
  for (let i = 0; i < segments; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    const pa = lngLatToWorld(a[0], a[1], camera.zoom);
    const pb = lngLatToWorld(b[0], b[1], camera.zoom);
    const dist = Math.hypot(pb.x - pa.x, pb.y - pa.y);
    const n = Math.max(1, Math.ceil(dist / step));
    for (let j = 0; j < n; j++) {
      out.push([a[0] + ((b[0] - a[0]) * j) / n, a[1] + ((b[1] - a[1]) * j) / n]);
    }
  }
  if (!closed) out.push(points[points.length - 1]);
  return out;
}

module.exports = {
  DEFAULT_STYLE_URL,
  clamp,
  isLngLat,
  viewStateToCamera,
  cameraToViewState,
  styleForMapStyle,
  markerToNative,
  lngLatToWorld,
  worldToLngLat,
  project,
  unproject,
  boundsForCamera,
  zoomForBounds,
  cameraForBounds,
  regionEvent,
  pressEvent,
  featuresOf,
  overlayShapes,
  densify,
};
