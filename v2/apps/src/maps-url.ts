// SevynOS v2 — Maps URL contract (PR 1).
//
// There is NO JS bridge between the Maps app and the map page
// (webview.js exposes no postMessage / evaluate / inject): the RN
// shell can only frame the page and navigate it by URL. Every piece
// of RN→map communication is a URL parameter on the map page URL.
// This module is the RN-side half of that contract; the page
// (sevynos-app-store p8/site/maps/index.html) parses the same
// parameters with the same rules — keep the two in lockstep.
//
// Coordinates are ALWAYS lng,lat (GeoJSON / MapLibre order), never
// lat,lng. Invalid values are ignored and the default applies; a bad
// parameter never breaks the page load.
//
// Parameters (v1):
//   center=lng,lat   map centre, decimal degrees. Default 0,0.
//   zoom=z           0..22 (clamped). Default 2.
//   bearing=b        degrees, normalised to -180..180. Default 0.
//   pitch=p          degrees, 0..85 (clamped). Default 0.
//   marker=lng,lat   one red pin. Default none.
//   pins=lng,lat[:label];...   blue pins; the label (URL-encoded)
//                    is shown in a popup on tap. A label may
//                    contain ":" but not ";". Invalid entries are
//                    skipped. Default none.
//   route=lng,lat;...   polyline, at least 2 valid points.
//                    Default none.
//   style=url        tile style JSON URL (URL-encoded). Default is
//                    DEFAULT_STYLE_URL below — the style URL is a
//                    CONFIG value, never a hardcoded constant in
//                    the app: PRs 2–4 and a future self-hosted
//                    style all flow through this one value.
//
// No geolocation anywhere: nothing in this module or the app calls
// navigator.geolocation (there is no location service behind it).

// The hosted map page (Cloudflare Pages project `sevynos-store`,
// same estate as the Store). Staged in the workspace site copy in
// PR 1; the live deploy is a separate coordinator step.
export const MAP_PAGE_URL = "https://store.sevynOS.org/maps/index.html";

// Default tiles: OpenFreeMap public instance, Liberty style —
// production-usable, no key, no registration, no request limits
// (MapHub's production basemap since June 2024). Donation-funded,
// no SLA: this stays a config value so a self-hosted style can
// replace it without touching the app. Demo tiles are never used.
export const DEFAULT_STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";

// MapLibre GL JS pinned on the page (jsDelivr, UMD build). v6 is
// ESM-only and mandates WebGL2; v5.24.1 is the last UMD line
// (`latest-5` tag, verified 2026-12-09) and keeps the WebGL1
// fallback, which matters while WebGL paint on the GF65 is still
// unproven (Probe 0).
export const MAPLIBRE_VERSION = "5.24.1";

export const DEFAULT_CENTER: Readonly<[number, number]> = [0, 0];
export const DEFAULT_ZOOM = 2;
export const DEFAULT_BEARING = 0;
export const DEFAULT_PITCH = 0;
export const MIN_ZOOM = 0;
export const MAX_ZOOM = 22;
export const MAX_PITCH = 85;

export interface MapPin {
  lng: number;
  lat: number;
  label?: string;
}

export interface MapViewState {
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
  marker: { lng: number; lat: number } | null;
  pins: MapPin[];
  route: Array<[number, number]>;
  style: string;
}

export const DEFAULT_VIEW: MapViewState = {
  center: [DEFAULT_CENTER[0], DEFAULT_CENTER[1]],
  zoom: DEFAULT_ZOOM,
  bearing: DEFAULT_BEARING,
  pitch: DEFAULT_PITCH,
  marker: null,
  pins: [],
  route: [],
  style: DEFAULT_STYLE_URL,
};

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function parseFinite(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

// "lng,lat" with lng in [-180, 180] and lat in [-90, 90].
// Null for anything malformed or out of range.
export function parseLngLat(raw: string | undefined): [number, number] | null {
  if (raw === undefined || raw === "") return null;
  const parts = raw.split(",");
  if (parts.length !== 2) return null;
  const lng = Number(parts[0]);
  const lat = Number(parts[1]);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
  if (lng < -180 || lng > 180 || lat < -90 || lat > 90) return null;
  return [lng, lat];
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch (e) {
    return raw;
  }
}

// Split a query string the Hermes-safe way (no URL global): the
// page does the same split in plain JS, so the two parsers agree.
function queryParams(url: string): Record<string, string> {
  const out: Record<string, string> = {};
  const q = url.indexOf("?");
  if (q < 0) return out;
  let query = url.slice(q + 1);
  const hash = query.indexOf("#");
  if (hash >= 0) query = query.slice(0, hash);
  for (const pair of query.split("&")) {
    if (pair === "") continue;
    const eq = pair.indexOf("=");
    const key = safeDecode(eq < 0 ? pair : pair.slice(0, eq));
    const value = safeDecode(eq < 0 ? "" : pair.slice(eq + 1));
    if (!(key in out)) out[key] = value;
  }
  return out;
}

function parsePins(raw: string | undefined): MapPin[] {
  if (raw === undefined || raw === "") return [];
  const pins: MapPin[] = [];
  for (const item of raw.split(";")) {
    if (item === "") continue;
    // The FIRST ":" separates coords from the label, so a label
    // may itself contain ":" — only ";" is a separator.
    const colon = item.indexOf(":");
    const coords = colon < 0 ? item : item.slice(0, colon);
    const parsed = parseLngLat(coords);
    if (!parsed) continue;
    const pin: MapPin = { lng: parsed[0], lat: parsed[1] };
    if (colon >= 0) {
      const label = item.slice(colon + 1);
      if (label !== "") pin.label = label;
    }
    pins.push(pin);
  }
  return pins;
}

function parseRoute(raw: string | undefined): Array<[number, number]> {
  if (raw === undefined || raw === "") return [];
  const points: Array<[number, number]> = [];
  for (const item of raw.split(";")) {
    const parsed = parseLngLat(item);
    if (parsed) points.push(parsed);
  }
  return points.length >= 2 ? points : [];
}

export function parseMapUrl(url: string): MapViewState {
  const params = queryParams(url);
  const view: MapViewState = {
    center: [DEFAULT_CENTER[0], DEFAULT_CENTER[1]],
    zoom: DEFAULT_ZOOM,
    bearing: DEFAULT_BEARING,
    pitch: DEFAULT_PITCH,
    marker: null,
    pins: [],
    route: [],
    style: DEFAULT_STYLE_URL,
  };
  const center = parseLngLat(params["center"]);
  if (center) view.center = center;
  const zoom = parseFinite(params["zoom"]);
  if (zoom !== null) view.zoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
  const bearing = parseFinite(params["bearing"]);
  if (bearing !== null) {
    view.bearing = ((((bearing + 180) % 360) + 360) % 360) - 180;
  }
  const pitch = parseFinite(params["pitch"]);
  if (pitch !== null) view.pitch = clamp(pitch, 0, MAX_PITCH);
  const marker = parseLngLat(params["marker"]);
  if (marker) view.marker = { lng: marker[0], lat: marker[1] };
  view.pins = parsePins(params["pins"]);
  view.route = parseRoute(params["route"]);
  if (params["style"] !== undefined && params["style"] !== "") {
    view.style = params["style"];
  }
  return view;
}

function normalizeView(view: Partial<MapViewState>): MapViewState {
  const next: MapViewState = {
    center: [DEFAULT_CENTER[0], DEFAULT_CENTER[1]],
    zoom: DEFAULT_ZOOM,
    bearing: DEFAULT_BEARING,
    pitch: DEFAULT_PITCH,
    marker: null,
    pins: [],
    route: [],
    style: DEFAULT_STYLE_URL,
  };
  if (view.center !== undefined) {
    const center = parseLngLat(view.center[0] + "," + view.center[1]);
    if (center) next.center = center;
  }
  if (view.zoom !== undefined && Number.isFinite(view.zoom)) {
    next.zoom = clamp(view.zoom, MIN_ZOOM, MAX_ZOOM);
  }
  if (view.bearing !== undefined && Number.isFinite(view.bearing)) {
    next.bearing = ((((view.bearing + 180) % 360) + 360) % 360) - 180;
  }
  if (view.pitch !== undefined && Number.isFinite(view.pitch)) {
    next.pitch = clamp(view.pitch, 0, MAX_PITCH);
  }
  if (view.marker !== undefined && view.marker !== null) {
    const marker = parseLngLat(view.marker.lng + "," + view.marker.lat);
    if (marker) next.marker = { lng: marker[0], lat: marker[1] };
  }
  if (view.pins !== undefined) {
    next.pins = view.pins.filter((pin) => {
      const parsed = parseLngLat(pin.lng + "," + pin.lat);
      return parsed !== null;
    });
  }
  if (view.route !== undefined) {
    const points = view.route.filter((point) => {
      const parsed = parseLngLat(point[0] + "," + point[1]);
      return parsed !== null;
    });
    next.route = points.length >= 2 ? points : [];
  }
  if (view.style !== undefined && view.style !== "") next.style = view.style;
  return next;
}

// Serialise a view to the map page URL. Defaults are omitted
// (except center + zoom, which are always present) so the URL stays
// short; parseMapUrl(buildMapUrl(view)) round-trips the normalised
// view.
export function buildMapUrl(view: Partial<MapViewState> = {}): string {
  const next = normalizeView(view);
  const params: string[] = [];
  params.push("center=" + next.center[0] + "," + next.center[1]);
  params.push("zoom=" + next.zoom);
  if (next.bearing !== DEFAULT_BEARING) params.push("bearing=" + next.bearing);
  if (next.pitch !== DEFAULT_PITCH) params.push("pitch=" + next.pitch);
  if (next.marker !== null) {
    params.push("marker=" + next.marker.lng + "," + next.marker.lat);
  }
  if (next.pins.length > 0) {
    params.push(
      "pins=" +
        next.pins
          .map((pin) =>
            pin.label !== undefined && pin.label !== ""
              ? pin.lng + "," + pin.lat + ":" + encodeURIComponent(pin.label)
              : pin.lng + "," + pin.lat,
          )
          .join(";"),
    );
  }
  if (next.route.length >= 2) {
    params.push(
      "route=" + next.route.map((point) => point[0] + "," + point[1]).join(";"),
    );
  }
  if (next.style !== DEFAULT_STYLE_URL) {
    params.push("style=" + encodeURIComponent(next.style));
  }
  return MAP_PAGE_URL + "?" + params.join("&");
}
