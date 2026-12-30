// Sevyn Underground — Hartford County layer (wave 3 county
// extension, 2026-12-30).
//
// Real OpenStreetMap data clipped to the Hartford County
// boundary polygon (OSM relation 1839541, the historic
// geographic county — not a bbox), cooked by
// city-twin/fetch-county.py into county-data.ts (delta-varint).
// Attribution: ODbL 1.0, shown in the Hartford HUD
// (COUNTY_ATTRIBUTION).
//
// Tiered detail, labelled in-game:
// - Downtown Hartford clip: detailed hartford.ts GLB cells.
// - Inner towns (Hartford, West/East Hartford, Wethersfield,
//   Windsor, Bloomfield, Newington): every residential street
//   + 108k building footprints as instanced massing near the
//   player (real centroid/dims/orientation; heights estimated
//   unless OSM-tagged; shared procedural archetype facades).
// - Outer county (22 towns): motorway..tertiary roads, places,
//   town/county boundaries — no residential streets or
//   buildings in this cook.
// Streaming: 1 km lane-graph cells, class-based ribbon LOD
// radii, capped building/ribbon instance sets (resident
// budget in countyResidentEstimate). Ground outside the
// downtown SRTM clip is the flat datum. No EA/NFS assets.
//
// Pure logic: no React Native, no engine imports — unit-tested
// in v2/apps/test/county-test.mjs (Node type stripping).

import { COUNTY_DATA } from "./county-data";

export const COUNTY_ATTRIBUTION: string = COUNTY_DATA.meta.attribution;
export const COUNTY_COUNTS = COUNTY_DATA.meta.counts;
export const COUNTY_CELL_SIZE = 1024;

export type CountyRoadClass =
  | "motorway"
  | "trunk"
  | "primary"
  | "secondary"
  | "tertiary"
  | "residential"
  | "unclassified";

export interface CountyRoad {
  cls: CountyRoadClass;
  name: string | null;
  ref: string | null;
  oneway: boolean;
  /** Polyline points [x, z] in metres from downtown centre. */
  points: [number, number][];
}

export interface CountyPlace {
  n: string;
  k: string;
  x: number;
  z: number;
}

export const COUNTY_PLACES: CountyPlace[] = COUNTY_DATA.places;

function decodeBase64(b64: string): Uint8Array {
  const table = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const lookup = new Map<string, number>();
  for (let i = 0; i < table.length; i++) lookup.set(table[i], i);
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const ch of b64) {
    if (ch === "=") break;
    const v = lookup.get(ch);
    if (v === undefined) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

let roadsCache: CountyRoad[] | null = null;

/** Decode the embedded county roads (cached; ~10.5k ways). */
export function countyRoads(): CountyRoad[] {
  if (roadsCache) return roadsCache;
  const bytes = decodeBase64(COUNTY_DATA.roadsEncoded);
  const classes = COUNTY_DATA.classes as CountyRoadClass[];
  const names = COUNTY_DATA.roadNames as (string | null)[];
  const roads: CountyRoad[] = [];
  let pos = 0;
  const varint = (): number => {
    let result = 0;
    let shift = 0;
    for (;;) {
      const b = bytes[pos++];
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result >>> 0;
      shift += 7;
    }
  };
  const zigzag = (n: number): number => (n >>> 1) ^ -(n & 1);
  for (let i = 0; i < COUNTY_DATA.meta.counts.roads; i++) {
    const head = varint();
    const count = varint();
    const points: [number, number][] = [];
    let x = 0;
    let z = 0;
    for (let j = 0; j < count; j++) {
      x += zigzag(varint());
      z += zigzag(varint());
      points.push([x, z]);
    }
    const label = names[i];
    const [name, ref] = label ? label.split("|") : ["", ""];
    roads.push({
      cls: classes[head & 7],
      oneway: (head & 8) !== 0,
      name: name || null,
      ref: ref || null,
      points,
    });
  }
  roadsCache = roads;
  return roads;
}

// ------------------------------------------------------------------
// Lane graph: road segment endpoints snapped to a 14 m grid so
// ways that meet at a junction share a node. Each polyline
// segment becomes a directed lane edge (both directions unless
// OSM oneway), offset to the right-hand lane.
// ------------------------------------------------------------------

export interface LaneNode {
  id: number;
  x: number;
  z: number;
  degree: number;
  /** Signalised junction (degree >= 4, or primary+ crossing). */
  signal: boolean;
  /** Phase offset so neighbouring signals are not in lockstep. */
  phaseOffset: number;
  /** Touches a surface street (not motorway-only). */
  surface: boolean;
}

export interface LaneEdge {
  id: number;
  from: number;
  to: number;
  cls: CountyRoadClass;
  name: string | null;
  ref: string | null;
  /** Centreline endpoints. */
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  length: number;
  heading: number;
  lanes: number;
  speedLimit: number; // m/s
}

export interface LaneGraph {
  nodes: LaneNode[];
  edges: LaneEdge[];
  /** node id -> outgoing edge ids */
  out: Map<number, number[]>;
  /** "cx,cz" cell key -> edge ids touching the cell */
  cells: Map<string, number[]>;
}

export const CLASS_LANES: Record<CountyRoadClass, number> = {
  motorway: 3,
  trunk: 2,
  primary: 2,
  secondary: 1,
  tertiary: 1,
  residential: 1,
  unclassified: 1,
};
export const CLASS_SPEED: Record<CountyRoadClass, number> = {
  motorway: 29, // ~65 mph
  trunk: 24,
  primary: 17,
  secondary: 13,
  tertiary: 11,
  residential: 8, // ~18 mph suburb streets
  unclassified: 9,
};
export const CLASS_WIDTH: Record<CountyRoadClass, number> = {
  motorway: 22,
  trunk: 16,
  primary: 13,
  secondary: 9,
  tertiary: 8,
  residential: 7,
  unclassified: 7,
};
/** Ribbon LOD radius per class (metres): highways read from
 * far, suburb streets only near the player. This is the county
 * LOD policy the resident budget is simulated against. */
export const CLASS_LOD_RADIUS: Record<CountyRoadClass, number> = {
  motorway: 1500,
  trunk: 1500,
  primary: 1300,
  secondary: 1100,
  tertiary: 900,
  residential: 650,
  unclassified: 650,
};
/** Hard instance caps for the county static scene. */
export const COUNTY_MAX_RIBBONS = 1400;
export const COUNTY_MAX_BUILDINGS = 800;
export const COUNTY_BUILDING_RADIUS = 750;

export function countyCellKey(x: number, z: number): string {
  return Math.floor(x / COUNTY_CELL_SIZE) + "," + Math.floor(z / COUNTY_CELL_SIZE);
}

let graphCache: LaneGraph | null = null;

export function laneGraph(): LaneGraph {
  if (graphCache) return graphCache;
  const snap = 14;
  const nodeByKey = new Map<string, LaneNode>();
  const nodes: LaneNode[] = [];
  const nodeFor = (x: number, z: number): LaneNode => {
    const key = Math.round(x / snap) + "," + Math.round(z / snap);
    let node = nodeByKey.get(key);
    if (!node) {
      node = {
        id: nodes.length,
        x,
        z,
        degree: 0,
        signal: false,
        phaseOffset: 0,
        surface: false,
      };
      nodeByKey.set(key, node);
      nodes.push(node);
    }
    return node;
  };
  const edges: LaneEdge[] = [];
  const out = new Map<number, number[]>();
  const cells = new Map<string, number[]>();
  const addEdge = (a: LaneNode, b: LaneNode, road: CountyRoad): void => {
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const length = Math.hypot(dx, dz);
    if (length < 4) return;
    const edge: LaneEdge = {
      id: edges.length,
      from: a.id,
      to: b.id,
      cls: road.cls,
      name: road.name,
      ref: road.ref,
      x0: a.x,
      z0: a.z,
      x1: b.x,
      z1: b.z,
      length,
      heading: Math.atan2(dx, dz),
      lanes: CLASS_LANES[road.cls],
      speedLimit: CLASS_SPEED[road.cls],
    };
    edges.push(edge);
    if (road.cls !== "motorway") {
      a.surface = true;
      b.surface = true;
    }
    a.degree++;
    b.degree++;
    const list = out.get(a.id) ?? [];
    list.push(edge.id);
    out.set(a.id, list);
    // Register in every cell the segment passes through (sampled).
    const steps = Math.max(1, Math.ceil(length / (COUNTY_CELL_SIZE / 2)));
    const seen = new Set<string>();
    for (let i = 0; i <= steps; i++) {
      const key = countyCellKey(a.x + (dx * i) / steps, a.z + (dz * i) / steps);
      if (seen.has(key)) continue;
      seen.add(key);
      const cell = cells.get(key) ?? [];
      cell.push(edge.id);
      cells.set(key, cell);
    }
  };
  for (const road of countyRoads()) {
    for (let i = 0; i < road.points.length - 1; i++) {
      const a = nodeFor(road.points[i][0], road.points[i][1]);
      const b = nodeFor(road.points[i + 1][0], road.points[i + 1][1]);
      if (a.id === b.id) continue;
      addEdge(a, b, road);
      if (!road.oneway) addEdge(b, a, road);
    }
  }
  for (const node of nodes) {
    node.signal = node.surface && node.degree >= 8;
    node.phaseOffset =
      Math.abs(Math.sin(node.x * 12.9898 + node.z * 78.233) * 43758.5453) % 1;
  }
  graphCache = { nodes, edges, out, cells };
  return graphCache;
}

/** Edge ids in cells within `radius` metres of (x, z). */
export function edgesNear(
  graph: LaneGraph,
  x: number,
  z: number,
  radius: number,
): LaneEdge[] {
  const span = Math.ceil(radius / COUNTY_CELL_SIZE);
  const cx = Math.floor(x / COUNTY_CELL_SIZE);
  const cz = Math.floor(z / COUNTY_CELL_SIZE);
  const seen = new Set<number>();
  const result: LaneEdge[] = [];
  for (let i = -span; i <= span; i++) {
    for (let j = -span; j <= span; j++) {
      const cell = graph.cells.get(cx + i + "," + (cz + j));
      if (!cell) continue;
      for (const id of cell) {
        if (seen.has(id)) continue;
        seen.add(id);
        const e = graph.edges[id];
        const mx = (e.x0 + e.x1) / 2;
        const mz = (e.z0 + e.z1) / 2;
        if (Math.hypot(mx - x, mz - z) <= radius + e.length / 2) {
          result.push(e);
        }
      }
    }
  }
  return result;
}

export function nearestCountyPlace(
  x: number,
  z: number,
): { place: CountyPlace; dist: number } | null {
  let best: CountyPlace | null = null;
  let bestDist = Infinity;
  for (const place of COUNTY_PLACES) {
    const d = Math.hypot(place.x - x, place.z - z);
    if (d < bestDist) {
      bestDist = d;
      best = place;
    }
  }
  return best ? { place: best, dist: bestDist } : null;
}

// ------------------------------------------------------------------
// Streaming cells: resident set around the player with load /
// unload diffs (the downtown GLB cells keep their own engine
// StreamingWorld; this is the county lane-graph residency).
// ------------------------------------------------------------------

export interface CountyStreaming {
  resident: Set<string>;
  loads: number;
  unloads: number;
}

export function newCountyStreaming(): CountyStreaming {
  return { resident: new Set(), loads: 0, unloads: 0 };
}

export function updateCountyStreaming(
  streaming: CountyStreaming,
  graph: LaneGraph,
  x: number,
  z: number,
  radius = 2600,
): { loaded: string[]; unloaded: string[] } {
  const span = Math.ceil(radius / COUNTY_CELL_SIZE);
  const cx = Math.floor(x / COUNTY_CELL_SIZE);
  const cz = Math.floor(z / COUNTY_CELL_SIZE);
  const want = new Set<string>();
  for (let i = -span; i <= span; i++) {
    for (let j = -span; j <= span; j++) {
      const key = cx + i + "," + (cz + j);
      if (graph.cells.has(key)) want.add(key);
    }
  }
  const loaded: string[] = [];
  const unloaded: string[] = [];
  for (const key of want) {
    if (!streaming.resident.has(key)) loaded.push(key);
  }
  for (const key of streaming.resident) {
    if (!want.has(key)) unloaded.push(key);
  }
  streaming.resident = want;
  streaming.loads += loaded.length;
  streaming.unloads += unloaded.length;
  return { loaded, unloaded };
}

// ------------------------------------------------------------------
// Traffic signals: two-phase (north-south / east-west by
// approach heading) with yellow + all-red clearance.
// ------------------------------------------------------------------

export type SignalState = "green" | "yellow" | "red";
export const SIGNAL_CYCLE = 36; // seconds, both phases

export function signalStateAt(
  node: LaneNode,
  approachHeading: number,
  time: number,
): SignalState {
  if (!node.signal) return "green";
  // Heading 0 = +z (south), PI/2 = +x (east). NS approaches have
  // |cos(heading)| dominant.
  const ns = Math.abs(Math.cos(approachHeading)) >= Math.SQRT1_2;
  const t =
    (((time + node.phaseOffset * SIGNAL_CYCLE) % SIGNAL_CYCLE) + SIGNAL_CYCLE) %
    SIGNAL_CYCLE;
  const half = SIGNAL_CYCLE / 2;
  const phase = ns ? t : (t + half) % SIGNAL_CYCLE;
  if (phase < half - 4) return "green";
  if (phase < half - 1) return "yellow";
  return "red";
}

// ------------------------------------------------------------------
// Traffic + pedestrians on the lane graph
// ------------------------------------------------------------------

export interface TrafficAgent {
  edge: number;
  /** Distance along the edge, metres. */
  s: number;
  speed: number;
  lane: number;
  model: string;
  paint: [number, number, number];
  x: number;
  z: number;
  heading: number;
  /** 1.6.0 reactions: alert 0..1 (horn / fast approach),
   * yielding = pulling over for a fast player behind. */
  alert: number;
  yielding: boolean;
}

export interface Pedestrian {
  edge: number;
  s: number;
  /** +1 walks with edge direction, -1 against it. */
  dir: 1 | -1;
  speed: number;
  side: 1 | -1;
  x: number;
  z: number;
  heading: number;
  fleeing: boolean;
  phase: number;
  /** 1.6.0: startle freeze timer (horn / near miss), then flee. */
  startle: number;
}

const TRAFFIC_MODELS = ["car-hatch.glb", "car-coupe.glb", "car-sedan.glb"];
const TRAFFIC_PAINTS: [number, number, number][] = [
  [0.55, 0.58, 0.62],
  [0.25, 0.3, 0.55],
  [0.6, 0.18, 0.16],
  [0.12, 0.13, 0.16],
  [0.75, 0.72, 0.68],
  [0.16, 0.42, 0.38],
];

function lanePoint(edge: LaneEdge, s: number, lane: number): { x: number; z: number } {
  const t = Math.min(1, Math.max(0, s / edge.length));
  const fx = Math.sin(edge.heading);
  const fz = Math.cos(edge.heading);
  // Right-hand traffic: offset to the right of travel.
  const rx = fz;
  const rz = -fx;
  const offset = 2.1 + lane * 3.4;
  return {
    x: edge.x0 + (edge.x1 - edge.x0) * t + rx * offset,
    z: edge.z0 + (edge.z1 - edge.z0) * t + rz * offset,
  };
}

function seeded(seed: number): number {
  const v = Math.abs(Math.sin(seed * 127.1 + 311.7) * 43758.5453) % 1;
  return v;
}

export interface CountySim {
  traffic: TrafficAgent[];
  pedestrians: Pedestrian[];
  streaming: CountyStreaming;
  time: number;
  spawnSeed: number;
}

export function newCountySim(): CountySim {
  return {
    traffic: [],
    pedestrians: [],
    streaming: newCountyStreaming(),
    time: 0,
    spawnSeed: 1,
  };
}

function nextEdge(graph: LaneGraph, edge: LaneEdge, seed: number): LaneEdge | null {
  const outs = graph.out.get(edge.to) ?? [];
  // Prefer continuing roughly straight; never U-turn unless dead end.
  let best: LaneEdge | null = null;
  let bestScore = -Infinity;
  for (const id of outs) {
    const cand = graph.edges[id];
    if (cand.to === edge.from && outs.length > 1) continue;
    let diff = Math.abs(cand.heading - edge.heading) % (Math.PI * 2);
    if (diff > Math.PI) diff = Math.PI * 2 - diff;
    const score = Math.cos(diff) * 2 + seeded(seed + id) * 1.4;
    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }
  return best;
}

export interface PlayerProbe {
  x: number;
  z: number;
  speed: number;
  heading: number;
  /** Horn held this step: traffic yields, peds startle. */
  horn?: boolean;
}

/** Pure reaction verdicts (unit-tested): what a traffic agent /
 * pedestrian does about the player this step. */
export function trafficReaction(
  agent: { x: number; z: number; heading: number },
  player: PlayerProbe,
): { alert: number; yielding: boolean; brake: boolean } {
  const dx = agent.x - player.x;
  const dz = agent.z - player.z;
  const dist = Math.hypot(dx, dz);
  const fx = Math.sin(player.heading);
  const fz = Math.cos(player.heading);
  const aheadOfPlayer = dist > 0.01 && (dx * fx + dz * fz) / dist > 0.55;
  const sameDirection = Math.cos(agent.heading - player.heading) > 0.6;
  const alert = Math.max(
    0,
    Math.min(1, (player.horn && dist < 42 ? 0.85 : 0) +
      (aheadOfPlayer && player.speed > 16 && dist < 34 ? 0.6 : 0)),
  );
  return {
    alert,
    // Pull over only when the fast player is behind, same way.
    yielding: aheadOfPlayer && sameDirection && dist < 30 &&
      (player.speed > 17 || (!!player.horn && player.speed > 8)),
    brake: dist < 13 && aheadOfPlayer,
  };
}
export function pedestrianReaction(
  ped: { x: number; z: number },
  player: PlayerProbe,
): { startle: boolean; flee: boolean } {
  const dist = Math.hypot(ped.x - player.x, ped.z - player.z);
  return {
    startle: !!player.horn && dist < 26,
    flee: dist < 16 && player.speed > 7,
  };
}

/**
 * Step county traffic + pedestrians around the player.
 * Returns events the app turns into wanted heat / notices.
 */
export function stepCountySim(
  sim: CountySim,
  graph: LaneGraph,
  player: PlayerProbe,
  dt: number,
  targetTraffic = 14,
  targetPeds = 18,
): { pedNearMiss: number; trafficNearMiss: number } {
  sim.time += dt;
  updateCountyStreaming(sim.streaming, graph, player.x, player.z);
  const near = edgesNear(graph, player.x, player.z, 700).filter(
    (e) => e.cls !== "motorway" || e.length > 30,
  );
  // Spawn / despawn traffic in a ring around the player.
  sim.traffic = sim.traffic.filter(
    (a) => Math.hypot(a.x - player.x, a.z - player.z) < 650,
  );
  let guard = 0;
  while (sim.traffic.length < targetTraffic && near.length > 0 && guard++ < 40) {
    const pick =
      near[Math.floor(seeded(sim.spawnSeed * 7.3) * near.length) % near.length];
    sim.spawnSeed++;
    const mx = (pick.x0 + pick.x1) / 2;
    const mz = (pick.z0 + pick.z1) / 2;
    const dist = Math.hypot(mx - player.x, mz - player.z);
    if (dist < 120 || dist > 620) continue;
    const agent: TrafficAgent = {
      edge: pick.id,
      s: seeded(sim.spawnSeed) * pick.length,
      speed: pick.speedLimit * 0.7,
      lane: Math.floor(seeded(sim.spawnSeed * 3.1) * pick.lanes) % pick.lanes,
      model: TRAFFIC_MODELS[sim.spawnSeed % TRAFFIC_MODELS.length],
      paint: TRAFFIC_PAINTS[sim.spawnSeed % TRAFFIC_PAINTS.length],
      x: mx,
      z: mz,
      heading: pick.heading,
      alert: 0,
      yielding: false,
    };
    const p = lanePoint(pick, agent.s, agent.lane);
    agent.x = p.x;
    agent.z = p.z;
    sim.traffic.push(agent);
  }
  let pedNearMiss = 0;
  let trafficNearMiss = 0;
  for (const agent of sim.traffic) {
    const edge = graph.edges[agent.edge];
    let desired = edge.speedLimit * 0.92;
    // Signal stop line at the end of this edge.
    const endNode = graph.nodes[edge.to];
    const remaining = edge.length - agent.s;
    if (
      endNode.signal &&
      remaining < 26 &&
      signalStateAt(endNode, edge.heading, sim.time) !== "green"
    ) {
      desired = Math.min(desired, Math.max(0, (remaining - 7) * 0.55));
    }
    // Car-following: same edge/lane leader gap.
    for (const other of sim.traffic) {
      if (other === agent || other.edge !== agent.edge) continue;
      const gap = other.s - agent.s;
      if (gap > 0 && gap < 16) {
        desired = Math.min(desired, other.speed * Math.max(0, (gap - 6) / 10));
      }
    }
    // Do not drive through the player.
    const pd = Math.hypot(agent.x - player.x, agent.z - player.z);
    if (pd < 14) {
      const fx = Math.sin(agent.heading);
      const fz = Math.cos(agent.heading);
      const ahead = (player.x - agent.x) * fx + (player.z - agent.z) * fz > 0;
      if (ahead) desired = Math.min(desired, Math.max(0, (pd - 6) * 0.8));
      if (pd < 5.5 && player.speed > 9) trafficNearMiss++;
    }
    const reaction = trafficReaction(agent, player);
    agent.alert = Math.max(agent.alert - dt * 0.7, reaction.alert);
    agent.yielding = reaction.yielding;
    if (reaction.yielding) {
      desired = Math.min(desired, 5.5);
      // Pull to the outside lane so the player can pass.
      if (edge.lanes > 1) agent.lane = edge.lanes - 1;
    }
    if (reaction.brake) desired = Math.min(desired, Math.max(0, (pd - 6) * 0.8));
    agent.speed += Math.max(-9 * dt, Math.min(4.5 * dt, desired - agent.speed));
    agent.s += agent.speed * dt;
    if (agent.s >= edge.length) {
      const next = nextEdge(graph, edge, sim.spawnSeed + agent.edge);
      sim.spawnSeed++;
      if (!next) {
        agent.s = edge.length;
        agent.speed = 0;
      } else {
        agent.edge = next.id;
        agent.s = agent.s - edge.length;
        agent.lane = Math.min(agent.lane, next.lanes - 1);
        agent.heading = next.heading;
      }
    }
    const cur = graph.edges[agent.edge];
    const p = lanePoint(cur, agent.s, agent.lane);
    agent.x = p.x;
    agent.z = p.z;
    agent.heading = cur.heading;
  }
  // Pedestrians on sidewalks (surface streets near player;
  // suburb residential streets included since wave 3).
  const pedEdges = near.filter(
    (e) => e.cls !== "motorway" && e.cls !== "trunk",
  );
  sim.pedestrians = sim.pedestrians.filter(
    (p) => Math.hypot(p.x - player.x, p.z - player.z) < 420,
  );
  guard = 0;
  while (sim.pedestrians.length < targetPeds && pedEdges.length > 0 && guard++ < 40) {
    const pick =
      pedEdges[
        Math.floor(seeded(sim.spawnSeed * 5.7) * pedEdges.length) % pedEdges.length
      ];
    sim.spawnSeed++;
    const mx = (pick.x0 + pick.x1) / 2;
    const mz = (pick.z0 + pick.z1) / 2;
    const dist = Math.hypot(mx - player.x, mz - player.z);
    if (dist < 35 || dist > 380) continue;
    const ped: Pedestrian = {
      edge: pick.id,
      s: seeded(sim.spawnSeed) * pick.length,
      dir: seeded(sim.spawnSeed * 2.3) > 0.5 ? 1 : -1,
      speed: 1.15 + seeded(sim.spawnSeed * 4.1) * 0.7,
      side: seeded(sim.spawnSeed * 6.9) > 0.5 ? 1 : -1,
      x: mx,
      z: mz,
      heading: pick.heading,
      fleeing: false,
      phase: seeded(sim.spawnSeed * 9.4) * Math.PI * 2,
      startle: 0,
    };
    sim.pedestrians.push(ped);
  }
  for (const ped of sim.pedestrians) {
    const edge = graph.edges[ped.edge];
    const pd = Math.hypot(ped.x - player.x, ped.z - player.z);
    const pedReaction = pedestrianReaction(ped, player);
    if (pedReaction.startle && ped.startle <= 0) ped.startle = 0.45;
    ped.startle = Math.max(0, ped.startle - dt);
    ped.fleeing = pedReaction.flee && ped.startle <= 0;
    if (pd < 4.2 && player.speed > 8) pedNearMiss++;
    const walk = ped.startle > 0 ? 0 : ped.fleeing ? 4.6 : ped.speed;
    ped.s += ped.dir * walk * dt;
    ped.phase += dt * (ped.fleeing ? 11 : 6.5);
    if (ped.s > edge.length || ped.s < 0) {
      // Turn around at the block end (crossing at signals is the
      // side swap below when the end node is signalised green).
      const endNode = graph.nodes[ped.dir > 0 ? edge.to : edge.from];
      if (
        endNode.signal &&
        signalStateAt(endNode, edge.heading + Math.PI / 2, sim.time) === "green" &&
        seeded(sim.spawnSeed + ped.edge) > 0.45
      ) {
        ped.side = ped.side === 1 ? -1 : 1;
      }
      ped.dir = ped.dir === 1 ? -1 : 1;
      ped.s = Math.min(edge.length, Math.max(0, ped.s));
      sim.spawnSeed++;
    }
    const t = Math.min(1, Math.max(0, ped.s / edge.length));
    const fx = Math.sin(edge.heading);
    const fz = Math.cos(edge.heading);
    const offset = ped.side * (CLASS_WIDTH[edge.cls] / 2 + 1.6);
    ped.x = edge.x0 + (edge.x1 - edge.x0) * t + fz * offset;
    ped.z = edge.z0 + (edge.z1 - edge.z0) * t - fx * offset;
    ped.heading = ped.dir > 0 ? edge.heading : edge.heading + Math.PI;
    if (ped.fleeing) {
      // Step away from the road centre / player path.
      ped.x += fz * ped.side * dt * 2.2;
      ped.z += -fx * ped.side * dt * 2.2;
    }
  }
  return { pedNearMiss, trafficNearMiss };
}

// ------------------------------------------------------------------
// Wanted / pursuit escalation
// ------------------------------------------------------------------

export interface Wanted {
  /** 0..5 stars, derived from heat. */
  level: number;
  heat: number;
  /** Seconds since last offence / pursuer sighting. */
  unseenFor: number;
  /** 0..1 bust meter (fills when slow with a pursuer close). */
  bust: number;
  escapes: number;
  busts: number;
}

export function newWanted(): Wanted {
  return { level: 0, heat: 0, unseenFor: 0, bust: 0, escapes: 0, busts: 0 };
}

export type Offence =
  "speeding" | "red-light" | "near-miss" | "pedestrian-scare" | "collision" | "property";

const OFFENCE_HEAT: Record<Offence, number> = {
  speeding: 0.35,
  "red-light": 0.8,
  "near-miss": 0.55,
  "pedestrian-scare": 1.1,
  collision: 1.4,
  property: 0.7,
};

export function addOffence(wanted: Wanted, offence: Offence): void {
  wanted.heat = Math.min(5.49, wanted.heat + OFFENCE_HEAT[offence]);
  wanted.unseenFor = 0;
  wanted.level = Math.min(5, Math.floor(wanted.heat));
}

/** Pursuers the county sends at each wanted level. */
export function pursuerCount(level: number): number {
  return [0, 1, 2, 3, 4, 6][Math.max(0, Math.min(5, level))];
}
export function pursuerTopSpeed(level: number): number {
  return 24 + level * 3.2; // m/s
}

export interface WantedStep {
  escaped: boolean;
  busted: boolean;
}

export function stepWanted(
  wanted: Wanted,
  dt: number,
  nearestPursuerDist: number,
  playerSpeed: number,
): WantedStep {
  const out: WantedStep = { escaped: false, busted: false };
  if (wanted.level <= 0) {
    wanted.bust = 0;
    return out;
  }
  const seen = nearestPursuerDist < 130;
  if (seen) {
    wanted.unseenFor = 0;
  } else {
    wanted.unseenFor += dt;
    // Heat cools only while unseen; higher levels take longer.
    if (wanted.unseenFor > 6 + wanted.level * 4) {
      wanted.heat = Math.max(0, wanted.heat - dt * 0.09);
      wanted.level = Math.min(5, Math.floor(wanted.heat));
      if (wanted.level <= 0) {
        wanted.heat = 0;
        wanted.escapes++;
        out.escaped = true;
      }
    }
  }
  if (nearestPursuerDist < 13 && playerSpeed < 3.2) {
    wanted.bust = Math.min(1, wanted.bust + dt * 0.34);
    if (wanted.bust >= 1) {
      wanted.busts++;
      wanted.heat = 0;
      wanted.level = 0;
      wanted.bust = 0;
      out.busted = true;
    }
  } else {
    wanted.bust = Math.max(0, wanted.bust - dt * 0.5);
  }
  return out;
}

// ------------------------------------------------------------------
// Vehicle damage: four zones, performance derate, repair cost
// ------------------------------------------------------------------

export interface VehicleDamage {
  front: number; // 0 pristine .. 1 destroyed
  rear: number;
  left: number;
  right: number;
}

export function newDamage(): VehicleDamage {
  return { front: 0, rear: 0, left: 0, right: 0 };
}

export function damageTotal(d: VehicleDamage): number {
  return (d.front + d.rear + d.left + d.right) / 4;
}

/**
 * Apply an impact. `impactHeading` is the world heading of the
 * velocity that was arrested; the zone is chosen relative to the
 * car's heading. Returns the zone hit.
 */
export function applyImpact(
  d: VehicleDamage,
  strength: number,
  carHeading: number,
  impactHeading: number,
): keyof VehicleDamage {
  const rel =
    (((impactHeading - carHeading) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  const amount = Math.min(0.55, Math.max(0, (strength - 2.5) * 0.028));
  let zone: keyof VehicleDamage;
  if (rel < Math.PI / 4 || rel >= (Math.PI * 7) / 4) zone = "front";
  else if (rel < (Math.PI * 3) / 4) zone = "right";
  else if (rel < (Math.PI * 5) / 4) zone = "rear";
  else zone = "left";
  d[zone] = Math.min(1, d[zone] + amount);
  // Heavy hits crumple the neighbouring zones a little.
  if (amount > 0.22) {
    for (const k of ["front", "rear", "left", "right"] as const) {
      if (k !== zone) d[k] = Math.min(1, d[k] + amount * 0.22);
    }
  }
  return zone;
}

/** Multipliers applied to the vehicle spec while damaged. */
export function damageDerate(d: VehicleDamage): {
  topSpeed: number;
  accel: number;
  grip: number;
  smoke: number;
} {
  const total = damageTotal(d);
  return {
    topSpeed: 1 - total * 0.38 - d.front * 0.08,
    accel: 1 - total * 0.3,
    grip: 1 - (d.left + d.right) * 0.09,
    smoke: total > 0.42 ? Math.min(1, (total - 0.42) * 2.2) : 0,
  };
}

export function repairCost(d: VehicleDamage): number {
  return Math.round(damageTotal(d) * 2600);
}

export function repairDamage(d: VehicleDamage): number {
  const cost = repairCost(d);
  d.front = 0;
  d.rear = 0;
  d.left = 0;
  d.right = 0;
  return cost;
}

// ------------------------------------------------------------------
// Career growth: courier contracts between real county places
// ------------------------------------------------------------------

export type ContractKind = "standard" | "fragile" | "hot" | "timed";
export interface CourierContract {
  id: string;
  /** 1.6.0 contract depth (optional in old saves). */
  kind?: ContractKind;
  tier?: number;
  from: string;
  to: string;
  toX: number;
  toZ: number;
  distanceKm: number;
  reward: number;
  rep: number;
  /** Seconds allowed before the bonus decays (not a hard fail). */
  parSeconds: number;
}

export function courierContracts(
  playerX: number,
  playerZ: number,
  seed: number,
  count = 3,
): CourierContract[] {
  const sorted = [...COUNTY_PLACES]
    .map((p) => ({ p, d: Math.hypot(p.x - playerX, p.z - playerZ) }))
    .filter((e) => e.d > 2500)
    .sort((a, b) => a.d - b.d);
  const out: CourierContract[] = [];
  for (let i = 0; i < count && sorted.length > 0; i++) {
    const idx =
      Math.floor(seeded(seed * 13.7 + i * 7.1) * Math.min(sorted.length, 28)) %
      sorted.length;
    const { p, d } = sorted.splice(idx, 1)[0];
    const km = d / 1000;
    const kinds: ContractKind[] = ["standard", "fragile", "timed", "hot"];
    const kind = kinds[Math.floor(seeded(seed * 3.3 + i * 11.7) * kinds.length) % kinds.length];
    const kindScale = kind === "hot" ? 1.6 : kind === "fragile" ? 1.35 : kind === "timed" ? 1.25 : 1;
    out.push({
      kind,
      tier: km > 18 ? 3 : km > 9 ? 2 : 1,
      id: "courier-" + seed + "-" + i + "-" + p.n.toLowerCase().replace(/[^a-z]+/g, "-"),
      from: nearestCountyPlace(playerX, playerZ)?.place.n ?? "Hartford",
      to: p.n,
      toX: p.x,
      toZ: p.z,
      distanceKm: Math.round(km * 10) / 10,
      reward: Math.round((220 + km * 95) * kindScale),
      rep: Math.round((18 + km * 4) * kindScale),
      parSeconds: Math.round(d / (kind === "timed" ? 21 : 17)),
    });
  }
  return out;
}

export function completeContract(
  contract: CourierContract,
  elapsedSeconds: number,
  opts: { damageTaken?: number; wantedLevel?: number; streak?: number } = {},
): { reward: number; rep: number; bonus: boolean; note: string } {
  const kind = contract.kind ?? "standard";
  const onTime = elapsedSeconds <= contract.parSeconds;
  let scale = onTime ? 1.5 : 1;
  let note = onTime ? "time bonus" : "";
  if (kind === "fragile") {
    if ((opts.damageTaken ?? 0) > 0.04) { scale *= 0.55; note = "cargo damaged"; }
    else if (onTime) { scale *= 1.25; note = "fragile, pristine"; }
  }
  if (kind === "hot") {
    if ((opts.wantedLevel ?? 0) > 0) { scale *= 1.3; note = "hot delivery under pursuit"; }
    else note = note || "hot cargo, no heat";
  }
  if (kind === "timed" && !onTime) { scale *= 0.7; note = "timed window missed"; }
  const streak = Math.max(0, Math.min(8, opts.streak ?? 0));
  if (streak >= 2) { scale *= 1 + streak * 0.05; note = (note ? note + " · " : "") + `streak x${streak}`; }
  return {
    reward: Math.round(contract.reward * scale),
    rep: Math.round(contract.rep * (onTime ? 1.4 : 1) * (streak >= 2 ? 1 + streak * 0.04 : 1)),
    bonus: onTime,
    note,
  };
}

/** County road ribbons near the player as segment descriptors
 * (the app instances road.glb scaled along each segment, only
 * outside the detailed downtown clip where GLB cells exist). */
export interface RoadRibbon {
  x: number;
  z: number;
  heading: number;
  length: number;
  width: number;
  cls: CountyRoadClass;
}

export function countyRibbons(
  graph: LaneGraph,
  x: number,
  z: number,
  radius = 520,
  downtownClip: [number, number, number, number] = [-1050, -1150, 1600, 1350],
  cap = COUNTY_MAX_RIBBONS,
): RoadRibbon[] {
  const scored: { ribbon: RoadRibbon; score: number }[] = [];
  const seen = new Set<string>();
  for (const e of edgesNear(graph, x, z, radius)) {
    // One ribbon per undirected segment.
    const key = Math.min(e.from, e.to) + ":" + Math.max(e.from, e.to) + ":" + e.cls;
    if (seen.has(key)) continue;
    seen.add(key);
    const mx = (e.x0 + e.x1) / 2;
    const mz = (e.z0 + e.z1) / 2;
    if (
      mx >= downtownClip[0] &&
      mz >= downtownClip[1] &&
      mx <= downtownClip[2] &&
      mz <= downtownClip[3]
    ) {
      continue; // detailed downtown GLB cells cover this
    }
    const dist = Math.hypot(mx - x, mz - z);
    if (dist > Math.min(radius, CLASS_LOD_RADIUS[e.cls])) continue;
    // Score keeps highways in the capped set from farther out.
    const bonus = CLASS_LOD_RADIUS[e.cls] - 650;
    scored.push({
      ribbon: {
        x: mx,
        z: mz,
        heading: e.heading,
        length: e.length + 6,
        width: CLASS_WIDTH[e.cls],
        cls: e.cls,
      },
      score: dist - bonus * 0.5,
    });
  }
  scored.sort((a, b) => a.score - b.score);
  return scored.slice(0, cap).map((s) => s.ribbon);
}

// ------------------------------------------------------------------
// 1.6.0 depth: interiors at landmark/county sites, pursuer
// tactics (block / PIT / roadblock / spikes), contract kinds +
// streaks, damage persistence, landmark rewards. Interiors are
// original game spaces anchored at real landmark/place
// coordinates (OSM names/coords); no real business is modelled.
// ------------------------------------------------------------------

export type InteriorKind = "garage" | "diner" | "parts" | "safehouse" | "board";
export interface CountyInterior {
  id: string;
  name: string;
  kind: InteriorKind;
  place: string;
  x: number;
  z: number;
  radius: number;
  services: string[];
}
const INTERIOR_SERVICES: Record<InteriorKind, string[]> = {
  garage: ["repair", "contracts"],
  diner: ["cooldown", "contracts"],
  parts: ["repair", "contracts"],
  safehouse: ["cooldown", "repair"],
  board: ["contracts", "cooldown"],
};
function interior(
  id: string, name: string, kind: InteriorKind, place: string, x: number, z: number,
): CountyInterior {
  return { id, name, kind, place, x, z, radius: 55, services: INTERIOR_SERVICES[kind] };
}
export const COUNTY_INTERIORS: CountyInterior[] = [
  interior("capitol-garage", "Capitol Hill Garage", "garage", "Connecticut State Capitol", -738.5, 184.8),
  interior("bushnell-diner", "Bushnell Park Diner", "diner", "Bushnell Park", -523.8, 20.9),
  interior("union-parts", "Union Station Parts", "parts", "Hartford Union Station", -678.4, -341.3),
  interior("colt-safehouse", "Colt District Safehouse", "safehouse", "Colt Armory", 858.3, 1060.5),
  interior("riverfront-board", "Riverfront Contract Board", "board", "Mortensen Riverfront Plaza", 456.7, 61.1),
  interior("old-state-board", "Old State House Board", "board", "Old State House", 60.7, -33.1),
  // One interior per major county place (real OSM place coords),
  // kind rotating so every town offers a different stop.
  ...COUNTY_PLACES.filter((p) => p.k === "city" || p.k === "town")
    .slice(0, 24)
    .map((p, i) => {
      const kinds: InteriorKind[] = ["garage", "diner", "parts", "safehouse", "board"];
      const kind = kinds[i % kinds.length];
      return interior(
        "county-" + p.n.toLowerCase().replace(/[^a-z]+/g, "-"),
        p.n + " " + kind[0].toUpperCase() + kind.slice(1),
        kind, p.n, p.x, p.z,
      );
    }),
];
export function nearestInterior(x: number, z: number): { interior: CountyInterior; dist: number } | null {
  let best: CountyInterior | null = null;
  let bestDist = Infinity;
  for (const it of COUNTY_INTERIORS) {
    const d = Math.hypot(it.x - x, it.z - z);
    if (d < bestDist) { bestDist = d; best = it; }
  }
  return best ? { interior: best, dist: bestDist } : null;
}
/** Inside = within radius and slow enough to park (not a drive-by). */
export function interiorAt(x: number, z: number, speed: number): CountyInterior | null {
  if (speed > 4.5) return null;
  const near = nearestInterior(x, z);
  return near && near.dist <= near.interior.radius ? near.interior : null;
}
export interface InteriorResult {
  ok: boolean;
  message: string;
  /** Credits the player pays (negative = earns). */
  cost: number;
  heatDelta: number;
  repair: boolean;
}
export function useInteriorService(
  it: CountyInterior,
  service: string,
  ctx: { cash: number; damage: VehicleDamage; wanted: Wanted },
): InteriorResult {
  if (!it.services.includes(service)) {
    return { ok: false, message: `${it.name} has no ${service} service`, cost: 0, heatDelta: 0, repair: false };
  }
  if (service === "repair") {
    const full = repairCost(ctx.damage);
    if (full <= 0) return { ok: false, message: "No damage to repair", cost: 0, heatDelta: 0, repair: false };
    const discount = it.kind === "garage" ? 0.75 : it.kind === "parts" ? 0.85 : 1;
    const cost = Math.round(full * discount);
    if (ctx.cash < cost) return { ok: false, message: `Repair needs ${cost}cr`, cost: 0, heatDelta: 0, repair: false };
    return { ok: true, message: `Repaired at ${it.name} for ${cost}cr`, cost, heatDelta: 0, repair: true };
  }
  if (service === "cooldown") {
    if (ctx.wanted.level <= 0) return { ok: false, message: "No heat to cool down", cost: 0, heatDelta: 0, repair: false };
    if (ctx.wanted.level >= 4) {
      return { ok: false, message: "Too hot — lose the pursuit first", cost: 0, heatDelta: 0, repair: false };
    }
    const cost = it.kind === "safehouse" ? 150 : 60;
    if (ctx.cash < cost) return { ok: false, message: `Cooldown needs ${cost}cr`, cost: 0, heatDelta: 0, repair: false };
    return {
      ok: true, message: `Laid low at ${it.name} — heat cooling`, cost,
      heatDelta: -1.2, repair: false,
    };
  }
  return { ok: true, message: `${it.name}: contract board open (E for a contract)`, cost: 0, heatDelta: 0, repair: false };
}
/** Apply a cooldown heat delta, recomputing level/escape state. */
export function applyHeatDelta(wanted: Wanted, delta: number): void {
  wanted.heat = Math.max(0, Math.min(5.49, wanted.heat + delta));
  wanted.level = Math.min(5, Math.floor(wanted.heat));
  if (wanted.level <= 0) { wanted.heat = 0; wanted.bust = 0; }
}

// --- Pursuer tactics ---
export type PursuerRole = "chase" | "block" | "pit" | "roadblock";
export function pursuerRole(level: number, index: number): PursuerRole {
  if (level >= 3 && index === 2) return "roadblock";
  if (level >= 2 && index === 1) return "block";
  if (level >= 4 && index === 3) return "pit";
  return "chase";
}
/** Aim point by role: blockers cut ahead, PIT aims at the rear
 * quarter, roadblock units hold a point ahead across the road. */
export function pursuerTarget(
  role: PursuerRole,
  player: { x: number; z: number; heading: number; speed: number },
  index: number,
): { x: number; z: number } {
  const fx = Math.sin(player.heading);
  const fz = Math.cos(player.heading);
  const rx = fz;
  const rz = -fx;
  switch (role) {
    case "block": {
      const ahead = 26 + player.speed * 0.9;
      return { x: player.x + fx * ahead, z: player.z + fz * ahead };
    }
    case "pit":
      return {
        x: player.x - fx * 2.4 + rx * (index % 2 === 0 ? 1.6 : -1.6),
        z: player.z - fz * 2.4 + rz * (index % 2 === 0 ? 1.6 : -1.6),
      };
    case "roadblock": {
      const ahead = 95;
      return { x: player.x + fx * ahead, z: player.z + fz * ahead };
    }
    default:
      return { x: player.x, z: player.z };
  }
}
export interface RoadblockPlan {
  cars: { x: number; z: number; heading: number }[];
  spikes: boolean;
  spikeAt: { x: number; z: number } | null;
}
/** Roadblock across the player's heading at level >= 3; spike
 * strip joins at level >= 4 (crossing it damages tyres/front). */
export function roadblockPlan(
  level: number,
  player: { x: number; z: number; heading: number },
): RoadblockPlan {
  if (level < 3) return { cars: [], spikes: false, spikeAt: null };
  const fx = Math.sin(player.heading);
  const fz = Math.cos(player.heading);
  const rx = fz;
  const rz = -fx;
  const cx = player.x + fx * 95;
  const cz = player.z + fz * 95;
  const cars = [-7, 0, 7].map((off) => ({
    x: cx + rx * off,
    z: cz + rz * off,
    heading: player.heading + Math.PI / 2,
  }));
  const spikes = level >= 4;
  return {
    cars,
    spikes,
    spikeAt: spikes ? { x: player.x + fx * 78, z: player.z + fz * 78 } : null,
  };
}
/** Spike-strip hit test + effect magnitude (front/tyre damage). */
export function spikeHit(
  plan: RoadblockPlan,
  x: number,
  z: number,
  speed: number,
): number {
  if (!plan.spikes || !plan.spikeAt || speed < 6) return 0;
  return Math.hypot(x - plan.spikeAt.x, z - plan.spikeAt.z) < 7 ? 0.34 : 0;
}

// --- Damage persistence (per car, in the career save) ---
export function serializeDamage(d: VehicleDamage): VehicleDamage {
  const c = (v: number) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
  return { front: c(d.front), rear: c(d.rear), left: c(d.left), right: c(d.right) };
}
export function deserializeDamage(raw: unknown): VehicleDamage {
  if (typeof raw !== "object" || raw === null) return newDamage();
  const r = raw as Record<string, unknown>;
  return serializeDamage({
    front: typeof r.front === "number" ? r.front : 0,
    rear: typeof r.rear === "number" ? r.rear : 0,
    left: typeof r.left === "number" ? r.left : 0,
    right: typeof r.right === "number" ? r.right : 0,
  });
}

// --- Landmark depth: reward by OSM kind on first visit ---
export function landmarkRepReward(kind: string): number {
  if (kind.startsWith("historic")) return 30;
  if (kind.startsWith("tourism")) return 22;
  if (kind === "park") return 16;
  if (kind.startsWith("building:civic") || kind.startsWith("amenity")) return 14;
  return 10;
}

// ------------------------------------------------------------------
// Wave 3 county extension: boundaries/towns, inner-town building
// massing, spawns, highway race routes, resident budget.
// ------------------------------------------------------------------

export interface CountyTown {
  n: string;
  x: number;
  z: number;
  tier: "inner" | "outer";
  roads: number;
  roadKm: number;
  buildings: number;
}

export const COUNTY_TOWNS: CountyTown[] = (
  COUNTY_DATA.towns as unknown as CountyTown[]
).filter((t) => t.tier === "inner" || t.tier === "outer");

export interface CountyHighway {
  ref: string;
  ways: number;
  km: number;
  checkpoints: [number, number][];
}

export const COUNTY_HIGHWAYS: CountyHighway[] =
  COUNTY_DATA.highways as unknown as CountyHighway[];

type Ring = [number, number][];

function decodePolygons(encoded: string): Ring[] {
  const bytes = decodeBase64(encoded);
  let pos = 0;
  const varint = (): number => {
    let result = 0;
    let shift = 0;
    for (;;) {
      const b = bytes[pos++];
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result >>> 0;
      shift += 7;
    }
  };
  const zigzag = (n: number): number => (n >>> 1) ^ -(n & 1);
  const rings: Ring[] = [];
  const ringCount = varint();
  for (let r = 0; r < ringCount; r++) {
    const count = varint();
    const ring: Ring = [];
    let x = 0;
    let z = 0;
    for (let i = 0; i < count; i++) {
      x += zigzag(varint());
      z += zigzag(varint());
      ring.push([x, z]);
    }
    rings.push(ring);
  }
  return rings;
}

function pointInRings(rings: Ring[], x: number, z: number): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      const [x0, z0] = ring[i];
      const [x1, z1] = ring[(i + 1) % ring.length];
      if (z0 > z !== z1 > z) {
        if (x < ((x1 - x0) * (z - z0)) / (z1 - z0) + x0) inside = !inside;
      }
    }
  }
  return inside;
}

let boundaryCache: Ring[] | null = null;
let townPolysCache: Map<string, Ring[]> | null = null;

/** Inside the OSM Hartford County boundary polygon. */
export function inHartfordCounty(x: number, z: number): boolean {
  if (!boundaryCache) {
    boundaryCache = decodePolygons(COUNTY_DATA.boundaryEncoded);
  }
  return pointInRings(boundaryCache, x, z);
}

/** Town whose real boundary contains the point, or null. */
export function countyTownAt(x: number, z: number): CountyTown | null {
  if (!townPolysCache) {
    townPolysCache = new Map();
    for (const t of COUNTY_DATA.towns as unknown as {
      n: string;
      poly?: string;
    }[]) {
      if (t.poly) townPolysCache.set(t.n, decodePolygons(t.poly));
    }
  }
  for (const town of COUNTY_TOWNS) {
    const rings = townPolysCache.get(town.n);
    if (rings && pointInRings(rings, x, z)) return town;
  }
  return null;
}

// --- Inner-town building massing -----------------------------------
// Decoded once into typed-array columns (108k buildings as JS
// objects would cost tens of MiB; columns cost ~3 MiB) plus a
// 1 km cell index of contiguous slices (cook sorts by cell).

export type CountyBuildingClass =
  | "house"
  | "apartments"
  | "commercial"
  | "industrial"
  | "civic"
  | "other";

export interface CountyBuilding {
  x: number;
  z: number;
  w: number;
  d: number;
  h: number;
  cls: CountyBuildingClass;
  /** Footprint long-edge heading (radians, atan2(dx, dz) form). */
  rot: number;
  dist: number;
}

interface BuildingStore {
  count: number;
  x: Float32Array;
  z: Float32Array;
  w: Float32Array;
  d: Float32Array;
  h: Float32Array;
  cls: Uint8Array;
  rot: Float32Array;
  cells: Map<string, [number, number]>; // key -> [start, end)
}

let buildingStore: BuildingStore | null = null;

export function countyBuildings(): BuildingStore {
  if (buildingStore) return buildingStore;
  const count = COUNTY_DATA.meta.counts.buildings;
  const store: BuildingStore = {
    count,
    x: new Float32Array(count),
    z: new Float32Array(count),
    w: new Float32Array(count),
    d: new Float32Array(count),
    h: new Float32Array(count),
    cls: new Uint8Array(count),
    rot: new Float32Array(count),
    cells: new Map(),
  };
  const bytes = decodeBase64(COUNTY_DATA.buildingsEncoded);
  let pos = 0;
  const varint = (): number => {
    let result = 0;
    let shift = 0;
    for (;;) {
      const b = bytes[pos++];
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result >>> 0;
      shift += 7;
    }
  };
  const zigzag = (n: number): number => (n >>> 1) ^ -(n & 1);
  let bx = 0;
  let bz = 0;
  let cellKey = "";
  let cellStart = 0;
  for (let i = 0; i < count; i++) {
    bx += zigzag(varint());
    bz += zigzag(varint());
    store.x[i] = bx;
    store.z[i] = bz;
    store.w[i] = varint() / 2;
    store.d[i] = varint() / 2;
    store.h[i] = varint() / 2;
    const packed = varint();
    store.cls[i] = packed & 7;
    store.rot[i] = ((packed >> 3) / 36) * Math.PI;
    const key = countyCellKey(bx, bz);
    if (key !== cellKey) {
      if (cellKey) store.cells.set(cellKey, [cellStart, i]);
      cellKey = key;
      cellStart = i;
    }
  }
  if (cellKey) store.cells.set(cellKey, [cellStart, count]);
  buildingStore = store;
  return store;
}

/** Nearest inner-town buildings within `radius`, capped. The
 * cap is the LOD: dense suburb blocks keep their nearest
 * massing, which is what reads from the street. */
export function countyBuildingsNear(
  x: number,
  z: number,
  radius = COUNTY_BUILDING_RADIUS,
  cap = COUNTY_MAX_BUILDINGS,
): CountyBuilding[] {
  const store = countyBuildings();
  const classes = COUNTY_DATA.buildingClasses as CountyBuildingClass[];
  const span = Math.ceil(radius / COUNTY_CELL_SIZE);
  const cx = Math.floor(x / COUNTY_CELL_SIZE);
  const cz = Math.floor(z / COUNTY_CELL_SIZE);
  const found: CountyBuilding[] = [];
  for (let i = -span; i <= span; i++) {
    for (let j = -span; j <= span; j++) {
      const slice = store.cells.get(cx + i + "," + (cz + j));
      if (!slice) continue;
      for (let k = slice[0]; k < slice[1]; k++) {
        const dist = Math.hypot(store.x[k] - x, store.z[k] - z);
        if (dist > radius) continue;
        found.push({
          x: store.x[k],
          z: store.z[k],
          w: store.w[k],
          d: store.d[k],
          h: store.h[k],
          cls: classes[store.cls[k]],
          rot: store.rot[k],
          dist,
        });
      }
    }
  }
  found.sort((a, b) => a.dist - b.dist);
  return found.slice(0, cap);
}

// --- Spawns, reset, race routes ------------------------------------

/** Nearest county road point + heading (spawn / reset / HUD).
 * Surface streets preferred so a reset never drops the player
 * on a motorway carriageway when a street is nearby. */
export function nearestCountyRoad(
  graph: LaneGraph,
  x: number,
  z: number,
): { x: number; z: number; heading: number; name: string | null;
     ref: string | null; cls: CountyRoadClass; dist: number } | null {
  for (const radius of [600, 1500, 4000, 12000]) {
    const edges = edgesNear(graph, x, z, radius);
    let best: ReturnType<typeof nearestCountyRoad> = null;
    for (const pass of [0, 1]) {
      for (const e of edges) {
        if (pass === 0 && (e.cls === "motorway" || e.cls === "trunk")) {
          continue;
        }
        const dx = e.x1 - e.x0;
        const dz = e.z1 - e.z0;
        const lenSq = dx * dx + dz * dz;
        if (lenSq < 1) continue;
        const t = Math.min(
          1,
          Math.max(0, ((x - e.x0) * dx + (z - e.z0) * dz) / lenSq),
        );
        const px = e.x0 + dx * t;
        const pz = e.z0 + dz * t;
        const dist = Math.hypot(x - px, z - pz);
        if (!best || dist < best.dist) {
          best = {
            x: px, z: pz, heading: e.heading, name: e.name,
            ref: e.ref, cls: e.cls, dist,
          };
        }
      }
      if (best && best.dist < 250) return best;
    }
    if (best) return best;
  }
  return null;
}

/** Spawn point for a town: its boundary centroid snapped to the
 * nearest surface street. Null for an unknown town. */
export function countySpawn(
  graph: LaneGraph,
  townName: string,
): { town: CountyTown; x: number; z: number; heading: number;
     road: string | null } | null {
  const town = COUNTY_TOWNS.find((t) => t.n === townName);
  if (!town) return null;
  const road = nearestCountyRoad(graph, town.x, town.z);
  if (!road) return null;
  return { town, x: road.x, z: road.z, heading: road.heading,
           road: road.name ?? road.ref };
}

/** Highway race route: checkpoints sampled along the real
 * corridor geometry in the cook (~1.5 km apart). */
export function countyRaceRoute(ref: string): CountyHighway | null {
  return COUNTY_HIGHWAYS.find((h) => h.ref === ref) ?? null;
}

// --- Resident budget ------------------------------------------------

/** Simulated county resident set at a point: streaming cells,
 * ribbon/building instance counts after LOD + caps, and an
 * instance-descriptor byte estimate (shared model geometry is
 * charged once per archetype, not per instance — the downtown
 * GLB cell budget is hartford.ts's 26 MiB StreamingWorld). */
export function countyResidentEstimate(
  graph: LaneGraph,
  x: number,
  z: number,
): { cells: number; ribbons: number; buildings: number;
     instanceBytes: number } {
  const streaming = newCountyStreaming();
  updateCountyStreaming(streaming, graph, x, z);
  const ribbons = countyRibbons(graph, x, z, 1500).length;
  const buildings = countyBuildingsNear(x, z).length;
  return {
    cells: streaming.resident.size,
    ribbons,
    buildings,
    instanceBytes: (ribbons + buildings) * 256,
  };
}
