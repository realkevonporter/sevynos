// Sevyn Underground — "Hartford" free-roam (2026-12-26).
// Real downtown Hartford from OpenStreetMap (roads, building
// footprints, landmarks, parks, Connecticut River) + SRTM
// elevation, generated into streaming GLB cells by
// v2/apps/assets/underground/generate-hartford.py from the
// committed hartford.json. Attribution is shown in-game:
// HARTFORD_ATTRIBUTION (ODbL 1.0).
//
// City-twin pipeline: v2/apps/assets/underground/city-twin/
// (fetch/config/provenance/licences/gates). Cooked cells carry
// per-type procedural facades, park trees/paths, bridge
// piers/parapets/towers, and landmark massing at documented
// heights (Travelers Tower 161 m tapered, Capitol 87 m incl.
// dome, PeoplesBank Arena bowl). No floating gold markers.
//
// Honest limits, labelled in the HUD/help:
// - Building heights are real only where OSM tags them
//   (94/1142) or a documented landmark override applies; the
//   rest are estimates from the source data.
// - Landmark silhouettes are original procedural massing at the
//   real OSM positions, not surveyed models.
// - Bridge decks sit a flat +7 m over local terrain; piers /
//   towers / cables are generic procedural structure.
// - Elevation is coarse SRTM 30 m (river ~0 m game y, Capitol
//   terrace ~+20 m), bilinear-interpolated; it drives the car
//   ground height, so hills are real but smooth.
// - Physics props (cones/barriers) are RigidBody-shaped TS
//   bodies stepped here: the engine Rust rigid solver exists
//   (v0.9.0) but sevyn-gamed has no physics frame verb yet, so
//   props are NOT daemon-simulated. Labelled in-game.

import {
  PHYSICS_GRAVITY,
  StreamingWorld,
  VEHICLE_FIXED_DT,
  collideVehicleAabbs,
  newVehicle,
  raycastBox,
  stepVehicle,
  vehicleForward,
  vehicleSpeed,
  type MeshInstance,
  type RigidBody,
  type SceneLights,
  type Vehicle,
  type VehicleInput,
  type VehicleSpec,
} from "@sevynos/game-engine";
import {
  BoxIndex,
  PAINTS,
  SIGN_NEON_COLORS,
  applyUpgrades,
  carById,
  lodModelFile,
  modelPath,
  poolHash,
  qualityTier,
  setupFor,
  shadowSpotPlan,
  damageForCar,
  taillightPoint,
  underglowPoint,
  type CarDef,
  type CarSetup,
  type Career,
} from "./game";
import { HARTFORD_DATA } from "./hartford-data";
import {
  addOffence,
  applyImpact,
  completeContract,
  countyRibbons,
  courierContracts,
  damageDerate,
  damageTotal,
  laneGraph,
  nearestCountyPlace,
  newCountySim,
  newDamage,
  newWanted,
  pursuerCount,
  pursuerTopSpeed,
  repairCost,
  stepCountySim,
  stepWanted,
  applyHeatDelta,
  deserializeDamage,
  interiorAt,
  landmarkRepReward,
  nearestInterior,
  pursuerRole,
  pursuerTarget,
  roadblockPlan,
  spikeHit,
  useInteriorService,
  type CountyInterior,
  type PursuerRole,
  type RoadblockPlan,
  type CourierContract,
  type CountySim,
  type VehicleDamage,
  type Wanted,
} from "./county";

export {
  COUNTY_ATTRIBUTION,
  COUNTY_COUNTS,
  COUNTY_PLACES,
} from "./county";

export const HARTFORD_ATTRIBUTION: string = HARTFORD_DATA.attribution;
export const HARTFORD_COUNTS = HARTFORD_DATA.counts;
export const HARTFORD_CELL_SIZE: number = HARTFORD_DATA.cellSize;

interface HartfordRoad {
  n: string | null;
  c: string;
  w: number;
  p: readonly (readonly [number, number])[];
  bridge?: boolean;
}
export interface HartfordLandmark {
  n: string;
  k: string;
  x: number;
  z: number;
}
const ROADS = HARTFORD_DATA.roads as unknown as HartfordRoad[];
export const HARTFORD_LANDMARKS =
  HARTFORD_DATA.landmarks as unknown as HartfordLandmark[];
const CELLS = HARTFORD_DATA.cells as unknown as {
  cx: number;
  cz: number;
  file: string;
  bytes: number;
  lod1File: string;
  lod1Bytes: number;
}[];
export const HARTFORD_LANDMARK_HEIGHTS =
  HARTFORD_DATA.landmarkHeightsM as unknown as Record<string, number>;

/** LOD policy (mirrors city-twin-report.json lodPolicy, gated by
 * verify-city-twin.py): full-detail cells within 380 m of the
 * car, massing-only LOD1 twins beyond, 40 m hysteresis so a
 * cell on the boundary does not flip-flop. Load radius grew
 * 430 -> 700 m because far cells now cost LOD1 bytes/tris;
 * worst simulated resident set is ~5.4 MiB of the 26 MiB
 * streaming budget. */
export const HARTFORD_LOD0_MAX_DIST = 380;
const HARTFORD_LOD_HYSTERESIS = 40;

export function hartfordCellLod(
  dist: number,
  previous: 0 | 1 | undefined,
): 0 | 1 {
  if (previous === 0) {
    return dist > HARTFORD_LOD0_MAX_DIST + HARTFORD_LOD_HYSTERESIS ? 1 : 0;
  }
  if (previous === 1) {
    return dist < HARTFORD_LOD0_MAX_DIST - HARTFORD_LOD_HYSTERESIS ? 0 : 1;
  }
  return dist <= HARTFORD_LOD0_MAX_DIST ? 0 : 1;
}
const CLIP = HARTFORD_DATA.clip as unknown as [number, number, number, number];

/** Bilinear SRTM elevation as game y (river level = 0). */
export function hartfordGroundY(x: number, z: number): number {
  const g = HARTFORD_DATA.elevation;
  const fx = Math.min(
    Math.max(((x - g.x_min) / (g.x_max - g.x_min)) * (g.nx - 1), 0),
    g.nx - 1.001,
  );
  const fz = Math.min(
    Math.max(((z - g.z_min) / (g.z_max - g.z_min)) * (g.ny - 1), 0),
    g.ny - 1.001,
  );
  const ix = Math.floor(fx);
  const iz = Math.floor(fz);
  const tx = fx - ix;
  const tz = fz - iz;
  const v = g.values_m;
  const a = v[iz][ix] * (1 - tx) + v[iz][ix + 1] * tx;
  const b = v[iz + 1][ix] * (1 - tx) + v[iz + 1][ix + 1] * tx;
  return a * (1 - tz) + b * tz - HARTFORD_DATA.y0;
}

export function hartfordInBounds(x: number, z: number): boolean {
  return x >= CLIP[0] && z >= CLIP[1] && x <= CLIP[2] && z <= CLIP[3];
}

// Building collision AABBs [minX, minZ, maxX, maxZ] from real
// footprints (axis-aligned approximation of the footprint).
// Inset 12% (min 0.6 m): an axis-aligned box around a rotated
// footprint otherwise swallows the street beside it.
const buildingBoxes = (
  HARTFORD_DATA.buildingBoxes as unknown as number[][]
).map((b) => {
  const ix = Math.max(0.6, (b[2] - b[0]) * 0.12);
  const iz = Math.max(0.6, (b[3] - b[1]) * 0.12);
  return [b[0] + ix, b[1] + iz, b[2] - ix, b[3] - iz] as [
    number,
    number,
    number,
    number,
  ];
});

// Parked cars (scene leap, 2026-12-29): deterministic curb
// parking along real OSM streets (primary..residential, no
// bridges/motorways), seeded occupancy, skipped inside
// building footprints. Rendered body+wheels by distance in
// hartfordStaticInstances; collision boxes merged below so
// they are solid.
export interface HartfordParkedCar {
  x: number;
  z: number;
  heading: number;
  model: string;
  paint: [number, number, number];
  wheel: number;
}

const PARKED_MODELS = ["car-sedan.glb", "car-hatch.glb", "car-coupe.glb"];

function computeParkedCars(): HartfordParkedCar[] {
  const out: HartfordParkedCar[] = [];
  const hash = (a: number, b: number): number =>
    Math.abs(Math.sin(a * 127.1 + b * 311.7) * 43758.5453) % 1;
  const inBuilding = (x: number, z: number): boolean =>
    buildingBoxes.some(
      (b) => x > b[0] - 1.5 && x < b[2] + 1.5 && z > b[1] - 1.5 && z < b[3] + 1.5,
    );
  for (const road of ROADS) {
    if (
      road.bridge ||
      !["primary", "secondary", "tertiary", "residential"].includes(road.c)
    ) {
      continue;
    }
    const half = Math.max(road.w, 5) / 2;
    let dist = 0;
    for (let i = 0; i < road.p.length - 1; i++) {
      const [x0, z0] = road.p[i];
      const [x1, z1] = road.p[i + 1];
      const dx = x1 - x0;
      const dz = z1 - z0;
      const ln = Math.hypot(dx, dz);
      if (ln < 1) continue;
      const ux = -dz / ln;
      const uz = dx / ln;
      let d = Math.ceil(dist / 13) * 13;
      while (d < dist + ln) {
        const t = (d - dist) / ln;
        const mx = x0 + dx * t;
        const mz = z0 + dz * t;
        const h = hash(mx * 0.37, mz * 0.53);
        if (h < 0.34) {
          const side = h < 0.17 ? 1 : -1;
          const px = mx + ux * (half - 1.15) * side;
          const pz = mz + uz * (half - 1.15) * side;
          if (hartfordInBounds(px, pz) && !inBuilding(px, pz)) {
            const heading =
              Math.atan2(dx, dz) + (side > 0 ? 0 : Math.PI);
            out.push({
              x: px,
              z: pz,
              heading,
              model: PARKED_MODELS[Math.floor(h * 29.7) % 3],
              paint: PAINTS[Math.floor(h * 41.3) % (PAINTS.length - 1)].rgb,
              wheel: Math.floor(h * 17.9) % 3,
            });
          }
        }
        d += 13;
      }
      dist += ln;
    }
  }
  return out;
}

export const HARTFORD_PARKED_CARS: HartfordParkedCar[] = computeParkedCars();

// Streetlamps (visual overhaul, 2026-12-30): the Hartford rig
// previously had NO streetlight or sign lights at all — only
// headlights, underglow and landmark flood pools, so downtown
// read black between landmarks. Lamp positions are not in the
// OSM data, so they are derived deterministically from the
// real road network: every ~38 m along primary/secondary/
// trunk roads (bridges excluded — deck height is not terrain
// height), alternating sides at the curb, deduped on a 14 m
// grid so overlapping ways/intersections don't double-lamp,
// skipped inside building footprints. Heading points the arm
// over the road centre, mirroring the fictional city's lamps.
export interface HartfordLamp {
  x: number;
  z: number;
  heading: number;
}

function computeStreetlamps(): HartfordLamp[] {
  const out: HartfordLamp[] = [];
  const seen = new Set<string>();
  const inBuilding = (x: number, z: number): boolean =>
    buildingBoxes.some(
      (b) => x > b[0] - 0.5 && x < b[2] + 0.5 && z > b[1] - 0.5 && z < b[3] + 0.5,
    );
  for (const road of ROADS) {
    if (
      road.bridge ||
      !["primary", "secondary", "trunk"].includes(road.c)
    ) {
      continue;
    }
    const half = Math.max(road.w, 5) / 2;
    let dist = 0;
    let k = 0;
    for (let i = 0; i < road.p.length - 1; i++) {
      const [x0, z0] = road.p[i];
      const [x1, z1] = road.p[i + 1];
      const dx = x1 - x0;
      const dz = z1 - z0;
      const ln = Math.hypot(dx, dz);
      if (ln < 1) continue;
      const ux = -dz / ln;
      const uz = dx / ln;
      let d = Math.ceil(dist / 38) * 38;
      while (d < dist + ln) {
        const t = (d - dist) / ln;
        const side = k++ % 2 === 0 ? 1 : -1;
        const cx = x0 + dx * t;
        const cz = z0 + dz * t;
        const px = cx + ux * (half + 1.1) * side;
        const pz = cz + uz * (half + 1.1) * side;
        const key = Math.round(px / 14) + "," + Math.round(pz / 14);
        if (
          !seen.has(key) &&
          hartfordInBounds(px, pz) &&
          !inBuilding(px, pz)
        ) {
          seen.add(key);
          out.push({
            x: px,
            z: pz,
            heading: Math.atan2(cx - px, cz - pz),
          });
        }
        d += 38;
      }
      dist += ln;
    }
  }
  return out;
}

export const HARTFORD_STREETLAMPS: HartfordLamp[] = computeStreetlamps();

// Commercial frontage for shop/sign pools: building footprints
// carry no type in the data, so a deterministic hash share of
// real building centres stands in for lit commercial ground
// floors. Pool anchors are pulled toward the nearest real
// road at re-sort time so the wash lands on the street.
export const HARTFORD_COMMERCIAL_FRONTAGE: { x: number; z: number }[] =
  buildingBoxes
    .map((b) => ({ x: (b[0] + b[2]) / 2, z: (b[1] + b[3]) / 2 }))
    .filter((c) => poolHash(c.x, c.z) < 0.4);

const boxIndex = new BoxIndex([
  ...buildingBoxes,
  ...HARTFORD_PARKED_CARS.map((p) => {
    const hx = Math.abs(Math.sin(p.heading)) * 2.3 + Math.abs(Math.cos(p.heading)) * 1.05;
    const hz = Math.abs(Math.cos(p.heading)) * 2.3 + Math.abs(Math.sin(p.heading)) * 1.05;
    return [p.x - hx, p.z - hz, p.x + hx, p.z + hz] as [
      number,
      number,
      number,
      number,
    ];
  }),
]);

/** Nearest drivable road point + heading (spawn / reset / HUD). */
export function nearestHartfordRoad(
  x: number,
  z: number,
): { x: number; z: number; heading: number; name: string | null; dist: number } {
  let best = { x, z, heading: 0, name: null as string | null, dist: Infinity };
  for (const road of ROADS) {
    const pts = road.p;
    for (let i = 0; i < pts.length - 1; i++) {
      const [x0, z0] = pts[i];
      const [x1, z1] = pts[i + 1];
      const dx = x1 - x0;
      const dz = z1 - z0;
      const lenSq = dx * dx + dz * dz;
      if (lenSq < 0.25) continue;
      const t = Math.min(
        1,
        Math.max(0, ((x - x0) * dx + (z - z0) * dz) / lenSq),
      );
      const px = x0 + dx * t;
      const pz = z0 + dz * t;
      const dist = Math.hypot(x - px, z - pz);
      if (dist < best.dist) {
        best = {
          x: px,
          z: pz,
          heading: Math.atan2(dx, dz),
          name: road.n,
          dist,
        };
      }
    }
  }
  return best;
}

export function nearestHartfordLandmark(
  x: number,
  z: number,
): { landmark: HartfordLandmark; dist: number } | null {
  let best: HartfordLandmark | null = null;
  let bestDist = Infinity;
  for (const lm of HARTFORD_LANDMARKS) {
    const d = Math.hypot(lm.x - x, lm.z - z);
    if (d < bestDist) {
      bestDist = d;
      best = lm;
    }
  }
  return best ? { landmark: best, dist: bestDist } : null;
}

// ------------------------------------------------------------------
// Physics props: RigidBody-shaped dynamic bodies (cones and
// barriers) stepped in TS. Gravity/friction/restitution come
// from the engine TS rigid API types; the daemon has no
// physics verb yet (labelled in-game, see header).
// ------------------------------------------------------------------

export interface HartfordProp {
  body: RigidBody;
  model: string;
  /** Visual tumble from angular velocity (radians). */
  rotX: number;
  rotZ: number;
  home: [number, number, number];
}

let nextPropId = 1;
function makeProp(
  model: string,
  x: number,
  z: number,
  mass: number,
  radius: number,
): HartfordProp {
  const y = hartfordGroundY(x, z) + radius;
  return {
    model,
    rotX: 0,
    rotZ: 0,
    home: [x, y, z],
    body: {
      id: nextPropId++,
      kind: "dynamic",
      position: { x, y, z },
      orientation: [0, 0, 0, 1],
      velocity: { x: 0, y: 0, z: 0 },
      angularVelocity: { x: 0, y: 0, z: 0 },
      mass,
      collider: {
        shape: { kind: "sphere", radius },
        friction: 0.65,
        restitution: 0.32,
      },
      linearDamping: 0.12,
      angularDamping: 0.4,
      canSleep: true,
      sleeping: true,
    },
  };
}

/** Prop placement: a cone slalom on Main St by the Old State
 * House and barriers by the Memorial Arch / Capitol Ave, so the
 * physics is findable from spawn. Positions snap to the nearest
 * real road point. */
function placeProps(): HartfordProp[] {
  const props: HartfordProp[] = [];
  const spawn = nearestHartfordRoad(10, -10); // Old State House
  const [fx, fz] = [Math.sin(spawn.heading), Math.cos(spawn.heading)];
  const [rx, rz] = [Math.cos(spawn.heading), -Math.sin(spawn.heading)];
  for (let i = 0; i < 8; i++) {
    const along = 14 + i * 11;
    const side = i % 2 === 0 ? -2.6 : 2.6;
    props.push(
      makeProp(
        "cone.glb",
        spawn.x + fx * along + rx * side,
        spawn.z + fz * along + rz * side,
        2.5,
        0.42,
      ),
    );
  }
  for (const [lx, lz] of [
    [-546, 14], // Memorial Arch
    [-700, 185], // Capitol
    [457, 61], // Riverfront Plaza
  ] as [number, number][]) {
    const road = nearestHartfordRoad(lx, lz);
    const [bx, bz] = [Math.sin(road.heading), Math.cos(road.heading)];
    for (let i = -1; i <= 1; i++) {
      props.push(
        makeProp(
          "barrier.glb",
          road.x + bx * i * 7,
          road.z + bz * i * 7,
          18,
          0.85,
        ),
      );
    }
  }
  return props;
}

function stepProps(props: HartfordProp[], vehicle: Vehicle, dt: number): void {
  for (const prop of props) {
    const b = prop.body;
    const radius =
      b.collider.shape.kind === "sphere" ? b.collider.shape.radius : 0.5;
    // Car contact: sphere vs car centre, impulse along normal.
    const dx = b.position.x - vehicle.x;
    const dz = b.position.z - vehicle.z;
    const dist = Math.hypot(dx, dz);
    const reach = radius + 1.55;
    if (dist < reach && dist > 1e-6) {
      const nx = dx / dist;
      const nz = dz / dist;
      const carSpeed = vehicleSpeed(vehicle);
      const push = Math.max(2.2, carSpeed * 0.85);
      b.velocity.x = vehicle.vx * 0.72 + nx * push;
      b.velocity.z = vehicle.vz * 0.72 + nz * push;
      b.velocity.y = Math.max(b.velocity.y, Math.min(4.5, carSpeed * 0.16));
      b.angularVelocity.x = nz * push * 1.4;
      b.angularVelocity.z = -nx * push * 1.4;
      b.sleeping = false;
      b.position.x = vehicle.x + nx * reach;
      b.position.z = vehicle.z + nz * reach;
    }
    if (b.sleeping) continue;
    b.velocity.y += PHYSICS_GRAVITY.y * dt;
    const damp = Math.max(0, 1 - (b.linearDamping ?? 0) * dt);
    b.velocity.x *= damp;
    b.velocity.z *= damp;
    b.position.x += b.velocity.x * dt;
    b.position.y += b.velocity.y * dt;
    b.position.z += b.velocity.z * dt;
    prop.rotX += b.angularVelocity.x * dt;
    prop.rotZ += b.angularVelocity.z * dt;
    const ground = hartfordGroundY(b.position.x, b.position.z) + radius;
    if (b.position.y <= ground) {
      b.position.y = ground;
      if (b.velocity.y < -1.2) {
        b.velocity.y = -b.velocity.y * b.collider.restitution;
      } else {
        b.velocity.y = 0;
      }
      const friction = Math.max(0, 1 - b.collider.friction * 3.2 * dt);
      b.velocity.x *= friction;
      b.velocity.z *= friction;
      b.angularVelocity.x *= friction;
      b.angularVelocity.z *= friction;
      if (
        Math.hypot(b.velocity.x, b.velocity.z) < 0.25 &&
        b.velocity.y === 0
      ) {
        b.velocity.x = 0;
        b.velocity.z = 0;
        b.sleeping = true;
      }
    }
    // Building AABB push-out (props do not enter buildings).
    for (const [minX, minZ, maxX, maxZ] of boxIndex.near(
      b.position.x,
      b.position.z,
    )) {
      const nearX = Math.min(Math.max(b.position.x, minX), maxX);
      const nearZ = Math.min(Math.max(b.position.z, minZ), maxZ);
      const ox = b.position.x - nearX;
      const oz = b.position.z - nearZ;
      const od = Math.hypot(ox, oz);
      if (od > 1e-6 && od < radius) {
        b.position.x = nearX + (ox / od) * radius;
        b.position.z = nearZ + (oz / od) * radius;
      }
    }
  }
}

// ------------------------------------------------------------------
// Hartford state
// ------------------------------------------------------------------

export interface HartfordState {
  vehicle: Vehicle;
  spec: VehicleSpec;
  car: CarDef;
  setup: CarSetup;
  streaming: StreamingWorld;
  residentKey: string;
  /** Per-cell LOD choice ("cx,cz" -> 0|1) for hysteresis. */
  lodByCell: Record<string, 0 | 1>;
  props: HartfordProp[];
  accumulator: number;
  time: number;
  visited: string[];
  /** County layer (1.5.0): lane-graph traffic/peds, wanted,
   * damage, active courier contract, pursuers. */
  county: CountySim;
  wanted: Wanted;
  damage: VehicleDamage;
  contract: CourierContract | null;
  contractElapsed: number;
  contractSeed: number;
  pursuers: { x: number; z: number; heading: number; speed: number; role: PursuerRole }[];
  offenceCooldown: number;
  /** 1.6.0: current interior (parked inside), contract damage
   * baseline for fragile cargo, live roadblock plan. */
  interior: CountyInterior | null;
  contractDamageStart: number;
  roadblock: RoadblockPlan;
  spikeCooldown: number;
  lastPlace: string | null;
  lastCountyCell: string;
}

export function createHartford(career: Career): HartfordState {
  const car = carById(career.currentCar);
  const setup = setupFor(career, career.currentCar);
  const spec = applyUpgrades(car, setup);
  // Spawn on Main Street by the Old State House, facing along
  // the real road.
  const spawn = nearestHartfordRoad(10, -10);
  const vehicle = newVehicle(spawn.x, spawn.z, spawn.heading, spec);
  vehicle.y = hartfordGroundY(spawn.x, spawn.z) + 0.42;
  vehicle.prevGroundY = hartfordGroundY(spawn.x, spawn.z);
  const streaming = new StreamingWorld({
    cellSize: HARTFORD_CELL_SIZE,
    budgetBytes: 26 * 1024 * 1024,
    maxResidentCells: 44,
    loadRadius: 700,
    unloadRadius: 850,
    prefetchTime: 2.5,
    prefetchRadius: 760,
    maxConcurrentLoads: 6,
    maxLoadsPerUpdate: 6,
    maxUnloadsPerUpdate: 8,
    // Cells are bundled GLBs the daemon loads on demand; the
    // policy (budget/priority/hysteresis) is the engine's, the
    // residency bookkeeping completes immediately.
    autoComplete: true,
    lodDistances: [300, 600],
    lodHysteresis: 0.12,
  });
  for (const cell of CELLS) {
    streaming.register({
      coord: { x: cell.cx, z: cell.cz },
      // Charged at the LOD0/LOD1 mean: far cells resident as
      // LOD1, near cells upgrade to LOD0 in place.
      bytes: Math.round((cell.bytes + cell.lod1Bytes) / 2),
      itemCount: 1,
    });
  }
  const state: HartfordState = {
    vehicle,
    spec,
    car,
    setup,
    streaming,
    residentKey: "",
    lodByCell: {},
    props: placeProps(),
    accumulator: 0,
    time: 0,
    visited: [],
    county: newCountySim(),
    wanted: newWanted(),
    damage: deserializeDamage(damageForCar(career, career.currentCar)),
    contract: null,
    contractElapsed: 0,
    contractSeed: 1,
    pursuers: [],
    offenceCooldown: 0,
    interior: null,
    contractDamageStart: 0,
    roadblock: { cars: [], spikes: false, spikeAt: null },
    spikeCooldown: 0,
    lastPlace: null,
    lastCountyCell: "",
  };
  // Prime residency: autoComplete finishes loads on the next
  // update tick, so run a few ticks before first render.
  for (let i = 0; i < 4; i++) updateStreaming(state);
  return state;
}

function updateStreaming(state: HartfordState): boolean {
  const v = state.vehicle;
  const update = state.streaming.update(
    { x: v.x, y: v.y, z: v.z },
    { x: v.vx, y: 0, z: v.vz },
  );
  // Resident set + per-cell LOD choice: crossing the 380 m
  // boundary (with hysteresis) changes the key, so the static
  // scene rebuilds with the other twin.
  const parts: string[] = [];
  for (const c of update.resident) {
    const cellKey = c.x + "," + c.z;
    const dist = Math.hypot(
      (c.x + 0.5) * HARTFORD_CELL_SIZE - v.x,
      (c.z + 0.5) * HARTFORD_CELL_SIZE - v.z,
    );
    const lod = hartfordCellLod(dist, state.lodByCell[cellKey]);
    state.lodByCell[cellKey] = lod;
    parts.push(cellKey + ":L" + lod);
  }
  const key = parts.sort().join(";");
  const changed = key !== state.residentKey;
  state.residentKey = key;
  return changed;
}

export function stepHartford(
  state: HartfordState,
  input: VehicleInput,
  dt: number,
  horn = false,
): {
  impact: number;
  streamingChanged: boolean;
  landmark: string | null;
  landmarkRep: number;
  interior: CountyInterior | null;
  notice: string | null;
  contractReward: { reward: number; rep: number; to: string } | null;
  busted: boolean;
  escaped: boolean;
} {
  const out = {
    impact: 0,
    streamingChanged: false,
    landmark: null as string | null,
    landmarkRep: 0,
    interior: null as CountyInterior | null,
    notice: null as string | null,
    contractReward: null as { reward: number; rep: number; to: string } | null,
    busted: false,
    escaped: false,
  };
  state.accumulator = Math.min(state.accumulator + dt, 0.12);
  state.time += dt;
  while (state.accumulator >= VEHICLE_FIXED_DT) {
    state.accumulator -= VEHICLE_FIXED_DT;
    stepVehicle(
      state.vehicle,
      state.spec,
      input,
      hartfordGroundY,
      VEHICLE_FIXED_DT,
    );
    const hit = collideVehicleAabbs(
      state.vehicle,
      state.spec,
      boxIndex.near(state.vehicle.x, state.vehicle.z),
    );
    out.impact = Math.max(out.impact, hit.strength);
    stepProps(state.props, state.vehicle, VEHICLE_FIXED_DT);
  }
  out.streamingChanged = updateStreaming(state);
  const near = nearestHartfordLandmark(state.vehicle.x, state.vehicle.z);
  if (near && near.dist < 42 && !state.visited.includes(near.landmark.n)) {
    state.visited.push(near.landmark.n);
    out.landmark = near.landmark.n;
    out.landmarkRep = landmarkRepReward(near.landmark.k);
  }
  const inside = interiorAt(state.vehicle.x, state.vehicle.z, vehicleSpeed(state.vehicle));
  if (inside && state.interior?.id !== inside.id) {
    out.interior = inside;
    out.notice = `${inside.name} — ${inside.services.join(" · ")} (F = use interior)`;
  }
  state.interior = inside;
  stepCountyLayer(state, dt, out, horn);
  const cell =
    Math.floor(state.vehicle.x / 1024) + "," + Math.floor(state.vehicle.z / 1024);
  if (cell !== state.lastCountyCell) {
    state.lastCountyCell = cell;
    out.streamingChanged = true;
  }
  return out;
}

/** County sim step: traffic/peds/signals, wanted offences from
 * speed/impacts/near-misses, pursuers, damage derate, courier
 * contract progress, place visits. Ground outside the downtown
 * clip is the flat datum (labelled in HUD). */
function stepCountyLayer(
  state: HartfordState,
  dt: number,
  out: {

    impact: number;
    notice: string | null;
    contractReward: { reward: number; rep: number; to: string } | null;
    busted: boolean;
    escaped: boolean;
  },
  horn = false,
): void {
  const v = state.vehicle;
  const speed = vehicleSpeed(v);
  const graph = laneGraph();
  const events = stepCountySim(
    state.county,
    graph,
    { x: v.x, z: v.z, speed, heading: v.heading, horn },
    dt,
  );
  state.offenceCooldown = Math.max(0, state.offenceCooldown - dt);
  if (out.impact > 5) {
    applyImpact(
      state.damage,
      out.impact,
      v.heading,
      Math.atan2(v.vx, v.vz),
    );
    if (state.offenceCooldown <= 0) {
      addOffence(state.wanted, out.impact > 11 ? "collision" : "property");
      state.offenceCooldown = 4;
      out.notice = `Damage ${Math.round(damageTotal(state.damage) * 100)}% · repair ${repairCost(state.damage)}cr at garage (G)`;
    }
  }
  if (events.pedNearMiss > 0 && state.offenceCooldown <= 0) {
    addOffence(state.wanted, "pedestrian-scare");
    state.offenceCooldown = 5;
    out.notice = "Pedestrian scare — wanted level rising";
  } else if (events.trafficNearMiss > 0 && state.offenceCooldown <= 0) {
    addOffence(state.wanted, "near-miss");
    state.offenceCooldown = 5;
  }
  // Speeding well over the county surface limit near traffic.
  if (speed > 24 && state.county.traffic.length > 0 && state.offenceCooldown <= 0) {
    addOffence(state.wanted, "speeding");
    state.offenceCooldown = 9;
  }
  // Damage derate: cap effective speed by scaling velocity when
  // far over the derated top speed (spec itself is career-owned).
  const derate = damageDerate(state.damage);
  const cap = 46 * derate.topSpeed;
  if (speed > cap && speed > 0) {
    const k = Math.max(cap / speed, 1 - dt * 0.7);
    v.vx *= k;
    v.vz *= k;
  }
  // Pursuers: spawn behind the player, chase with simple steering.
  const want = pursuerCount(state.wanted.level);
  while (state.pursuers.length < want) {
    const back = state.pursuers.length * 9 + 42;
    state.pursuers.push({
      x: v.x - Math.sin(v.heading) * back,
      z: v.z - Math.cos(v.heading) * back,
      heading: v.heading,
      speed: Math.max(8, speed),
      role: pursuerRole(state.wanted.level, state.pursuers.length),
    });
  }
  state.pursuers.length = Math.min(state.pursuers.length, want);
  state.roadblock = roadblockPlan(state.wanted.level, v);
  state.spikeCooldown = Math.max(0, state.spikeCooldown - dt);
  const spike = spikeHit(state.roadblock, v.x, v.z, speed);
  if (spike > 0 && state.spikeCooldown <= 0) {
    state.damage.front = Math.min(1, state.damage.front + spike);
    state.damage.left = Math.min(1, state.damage.left + spike * 0.5);
    state.damage.right = Math.min(1, state.damage.right + spike * 0.5);
    state.spikeCooldown = 6;
    out.notice = "Spike strip! Tyres shredded — repair at a garage";
  }
  let nearestPursuer = Infinity;
  state.pursuers.forEach((p, index) => {
    p.role = pursuerRole(state.wanted.level, index);
    const aim = pursuerTarget(p.role, { x: v.x, z: v.z, heading: v.heading, speed }, index);
    const dx = aim.x - p.x;
    const dz = aim.z - p.z;
    const dist = Math.hypot(dx, dz);
    const desiredHeading = Math.atan2(dx, dz);
    let diff = desiredHeading - p.heading;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    p.heading += Math.max(-1.9 * dt, Math.min(1.9 * dt, diff * 2.4 * dt * 3));
    const top = pursuerTopSpeed(state.wanted.level);
    const playerDist = Math.hypot(v.x - p.x, v.z - p.z);
    nearestPursuer = Math.min(nearestPursuer, playerDist);
    const holdRoadblock = p.role === "roadblock" && dist < 12;
    const target = holdRoadblock ? 0 : dist < 9 ? Math.min(top, speed + 1) : top;
    p.speed += Math.max(-16 * dt, Math.min(9 * dt, target - p.speed));
    p.x += Math.sin(p.heading) * p.speed * dt;
    p.z += Math.cos(p.heading) * p.speed * dt;
  });
  const wantedOut = stepWanted(state.wanted, dt, nearestPursuer, speed);
  if (wantedOut.escaped) {
    out.escaped = true;
    out.notice = "You lost them — wanted cleared";
  }
  if (wantedOut.busted) {
    out.busted = true;
    out.notice = "Busted — fine paid, car impounded to Main St";
    resetHartfordToRoad(state);
  }
  // Courier contract progress.
  if (state.contract) {
    state.contractElapsed += dt;
    const c = state.contract;
    if (Math.hypot(v.x - c.toX, v.z - c.toZ) < 90) {
      const done = completeContract(c, state.contractElapsed, {
        damageTaken: Math.max(0, damageTotal(state.damage) - state.contractDamageStart),
        wantedLevel: state.wanted.level,
      });
      out.contractReward = { reward: done.reward, rep: done.rep, to: c.to };
      out.notice = `Delivered to ${c.to} +${done.reward}cr${done.note ? " (" + done.note + ")" : ""}`;
      state.contract = null;
      state.contractElapsed = 0;
    }
  }
  const place = nearestCountyPlace(v.x, v.z);
  if (place && place.dist < 650 && state.lastPlace !== place.place.n) {
    if (state.lastPlace !== null) {
      out.notice = out.notice ?? `Entering ${place.place.n}`;
    }
    state.lastPlace = place.place.n;
  }
}

/** Offer / accept the next courier contract (C key in HUD). */
export function acceptCountyContract(state: HartfordState): string {
  if (state.contract) {
    const c = state.contract;
    const d = Math.hypot(state.vehicle.x - c.toX, state.vehicle.z - c.toZ);
    return `Contract: ${c.from} → ${c.to} · ${(d / 1000).toFixed(1)} km · ${c.reward}cr`;
  }
  const offers = courierContracts(
    state.vehicle.x,
    state.vehicle.z,
    state.contractSeed++,
  );
  if (offers.length === 0) return "No courier contracts nearby";
  state.contract = offers[0];
  state.contractElapsed = 0;
  state.contractDamageStart = damageTotal(state.damage);
  const c = state.contract;
  return `Contract (${c.kind ?? "standard"} tier ${c.tier ?? 1}): deliver to ${c.to} (${c.distanceKm} km) · ${c.reward}cr · par ${Math.round(c.parSeconds / 60)} min`;
}

export function countyHudLabel(state: HartfordState): string {
  const place = nearestCountyPlace(state.vehicle.x, state.vehicle.z);
  const stars = "★".repeat(state.wanted.level) + "☆".repeat(5 - state.wanted.level);
  const dmg = Math.round(damageTotal(state.damage) * 100);
  const contract = state.contract
    ? ` · → ${state.contract.to} ${(Math.hypot(state.vehicle.x - state.contract.toX, state.vehicle.z - state.contract.toZ) / 1000).toFixed(1)}km`
    : " · C = courier contract";
  return (
    `County: ${place ? place.place.n + " " + (place.dist / 1000).toFixed(1) + "km" : "—"}` +
    ` · wanted ${stars}` +
    (state.wanted.bust > 0.02 ? ` bust ${Math.round(state.wanted.bust * 100)}%` : "") +
    ` · damage ${dmg}%` +
    ` · traffic ${state.county.traffic.length} peds ${state.county.pedestrians.length}` +
    (state.roadblock.cars.length ? " · ROADBLOCK ahead" + (state.roadblock.spikes ? " + spikes" : "") : "") +
    (state.interior ? ` · inside ${state.interior.name} (F)` : (() => {
      const near = nearestInterior(state.vehicle.x, state.vehicle.z);
      return near && near.dist < 900 ? ` · ${near.interior.name} ${Math.round(near.dist)}m` : "";
    })()) +
    contract
  );
}

/** Use the current interior's primary service (F key): garage/
 * parts repair (discounted), diner/safehouse/board cooldown or
 * contract board. Returns cash cost for the app to deduct. */
export function useCurrentInterior(
  state: HartfordState,
  cash: number,
): { message: string; cost: number; repaired: boolean; interiorId: string | null } {
  const it = state.interior;
  if (!it) return { message: "Park inside a marked interior first (green arch)", cost: 0, repaired: false, interiorId: null };
  const service = it.services.includes("repair") && repairCost(state.damage) > 0
    ? "repair"
    : it.services.includes("cooldown") && state.wanted.level > 0
      ? "cooldown"
      : it.services[0];
  const result = useInteriorService(it, service, { cash, damage: state.damage, wanted: state.wanted });
  if (result.ok && result.repair) {
    state.damage.front = 0; state.damage.rear = 0;
    state.damage.left = 0; state.damage.right = 0;
  }
  if (result.ok && result.heatDelta !== 0) applyHeatDelta(state.wanted, result.heatDelta);
  return { message: result.message, cost: result.ok ? result.cost : 0, repaired: result.ok && result.repair, interiorId: it.id };
}

/** County dynamic instances: traffic cars, pedestrians,
 * pursuers, signal heads, and road ribbons outside downtown. */
export function hartfordCountyInstances(state: HartfordState): MeshInstance[] {
  const out: MeshInstance[] = [];
  const v = state.vehicle;
  void v;
  const groundY = (x: number, z: number): number => hartfordGroundY(x, z);
  for (const a of state.county.traffic) {
    const gy = groundY(a.x, a.z);
    out.push({
      model: modelPath(a.model),
      pos: [a.x, gy, a.z],
      rotY: a.heading,
      paint: a.paint,
      castShadow: false,
    });
    pushWheels(out, a.x, gy, a.z, a.heading, 1, 2);
  }
  for (const ped of state.county.pedestrians) {
    const bob = Math.abs(Math.sin(ped.phase)) * 0.06;
    out.push({
      model: modelPath("ped.glb"),
      pos: [ped.x, groundY(ped.x, ped.z) + bob, ped.z],
      rotY: ped.heading,
      paint: ped.fleeing ? [0.85, 0.4, 0.2] : [0.35, 0.42, 0.55],
      castShadow: false,
    });
  }
  for (const p of state.pursuers) {
    const gy = groundY(p.x, p.z);
    out.push({
      model: modelPath("car-sedan.glb"),
      pos: [p.x, gy, p.z],
      rotY: p.heading,
      paint: p.role === "pit" ? [0.16, 0.08, 0.2] : [0.08, 0.09, 0.14],
      neon: [0.25, 0.45, 1.0],
      castShadow: false,
    });
    pushWheels(out, p.x, gy, p.z, p.heading, 0, 1);
  }
  for (const car of state.roadblock.cars) {
    const gy = groundY(car.x, car.z);
    out.push({
      model: modelPath("car-sedan.glb"),
      pos: [car.x, gy, car.z],
      rotY: car.heading,
      paint: [0.1, 0.1, 0.16],
      neon: [1.0, 0.3, 0.25],
      castShadow: false,
    });
    pushWheels(out, car.x, gy, car.z, car.heading, 2, 1);
  }
  const nearInterior = nearestInterior(state.vehicle.x, state.vehicle.z);
  if (nearInterior && nearInterior.dist < 700) {
    const it = nearInterior.interior;
    out.push({
      model: modelPath("arch.glb"),
      pos: [it.x, groundY(it.x, it.z), it.z],
      rotY: 0,
      neon: [0.2, 0.95, 0.55],
      castShadow: false,
    });
  }
  return out;
}

/** Reset to the nearest real road, aligned with it (R key). */
export function resetHartfordToRoad(state: HartfordState): void {
  const v = state.vehicle;
  const road = nearestHartfordRoad(v.x, v.z);
  v.x = road.x;
  v.z = road.z;
  // Keep the closer of the two road directions.
  const [fx, fz] = vehicleForward(v);
  const dot = fx * Math.sin(road.heading) + fz * Math.cos(road.heading);
  v.heading = dot >= 0 ? road.heading : road.heading + Math.PI;
  v.vx = 0;
  v.vz = 0;
  v.vy = 0;
  v.y = hartfordGroundY(v.x, v.z) + 0.42;
  v.prevGroundY = hartfordGroundY(v.x, v.z);
  v.grounded = true;
  updateStreaming(state);
}

/** Resident streaming cells as static-scene instances. Chunk
 * geometry is authored in world coordinates, so instances sit
 * at the origin; the daemon frustum-culls per model bounds. */
export function hartfordStaticInstances(state: HartfordState): MeshInstance[] {
  const resident = new Set(
    state.residentKey
      .split(";")
      .filter(Boolean)
      .map((part) => part.split(":")[0]),
  );
  const out: MeshInstance[] = [];
  // County road ribbons outside the detailed downtown clip,
  // rebuilt when the player crosses a 1 km county cell.
  for (const ribbon of countyRibbons(
    laneGraph(),
    state.vehicle.x,
    state.vehicle.z,
    1500,
  )) {
    out.push({
      model: modelPath("road.glb"),
      pos: [ribbon.x, hartfordGroundY(ribbon.x, ribbon.z) + 0.02, ribbon.z],
      rotY: ribbon.heading,
      scale3: [ribbon.width / 18, 1, ribbon.length / 76],
      castShadow: false,
    });
  }
  for (const cell of CELLS) {
    const cellKey = cell.cx + "," + cell.cz;
    if (!resident.has(cellKey)) continue;
    const lod = state.lodByCell[cellKey] ?? 0;
    out.push({
      model: modelPath(lod === 1 ? cell.lod1File : cell.file),
      pos: [0, 0, 0],
      castShadow: false,
    });
  }
  // Parked cars near the player (body + wheels, LOD by
  // distance; collision merged into boxIndex at module load).
  for (const p of HARTFORD_PARKED_CARS) {
    const dist = Math.hypot(p.x - state.vehicle.x, p.z - state.vehicle.z);
    if (dist > 150) continue;
    const lod = dist <= 42 ? 1 : 2;
    const gy = hartfordGroundY(p.x, p.z);
    out.push({
      model: modelPath(lodModelFile(p.model, lod as 1 | 2)),
      pos: [p.x, gy, p.z],
      rotY: p.heading,
      paint: p.paint,
      neon: [0, 0, 0],
      castShadow: dist <= 60,
    });
    if (dist <= 80) pushWheels(out, p.x, gy, p.z, p.heading, p.wheel, lod as 1 | 2);
  }
  return out;
}

/** Wheel instances for a body-only car (parked / county
 * traffic / pursuers -- scene leap: these used to float
 * wheel-less). Wheel centres match carInstances geometry. */
function pushWheels(
  out: MeshInstance[],
  x: number,
  groundY: number,
  z: number,
  heading: number,
  wheel: number,
  lod: 1 | 2,
): void {
  const fx = Math.sin(heading);
  const fz = Math.cos(heading);
  const rx = Math.cos(heading);
  const rz = -Math.sin(heading);
  for (const [along, side] of [
    [1.325, -0.82],
    [1.325, 0.82],
    [-1.325, -0.82],
    [-1.325, 0.82],
  ] as const) {
    out.push({
      model: modelPath(lodModelFile(`wheel-${wheel % 3}.glb`, lod)),
      pos: [x + fx * along + rx * side, groundY + 0.34, z + fz * along + rz * side],
      rotY: heading,
      paint: [0.75, 0.78, 0.82],
      castShadow: false,
    });
  }
}

export function hartfordPropInstances(state: HartfordState): MeshInstance[] {
  return state.props
    .filter(
      (p) =>
        Math.hypot(
          p.body.position.x - state.vehicle.x,
          p.body.position.z - state.vehicle.z,
        ) < 260,
    )
    .map((p) => ({
      model: modelPath(p.model),
      pos: [
        p.body.position.x,
        p.body.position.y -
          (p.body.collider.shape.kind === "sphere"
            ? p.body.collider.shape.radius
            : 0.5),
        p.body.position.z,
      ] as [number, number, number],
      rotX: p.rotX,
      rotZ: p.rotZ,
      castShadow: false,
    }));
}

export function hartfordStatsLabel(state: HartfordState): string {
  const s = state.streaming.stats();
  const lod0 = Object.values(state.lodByCell).filter((l) => l === 0).length;
  const lod1 = Object.values(state.lodByCell).filter((l) => l === 1).length;
  return (
    `Streaming: ${s.residentCells}/${s.registeredCells} cells resident ` +
    `(LOD0 ${lod0} · LOD1 ${lod1}) · ` +
    `${(s.residentBytes / 1048576).toFixed(1)} MiB · ` +
    `loads ${s.loadsCompleted} · evictions ${s.evictions}`
  );
}

/** Ground probe via the engine rigid raycast (editor-style
 * debug readout; also proves the TS raycast path). */
export function hartfordGroundProbe(state: HartfordState): number {
  const v = state.vehicle;
  const hit = raycastBox(
    { x: v.x, y: v.y + 30, z: v.z },
    { x: 0, y: -1, z: 0 },
    { x: v.x, y: hartfordGroundY(v.x, v.z) - 0.5, z: v.z },
    { x: 1, y: 0.5, z: 1 },
    60,
  );
  return hit ? v.y + 30 - hit.distance : hartfordGroundY(v.x, v.z);
}

const FLOODLIT_LANDMARKS = new Set([
  "Connecticut State Capitol",
  "Travelers Tower",
  "Soldiers and Sailors Memorial Arch",
  "Old State House",
  "PeoplesBank Arena",
  "Colt Armory",
]);

/** Nearest-lamp/frontage cache, re-sorted only after the car
 * moves >24 m (same discipline as the city rig's cache). */
const hartfordLightCache: {
  tier: number;
  x: number;
  z: number;
  lamps: HartfordLamp[];
  shops: { x: number; z: number; px: number; pz: number }[];
} = { tier: -1, x: 0, z: 0, lamps: [], shops: [] };

/** Night rig for Hartford (visual overhaul 2026-12-30): moon
 * + headlights + nearest derived streetlight spots (tier
 * 4/7/10, shadow flags per shadowSpotPlan) + commercial
 * shop/sign pools (3/6/8, warm/neon mix) + landmark flood
 * pools + underglow in the garage neon colour + taillight
 * pool. Spots are ordered headlights first, then nearest
 * lamps, so the first 8 carry the volumetric/planar passes.
 * The app wraps this in applyRealismLights (tier/adaptive,
 * clearcoat, height fog, exposure, bloom, shutter). */
export function hartfordLights(
  state: HartfordState,
  time: number,
  quality = 1,
): SceneLights {
  const vehicle = state.vehicle;
  const tier = qualityTier(quality);
  const lampSpotCount = tier >= 2 ? 10 : tier === 1 ? 7 : 4;
  const shopPoolCount = tier >= 2 ? 8 : tier === 1 ? 6 : 3;
  const cache = hartfordLightCache;
  const fresh =
    cache.tier === tier &&
    Math.hypot(vehicle.x - cache.x, vehicle.z - cache.z) <= 24;
  if (!fresh) {
    cache.tier = tier;
    cache.x = vehicle.x;
    cache.z = vehicle.z;
    const byDist = (
      a: { x: number; z: number },
      b: { x: number; z: number },
    ): number =>
      Math.hypot(a.x - vehicle.x, a.z - vehicle.z) -
      Math.hypot(b.x - vehicle.x, b.z - vehicle.z);
    cache.lamps = [...HARTFORD_STREETLAMPS]
      .sort(byDist)
      .slice(0, lampSpotCount);
    cache.shops = [...HARTFORD_COMMERCIAL_FRONTAGE]
      .sort(byDist)
      .slice(0, shopPoolCount)
      .map((c) => {
        // Anchor pulled 65% of the way to the nearest real
        // road point: storefront spill on the street, not a
        // glow from inside the footprint.
        const road = nearestHartfordRoad(c.x, c.z);
        return {
          x: c.x,
          z: c.z,
          px: c.x + (road.x - c.x) * 0.65,
          pz: c.z + (road.z - c.z) * 0.65,
        };
      });
  }
  const [fx, fz] = vehicleForward(vehicle);
  const [rx, rz] = [Math.cos(vehicle.heading), -Math.sin(vehicle.heading)];
  const plan = shadowSpotPlan(tier);
  const headlight = (side: number, shadow: boolean) => ({
    pos: [
      vehicle.x + fx * 2.1 + rx * side,
      vehicle.y + 0.35,
      vehicle.z + fz * 2.1 + rz * side,
    ] as [number, number, number],
    dir: [fx, -0.14, fz] as [number, number, number],
    color: [1.0, 0.95, 0.85] as [number, number, number],
    intensity: 150,
    range: 78,
    inner: 17,
    outer: 32,
    shadow,
  });
  const lampSpots = cache.lamps.map((lamp, i) => ({
    pos: [lamp.x, hartfordGroundY(lamp.x, lamp.z) + 6.3, lamp.z] as [
      number,
      number,
      number,
    ],
    dir: [
      Math.sin(lamp.heading) * 0.35,
      -1,
      Math.cos(lamp.heading) * 0.35,
    ] as [number, number, number],
    color: [1.0, 0.72, 0.42] as [number, number, number],
    intensity: 95,
    range: 46,
    inner: 38,
    outer: 62,
    shadow: i < plan.streetlights,
  }));
  const pools = HARTFORD_LANDMARKS.filter(
    (lm) =>
      FLOODLIT_LANDMARKS.has(lm.n) &&
      Math.hypot(lm.x - vehicle.x, lm.z - vehicle.z) < 320,
  )
    .slice(0, 4)
    .map((lm) => ({
      pos: [lm.x, hartfordGroundY(lm.x, lm.z) + 15, lm.z] as [
        number,
        number,
        number,
      ],
      color: [1.0, 0.78, 0.35] as [number, number, number],
      intensity: 70,
      range: 60,
    }));
  // Commercial pools: hash split between warm shop spill and
  // saturated sign neon, explicit 14-20 m ranges.
  const shopPools = cache.shops.map((shop) => {
    const h = poolHash(shop.x * 1.9, shop.z * 2.7);
    const neon = h >= 0.5;
    return {
      pos: [
        shop.px,
        hartfordGroundY(shop.px, shop.pz) + (neon ? 5.5 : 2.6),
        shop.pz,
      ] as [number, number, number],
      color: neon
        ? SIGN_NEON_COLORS[
            Math.floor(h * 16) % SIGN_NEON_COLORS.length
          ]
        : ([1.0, 0.68 + h * 0.28, 0.38 + h * 0.32] as [
            number,
            number,
            number,
          ]),
      intensity: neon ? 45 + h * 25 : 26 + h * 14,
      range: 14 + h * 6,
    };
  });
  const underglow = underglowPoint(vehicle, state.setup.neon);
  return {
    sun: {
      dir: [0.35, 0.8, 0.45],
      color: [0.45, 0.55, 0.85],
      intensity: 0.55,
      shadow: true,
    },
    ambient: {
      sky: [0.18, 0.22, 0.36],
      ground: [0.1, 0.09, 0.13],
      intensity: 1.0,
    },
    points: [
      ...shopPools,
      ...pools,
      ...(underglow ? [underglow] : []),
      taillightPoint(vehicle),
    ],
    spots: [
      headlight(-0.62, plan.headlights >= 1),
      headlight(0.62, plan.headlights >= 2),
      ...lampSpots,
    ],
    shadowCenter: [vehicle.x, vehicle.y - 0.42, vehicle.z],
    shadowRadius: 60,
    // Exposure intentionally unset: applyRealismLights owns
    // the shared 1.3 so both rigs grade identically.
    fog: { color: [0.055, 0.06, 0.11], density: 0.0032 },
    wetness: quality > 0 ? 0.92 : 0,
    bloom: quality > 0 ? 0.7 : 0,
    time,
  };
}

/** Minimap projection over the Hartford clip rect. */
export function hartfordMinimapPoint(
  x: number,
  z: number,
  size: number,
): { left: number; top: number } {
  const fx = (x - CLIP[0]) / (CLIP[2] - CLIP[0]);
  const fz = (z - CLIP[1]) / (CLIP[3] - CLIP[1]);
  return {
    left: Math.max(0, Math.min(1, fx)) * size,
    top: Math.max(0, Math.min(1, fz)) * size,
  };
}
