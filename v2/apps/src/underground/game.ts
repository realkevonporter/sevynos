// Sevyn Underground — pure game logic (2026-12-26).
// Original street racer: no EA IP, names, cars, tracks, music
// or assets. Physics/city come from the Sevyn game engine
// (@sevynos/game-engine vehicle + city mirrors); this file owns
// career/economy, race modes, AI racers, traffic, scene
// instance building and net packing. No React Native imports —
// unit-tested in v2/apps/test/underground-test.js.

import {
  buildingAuthoredHeight,
  buildingModelName,
  buildingTierForHeight,
  CITY_HALF,
  CITY_PITCH,
  LANE_OFFSET,
  Material,
  STOCK_VEHICLE_SPEC,
  VEHICLE_FIXED_DT,
  circuitRoute,
  cityCollisionBoxes,
  cityGroundHeight,
  collideVehicleAabbs,
  collideVehiclePolygons,
  collideVehicles,
  dragRoute,
  driftRoute,
  generateCity,
  isNearMiss,
  modelAssetPath,
  nearestLine,
  newVehicle,
  renderQualityForTier,
  roadLine,
  sprintRoute,
  stepVehicle,
  vehicleForward,
  vehicleLocalVelocity,
  vehicleRight,
  vehicleSpeed,
  ENGINE_BAND_RPMS,
  engineSoundName,
  type Camera3d,
  type CollisionPolygon,
  type Checkpoint,
  type City,
  type MeshInstance,
  type Quad,
  type RenderQuality,
  type SceneLights,
  type SoundName,
  type SpotLight,
  type Vehicle,
  type VehicleInput,
  type VehicleSpec,
} from "@sevynos/game-engine";

export const APP_ID = "underground";
/** Keep in lockstep with manifest.json version. */
export const GAME_VERSION = "1.13.1";
/** Engine release this build targets (sevyn-gamed STATUS does
 * not report an engine version, so this compile-time constant
 * tied to the game-engine pin is the honest source; bump it
 * with the pin). */
export const ENGINE_VERSION = "0.28.0";

// ------------------------------------------------------------------
// Cars, paint, parts (all original names/designs)
// ------------------------------------------------------------------

export interface CarDef {
  id: string;
  name: string;
  model: string;
  price: number;
  blurb: string;
  spec: VehicleSpec;
  /** Visual/physics geometry in metres. Wheelbase lives in
   * spec; these place the separate wheel instances and the
   * headlight/spoiler anchors on the authored body. */
  halfTrack: number;
  wheelRadius: number;
  defaultWheelStyle: number;
  headlightAlong: number;
  headlightSide: number;
  headlightHeight: number;
  spoilerAlong: number;
  spoilerHeight: number;
}

const STOCK_CAR_GEOMETRY = {
  halfTrack: 0.82,
  wheelRadius: 0.34,
  defaultWheelStyle: 0,
  headlightAlong: 2.25,
  headlightSide: 0.58,
  headlightHeight: 0.68,
  spoilerAlong: -2.0,
  spoilerHeight: 0.98,
} as const;

export const CARS: CarDef[] = [
  {
    // Kevon's hero car (2026-12-30): original model of a 2013
    // Accord EX-L sedan at exact 4.862 x 1.849 x 1.466 m,
    // 2.776 m wheelbase, P215/55R17 tires. Generic badges.
    id: "accord",
    name: "Accord EX-L",
    model: "car-accord.glb",
    price: 0,
    blurb: "2013 EX-L sedan. Long, low, planted — your main car.",
    spec: {
      ...STOCK_VEHICLE_SPEC,
      engineAccel: 17.8,
      grip: 8.0,
      topSpeedScale: 1.05,
      brakeAccel: 25,
      wheelbase: 2.776,
      footprintOffset: 1.32,
      footprintRadius: 0.95,
      mass: 1.12,
    },
    halfTrack: 0.80,
    wheelRadius: 0.334,
    defaultWheelStyle: 3,
    headlightAlong: 2.28,
    headlightSide: 0.62,
    headlightHeight: 0.72,
    spoilerAlong: -2.28,
    spoilerHeight: 1.02,
  },
  {
    id: "hatch",
    name: "Kite Hatch",
    model: "car-hatch.glb",
    price: 0,
    blurb: "Light, eager, forgiving. The car you start with.",
    spec: { ...STOCK_VEHICLE_SPEC, engineAccel: 15.5, grip: 7.8, mass: 0.92 },
    ...STOCK_CAR_GEOMETRY,
  },
  {
    id: "coupe",
    name: "Vandal Coupe",
    model: "car-coupe.glb",
    price: 8500,
    blurb: "Low and loose. Drifts if you look at it wrong.",
    spec: {
      ...STOCK_VEHICLE_SPEC,
      engineAccel: 17.5,
      grip: 7.1,
      topSpeedScale: 1.04,
      mass: 1.0,
    },
    ...STOCK_CAR_GEOMETRY,
  },
  {
    id: "sedan",
    name: "Regal Sedan",
    model: "car-sedan.glb",
    price: 16000,
    blurb: "Heavy, planted, fast in a straight line.",
    spec: {
      ...STOCK_VEHICLE_SPEC,
      engineAccel: 18.5,
      grip: 8.2,
      topSpeedScale: 1.08,
      brakeAccel: 26,
      mass: 1.18,
    },
    ...STOCK_CAR_GEOMETRY,
  },
];

export interface PaintDef {
  name: string;
  hex: string;
  rgb: [number, number, number];
}

const paint = (name: string, hex: string): PaintDef => ({
  name,
  hex,
  rgb: [
    parseInt(hex.slice(1, 3), 16) / 255,
    parseInt(hex.slice(3, 5), 16) / 255,
    parseInt(hex.slice(5, 7), 16) / 255,
  ],
});

export const PAINTS: PaintDef[] = [
  paint("Midnight Blue", "#1d4ed8"),
  paint("Signal Red", "#dc2626"),
  paint("Taxi Yellow", "#facc15"),
  paint("Mint", "#34d399"),
  paint("Ultraviolet", "#7c3aed"),
  paint("Hot Pink", "#ec4899"),
  paint("Tangerine", "#f97316"),
  paint("Pearl White", "#f8fafc"),
  paint("Graphite", "#334155"),
  paint("British Green", "#166534"),
  paint("Cyan Pop", "#06b6d4"),
  paint("Wine", "#881337"),
];

export const NEONS: PaintDef[] = [
  paint("Ice Cyan", "#22d3ee"),
  paint("Magenta", "#e879f9"),
  paint("Lime", "#a3e635"),
  paint("Amber", "#fbbf24"),
  paint("Violet", "#8b5cf6"),
  paint("Redline", "#ef4444"),
  paint("Ice White", "#e0f2fe"),
  paint("Off", "#000000"),
];

export const WHEEL_STYLES = [
  "Five-Spoke",
  "Mesh",
  "Dish",
  "EX-L Split-Spoke",
] as const;
/** Garage style index -> engine wheel model index. wheel-3 is
 * the SUV set (not a garage style); the Accord EX-L alloy is
 * wheel-4. */
export const WHEEL_MODEL_BY_STYLE = [0, 1, 2, 4] as const;
export function wheelModelForStyle(style: number): number {
  const i =
    ((Math.floor(style) % WHEEL_MODEL_BY_STYLE.length) +
      WHEEL_MODEL_BY_STYLE.length) %
    WHEEL_MODEL_BY_STYLE.length;
  return WHEEL_MODEL_BY_STYLE[i];
}
export const SPOILERS = ["None", "Lip", "GT Wing"] as const;

export type UpgradeKind = "engine" | "tires" | "nitro" | "weight";
export const UPGRADE_KINDS: UpgradeKind[] = ["engine", "tires", "nitro", "weight"];
export const UPGRADE_NAMES: Record<UpgradeKind, string> = {
  engine: "Engine",
  tires: "Tires",
  nitro: "Nitro",
  weight: "Weight Reduction",
};
export const UPGRADE_PRICES = [0, 1200, 3200, 7000];
export const MAX_UPGRADE_TIER = 3;

export interface CarSetup {
  paint: number;
  neon: number;
  wheel: number;
  rim: number;
  spoiler: number;
  upgrades: Record<UpgradeKind, number>;
}

export function defaultSetup(carId?: string): CarSetup {
  return {
    paint: 0,
    neon: 0,
    wheel: carId ? carById(carId).defaultWheelStyle : 0,
    rim: 7,
    spoiler: 0,
    upgrades: { engine: 0, tires: 0, nitro: 0, weight: 0 },
  };
}

/** Apply garage upgrades to a car's stock spec. */
export function applyUpgrades(car: CarDef, setup: CarSetup): VehicleSpec {
  const u = setup.upgrades;
  return {
    ...car.spec,
    engineAccel: car.spec.engineAccel * (1 + u.engine * 0.09),
    topSpeedScale: car.spec.topSpeedScale * (1 + u.engine * 0.025),
    grip: car.spec.grip * (1 + u.tires * 0.08),
    brakeAccel: car.spec.brakeAccel * (1 + u.tires * 0.06),
    nitroAccel: car.spec.nitroAccel * (1 + u.nitro * 0.18),
    nitroCapacity: car.spec.nitroCapacity * (1 + u.nitro * 0.35),
    mass: car.spec.mass * (1 - u.weight * 0.05),
  };
}

// ------------------------------------------------------------------
// Career / economy (in-game credits only, local save — no real
// money, no payments, no network economy)
// ------------------------------------------------------------------

export interface Career {
  version: 1;
  cash: number;
  rep: number;
  ownedCars: string[];
  currentCar: string;
  setups: Record<string, CarSetup>;
  /** event id -> best finishing position (1 = won) or drift score. */
  eventBest: Record<string, number>;
  shards: number[];
  wins: number;
  races: number;
  bestDrift: number;
  manualShift: boolean;
  muted: boolean;
  /** Master game volume 0..1 (wave 5). Applied to audiod on
   * start/change and restored on exit; default 0.7 — the old
   * build inherited whatever level Music left the daemon at,
   * with no in-game control but mute. Optional in old saves;
   * deserialize fills/sanitizes. */
  volume: number;
  /** Realism quality: 0 dry/fast (render tier 0), 1 wet night
   * (tier 1, GF65-class default), 2 wet night high (tier 2). */
  wetQuality: number;
  /** Cached adaptive-quality benchmark profile (see
   * AdaptiveProfile below); null until first benchmark. */
  adaptiveProfile: AdaptiveProfile | null;
  /** County career growth (1.5.0): courier contracts finished,
   * county places visited, wanted escapes/busts, repairs paid.
   * Optional in old saves; deserialize fills defaults. */
  contractsDone: number;
  countyVisited: string[];
  wantedEscapes: number;
  wantedBusts: number;
  repairsPaid: number;
  /** 1.6.0: per-car damage persists in the save (zone 0..1),
   * courier streak, interiors visited, adaptive knobs UI state.
   * Optional in old saves; deserialize fills/sanitizes. */
  damageByCar: Record<string, DamageRecord>;
  contractStreak: number;
  interiorsVisited: string[];
  landmarksVisited: string[];
  adaptiveKnobs: AdaptiveKnobs;
}

export interface DamageRecord { front: number; rear: number; left: number; right: number }
export type AdaptiveMode = "auto" | "performance" | "balanced" | "quality";
export interface AdaptiveKnobs {
  mode: AdaptiveMode;
  targetFps: 30 | 60;
  ssr: boolean;
  probeGi: boolean;
  clustered: boolean;
}
export function defaultAdaptiveKnobs(): AdaptiveKnobs {
  return { mode: "auto", targetFps: 60, ssr: true, probeGi: true, clustered: true };
}
export function sanitizeAdaptiveKnobs(raw: unknown): AdaptiveKnobs {
  const d = defaultAdaptiveKnobs();
  if (typeof raw !== "object" || raw === null) return d;
  const r = raw as Record<string, unknown>;
  return {
    mode: r.mode === "performance" || r.mode === "balanced" || r.mode === "quality" ? r.mode : "auto",
    targetFps: r.targetFps === 30 ? 30 : 60,
    ssr: r.ssr !== false,
    probeGi: r.probeGi !== false,
    clustered: r.clustered !== false,
  };
}
/** Resolve the knobs UI state + wetQuality tier into the actual
 * ceiling/target/feature switches the lights rig sends. Mode
 * moves the ceiling; feature toggles are explicit user choices
 * (the adaptive walk itself still never disables features). */
export function resolveAdaptiveKnobs(knobs: AdaptiveKnobs, wetQuality: number): {
  ceilingTier: number; targetMs: number; ssr: boolean; probeGi: boolean; clustered: boolean;
} {
  const base = qualityTier(wetQuality);
  const ceilingTier = knobs.mode === "performance" ? Math.min(base, 1)
    : knobs.mode === "quality" ? 2
    : knobs.mode === "balanced" ? Math.min(Math.max(base, 1), 1)
    : base;
  return {
    ceilingTier,
    targetMs: knobs.targetFps === 30 ? 33.3 : 16.7,
    ssr: knobs.ssr, probeGi: knobs.probeGi, clustered: knobs.clustered,
  };
}
export function cycleAdaptiveMode(knobs: AdaptiveKnobs): AdaptiveKnobs {
  const order: AdaptiveMode[] = ["auto", "performance", "balanced", "quality"];
  return { ...knobs, mode: order[(order.indexOf(knobs.mode) + 1) % order.length] };
}
export function damageForCar(career: Career, carId: string): DamageRecord {
  const d = career.damageByCar?.[carId];
  const c = (v: unknown) => Math.max(0, Math.min(1, typeof v === "number" && Number.isFinite(v) ? v : 0));
  return { front: c(d?.front), rear: c(d?.rear), left: c(d?.left), right: c(d?.right) };
}
export function storeDamage(career: Career, carId: string, damage: DamageRecord): void {
  if (!career.damageByCar) career.damageByCar = {};
  career.damageByCar[carId] = damageForCar({ ...career, damageByCar: { [carId]: damage } }, carId);
}

export function newCareer(): Career {
  return {
    version: 1,
    cash: 1500,
    rep: 0,
    ownedCars: ["accord", "hatch"],
    currentCar: "accord",
    setups: {
      accord: defaultSetup("accord"),
      hatch: defaultSetup("hatch"),
    },
    eventBest: {},
    shards: [],
    wins: 0,
    races: 0,
    bestDrift: 0,
    manualShift: false,
    muted: false,
    volume: DEFAULT_VOLUME,
    wetQuality: 1,
    adaptiveProfile: null,
    contractsDone: 0,
    countyVisited: [],
    wantedEscapes: 0,
    wantedBusts: 0,
    repairsPaid: 0,
    damageByCar: {},
    contractStreak: 0,
    interiorsVisited: [],
    landmarksVisited: [],
    adaptiveKnobs: defaultAdaptiveKnobs(),
  };
}

export const DEFAULT_VOLUME = 0.7;
export const VOLUME_STEPS = [0, 0.25, 0.5, 0.7, 0.85, 1];

/** Sanitize a saved volume: missing/invalid -> default. */
export function sanitizeVolume(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_VOLUME;
  return Math.max(0, Math.min(1, raw));
}

/** Next volume step up (wraps from max back to 0). */
export function cycleVolume(volume: number): number {
  const current = sanitizeVolume(volume);
  for (const step of VOLUME_STEPS) {
    if (step > current + 0.001) return step;
  }
  return VOLUME_STEPS[0];
}

// ------------------------------------------------------------------
// Engine audio bed (wave 5): pick the RPM band + load/coast
// variant to play on audiod's single channel. Pure so the
// hysteresis/dwell rules are unit-tested; UndergroundApp owns
// the actual playback. Bands are the engine's 8 centers
// (ENGINE_BAND_RPMS); coast is throttle lift / engine braking.
// ------------------------------------------------------------------

export interface EngineBedState {
  /** Index into ENGINE_BAND_RPMS. */
  band: number;
  coast: boolean;
  /** Game time of the last band/coast switch. */
  switchedAt: number;
}

/** Nearest band index for an rpm (geometric midpoints). */
export function nearestEngineBand(rpm: number): number {
  let best = 0;
  for (let i = 1; i < ENGINE_BAND_RPMS.length; i++) {
    const midpoint = Math.sqrt(ENGINE_BAND_RPMS[i - 1] * ENGINE_BAND_RPMS[i]);
    if (rpm >= midpoint) best = i;
  }
  return best;
}

export function pickEngineBed(
  rpm: number,
  throttle: number,
  prev: EngineBedState | null,
  now: number,
): { sound: SoundName; state: EngineBedState; switched: boolean } {
  const targetBand = nearestEngineBand(rpm);
  if (!prev) {
    const coast = throttle < 0.16;
    return {
      sound: engineSoundName(ENGINE_BAND_RPMS[targetBand], coast),
      state: { band: targetBand, coast, switchedAt: now },
      switched: true,
    };
  }
  let { band, coast } = prev;
  // Band hysteresis: crossing a midpoint by <5% is not a switch
  // (rpm hovering on a boundary must not chatter the player),
  // and switches dwell at least 0.35 s. A jump of 2+ bands
  // (gear shift / reset) switches immediately.
  if (targetBand !== band && now - prev.switchedAt >= 0.35) {
    const lo = Math.min(band, targetBand);
    const midpoint = Math.sqrt(ENGINE_BAND_RPMS[lo] * ENGINE_BAND_RPMS[lo + 1]);
    const clear =
      Math.abs(targetBand - band) >= 2 ||
      (targetBand > band ? rpm > midpoint * 1.05 : rpm < midpoint / 1.05);
    if (clear) band = targetBand;
  }
  // Load/coast hysteresis on throttle: lift below 0.16, back
  // on power above 0.38, dwell 0.3 s so a feathered throttle
  // does not flap the intake layer.
  if (now - prev.switchedAt >= 0.3) {
    if (!coast && throttle < 0.16) coast = true;
    else if (coast && throttle > 0.38) coast = false;
  }
  const switched = band !== prev.band || coast !== prev.coast;
  return {
    sound: engineSoundName(ENGINE_BAND_RPMS[band], coast),
    state: { band, coast, switchedAt: switched ? now : prev.switchedAt },
    switched,
  };
}

export function careerLevel(career: Career): number {
  return 1 + Math.floor(Math.sqrt(career.rep / 120));
}

export function setupFor(career: Career, carId: string): CarSetup {
  if (!career.setups[carId]) career.setups[carId] = defaultSetup(carId);
  return career.setups[carId];
}

export function carById(id: string): CarDef {
  return CARS.find((c) => c.id === id) ?? CARS[0];
}

/** Buy/equip helpers return an error string or null on success. */
export function buyCar(career: Career, carId: string): string | null {
  const car = carById(carId);
  if (career.ownedCars.includes(carId)) {
    career.currentCar = carId;
    setupFor(career, carId);
    return null;
  }
  if (career.cash < car.price) return "Not enough credits";
  career.cash -= car.price;
  career.ownedCars.push(carId);
  career.currentCar = carId;
  setupFor(career, carId);
  return null;
}

export function buyUpgrade(career: Career, kind: UpgradeKind): string | null {
  const setup = setupFor(career, career.currentCar);
  const tier = setup.upgrades[kind];
  if (tier >= MAX_UPGRADE_TIER) return "Already max tier";
  const price = UPGRADE_PRICES[tier + 1];
  if (career.cash < price) return "Not enough credits";
  career.cash -= price;
  setup.upgrades[kind] = tier + 1;
  return null;
}

export const PAINT_PRICE = 250;
export const NEON_PRICE = 400;
export const WHEEL_PRICE = 600;
export const SPOILER_PRICE = 900;

export function serializeCareer(career: Career): string {
  const json = JSON.stringify(career);
  // base64url so the value survives `sevyn settings set` intact.
  let binary = "";
  for (let i = 0; i < json.length; i++) binary += String.fromCharCode(json.charCodeAt(i) & 0xff);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function deserializeCareer(encoded: string): Career | null {
  try {
    const b64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(b64);
    const parsed = JSON.parse(binary) as Career;
    if (parsed.version !== 1 || typeof parsed.cash !== "number") return null;
    const career = { ...newCareer(), ...parsed };
    career.volume = sanitizeVolume(parsed.volume);
    career.muted = parsed.muted === true;
    career.adaptiveKnobs = sanitizeAdaptiveKnobs(parsed.adaptiveKnobs);
    career.damageByCar = {};
    if (parsed.damageByCar && typeof parsed.damageByCar === "object") {
      for (const carId of Object.keys(parsed.damageByCar)) {
        career.damageByCar[carId] = damageForCar(
          { ...career, damageByCar: parsed.damageByCar }, carId);
      }
    }
    career.contractStreak = Math.max(0, Math.min(99, Math.floor(career.contractStreak || 0)));
    if (!Array.isArray(career.interiorsVisited)) career.interiorsVisited = [];
    if (!Array.isArray(career.landmarksVisited)) career.landmarksVisited = [];
    if (!Array.isArray(career.ownedCars)) career.ownedCars = [];
    // 1.11.10 hero-car migration: the Accord EX-L is free and
    // becomes the main car for starter saves. A player who has
    // already bought/equipped another car keeps that choice.
    if (!career.ownedCars.includes("accord")) career.ownedCars.unshift("accord");
    if (
      career.currentCar === "hatch" ||
      !career.ownedCars.includes(career.currentCar)
    ) {
      career.currentCar = "accord";
    }
    setupFor(career, career.currentCar);
    return career;
  } catch {
    return null;
  }
}

// btoa/atob exist in Hermes; declare for the type checker.
declare function btoa(data: string): string;
declare function atob(data: string): string;


// ------------------------------------------------------------------
// Render quality tier + adaptive profile cache (1.4.0 realism)
//
// The existing wetQuality setting is the quality setting:
// 0 -> engine tier 0 (dry/fast), 1 -> tier 1 (wet night,
// GF65-class default), 2 -> tier 2 (wet night, high). The tier
// is sent as lights.quality (full preset) and is the CEILING
// for the daemon's adaptive walk (lights.adaptive).
//
// Adaptive profile cache key (Kevon 2026-12-26): hash of
// (device hardware id/model, game version, engine version,
// graphics driver version, resolution, refresh rate, HDR,
// VRR). ANY
// component change invalidates the cached benchmark and the
// adaptive walk re-benchmarks from the ceiling. Components the
// app cannot obtain are keyed as the explicit string "unknown"
// (never a fabricated value). Driver version, exact refresh,
// HDR and VRR come from the compositor bridge `display-status`
// reply (Genesis b3537370: refresh_mhz, driver name/version,
// hdr_*, vrr_* per output) via the host getDisplayStatus();
// sevyn-gamed STATUS still reports backend/device/deviceType/
// software and adaptive/effectiveQuality/frameMsEma. When the
// compositor cannot be reached the display components key as
// "unknown" and the DRS target stays at the 33.3 ms baseline.
// ------------------------------------------------------------------

export function qualityTier(wetQuality: number | undefined): number {
  if (wetQuality === undefined || !Number.isFinite(wetQuality)) return 1;
  return Math.max(0, Math.min(2, Math.round(wetQuality)));
}

export interface AdaptiveProfileComponents {
  /** GPU/device identity, e.g. "name|Discrete|Vulkan|gpu". */
  hardware: string;
  gameVersion: string;
  engineVersion: string;
  /** Kernel driver "name version" from display-status, or
   * "unknown" when unobtainable. */
  driver: string;
  /** Render resolution actually used, e.g. "1920x1080". */
  resolution: string;
  /** Exact display refresh from display-status, e.g.
   * "59940mhz" (59.94 Hz never collides with 60), or
   * "unknown" when unobtainable. */
  refreshRate: string;
  /** HDR state from display-status ("sdr", or
   * "hdr:pq:1000:on"), or "unknown". */
  hdr: string;
  /** VRR state from display-status ("fixed", or
   * "vrr:48-144:on"), or "unknown". */
  vrr: string;
}

/** Display components + DRS pacing input parsed from a
 * compositor `display-status` reply. Every field is honest:
 * absent data keys as "unknown", never a guessed value. */
export interface DisplayProfileInfo {
  driver: string;
  refreshRate: string;
  hdr: string;
  vrr: string;
  /** Exact refresh in millihertz, null when unreported. */
  refreshMhz: number | null;
}

const UNKNOWN_DISPLAY: DisplayProfileInfo = {
  driver: "unknown",
  refreshRate: "unknown",
  hdr: "unknown",
  vrr: "unknown",
  refreshMhz: null,
};

/** Parse the host getDisplayStatus() JSON (bridge
 * `display-status` reply). Picks the primary enabled output,
 * else the first enabled, else the first output. Empty or
 * malformed input yields all-"unknown". */
export function displayProfileInfo(
  statusJson: string,
): DisplayProfileInfo {
  if (!statusJson) return { ...UNKNOWN_DISPLAY };
  let outputs: Array<Record<string, unknown>>;
  try {
    const parsed = JSON.parse(statusJson) as {
      outputs?: unknown;
    };
    if (!Array.isArray(parsed.outputs)) {
      return { ...UNKNOWN_DISPLAY };
    }
    outputs = parsed.outputs as Array<Record<string, unknown>>;
  } catch {
    return { ...UNKNOWN_DISPLAY };
  }
  const out =
    outputs.find((o) => o.primary === true && o.enabled !== false) ??
    outputs.find((o) => o.enabled !== false) ??
    outputs[0];
  if (!out) return { ...UNKNOWN_DISPLAY };
  const driver = out.driver as
    | { name?: unknown; version?: unknown }
    | undefined;
  const refreshMhz =
    typeof out.refresh_mhz === "number" &&
    Number.isFinite(out.refresh_mhz) &&
    out.refresh_mhz > 0
      ? Math.round(out.refresh_mhz)
      : null;
  const hdr =
    typeof out.hdr_capable !== "boolean"
      ? "unknown"
      : !out.hdr_capable
        ? "sdr"
        : "hdr:" +
          (Array.isArray(out.hdr_eotfs) && out.hdr_eotfs.length > 0
            ? out.hdr_eotfs.join("+")
            : "capable") +
          ":" +
          (typeof out.hdr_peak_luminance === "number"
            ? String(out.hdr_peak_luminance)
            : "unknown") +
          ":" +
          (out.hdr_signalled === true ? "on" : "off");
  const vrr =
    typeof out.vrr_supported !== "boolean"
      ? "unknown"
      : !out.vrr_supported
        ? "fixed"
        : "vrr:" +
          (typeof out.vrr_min_hz === "number"
            ? String(out.vrr_min_hz)
            : "?") +
          "-" +
          (typeof out.vrr_max_hz === "number"
            ? String(out.vrr_max_hz)
            : "?") +
          ":" +
          (out.vrr_enabled === true ? "on" : "off");
  return {
    driver:
      driver &&
      typeof driver.name === "string" &&
      typeof driver.version === "string"
        ? driver.name + " " + driver.version
        : "unknown",
    refreshRate:
      refreshMhz !== null
        ? refreshMhz + "mhz"
        : typeof out.refresh === "number" && out.refresh > 0
          ? out.refresh + "hz"
          : "unknown",
    hdr,
    vrr,
    refreshMhz,
  };
}

/** DRS/adaptive frame-time target from the exact refresh:
 * half the refresh rate (60 Hz -> 33.3 ms, the shipped
 * baseline; 120 Hz -> 16.7 ms), clamped to [16.7, 33.3] so
 * a fast panel earns a 60 fps target and nothing ever
 * targets slower than the baseline. Unknown refresh keeps
 * 33.3 ms. */
export function drsTargetMs(refreshMhz: number | null): number {
  if (
    refreshMhz === null ||
    !Number.isFinite(refreshMhz) ||
    refreshMhz <= 0
  ) {
    return 33.3;
  }
  const halfRefreshMs = 2000000 / refreshMhz;
  return Math.round(Math.max(16.7, Math.min(33.3, halfRefreshMs)) * 10) / 10;
}

/** App-level adaptive perf (1.11.5, GF65 UHD 630 + SHM):
 * single DRS owner. Before, app scale (floor 0.55, moving
 * every frame) multiplied with daemon DRS (floor 0.67) for
 * a 0.37x effective resolution, and constant size changes
 * invalidated TAA history — blocky, aliased, choppy. Now
 * the app owns resolution on a quantized grid with dwell
 * (daemon adaptive feature-shed stays on, daemon DRS off),
 * floor 0.67. Tier cap drops only when scale is pinned at
 * the floor and roundtrip stays >50 ms. Pure. */
export const UNDERGROUND_PERF_TARGET_MS = 33.3;
export const UNDERGROUND_SCALE_FLOOR = 0.67;
export const UNDERGROUND_SCALE_GRID = [1, 0.9, 0.8, 0.75, 0.67] as const;
const PERF_DWELL_FRAMES = 20;
export interface UndergroundPerfState {
  scale: number;
  tierCap: number;
  slowFrames: number;
  fastFrames: number;
  dwellFrames: number;
}
export function initialUndergroundPerf(userTier: number): UndergroundPerfState {
  return {
    scale: 0.75,
    tierCap: qualityTier(userTier),
    slowFrames: 0,
    fastFrames: 0,
    dwellFrames: 0,
  };
}
function gridStep(scale: number, dir: 1 | -1): number {
  const grid = UNDERGROUND_SCALE_GRID;
  let idx = grid.findIndex((g) => Math.abs(g - scale) < 0.001);
  if (idx < 0) {
    idx = grid.reduce(
      (best, g, i) => (Math.abs(g - scale) < Math.abs(grid[best] - scale) ? i : best),
      0,
    );
  }
  const next = Math.max(0, Math.min(grid.length - 1, idx + (dir < 0 ? 1 : -1)));
  return grid[next];
}
export function stepUndergroundPerf(
  state: UndergroundPerfState,
  emaMs: number,
  userTier: number,
): UndergroundPerfState {
  const user = qualityTier(userTier);
  let { scale, tierCap, slowFrames, fastFrames } = state;
  let dwellFrames = (state.dwellFrames ?? 0) + 1;
  scale = Math.max(UNDERGROUND_SCALE_FLOOR, Math.min(1, scale));
  tierCap = Math.max(0, Math.min(user, tierCap));
  if (!Number.isFinite(emaMs) || emaMs <= 0) {
    return { scale, tierCap, slowFrames, fastFrames, dwellFrames };
  }
  if (emaMs > UNDERGROUND_PERF_TARGET_MS * 1.2) {
    fastFrames = 0;
    if (scale > UNDERGROUND_SCALE_FLOOR + 0.001) {
      if (dwellFrames >= PERF_DWELL_FRAMES) {
        scale = gridStep(scale, -1);
        dwellFrames = 0;
      }
      slowFrames = 0;
    } else if (emaMs > 50) {
      slowFrames += 1;
      if (slowFrames >= 45 && tierCap > 0) {
        tierCap -= 1;
        slowFrames = 0;
        scale = 0.8;
        dwellFrames = 0;
      }
    } else {
      slowFrames = 0;
    }
  } else if (emaMs < 22) {
    slowFrames = 0;
    if (scale < 1 && dwellFrames >= PERF_DWELL_FRAMES) {
      scale = gridStep(scale, 1);
      dwellFrames = 0;
    }
    if (tierCap < user && emaMs < 20 && scale >= 0.9) {
      fastFrames += 1;
      if (fastFrames >= 240) {
        tierCap += 1;
        fastFrames = 0;
        scale = 0.75;
        dwellFrames = 0;
      }
    } else {
      fastFrames = 0;
    }
  } else {
    slowFrames = 0;
    fastFrames = 0;
  }
  return { scale, tierCap, slowFrames, fastFrames, dwellFrames };
}

/** Next-tick delay so tick period is max(frameMs, workMs):
 * gameRender is synchronous, so the old fixed 16 ms sleep
 * after it added a full frame of latency to every frame
 * (33 ms roundtrip -> 49 ms period = 20 fps, not 30). */
export function tickDelayMs(workMs: number, frameMs = 16): number {
  if (!Number.isFinite(workMs) || workMs <= 0) return frameMs;
  return Math.max(0, Math.round(frameMs - workMs));
}

export interface AdaptiveProfile {
  /** Cache key: hash of every component below. */
  key: string;
  components: AdaptiveProfileComponents;
  /** Quality ceiling tier the benchmark ran under. */
  tier: number;
  /** False after invalidation until a settled STATUS sample
   * is recorded (the re-benchmark). */
  benchmarked: boolean;
  /** Daemon effectiveQuality snapshot at benchmark time. */
  effectiveQuality: Record<string, number> | null;
  /** Daemon frame-time EMA (ms) at benchmark time. */
  frameMsEma: number | null;
}

/** Deterministic non-crypto cache-key hash (FNV-1a 32-bit,
 * two seeds) over the components in fixed order. */
export function adaptiveProfileKey(c: AdaptiveProfileComponents): string {
  const text = [
    c.hardware,
    c.gameVersion,
    c.engineVersion,
    c.driver,
    c.resolution,
    c.refreshRate,
    c.hdr,
    c.vrr,
  ].join("\u0000");
  const fnv = (seed: number): string => {
    let hash = seed >>> 0;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i) & 0xff;
      hash = Math.imul(hash, 0x01000193) >>> 0;
      hash ^= (text.charCodeAt(i) >> 8) & 0xff;
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, "0");
  };
  return fnv(0x811c9dc5) + fnv(0x1000193);
}

/** Resolve the cached profile for these components. A key
 * mismatch (any component changed) or a ceiling-tier change
 * invalidates the benchmark: a fresh un-benchmarked profile
 * replaces the cache and the caller persists it; the daemon
 * adaptive walk then re-benchmarks from the ceiling and
 * recordAdaptiveBenchmark stores the settled result. */
export function resolveAdaptiveProfile(
  career: Career,
  components: AdaptiveProfileComponents,
): { profile: AdaptiveProfile; cacheHit: boolean } {
  const key = adaptiveProfileKey(components);
  const tier = qualityTier(career.wetQuality);
  const cached = career.adaptiveProfile;
  if (cached && cached.key === key && cached.tier === tier) {
    return { profile: cached, cacheHit: true };
  }
  const profile: AdaptiveProfile = {
    key,
    components: { ...components },
    tier,
    benchmarked: false,
    effectiveQuality: null,
    frameMsEma: null,
  };
  career.adaptiveProfile = profile;
  return { profile, cacheHit: false };
}

/** Record a settled daemon STATUS sample as the benchmark for
 * the current components. Refuses (returns false) when the
 * sample's components no longer match the cached key, so a
 * stale sample can never bless a changed setup. Returns true
 * only when the stored benchmark materially changed (caller
 * persists then, not on every poll). */
export function recordAdaptiveBenchmark(
  career: Career,
  components: AdaptiveProfileComponents,
  sample: {
    effectiveQuality?: Record<string, unknown> | null;
    frameMsEma?: number | null;
  },
): boolean {
  const profile = career.adaptiveProfile;
  if (!profile || profile.key !== adaptiveProfileKey(components)) return false;
  if (!sample.effectiveQuality || typeof sample.frameMsEma !== "number")
    return false;
  if (!Number.isFinite(sample.frameMsEma) || sample.frameMsEma <= 0)
    return false;
  const effective: Record<string, number> = {};
  for (const [name, value] of Object.entries(sample.effectiveQuality)) {
    if (typeof value === "number" && Number.isFinite(value))
      effective[name] = value;
  }
  if (Object.keys(effective).length === 0) return false;
  const changed =
    !profile.benchmarked ||
    JSON.stringify(profile.effectiveQuality) !== JSON.stringify(effective);
  profile.benchmarked = true;
  profile.effectiveQuality = effective;
  profile.frameMsEma = sample.frameMsEma;
  return changed;
}

/** Spot-shadow allocation by tier. Sums to the engine
 * v0.12.0 tier preset's spotShadowCount (2/4/8, shadow
 * atlas): both player headlights always cast; streetlights
 * join from tier 0 and fill the atlas at tier 2. */
export function shadowSpotPlan(tier: number): {
  streetlights: number;
  headlights: number;
} {
  if (tier <= 0) return { streetlights: 1, headlights: 1 };
  if (tier >= 2) return { streetlights: 6, headlights: 2 };
  return { streetlights: 2, headlights: 2 };
}

export interface RealismLightOptions {
  /** Engine quality tier 0/1/2 (qualityTier of the setting). */
  tier: number;
  /** Monotonic frame counter (temporal jitter phase). */
  frameIndex?: number;
  /** World Y of the ground plane (planar reflection/height fog). */
  groundY?: number;
  /** Mark this many leading spots shadow-casting (Hartford rig:
   * its spots are the player headlights; the city rig flags
   * its own streetlight/headlight spots and omits this). */
  shadowHeadlightSpots?: number;
  /** Adaptive/DRS frame-time target (ms) from the display
   * refresh (drsTargetMs); defaults to the 33.3 baseline. */
  adaptiveTargetMs?: number;
  /** 1.6.0 adaptive knobs UI: explicit user feature toggles. */
  knobs?: AdaptiveKnobs;
  /** Player speed (m/s): motion-blur shutter widens with
   * speed (0.5 at rest -> 0.85 flat-out) so the world
   * streaks harder the faster you go. Omitted = 0.5. */
  speedMps?: number;
}

/** Engine v0.12.0 increment-2 quality knobs per tier:
 * clustered forward lighting (256 point+spot lights,
 * frustum-cluster assignment) with its per-cluster cap and
 * spot shadow atlas, probe-GI irradiance grid, and SSR
 * (resolution scale + march steps). Values mirror the engine
 * tier presets (renderQualityForTier) and are pinned here
 * explicitly so the game's quality contract is visible and
 * testable; strengths ride on SceneLights (probeGiStrength
 * 0..2, ssrStrength 0..1, parsed by the daemon protocol).
 * Tier 0 keeps every feature real at reduced cost, matching
 * the adaptive walk's never-disable rule. */
export function engineQualityKnobs(tier: number): {
  clustered: boolean;
  maxClusterLights: number;
  shadowAtlasSize: number;
  probeGi: boolean;
  ssrScale: number;
  ssrSteps: number;
  probeGiStrength: number;
  ssrStrength: number;
} {
  const t = qualityTier(tier);
  if (t <= 0)
    return {
      clustered: true, maxClusterLights: 16, shadowAtlasSize: 1024,
      probeGi: true, ssrScale: 0.5, ssrSteps: 24,
      probeGiStrength: 0.6, ssrStrength: 0.4,
    };
  if (t >= 2)
    return {
      clustered: true, maxClusterLights: 64, shadowAtlasSize: 4096,
      probeGi: true, ssrScale: 1, ssrSteps: 64,
      probeGiStrength: 1.0, ssrStrength: 0.85,
    };
  return {
    clustered: true, maxClusterLights: 32, shadowAtlasSize: 2048,
    probeGi: true, ssrScale: 0.5, ssrSteps: 48,
    probeGiStrength: 0.85, ssrStrength: 0.65,
  };
}


/** Engine v0.13.0 world knobs per tier, mirroring the Rust
 * `for_tier` presets exactly (terrain.rs TerrainQuality,
 * water_sky.rs WaterSkyQuality, vegetation.rs
 * VegetationQuality, crowd_traffic.rs CrowdTrafficConfig,
 * streaming_maturity.rs StreamingQuality at pin 2da7f554).
 * The daemon protocol does not yet parse these fields, so
 * they drive game-side decisions today (terrain/water height
 * sampling below, crowd/traffic caps, streaming budgets in
 * the adaptive UI) and are the pinned contract the protocol
 * wiring must match — never claimed as daemon-rendered. */
export function engineWorldKnobs(tier: number) {
  const t = qualityTier(tier);
  if (t <= 0)
    return {
      terrain: { baseResolution: 33, lodDistanceScale: 0.6, morphFraction: 0.2, skirtDepthM: 4, maxSplatLayers: 3 },
      waterSky: { maxGerstnerWaves: 2, maxDetailWaves: 2, gerstnerEnabled: false, reflectionScale: 0.25, fogInscatterEnabled: false },
      vegetation: { densityFactor: 0.35, fullDistanceM: 35, billboardDistanceM: 120, maxInstances: 20000, flutterEnabled: false },
      crowdTraffic: { maxVehicles: 24, maxPedestrians: 40, spawnRadius: 120, despawnRadius: 170, densityScale: 0.5, pedestrianAvoidance: false },
      streaming: { textureBudgetBytes: 128 * 1024 * 1024, uploadBytesPerFrame: 2 * 1024 * 1024, hlodErrorThresholdPx: 4, hlodAtlasCapPx: 1024, mipBias: 1, prefetchLookaheadS: 3, maxPrefetchRequests: 8, hizEnabled: true },
    };
  if (t >= 2)
    return {
      terrain: { baseResolution: 129, lodDistanceScale: 1.5, morphFraction: 0.3, skirtDepthM: 8, maxSplatLayers: 6 },
      waterSky: { maxGerstnerWaves: 8, maxDetailWaves: 8, gerstnerEnabled: true, reflectionScale: 1, fogInscatterEnabled: true },
      vegetation: { densityFactor: 1, fullDistanceM: 100, billboardDistanceM: 350, maxInstances: 150000, flutterEnabled: true },
      crowdTraffic: { maxVehicles: 96, maxPedestrians: 180, spawnRadius: 240, despawnRadius: 330, densityScale: 1, pedestrianAvoidance: true },
      streaming: { textureBudgetBytes: 1024 * 1024 * 1024, uploadBytesPerFrame: 24 * 1024 * 1024, hlodErrorThresholdPx: 1, hlodAtlasCapPx: 4096, mipBias: -0.5, prefetchLookaheadS: 8, maxPrefetchRequests: 64, hizEnabled: true },
    };
  return {
    terrain: { baseResolution: 65, lodDistanceScale: 1, morphFraction: 0.25, skirtDepthM: 6, maxSplatLayers: 4 },
    waterSky: { maxGerstnerWaves: 4, maxDetailWaves: 4, gerstnerEnabled: true, reflectionScale: 0.5, fogInscatterEnabled: true },
    vegetation: { densityFactor: 0.65, fullDistanceM: 60, billboardDistanceM: 220, maxInstances: 60000, flutterEnabled: true },
    crowdTraffic: { maxVehicles: 48, maxPedestrians: 90, spawnRadius: 180, despawnRadius: 250, densityScale: 0.75, pedestrianAvoidance: true },
    streaming: { textureBudgetBytes: 384 * 1024 * 1024, uploadBytesPerFrame: 8 * 1024 * 1024, hlodErrorThresholdPx: 2, hlodAtlasCapPx: 2048, mipBias: 0, prefetchLookaheadS: 5, maxPrefetchRequests: 24, hizEnabled: true },
  };
}

/** Deterministic county-outskirts terrain height (metres):
 * 3-octave value noise, flat (0) inside the downtown radius
 * so Hartford streets stay level, rising to rolling hills
 * outside it. Same seed-free analytic form every machine —
 * cook/runtime agree, matching terrain.rs determinism. */
export function terrainHeightAt(x: number, z: number): number {
  const r = Math.hypot(x, z);
  const blend = Math.min(1, Math.max(0, (r - 420) / 380));
  if (blend <= 0) return 0;
  const n =
    Math.sin(x * 0.0041 + 1.7) * Math.cos(z * 0.0037 - 0.6) * 14 +
    Math.sin(x * 0.0113 - 0.4) * Math.cos(z * 0.0091 + 2.1) * 6 +
    Math.sin((x + z) * 0.027) * 2;
  return Math.max(0, n) * blend * blend;
}

/** River/water surface height: Gerstner-style sum of waves,
 * wave count from the tier's waterSky knobs (tier 0 sine
 * height only, matching gerstnerEnabled=false). */
export function waterHeightAt(x: number, z: number, timeS: number, tier: number): number {
  const k = engineWorldKnobs(tier).waterSky;
  const waves = k.gerstnerEnabled ? k.maxGerstnerWaves : k.maxDetailWaves;
  let h = 0;
  for (let i = 0; i < waves; i++) {
    const f = 0.08 * (i + 1);
    const amp = 0.09 / (i + 1);
    h += amp * Math.sin(x * f + timeS * (1.1 + i * 0.23) + z * f * 0.7);
  }
  return h;
}

/** Crowd/traffic population caps actually spawned at a tier:
 * engine caps scaled by densityScale (crowd_traffic.rs
 * effective_max_*), never above the tier cap. */
export function crowdTrafficPlan(tier: number): { vehicles: number; pedestrians: number; spawnRadius: number; despawnRadius: number } {
  const c = engineWorldKnobs(tier).crowdTraffic;
  return {
    vehicles: Math.round(c.maxVehicles * Math.min(1, c.densityScale)),
    pedestrians: Math.round(c.maxPedestrians * Math.min(1, c.densityScale)),
    spawnRadius: c.spawnRadius,
    despawnRadius: c.despawnRadius,
  };
}

/** The intentional wet-night look, applied explicitly to any
 * night rig (city or Hartford): quality preset + adaptive
 * ceiling, ground plane, clearcoat paint, height fog,
 * exposure/wetness/bloom, planar + volumetric switches and
 * the motion-blur shutter. Tier 0 is the dry/fast variant:
 * wetness and planar off, everything else still real. */
export function applyRealismLights(
  lights: SceneLights,
  opts: RealismLightOptions,
): SceneLights {
  const resolved = opts.knobs ? resolveAdaptiveKnobs(opts.knobs, opts.tier) : null;
  const tier = resolved ? resolved.ceilingTier : qualityTier(opts.tier);
  const wet = tier > 0;
  const knobs = engineQualityKnobs(tier);
  if (resolved) {
    if (!resolved.ssr) { knobs.ssrScale = 0.25; knobs.ssrSteps = 12; knobs.ssrStrength = 0; }
    if (!resolved.probeGi) { knobs.probeGi = false; knobs.probeGiStrength = 0; }
    if (!resolved.clustered) { knobs.clustered = false; knobs.maxClusterLights = 8; }
  }
  const out: SceneLights = {
    ...lights,
    quality: {
      ...(renderQualityForTier(tier) as RenderQuality),
      clustered: knobs.clustered,
      maxClusterLights: knobs.maxClusterLights,
      shadowAtlasSize: knobs.shadowAtlasSize,
      probeGi: knobs.probeGi,
      ssrScale: knobs.ssrScale,
      ssrSteps: knobs.ssrSteps,
    },
    probeGiStrength: knobs.probeGiStrength,
    ssrStrength: knobs.ssrStrength,
    adaptive: {
      enabled: true,
      targetMs: resolved ? Math.min(opts.adaptiveTargetMs ?? 33.3, resolved.targetMs)
        : opts.adaptiveTargetMs ?? 33.3,
      // App owns resolution (quantized grid + dwell);
      // daemon DRS off so the two never multiply.
      drs: false,
    },
    groundY: opts.groundY ?? 0,
    // Visual overhaul (2026-12-30): full clearcoat at low
    // roughness so paint mirrors the neon; exposure/bloom/
    // volumetric lifted and the fog warmed toward sodium/
    // neon haze — the old rig crushed to black between pools.
    clearcoat: wet
      ? { amount: 1.0, roughness: 0.04 }
      : { amount: 0.5, roughness: 0.12 },
    exposure: lights.exposure ?? 1.3,
    wetness: wet ? 0.92 : 0,
    bloom: wet ? 0.7 : 0,
    fog: {
      color: lights.fog?.color ?? [0.055, 0.06, 0.11],
      density: lights.fog?.density ?? 0.0055,
      // Fog hugs the wet street: density falls exp(-0.055*h)
      // above groundY, so rooftops clear while the road
      // stays in the haze the volumetrics march through.
      // v0.13 water_sky: height fog; inscatter tiers hug lower.
      heightFalloff: engineWorldKnobs(tier).waterSky.fogInscatterEnabled ? 0.055 : 0.035,
    },
    planar: { enabled: wet, budgetMs: opts.adaptiveTargetMs ?? 33.3 },
    volumetric: { strength: wet ? 1.0 : 0.5 },
    // Shutter widens with speed: 180-degree at rest, ~0.85
    // (long streaks) at 50+ m/s. Speed feel, not a toggle.
    motionBlurShutter:
      0.5 + Math.min(0.35, Math.max(0, opts.speedMps ?? 0) * 0.007),
  };
  if (opts.frameIndex !== undefined) out.frameIndex = opts.frameIndex;
  if (opts.shadowHeadlightSpots !== undefined && out.spots) {
    const count = Math.max(
      0,
      Math.min(opts.shadowHeadlightSpots, out.spots.length),
    );
    out.spots = out.spots.map((spot, i) =>
      i < count ? { ...spot, shadow: true } : spot,
    );
  }
  return out;
}

// ------------------------------------------------------------------
// Events
// ------------------------------------------------------------------

export type RaceMode = "circuit" | "sprint" | "drift" | "drag";

export interface RaceEvent {
  id: string;
  name: string;
  mode: RaceMode;
  laps: number;
  aiCount: number;
  /** AI skill 0..1 (throttle/line quality + car spec scale). */
  aiSkill: number;
  /** Base payout for winning; positions scale down from it. */
  reward: number;
  repReward: number;
  /** Career level required. */
  levelReq: number;
  /** Drift target score (drift mode). */
  targetScore?: number;
  blurb: string;
}

export const EVENTS: RaceEvent[] = [
  {
    id: "neon-circuit",
    name: "Neon Circuit",
    mode: "circuit",
    laps: 2,
    aiCount: 5,
    aiSkill: 0.62,
    reward: 2200,
    repReward: 90,
    levelReq: 1,
    blurb: "Two laps of the inner ring. Learn the city.",
  },
  {
    id: "boulevard-sprint",
    name: "Boulevard Sprint",
    mode: "sprint",
    laps: 1,
    aiCount: 5,
    aiSkill: 0.66,
    reward: 2600,
    repReward: 110,
    levelReq: 1,
    blurb: "South-west to north-east, through the centre.",
  },
  {
    id: "plaza-drift",
    name: "Plaza Drift",
    mode: "drift",
    laps: 1,
    aiCount: 0,
    aiSkill: 0,
    reward: 2400,
    repReward: 100,
    levelReq: 1,
    targetScore: 8000,
    blurb: "120 seconds sideways in the drift plaza.",
  },
  {
    id: "south-drag",
    name: "South Drag",
    mode: "drag",
    laps: 1,
    aiCount: 1,
    aiSkill: 0.7,
    reward: 1800,
    repReward: 80,
    levelReq: 1,
    blurb: "400 m on the south boulevard. Nail the launch and shifts.",
  },
  {
    id: "ring-pro",
    name: "Ring Circuit Pro",
    mode: "circuit",
    laps: 3,
    aiCount: 5,
    aiSkill: 0.82,
    reward: 5200,
    repReward: 220,
    levelReq: 2,
    blurb: "Three laps, faster field, traffic stays home.",
  },
  {
    id: "crosstown-2",
    name: "Cross Town Sprint II",
    mode: "sprint",
    laps: 1,
    aiCount: 5,
    aiSkill: 0.86,
    reward: 5800,
    repReward: 240,
    levelReq: 2,
    blurb: "The sprint again — they brought better cars.",
  },
  {
    id: "drift-kings",
    name: "Drift Kings",
    mode: "drift",
    laps: 1,
    aiCount: 0,
    aiSkill: 0,
    reward: 6000,
    repReward: 260,
    levelReq: 3,
    targetScore: 18000,
    blurb: "Chain it or lose it. 18000 points.",
  },
  {
    id: "midnight-drag",
    name: "Midnight Drag Final",
    mode: "drag",
    laps: 1,
    aiCount: 1,
    aiSkill: 0.94,
    reward: 7500,
    repReward: 320,
    levelReq: 3,
    blurb: "One rival, one strip, no excuses.",
  },
];

export function routeForMode(mode: RaceMode): Checkpoint[] {
  switch (mode) {
    case "circuit":
      return circuitRoute();
    case "sprint":
      return sprintRoute();
    case "drift":
      return driftRoute();
    case "drag":
      return dragRoute();
  }
}

// ------------------------------------------------------------------
// Racers, AI, traffic, race state
// ------------------------------------------------------------------

const AI_NAMES = ["Mika", "Dre", "Sable", "Rook", "Vega", "Onyx", "Juno", "Kaito"];
const AI_PAINTS = [1, 3, 4, 5, 6, 8, 9, 10];

export interface Racer {
  name: string;
  isPlayer: boolean;
  vehicle: Vehicle;
  spec: VehicleSpec;
  car: CarDef;
  setup: CarSetup;
  /** Next checkpoint index + completed laps. */
  gate: number;
  lap: number;
  finished: boolean;
  finishTime: number;
  /** Lateral line offset for AI variety (-3..3). */
  lineOffset: number;
  skill: number;
  nearMissCooldown: number;
}

export interface TrafficCar {
  vehicle: Vehicle;
  spec: VehicleSpec;
  car: CarDef;
  setup: CarSetup;
  /** Current travel heading (cardinal) + lane line index. */
  heading: number;
  speedTarget: number;
  honkCooldown: number;
}

export type RacePhase = "countdown" | "racing" | "finished";

export interface RaceState {
  event: RaceEvent;
  phase: RacePhase;
  countdown: number;
  time: number;
  racers: Racer[];
  traffic: TrafficCar[];
  route: Checkpoint[];
  /** Player drift scoring. */
  driftScore: number;
  driftChain: number;
  driftChainTimer: number;
  driftBestChain: number;
  nearMisses: number;
  /** Transient HUD message + expiry time. */
  message: string;
  messageUntil: number;
  /** Drag launch quality for the player. */
  launchQuality: string;
  accumulator: number;
  rngState: number;
}

function rngNext(state: RaceState): number {
  state.rngState = (Math.imul(state.rngState, 1103515245) + 12345) & 0x7fffffff;
  return state.rngState / 0x7fffffff;
}

const angleDiff = (a: number, b: number): number => {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d <= -Math.PI) d += Math.PI * 2;
  return d;
};

/** Grid slot behind the start gate, staggered two-wide. */
function gridSlot(route: Checkpoint[], index: number): { x: number; z: number; heading: number } {
  const start = route[0];
  const fx = Math.sin(start.heading);
  const fz = Math.cos(start.heading);
  const rx = Math.cos(start.heading);
  const rz = -Math.sin(start.heading);
  const row = Math.floor(index / 2);
  const side = index % 2 === 0 ? -3.2 : 3.2;
  const back = 10 + row * 9;
  return {
    x: start.x - fx * back + rx * side,
    z: start.z - fz * back + rz * side,
    heading: start.heading,
  };
}

export function createRace(
  event: RaceEvent,
  career: Career,
  seed = 1234567,
): RaceState {
  const route = routeForMode(event.mode);
  const racers: Racer[] = [];
  const playerCar = carById(career.currentCar);
  const playerSetup = setupFor(career, career.currentCar);
  const total = 1 + event.aiCount;
  // Player starts mid-grid (drag: side by side).
  const playerSlot = event.mode === "drag" ? 0 : Math.min(3, total - 1);
  let aiIndex = 0;
  for (let slot = 0; slot < total; slot++) {
    const pos = gridSlot(route, slot);
    if (slot === playerSlot) {
      const vehicle = newVehicle(pos.x, pos.z, pos.heading, applyUpgrades(playerCar, playerSetup));
      vehicle.manualShift = career.manualShift || event.mode === "drag";
      racers.push({
        name: "You",
        isPlayer: true,
        vehicle,
        spec: applyUpgrades(playerCar, playerSetup),
        car: playerCar,
        setup: playerSetup,
        gate: 1 % route.length,
        lap: 0,
        finished: false,
        finishTime: 0,
        lineOffset: 0,
        skill: 1,
        nearMissCooldown: 0,
      });
    } else {
      const skill = event.aiSkill * (0.9 + ((aiIndex * 37) % 20) / 100);
      const car = CARS[aiIndex % CARS.length];
      const setup = defaultSetup();
      setup.paint = AI_PAINTS[aiIndex % AI_PAINTS.length];
      setup.neon = aiIndex % (NEONS.length - 1);
      setup.wheel = car.id === "accord" ? 3 : aiIndex % 3;
      setup.spoiler = aiIndex % 3;
      const spec = applyUpgrades(car, {
        ...setup,
        upgrades: {
          engine: Math.round(skill * 3),
          tires: Math.round(skill * 2),
          nitro: Math.round(skill * 2),
          weight: Math.round(skill * 2),
        },
      });
      racers.push({
        name: AI_NAMES[aiIndex % AI_NAMES.length],
        isPlayer: false,
        vehicle: newVehicle(pos.x, pos.z, pos.heading, spec),
        spec,
        car,
        setup,
        gate: 1 % route.length,
        lap: 0,
        finished: false,
        finishTime: 0,
        lineOffset: ((aiIndex * 53) % 7) - 3,
        skill,
        nearMissCooldown: 0,
      });
      aiIndex++;
    }
  }
  const state: RaceState = {
    event,
    phase: "countdown",
    countdown: 3.2,
    time: 0,
    racers,
    traffic: [],
    route,
    driftScore: 0,
    driftChain: 0,
    driftChainTimer: 0,
    driftBestChain: 0,
    nearMisses: 0,
    message: "",
    messageUntil: 0,
    launchQuality: "",
    accumulator: 0,
    rngState: seed,
  };
  if (event.mode === "circuit" || event.mode === "sprint") {
    state.traffic = createTraffic(state, 8);
  } else if (event.mode === "drift") {
    state.traffic = createTraffic(state, 4);
  }
  return state;
}

export function createTraffic(state: RaceState, count: number): TrafficCar[] {
  const traffic: TrafficCar[] = [];
  for (let i = 0; i < count; i++) {
    const vertical = rngNext(state) < 0.5;
    const line = 1 + Math.floor(rngNext(state) * 6);
    const along = -220 + rngNext(state) * 440;
    const dir = rngNext(state) < 0.5 ? 0 : Math.PI;
    const heading = vertical ? dir : dir + Math.PI / 2;
    const rx = Math.cos(heading);
    const rz = -Math.sin(heading);
    const x = vertical ? roadLine(line) + rx * LANE_OFFSET : along;
    const z = vertical ? along : roadLine(line) + rz * LANE_OFFSET;
    const car = CARS[i % CARS.length];
    const setup = defaultSetup(car.id);
    if (car.id !== "accord") setup.wheel = i % 3;
    setup.paint = [8, 7, 9, 2][i % 4];
    setup.neon = NEONS.length - 1; // off
    const spec = { ...car.spec, engineAccel: 8, topSpeedScale: 0.5 };
    traffic.push({
      vehicle: newVehicle(x, z, heading, spec),
      spec,
      car,
      setup,
      heading,
      speedTarget: 9 + rngNext(state) * 5,
      honkCooldown: 0,
    });
  }
  return traffic;
}

/** AI driver input: pure-pursuit toward the next gate with a
 * lateral line offset, curvature braking, traffic avoidance and
 * honest mild rubber-banding (±8% pace by gap to the player). */
export function aiInput(
  state: RaceState,
  racer: Racer,
  playerProgress: number,
  racerProgress: number,
): VehicleInput {
  const v = racer.vehicle;
  const gate = state.route[racer.gate];
  const rx = Math.cos(gate.heading);
  const rz = -Math.sin(gate.heading);
  let tx = gate.x + rx * racer.lineOffset;
  let tz = gate.z + rz * racer.lineOffset;
  // Avoid a car directly ahead: shift the target sideways.
  for (const other of state.racers) {
    if (other === racer) continue;
    const dx = other.vehicle.x - v.x;
    const dz = other.vehicle.z - v.z;
    const dist = Math.hypot(dx, dz);
    const [fx, fz] = vehicleForward(v);
    if (dist < 11 && dx * fx + dz * fz > 4) {
      const [orx, orz] = vehicleRight(v);
      const side = dx * orx + dz * orz > 0 ? -3.4 : 3.4;
      tx += rx * side;
      tz += rz * side;
    }
  }
  const desired = Math.atan2(tx - v.x, tz - v.z);
  const diff = angleDiff(desired, v.heading);
  // Engine steer +1 = right = heading decreases, so a
  // desired heading increase (left) needs negative steer.
  const steer = Math.max(-1, Math.min(1, -diff * 1.7));
  const speed = vehicleSpeed(v);
  // Target speed by how sharp the turn at the gate is.
  const nextGate = state.route[(racer.gate + 1) % state.route.length];
  const turn = Math.abs(angleDiff(nextGate.heading, gate.heading));
  const distGate = Math.hypot(gate.x - v.x, gate.z - v.z);
  let targetSpeed = 62 * (0.72 + racer.skill * 0.38);
  if (turn > 0.6 && distGate < 70) {
    targetSpeed = Math.min(targetSpeed, 17 + racer.skill * 9 + distGate * 0.35);
  }
  if (Math.abs(diff) > 0.55) targetSpeed = Math.min(targetSpeed, 15);
  // Rubber-band: honest, capped, and named in the help screen.
  const gap = playerProgress - racerProgress;
  targetSpeed *= 1 + Math.max(-0.08, Math.min(0.08, gap / 900));
  const throttle = speed < targetSpeed ? 1 : 0.15;
  const brake = speed > targetSpeed + 6 ? 0.85 : 0;
  const nitro =
    Math.abs(diff) < 0.12 && speed > 24 && v.nitro > 1.2 && gap > 30;
  return {
    steer,
    throttle,
    brake,
    handbrake: false,
    nitro,
    shiftUp: false,
    shiftDown: false,
  };
}

/** Traffic driver: lane following with intersection turns and
 * braking for anything ahead in the lane. */
export function trafficInput(
  state: RaceState,
  car: TrafficCar,
  obstacles: Vehicle[],
): VehicleInput {
  const v = car.vehicle;
  const fx = Math.sin(car.heading);
  const fz = Math.cos(car.heading);
  // Turn at intersections (deterministic per car via rng).
  const nearX = Math.abs(v.x - roadLine(nearestLine(v.x))) < 3;
  const nearZ = Math.abs(v.z - roadLine(nearestLine(v.z))) < 3;
  if (nearX && nearZ && rngNext(state) < 0.006) {
    car.heading += (rngNext(state) < 0.5 ? 1 : -1) * (Math.PI / 2);
    // Snap back into the correct lane after the turn.
    const rx = Math.cos(car.heading);
    const rz = -Math.sin(car.heading);
    if (Math.abs(Math.sin(car.heading)) < 0.5) {
      v.x = roadLine(nearestLine(v.x)) + rx * LANE_OFFSET;
    } else {
      v.z = roadLine(nearestLine(v.z)) + rz * LANE_OFFSET;
    }
  }
  // Keep to the lane centre.
  const rx = Math.cos(car.heading);
  const rz = -Math.sin(car.heading);
  const laneX =
    Math.abs(Math.sin(car.heading)) < 0.5
      ? roadLine(nearestLine(v.x)) + rx * LANE_OFFSET
      : v.x + fx * 30;
  const laneZ =
    Math.abs(Math.sin(car.heading)) < 0.5
      ? v.z + fz * 30
      : roadLine(nearestLine(v.z)) + rz * LANE_OFFSET;
  const desired = Math.atan2(laneX - v.x, laneZ - v.z);
  const steer = Math.max(-1, Math.min(1, -angleDiff(desired, v.heading) * 2.2));
  let target = car.speedTarget;
  for (const other of obstacles) {
    const dx = other.x - v.x;
    const dz = other.z - v.z;
    const ahead = dx * fx + dz * fz;
    const side = Math.abs(dx * rx + dz * rz);
    if (ahead > 0 && ahead < 15 && side < 2.6) {
      target = Math.min(target, Math.max(0, (ahead - 6) * 0.9));
    }
  }
  const speed = vehicleSpeed(v);
  return {
    steer,
    throttle: speed < target ? 0.75 : 0,
    brake: speed > target + 2 ? 0.8 : 0,
    handbrake: false,
    nitro: false,
    shiftUp: false,
    shiftDown: false,
  };
}

/** Race progress in metres-equivalent for position ordering. */
export function racerProgress(state: RaceState, racer: Racer): number {
  const gate = state.route[racer.gate];
  const dist = Math.hypot(gate.x - racer.vehicle.x, gate.z - racer.vehicle.z);
  const gatesDone = racer.lap * state.route.length + racer.gate;
  return gatesDone * 1000 - dist;
}

export function racePositions(state: RaceState): Racer[] {
  return [...state.racers].sort((a, b) => {
    if (a.finished && b.finished) return a.finishTime - b.finishTime;
    if (a.finished) return -1;
    if (b.finished) return 1;
    return racerProgress(state, b) - racerProgress(state, a);
  });
}

export function playerRacer(state: RaceState): Racer {
  return state.racers.find((r) => r.isPlayer) ?? state.racers[0];
}

export interface StepEvents {
  impact: number;
  checkpoint: boolean;
  lapDone: boolean;
  nearMiss: boolean;
  horn: boolean;
  finished: boolean;
}

/** One fixed step with collision, subdivided so a fast car
 * never travels more than ~0.4 m between collision resolves:
 * at top speed a single 1/60 step is ~1.25 m, enough to jump
 * clean over a pole/cone collider (tunnelling read as
 * drive-through) or bury the nose in a facade before the
 * push-out. Boxes = buildings/perimeter/parked; polygons =
 * props, storefronts, arch legs, real footprints. */
export function stepAndCollide(
  vehicle: Vehicle,
  spec: VehicleSpec,
  input: VehicleInput,
  ground: (x: number, z: number) => number,
  step: number,
  boxesNear: (x: number, z: number) => [number, number, number, number][],
  polysNear: (x: number, z: number) => CollisionPolygon[] = () => [],
): { strength: number; normal: [number, number] } {
  const speed = Math.hypot(vehicle.vx, vehicle.vz);
  const sub = Math.max(1, Math.min(4, Math.ceil((speed * step) / 0.4)));
  let strongest = { strength: 0, normal: [0, 0] as [number, number] };
  for (let i = 0; i < sub; i++) {
    stepVehicle(vehicle, spec, input, ground, step / sub);
    const hitBox = collideVehicleAabbs(
      vehicle,
      spec,
      boxesNear(vehicle.x, vehicle.z),
    );
    const hitPoly = collideVehiclePolygons(
      vehicle,
      spec,
      polysNear(vehicle.x, vehicle.z),
    );
    if (hitBox.strength > strongest.strength) strongest = hitBox;
    if (hitPoly.strength > strongest.strength) strongest = hitPoly;
  }
  return strongest;
}

/** Advance the race by real dt (fixed-step accumulator inside).
 * `boxesNear(x,z)` supplies collision boxes from the caller's
 * spatial index. */
export function stepRace(
  state: RaceState,
  city: City,
  playerInput: VehicleInput,
  dt: number,
  boxesNear: (x: number, z: number) => [number, number, number, number][],
  polysNear: (x: number, z: number) => CollisionPolygon[] = () => [],
): StepEvents {
  const events: StepEvents = {
    impact: 0,
    checkpoint: false,
    lapDone: false,
    nearMiss: false,
    horn: false,
    finished: false,
  };
  state.accumulator = Math.min(state.accumulator + dt, 0.12);
  const ground = (x: number, z: number): number => cityGroundHeight(city, x, z);
  while (state.accumulator >= VEHICLE_FIXED_DT) {
    state.accumulator -= VEHICLE_FIXED_DT;
    const step = VEHICLE_FIXED_DT;
    if (state.phase === "countdown") {
      state.countdown -= step;
      // Revving on the grid; launch quality judged at GO.
      const player = playerRacer(state);
      player.vehicle.rpm = 900 + playerInput.throttle * 5200;
      if (state.countdown <= 0) {
        state.phase = "racing";
        if (state.event.mode === "drag") {
          const rpm = player.vehicle.rpm;
          state.launchQuality =
            rpm > 4200 && rpm < 5600
              ? "Perfect launch!"
              : rpm >= 5600
                ? "Wheelspin — too much rev"
                : "Bogged down — more rev";
          if (state.launchQuality.startsWith("Perfect")) {
            player.vehicle.nitro = Math.min(
              player.spec.nitroCapacity,
              player.vehicle.nitro + 1.5,
            );
          }
        }
        state.message = "GO!";
        state.messageUntil = state.time + 1.2;
      }
      continue;
    }
    if (state.phase === "finished") break;
    state.time += step;
    const player = playerRacer(state);
    const playerProgress = racerProgress(state, player);
    // Drift timer for drift mode: 120 s.
    if (state.event.mode === "drift" && state.time >= 120 && !player.finished) {
      player.finished = true;
      player.finishTime = state.time;
      state.phase = "finished";
      events.finished = true;
    }
    for (const racer of state.racers) {
      if (racer.finished && !racer.isPlayer) {
        // Finished AI keeps cruising slowly.
        stepVehicle(
          racer.vehicle,
          racer.spec,
          { ...playerInput, steer: 0, throttle: 0.25, brake: 0, handbrake: false, nitro: false },
          ground,
          step,
        );
        continue;
      }
      const input = racer.isPlayer
        ? playerInput
        : aiInput(state, racer, playerProgress, racerProgress(state, racer));
      const hit = stepAndCollide(
        racer.vehicle,
        racer.spec,
        input,
        ground,
        step,
        boxesNear,
        polysNear,
      );
      if (racer.isPlayer && hit.strength > events.impact) events.impact = hit.strength;
      // Checkpoint progress.
      const gate = state.route[racer.gate];
      const dist = Math.hypot(gate.x - racer.vehicle.x, gate.z - racer.vehicle.z);
      if (dist < 17 && !racer.finished) {
        racer.gate += 1;
        if (racer.isPlayer) events.checkpoint = true;
        if (racer.gate >= state.route.length) {
          racer.gate = 0;
          racer.lap += 1;
          if (racer.isPlayer) events.lapDone = true;
          if (
            state.event.mode === "circuit" &&
            racer.lap >= state.event.laps
          ) {
            racer.finished = true;
            racer.finishTime = state.time;
          }
        }
        if (
          (state.event.mode === "sprint" || state.event.mode === "drag") &&
          racer.lap >= 1
        ) {
          racer.finished = true;
          racer.finishTime = state.time;
        }
        if (racer.isPlayer && racer.finished) {
          state.phase = "finished";
          events.finished = true;
        }
      }
    }
    // Car-vs-car contact.
    for (let i = 0; i < state.racers.length; i++) {
      for (let j = i + 1; j < state.racers.length; j++) {
        const a = state.racers[i];
        const b = state.racers[j];
        const hit = collideVehicles(a.vehicle, a.spec, b.vehicle, b.spec);
        if ((a.isPlayer || b.isPlayer) && hit.strength > events.impact) {
          events.impact = hit.strength;
        }
      }
    }
    // Traffic.
    const obstacles = state.racers.map((r) => r.vehicle);
    for (const car of state.traffic) {
      const input = trafficInput(state, car, obstacles);
      stepAndCollide(car.vehicle, car.spec, input, ground, step, boxesNear, polysNear);
      car.honkCooldown = Math.max(0, car.honkCooldown - step);
      const hit = collideVehicles(player.vehicle, player.spec, car.vehicle, car.spec);
      if (hit.strength > events.impact) events.impact = hit.strength;
      if (
        player.nearMissCooldown <= 0 &&
        isNearMiss(player.vehicle, car.vehicle.x, car.vehicle.z, car.vehicle.vx, car.vehicle.vz)
      ) {
        state.nearMisses += 1;
        player.nearMissCooldown = 2.5;
        player.vehicle.nitro = Math.min(
          player.spec.nitroCapacity,
          player.vehicle.nitro + 0.7,
        );
        events.nearMiss = true;
        state.message = "Near miss +nitro";
        state.messageUntil = state.time + 1.4;
        if (car.honkCooldown <= 0) {
          events.horn = true;
          car.honkCooldown = 4;
        }
      }
    }
    player.nearMissCooldown = Math.max(0, player.nearMissCooldown - step);
    // Drift scoring (all modes feed the chain; drift mode banks it).
    const pv = player.vehicle;
    if (pv.drifting) {
      const gain = Math.abs(pv.slipAngle) * vehicleSpeed(pv) * step * 14;
      state.driftChain += gain;
      state.driftChainTimer = 2.2;
    } else if (state.driftChain > 0) {
      state.driftChainTimer -= step;
      if (state.driftChainTimer <= 0 || events.impact > 7) {
        if (events.impact <= 7) {
          state.driftScore += Math.round(state.driftChain);
          state.driftBestChain = Math.max(state.driftBestChain, Math.round(state.driftChain));
          if (state.driftChain > 400) {
            state.message = `Drift banked +${Math.round(state.driftChain)}`;
            state.messageUntil = state.time + 1.6;
          }
        } else if (state.driftChain > 400) {
          state.message = "Chain lost — crash";
          state.messageUntil = state.time + 1.6;
        }
        state.driftChain = 0;
      }
    }
    // AI finishing ends nothing for the player; player finish or
    // drift timer ends the race (handled above).
  }
  return events;
}

export interface RaceResult {
  position: number;
  cash: number;
  rep: number;
  won: boolean;
}

/** Payout + career update at race end. Drift pays by score
 * fraction of target; position modes pay down the field. */
export function applyRaceResult(state: RaceState, career: Career): RaceResult {
  const positions = racePositions(state);
  const player = playerRacer(state);
  const position = positions.indexOf(player) + 1;
  let cash = 0;
  let rep = 0;
  let won = false;
  if (state.event.mode === "drift") {
    const target = state.event.targetScore ?? 8000;
    const frac = Math.min(1.4, state.driftScore / target);
    cash = Math.round(state.event.reward * frac);
    rep = Math.round(state.event.repReward * Math.min(1, frac));
    won = state.driftScore >= target;
    const prev = career.eventBest[state.event.id] ?? 0;
    career.eventBest[state.event.id] = Math.max(prev, state.driftScore);
    career.bestDrift = Math.max(career.bestDrift, state.driftScore);
  } else {
    const scale = [1, 0.62, 0.45, 0.32, 0.24, 0.18][Math.min(5, position - 1)];
    cash = Math.round(state.event.reward * scale);
    rep = Math.round(state.event.repReward * scale);
    won = position === 1;
    const prev = career.eventBest[state.event.id] ?? 99;
    career.eventBest[state.event.id] = Math.min(prev, position);
  }
  cash += state.nearMisses * 60;
  career.cash += cash;
  career.rep += rep;
  career.races += 1;
  if (won) career.wins += 1;
  return { position, cash, rep, won };
}

// ------------------------------------------------------------------
// Free roam
// ------------------------------------------------------------------

export interface RoamState {
  vehicle: Vehicle;
  spec: VehicleSpec;
  car: CarDef;
  setup: CarSetup;
  traffic: TrafficCar[];
  accumulator: number;
  rngState: number;
  nearMissCooldown: number;
}

export function createRoam(career: Career, city: City): RoamState {
  const car = carById(career.currentCar);
  const setup = setupFor(career, career.currentCar);
  const spec = applyUpgrades(car, setup);
  const state: RoamState = {
    vehicle: newVehicle(city.garage[0], city.garage[1] + 24, Math.PI, spec),
    spec,
    car,
    setup,
    traffic: [],
    accumulator: 0,
    rngState: 987654,
    nearMissCooldown: 0,
  };
  const fakeRace = { rngState: state.rngState } as RaceState;
  state.traffic = createTraffic(fakeRace, 10);
  state.rngState = fakeRace.rngState;
  return state;
}

export function stepRoam(
  state: RoamState,
  city: City,
  input: VehicleInput,
  dt: number,
  boxesNear: (x: number, z: number) => [number, number, number, number][],
  polysNear: (x: number, z: number) => CollisionPolygon[] = () => [],
): { impact: number; nearMiss: boolean; horn: boolean; shard: number } {
  const out = { impact: 0, nearMiss: false, horn: false, shard: -1 };
  state.accumulator = Math.min(state.accumulator + dt, 0.12);
  const ground = (x: number, z: number): number => cityGroundHeight(city, x, z);
  const fakeRace = { rngState: state.rngState } as RaceState;
  while (state.accumulator >= VEHICLE_FIXED_DT) {
    state.accumulator -= VEHICLE_FIXED_DT;
    const hit = stepAndCollide(
      state.vehicle,
      state.spec,
      input,
      ground,
      VEHICLE_FIXED_DT,
      boxesNear,
      polysNear,
    );
    out.impact = Math.max(out.impact, hit.strength);
    for (const car of state.traffic) {
      const tInput = trafficInput(fakeRace, car, [state.vehicle]);
      stepAndCollide(car.vehicle, car.spec, tInput, ground, VEHICLE_FIXED_DT, boxesNear, polysNear);
      car.honkCooldown = Math.max(0, car.honkCooldown - VEHICLE_FIXED_DT);
      const contact = collideVehicles(state.vehicle, state.spec, car.vehicle, car.spec);
      out.impact = Math.max(out.impact, contact.strength);
      if (
        state.nearMissCooldown <= 0 &&
        isNearMiss(state.vehicle, car.vehicle.x, car.vehicle.z, car.vehicle.vx, car.vehicle.vz)
      ) {
        state.nearMissCooldown = 2.5;
        state.vehicle.nitro = Math.min(state.spec.nitroCapacity, state.vehicle.nitro + 0.7);
        out.nearMiss = true;
        if (car.honkCooldown <= 0) {
          out.horn = true;
          car.honkCooldown = 4;
        }
      }
    }
    state.nearMissCooldown = Math.max(0, state.nearMissCooldown - VEHICLE_FIXED_DT);
  }
  state.rngState = fakeRace.rngState;
  return out;
}

/** Reset a car to the nearest road centre, aligned with it. */
export function resetToRoad(vehicle: Vehicle): void {
  const lineX = roadLine(nearestLine(vehicle.x));
  const lineZ = roadLine(nearestLine(vehicle.z));
  if (Math.abs(vehicle.x - lineX) < Math.abs(vehicle.z - lineZ)) {
    vehicle.x = lineX;
    vehicle.heading = vehicleLocalVelocity(vehicle)[0] < 0 ? Math.PI : 0;
  } else {
    vehicle.z = lineZ;
    vehicle.heading = Math.PI / 2;
  }
  vehicle.vx = 0;
  vehicle.vz = 0;
  vehicle.y = 0.42;
  vehicle.vy = 0;
  vehicle.grounded = true;
}

// ------------------------------------------------------------------
// Spatial index for collision boxes
// ------------------------------------------------------------------

export class BoxIndex {
  private cells = new Map<string, [number, number, number, number][]>();
  private cellSize: number;
  constructor(
    boxes: [number, number, number, number][],
    cellSize: number = CITY_PITCH,
  ) {
    this.cellSize = cellSize;
    for (const box of boxes) {
      const x0 = Math.floor(box[0] / cellSize);
      const x1 = Math.floor(box[2] / cellSize);
      const z0 = Math.floor(box[1] / cellSize);
      const z1 = Math.floor(box[3] / cellSize);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const key = cx + "," + cz;
          const list = this.cells.get(key) ?? [];
          list.push(box);
          this.cells.set(key, list);
        }
      }
    }
  }
  near(x: number, z: number): [number, number, number, number][] {
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    // A box spanning several cells is stored in each; dedupe
    // so it resolves once per step, not once per cell.
    const seen = new Set<[number, number, number, number]>();
    const out: [number, number, number, number][] = [];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = this.cells.get(cx + dx + "," + (cz + dz));
        if (!list) continue;
        for (const box of list) {
          if (seen.has(box)) continue;
          seen.add(box);
          out.push(box);
        }
      }
    }
    return out;
  }
}

/** Spatial index for footprint polygons (props, storefronts,
 * arch legs, Hartford buildings/parked/cook props). Same
 * cell discipline as BoxIndex; cell size is the caller's
 * density knob (city props are sparse, Hartford is not). */
export class PolygonIndex {
  private cells = new Map<string, CollisionPolygon[]>();
  private cellSize: number;
  constructor(polys: readonly CollisionPolygon[], cellSize: number = 48) {
    this.cellSize = cellSize;
    for (const poly of polys) {
      if (poly.length < 3) continue;
      let minX = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxZ = -Infinity;
      for (const [px, pz] of poly) {
        minX = Math.min(minX, px);
        minZ = Math.min(minZ, pz);
        maxX = Math.max(maxX, px);
        maxZ = Math.max(maxZ, pz);
      }
      const x0 = Math.floor(minX / cellSize);
      const x1 = Math.floor(maxX / cellSize);
      const z0 = Math.floor(minZ / cellSize);
      const z1 = Math.floor(maxZ / cellSize);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const key = cx + "," + cz;
          const list = this.cells.get(key) ?? [];
          list.push(poly);
          this.cells.set(key, list);
        }
      }
    }
  }
  near(x: number, z: number): CollisionPolygon[] {
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    const seen = new Set<CollisionPolygon>();
    const out: CollisionPolygon[] = [];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = this.cells.get(cx + dx + "," + (cz + dz));
        if (!list) continue;
        for (const poly of list) {
          if (seen.has(poly)) continue;
          seen.add(poly);
          out.push(poly);
        }
      }
    }
    return out;
  }
}

/** Rotated-rectangle footprint polygon. `heading` follows the
 * vehicle convention (forward = (sin, cos)); halfX is across,
 * halfZ along. Local offsets (dx across, dz along) place
 * sub-rects like arch/billboard legs. */
export function rectPolygon(
  x: number,
  z: number,
  heading: number,
  halfX: number,
  halfZ: number,
  dx = 0,
  dz = 0,
): CollisionPolygon {
  const fx = Math.sin(heading);
  const fz = Math.cos(heading);
  const rx = Math.cos(heading);
  const rz = -Math.sin(heading);
  const cx = x + rx * dx + fx * dz;
  const cz = z + rz * dx + fz * dz;
  const corners: [number, number][] = [];
  for (const [sx, sz] of [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ] as const) {
    corners.push([
      cx + rx * halfX * sx + fx * halfZ * sz,
      cz + rz * halfX * sx + fz * halfZ * sz,
    ]);
  }
  return corners;
}

// ------------------------------------------------------------------
// Scene building (static city stream + dynamic cars)
// ------------------------------------------------------------------

export function modelPath(file: string): string {
  return modelAssetPath(APP_ID, file);
}

const STATIC_RADIUS = 235;

// ------------------------------------------------------------------
// Parked cars (scene leap, 2026-12-29): deterministic curb
// parking along every road line so streets read inhabited, not
// empty. Slots every 11 m at the curb (offset 6.9 m, clear of
// the 4 m traffic lanes), seeded occupancy, none within 15 m
// of an intersection. Placements feed both the static scene
// (body + wheels, LOD by distance) and collision boxes, so a
// parked car is solid, never drive-through.
// ------------------------------------------------------------------

export interface ParkedCar {
  x: number;
  z: number;
  heading: number;
  model: string;
  paint: [number, number, number];
  wheel: number;
}

const PARKED_MODELS = ["car-sedan.glb", "car-hatch.glb", "car-coupe.glb"];

export function parkedCarPlacements(): ParkedCar[] {
  const out: ParkedCar[] = [];
  const hash = (a: number, b: number): number =>
    Math.abs(Math.sin(a * 127.1 + b * 311.7) * 43758.5453) % 1;
  for (let line = 0; line <= 7; line++) {
    for (const vertical of [true, false]) {
      for (const side of [-1, 1]) {
        for (let slot = 0; slot < 48; slot++) {
          const along = -CITY_HALF + 14 + slot * 11;
          // Keep intersections + crosswalks clear.
          let nearCross = false;
          for (let j = 0; j <= 7; j++) {
            if (Math.abs(along - roadLine(j)) < 15) nearCross = true;
          }
          if (nearCross) continue;
          const h = hash(line * 3 + (vertical ? 0 : 40) + side, slot);
          if (h > 0.38) continue;
          const curb = roadLine(line) + side * 6.9;
          const x = vertical ? curb : along;
          const z = vertical ? along : curb;
          // Face along the street, direction of the nearest lane.
          const heading = vertical
            ? side > 0
              ? 0
              : Math.PI
            : side > 0
              ? -Math.PI / 2
              : Math.PI / 2;
          out.push({
            x,
            z,
            heading,
            model: PARKED_MODELS[Math.floor(h * 7.9) % 3],
            paint: PAINTS[Math.floor(h * 23.7) % (PAINTS.length - 1)].rgb,
            wheel: Math.floor(h * 11.3) % 3,
          });
        }
      }
    }
  }
  return out;
}

/** AABBs for parked cars, merged into the city collision index
 * by the app (and tests) so parked cars are solid. */
export function parkedCarCollisionBoxes(): [number, number, number, number][] {
  return parkedCarPlacements().map((p) => {
    const vertical = Math.abs(Math.sin(p.heading)) < 0.5;
    const hx = vertical ? 1.05 : 2.3;
    const hz = vertical ? 2.3 : 1.05;
    return [p.x - hx, p.z - hz, p.x + hx, p.z + hz] as [
      number,
      number,
      number,
      number,
    ];
  });
}

// ------------------------------------------------------------------
// City street props: ONE placement list drives both the static
// scene meshes and their collision polygons, so a visible prop
// always collides and a collider always has a mesh (the old
// split — props rendered here, colliders nowhere — let the car
// drive through benches, bus stops, lamps and storefronts).
// Half extents are the authored GLB ground footprints shrunk
// ~5% so contact reads at the visible surface, never before it.
// ------------------------------------------------------------------

export interface CityProp {
  model: string;
  x: number;
  y: number;
  z: number;
  rotY: number;
  scale3?: [number, number, number];
  /** Stream gate centre + radius at quality 0 / quality > 0. */
  gateX: number;
  gateZ: number;
  radius: [number, number];
  /** Collider rects in local space: [dx, dz, halfX, halfZ]
   * (dx across, dz along the facing). Legs/posts are separate
   * rects so the open span between them stays drivable. */
  rects: [number, number, number, number][];
}

const PROP_HALF_EXTENTS: Record<string, [number, number]> = {
  "bench.glb": [1.05, 0.36],
  "planter.glb": [1.19, 0.55],
  "hydrant.glb": [0.24, 0.24],
  "bus-stop.glb": [2.38, 0.81],
  "dumpster.glb": [1.12, 0.64],
  "cone.glb": [0.21, 0.21],
  "barrier.glb": [1.14, 0.27],
};

export function cityPropPlacements(city: City): CityProp[] {
  const out: CityProp[] = [];
  // Traffic lights at intersections (one mast per corner pair,
  // alternating orientation). Pole at the origin; the mast arm
  // is overhead and carries no collider.
  for (let i = 0; i <= 7; i++) {
    for (let j = 0; j <= 7; j++) {
      const ix = roadLine(i);
      const iz = roadLine(j);
      const flip = (i + j) % 2 === 0;
      out.push({
        model: "traffic-light.glb",
        x: ix + (flip ? 9.4 : -9.4),
        y: 0.15,
        z: iz + (flip ? -9.4 : 9.4),
        rotY: flip ? Math.PI : 0,
        gateX: ix,
        gateZ: iz,
        radius: [195, 195],
        rects: [[0, 0, 0.25, 0.25]],
      });
    }
  }
  // Storefront module on the sign wall face (ground floor);
  // seeded share of unsigned buildings too. The module
  // protrudes ~1.7 m from its origin toward the street
  // (local +z is outward on every wall), well past the
  // building collider — it needs its own.
  for (const b of city.buildings) {
    const shopHash =
      Math.abs(Math.sin(b.x * 39.7 + b.z * 17.3) * 43758.5453) % 1;
    if (b.sign < 0 && shopHash >= 0.65) continue;
    const spots: [number, number, number][] = [
      [b.x, b.z - b.d / 2 - 0.4, Math.PI],
      [b.x, b.z + b.d / 2 + 0.4, 0],
      [b.x - b.w / 2 - 0.4, b.z, -Math.PI / 2],
      [b.x + b.w / 2 + 0.4, b.z, Math.PI / 2],
    ];
    const [sx, sz, rot] = spots[b.signWall];
    out.push({
      model: "storefront.glb",
      x: sx,
      y: 0,
      z: sz,
      rotY: rot,
      gateX: b.x,
      gateZ: b.z,
      radius: [110, 175],
      rects: [[0, 0.5, 6.9, 1.15]],
    });
  }
  // Sidewalk props on all four block edges + topiary planters
  // at two block corners. Deterministic by block hash.
  const propModels = Object.keys(PROP_HALF_EXTENTS);
  for (let bz = 0; bz < 7; bz++) {
    for (let bx = 0; bx < 7; bx++) {
      const cx = roadLine(bx) + CITY_PITCH / 2;
      const cz = roadLine(bz) + CITY_PITCH / 2;
      for (let edge = 0; edge < 4; edge++) {
        for (let k = 0; k < 2; k++) {
          const hash =
            Math.abs(
              Math.sin(bx * 127.1 + bz * 311.7 + edge * 57.3 + k * 74.7) *
                43758.5453,
            ) % 1;
          if (hash < 0.18) continue; // gaps keep it uncluttered
          const model =
            propModels[
              (bx * 3 + bz * 5 + edge * 2 + k + Math.floor(hash * 3)) %
                propModels.length
            ];
          const along = -19 + k * 38 + (hash - 0.5) * 12;
          const inset = CITY_PITCH / 2 - 9.6;
          const [px, pz] =
            edge === 0
              ? [cx + along, cz - inset]
              : edge === 1
                ? [cx + along, cz + inset]
                : edge === 2
                  ? [cx - inset, cz + along]
                  : [cx + inset, cz + along];
          const [hx, hz] = PROP_HALF_EXTENTS[model];
          out.push({
            model,
            x: px,
            y: 0.15,
            z: pz,
            rotY:
              model === "bus-stop.glb" || model === "bench.glb"
                ? (edge * Math.PI) / 2
                : hash * Math.PI,
            gateX: cx,
            gateZ: cz,
            radius: [105, 165],
            rects: [[0, 0, hx, hz]],
          });
        }
      }
      for (const [ox, oz] of [
        [-1, -1],
        [1, 1],
      ] as const) {
        const tx = cx + ox * (CITY_PITCH / 2 - 12.2);
        const tz = cz + oz * (CITY_PITCH / 2 - 12.2);
        out.push({
          model: "planter.glb",
          x: tx,
          y: 0.15,
          z: tz,
          rotY: 0,
          scale3: [1.1, 1.9, 1.1],
          gateX: tx,
          gateZ: tz,
          radius: [95, 150],
          rects: [[0, 0, 1.31, 0.61]],
        });
      }
    }
  }
  // Streetlight poles (arm overhead, no collider). The glow
  // pools stay in buildStaticInstances beside these meshes.
  for (const lamp of city.streetlights) {
    out.push({
      model: "streetlight.glb",
      x: lamp.x,
      y: 0,
      z: lamp.z,
      rotY: lamp.heading,
      gateX: lamp.x,
      gateZ: lamp.z,
      radius: [110, 175],
      rects: [[0, 0, 0.23, 0.23]],
    });
  }
  // Plaza cones.
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    out.push({
      model: "cone.glb",
      x: city.plaza[0] + Math.cos(a) * 20,
      y: 0,
      z: city.plaza[1] + Math.sin(a) * 20,
      rotY: 0,
      gateX: city.plaza[0],
      gateZ: city.plaza[1],
      radius: [Infinity, Infinity],
      rects: [[0, 0, 0.21, 0.21]],
    });
  }
  // Billboards at two fixed corners: posts at local x +-4.7,
  // panel overhead — only the posts collide.
  for (const [bx, bz, rot] of [
    [roadLine(2) - 14, roadLine(2) - 14, Math.PI / 4],
    [roadLine(5) + 14, roadLine(5) + 14, Math.PI + Math.PI / 4],
  ] as const) {
    out.push({
      model: "billboard.glb",
      x: bx,
      y: 0,
      z: bz,
      rotY: rot,
      gateX: bx,
      gateZ: bz,
      radius: [Infinity, Infinity],
      rects: [
        [-4.7, 0, 0.35, 0.25],
        [4.7, 0, 0.35, 0.25],
      ],
    });
  }
  // Drag-strip barriers along the south boulevard (permanent
  // street furniture; they used to render only in drag mode
  // with no collider, rotated across the strip).
  const dragStart = routeForMode("drag")[0];
  for (let i = 0; i < 14; i++) {
    for (const side of [-7.4, 7.4]) {
      out.push({
        model: "barrier.glb",
        x: dragStart.x - 12 + i * 32,
        y: 0,
        z: roadLine(7) + side,
        rotY: 0,
        scale3: [6, 1, 1],
        gateX: dragStart.x - 12 + i * 32,
        gateZ: roadLine(7) + side,
        radius: [195, 195],
        rects: [[0, 0, 6.84, 0.27]],
      });
    }
  }
  return out;
}

/** Arch legs (event gates, garage, Hartford interiors): the
 * span is overhead, the legs at local x +-7.2 are solid. */
export function archCollisionPolygons(
  x: number,
  z: number,
  heading: number,
): CollisionPolygon[] {
  return [
    rectPolygon(x, z, heading, 0.45, 0.5, -7.2, 0),
    rectPolygon(x, z, heading, 0.45, 0.5, 7.2, 0),
  ];
}

/** Every solid city prop as collision polygons: sidewalk
 * props, storefronts, traffic-light/streetlight poles, plaza
 * cones, billboard posts and arch legs. Buildings, parked
 * cars and the perimeter stay AABBs (cityCollisionBoxes +
 * parkedCarCollisionBoxes). */
export function cityCollisionPolygons(city: City): CollisionPolygon[] {
  const out: CollisionPolygon[] = [];
  for (const prop of cityPropPlacements(city)) {
    for (const [dx, dz, hx, hz] of prop.rects) {
      out.push(rectPolygon(prop.x, prop.z, prop.rotY, hx, hz, dx, dz));
    }
  }
  for (const event of EVENTS) {
    const gate = routeForMode(event.mode)[0];
    const [ax, az] = eventArchPos(gate);
    out.push(...archCollisionPolygons(ax, az, gate.heading));
  }
  const [gx, gz] = garageArchPos(city);
  out.push(...archCollisionPolygons(gx, gz, Math.PI));
  return out;
}

/** Garage arch centre: road centre, not the garage lane point
 * — centred on the lane, one leg stood in the opposite
 * driving lane (found by the lane-sweep harness). */
export function garageArchPos(city: City): [number, number] {
  return [roadLine(nearestLine(city.garage[0])), city.garage[1]];
}

/** Event arch centre snapped to the road centreline: gates
 * sit in a lane (drag start is LANE_OFFSET off centre), and
 * an arch centred there stands one leg in the opposite lane. */
export function eventArchPos(gate: Checkpoint): [number, number] {
  return Math.abs(Math.sin(gate.heading)) < 0.5
    ? [roadLine(nearestLine(gate.x)), gate.z]
    : [gate.x, roadLine(nearestLine(gate.z))];
}

export function buildStaticInstances(
  city: City,
  centerX: number,
  centerZ: number,
  quality = 1,
): MeshInstance[] {
  // Quality 0 (dry/fast): buildings stay (they are the city),
  // but street-prop/storefront/sign LOD radii shrink so the
  // static stream and draw count drop on weaker GPUs.
  const propRadius = quality > 0 ? 175 : 110;
  const signRadius = quality > 0 ? 190 : 120;
  // Visual overhaul sign density is radius-gated per tier so
  // tier 1 (GF65) holds its draw count: second-wall signs and
  // blade signs only stream near the car, lamp glow pools
  // nearer still; tier 2 widens every radius, tier 0 keeps
  // only second-wall signs close in.
  const extraSignRadius = quality >= 2 ? 175 : quality > 0 ? 145 : 110;
  const bladeSignRadius = quality >= 2 ? 150 : quality > 0 ? 125 : 0;
  const lampPoolRadius = quality >= 2 ? 140 : quality > 0 ? 95 : 0;
  const out: MeshInstance[] = [];
  const near = (x: number, z: number, r: number): boolean => {
    const dx = x - centerX;
    const dz = z - centerZ;
    return dx * dx + dz * dz < r * r;
  };
  out.push({ model: modelPath("ground.glb"), pos: [0, 0, 0], castShadow: false });
  // Distant skyline backdrop ring (fog fades it into the haze).
  out.push({ model: modelPath("skyline.glb"), pos: [0, 0, 0], castShadow: false });
  // Road segments + intersections.
  for (let i = 0; i <= 7; i++) {
    for (let j = 0; j < 7; j++) {
      const vx = roadLine(i);
      const vz = roadLine(j) + CITY_PITCH / 2;
      if (near(vx, vz, STATIC_RADIUS)) {
        out.push({ model: modelPath("road.glb"), pos: [vx, 0, vz], castShadow: false });
      }
      const hx = roadLine(j) + CITY_PITCH / 2;
      const hz = roadLine(i);
      if (near(hx, hz, STATIC_RADIUS)) {
        out.push({
          model: modelPath("road.glb"),
          pos: [hx, 0, hz],
          rotY: Math.PI / 2,
          castShadow: false,
        });
      }
    }
    for (let j = 0; j <= 7; j++) {
      if (near(roadLine(i), roadLine(j), STATIC_RADIUS)) {
        out.push({
          model: modelPath("intersection.glb"),
          pos: [roadLine(i), 0.01, roadLine(j)],
          castShadow: false,
        });
      }
    }
  }
  // Block bases + plaza.
  for (let bz = 0; bz < 7; bz++) {
    for (let bx = 0; bx < 7; bx++) {
      const cx = roadLine(bx) + CITY_PITCH / 2;
      const cz = roadLine(bz) + CITY_PITCH / 2;
      if (!near(cx, cz, STATIC_RADIUS)) continue;
      const isPlaza = Math.abs(cx - city.plaza[0]) < 1 && Math.abs(cz - city.plaza[1]) < 1;
      out.push({
        model: modelPath(isPlaza ? "plaza.glb" : "block-base.glb"),
        pos: [cx, 0, cz],
        castShadow: false,
      });
    }
  }
  // Buildings + signs. Facade style x height tier authored at
  // real floor heights (engine v0.8.0 building realism pass):
  // Y-scale stays near 1 so windows never smear. Alternate
  // 180-degree facing varies fire escapes / balconies / sign
  // boxes along the street at zero extra cost.
  for (const b of city.buildings) {
    if (!near(b.x, b.z, STATIC_RADIUS + 30)) continue;
    const tier = buildingTierForHeight(b.height);
    out.push({
      model: modelPath(buildingModelName(b.variant, tier)),
      pos: [b.x, 0, b.z],
      rotY:
        Math.abs(Math.sin(b.x * 12.9898 + b.z * 78.233) * 43758.5453) % 1 > 0.5
          ? Math.PI
          : 0,
      scale3: [b.w / 24, b.height / buildingAuthoredHeight(tier), b.d / 24],
      castShadow: near(b.x, b.z, 110),
    });
    // Dense signage (visual overhaul): primary wall sign at a
    // hash-varied height, a second sign on the adjacent street
    // wall (engine sign2/signWall2 when the city gen provides
    // them, procedural otherwise), and a vertical blade sign
    // perpendicular at the corner on a hash share of signed
    // buildings. Sign models carry no paint/neon slot (the
    // emissive texture is authored per variant), so variety
    // comes from variant + height + orientation, not tint.
    const signHash =
      Math.abs(Math.sin(b.x * 23.7 + b.z * 41.3) * 43758.5453) % 1;
    const wallSpots: [number, number, number][] = [
      [b.x, b.z - b.d / 2 - 0.15, Math.PI],
      [b.x, b.z + b.d / 2 + 0.15, 0],
      [b.x - b.w / 2 - 0.15, b.z, -Math.PI / 2],
      [b.x + b.w / 2 + 0.15, b.z, Math.PI / 2],
    ];
    const signY = (frac: number): number =>
      Math.min(18, Math.max(5.5, b.height * frac));
    if (b.sign >= 0 && near(b.x, b.z, signRadius)) {
      const [sx, sz, rot] = wallSpots[b.signWall];
      out.push({
        model: modelPath(`sign-${b.sign}.glb`),
        pos: [sx, signY(0.32 + signHash * 0.28), sz],
        rotY: rot,
        castShadow: false,
      });
    }
    // sign2 is optional in the engine TS (newer city gen);
    // read it through a cast so this compiles on either pin.
    const b2 = b as { sign2?: number; signWall2?: number };
    const hasSign2 = (b2.sign2 ?? -1) >= 0;
    if (near(b.x, b.z, extraSignRadius)) {
      if (hasSign2) {
        const [sx, sz, rot] = wallSpots[b2.signWall2 ?? b.signWall];
        out.push({
          model: modelPath(`sign-${b2.sign2}.glb`),
          pos: [sx, signY(0.26 + ((signHash * 7) % 1) * 0.3), sz],
          rotY: rot,
          castShadow: false,
        });
      } else if (b.sign >= 0 && signHash < 0.55) {
        // Adjacent wall (corner wrap): z-wall signs wrap to an
        // x wall and vice versa, hash picks the corner side.
        const adjWall =
          b.signWall < 2
            ? signHash < 0.28
              ? 2
              : 3
            : signHash < 0.28
              ? 0
              : 1;
        const [sx, sz, rot] = wallSpots[adjWall];
        out.push({
          model: modelPath(`sign-${(b.sign + 1 + Math.floor(signHash * 3)) % 4}.glb`),
          pos: [sx, signY(0.24 + ((signHash * 5) % 1) * 0.3), sz],
          rotY: rot,
          castShadow: false,
        });
      }
    }
    if (
      (b.sign >= 0 || hasSign2) &&
      bladeSignRadius > 0 &&
      signHash >= 0.55 &&
      signHash < 0.95 &&
      near(b.x, b.z, bladeSignRadius)
    ) {
      // Blade: panel perpendicular to the sign wall at the
      // corner, long axis vertical (rotZ 90deg), uniform scale
      // so it reads right under either transform order.
      const [sx, sz, rot] = wallSpots[b.signWall];
      const outX = Math.sin(rot);
      const outZ = Math.cos(rot);
      const alongX = Math.cos(rot);
      const alongZ = -Math.sin(rot);
      const corner = (b.signWall < 2 ? b.w : b.d) / 2 - 1.6;
      const side = signHash < 0.75 ? 1 : -1;
      out.push({
        model: modelPath(
          `sign-${hasSign2 ? b2.sign2 : (b.sign + 2) % 4}.glb`,
        ),
        pos: [
          sx + outX * 1.5 + alongX * corner * side,
          6.5 + ((signHash * 11) % 1) * 2.5,
          sz + outZ * 1.5 + alongZ * corner * side,
        ],
        rotY: rot + Math.PI / 2,
        rotZ: Math.PI / 2,
        scale3: [0.65, 0.65, 0.65],
        castShadow: false,
      });
    }
  }
  // Street props (traffic lights, storefronts, sidewalk
  // props, planters, streetlights, plaza cones, billboards)
  // from the shared placement list — the same list their
  // collision polygons come from (cityCollisionPolygons).
  // Stream radius per quality keeps the draw count
  // GF65-friendly; every collider's mesh streams in well
  // before the car can reach it (static rebuilds every 38 m,
  // smallest prop radius is 95 m).
  for (const prop of cityPropPlacements(city)) {
    if (!near(prop.gateX, prop.gateZ, prop.radius[quality > 0 ? 1 : 0])) {
      continue;
    }
    out.push({
      model: modelPath(prop.model),
      pos: [prop.x, prop.y, prop.z],
      rotY: prop.rotY,
      ...(prop.scale3 ? { scale3: prop.scale3 } : {}),
      castShadow: false,
    });
  }
  // Parked cars at the curb (body + wheels, LOD by distance;
  // collision boxes come from parkedCarCollisionBoxes()).
  for (const p of parkedCarPlacements()) {
    const dist = Math.hypot(p.x - centerX, p.z - centerZ);
    if (dist > (quality > 0 ? 132 : 92)) continue;
    const lod = dist <= 38 ? 1 : 2;
    out.push({
      model: modelPath(lodModelFile(p.model, lod as 1 | 2)),
      pos: [p.x, 0, p.z],
      rotY: p.heading,
      paint: p.paint,
      neon: [0, 0, 0],
      castShadow: dist <= 60,
    });
    if (dist > 58) continue; // far parked cars: body only
    const fx = Math.sin(p.heading);
    const fz = Math.cos(p.heading);
    const rx = Math.cos(p.heading);
    const rz = -Math.sin(p.heading);
    for (const [along, side] of [
      [1.325, -0.82],
      [1.325, 0.82],
      [-1.325, -0.82],
      [-1.325, 0.82],
    ] as const) {
      out.push({
        model: modelPath(lodModelFile(`wheel-${p.wheel}.glb`, lod as 1 | 2)),
        pos: [
          p.x + fx * along + rx * side,
          0.34,
          p.z + fz * along + rz * side,
        ],
        rotY: p.heading,
        paint: [0.75, 0.78, 0.82],
        castShadow: false,
      });
    }
  }
  // Streetlights + sodium glow pools. No dedicated pool
  // model exists (storefront spill is baked into that model),
  // so the pool is glow-cone.glb flattened to a ground streak:
  // neon slot colours it amber, its authored alpha gradient
  // fades along the streak away from the pole, and the squash
  // is on local Y so it reads as spill under either transform
  // order. Radius-gated per tier (see lampPoolRadius).
  for (const lamp of city.streetlights) {
    // Pole mesh streams via cityPropPlacements above.
    if (lampPoolRadius > 0 && near(lamp.x, lamp.z, lampPoolRadius)) {
      const fx = Math.sin(lamp.heading);
      const fz = Math.cos(lamp.heading);
      out.push({
        model: modelPath("glow-cone.glb"),
        pos: [lamp.x + fx * 1.1, 0.1, lamp.z + fz * 1.1],
        rotY: lamp.heading,
        scale3: [0.85, 0.07, 0.6],
        neon: [0.85, 0.55, 0.25],
        castShadow: false,
      });
    }
  }
  // Plaza ramps (ground height, cityGroundHeight; cones and
  // billboards stream via cityPropPlacements above).
  for (const ramp of city.ramps) {
    out.push({
      model: modelPath("ramp.glb"),
      pos: [ramp.x, 0, ramp.z],
      rotY: ramp.heading,
      castShadow: false,
    });
  }
  // Perimeter wall segments (neon cap in cyan).
  for (let i = 0; i < 15; i++) {
    const t = -CITY_HALF + 19 + i * 38;
    const walls: [number, number, number][] = [
      [t, -CITY_HALF - 0.6, 0],
      [t, CITY_HALF + 0.6, 0],
      [-CITY_HALF - 0.6, t, Math.PI / 2],
      [CITY_HALF + 0.6, t, Math.PI / 2],
    ];
    for (const [x, z, rot] of walls) {
      if (!near(x, z, STATIC_RADIUS)) continue;
      out.push({
        model: modelPath("wall.glb"),
        pos: [x, 0, z],
        rotY: rot,
        neon: [0.1, 0.75, 0.95],
        castShadow: false,
      });
    }
  }
  return out;
}

export interface CarVisual {
  car: CarDef;
  setup: CarSetup;
}

/** Previous-frame vehicle pose for the velocity buffer /
 * motion blur. The app snapshots each dynamic car every frame
 * and hands the prior pose back in; static geometry sends no
 * prev (camera-motion velocity only, which is correct). */
export interface VehiclePose {
  x: number;
  y: number;
  z: number;
  heading: number;
  pitch: number;
  roll: number;
  steerAngle: number;
  wheelSpin: number;
}

export function vehiclePose(vehicle: Vehicle): VehiclePose {
  return {
    x: vehicle.x,
    y: vehicle.y,
    z: vehicle.z,
    heading: vehicle.heading,
    pitch: vehicle.pitch,
    roll: vehicle.roll,
    steerAngle: vehicle.steerAngle,
    wheelSpin: vehicle.wheelSpin,
  };
}

/** Car LOD by distance from the focus car/camera: hero models
 * (car-*.glb / wheel-*.glb) up close, -lod1 traffic models
 * mid-range, -lod2 far. The player/garage car passes no
 * distance and always gets hero. */
export function carLodForDistance(distance: number | undefined): 0 | 1 | 2 {
  if (distance === undefined || !Number.isFinite(distance)) return 0;
  if (distance <= 45) return 0;
  if (distance <= 110) return 1;
  return 2;
}

export function lodModelFile(file: string, lod: 0 | 1 | 2): string {
  if (lod === 0) return file;
  return file.replace(/\.glb$/, `-lod${lod}.glb`);
}

export interface CarInstanceOptions {
  /** Prior-frame pose; omitted on first frame / after a
   * teleport (guarded inside). */
  prev?: VehiclePose;
  /** Distance from focus for the LOD pick; omit = hero. */
  lodDistance?: number;
}

/** Body + wheels + spoiler instances for one car. */
export function carInstances(
  vehicle: Vehicle,
  visual: CarVisual,
  opts: CarInstanceOptions = {},
): MeshInstance[] {
  const paintRgb = PAINTS[visual.setup.paint % PAINTS.length].rgb;
  const neonRgb = NEONS[visual.setup.neon % NEONS.length].rgb;
  const rimRgb = PAINTS[visual.setup.rim % PAINTS.length].rgb;
  const groundY = vehicle.y - 0.42;
  const lod = carLodForDistance(opts.lodDistance);
  // A prev pose far from the current one is a teleport/reset/
  // respawn, not motion: sending it would smear the car across
  // the city for one frame, so drop it.
  const prev =
    opts.prev &&
    Math.hypot(opts.prev.x - vehicle.x, opts.prev.z - vehicle.z) <= 8
      ? opts.prev
      : undefined;
  const prevGroundY = prev ? prev.y - 0.42 : 0;
  const [pfx, pfz] = prev
    ? [Math.sin(prev.heading), Math.cos(prev.heading)]
    : [0, 0];
  const [prx, prz] = prev
    ? [Math.cos(prev.heading), -Math.sin(prev.heading)]
    : [0, 0];
  const prevPart = (
    along: number,
    side: number,
    dy: number,
    rotY: number,
    rotX: number,
    rotZ: number,
  ): Partial<MeshInstance> =>
    prev
      ? {
          prevPos: [
            prev.x + pfx * along + prx * side,
            prevGroundY + dy,
            prev.z + pfz * along + prz * side,
          ],
          prevRotY: rotY,
          prevRotX: rotX,
          prevRotZ: rotZ,
        }
      : {};
  const out: MeshInstance[] = [
    {
      model: modelPath(lodModelFile(visual.car.model, lod)),
      pos: [vehicle.x, groundY, vehicle.z],
      rotY: vehicle.heading,
      rotX: -vehicle.pitch,
      rotZ: -vehicle.roll,
      paint: paintRgb,
      neon: neonRgb,
      ...(prev
        ? prevPart(0, 0, 0, prev.heading, -prev.pitch, -prev.roll)
        : {}),
    },
  ];
  const [fx, fz] = vehicleForward(vehicle);
  const [rx, rz] = vehicleRight(vehicle);
  const halfWheelbase = visual.car.spec.wheelbase / 2;
  for (const [along, side, front] of [
    [halfWheelbase, -visual.car.halfTrack, true],
    [halfWheelbase, visual.car.halfTrack, true],
    [-halfWheelbase, -visual.car.halfTrack, false],
    [-halfWheelbase, visual.car.halfTrack, false],
  ] as [number, number, boolean][]) {
    out.push({
      model: modelPath(
        lodModelFile(`wheel-${wheelModelForStyle(visual.setup.wheel)}.glb`, lod),
      ),
      pos: [
        vehicle.x + fx * along + rx * side,
        groundY + visual.car.wheelRadius,
        vehicle.z + fz * along + rz * side,
      ],
      rotY: vehicle.heading + (front ? vehicle.steerAngle : 0),
      rotX: vehicle.wheelSpin,
      paint: rimRgb,
      ...(prev
        ? prevPart(
            along,
            side,
            visual.car.wheelRadius,
            prev.heading + (front ? prev.steerAngle : 0),
            prev.wheelSpin,
            0,
          )
        : {}),
    });
  }
  // Headlight beams only (faint cones; taillight cone removed
  // 2026-12-29 — it sat between chase camera and rear bumper
  // as an opaque orange blob; emissive taillights + bloom
  // carry the rear. Cone model is 9.5 m long, so scale z is
  // the real length fraction.)
  // neon slot colours them; wet road does the reflections).
  for (const side of [-visual.car.headlightSide, visual.car.headlightSide]) {
    out.push({
      model: modelPath("glow-cone.glb"),
      pos: [
        vehicle.x + fx * visual.car.headlightAlong + rx * side,
        groundY + visual.car.headlightHeight,
        vehicle.z + fz * visual.car.headlightAlong + rz * side,
      ],
      rotY: vehicle.heading,
      rotX: 0.045,
      // Visual overhaul: longer, brighter warm cone (neon slot
      // is the instance colour) so beams read in the haze
      // without going opaque at the chase camera.
      scale3: [0.5, 0.36, 0.62],
      neon: [0.72, 0.64, 0.48],
      castShadow: false,
      ...(prev ? prevPart(visual.car.headlightAlong, side, visual.car.headlightHeight, prev.heading, 0.045, 0) : {}),
    });
  }
  if (visual.setup.spoiler > 0) {
    out.push({
      model: modelPath(`spoiler-${visual.setup.spoiler - 1}.glb`),
      pos: [
        vehicle.x + fx * visual.car.spoilerAlong,
        groundY + visual.car.spoilerHeight,
        vehicle.z + fz * visual.car.spoilerAlong,
      ],
      rotY: vehicle.heading,
      rotX: -vehicle.pitch,
      rotZ: -vehicle.roll,
      paint: paintRgb,
      ...(prev
        ? prevPart(visual.car.spoilerAlong, 0, visual.car.spoilerHeight, prev.heading, -prev.pitch, -prev.roll)
        : {}),
    });
  }
  return out;
}

/** Neon sign-pool colours by sign variant (visual overhaul:
 * eight saturated hues so a street of pools never repeats one
 * colour; index wraps for any variant count). Shared with the
 * Hartford rig. */
export const SIGN_NEON_COLORS: [number, number, number][] = [
  [1.0, 0.36, 0.66], // pink
  [0.36, 0.88, 1.0], // cyan
  [1.0, 0.77, 0.25], // amber
  [0.65, 0.55, 1.0], // violet
  [0.55, 1.0, 0.4], // lime
  [1.0, 0.45, 0.2], // orange-red
  [0.3, 0.55, 1.0], // blue
  [1.0, 0.3, 0.85], // magenta
];

/** Deterministic 0..1 hash for light-pool jitter (stable
 * between re-sorts, so pools never flicker as the cache
 * refreshes). */
export function poolHash(x: number, z: number): number {
  return Math.abs(Math.sin(x * 39.7 + z * 17.3) * 43758.5453) % 1;
}

/** Underglow pool under the player car, coloured by the
 * garage neon choice (NEONS) instead of fixed cyan. Neon
 * "Off" (black) returns null — no light, honestly. */
export function underglowPoint(
  vehicle: Vehicle,
  neonIndex: number | undefined,
): {
  pos: [number, number, number];
  color: [number, number, number];
  intensity: number;
  range: number;
} | null {
  const idx =
    (((neonIndex ?? 0) % NEONS.length) + NEONS.length) % NEONS.length;
  const rgb = NEONS[idx].rgb;
  if (rgb[0] + rgb[1] + rgb[2] <= 0.01) return null;
  return {
    pos: [vehicle.x, vehicle.y - 0.32, vehicle.z],
    color: rgb,
    intensity: 9,
    range: 8,
  };
}

/** Taillight red pool just behind the player car: the wet
 * streak the chase camera actually sees. Small range so it
 * stays a pool, not a flood. */
export function taillightPoint(
  vehicle: Vehicle,
): {
  pos: [number, number, number];
  color: [number, number, number];
  intensity: number;
  range: number;
} {
  const [fx, fz] = vehicleForward(vehicle);
  return {
    pos: [vehicle.x - fx * 2.6, vehicle.y - 0.2, vehicle.z - fz * 2.6],
    color: [1.0, 0.12, 0.08],
    intensity: 6,
    range: 6.5,
  };
}

/** Night lighting rig (1.4.0 realism, visual overhaul
 * 2026-12-30): moon + nearest streetlights + neon sign pools
 * (tier-gated 4/8/12) + warm storefront pools (4/6/8) +
 * headlights + underglow/taillight, height fog, wet road,
 * clearcoat, planar/volumetric/SSAO/motion-blur via the
 * quality tier. quality is the wetQuality setting: 0 dry/fast
 * tier 0, 1 wet tier 1 (default), 2 wet tier 2.
 * Streetlights are spots aimed down at the road (point-light
 * cube shadows are not implemented in the engine; spots get
 * real shadow maps), re-picked nearest-first as the car moves
 * (cached, re-sorted after >24 m); shadow:true follows
 * shadowSpotPlan(tier) and shadow spots lead the list, then
 * the other headlight, then nearest lamps — headlights and
 * the closest lamps sit in the first 8 for the volumetric/
 * planar passes. Point pools carry explicit 13-22 m ranges:
 * inverse-square falloff means a pool is a local wash, not a
 * city-wide tint, and clustered lighting (tier caps 16/32/64
 * per cluster) absorbs the count. */
const nightLightCache: {
  city: City | null;
  tier: number;
  x: number;
  z: number;
  lamps: City["streetlights"];
  signs: City["buildings"];
  shops: City["buildings"];
} = { city: null, tier: -1, x: 0, z: 0, lamps: [], signs: [], shops: [] };

export function nightLights(
  city: City,
  vehicle: Vehicle,
  time = 0,
  quality = 1,
  frameIndex?: number,
  adaptiveTargetMs?: number,
  neonIndex?: number,
): SceneLights {
  const tier = qualityTier(quality);
  // Pool counts by tier: sign neon 4/8/12, storefront warm
  // 4/6/8. Tier 1 total points = 8+6+underglow+taillight = 16,
  // inside the tier-1 clustered per-cluster cap (32).
  const signPoolCount = tier >= 2 ? 12 : tier === 1 ? 8 : 4;
  const shopPoolCount = tier >= 2 ? 8 : tier === 1 ? 6 : 4;
  // Nearest lamps/signs/shops are re-sorted only after the car
  // moves >24 m (was: full streetlight+building sort/frame).
  const cache = nightLightCache;
  const fresh =
    cache.city === city &&
    cache.tier === tier &&
    Math.hypot(vehicle.x - cache.x, vehicle.z - cache.z) <= 24;
  if (!fresh) {
    cache.city = city;
    cache.tier = tier;
    cache.x = vehicle.x;
    cache.z = vehicle.z;
    const byDist = (
      a: { x: number; z: number },
      b: { x: number; z: number },
    ): number =>
      Math.hypot(a.x - vehicle.x, a.z - vehicle.z) -
      Math.hypot(b.x - vehicle.x, b.z - vehicle.z);
    cache.lamps = [...city.streetlights]
      .sort(byDist)
      .slice(0, tier >= 2 ? 6 : 5);
    cache.signs = city.buildings
      .filter((b) => b.sign >= 0)
      .sort(byDist)
      .slice(0, signPoolCount);
    // Storefront buildings mirror buildStaticInstances'
    // placement rule (signed, or shopHash under the share).
    cache.shops = city.buildings
      .filter((b) => b.sign >= 0 || poolHash(b.x, b.z) < 0.65)
      .sort(byDist)
      .slice(0, shopPoolCount);
  }
  const lamps = cache.lamps;
  const [fx, fz] = vehicleForward(vehicle);
  const [rx, rz] = vehicleRight(vehicle);
  const headlight = (side: number, shadow: boolean): SpotLight => ({
    pos: [
      vehicle.x + fx * 2.1 + rx * side,
      vehicle.y + 0.35,
      vehicle.z + fz * 2.1 + rz * side,
    ],
    dir: [fx, -0.14, fz],
    color: [1.0, 0.95, 0.85],
    intensity: 150,
    range: 75,
    inner: 17,
    outer: 32,
    shadow,
  });
  const plan = shadowSpotPlan(tier);
  // Nearest lamps first (lamps is distance-sorted above); the
  // first plan.streetlights cast shadows. Lamp heading tilts
  // the cone toward the road the arm reaches over.
  const streetlight = (
    lamp: (typeof lamps)[number],
    shadow: boolean,
  ): SpotLight => ({
    pos: [lamp.x, 6.3, lamp.z],
    dir: [Math.sin(lamp.heading) * 0.35, -1, Math.cos(lamp.heading) * 0.35],
    color: [1.0, 0.72, 0.42],
    intensity: 95,
    range: 46,
    inner: 38,
    outer: 62,
    shadow,
  });
  const lampSpots = lamps.map((lamp, i) =>
    streetlight(lamp, i < plan.streetlights),
  );
  const headlightSpots = [
    headlight(-0.62, plan.headlights >= 1),
    headlight(0.62, plan.headlights >= 2),
  ];
  // Shadow-casting spots first (the daemon gives shadow maps
  // to the first spotShadowCount shadow spots in list order),
  // then the non-shadow headlight, then nearest lamps — so
  // headlights + closest lamps fill the first 8 slots the
  // volumetric/planar passes read.
  const spots: SpotLight[] = [
    ...headlightSpots.filter((spot) => spot.shadow),
    ...lampSpots.filter((spot) => spot.shadow),
    ...headlightSpots.filter((spot) => !spot.shadow),
    ...lampSpots.filter((spot) => !spot.shadow),
  ];
  // Pool anchor on the building's sign wall, pushed out over
  // the sidewalk so the wash lands on street, not inside the
  // facade (the old rig pooled at the building centre).
  const wallAnchor = (
    b: City["buildings"][number],
    out: number,
  ): [number, number] => {
    switch (b.signWall) {
      case 0:
        return [b.x, b.z - b.d / 2 - out];
      case 1:
        return [b.x, b.z + b.d / 2 + out];
      case 2:
        return [b.x - b.w / 2 - out, b.z];
      default:
        return [b.x + b.w / 2 + out, b.z];
    }
  };
  const underglow = underglowPoint(vehicle, neonIndex);
  return applyRealismLights(
    {
      sun: {
        dir: [0.35, 0.8, 0.45],
        color: [0.45, 0.55, 0.85],
        intensity: 0.55,
        shadow: true,
      },
      // Ambient lifted off black-crush: sky/ground hemisphere
      // carries the unlit blocks between pools.
      ambient: {
        sky: [0.16, 0.2, 0.34],
        ground: [0.09, 0.08, 0.12],
        intensity: 1.0,
      },
      points: [
        // Neon sign pools: saturated colour spilling onto wet
        // asphalt, explicit 16-22 m range, hash-jittered
        // intensity so no two pools match.
        ...cache.signs.map((b) => {
          const [px, pz] = wallAnchor(b, 2.2);
          const h = poolHash(b.x * 1.7, b.z * 2.3);
          return {
            pos: [px, Math.min(13, Math.max(4.5, b.height * 0.4)), pz] as [
              number,
              number,
              number,
            ],
            color:
              SIGN_NEON_COLORS[
                ((b.sign % SIGN_NEON_COLORS.length) +
                  SIGN_NEON_COLORS.length) %
                  SIGN_NEON_COLORS.length
              ],
            intensity: 50 + h * 25,
            range: 16 + h * 6,
          };
        }),
        // Storefront warm pools at ground floor: shop-window
        // spill, 13-17 m range, warm-white jittered per shop.
        ...cache.shops.map((b) => {
          const [px, pz] = wallAnchor(b, 1.6);
          const h = poolHash(b.x * 3.1, b.z * 1.3);
          return {
            pos: [px, 2.4, pz] as [number, number, number],
            color: [1.0, 0.68 + h * 0.14, 0.38 + h * 0.16] as [
              number,
              number,
              number,
            ],
            intensity: 24 + h * 12,
            range: 13 + h * 4,
          };
        }),
        ...(underglow ? [underglow] : []),
        taillightPoint(vehicle),
      ],
      spots,
      shadowCenter: [vehicle.x, 0, vehicle.z],
      shadowRadius: 60,
      fog: { color: [0.055, 0.06, 0.11], density: 0.0055 },
      time,
    },
    {
      tier,
      frameIndex,
      groundY: 0,
      adaptiveTargetMs,
      speedMps: vehicleSpeed(vehicle),
    },
  );
}

/** Rain streaks: deterministic screen-space streaks falling
 * with time, denser/longer with speed. Particle-material quads
 * over the 3D frame (the daemon interleaves by z). */
export function rainQuads(
  width: number,
  height: number,
  time: number,
  speed: number,
  quality: number,
): Quad[] {
  if (quality <= 0 || width <= 0 || height <= 0) return [];
  // Visual overhaul: denser rain at every wet tier.
  const count = quality >= 2 ? 280 : 175;
  const out: Quad[] = [];
  for (let i = 0; i < count; i++) {
    const seedA = Math.abs(Math.sin(i * 127.1) * 43758.5453) % 1;
    const seedB = Math.abs(Math.sin(i * 311.7) * 12543.123) % 1;
    // Wave 6 depth layers: far rain is thin/dim/slow, near
    // rain longer/brighter/faster. One uniform layer read as
    // scratches on the lens, not weather in the street.
    const near = seedA > 0.72;
    const fall = (seedB + time * (near ? 0.95 : 0.5) * (0.8 + seedA * 0.4)) % 1;
    const drift = (seedA + time * 0.03 + speed * 0.0006) % 1;
    out.push({
      x: drift * width,
      y: fall * height,
      w: near ? 1.6 : 0.9,
      h: (near ? 18 : 8) + seedA * (near ? 20 : 9) + speed * 0.12,
      color: near ? "#bcd8f09e" : "#8fb2d452",
      radius: 0.5,
      z: 900,
      material: Material.Particle,
      phase: 0.85,
    });
  }
  return out;
}

/** Rain splash rings on wet ground (Wave 6): short-lived
 * expanding flat ellipses low in frame, fading as they grow.
 * Screen-space like rainQuads (the daemon interleaves by z);
 * size/alpha scale with screen depth so near splashes read
 * larger. Deterministic per index+cycle — no allocation
 * beyond the quad list, count capped by quality tier so the
 * adaptive ladder sheds them with the rest of the weather. */
export function splashQuads(
  width: number,
  height: number,
  time: number,
  quality: number,
): Quad[] {
  if (quality <= 0 || width <= 0 || height <= 0) return [];
  const count = quality >= 2 ? 90 : 55;
  const out: Quad[] = [];
  for (let i = 0; i < count; i++) {
    const seedA = Math.abs(Math.sin(i * 269.5) * 28001.8384) % 1;
    const seedB = Math.abs(Math.sin(i * 183.3) * 12345.6789) % 1;
    // Each splash lives ~0.45 s, phase-offset per index.
    const life = (time * 2.2 + seedA * 7.0) % 1;
    // Bias toward the lower frame (road plane), never sky.
    const depth = 0.58 + seedB * 0.40;
    const grow = 0.35 + life * 0.65;
    const w = (7 + seedA * 13) * grow * (0.6 + depth * 0.7);
    const alpha = Math.round(150 * (1 - life) * (0.45 + depth * 0.55));
    const aHex = alpha.toString(16).padStart(2, "0");
    out.push({
      x: seedA * width - w / 2,
      y: depth * height,
      w,
      h: Math.max(1.6, w * 0.22),
      color: `#c8dff2${aHex}`,
      radius: Math.max(1.6, w * 0.22) / 2,
      z: 895,
      material: Material.Particle,
      phase: 0.7,
    });
  }
  return out;
}

/** Tire spray: mist fan behind the player car, stronger when
 * drifting / at speed. Screen-space particles low in frame. */
export function sprayQuads(
  vehicle: Vehicle,
  width: number,
  height: number,
  time: number,
  quality: number,
): Quad[] {
  if (quality <= 0 || width <= 0 || height <= 0) return [];
  const speed = vehicleSpeed(vehicle);
  const strength = Math.min(1, speed / 26) * (vehicle.drifting ? 1.5 : 0.8);
  if (strength < 0.12) return [];
  const out: Quad[] = [];
  const count = Math.floor((quality >= 2 ? 46 : 32) * strength);
  for (let i = 0; i < count; i++) {
    const seedA = Math.abs(Math.sin(i * 71.3 + Math.floor(time * 14) * 13.7) * 24634.63) % 1;
    const seedB = Math.abs(Math.sin(i * 197.9 + Math.floor(time * 14) * 7.1) * 12543.12) % 1;
    const side = i % 2 === 0 ? -1 : 1;
    out.push({
      x: width / 2 + side * (width * 0.055 + seedA * width * 0.16),
      y: height * (0.80 + seedB * 0.13),
      w: 7 + seedB * 22 * strength,
      h: 5 + seedA * 13 * strength,
      color: "#c4d6e855",
      radius: 6,
      z: 890,
      material: Material.Particle,
      phase: 0.55,
    });
  }
  return out;
}

export function nightSkyQuads(width: number, height: number): Quad[] {
  return [
    {
      x: 0,
      y: 0,
      w: width,
      h: height,
      color: "#0a1026",
      radius: 0,
      z: -1000,
      material: Material.NightSky,
      phase: 0,
    },
  ];
}

/** Smoothed chase camera rig. fov/shakeT are carried on the
 * rig so FOV widens smoothly (lerped, never snapped) and the
 * speed shake is smooth noise, not per-frame jitter. Both are
 * optional so existing rig literals keep compiling; they
 * seed on first use. */
export interface CameraRig {
  x: number;
  y: number;
  z: number;
  heading: number;
  fov?: number;
  shakeT?: number;
}

export function chaseCamera(
  rig: CameraRig,
  vehicle: Vehicle,
  dt: number,
  mode: number,
  tier = 1,
): Camera3d {
  const speed = vehicleSpeed(vehicle);
  // Heading follows the car with lag (drift shows the slide).
  const diff = angleDiff(vehicle.heading, rig.heading);
  rig.heading += diff * Math.min(1, dt * 4.2);
  const back = mode === 1 ? 6.2 : 8.6 + speed * 0.055;
  const height = mode === 1 ? 2.1 : 3.1 + speed * 0.012;
  const fx = Math.sin(rig.heading);
  const fz = Math.cos(rig.heading);
  const targetX = vehicle.x - fx * back;
  const targetZ = vehicle.z - fz * back;
  const targetY = vehicle.y + height;
  const blend = Math.min(1, dt * 7);
  rig.x += (targetX - rig.x) * blend;
  rig.z += (targetZ - rig.z) * blend;
  rig.y += (targetY - rig.y) * blend;
  // Speed feel (visual overhaul): FOV target 62 + up to 14
  // from speed + 8 on nitro, lerped at ~3.5/s so boost
  // stretches the world instead of popping it.
  const fovTarget =
    62 + Math.min(14, speed * 0.32) + (vehicle.nitroActive ? 8 : 0);
  rig.fov =
    (rig.fov ?? 62) +
    (fovTarget - (rig.fov ?? 62)) * Math.min(1, dt * 3.5);
  // Subtle smooth-noise shake at speed, wet tiers only:
  // amplitude ramps in 28 -> 48 m/s, capped at 5 cm so it
  // reads as road buzz, never as camera error.
  rig.shakeT = (rig.shakeT ?? 0) + dt;
  const shakeAmp =
    tier > 0
      ? Math.min(1, Math.max(0, (speed - 28) / 20)) * 0.05
      : 0;
  const t = rig.shakeT;
  const shakeX =
    shakeAmp * (Math.sin(t * 31.7) * 0.6 + Math.sin(t * 47.3 + 1.7) * 0.4);
  const shakeY =
    shakeAmp * (Math.sin(t * 39.1 + 0.6) * 0.6 + Math.sin(t * 53.9) * 0.4);
  return {
    eye: [rig.x + shakeX, rig.y + shakeY, rig.z],
    target: [vehicle.x + fx * 9, vehicle.y + 1.1, vehicle.z + fz * 9],
    fov: rig.fov,
  };
}

export function orbitCameraFor(
  centerX: number,
  centerZ: number,
  time: number,
  radius = 13,
  height = 4.5,
): Camera3d {
  const a = time * 0.22;
  return {
    eye: [centerX + Math.sin(a) * radius, height, centerZ + Math.cos(a) * radius],
    target: [centerX, 1.0, centerZ],
    fov: 55,
  };
}

// ------------------------------------------------------------------
// LAN net packing (engine net entity custom[4])
// ------------------------------------------------------------------

export interface NetCarState {
  x: number;
  y: number;
  z: number;
  heading: number;
  speed: number;
  carIndex: number;
  paint: number;
  neon: number;
  progress: number;
}

export function packNetCar(
  vehicle: Vehicle,
  car: CarDef,
  setup: CarSetup,
  progress: number,
): [number, number, number, number] {
  const carIndex = Math.max(0, CARS.findIndex((c) => c.id === car.id));
  return [
    vehicleSpeed(vehicle),
    carIndex + setup.paint / 100,
    progress,
    setup.neon,
  ];
}

export function unpackNetCar(entity: {
  pos: [number, number, number];
  rotY: number;
  custom: [number, number, number, number];
}): NetCarState {
  const carIndex = Math.floor(entity.custom[1]);
  return {
    x: entity.pos[0],
    y: entity.pos[1],
    z: entity.pos[2],
    heading: entity.rotY,
    speed: entity.custom[0],
    carIndex,
    paint: Math.round((entity.custom[1] - carIndex) * 100),
    neon: Math.round(entity.custom[3]),
    progress: entity.custom[2],
  };
}

export function netCarInstances(
  remote: NetCarState,
  opts: CarInstanceOptions = {},
): MeshInstance[] {
  const car = CARS[remote.carIndex % CARS.length];
  const setup = defaultSetup(car.id);
  setup.paint = remote.paint % PAINTS.length;
  setup.neon = remote.neon % NEONS.length;
  const vehicle = newVehicle(remote.x, remote.z, remote.heading);
  vehicle.y = remote.y;
  return carInstances(vehicle, { car, setup }, opts);
}

/** Pose snapshot from a net state (pitch/roll/steer/spin are
 * not on the wire; heading + position carry the velocity). */
export function netCarPose(remote: NetCarState): VehiclePose {
  return {
    x: remote.x,
    y: remote.y,
    z: remote.z,
    heading: remote.heading,
    pitch: 0,
    roll: 0,
    steerAngle: 0,
    wheelSpin: 0,
  };
}

// ------------------------------------------------------------------
// Minimap projection
// ------------------------------------------------------------------

export function minimapPoint(
  x: number,
  z: number,
  size: number,
): { left: number; top: number } {
  const frac = (v: number): number =>
    Math.max(0, Math.min(1, (v + CITY_HALF) / (CITY_HALF * 2)));
  return { left: frac(x) * size, top: frac(z) * size };
}

export { generateCity, cityCollisionBoxes };
export type { City, Vehicle, VehicleInput };
