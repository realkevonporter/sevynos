"use strict";
// SevynOS — @maplibre/maplibre-react-native stub (Events map,
// 2026-12-12 GF65: map blank). The generic stub rendered children
// only: no tiles, markers unpositioned, refs null,
// onRegionDidChange never fired, so Events showed an empty panel
// and "Search this area" could never appear.
//
// This dedicated stub is a raster-tile map: Web Mercator
// projection, keyless OpenStreetMap raster tiles (PNGs the host
// Image can decode; Tokrah's GL style URL only selects light vs
// dark treatment — no third-party basemap key is ever used),
// drag pan, zoom buttons, tap-to-press with
// lngLat, positioned Markers, GeoJSON circle layers and polygon
// outlines, and the Map/Camera imperative refs Tokrah calls
// (getBounds/getCenter/getZoom, easeTo). MapLibre zoom is the
// 512px-tile convention: world width = 512 * 2^zoom px, so a
// 256px raster tile at zoom+1 covers the same ground.
//
// Fabric: render vendored RN components, not host strings. Bare
// "react-native" resolves per-mode.
const React = require("react");
const { Image, Pressable, Text, View } = require("react-native");

const TILE_SIZE = 256;
const MAX_LAT = 85.05112878;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}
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
function isDarkStyle(style) {
  return typeof style === "string" && /dark/i.test(style);
}
// Keyless OSM standard tiles, slippy-map addressing. Dark styles
// render the same tiles under a dark scrim (see Map) instead of
// a keyed dark basemap.
function tileUrl(style, z, x, y) {
  return "https://tile.openstreetmap.org/" + z + "/" + x + "/" + y + ".png";
}
// Fallback when the primary OSM tile host fails: the OSM.de tile
// service, also keyless, same addressing and attribution.
function fallbackTileUrl(z, x, y) {
  return "https://tile.openstreetmap.de/" + z + "/" + x + "/" + y + ".png";
}
// Zoom that fits [west,south,east,north] in a width x height
// viewport (512px-tile convention, same as worldSize).
function zoomForBounds(bounds, width, height) {
  const [west, south, east, north] = bounds;
  const lngSpan = Math.max(0.000001, east - west);
  const zoomX = Math.log2((width / 512) * (360 / lngSpan));
  const yNorth = lngLatToWorld(0, north, 0).y;
  const ySouth = lngLatToWorld(0, south, 0).y;
  const ySpan = Math.max(0.000001, Math.abs(ySouth - yNorth));
  const zoomY = Math.log2(height / 512 / (ySpan / 512));
  return clamp(Math.min(zoomX, zoomY), 0, 19);
}

// Child marker components: Map interprets these element types
// itself; rendered standalone they paint nothing.
function Camera() {
  return null;
}
function Marker() {
  return null;
}
function GeoJSONSource() {
  return null;
}
function Layer() {
  return null;
}

function flattenChildren(children, out) {
  const list = out || [];
  React.Children.forEach(children, (child) => {
    if (!child || typeof child !== "object") return;
    if (child.type === React.Fragment) {
      flattenChildren((child.props && child.props.children) || child.children, list);
    } else {
      list.push(child);
    }
  });
  return list;
}

const Map = React.forwardRef(function Map(props, ref) {
  const children = flattenChildren(props && props.children);
  const cameraChild = children.find((child) => child.type === Camera);
  const initial =
    (cameraChild &&
      cameraChild.props &&
      (cameraChild.props.initialViewState || cameraChild.props)) ||
    {};
  const [center, setCenter] = React.useState(
    Array.isArray(initial.center) ? initial.center : [0, 0],
  );
  const [zoom, setZoom] = React.useState(
    typeof initial.zoom === "number" ? initial.zoom : 10,
  );
  const [size, setSize] = React.useState({ width: 480, height: 500 });
  const [tilesFailed, setTilesFailed] = React.useState(false);
  const minZoom = props && typeof props.minZoom === "number" ? props.minZoom : 0;
  const maxZoom = props && typeof props.maxZoom === "number" ? props.maxZoom : 19;
  const touch = React.useRef(null);
  const markerPressedAt = React.useRef(0);
  const latest = React.useRef(null);
  latest.current = { center, zoom, size, props: props || {} };

  const project = React.useCallback(
    (lng, lat) => {
      const c = lngLatToWorld(center[0], center[1], zoom);
      const p = lngLatToWorld(lng, lat, zoom);
      return {
        x: p.x - c.x + size.width / 2,
        y: p.y - c.y + size.height / 2,
      };
    },
    [center, zoom, size],
  );

  const fireRegionDidChange = React.useCallback((userInteraction) => {
    const p = latest.current.props;
    if (typeof p.onRegionDidChange === "function") {
      const [lng, lat] = latest.current.center;
      p.onRegionDidChange({
        nativeEvent: {
          userInteraction: !!userInteraction,
          center: [lng, lat],
          zoom: latest.current.zoom,
        },
      });
    }
  }, []);

  const moveCamera = React.useCallback(
    (next) => {
      if (!next) return;
      const p = latest.current.props;
      if (typeof p.onRegionWillChange === "function")
        p.onRegionWillChange({ nativeEvent: { userInteraction: false } });
      if (Array.isArray(next.center)) setCenter(next.center);
      if (typeof next.zoom === "number") setZoom(clamp(next.zoom, minZoom, maxZoom));
      // Programmatic moves are not user interaction (Tokrah's
      // recenter/focus must not arm "Search this area").
      setTimeout(() => fireRegionDidChange(false), 0);
    },
    [fireRegionDidChange],
  );

  // Camera imperative ref (Tokrah calls easeTo).
  const cameraRef =
    cameraChild && (cameraChild.ref || (cameraChild.props && cameraChild.props.ref));
  React.useImperativeHandle(
    cameraRef,
    () => ({
      easeTo: moveCamera,
      flyTo: moveCamera,
      jumpTo: moveCamera,
      setCamera: moveCamera,
      fitBounds: (bounds) => {
        if (!Array.isArray(bounds) || bounds.length < 4) return;
        const [west, south, east, north] = bounds;
        const s = latest.current.size;
        moveCamera({
          center: [(west + east) / 2, (south + north) / 2],
          zoom: zoomForBounds(bounds, s.width, s.height),
        });
      },
    }),
    [moveCamera],
  );

  const bounds = React.useCallback(() => {
    const { center: c, zoom: z, size: s } = latest.current;
    const cw = lngLatToWorld(c[0], c[1], z);
    const [west, north] = worldToLngLat(cw.x - s.width / 2, cw.y - s.height / 2, z);
    const [east, south] = worldToLngLat(cw.x + s.width / 2, cw.y + s.height / 2, z);
    return [west, south, east, north];
  }, []);

  React.useImperativeHandle(
    ref,
    () => ({
      getBounds: () => Promise.resolve(bounds()),
      getVisibleBounds: () => {
        const [west, south, east, north] = bounds();
        return Promise.resolve([
          [east, north],
          [west, south],
        ]);
      },
      getCenter: () => Promise.resolve(latest.current.center.slice()),
      getZoom: () => Promise.resolve(latest.current.zoom),
      getPointInView: (lngLat) => {
        const c = latest.current;
        const cw = lngLatToWorld(c.center[0], c.center[1], c.zoom);
        const p = lngLatToWorld(lngLat[0], lngLat[1], c.zoom);
        return Promise.resolve([
          p.x - cw.x + c.size.width / 2,
          p.y - cw.y + c.size.height / 2,
        ]);
      },
      getCoordinateFromView: (point) => {
        const c = latest.current;
        const cw = lngLatToWorld(c.center[0], c.center[1], c.zoom);
        return Promise.resolve(
          worldToLngLat(
            cw.x - c.size.width / 2 + point[0],
            cw.y - c.size.height / 2 + point[1],
            c.zoom,
          ),
        );
      },
      // Features actually rendered in the viewport: Markers and
      // GeoJSON points, as GeoJSON features with their props.
      queryRenderedFeatures: () => {
        const [west, south, east, north] = bounds();
        const inside = (lng, lat) =>
          lng >= west && lng <= east && lat >= south && lat <= north;
        const features = [];
        for (const child of flattenChildren(latest.current.props.children || [])) {
          if (child.type === Marker) {
            const lngLat = (child.props && child.props.lngLat) || [0, 0];
            if (inside(lngLat[0], lngLat[1]))
              features.push({
                type: "Feature",
                id: child.props && child.props.id,
                geometry: { type: "Point", coordinates: lngLat },
                properties: { ...(child.props || {}), children: undefined },
              });
          } else if (child.type === GeoJSONSource) {
            const data = child.props && child.props.data;
            const list =
              data && data.type === "FeatureCollection"
                ? data.features || []
                : data && data.type === "Feature"
                  ? [data]
                  : [];
            for (const feature of list) {
              const g = feature && feature.geometry;
              if (g && g.type === "Point" && inside(g.coordinates[0], g.coordinates[1]))
                features.push(feature);
            }
          }
        }
        return Promise.resolve(features);
      },
    }),
    [bounds],
  );

  // Tiles covering the viewport at the raster zoom.
  const rasterZoom = clamp(Math.round(zoom + 1), 0, 19);
  const tileWorld = worldSize(zoom) / Math.pow(2, rasterZoom);
  const centerWorld = lngLatToWorld(center[0], center[1], zoom);
  const left = centerWorld.x - size.width / 2;
  const top = centerWorld.y - size.height / 2;
  const maxTile = Math.pow(2, rasterZoom);
  const tiles = [];
  for (let tx = Math.floor(left / tileWorld); tx * tileWorld < left + size.width; tx++) {
    for (let ty = Math.floor(top / tileWorld); ty * tileWorld < top + size.height; ty++) {
      if (ty < 0 || ty >= maxTile) continue;
      const wrappedX = ((tx % maxTile) + maxTile) % maxTile;
      tiles.push(
        React.createElement(Image, {
          key: "tile-" + rasterZoom + "-" + tx + "-" + ty,
          source: {
            uri: tilesFailed
              ? fallbackTileUrl(rasterZoom, wrappedX, ty)
              : tileUrl(props && props.mapStyle, rasterZoom, wrappedX, ty),
          },
          onError: () => {
            if (!tilesFailed) setTilesFailed(true);
          },
          style: {
            position: "absolute",
            left: tx * tileWorld - left,
            top: ty * tileWorld - top,
            width: tileWorld,
            height: tileWorld,
          },
        }),
      );
    }
  }

  // GeoJSON layers: circles paint as discs; polygon/line outlines
  // paint as dotted edges (no SVG surface in the host yet).
  const geoElements = [];
  for (const child of children) {
    if (child.type !== GeoJSONSource) continue;
    const data = child.props && child.props.data;
    const features =
      data && data.type === "FeatureCollection"
        ? data.features || []
        : data && data.type === "Feature"
          ? [data]
          : [];
    const layers = flattenChildren(
      (child.props && child.props.children) || child.children,
    ).filter((layer) => layer.type === Layer);
    for (const layer of layers) {
      const paint = (layer.props && layer.props.paint) || {};
      const type = layer.props && layer.props.type;
      features.forEach((feature, featureIndex) => {
        const geometry = feature && feature.geometry;
        if (!geometry) return;
        if (type === "symbol" && geometry.type === "Point") {
          const at = project(geometry.coordinates[0], geometry.coordinates[1]);
          const label =
            (feature.properties &&
              (feature.properties.name || feature.properties.title)) ||
            "";
          geoElements.push(
            React.createElement(
              View,
              {
                key: layer.props.id + "-" + featureIndex,
                pointerEvents: "none",
                style: {
                  position: "absolute",
                  left: at.x - 4,
                  top: at.y - 4,
                  alignItems: "center",
                },
              },
              React.createElement(View, {
                style: {
                  width: 8,
                  height: 8,
                  borderRadius: 4,
                  backgroundColor: paint["icon-color"] || "#111111",
                },
              }),
              label
                ? React.createElement(
                    Text,
                    { style: { fontSize: 11, color: "#111111" } },
                    String(label),
                  )
                : null,
            ),
          );
        } else if (type === "circle" && geometry.type === "Point") {
          const radius = paint["circle-radius"] || 5;
          const at = project(geometry.coordinates[0], geometry.coordinates[1]);
          geoElements.push(
            React.createElement(View, {
              key: layer.props.id + "-" + featureIndex,
              pointerEvents: "none",
              style: {
                position: "absolute",
                left: at.x - radius,
                top: at.y - radius,
                width: radius * 2,
                height: radius * 2,
                borderRadius: radius,
                backgroundColor: paint["circle-color"] || "#3b82f6",
                borderColor: paint["circle-stroke-color"],
                borderWidth: paint["circle-stroke-width"] || 0,
                opacity: paint["circle-opacity"],
              },
            }),
          );
        } else if (
          (type === "line" || type === "fill") &&
          (geometry.type === "Polygon" ||
            geometry.type === "MultiPolygon" ||
            geometry.type === "LineString" ||
            geometry.type === "MultiLineString")
        ) {
          const rings =
            geometry.type === "Polygon"
              ? geometry.coordinates
              : geometry.type === "MultiPolygon"
                ? geometry.coordinates.flat()
                : geometry.type === "LineString"
                  ? [geometry.coordinates]
                  : geometry.coordinates;
          const color = paint["line-color"] || paint["fill-color"] || "#f97316";
          const dot = Math.max(2, paint["line-width"] || 2);
          let dotIndex = 0;
          for (const ring of rings) {
            for (let i = 0; i + 1 < ring.length && dotIndex < 600; i++) {
              const a = project(ring[i][0], ring[i][1]);
              const b = project(ring[i + 1][0], ring[i + 1][1]);
              const steps = Math.max(1, Math.floor(Math.hypot(b.x - a.x, b.y - a.y) / 6));
              for (let step = 0; step < steps && dotIndex < 600; step++) {
                const x = a.x + ((b.x - a.x) * step) / steps;
                const y = a.y + ((b.y - a.y) * step) / steps;
                geoElements.push(
                  React.createElement(View, {
                    key: layer.props.id + "-" + featureIndex + "-" + dotIndex++,
                    pointerEvents: "none",
                    style: {
                      position: "absolute",
                      left: x - dot / 2,
                      top: y - dot / 2,
                      width: dot,
                      height: dot,
                      borderRadius: dot / 2,
                      backgroundColor: color,
                      opacity:
                        paint["line-opacity"] != null
                          ? paint["line-opacity"]
                          : paint["fill-opacity"],
                    },
                  }),
                );
              }
            }
          }
        }
      });
    }
  }

  // Markers, anchored at their lngLat.
  const markers = children
    .filter((child) => child.type === Marker)
    .map((child, index) => {
      const lngLat = (child.props && child.props.lngLat) || [0, 0];
      const at = project(lngLat[0], lngLat[1]);
      const anchor = (child.props && child.props.anchor) || "center";
      const justifyContent =
        anchor === "bottom" ? "flex-end" : anchor === "top" ? "flex-start" : "center";
      const alignItems =
        anchor === "left" ? "flex-start" : anchor === "right" ? "flex-end" : "center";
      const onPress = child.props && child.props.onPress;
      return React.createElement(
        Pressable,
        {
          key: (child.props && child.props.id) || "marker-" + index,
          accessibilityLabel: child.props && child.props.accessibilityLabel,
          onPress: () => {
            markerPressedAt.current = Date.now();
            if (typeof onPress === "function")
              onPress({
                nativeEvent: {
                  lngLat: (child.props && child.props.lngLat) || [0, 0],
                  id: child.props && child.props.id,
                },
              });
          },
          style: {
            position: "absolute",
            left: at.x,
            top: at.y,
            width: 0,
            height: 0,
            alignItems,
            justifyContent,
            overflow: "visible",
          },
        },
        (child.props && child.props.children) || child.children,
      );
    });

  const interactive = !(props && props.dragPan === false);
  const zoomable = !(props && props.touchZoom === false);

  return React.createElement(
    View,
    {
      style: [
        { flex: 1, overflow: "hidden", backgroundColor: "#e8e4da" },
        props && props.style,
      ],
      testID: props && props.testID,
      onLayout: (event) => {
        const layout = event && event.nativeEvent && event.nativeEvent.layout;
        if (layout && layout.width > 0 && layout.height > 0) {
          setSize((previous) =>
            previous.width === layout.width && previous.height === layout.height
              ? previous
              : { width: layout.width, height: layout.height },
          );
        }
        if (props && typeof props.onLayout === "function") props.onLayout(event);
      },
      onTouchStart: (event) => {
        const t = event && event.nativeEvent;
        if (t) {
          touch.current = {
            x: t.pageX || 0,
            y: t.pageY || 0,
            center: center.slice(),
            moved: false,
          };
        }
      },
      onTouchMove: (event) => {
        const t = event && event.nativeEvent;
        if (!t || !touch.current || !interactive) return;
        const dx = (t.pageX || 0) - touch.current.x;
        const dy = (t.pageY || 0) - touch.current.y;
        if (Math.abs(dx) + Math.abs(dy) > 4 && !touch.current.moved) {
          touch.current.moved = true;
          if (props && typeof props.onRegionWillChange === "function")
            props.onRegionWillChange({
              nativeEvent: { userInteraction: true },
            });
        }
        if (!touch.current.moved) return;
        const start = lngLatToWorld(
          touch.current.center[0],
          touch.current.center[1],
          zoom,
        );
        setCenter(worldToLngLat(start.x - dx, start.y - dy, zoom));
      },
      onTouchEnd: (event) => {
        const t = event && event.nativeEvent;
        const wasDrag = touch.current && touch.current.moved;
        touch.current = null;
        if (wasDrag) {
          fireRegionDidChange(true);
          return;
        }
        // Tap: report lngLat (ride picker pin drop), unless a
        // marker just handled this press.
        if (
          props &&
          typeof props.onPress === "function" &&
          Date.now() - markerPressedAt.current > 350
        ) {
          const locationX = (t && t.locationX) || 0;
          const locationY = (t && t.locationY) || 0;
          const cw = lngLatToWorld(center[0], center[1], zoom);
          const lngLat = worldToLngLat(
            cw.x - size.width / 2 + locationX,
            cw.y - size.height / 2 + locationY,
            zoom,
          );
          props.onPress({
            nativeEvent: { lngLat, point: { x: locationX, y: locationY } },
          });
        }
      },
    },
    tiles,
    isDarkStyle(props && props.mapStyle)
      ? React.createElement(View, {
          key: "dark-scrim",
          pointerEvents: "none",
          style: {
            position: "absolute",
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            backgroundColor: "rgba(8,12,20,0.42)",
          },
        })
      : null,
    geoElements,
    markers,
    zoomable
      ? React.createElement(
          View,
          {
            key: "zoom-controls",
            style: {
              position: "absolute",
              right: 12,
              bottom: 44,
              borderRadius: 10,
              overflow: "hidden",
              backgroundColor: "rgba(255,255,255,0.92)",
            },
          },
          ["+", "−"].map((label, i) =>
            React.createElement(
              Pressable,
              {
                key: label,
                accessibilityLabel: i === 0 ? "Zoom in" : "Zoom out",
                onPress: () => {
                  setZoom((value) => clamp(value + (i === 0 ? 1 : -1), minZoom, maxZoom));
                  setTimeout(() => fireRegionDidChange(true), 0);
                },
                style: {
                  width: 36,
                  height: 36,
                  alignItems: "center",
                  justifyContent: "center",
                },
              },
              React.createElement(
                Text,
                { style: { fontSize: 20, color: "#111111" } },
                label,
              ),
            ),
          ),
        )
      : null,
    React.createElement(
      Text,
      {
        key: "attribution",
        pointerEvents: "none",
        style: {
          position: "absolute",
          left: 6,
          bottom: 6,
          fontSize: 9,
          color: "rgba(0,0,0,0.7)",
          backgroundColor: "rgba(255,255,255,0.78)",
          paddingHorizontal: 4,
          paddingVertical: 1,
          borderRadius: 3,
          overflow: "hidden",
        },
      },
      "© OpenStreetMap contributors",
    ),
  );
});

function layerComponent(type) {
  return function TypedLayer(props) {
    return React.createElement(Layer, { ...props, type });
  };
}

module.exports = {
  Map,
  MapView: Map,
  Camera,
  Marker,
  GeoJSONSource,
  ShapeSource: GeoJSONSource,
  Layer,
  CircleLayer: layerComponent("circle"),
  FillLayer: layerComponent("fill"),
  LineLayer: layerComponent("line"),
  SymbolLayer: layerComponent("symbol"),
  UserLocation: function UserLocation() {
    return null;
  },
  Images: function Images() {
    return null;
  },
  setAccessToken: () => Promise.resolve(),
  Logger: { setLogLevel: () => {}, setLogCallback: () => {} },
  OfflineManager: {
    createPack: () => Promise.resolve(),
    getPacks: () => Promise.resolve([]),
    deletePack: () => Promise.resolve(),
  },
  // Exposed for the shim unit test.
  __test: {
    lngLatToWorld,
    worldToLngLat,
    tileUrl,
    fallbackTileUrl,
    worldSize,
    zoomForBounds,
  },
  default: Map,
};

Object.defineProperty(module.exports, "__esModule", { value: true });
