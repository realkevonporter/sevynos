// Sevyn Underground — GTA / NFS Underground style radar minimap
// (2026-12-30, Wave 7). Replaces the old square "graph" minimap
// (8x8 grid lines over the whole city, player dot wandering) with
// a circular, player-centred radar:
//
//   - the map rotates with the car (heading-up, forward = up);
//     north-up is a toggle (B key / right-stick click)
//   - real road network: downtown Hartford OSM ways at street /
//     city zoom, Hartford County OSM ways at county / region
//     zoom (I-84 / I-91 highlighted with shields), and the
//     procedural city's real grid in race / roam
//   - streets, arterials and highways are visually distinct
//     (width + colour + casing, never colour alone)
//   - player arrow pinned to the centre, north indicator riding
//     the rim, scale label, zoom levels (Z / D-pad Up)
//   - race route / NEXT / FIN / numbered checkpoint markers are
//     preserved (race-guidance minimapRoute drives them through
//     radarProjectFn); off-radar targets clamp to the rim GTA
//     style instead of disappearing
//   - POI blips: county interiors (garage / diner / parts /
//     safehouse / contract board), landmarks, towns, events
//
// Pure logic, no React Native and no engine imports (structural
// types only) so it unit-tests standalone in
// v2/apps/test/minimap-test.mjs. UndergroundApp.tsx renders the
// segments/blips this module projects as rotated Views (the same
// painter primitive the old route overlay used — Sevyn's Fabric
// painter has rotate but no proven translate/transformOrigin, so
// a rotating-container radar is deliberately NOT used).
//
// World axes (shared with game.ts / hartford.ts / county.ts):
// +x = east, +z = south, so north is -z. Vehicle heading h has
// forward (sin h, cos h): h = PI faces north, h = PI/2 east,
// h = 0 south. Heading increases turning left.

export type RadarMode = "heading" | "north";

export interface RadarView {
  /** World position pinned to the radar centre (the player). */
  cx: number;
  cz: number;
  /** Vehicle heading (forward = sin h, cos h). */
  heading: number;
  mode: RadarMode;
  /** Metres from centre to rim. */
  radiusM: number;
  /** Radar diameter in px. */
  size: number;
}

export interface RadarPoint {
  left: number;
  top: number;
  /** Metres from the player. */
  distM: number;
  /** Inside the rim (before any clamping). */
  onRadar: boolean;
  /** True when left/top were pulled onto the rim. */
  clamped: boolean;
}

// ------------------------------------------------------------------
// Zoom levels
// ------------------------------------------------------------------

export interface RadarZoom {
  id: "street" | "city" | "county" | "region";
  label: string;
  radiusM: number;
}

export const RADAR_ZOOMS: RadarZoom[] = [
  { id: "street", label: "STREET", radiusM: 280 },
  { id: "city", label: "CITY", radiusM: 700 },
  { id: "county", label: "COUNTY", radiusM: 2400 },
  { id: "region", label: "REGION", radiusM: 8000 },
];

/** Default zoom index per screen: races/roam are the small
 * procedural city, Hartford opens at city scale. */
export function defaultRadarZoom(screen: string): number {
  return screen === "hartford" ? 1 : 0;
}

export function cycleRadarZoom(index: number): number {
  return (index + 1) % RADAR_ZOOMS.length;
}

export function radarZoom(index: number): RadarZoom {
  const n = RADAR_ZOOMS.length;
  return RADAR_ZOOMS[((index % n) + n) % n];
}

/**
 * GTA-style speed expansion: the radar breathes out as speed
 * rises so the next turn is visible at pace, up to +50% radius
 * at ~60 m/s. Parked / slow driving keeps the exact zoom radius.
 */
export function effectiveRadiusM(baseRadiusM: number, speedMs: number): number {
  const extra = Math.max(0, Math.min(45, speedMs - 15)) / 90;
  return baseRadiusM * (1 + extra);
}

/** Human scale label for the rim radius, e.g. "280 m", "2.4 km". */
export function radarScaleLabel(radiusM: number): string {
  if (radiusM >= 1000) return `${(radiusM / 1000).toFixed(1)} km`;
  return `${Math.round(radiusM)} m`;
}

// ------------------------------------------------------------------
// Projection
// ------------------------------------------------------------------

/**
 * World -> radar px. Heading-up rotates the world so the car's
 * nose is up; north-up keeps north (-z) up and the player arrow
 * rotates instead (see playerArrowDeg). With clampToRim, points
 * beyond the rim are pulled onto the rim along their bearing
 * (GTA mission-blip behaviour) and flagged clamped.
 */
export function projectRadarPoint(
  x: number,
  z: number,
  view: RadarView,
  clampToRim = false,
): RadarPoint {
  const dx = x - view.cx;
  const dz = z - view.cz;
  let sx: number;
  let sy: number;
  if (view.mode === "north") {
    sx = dx;
    sy = dz; // +z is south = down; north (-z) is up
  } else {
    // Driver-right vector and forward vector in world axes.
    const rx = -Math.cos(view.heading);
    const rz = Math.sin(view.heading);
    const fx = Math.sin(view.heading);
    const fz = Math.cos(view.heading);
    sx = dx * rx + dz * rz;
    sy = -(dx * fx + dz * fz); // ahead of the car = up
  }
  const scale = view.size / 2 / view.radiusM;
  let px = sx * scale;
  let py = sy * scale;
  const distM = Math.hypot(dx, dz);
  const rim = view.size / 2;
  const pxDist = Math.hypot(px, py);
  let clamped = false;
  if (clampToRim && pxDist > rim - 9 && pxDist > 0) {
    const k = (rim - 9) / pxDist;
    px *= k;
    py *= k;
    clamped = true;
  }
  return {
    left: rim + px,
    top: rim + py,
    distM,
    onRadar: distM <= view.radiusM,
    clamped,
  };
}

/**
 * Adapter for race-guidance minimapRoute(): same (x, z, size)
 * contract as the old minimapPoint / hartfordMinimapPoint, but
 * player-centred, rotating, and rim-clamped so NEXT / FIN stay
 * visible as rim markers when the gate is beyond the radar.
 */
export function radarProjectFn(
  view: RadarView,
): (x: number, z: number, size: number) => { left: number; top: number } {
  return (x, z) => {
    const p = projectRadarPoint(x, z, view, true);
    return { left: p.left, top: p.top };
  };
}

/**
 * Screen rotation (deg, clockwise) for the centre player arrow
 * (a triangle pointing up at 0deg). Heading-up: always up.
 * North-up: the arrow carries the heading (same formula as
 * race-guidance headingWedgeDeg).
 */
export function playerArrowDeg(view: RadarView): number {
  if (view.mode === "heading") return 0;
  const deg = 180 - (view.heading * 180) / Math.PI;
  return ((deg % 360) + 360) % 360;
}

/** Where the "N" rim indicator sits (px from radar top-left). */
export function northIndicator(view: RadarView): { left: number; top: number } {
  // A point far north of the player, pulled onto the rim.
  const p = projectRadarPoint(view.cx, view.cz - view.radiusM * 4, view, true);
  // projectRadarPoint clamps to rim-9; push the N a touch further
  // out so it rides the ring itself.
  const c = view.size / 2;
  const dx = p.left - c;
  const dy = p.top - c;
  const d = Math.hypot(dx, dy) || 1;
  const r = c - 8;
  return { left: c + (dx / d) * r, top: c + (dy / d) * r };
}

/** Shortest-arc heading smoothing (for callers that want the
 * radar rotation damped); returns a heading near `target`. */
export function smoothHeading(prev: number, target: number, dt: number): number {
  let diff = (target - prev) % (Math.PI * 2);
  if (diff > Math.PI) diff -= Math.PI * 2;
  if (diff < -Math.PI) diff += Math.PI * 2;
  const k = Math.min(1, Math.max(0, dt) * 10);
  return prev + diff * k;
}

// ------------------------------------------------------------------
// Roads
// ------------------------------------------------------------------

export type RoadTier = "interstate" | "highway" | "arterial" | "street" | "minor";

/** Structural road input: county CountyRoad, Hartford OSM ways
 * (adapted in hartford.ts) and the procedural grid all fit. */
export interface RadarRoad {
  /** OSM highway class ("motorway", "primary", "residential", …)
   * or a county class; procedural grid uses "primary"/"tertiary". */
  cls: string;
  name?: string | null;
  ref?: string | null;
  points: readonly (readonly [number, number])[];
}

const INTERSTATE_RE = /\bI[-\s]?(84|91)\b/i;

/** True for I-84 / I-91 (county refs look like "I 84", "I 91;…"). */
export function isInterstate(road: RadarRoad): boolean {
  return INTERSTATE_RE.test(road.ref ?? "") || INTERSTATE_RE.test(road.name ?? "");
}

export function interstateLabel(road: RadarRoad): string | null {
  const m = INTERSTATE_RE.exec(road.ref ?? "") ?? INTERSTATE_RE.exec(road.name ?? "");
  return m ? `I-${m[1]}` : null;
}

export function roadTier(road: RadarRoad): RoadTier {
  if (isInterstate(road)) return "interstate";
  switch (road.cls) {
    case "motorway":
    case "trunk":
      return "highway";
    case "motorway_link":
    case "trunk_link":
      // Ramps/links draw as arterials so interchanges read as
      // thinner pale slips off the amber mainline, not spaghetti.
      return "arterial";
    case "primary":
    case "primary_link":
    case "secondary":
    case "secondary_link":
      return "arterial";
    case "tertiary":
    case "tertiary_link":
    case "residential":
    case "unclassified":
    case "living_street":
      return "street";
    default:
      // service, pedestrian, track, busway, construction, path…
      return "minor";
  }
}

export interface RoadStyle {
  color: string;
  casing: string | null;
  widthPx: number;
  opacity: number;
}

/**
 * Night-readable road styling, matched to the HUD (near-black
 * panel, cyan accent #22d3ee, magenta #e879f9). Highways read
 * amber and thick with a dark casing (GTA), arterials pale,
 * streets slate, minor ways faint — tier is carried by width
 * and casing as well as colour. Zoomed out, minor/street ways
 * fade away entirely so the county network stays legible.
 * Returns null when the tier is not drawn at this radius.
 */
export function roadStyle(tier: RoadTier, radiusM: number): RoadStyle | null {
  const zoomedOut = radiusM > 1200;
  const region = radiusM > 4000;
  switch (tier) {
    case "interstate":
      return {
        color: "#ffb020",
        casing: "#5b3405",
        widthPx: region ? 4 : zoomedOut ? 5 : radiusM > 450 ? 5 : 6,
        opacity: 1,
      };
    case "highway":
      return {
        color: "#f59e0b",
        casing: "#4a2c05",
        widthPx: region ? 3 : zoomedOut ? 4 : radiusM > 450 ? 4 : 5,
        opacity: 0.95,
      };
    case "arterial":
      return {
        color: "#dbe7f5",
        casing: "#26344d",
        widthPx: region ? 2 : zoomedOut ? 2.5 : 3.5,
        opacity: 0.95,
      };
    case "street":
      if (region) return null;
      return {
        color: "#8494b3",
        casing: null,
        widthPx: zoomedOut ? 1.2 : 2,
        opacity: zoomedOut ? 0.55 : 0.85,
      };
    case "minor":
      if (zoomedOut) return null;
      return { color: "#44536e", casing: null, widthPx: 1.2, opacity: 0.7 };
  }
}

export interface RadarSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  length: number;
  angleDeg: number;
  tier: RoadTier;
  color: string;
  casing: string | null;
  widthPx: number;
  opacity: number;
}

const TIER_RANK: Record<RoadTier, number> = {
  interstate: 0,
  highway: 1,
  arterial: 2,
  street: 3,
  minor: 4,
};

function distToSegmentM(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz;
  const t =
    len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / len2));
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

/**
 * Project the road network into radar segments: culled to the
 * rim, polyline-simplified to screen resolution (points closer
 * than ~2 px to the last kept point are dropped), tier-styled,
 * and capped (default 460 Views — the RN painter budget) keeping
 * highways/arterials first, then nearest streets. Draw order is
 * minor-first so highways paint on top.
 */
export function buildRadarSegments(
  roads: readonly RadarRoad[],
  view: RadarView,
  maxSegments = 460,
): RadarSegment[] {
  const scale = view.size / 2 / view.radiusM;
  const minStepM = 2 / scale; // ~2 px between kept polyline points
  const cullM = view.radiusM * 1.08;
  interface Cand extends RadarSegment {
    rank: number;
    distM: number;
  }
  const cands: Cand[] = [];
  for (const road of roads) {
    const tier = roadTier(road);
    const style = roadStyle(tier, view.radiusM);
    if (!style || road.points.length < 2) continue;
    // Simplify the polyline in world metres first (cheap), then
    // cull + project segment by segment.
    const kept: (readonly [number, number])[] = [road.points[0]];
    for (let i = 1; i < road.points.length - 1; i++) {
      const last = kept[kept.length - 1];
      const p = road.points[i];
      if (Math.hypot(p[0] - last[0], p[1] - last[1]) >= minStepM) kept.push(p);
    }
    kept.push(road.points[road.points.length - 1]);
    for (let i = 0; i + 1 < kept.length; i++) {
      const [ax, az] = kept[i];
      const [bx, bz] = kept[i + 1];
      const distM = distToSegmentM(view.cx, view.cz, ax, az, bx, bz);
      if (distM > cullM) continue;
      const pa = projectRadarPoint(ax, az, view);
      const pb = projectRadarPoint(bx, bz, view);
      const length = Math.hypot(pb.left - pa.left, pb.top - pa.top);
      if (length < 1) continue;
      cands.push({
        x1: pa.left,
        y1: pa.top,
        x2: pb.left,
        y2: pb.top,
        length,
        angleDeg: (Math.atan2(pb.top - pa.top, pb.left - pa.left) * 180) / Math.PI,
        tier,
        color: style.color,
        casing: style.casing,
        widthPx: style.widthPx,
        opacity: style.opacity,
        rank: TIER_RANK[tier],
        distM,
      });
    }
  }
  let keptCands = cands;
  if (cands.length > maxSegments) {
    // Per-tier quotas first (nearest within tier), then fill by
    // rank: without quotas the downtown motorway links / region
    // highways would crowd every street and arterial off the
    // radar. Quotas are caps, not allocations — unused quota
    // flows to the fill pass.
    const quota: Record<RoadTier, number> = {
      interstate: Math.ceil(maxSegments * 0.22),
      highway: Math.ceil(maxSegments * 0.22),
      arterial: Math.ceil(maxSegments * 0.34),
      street: Math.ceil(maxSegments * 0.34),
      minor: Math.ceil(maxSegments * 0.28),
    };
    const sorted = [...cands].sort((a, b) => a.rank - b.rank || a.distM - b.distM);
    const taken = new Set<Cand>();
    const perTier = new Map<RoadTier, number>();
    for (const c of sorted) {
      if (taken.size >= maxSegments) break;
      const n = perTier.get(c.tier) ?? 0;
      if (n >= quota[c.tier]) continue;
      perTier.set(c.tier, n + 1);
      taken.add(c);
    }
    for (const c of sorted) {
      if (taken.size >= maxSegments) break;
      taken.add(c);
    }
    keptCands = [...taken];
  }
  // Painter's order: minor at the back, interstates on top.
  keptCands.sort((a, b) => b.rank - a.rank || b.distM - a.distM);
  return keptCands.map(({ rank: _rank, distM: _distM, ...seg }) => seg);
}

export interface RadarShield {
  label: string;
  left: number;
  top: number;
}

/**
 * I-84 / I-91 shield labels: one per interstate, placed at the
 * on-radar point of that interstate ~55% of the way to the rim
 * (only when it is actually inside the rim — no fake shields).
 */
export function buildInterstateShields(
  roads: readonly RadarRoad[],
  view: RadarView,
): RadarShield[] {
  const best = new Map<string, { x: number; z: number; score: number }>();
  for (const road of roads) {
    const label = interstateLabel(road);
    if (!label) continue;
    for (const [x, z] of road.points) {
      const distM = Math.hypot(x - view.cx, z - view.cz);
      if (distM > view.radiusM * 0.92 || distM < view.radiusM * 0.12) continue;
      // Sit the shield ~55% of the way to the rim so I-84 and
      // I-91 shields spread around the ring instead of stacking
      // on the player arrow at the interchange.
      const score = Math.abs(distM - view.radiusM * 0.55);
      const cur = best.get(label);
      if (!cur || score < cur.score) best.set(label, { x, z, score });
    }
  }
  return [...best.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([label, p]) => {
      const q = projectRadarPoint(p.x, p.z, view);
      return { label, left: q.left, top: q.top };
    });
}

/**
 * The procedural city's real road grid as radar roads (race /
 * roam): 8 vertical + 8 horizontal avenues, first line -266 m,
 * pitch 76 m, city half 274 m (engine city.rs / engine.ts
 * CITY_* constants). The circuit rectangle (lines 2 and 5) is
 * classed arterial so the race loop reads on the radar; the
 * rest are streets. No invented highways in the grid city.
 */
export function proceduralCityRoads(): RadarRoad[] {
  const first = -266;
  const pitch = 76;
  const half = 274;
  const roads: RadarRoad[] = [];
  for (let i = 0; i <= 7; i++) {
    const line = first + i * pitch;
    const cls = i === 2 || i === 5 ? "primary" : "tertiary";
    roads.push({
      cls,
      name: null,
      ref: null,
      points: [
        [line, -half],
        [line, half],
      ],
    });
    roads.push({
      cls,
      name: null,
      ref: null,
      points: [
        [-half, line],
        [half, line],
      ],
    });
  }
  return roads;
}

// ------------------------------------------------------------------
// Blips (POI / businesses / events / rivals)
// ------------------------------------------------------------------

export type BlipKind =
  | "garage"
  | "diner"
  | "parts"
  | "safehouse"
  | "board"
  | "landmark"
  | "place"
  | "event"
  | "rival"
  | "shard";

export interface RadarBlipInput {
  kind: BlipKind;
  x: number;
  z: number;
  label?: string;
}

export interface RadarBlip extends RadarPoint {
  kind: BlipKind;
  label?: string;
  glyph: string;
  color: string;
}

/** Shape + colour per blip kind (glyph carries meaning too). */
export const BLIP_STYLE: Record<BlipKind, { glyph: string; color: string }> = {
  garage: { glyph: "G", color: "#4ade80" },
  diner: { glyph: "D", color: "#fbbf24" },
  parts: { glyph: "P", color: "#38bdf8" },
  safehouse: { glyph: "S", color: "#a78bfa" },
  board: { glyph: "!", color: "#e879f9" },
  landmark: { glyph: "★", color: "#fde68a" },
  place: { glyph: "●", color: "#e2e8f0" },
  event: { glyph: "◆", color: "#e879f9" },
  rival: { glyph: "●", color: "#f472b6" },
  shard: { glyph: "◆", color: "#22d3ee" },
};

/** Kinds that clamp to the rim when off-radar (GTA mission
 * blips); ambient blips simply leave the radar. */
const CLAMP_KINDS = new Set<BlipKind>(["event", "board", "garage"]);

/**
 * Project + filter blips for the current zoom: towns only at
 * county/region scale, landmarks only at street/city scale,
 * interiors/events always (nearest first, capped). Off-radar
 * ambient blips are dropped; mission blips clamp to the rim.
 */
export function projectBlips(
  blips: readonly RadarBlipInput[],
  view: RadarView,
  maxBlips = 18,
): RadarBlip[] {
  const out: RadarBlip[] = [];
  for (const b of blips) {
    if (b.kind === "place" && view.radiusM <= 1200) continue;
    if (b.kind === "landmark" && view.radiusM > 1200) continue;
    const clamp = CLAMP_KINDS.has(b.kind);
    const p = projectRadarPoint(b.x, b.z, view, clamp);
    if (!p.onRadar && !p.clamped) continue;
    // A clamped mission blip half a county away is noise, not
    // guidance: only clamp within 1.8 km beyond the rim.
    if (p.clamped && p.distM > view.radiusM + 1800) continue;
    const style = BLIP_STYLE[b.kind];
    out.push({
      ...p,
      kind: b.kind,
      label: b.label,
      glyph: style.glyph,
      color: style.color,
    });
  }
  // Selection priority: mission/interior blips first, then
  // rivals, towns, landmarks, shards — with per-kind caps so a
  // dense landmark cluster downtown cannot crowd out the
  // garage/diner/board blips the player navigates by.
  const priority = (k: BlipKind): number =>
    k === "landmark" ? 3 : k === "shard" ? 4 : k === "place" ? 2 : k === "rival" ? 1 : 0;
  const kindCap: Partial<Record<BlipKind, number>> = {
    landmark: 6,
    place: 8,
    shard: 6,
    rival: 8,
  };
  out.sort((a, b) => priority(a.kind) - priority(b.kind) || a.distM - b.distM);
  const perKind = new Map<BlipKind, number>();
  const selected: RadarBlip[] = [];
  for (const b of out) {
    if (selected.length >= maxBlips) break;
    const cap = kindCap[b.kind];
    const n = perKind.get(b.kind) ?? 0;
    if (cap !== undefined && n >= cap) continue;
    perKind.set(b.kind, n + 1);
    selected.push(b);
  }
  selected.sort((a, b) => a.distM - b.distM);
  return selected;
}

// ------------------------------------------------------------------
// Radar chrome (shared by the RN renderer + evidence harness)
// ------------------------------------------------------------------

export const RADAR_COLORS = {
  /** Deep night landmass inside the ring. */
  land: "#0a1120",
  /** Slightly lighter inner disc so blocks read under roads. */
  landInner: "#0d1626",
  ring: "rgba(34,211,238,0.65)",
  ringOuter: "rgba(8,12,24,0.9)",
  north: "#f8fafc",
  player: "#ffffff",
  playerOutline: "#000000",
  label: "#cbd5e1",
  shieldBg: "#1d4ed8",
  shieldText: "#ffffff",
} as const;
