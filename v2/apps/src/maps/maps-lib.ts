// SevynOS Maps — pure library (S6 app port, 2026-12-11).
//
// Everything in this file is decision logic with no React and no
// Sevyn host calls, so v2/apps/test/maps-lib-test.mjs can drive it
// under plain node: the persisted state shape (saved places,
// recents, manual location, last camera), the interim service
// contracts (Photon search, Nominatim reverse geocode, OSRM demo
// routing — URL builders + response parsers), camera fitting, and
// the display formatters. Maps.tsx is wiring + layout; the service
// calls themselves ride `sevyn net fetch` through cli.exec (the
// Store download precedent — there is no JS fetch in a Fabric app,
// and the native map surface fetches its own tiles host-side, so
// the manifest needs no `browser` permission).
//
// Interim services, labelled as such in the UI (scope R1): Photon
// and the OSRM demo are public fair-use instances, not production
// infrastructure. The app throttles and caches every call (the
// policy constants below), sends an identifying User-Agent, and
// the endpoints are config values here — a self-hosted Photon /
// Valhalla replaces them without touching the app. Nominatim's
// usage policy caps reverse geocoding at 1 req/s app-wide; the
// app serialises those calls through a queue at that rate.

export const STATE_FILE = "/data/.maps-state.json";

/** Tile style config (D2): OpenFreeMap Liberty. A config value,
 * never a hardcoded constant in the app body — a self-hosted
 * style replaces this one string. */
export const MAP_STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";

/** Interim service endpoints (config, see header). */
export const PHOTON_URL = "https://photon.komoot.io/api/";
export const NOMINATIM_REVERSE_URL = "https://nominatim.openstreetmap.org/reverse";
/** FOSSGIS OSRM demo, one routed profile per travel mode. */
export const OSRM_BASE_URL = "https://routing.openstreetmap.de";

/** Sent on every interim-service request (Nominatim policy
 * requires an identifying User-Agent; Photon/OSRM fair use too). */
export const MAPS_USER_AGENT = "SevynMaps/2.0 (SevynOS; maps@sevynos.org)";

/** Throttle policy: minimum spacing between requests per service.
 * Nominatim is policy-capped at 1 req/s; Photon/OSRM fair use is
 * kept well under a request per keystroke by the debounce in the
 * app plus these floors. */
export const PHOTON_MIN_INTERVAL_MS = 400;
export const NOMINATIM_MIN_INTERVAL_MS = 1100;
export const OSRM_MIN_INTERVAL_MS = 500;
/** Search-as-you-type debounce (app-side). */
export const SEARCH_DEBOUNCE_MS = 350;

export interface Coordinate {
  latitude: number;
  longitude: number;
}

export interface Camera extends Coordinate {
  zoom: number;
  bearing: number;
  pitch: number;
}

/** Kingston, Jamaica at neighbourhood zoom — the S5 wrapper's
 * default, kept so first launch opens on a real city, not 0,0. */
export const DEFAULT_CAMERA: Camera = {
  latitude: 17.997,
  longitude: -76.797,
  zoom: 13,
  bearing: 0,
  pitch: 0,
};

export type SavedKind = "home" | "work" | "favorite";

export interface Place extends Coordinate {
  /** Stable id: service id for search results, generated for pins. */
  id: string;
  name: string;
  /** Address / locality line under the name ("" when unknown). */
  subtitle: string;
}

export interface SavedPlace extends Place {
  kind: SavedKind;
}

export interface MapsState {
  saved: SavedPlace[];
  recents: Place[];
  /** Manual location (honest location: no GPS exists yet, so the
   * user sets this from a pin / search result / saved place). */
  myLocation: Place | null;
  lastCamera: Camera | null;
}

export const MAX_RECENTS = 12;
export const MAX_SAVED = 100;

export function emptyMapsState(): MapsState {
  return { saved: [], recents: [], myLocation: null, lastCamera: null };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isValidCoordinate(latitude: unknown, longitude: unknown): boolean {
  return (
    isFiniteNumber(latitude) &&
    isFiniteNumber(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  );
}

function parsePlace(raw: unknown): Place | null {
  if (raw === null || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  if (!isValidCoordinate(p.latitude, p.longitude)) return null;
  if (typeof p.name !== "string" || p.name === "") return null;
  return {
    id:
      typeof p.id === "string" && p.id !== ""
        ? p.id
        : placeIdFor(p.name, p.latitude as number, p.longitude as number),
    name: p.name,
    subtitle: typeof p.subtitle === "string" ? p.subtitle : "",
    latitude: p.latitude as number,
    longitude: p.longitude as number,
  };
}

function parseCamera(raw: unknown): Camera | null {
  if (raw === null || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  if (!isValidCoordinate(c.latitude, c.longitude)) return null;
  return {
    latitude: c.latitude as number,
    longitude: c.longitude as number,
    zoom: isFiniteNumber(c.zoom) ? clamp(c.zoom, 0, 20) : DEFAULT_CAMERA.zoom,
    bearing: isFiniteNumber(c.bearing) ? c.bearing : 0,
    pitch: isFiniteNumber(c.pitch) ? clamp(c.pitch, 0, 60) : 0,
  };
}

/** Parse the persisted state; anything malformed degrades to the
 * empty state (a corrupt file must never blank the app). */
export function parseMapsState(text: string): MapsState {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return emptyMapsState();
  }
  if (raw === null || typeof raw !== "object") return emptyMapsState();
  const r = raw as Record<string, unknown>;
  const saved: SavedPlace[] = [];
  if (Array.isArray(r.saved)) {
    for (const entry of r.saved) {
      const place = parsePlace(entry);
      if (place === null) continue;
      const kind = (entry as Record<string, unknown>).kind;
      saved.push({
        ...place,
        kind: kind === "home" || kind === "work" ? kind : "favorite",
      });
      if (saved.length >= MAX_SAVED) break;
    }
  }
  const recents: Place[] = [];
  if (Array.isArray(r.recents)) {
    for (const entry of r.recents) {
      const place = parsePlace(entry);
      if (place !== null) recents.push(place);
      if (recents.length >= MAX_RECENTS) break;
    }
  }
  return {
    saved,
    recents,
    myLocation: parsePlace(r.myLocation),
    lastCamera: parseCamera(r.lastCamera),
  };
}

export function serializeMapsState(state: MapsState): string {
  return JSON.stringify(state);
}

/** Deterministic id for a place without a service id. */
export function placeIdFor(name: string, latitude: number, longitude: number): string {
  return (
    "place:" +
    name.toLowerCase().replace(/[^a-z0-9]+/g, "-") +
    ":" +
    latitude.toFixed(5) +
    "," +
    longitude.toFixed(5)
  );
}

export function homeOf(state: MapsState): SavedPlace | null {
  return state.saved.find((p) => p.kind === "home") ?? null;
}

export function workOf(state: MapsState): SavedPlace | null {
  return state.saved.find((p) => p.kind === "work") ?? null;
}

export function favoritesOf(state: MapsState): SavedPlace[] {
  return state.saved.filter((p) => p.kind === "favorite");
}

export function isSaved(state: MapsState, place: Place): boolean {
  return state.saved.some(
    (p) =>
      p.id === place.id ||
      (Math.abs(p.latitude - place.latitude) < 0.00001 &&
        Math.abs(p.longitude - place.longitude) < 0.00001),
  );
}

/** Save (or replace) a place. Home/Work are singletons: saving a
 * new Home replaces the old one. Returns a new state. */
export function savePlace(
  state: MapsState,
  place: Place,
  kind: SavedKind,
  name?: string,
): MapsState {
  const entry: SavedPlace = {
    ...place,
    name: name !== undefined && name.trim() !== "" ? name.trim() : place.name,
    kind,
  };
  const kept = state.saved.filter((p) => {
    if (kind !== "favorite" && p.kind === kind) return false;
    if (p.id === entry.id) return false;
    return true;
  });
  return { ...state, saved: [...kept, entry].slice(-MAX_SAVED) };
}

export function removeSaved(state: MapsState, id: string): MapsState {
  return { ...state, saved: state.saved.filter((p) => p.id !== id) };
}

/** Most-recent-first, deduped by id, capped. */
export function addRecent(state: MapsState, place: Place): MapsState {
  const kept = state.recents.filter((p) => p.id !== place.id);
  return { ...state, recents: [place, ...kept].slice(0, MAX_RECENTS) };
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Quote one CLI argument for the host exec bridge: it splits on
 * whitespace and strips DOUBLE quotes only (\" and \\ unescaped
 * inside) — single quotes pass through literally, which broke
 * every Photon/OSRM call ('https scheme rejected by net fetch;
 * same bug as Radio, fixed 2026-12-12). Same helper as music-lib. */
export function quoteArg(value: string): string {
  return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

/** The `sevyn net fetch` command for one interim-service GET.
 * Header values are percent-encoded (the CLI decodes %XX in
 * --header values; the exec bridge splits on whitespace). */
export function netFetchCommand(url: string): string {
  return (
    "sevyn net fetch --method GET " +
    quoteArg(url) +
    " --header " +
    quoteArg("User-Agent:" + encodeURIComponent(MAPS_USER_AGENT)) +
    " --header " +
    quoteArg("Accept:" + encodeURIComponent("application/json"))
  );
}

/** Parse `sevyn net fetch` output: "<status>\n<headers-json>\n<body>"
 * (the runCli shape already stripped the exit-code line). Null on
 * transport failure / non-200 / unparseable body. */
export function parseNetFetchJson(out: string): unknown | null {
  const firstNl = out.indexOf("\n");
  if (firstNl < 0) return null;
  const status = parseInt(out.slice(0, firstNl), 10);
  if (status !== 200) return null;
  const rest = out.slice(firstNl + 1);
  const secondNl = rest.indexOf("\n");
  if (secondNl < 0) return null;
  try {
    return JSON.parse(rest.slice(secondNl + 1));
  } catch {
    return null;
  }
}

// --- Photon search (interim) -------------------------------------

export function photonSearchUrl(
  query: string,
  bias: Coordinate | null,
  limit: number = 8,
): string {
  let url =
    PHOTON_URL +
    "?q=" +
    encodeURIComponent(query) +
    "&limit=" +
    String(clamp(Math.round(limit), 1, 20)) +
    "&lang=en";
  if (bias !== null) {
    url += "&lat=" + bias.latitude.toFixed(5) + "&lon=" + bias.longitude.toFixed(5);
  }
  return url;
}

function joinParts(parts: Array<string | undefined>): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    if (part === undefined) continue;
    const trimmed = part.trim();
    if (trimmed === "" || seen.has(trimmed.toLowerCase())) continue;
    seen.add(trimmed.toLowerCase());
    out.push(trimmed);
  }
  return out.join(", ");
}

/** Photon GeoJSON FeatureCollection -> places. Malformed features
 * are skipped, never fatal. */
export function parsePhotonResults(json: unknown): Place[] {
  if (json === null || typeof json !== "object") return [];
  const features = (json as Record<string, unknown>).features;
  if (!Array.isArray(features)) return [];
  const places: Place[] = [];
  for (const feature of features) {
    if (feature === null || typeof feature !== "object") continue;
    const f = feature as Record<string, unknown>;
    const geometry = f.geometry as Record<string, unknown> | undefined;
    const coords = geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) continue;
    const longitude = coords[0];
    const latitude = coords[1];
    if (!isValidCoordinate(latitude, longitude)) continue;
    const props = (f.properties ?? {}) as Record<string, unknown>;
    const str = (key: string): string | undefined =>
      typeof props[key] === "string" ? (props[key] as string) : undefined;
    const streetLine = joinParts([
      str("housenumber") !== undefined && str("street") !== undefined
        ? str("housenumber") + " " + str("street")
        : str("street"),
    ]);
    const name =
      str("name") ??
      (streetLine !== "" ? streetLine : undefined) ??
      str("city") ??
      str("county") ??
      str("state") ??
      str("country");
    if (name === undefined || name === "") continue;
    const subtitle = joinParts(
      [
        name === streetLine ? undefined : streetLine,
        str("district"),
        str("city"),
        str("county"),
        str("state"),
        str("postcode"),
        str("country"),
      ].filter((part) => part === undefined || part.toLowerCase() !== name.toLowerCase()),
    );
    const osmId = props.osm_id;
    places.push({
      id:
        typeof osmId === "number" || typeof osmId === "string"
          ? "osm:" + String(props.osm_type ?? "") + String(osmId)
          : placeIdFor(name, latitude as number, longitude as number),
      name,
      subtitle: subtitle === name ? "" : subtitle,
      latitude: latitude as number,
      longitude: longitude as number,
    });
  }
  return places;
}

// --- Nominatim reverse geocode (interim, ≤1 req/s) ---------------

export function nominatimReverseUrl(coord: Coordinate): string {
  return (
    NOMINATIM_REVERSE_URL +
    "?format=jsonv2&lat=" +
    coord.latitude.toFixed(6) +
    "&lon=" +
    coord.longitude.toFixed(6) +
    "&zoom=18&addressdetails=1"
  );
}

/** Cache key for a reverse-geocode lookup (~11 m grid). */
export function reverseCacheKey(coord: Coordinate): string {
  return coord.latitude.toFixed(4) + "," + coord.longitude.toFixed(4);
}

/** Nominatim reverse JSON -> a place at the tapped coordinate
 * (the coordinate stays the tap's, not the matched feature's —
 * the pin is where the user tapped). Null when nothing matched. */
export function parseNominatimReverse(json: unknown, coord: Coordinate): Place | null {
  if (json === null || typeof json !== "object") return null;
  const r = json as Record<string, unknown>;
  if (typeof r.error === "string") return null;
  const address = (r.address ?? {}) as Record<string, unknown>;
  const str = (key: string): string | undefined =>
    typeof address[key] === "string" ? (address[key] as string) : undefined;
  const roadLine = joinParts([
    str("house_number") !== undefined && str("road") !== undefined
      ? str("house_number") + " " + str("road")
      : str("road"),
  ]);
  const name =
    (typeof r.name === "string" && r.name !== "" ? r.name : undefined) ??
    (roadLine !== "" ? roadLine : undefined) ??
    str("neighbourhood") ??
    str("suburb") ??
    str("city") ??
    str("town") ??
    str("village") ??
    str("county") ??
    str("state") ??
    str("country");
  if (name === undefined) return null;
  const subtitle = joinParts([
    name === roadLine ? undefined : roadLine,
    str("neighbourhood"),
    str("suburb"),
    str("city") ?? str("town") ?? str("village"),
    str("state"),
    str("postcode"),
    str("country"),
  ]);
  return {
    id: placeIdFor(name, coord.latitude, coord.longitude),
    name,
    subtitle: subtitle === name ? "" : subtitle,
    latitude: coord.latitude,
    longitude: coord.longitude,
  };
}

// --- OSRM directions (interim demo) ------------------------------

export type TravelMode = "car" | "bike" | "foot";

export const TRAVEL_MODES: Array<{ mode: TravelMode; label: string }> = [
  { mode: "car", label: "Drive" },
  { mode: "bike", label: "Bike" },
  { mode: "foot", label: "Walk" },
];

export function osrmRouteUrl(mode: TravelMode, from: Coordinate, to: Coordinate): string {
  const coord = (c: Coordinate): string =>
    c.longitude.toFixed(6) + "," + c.latitude.toFixed(6);
  return (
    OSRM_BASE_URL +
    "/routed-" +
    mode +
    "/route/v1/driving/" +
    coord(from) +
    ";" +
    coord(to) +
    "?overview=full&geometries=geojson&steps=true"
  );
}

export interface RouteStep {
  instruction: string;
  distanceMeters: number;
  durationSeconds: number;
  /** Road name after the maneuver ("" when unnamed). */
  road: string;
}

export interface Route {
  mode: TravelMode;
  distanceMeters: number;
  durationSeconds: number;
  /** Polyline points, start to end. */
  points: Coordinate[];
  steps: RouteStep[];
  summary: string;
}

function stepInstruction(maneuver: Record<string, unknown>, road: string): string {
  const type = typeof maneuver.type === "string" ? maneuver.type : "";
  const modifier = typeof maneuver.modifier === "string" ? maneuver.modifier : "";
  const onto = road !== "" ? " onto " + road : "";
  const onRoad = road !== "" ? " on " + road : "";
  switch (type) {
    case "depart":
      return "Head out" + onRoad;
    case "arrive":
      return "Arrive at your destination";
    case "turn":
      return "Turn " + (modifier || "ahead") + onto;
    case "new name":
      return "Continue" + onto;
    case "continue":
      return "Continue" + onRoad;
    case "merge":
      return "Merge " + (modifier || "ahead") + onto;
    case "on ramp":
      return "Take the ramp" + onto;
    case "off ramp":
      return "Take the exit" + onto;
    case "fork":
      return "Keep " + (modifier || "ahead") + onto;
    case "end of road":
      return "Turn " + (modifier || "ahead") + " at the end of the road" + onto;
    case "roundabout":
    case "rotary":
      return "At the roundabout, take the exit" + onto;
    case "roundabout turn":
      return "Turn " + (modifier || "ahead") + " at the roundabout" + onto;
    default:
      return modifier !== "" ? "Turn " + modifier + onto : "Continue" + onRoad;
  }
}

/** OSRM route JSON -> Route. Null when no route / malformed. */
export function parseOsrmRoute(json: unknown, mode: TravelMode): Route | null {
  if (json === null || typeof json !== "object") return null;
  const r = json as Record<string, unknown>;
  if (r.code !== "Ok" || !Array.isArray(r.routes) || r.routes.length === 0) {
    return null;
  }
  const route = r.routes[0] as Record<string, unknown>;
  const geometry = route.geometry as Record<string, unknown> | undefined;
  const coords = geometry?.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return null;
  const points: Coordinate[] = [];
  for (const pair of coords) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    if (!isValidCoordinate(pair[1], pair[0])) continue;
    points.push({ latitude: pair[1] as number, longitude: pair[0] as number });
  }
  if (points.length < 2) return null;
  const steps: RouteStep[] = [];
  let summary = "";
  if (Array.isArray(route.legs)) {
    for (const leg of route.legs) {
      if (leg === null || typeof leg !== "object") continue;
      const l = leg as Record<string, unknown>;
      if (summary === "" && typeof l.summary === "string") summary = l.summary;
      if (!Array.isArray(l.steps)) continue;
      for (const step of l.steps) {
        if (step === null || typeof step !== "object") continue;
        const s = step as Record<string, unknown>;
        const road = typeof s.name === "string" ? s.name : "";
        const maneuver = (s.maneuver ?? {}) as Record<string, unknown>;
        steps.push({
          instruction: stepInstruction(maneuver, road),
          distanceMeters: isFiniteNumber(s.distance) ? s.distance : 0,
          durationSeconds: isFiniteNumber(s.duration) ? s.duration : 0,
          road,
        });
      }
    }
  }
  return {
    mode,
    distanceMeters: isFiniteNumber(route.distance) ? route.distance : 0,
    durationSeconds: isFiniteNumber(route.duration) ? route.duration : 0,
    points,
    steps,
    summary,
  };
}

// --- Camera / geography helpers ----------------------------------

/** Camera framing a set of points in a viewport of the given
 * pixel size (Web Mercator fit, padded). Used to frame a route
 * and to frame search extents. */
export function cameraFittingPoints(
  points: Coordinate[],
  viewportWidth: number,
  viewportHeight: number,
  paddingPx: number = 60,
): Camera {
  if (points.length === 0) return { ...DEFAULT_CAMERA };
  let minLat = points[0].latitude;
  let maxLat = points[0].latitude;
  let minLng = points[0].longitude;
  let maxLng = points[0].longitude;
  for (const p of points) {
    minLat = Math.min(minLat, p.latitude);
    maxLat = Math.max(maxLat, p.latitude);
    minLng = Math.min(minLng, p.longitude);
    maxLng = Math.max(maxLng, p.longitude);
  }
  const centerLat = (minLat + maxLat) / 2;
  const centerLng = (minLng + maxLng) / 2;
  // Mercator y span in world fractions.
  const mercY = (lat: number): number => {
    const rad = (clamp(lat, -85, 85) * Math.PI) / 180;
    return Math.log(Math.tan(Math.PI / 4 + rad / 2));
  };
  const lngSpan = Math.max(maxLng - minLng, 0.0001) / 360;
  const latSpan = Math.max(mercY(maxLat) - mercY(minLat), 0.00001) / (2 * Math.PI);
  const usableW = Math.max(viewportWidth - paddingPx * 2, 80);
  const usableH = Math.max(viewportHeight - paddingPx * 2, 80);
  // World is 512px at zoom 0 in MapLibre's tile scheme.
  const zoomFor = (span: number, usable: number): number =>
    Math.log2(usable / (512 * span));
  const zoom = clamp(
    Math.min(zoomFor(lngSpan, usableW), zoomFor(latSpan, usableH)),
    2,
    17,
  );
  return {
    latitude: centerLat,
    longitude: centerLng,
    zoom,
    bearing: 0,
    pitch: 0,
  };
}

/** Great-circle distance in metres. */
export function distanceMeters(a: Coordinate, b: Coordinate): number {
  const rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad;
  const dLng = (b.longitude - a.longitude) * rad;
  const h =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(a.latitude * rad) *
      Math.cos(b.latitude * rad) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/** Metres per screen pixel at a latitude/zoom (512px tiles). */
export function metersPerPixel(latitude: number, zoom: number): number {
  return (156543.03392 * Math.cos((latitude * Math.PI) / 180)) / Math.pow(2, zoom);
}

/** A "nice" scale-bar length (1/2/5 × 10^n metres) near targetPx. */
export function scaleBar(
  latitude: number,
  zoom: number,
  targetPx: number = 90,
): { meters: number; widthPx: number; label: string } {
  const mpp = metersPerPixel(latitude, zoom);
  const targetMeters = mpp * targetPx;
  const pow = Math.pow(10, Math.floor(Math.log10(Math.max(targetMeters, 1))));
  let meters = pow;
  for (const mult of [1, 2, 5, 10]) {
    if (pow * mult <= targetMeters * 1.4) meters = pow * mult;
  }
  return {
    meters,
    widthPx: Math.round(meters / mpp),
    label: formatDistance(meters),
  };
}

export function formatDistance(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) return "";
  if (meters < 1000) return Math.round(meters) + " m";
  const km = meters / 1000;
  if (km < 10) return km.toFixed(1) + " km";
  return Math.round(km) + " km";
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  const minutes = Math.round(seconds / 60);
  if (minutes < 1) return "1 min";
  if (minutes < 60) return minutes + " min";
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? hours + " hr" : hours + " hr " + rest + " min";
}

export function formatCoordinate(coord: Coordinate): string {
  const lat = Math.abs(coord.latitude).toFixed(5) + (coord.latitude >= 0 ? "° N" : "° S");
  const lng =
    Math.abs(coord.longitude).toFixed(5) + (coord.longitude >= 0 ? "° E" : "° W");
  return lat + ", " + lng;
}

/** Zoom a search result / saved place opens at, by how specific
 * the place is (a street address closer than a city). */
export function zoomForPlace(place: Place): number {
  const text = (place.name + " " + place.subtitle).toLowerCase();
  if (/\d/.test(place.name)) return 17;
  if (text.includes("street") || text.includes("road") || text.includes("avenue")) {
    return 16;
  }
  return 14;
}

// --- Turn-by-turn navigation (S6, Kevon 2026-12-11) --------------
//
// V1 navigation over a Route: a location provider feeds positions,
// the nav engine projects each position onto the route polyline
// and derives the next maneuver, remaining distance/ETA, arrival,
// and off-route detection for recalculation. The provider is an
// interface because SevynOS hardware has no GPS yet (the GF65
// included): today the sources are simulated (drive the route at
// travel-mode speed, for proof and demo) and manual (tap the map
// to place yourself); a real location service plugs into the same
// shape later without touching the engine or the UI. Voice prompts
// need a speech service SevynOS does not have yet — visual prompts
// only in V1, named as a follow-up, never faked.

export interface LocationFix extends Coordinate {
  /** Metres per second, when the provider knows it. */
  speedMps?: number;
  /** Degrees clockwise from north, when known. */
  heading?: number;
  /** Where this fix came from — the UI labels it honestly. */
  source: "simulated" | "manual" | "gps";
}

export interface LocationProvider {
  readonly label: string;
  start(onFix: (fix: LocationFix) => void): void;
  stop(): void;
}

/** Typical travel speeds for the simulated provider / ETA. */
export const MODE_SPEED_MPS: Record<TravelMode, number> = {
  car: 11.1, // 40 km/h urban
  bike: 4.2, // 15 km/h
  foot: 1.4, // 5 km/h
};

/** Off-route threshold: farther than this from the polyline and
 * the app recalculates (Apple Maps reroutes silently; so do we,
 * with a "Rerouting…" banner state). */
export const OFF_ROUTE_METERS = 60;
/** Arrival radius around the destination. */
export const ARRIVAL_METERS = 35;

export interface NavProgress {
  /** Distance travelled along the route, metres. */
  distanceAlongMeters: number;
  remainingMeters: number;
  /** ETA from remaining distance at the mode's typical speed,
   * scaled by the route's own duration/distance ratio when the
   * route carries one (OSRM durations beat a flat speed). */
  etaSeconds: number;
  /** Index of the next maneuver step (the banner's step). */
  nextStepIndex: number;
  /** Distance to that maneuver, metres. */
  distanceToNextMeters: number;
  /** Perpendicular distance from the route polyline, metres. */
  offRouteMeters: number;
  arrived: boolean;
  /** Position snapped onto the route (the puck). */
  snapped: Coordinate;
  /** Heading along the route at the snapped point, degrees. */
  heading: number;
}

interface ProjectedPoint {
  distanceAlong: number;
  offRoute: number;
  snapped: Coordinate;
  heading: number;
}

function bearingDegrees(a: Coordinate, b: Coordinate): number {
  const rad = Math.PI / 180;
  const y = Math.sin((b.longitude - a.longitude) * rad) * Math.cos(b.latitude * rad);
  const x =
    Math.cos(a.latitude * rad) * Math.sin(b.latitude * rad) -
    Math.sin(a.latitude * rad) *
      Math.cos(b.latitude * rad) *
      Math.cos((b.longitude - a.longitude) * rad);
  return (((Math.atan2(y, x) / rad) % 360) + 360) % 360;
}

/** Project a position onto the route polyline (local equirect
 * approximation per segment — exact enough at street scale). */
export function projectOntoRoute(
  points: Coordinate[],
  position: Coordinate,
): ProjectedPoint {
  let best: ProjectedPoint = {
    distanceAlong: 0,
    offRoute: Number.POSITIVE_INFINITY,
    snapped: points[0] ?? position,
    heading: 0,
  };
  let travelled = 0;
  const cosLat = Math.cos((position.latitude * Math.PI) / 180);
  const toXY = (c: Coordinate): { x: number; y: number } => ({
    x: c.longitude * cosLat,
    y: c.latitude,
  });
  const p = toXY(position);
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i];
    const b = points[i + 1];
    const segmentMeters = distanceMeters(a, b);
    const pa = toXY(a);
    const pb = toXY(b);
    const dx = pb.x - pa.x;
    const dy = pb.y - pa.y;
    const lengthSq = dx * dx + dy * dy;
    const t =
      lengthSq === 0
        ? 0
        : clamp(((p.x - pa.x) * dx + (p.y - pa.y) * dy) / lengthSq, 0, 1);
    const snapped: Coordinate = {
      latitude: a.latitude + (b.latitude - a.latitude) * t,
      longitude: a.longitude + (b.longitude - a.longitude) * t,
    };
    const offRoute = distanceMeters(position, snapped);
    if (offRoute < best.offRoute) {
      best = {
        distanceAlong: travelled + segmentMeters * t,
        offRoute,
        snapped,
        heading: bearingDegrees(a, b),
      };
    }
    travelled += segmentMeters;
  }
  return best;
}

/** Cumulative distance at each step's maneuver (step 0 departs at
 * 0; each later maneuver sits after the previous step's length). */
export function stepDistances(route: Route): number[] {
  const out: number[] = [];
  let travelled = 0;
  for (const step of route.steps) {
    out.push(travelled);
    travelled += step.distanceMeters;
  }
  return out;
}

export function navProgress(route: Route, position: Coordinate): NavProgress {
  const projected = projectOntoRoute(route.points, position);
  const total = Math.max(route.distanceMeters, 1);
  const remaining = Math.max(total - projected.distanceAlong, 0);
  const distances = stepDistances(route);
  let nextStepIndex = route.steps.length - 1;
  for (let i = 0; i < distances.length; i++) {
    if (distances[i] > projected.distanceAlong + 5) {
      nextStepIndex = i;
      break;
    }
    nextStepIndex = Math.min(i + 1, route.steps.length - 1);
  }
  const destination = route.points[route.points.length - 1];
  const arrived =
    destination !== undefined && distanceMeters(position, destination) <= ARRIVAL_METERS;
  const etaSeconds =
    route.durationSeconds > 0
      ? (remaining / total) * route.durationSeconds
      : remaining / MODE_SPEED_MPS[route.mode];
  return {
    distanceAlongMeters: projected.distanceAlong,
    remainingMeters: remaining,
    etaSeconds,
    nextStepIndex: Math.max(nextStepIndex, 0),
    distanceToNextMeters: Math.max(
      (distances[nextStepIndex] ?? total) - projected.distanceAlong,
      0,
    ),
    offRouteMeters: projected.offRoute,
    arrived,
    snapped: projected.snapped,
    heading: projected.heading,
  };
}

/** The banner instruction for a progress snapshot: distance-first
 * Apple Maps shape ("300 m · Turn left onto Hope Road"). */
export function navBannerText(route: Route, progress: NavProgress): string {
  if (progress.arrived) return "You have arrived";
  const step = route.steps[progress.nextStepIndex];
  if (step === undefined) return "Continue to your destination";
  if (step.instruction.startsWith("Arrive")) {
    return formatDistance(progress.remainingMeters) + " · " + step.instruction;
  }
  return formatDistance(progress.distanceToNextMeters) + " · " + step.instruction;
}

/** Point at a distance along the route (simulated provider). */
export function pointAlongRoute(
  points: Coordinate[],
  distanceAlongMeters: number,
): Coordinate {
  if (points.length === 0) return { latitude: 0, longitude: 0 };
  let travelled = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const segment = distanceMeters(points[i], points[i + 1]);
    if (travelled + segment >= distanceAlongMeters) {
      const t = segment === 0 ? 0 : (distanceAlongMeters - travelled) / segment;
      return {
        latitude: points[i].latitude + (points[i + 1].latitude - points[i].latitude) * t,
        longitude:
          points[i].longitude + (points[i + 1].longitude - points[i].longitude) * t,
      };
    }
    travelled += segment;
  }
  return points[points.length - 1];
}
