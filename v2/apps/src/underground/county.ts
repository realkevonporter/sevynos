// Sevyn Underground 1.5.0 — Hartford County expansion layer.
//
// Real OpenStreetMap county-scale data (motorway/trunk/primary/
// secondary ways + city/town/village places across Hartford
// County, CT), Douglas-Peucker simplified at 18 m and delta-
// varint encoded in county-data.ts. Attribution: ODbL 1.0,
// shown in the Hartford HUD (COUNTY_ATTRIBUTION).
//
// Honest scope, labelled in-game: downtown Hartford keeps the
// detailed hartford.ts layer (buildings, SRTM, 131 GLB cells).
// The county layer is road-ribbon / lane-graph level — real
// road geometry, names, refs and town positions driving
// streaming cells (1 km), traffic signals, lane-following
// traffic, sidewalk pedestrians, wanted/pursuit, vehicle
// damage and courier career contracts. County buildings and
// terrain outside downtown are NOT modelled; ground is flat
// at the downtown datum there. No EA/NFS assets or names.
//
// Pure logic: no React Native, no engine imports — unit-tested
// in v2/apps/test/county-test.mjs (Node type stripping).

import { COUNTY_DATA } from "./county-data";

export const COUNTY_ATTRIBUTION: string = COUNTY_DATA.meta.attribution;
export const COUNTY_COUNTS = COUNTY_DATA.meta.counts;
export const COUNTY_CELL_SIZE = 1024;

export type CountyRoadClass = "motorway" | "trunk" | "primary" | "secondary";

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
      cls: classes[head & 3],
      oneway: (head & 4) !== 0,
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
};
export const CLASS_SPEED: Record<CountyRoadClass, number> = {
  motorway: 29, // ~65 mph
  trunk: 24,
  primary: 17,
  secondary: 13,
};
export const CLASS_WIDTH: Record<CountyRoadClass, number> = {
  motorway: 22,
  trunk: 16,
  primary: 13,
  secondary: 9,
};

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
  // Pedestrians on sidewalks (secondary/primary edges near player).
  const pedEdges = near.filter((e) => e.cls === "secondary" || e.cls === "primary");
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
    };
    sim.pedestrians.push(ped);
  }
  for (const ped of sim.pedestrians) {
    const edge = graph.edges[ped.edge];
    const pd = Math.hypot(ped.x - player.x, ped.z - player.z);
    ped.fleeing = pd < 16 && player.speed > 7;
    if (pd < 4.2 && player.speed > 8) pedNearMiss++;
    const walk = ped.fleeing ? 4.6 : ped.speed;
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

export interface CourierContract {
  id: string;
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
    out.push({
      id: "courier-" + seed + "-" + i + "-" + p.n.toLowerCase().replace(/[^a-z]+/g, "-"),
      from: nearestCountyPlace(playerX, playerZ)?.place.n ?? "Hartford",
      to: p.n,
      toX: p.x,
      toZ: p.z,
      distanceKm: Math.round(km * 10) / 10,
      reward: Math.round(220 + km * 95),
      rep: Math.round(18 + km * 4),
      parSeconds: Math.round(d / 17),
    });
  }
  return out;
}

export function completeContract(
  contract: CourierContract,
  elapsedSeconds: number,
): { reward: number; rep: number; bonus: boolean } {
  const bonus = elapsedSeconds <= contract.parSeconds;
  return {
    reward: bonus ? Math.round(contract.reward * 1.5) : contract.reward,
    rep: bonus ? Math.round(contract.rep * 1.4) : contract.rep,
    bonus,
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
): RoadRibbon[] {
  const out: RoadRibbon[] = [];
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
    out.push({
      x: mx,
      z: mz,
      heading: e.heading,
      length: e.length + 6,
      width: CLASS_WIDTH[e.cls],
      cls: e.cls,
    });
  }
  return out;
}
