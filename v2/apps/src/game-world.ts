// SevynOS sync of engine world protocol (v0.15.0 world +
// v0.16.0 actor sync / streaming residency / cinematic
// tracks). Shared by Underground + Hero. Daemon pre-v0.15
// ignores "world"; pre-v0.16 ignores the v0.16 fields;
// worldLabel() reports only what the reply proves.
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
  /** v0.20 flat-city seating: seat at this world Y instead
   * of analytic terrain height (terrain-seated trees floated
   * over flat city roads, GF65 2026-12-27). Pre-v0.20 daemon
   * ignores it. */
  groundY?: number;
  center?: [number, number];
  size?: number;
}
export interface WorldCrowd {
  pedestrians?: number;
  vehicles?: number;
  /** Daemon vegetation on/off (default on). Underground
   * passes false: daemon trees are procedural solids with
   * no collision channel back to the JS sim, so the car
   * drove through them; collidable trees come from the
   * Hartford cook / city planters instead. */
  seed?: number;
  area?: number;
  center?: [number, number];
}
export interface WorldActor {
  /** Stable sync id (v0.16); absent = stateless actor. */
  id?: string;
  /** Monotonic per-actor sequence; stale updates rejected. */
  seq?: number;
  /** Velocity m/s for daemon dead-reckoning. */
  vel?: [number, number, number];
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
  /** Residency planning (v0.16). */
  focus?: [number, number];
  radius?: number;
  budgetMb?: number;
  cells?: WorldStreamCell[];
}
export interface WorldStreamCell {
  id: number;
  center: [number, number];
  bytes: number;
  tris?: number;
}
export interface WorldCinematic {
  t: number;
  prevT?: number;
  duration: number;
  blendIn?: number;
  blendOut?: number;
  camera?: Array<{
    t: number;
    pos: [number, number, number];
    lookAt?: [number, number, number];
    fov?: number;
    roll?: number;
    easing?: string;
  }>;
  subtitles?: Array<{ start: number; end: number; speaker?: string; text: string }>;
  events?: Array<{ t: number; name: string; actor?: string }>;
  audio?: Array<{ t: number; clip: string; volume?: number; actor?: string }>;
  anim?: Array<{
    actor: string;
    clip: number;
    start: number;
    duration: number;
    blend?: number;
    rate?: number;
  }>;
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
  cinematic?: WorldCinematic;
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
  /** Daemon vegetation on/off (default on). Underground
   * passes false: daemon trees are procedural solids with
   * no collision channel back to the JS sim, so the car
   * drove through them; collidable trees come from the
   * Hartford cook / city planters instead. */
  /** Synced actors (v0.16). The protocol has no vehicle
   * actor kind yet, so Underground passes none — drawing a
   * character capsule at the car would be wrong. */
  actors?: WorldActor[];
  vegetation?: boolean;
}): WorldRequest {
  // Quantize the world center to a 25 m grid: the daemon's
  // v0.20 expansion cache keys on terrain/vegetation center,
  // so a center that moves every frame (vehicle pos) misses
  // the cache and rebuilds + re-uploads the world every
  // frame — the Underground fps sink. Quantized, cache hits
  // between cell crossings and trees stay seated/stable.
  const raw = opts.center ?? [0, -80];
  const center: [number, number] = [
    Math.round(raw[0] / 25) * 25,
    Math.round(raw[1] / 25) * 25,
  ];
  const quality = worldQualityForTier(opts.tier);
  // Residency cells on the 100 m streaming grid around the
  // focus, stable ids from grid coords. Declared bytes are
  // the planning estimate per cell (terrain+vegetation+
  // crowd share), not measured GPU residency.
  const cellSize = 100;
  const radius = [220, 320, 420][quality.tier];
  const cells: WorldStreamCell[] = [];
  const gx0 = Math.round(center[0] / cellSize);
  const gz0 = Math.round(center[1] / cellSize);
  const span = Math.ceil(radius / cellSize);
  for (let gx = gx0 - span; gx <= gx0 + span; gx++) {
    for (let gz = gz0 - span; gz <= gz0 + span; gz++) {
      const cx = gx * cellSize;
      const cz = gz * cellSize;
      if (Math.hypot(cx - center[0], cz - center[1]) > radius) continue;
      cells.push({
        id: (gx + 100000) * 200001 + (gz + 100000),
        center: [cx, cz],
        bytes: 8 * 1024 * 1024,
      });
    }
  }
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
    ...(opts.vegetation === false
      ? {}
      : {
          vegetation: {
            density: 0.02,
            seed: 3,
            maxInstances: 800,
            windSpeed: 3,
            // Flat city ground: seat trees at y=0, not on the
            // analytic terrain hills (floating trees, GF65).
            groundY: 0,
            center,
            size: 400,
          },
        }),
    crowd: {
      pedestrians: opts.pedestrians ?? 40,
      vehicles: opts.vehicles ?? 12,
      seed: 5,
      area: 140,
      center: [center[0], center[1] + 40],
    },
    ...(opts.actors?.length ? { actors: opts.actors } : {}),
    streaming: {
      cellSize,
      hlod: true,
      virtualGeometry: true,
      virtualTexture: true,
      gpuVirtual: true,
      focus: center,
      radius,
      budgetMb: quality.streamingTextureBudgetMb,
      cells,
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
  /** Monotonic frame sequence for actor sync (v0.16). */
  seq?: number;
  heroVel?: [number, number, number];
  /** Intro cinematic tracks (v0.16); daemon blends camera
   * and returns subtitle/event/audio/anim stats. */
  cinematic?: WorldCinematic;
}): WorldRequest {
  const [x, y, z] = opts.heroPos;
  // Quantize backdrop/streaming centers to a 10 m grid: a
  // center moving every frame misses the daemon expansion
  // cache and rebuilds the world per frame (same sink
  // Underground fixed in 1.11.3).
  const qx = Math.round(x / 10) * 10;
  const qz = Math.round(z / 10) * 10;
  return {
    v: 1,
    tier: worldQualityForTier(opts.tier).tier,
    time: opts.time,
    // Backdrop only: low hills far behind the arena. The old
    // amplitude-16 terrain centered z-40 buried the arena and
    // fighters on the v0.16+ daemon (screenshot-proven).
    terrain: { seed: 11, size: 240, amplitude: 3, center: [qx, qz - 110], chunks: 2 },
    sky: {
      timeHours: opts.timeHours ?? 16.5,
      latitude: 41.76,
      dayOfYear: 200,
      driveLights: true,
    },
    actors: [
      {
        id: "hero",
        seq: opts.seq,
        vel: opts.heroVel ?? [0, 0, 0],
        kind: "character",
        pos: [x, y, z],
      },
      {
        id: "hero-ragdoll",
        seq: opts.seq,
        vel: [0, 0, 0],
        kind: "ragdoll",
        pos: [x + 3, y, z - 2],
        blend: opts.ragdollBlend ?? 0.8,
        impulse: opts.ragdollImpulse ?? [60, 40, 0],
        simSeconds: 0.6,
      },
      {
        id: "hero-cloth",
        seq: opts.seq,
        vel: opts.clothWind ?? [3, 0, 1],
        kind: "cloth",
        pos: [x - 3, y, z - 4],
        width: 1.2,
        height: 1.6,
        wind: opts.clothWind ?? [3, 0, 1],
        simSeconds: 0.8,
      },
    ],
    ...(opts.cinematic ? { cinematic: opts.cinematic } : {}),
    streaming: {
      cellSize: 60,
      hlod: true,
      virtualGeometry: true,
      virtualTexture: true,
      gpuVirtual: true,
      focus: [qx, qz],
      radius: 180,
      budgetMb: worldQualityForTier(opts.tier).streamingTextureBudgetMb,
      cells: [
        {
          id: 7001,
          center: [qx, qz],
          bytes: 4 * 1024 * 1024,
        },
      ],
    },
  };
}

/** Hero intro cinematic tracks mirroring hero.ts INTRO_KEYS
 * (6.5 s). prevT lets the daemon fire events exactly once
 * in (prevT, t]. */
export function heroIntroCinematic(t: number, prevT: number): WorldCinematic {
  return {
    t,
    prevT,
    duration: 6.5,
    blendIn: 0.7,
    blendOut: 1.2,
    camera: [
      { t: 0, pos: [26, 15, 26], lookAt: [0, 1, 0], fov: 46 },
      { t: 2.2, pos: [-14, 6, 18], lookAt: [0, 1.2, 4], fov: 52 },
      { t: 4.2, pos: [4.5, 2.2, 13.5], lookAt: [0, 1.3, 7.5], fov: 58 },
      { t: 6.5, pos: [0, 7.5, 17.5], lookAt: [0, 1.1, 2], fov: 60 },
    ],
    subtitles: [
      {
        start: 1.7,
        end: 5.4,
        speaker: "Narrator",
        text: "Arena of the First Light — proof build",
      },
    ],
    events: [
      { t: 1.1, name: "intro-title", actor: "hero" },
      { t: 5.3, name: "intro-blend-out", actor: "hero" },
    ],
    audio: [{ t: 1.1, clip: "intro-sting", volume: 0.8, actor: "hero" }],
    anim: [{ actor: "hero", clip: 0, start: 0, duration: 6.5, blend: 1 }],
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
  actorSyncAccepted?: number;
  actorSyncStale?: number;
  actorsTracked?: number;
  residentCells?: number;
  residentBytes?: number;
  residencyEvicted?: number;
  residencyRejected?: number;
  cinematicWeight?: number;
  cinematicEvents?: string[];
  cinematicAudio?: string[];
  cinematicSubtitle?: string | null;
  cinematicAnim?: number;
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
  if (w.residentCells) parts.push(`resident ${w.residentCells} cells`);
  if (w.actorsTracked) parts.push(`sync ${w.actorsTracked} tracked`);
  if (w.cinematicWeight) parts.push(`cinematic ${Math.round(w.cinematicWeight * 100)}%`);
  const soft = reply.software ? ", software GL" : "";
  const degraded = w.streamingDegraded ? ", streaming degraded" : "";
  return `daemon world tier ${w.tier}: ${parts.join(" + ") || "empty"}${soft}${degraded}`;
}
