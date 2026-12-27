// SevynOS sync of engine ts/world.ts additions (v0.15.0
// world protocol). The pinned engine TS copy
// (@sevynos/game-engine, fetched per game-engine-pin.txt)
// does not carry these yet — v0.14 pin — so the surface
// lives here, shared by Underground + Hero, until the
// v0.15 pin lands and this folds back into engine.ts.
// Daemon pre-v0.15 ignores "world"; worldLabel() says so.
import {
  frameJson,
  type Camera3d,
  type MeshInstance,
  type Quad,
  type SceneLights,
  type StaticSceneUpload,
} from "@sevynos/game-engine";

export interface WorldTerrain {
  seed?: number;
  size?: number;
  amplitude?: number;
  center?: [number, number];
  chunks?: number;
}
export interface WorldWater {
  level?: number;
  size?: number;
  center?: [number, number];
  waves?: number;
}
export interface WorldSky {
  timeHours?: number;
  latitude?: number;
  dayOfYear?: number;
  driveLights?: boolean;
}
export interface WorldVegetation {
  density?: number;
  seed?: number;
  maxInstances?: number;
  windSpeed?: number;
}
export interface WorldCrowd {
  pedestrians?: number;
  vehicles?: number;
  seed?: number;
  area?: number;
  center?: [number, number];
}
export interface WorldActor {
  kind: "character" | "ragdoll" | "cloth";
  pos: [number, number, number];
  rotY?: number;
  color?: [number, number, number];
  blend?: number;
  impulse?: [number, number, number];
  simSeconds?: number;
  width?: number;
  height?: number;
  wind?: [number, number, number];
}
export interface WorldStreaming {
  cellSize?: number;
  hlod?: boolean;
  virtualGeometry?: boolean;
  virtualTexture?: boolean;
  gpuVirtual?: boolean;
  textureBudgetMb?: number;
}
export interface WorldRequest {
  v?: 1;
  tier?: 0 | 1 | 2;
  time?: number;
  terrain?: WorldTerrain;
  water?: WorldWater;
  sky?: WorldSky;
  vegetation?: WorldVegetation;
  crowd?: WorldCrowd;
  actors?: WorldActor[];
  streaming?: WorldStreaming;
}

/** Tier tables mirroring the Rust knobs (terrain/water-sky/
 * vegetation/crowd-traffic/streaming for_tier). Tested against
 * the same numbers the daemon enforces. */
export interface WorldQuality {
  tier: 0 | 1 | 2;
  terrainResolution: number;
  terrainLodScale: number;
  waterGerstnerWaves: number;
  waterDetailWaves: number;
  vegetationDensityFactor: number;
  vegetationMaxInstances: number;
  crowdMaxPedestrians: number;
  crowdMaxVehicles: number;
  streamingTextureBudgetMb: number;
  hlodErrorThresholdPx: number;
}
export function worldQualityForTier(tier: number): WorldQuality {
  const t = (Math.max(0, Math.min(2, Math.round(tier))) || 0) as 0 | 1 | 2;
  const table: WorldQuality[] = [
    {
      tier: 0,
      terrainResolution: 33,
      terrainLodScale: 0.6,
      waterGerstnerWaves: 2,
      waterDetailWaves: 2,
      vegetationDensityFactor: 0.35,
      vegetationMaxInstances: 20000,
      crowdMaxPedestrians: 20,
      crowdMaxVehicles: 12,
      streamingTextureBudgetMb: 128,
      hlodErrorThresholdPx: 4,
    },
    {
      tier: 1,
      terrainResolution: 65,
      terrainLodScale: 1.0,
      waterGerstnerWaves: 4,
      waterDetailWaves: 4,
      vegetationDensityFactor: 0.65,
      vegetationMaxInstances: 60000,
      crowdMaxPedestrians: 68,
      crowdMaxVehicles: 36,
      streamingTextureBudgetMb: 384,
      hlodErrorThresholdPx: 2,
    },
    {
      tier: 2,
      terrainResolution: 129,
      terrainLodScale: 1.5,
      waterGerstnerWaves: 8,
      waterDetailWaves: 8,
      vegetationDensityFactor: 1.0,
      vegetationMaxInstances: 150000,
      crowdMaxPedestrians: 180,
      crowdMaxVehicles: 96,
      streamingTextureBudgetMb: 1024,
      hlodErrorThresholdPx: 1,
    },
  ];
  return table[t];
}

/** Underground preset: Hartford-county outskirts world around
 * the city meshes — terrain/water/sky/vegetation/crowd +
 * streaming knobs at the adaptive tier. */
export function undergroundWorld(opts: {
  tier: number;
  time: number;
  center?: [number, number];
  timeHours?: number;
  pedestrians?: number;
  vehicles?: number;
}): WorldRequest {
  const center = opts.center ?? [0, -80];
  return {
    v: 1,
    tier: worldQualityForTier(opts.tier).tier,
    time: opts.time,
    terrain: { seed: 7, size: 600, amplitude: 42, center, chunks: 2 },
    water: { level: 0, size: 600, center, waves: 4 },
    sky: {
      timeHours: opts.timeHours ?? 17.4,
      latitude: 41.76,
      dayOfYear: 200,
      driveLights: true,
    },
    vegetation: { density: 0.02, seed: 3, maxInstances: 800, windSpeed: 3 },
    crowd: {
      pedestrians: opts.pedestrians ?? 40,
      vehicles: opts.vehicles ?? 12,
      seed: 5,
      area: 140,
      center: [center[0], center[1] + 40],
    },
    streaming: {
      cellSize: 100,
      hlod: true,
      virtualGeometry: true,
      virtualTexture: true,
      gpuVirtual: true,
    },
  };
}

/** Hero preset: character + ragdoll + cloth actors on a small
 * terrain/sky stage. `blend`/`simSeconds` come from gameplay
 * (hit reaction, cape wind) — the daemon re-sims statelessly. */
export function heroWorld(opts: {
  tier: number;
  time: number;
  heroPos: [number, number, number];
  ragdollBlend?: number;
  ragdollImpulse?: [number, number, number];
  clothWind?: [number, number, number];
  timeHours?: number;
}): WorldRequest {
  const [x, y, z] = opts.heroPos;
  return {
    v: 1,
    tier: worldQualityForTier(opts.tier).tier,
    time: opts.time,
    terrain: { seed: 11, size: 240, amplitude: 16, center: [x, z - 40], chunks: 2 },
    sky: {
      timeHours: opts.timeHours ?? 16.5,
      latitude: 41.76,
      dayOfYear: 200,
      driveLights: true,
    },
    actors: [
      { kind: "character", pos: [x, y, z] },
      {
        kind: "ragdoll",
        pos: [x + 3, y, z - 2],
        blend: opts.ragdollBlend ?? 0.8,
        impulse: opts.ragdollImpulse ?? [60, 40, 0],
        simSeconds: 0.6,
      },
      {
        kind: "cloth",
        pos: [x - 3, y, z - 4],
        width: 1.2,
        height: 1.6,
        wind: opts.clothWind ?? [3, 0, 1],
        simSeconds: 0.8,
      },
    ],
    streaming: {
      cellSize: 60,
      hlod: true,
      virtualGeometry: true,
      virtualTexture: true,
      gpuVirtual: true,
    },
  };
}

/** frameJson + world. World requires a camera (daemon errors
 * otherwise, same as meshes). */
export function frameJsonWithWorld(
  quads: Quad[],
  width: number,
  height: number,
  meshes: MeshInstance[],
  camera: Camera3d,
  world: WorldRequest,
  lights?: SceneLights,
  staticScene?: StaticSceneUpload,
  useStatic?: string,
): string {
  if (!camera) throw new Error("frameJsonWithWorld: world requires a camera3d");
  const payload = JSON.parse(
    frameJson(quads, width, height, meshes, camera, lights, staticScene, useStatic),
  ) as Record<string, unknown>;
  // frameJson omits camera3d when there are no meshes; world
  // needs it regardless.
  if (!payload.camera3d) {
    const r3 = (v: number): number => Math.round(v * 1000) / 1000;
    payload.camera3d = {
      eye: camera.eye.map(r3),
      target: camera.target.map(r3),
      fov: Math.round(camera.fov * 10) / 10,
    };
    payload.meshes = meshes;
  }
  payload.world = world;
  return JSON.stringify(payload);
}

export interface WorldReplyStats {
  v: number;
  tier: number;
  terrainTris?: number;
  waterVerts?: number;
  vegetationInstances?: number;
  crowdPedestrians?: number;
  crowdVehicles?: number;
  actorsCharacter?: number;
  actorsRagdoll?: number;
  actorsCloth?: number;
  streamingCells?: number;
  streamingDegraded?: boolean;
  labels?: string[];
}

/** Honest surface label for the HUD/inspector. Three states,
 * never upgraded: daemon-rendered (stats in reply), requested
 * but ignored (old pin — knob-mirror fallback), or no daemon
 * at all (RN Views fallback, caller's existing label). */
export function worldLabel(
  reply:
    | {
        ok?: boolean;
        software?: boolean;
        world?: WorldReplyStats;
      }
    | null
    | undefined,
): string {
  if (!reply || reply.ok === false) return "world: RN fallback (no daemon frame)";
  const w = reply.world;
  if (!w)
    return "world requested, daemon ignored it (pre-v0.15 pin) — knob-mirror fallback";
  const parts: string[] = [];
  if (w.terrainTris) parts.push(`terrain ${w.terrainTris} tris`);
  if (w.waterVerts) parts.push("water");
  if (w.vegetationInstances) parts.push(`vegetation ${w.vegetationInstances}`);
  if (w.crowdPedestrians || w.crowdVehicles)
    parts.push(`crowd ${w.crowdPedestrians ?? 0}p/${w.crowdVehicles ?? 0}v`);
  const actors = (w.actorsCharacter ?? 0) + (w.actorsRagdoll ?? 0) + (w.actorsCloth ?? 0);
  if (actors) parts.push(`actors ${actors}`);
  const soft = reply.software ? ", software GL" : "";
  const degraded = w.streamingDegraded ? ", streaming degraded" : "";
  return `daemon world tier ${w.tier}: ${parts.join(" + ") || "empty"}${soft}${degraded}`;
}
