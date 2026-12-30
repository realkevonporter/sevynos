// Sevyn Underground — original night street racer (2026-12-26).
// Free-roam procedural city, circuit/sprint/drift/drag races
// with AI + traffic, garage customization, career economy
// (in-game credits, local save only), LAN versus/ghost.
// Rendered by sevyn-gamed (wgpu, direct swapchain when Genesis
// adopts it, SHM labeled fallback); HUD/minimap/menus are RN.
// Input: DualSense/gamepad (analog triggers + stick, rumble),
// keyboard (held keys), touch buttons. Audio: procedural WAVs
// via audiod (single channel: SFX interrupt the engine/ambience
// bed, which resumes — labeled in Help). Wave 5: 8 RPM engine
// bands x load/coast with hysteresis, quiet city-ambience menu
// bed (no menu music loop), doppler pass-by near misses, and a
// real volume setting applied to audiod (restored on exit).

import * as React from "react";
import {
  Pressable,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { SevynGameView } from "sevyn-game-view";
import {
  SOUND_DURATIONS,
  generateCity,
  parseSessionCode,
  soundAssetPath,
  surfaceLabel,
  vehicleSpeed,
  type MeshInstance,
  type SoundName,
  type VehicleInput,
} from "@sevynos/game-engine";
import { GamepadButton, getGamepads, hasGamepadPermission, rumbleGamepad } from "./gamepad";
import { frameJsonWithWorld, undergroundWorld, worldLabel } from "../game-world";
import {
  APP_ID,
  BoxIndex,
  PolygonIndex,
  cityCollisionPolygons,
  damageForCar,
  parkedCarCollisionBoxes,
  ENGINE_VERSION,
  GAME_VERSION,
  CARS,
  EVENTS,
  NEONS,
  PAINTS,
  SPOILERS,
  UPGRADE_KINDS,
  UPGRADE_NAMES,
  UPGRADE_PRICES,
  WHEEL_STYLES,
  applyRaceResult,
  applyRealismLights,
  applyUpgrades,
  buildStaticInstances,
  buyCar,
  buyUpgrade,
  carById,
  carInstances,
  careerLevel,
  chaseCamera,
  cityCollisionBoxes,
  createRace,
  createRoam,
  cycleAdaptiveMode,
  cycleVolume,
  pickEngineBed,
  sanitizeVolume,
  resolveAdaptiveKnobs,
  storeDamage,
  deserializeCareer,
  eventArchPos,
  garageArchPos,
  displayProfileInfo,
  drsTargetMs,
  initialUndergroundPerf,
  stepUndergroundPerf,
  tickDelayMs,
  modelPath,
  netCarInstances,
  netCarPose,
  newCareer,
  nightLights,
  nightSkyQuads,
  rainQuads,
  splashQuads,
  sprayQuads,
  orbitCameraFor,
  packNetCar,
  playerRacer,
  qualityTier,
  recordAdaptiveBenchmark,
  resolveAdaptiveProfile,
  racePositions,
  racerProgress,
  resetToRoad,
  routeForMode,
  serializeCareer,
  setupFor,
  shadowSpotPlan,
  stepRace,
  stepRoam,
  unpackNetCar,
  vehiclePose,
  type AdaptiveProfileComponents,
  type CameraRig,
  type CarVisual,
  type Career,
  type EngineBedState,
  type NetCarState,
  type RaceEvent,
  type RaceState,
  type RoamState,
  type Vehicle,
  type VehiclePose,
} from "./game";
import {
  COUNTY_ATTRIBUTION,
  HARTFORD_ATTRIBUTION,
  HARTFORD_LANDMARKS,
  acceptCountyContract,
  countyHudLabel,
  createHartford,
  hartfordCountyInstances,
  hartfordLights,
  hartfordInBounds,
  HARTFORD_RADAR_ROADS,
  hartfordPropInstances,
  hartfordStaticInstances,
  hartfordStatsLabel,
  nearestHartfordBusiness,
  nearestHartfordLandmark,
  nearestHartfordRoad,
  resetHartfordToRoad,
  stepHartford,
  useCurrentInterior,
  type HartfordState,
} from "./hartford";
import * as countyRepair from "./county";
import {
  RADAR_COLORS,
  buildInterstateShields,
  buildRoadLabels,
  buildRadarSegments,
  cycleRadarZoom,
  defaultRadarZoom,
  effectiveRadiusM,
  northIndicator,
  playerArrowDeg,
  proceduralCityRoads,
  projectBlips,
  radarProjectFn,
  radarScaleLabel,
  radarZoom,
  type RadarBlipInput,
  type RadarMode,
  type RadarRoad,
  type RadarView,
} from "./minimap";
import {
  GUIDANCE_COLORS,
  guidanceHud,
  guidanceInstances,
  initialWrongWay,
  minimapRoute,
  stepWrongWay,
  type WrongWayState,
} from "./race-guidance";

const ACCENT = "#22d3ee";
const PINK = "#e879f9";
const TEXT = "#f8fafc";
const MUTED = "#94a3b8";
const PANEL = "rgba(8,12,24,0.82)";
const SURFACE_ID = 1;
const STATIC_ID = "underground-city";
const HARTFORD_STATIC_ID = "underground-hartford";

type Screen =
  | "menu"
  | "events"
  | "garage"
  | "career"
  | "lan"
  | "help"
  | "roam"
  | "hartford"
  | "race"
  | "results";

interface MenuItem {
  label: string;
  detail?: string;
  disabled?: boolean;
  action: () => void;
}

function loadCareer(): Promise<Career> {
  return Sevyn.execAsync("sevyn settings get undergroundSave")
    .then((raw) => {
      const nl = raw.indexOf("\n");
      const value = (nl >= 0 ? raw.slice(nl + 1) : raw).trim();
      return deserializeCareer(value) ?? newCareer();
    })
    .catch(() => newCareer());
}

/** Adaptive-profile cache-key components from a sevyn-gamed
 * STATUS reply + the resolution actually rendered + the
 * compositor display-status truth (driver, exact refresh,
 * HDR, VRR — Genesis b3537370). Anything the compositor does
 * not report keys as explicit "unknown" — never a fabricated
 * value; a driver update or panel change changes the key
 * and re-benchmarks, which is exactly the invalidation rule. */
function profileComponents(
  reply: {
    backend?: string;
    device?: string;
    deviceType?: string;
    software?: boolean;
  },
  width: number,
  height: number,
  display: ReturnType<typeof displayProfileInfo>,
): AdaptiveProfileComponents {
  return {
    hardware: [
      reply.device ?? "unknown",
      reply.deviceType ?? "unknown",
      reply.backend ?? "unknown",
      reply.software ? "software" : "gpu",
    ].join("|"),
    gameVersion: GAME_VERSION,
    engineVersion: ENGINE_VERSION,
    driver: display.driver,
    resolution: `${Math.round(width)}x${Math.round(height)}`,
    refreshRate: display.refreshRate,
    hdr: display.hdr,
    vrr: display.vrr,
  };
}

/** Read the compositor display-status reply through the host
 * ("" when unreachable) and parse the profile/DRS inputs.
 * Best-effort: any failure yields all-"unknown" + the 33.3 ms
 * DRS baseline, never a throw into the frame loop. */
function readDisplayInfo(): ReturnType<typeof displayProfileInfo> {
  try {
    return displayProfileInfo(Sevyn.getDisplayStatus());
  } catch {
    return displayProfileInfo("");
  }
}

export function UndergroundApp(): React.ReactElement {
  const { width, height } = useWindowDimensions();
  const sizeRef = React.useRef({ width, height });
  sizeRef.current = { width, height };
  const cityRef = React.useRef(generateCity());
  const boxIndexRef = React.useRef(
    // Buildings (facade-trim boxes) + parked cars: solid,
    // never drive-through.
    new BoxIndex([
      ...cityCollisionBoxes(cityRef.current),
      ...parkedCarCollisionBoxes(),
    ]),
  );
  const polyIndexRef = React.useRef(
    // Street props, storefronts, poles, arch legs — the same
    // placement list the static scene renders from.
    new PolygonIndex(cityCollisionPolygons(cityRef.current)),
  );
  const damageCooldownRef = React.useRef(0);
  const careerRef = React.useRef<Career>(newCareer());
  const [screen, setScreen] = React.useState<Screen>("menu");
  const screenRef = React.useRef<Screen>("menu");
  screenRef.current = screen;
  const [focus, setFocus] = React.useState(0);
  const [garageTab, setGarageTab] = React.useState(0);
  const [notice, setNotice] = React.useState("");
  const [frame, setFrame] = React.useState(0);
  const [surface, setSurface] = React.useState<{ wgpu: boolean; label: string }>({
    wgpu: false,
    label: "Probing wgpu surface…",
  });
  const surfaceRef = React.useRef(surface);
  surfaceRef.current = surface;
  const [presentText, setPresentText] = React.useState(
    "Present: SHM fallback (direct swapchain starts in race/roam)",
  );
  const presentRef = React.useRef("shm");
  const [worldText, setWorldText] = React.useState("world: probing daemon…");
  const [perfText, setPerfText] = React.useState("perf: probing…");
  // Debug HUD (adapter/present/world/perf/streaming lines):
  // off by default while driving, Tab toggles. Touch buttons
  // hide once keyboard/gamepad input is seen.
  const [hudDebug, setHudDebug] = React.useState(false);
  const hudDebugRef = React.useRef(false);
  // Race guidance (chevrons/beacon/minimap route/HUD): on by
  // default, N key / gamepad D-pad Down toggles it.
  const [guidanceOn, setGuidanceOn] = React.useState(true);
  const guidanceRef = React.useRef(true);
  // Radar minimap (Wave 7): heading-up by default, Z / D-pad Up
  // cycles street->city->county->region zoom, B / right-stick
  // click toggles north-up. Road-layer element is cached on a
  // quantized centre/heading so the ~hundreds of road Views are
  // not rebuilt every HUD frame.
  const [radarZoomIdx, setRadarZoomIdx] = React.useState(0);
  const radarZoomRef = React.useRef(0);
  const [radarMode, setRadarMode] = React.useState<RadarMode>("heading");
  const radarModeRef = React.useRef<RadarMode>("heading");
  const radarRoadCacheRef = React.useRef<{ key: string; el: React.ReactElement } | null>(null);
  const wrongWayRef = React.useRef<WrongWayState>(initialWrongWay());
  const [touchUi, setTouchUi] = React.useState(true);
  const touchUiRef = React.useRef(true);
  const perfFramesRef = React.useRef(0);
  const perfSinceRef = React.useRef(0);
  // Display truth for the adaptive profile + DRS target,
  // refreshed on the ~5 s status poll; baseline until then.
  const displayRef = React.useRef(readDisplayInfo());
  const presentRectRef = React.useRef("");
  const layoutRef = React.useRef<{ x: number; y: number } | null>(null);
  // Render-failure backoff + degrade: a crashing daemon must
  // not be hammered with the full Hartford static payload
  // every 16ms tick (that kept Underground dark / refused).
  const renderFailRef = React.useRef(0);
  const nextRenderTickRef = React.useRef(0);
  const renderScaleRef = React.useRef(0.75);
  const renderEmaRef = React.useRef(0);
  // Adaptive perf controller (1.11.4): scale + tier cap from
  // measured roundtrip, targeting the 30 fps floor.
  const perfRef = React.useRef(initialUndergroundPerf(1));
  const perfTierRef = React.useRef(-1);

  const roamRef = React.useRef<RoamState | null>(null);
  const hartfordRef = React.useRef<HartfordState | null>(null);
  const staticIdRef = React.useRef(STATIC_ID);
  const raceRef = React.useRef<RaceState | null>(null);
  const resultRef = React.useRef<{ position: number; cash: number; rep: number; won: boolean } | null>(null);
  const cameraRigRef = React.useRef<CameraRig>({ x: 0, y: 4, z: 0, heading: Math.PI });
  const cameraModeRef = React.useRef(0);
  const keysRef = React.useRef<Set<number>>(new Set());
  const touchRef = React.useRef<Partial<VehicleInput>>({});
  const prevButtonsRef = React.useRef<boolean[]>([]);
  const padIndexRef = React.useRef<number | null>(null);
  const staticCenterRef = React.useRef<{ x: number; z: number } | null>(null);
  const staticDirtyRef = React.useRef(true);
  // Previous-frame poses for the velocity buffer (motion
  // blur): per dynamic car key + camera + LAN remote.
  const prevPoseRef = React.useRef<Map<string, VehiclePose>>(new Map());
  const prevCameraRef = React.useRef<{
    eye: [number, number, number];
    target: [number, number, number];
  } | null>(null);
  const prevRemotePoseRef = React.useRef<VehiclePose | null>(null);
  const timeRef = React.useRef(0);
  const pausedRef = React.useRef(false);
  const [paused, setPaused] = React.useState(false);
  const saveTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  // LAN state.
  const netRef = React.useRef<{ mode: "off" | "host" | "guest"; peerId: number }>({
    mode: "off",
    peerId: 0,
  });
  const [netText, setNetText] = React.useState(
    "LAN only — same network, no internet matchmaking or NAT traversal.",
  );
  const [joinCode, setJoinCode] = React.useState("");
  const remoteRef = React.useRef<NetCarState | null>(null);
  const versusRef = React.useRef(false);

  // Audio scheduler (audiod is single-channel).
  const audioRef = React.useRef<{
    current: SoundName | null;
    endsAt: number;
    unavailable: string | null;
    skidAt: number;
    passbyAt: number;
    nitroWas: boolean;
    bed: EngineBedState | null;
    prevGear: number;
    /** Daemon volume before the game set its own (restored on
     * exit so the game does not stomp Music's level). */
    prevDaemonVolume: number | null;
    volumeApplied: boolean;
  }>({
    current: null,
    endsAt: 0,
    unavailable: null,
    skidAt: 0,
    passbyAt: 0,
    nitroWas: false,
    bed: null,
    prevGear: 1,
    prevDaemonVolume: null,
    volumeApplied: false,
  });

  const saveCareer = React.useCallback(() => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      void Sevyn.execAsync(
        "sevyn settings set undergroundSave " + serializeCareer(careerRef.current),
      ).catch(() => "");
    }, 400);
  }, []);

  /** Car instances with last frame's pose attached as
   * prevPos/prevRot* (motion blur) and a distance LOD pick.
   * The player/garage car passes no lodDistance = hero. */
  const carWithPrev = React.useCallback(
    (
      key: string,
      vehicle: Vehicle,
      visual: CarVisual,
      lodDistance?: number,
    ): MeshInstance[] => {
      const prev = prevPoseRef.current.get(key);
      const instances = carInstances(vehicle, visual, { prev, lodDistance });
      prevPoseRef.current.set(key, vehiclePose(vehicle));
      return instances;
    },
    [],
  );

  const playSound = React.useCallback((sound: SoundName, force = false) => {
    const career = careerRef.current;
    if (career.muted && !force) return;
    const audio = audioRef.current;
    try {
      const result = Sevyn.audioPlay(soundAssetPath(APP_ID, sound));
      audio.current = sound;
      audio.endsAt = timeRef.current + SOUND_DURATIONS[sound];
      void result.then((raw) => {
        try {
          const reply = JSON.parse(raw) as { ok?: boolean; error?: string; code?: string };
          if (reply.ok === false) {
            audio.unavailable = reply.error ?? reply.code ?? "audiod refused playback";
          } else {
            audio.unavailable = null;
          }
        } catch {
          audio.unavailable = "bad audiod reply";
        }
      });
    } catch (e) {
      audio.unavailable = e instanceof Error ? e.message : "audio unavailable";
    }
  }, []);

  /** Push the career volume to audiod (0..100 daemon scale).
   * Mute is separate: muted stops playback and the bed stays
   * silent regardless of volume. */
  const applyVolume = React.useCallback(() => {
    const audio = audioRef.current;
    try {
      audio.volumeApplied = true;
      void Sevyn.audioVolume(Math.round(sanitizeVolume(careerRef.current.volume) * 100))
        .then((raw) => {
          const reply = JSON.parse(raw) as { ok?: boolean; error?: string; code?: string };
          if (reply.ok === false) {
            audio.unavailable = reply.error ?? reply.code ?? "audiod refused volume";
          }
        })
        .catch(() => "");
    } catch {
      // Older host without audioVolume: baked WAV levels and
      // mute still work; the setting is honest best-effort.
    }
  }, []);

  const ensureRoam = React.useCallback((): RoamState => {
    if (!roamRef.current) {
      roamRef.current = createRoam(careerRef.current, cityRef.current);
      const v = roamRef.current.vehicle;
      cameraRigRef.current = { x: v.x, y: v.y + 3.4, z: v.z + 10, heading: v.heading };
    }
    return roamRef.current;
  }, []);

  const ensureHartford = React.useCallback((): HartfordState => {
    if (!hartfordRef.current) {
      hartfordRef.current = createHartford(careerRef.current);
      const v = hartfordRef.current.vehicle;
      cameraRigRef.current = { x: v.x, y: v.y + 3.4, z: v.z + 10, heading: v.heading };
    }
    return hartfordRef.current;
  }, []);

  const goto = React.useCallback(
    (next: Screen) => {
      setScreen(next);
      // Radar opens at the screen's natural scale (street for
      // the grid city, city for Hartford); player zoom persists
      // within the screen.
      radarZoomRef.current = defaultRadarZoom(next);
      setRadarZoomIdx(radarZoomRef.current);
      radarRoadCacheRef.current = null;
      setFocus(0);
      setNotice("");
      pausedRef.current = false;
      setPaused(false);
      if (next === "roam") ensureRoam();
      if (next === "hartford") {
        const h = ensureHartford();
        h.car = carById(careerRef.current.currentCar);
        h.setup = setupFor(careerRef.current, careerRef.current.currentCar);
        h.spec = applyUpgrades(h.car, h.setup);
        staticDirtyRef.current = true;
      }
      playSound("ui");
    },
    [ensureRoam, ensureHartford, playSound],
  );

  const startRace = React.useCallback(
    (event: RaceEvent, versus = false) => {
      const raceEvent = versus ? { ...event, aiCount: 0 } : event;
      raceRef.current = createRace(raceEvent, careerRef.current);
      versusRef.current = versus;
      resultRef.current = null;
      const player = playerRacer(raceRef.current);
      cameraRigRef.current = {
        x: player.vehicle.x,
        y: player.vehicle.y + 3.4,
        z: player.vehicle.z + 10,
        heading: player.vehicle.heading,
      };
      staticDirtyRef.current = true;
      goto("race");
    },
    [goto],
  );

  // Load career + probe surface/audio once.
  React.useEffect(() => {
    let live = true;
    void loadCareer().then((career) => {
      if (!live) return;
      careerRef.current = career;
      roamRef.current = null;
      ensureRoam();
      applyVolume();
      setFrame((f) => f + 1);
    });
    // Remember the daemon volume so exit can restore it (the
    // game must not stomp Music's level — Runner pattern).
    try {
      void Sevyn.audioStatus()
        .then((raw) => {
          const reply = JSON.parse(raw) as { volume?: number };
          if (typeof reply.volume === "number") {
            audioRef.current.prevDaemonVolume = reply.volume;
          }
        })
        .catch(() => "");
    } catch {
      // No audiod: nothing to remember or restore.
    }
    // Probe now; the tick loop re-probes every ~5s while the
    // surface is down (daemon unreachable / still probing / no
    // adapter are labeled distinctly by surfaceLabel, and the
    // first two heal without an app restart).
    try {
      if (!Sevyn.hasPermission("game")) {
        setSurface({ wgpu: false, label: "No game permission — 3D surface unavailable" });
        setPresentText("Present: unavailable — no game permission");
      } else {
        const reply = Sevyn.gameSurfaceStatus();
        setSurface({ wgpu: reply.ok, label: surfaceLabel(reply) });
        if (!reply.ok)
          setPresentText("Present: unavailable — " + surfaceLabel(reply));
      }
    } catch (e) {
      const label = surfaceLabel({
        ok: false,
        code: "game-unavailable",
        error: e instanceof Error ? e.message : String(e),
      });
      setSurface({ wgpu: false, label });
      setPresentText("Present: unavailable — " + label);
    }
    return () => {
      live = false;
      try {
        Sevyn.gamePresent(JSON.stringify({ action: "stop" }));
        Sevyn.gameNet(JSON.stringify({ op: "leave" }));
        void Sevyn.audioStop();
        const audio = audioRef.current;
        if (audio.volumeApplied && audio.prevDaemonVolume !== null) {
          void Sevyn.audioVolume(audio.prevDaemonVolume);
        }
      } catch {
        // Older host: nothing to stop.
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keyboard held-state + menu keys.
  const menuActionRef = React.useRef<(key: string) => void>(() => undefined);
  React.useEffect(() => {
    try {
      Sevyn.onKey((ev: { key: number; pressed: boolean }) => {
        if (ev.pressed) keysRef.current.add(ev.key);
        else keysRef.current.delete(ev.key);
        if (touchUiRef.current) {
          touchUiRef.current = false;
          setTouchUi(false);
        }
        if (!ev.pressed) return;
        const map: Record<number, string> = {
          103: "up",
          108: "down",
          105: "left",
          106: "right",
          28: "confirm",
          57: "confirm",
          1: "back",
          25: "pause",
          18: "interact",
          19: "reset",
          46: "camera",
          50: "mute",
          34: "repair",
          33: "interior",
          15: "hud",
          49: "guidance",
          44: "radar-zoom",
          48: "radar-north",
        };
        const action = map[ev.key];
        if (action) menuActionRef.current(action);
      });
    } catch {
      // Older host without onKey: gamepad + touch still play.
    }
    return () => {
      try {
        Sevyn.onKey(() => undefined);
      } catch {
        // Nothing to unregister.
      }
    };
  }, []);

  const readInput = React.useCallback((): { input: VehicleInput; padEdges: Set<number> } => {
    const keys = keysRef.current;
    const touch = touchRef.current;
    const input: VehicleInput = {
      steer:
        (keys.has(105) || keys.has(30) ? -1 : 0) +
        (keys.has(106) || keys.has(32) ? 1 : 0) +
        (touch.steer ?? 0),
      throttle: keys.has(103) || keys.has(17) ? 1 : (touch.throttle ?? 0),
      brake: keys.has(108) || keys.has(31) ? 1 : (touch.brake ?? 0),
      handbrake: keys.has(57) || !!touch.handbrake,
      nitro: keys.has(42) || keys.has(54) || !!touch.nitro,
      shiftUp: keys.has(18),
      shiftDown: keys.has(16),
    };
    const padEdges = new Set<number>();
    try {
      if (hasGamepadPermission()) {
        const pad = getGamepads()[0];
        padIndexRef.current = pad ? pad.index : null;
        if (pad) {
          const prev = prevButtonsRef.current;
          pad.buttons.forEach((down, i) => {
            if (down && !prev[i]) padEdges.add(i);
          });
          prevButtonsRef.current = pad.buttons.slice();
          const axis = pad.axes[0] ?? 0;
          if (Math.abs(axis) > 0.12) input.steer = Math.max(-1, Math.min(1, axis * 1.15));
          if (pad.buttons[GamepadButton.DpadLeft]) input.steer = -1;
          if (pad.buttons[GamepadButton.DpadRight]) input.steer = 1;
          const rt = pad.buttonValues?.[7] ?? (pad.buttons[7] ? 1 : 0);
          const lt = pad.buttonValues?.[6] ?? (pad.buttons[6] ? 1 : 0);
          if (rt > 0.03) input.throttle = Math.max(input.throttle, rt);
          if (lt > 0.03) input.brake = Math.max(input.brake, lt);
          if (pad.buttons[GamepadButton.A]) input.handbrake = true;
          if (pad.buttons[GamepadButton.B]) input.nitro = true;
          if (padEdges.has(GamepadButton.RightBumper)) input.shiftUp = true;
          if (padEdges.has(GamepadButton.LeftBumper)) input.shiftDown = true;
        }
      }
    } catch {
      // Daemon unreachable: keyboard/touch still play.
    }
    input.steer = Math.max(-1, Math.min(1, input.steer));
    return { input, padEdges };
  }, []);

  const rumble = React.useCallback((strong: number, weak: number, ms: number) => {
    if (padIndexRef.current === null) return;
    try {
      rumbleGamepad(padIndexRef.current, strong, weak, ms);
    } catch {
      // No permission/daemon: play on without rumble.
    }
  }, []);

  // Main loop.
  React.useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let last = Date.now();
    let tickCount = 0;
    const tick = () => {
      const tickStart = Date.now();
      const now = tickStart;
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      tickCount++;
      timeRef.current += dt;
      const career = careerRef.current;
      const city = cityRef.current;
      const boxesNear = (x: number, z: number) => boxIndexRef.current.near(x, z);
      const polysNear = (x: number, z: number) => polyIndexRef.current.near(x, z);
      // Building/prop impacts damage the car in the city too
      // (Hartford already did); one application per crash.
      const applyCityImpact = (impact: number, vehicle: Vehicle): void => {
        if (impact <= 5 || now < damageCooldownRef.current) return;
        damageCooldownRef.current = now + 900;
        const dmg = damageForCar(career, career.currentCar);
        countyRepair.applyImpact(
          dmg,
          impact,
          vehicle.heading,
          Math.atan2(vehicle.vx, vehicle.vz),
        );
        storeDamage(career, career.currentCar, dmg);
        saveCareer();
      };
      const { input, padEdges } = readInput();
      const currentScreen = screenRef.current;

      // Gamepad menu/pause edges.
      if (padEdges.has(GamepadButton.Start)) menuActionRef.current("pause");
      if (padEdges.has(GamepadButton.Back)) menuActionRef.current("reset");
      if (padEdges.has(GamepadButton.Y)) menuActionRef.current("camera");
      if (currentScreen !== "race" && currentScreen !== "roam" && currentScreen !== "hartford") {
        if (padEdges.has(GamepadButton.DpadUp)) menuActionRef.current("up");
        if (padEdges.has(GamepadButton.DpadDown)) menuActionRef.current("down");
        if (padEdges.has(GamepadButton.A)) menuActionRef.current("confirm");
        if (padEdges.has(GamepadButton.B)) menuActionRef.current("back");
      } else if (padEdges.has(GamepadButton.X)) {
        menuActionRef.current("interact");
      }
      if (
        (currentScreen === "race" ||
          currentScreen === "roam" ||
          currentScreen === "hartford") &&
        padEdges.has(GamepadButton.DpadDown)
      ) {
        menuActionRef.current("guidance");
      }
      if (
        (currentScreen === "race" ||
          currentScreen === "roam" ||
          currentScreen === "hartford") &&
        padEdges.has(GamepadButton.DpadUp)
      ) {
        menuActionRef.current("radar-zoom");
      }
      if (
        (currentScreen === "race" ||
          currentScreen === "roam" ||
          currentScreen === "hartford") &&
        padEdges.has(GamepadButton.RightStick)
      ) {
        menuActionRef.current("radar-north");
      }

      let focusVehicle = ensureRoam().vehicle;
      let dynamic: MeshInstance[] = [];
      let camera = orbitCameraFor(
        focusVehicle.x,
        focusVehicle.z,
        timeRef.current,
        currentScreen === "garage" ? 8.5 : 13,
        currentScreen === "garage" ? 2.6 : 4.5,
      );
      const audio = audioRef.current;

      if (currentScreen === "roam" && !pausedRef.current) {
        const roam = ensureRoam();
        // Refresh car/setup in case garage changed it.
        roam.car = carById(career.currentCar);
        roam.setup = setupFor(career, career.currentCar);
        roam.spec = applyUpgrades(roam.car, roam.setup);
        roam.vehicle.manualShift = career.manualShift;
        const out = stepRoam(roam, city, input, dt, boxesNear, polysNear);
        applyCityImpact(out.impact, roam.vehicle);
        if (out.impact > 4) {
          playSound("crash");
          rumble(Math.min(1, out.impact / 18), 0.5, 260);
        }
        if (out.nearMiss && timeRef.current - audio.passbyAt > 2.5) {
          audio.passbyAt = timeRef.current;
          playSound("passby");
        }
        if (out.horn) playSound("horn");
        // Shard pickup.
        city.shards.forEach(([sx, sz], i) => {
          if (career.shards.includes(i)) return;
          if (Math.hypot(sx - roam.vehicle.x, sz - roam.vehicle.z) < 4.2) {
            career.shards.push(i);
            career.cash += 150;
            career.rep += 15;
            setNotice(`Neon shard ${career.shards.length}/20  +150 credits`);
            playSound("cash");
            saveCareer();
          }
        });
        focusVehicle = roam.vehicle;
        camera = chaseCamera(
          cameraRigRef.current,
          roam.vehicle,
          dt,
          cameraModeRef.current,
          qualityTier(career.wetQuality),
        );
        dynamic = [
          ...carWithPrev("player", roam.vehicle, {
            car: roam.car,
            setup: roam.setup,
          }),
          ...roam.traffic.flatMap((t, i) =>
            carWithPrev(
              `traffic-${i}`,
              t.vehicle,
              { car: t.car, setup: t.setup },
              Math.hypot(t.vehicle.x - roam.vehicle.x, t.vehicle.z - roam.vehicle.z),
            ),
          ),
        ];
        // Event + garage arches.
        for (const event of EVENTS) {
          const gate = routeForMode(event.mode)[0];
          if (Math.hypot(gate.x - roam.vehicle.x, gate.z - roam.vehicle.z) < 220) {
            dynamic.push({
              model: modelPath("arch.glb"),
              pos: [eventArchPos(gate)[0], 0, eventArchPos(gate)[1]],
              rotY: gate.heading,
              neon: [0.95, 0.45, 0.95],
              castShadow: false,
            });
          }
        }
        dynamic.push({
          model: modelPath("arch.glb"),
          // Road centre so the legs stand at the curbs, not
          // in the opposite lane (garageArchPos).
          pos: [garageArchPos(city)[0], 0, garageArchPos(city)[1]],
          rotY: Math.PI,
          neon: [0.15, 0.9, 1],
          castShadow: false,
        });
        city.shards.forEach(([sx, sz], i) => {
          if (career.shards.includes(i)) return;
          if (Math.hypot(sx - roam.vehicle.x, sz - roam.vehicle.z) > 160) return;
          dynamic.push({
            model: modelPath("shard.glb"),
            pos: [sx, 1.4 + Math.sin(timeRef.current * 2.4 + i) * 0.3, sz],
            rotY: timeRef.current * 1.8 + i,
            neon: [0.2, 0.95, 1],
            castShadow: false,
          });
        });
      } else if (currentScreen === "hartford" && !pausedRef.current) {
        const h = ensureHartford();
        h.car = carById(career.currentCar);
        h.setup = setupFor(career, career.currentCar);
        h.spec = applyUpgrades(h.car, h.setup);
        h.vehicle.manualShift = career.manualShift;
        const out = stepHartford(h, input, dt, keysRef.current.has(35));
        if (out.impact > 4) {
          playSound("crash");
          rumble(Math.min(1, out.impact / 18), 0.5, 260);
        }
        if (out.landmark) {
          career.rep += out.landmarkRep;
          if (!career.landmarksVisited?.includes(out.landmark)) {
            career.landmarksVisited = [...(career.landmarksVisited ?? []), out.landmark];
          }
          setNotice(`Landmark: ${out.landmark} +${out.landmarkRep} rep (${h.visited.length}/${HARTFORD_LANDMARKS.length})`);
          playSound("checkpoint");
          saveCareer();
        }
        if (out.interior && !career.interiorsVisited?.includes(out.interior.id)) {
          career.interiorsVisited = [...(career.interiorsVisited ?? []), out.interior.id];
          career.rep += 12;
          saveCareer();
        }
        storeDamage(career, career.currentCar, h.damage);
        if (tickCount % 300 === 0) saveCareer();
        if (out.contractReward) {
          career.cash += out.contractReward.reward;
          career.rep += out.contractReward.rep;
          career.contractsDone = (career.contractsDone ?? 0) + 1;
          career.contractStreak = (career.contractStreak ?? 0) + 1;
          if (!career.countyVisited.includes(out.contractReward.to)) {
            career.countyVisited.push(out.contractReward.to);
          }
          playSound("cash");
          saveCareer();
        }
        if (out.escaped) {
          career.wantedEscapes = (career.wantedEscapes ?? 0) + 1;
          career.rep += 25;
          saveCareer();
        }
        if (out.busted) {
          career.contractStreak = 0;
          const fine = Math.min(career.cash, 400);
          career.cash -= fine;
          career.wantedBusts = (career.wantedBusts ?? 0) + 1;
          playSound("crash");
          saveCareer();
        }
        if (out.notice) setNotice(out.notice);
        if (out.streamingChanged) staticDirtyRef.current = true;
        focusVehicle = h.vehicle;
        camera = chaseCamera(
          cameraRigRef.current,
          h.vehicle,
          dt,
          cameraModeRef.current,
          qualityTier(career.wetQuality),
        );
        dynamic = [
          ...carWithPrev("player", h.vehicle, { car: h.car, setup: h.setup }),
          ...hartfordPropInstances(h),
          ...hartfordCountyInstances(h),
        ];
      } else if (currentScreen === "race" && raceRef.current && !pausedRef.current) {
        const race = raceRef.current;
        const prevCountdown = Math.ceil(race.countdown);
        const events = stepRace(race, city, input, dt, boxesNear, polysNear);
        applyCityImpact(events.impact, playerRacer(race).vehicle);
        if (race.phase === "countdown" && Math.ceil(race.countdown) !== prevCountdown && race.countdown > 0) {
          playSound("countdown");
        }
        if (race.phase === "racing" && race.time < dt * 2) playSound("countdown-go");
        if (events.checkpoint) playSound("checkpoint");
        if (events.nearMiss && timeRef.current - audio.passbyAt > 2.5) {
          audio.passbyAt = timeRef.current;
          playSound("passby");
        }
        if (events.horn) playSound("horn");
        if (events.impact > 4) {
          playSound("crash");
          rumble(Math.min(1, events.impact / 18), 0.5, 260);
        }
        const player = playerRacer(race);
        if (events.finished && !resultRef.current) {
          resultRef.current = applyRaceResult(race, career);
          playSound("finish");
          saveCareer();
          setTimeout(() => goto("results"), 1600);
        }
        focusVehicle = player.vehicle;
        camera = chaseCamera(
          cameraRigRef.current,
          player.vehicle,
          dt,
          cameraModeRef.current,
          qualityTier(career.wetQuality),
        );
        dynamic = [
          ...race.racers.flatMap((r, i) =>
            carWithPrev(
              r.isPlayer ? "player" : `racer-${i}`,
              r.vehicle,
              { car: r.car, setup: r.setup },
              r.isPlayer
                ? undefined
                : Math.hypot(
                    r.vehicle.x - player.vehicle.x,
                    r.vehicle.z - player.vehicle.z,
                  ),
            ),
          ),
          ...race.traffic.flatMap((t, i) =>
            carWithPrev(
              `traffic-${i}`,
              t.vehicle,
              { car: t.car, setup: t.setup },
              Math.hypot(
                t.vehicle.x - player.vehicle.x,
                t.vehicle.z - player.vehicle.z,
              ),
            ),
          ),
        ];
        const gate = race.route[player.gate];
        wrongWayRef.current = stepWrongWay(
          wrongWayRef.current,
          race.route,
          player.gate,
          player.vehicle,
          dt,
          race.phase === "racing" && !player.finished,
        );
        if (guidanceRef.current && race.event.mode !== "drift") {
          dynamic.push(
            ...guidanceInstances({
              route: race.route,
              gate: player.gate,
              lap: player.lap,
              laps: race.event.laps,
              vehicle: player.vehicle,
              loop: race.event.mode === "circuit",
              pulse: timeRef.current,
              model: modelPath,
            }),
          );
        } else {
          dynamic.push({
            model: modelPath("arch.glb"),
            pos: [eventArchPos(gate)[0], 0, eventArchPos(gate)[1]],
            rotY: gate.heading,
            neon: [0.2, 1, 0.55],
            castShadow: false,
          });
        }
      } else {
        // Menu/garage/etc: turntable car at the garage front.
        const roam = ensureRoam();
        roam.car = carById(career.currentCar);
        roam.setup = setupFor(career, career.currentCar);
        roam.vehicle.x = city.garage[0];
        roam.vehicle.z = city.garage[1] + 16;
        roam.vehicle.heading = timeRef.current * 0.35;
        roam.vehicle.y = 0.42;
        focusVehicle = roam.vehicle;
        camera = orbitCameraFor(
          roam.vehicle.x,
          roam.vehicle.z,
          0,
          currentScreen === "garage" ? 8.5 : 11,
          2.8,
        );
        dynamic = carWithPrev("player", roam.vehicle, {
          car: roam.car,
          setup: roam.setup,
        });
      }

      // LAN sync (~20 Hz): send our car, poll the remote.
      if (netRef.current.mode !== "off" && tickCount % 3 === 0) {
        try {
          const race = raceRef.current;
          const progress =
            currentScreen === "race" && race
              ? racerProgress(race, playerRacer(race))
              : 0;
          const packed = packNetCar(
            focusVehicle,
            carById(career.currentCar),
            setupFor(career, career.currentCar),
            progress,
          );
          Sevyn.gameNet(
            JSON.stringify({
              op: "snapshot",
              entities: [
                [
                  netRef.current.peerId,
                  7,
                  focusVehicle.x,
                  focusVehicle.y,
                  focusVehicle.z,
                  focusVehicle.heading,
                  packed[0],
                  packed[1],
                  packed[2],
                  packed[3],
                ],
              ],
            }),
          );
          const poll = Sevyn.gameNet(JSON.stringify({ op: "poll" })) as {
            ok: boolean;
            peerId?: number;
            remote?: number[][];
            peers?: { name: string; rttMs: number }[];
            events?: { event?: string; name?: string }[];
          };
          if (poll.ok) {
            if (typeof poll.peerId === "number") netRef.current.peerId = poll.peerId;
            const remote = (poll.remote ?? []).find((a) => a[1] === 7);
            remoteRef.current = remote
              ? unpackNetCar({
                  pos: [remote[2], remote[3], remote[4]],
                  rotY: remote[5],
                  custom: [remote[6], remote[7], remote[8], remote[9]],
                })
              : null;
            for (const ev of poll.events ?? []) {
              if (ev.event === "start" && netRef.current.mode === "guest") {
                startRace(EVENTS[0], true);
              }
              if (ev.event === "joined") {
                setNetText(`${ev.name ?? "Rival"} joined — start the versus circuit when ready.`);
              }
            }
          }
        } catch {
          // Daemon hiccup: ghost freezes, local game continues.
        }
      }
      if (remoteRef.current && (currentScreen === "race" || currentScreen === "roam" || currentScreen === "hartford")) {
        const remote = remoteRef.current;
        dynamic = [
          ...dynamic,
          ...netCarInstances(remote, {
            prev: prevRemotePoseRef.current ?? undefined,
            lodDistance: Math.hypot(
              remote.x - focusVehicle.x,
              remote.z - focusVehicle.z,
            ),
          }),
        ];
        prevRemotePoseRef.current = netCarPose(remote);
      } else if (!remoteRef.current) {
        prevRemotePoseRef.current = null;
      }

      // Audio bed (wave 5): engine RPM bands while driving,
      // quiet city ambience in menus — no music loop. SFX
      // interrupt the bed (single channel) and it resumes when
      // they end; band/coast switches go through pickEngineBed
      // hysteresis so the player does not chatter.
      const driving =
        currentScreen === "race" || currentScreen === "roam" || currentScreen === "hartford";
      if (driving && !pausedRef.current) {
        // Unified driving SFX (all modes, not just races):
        // skid throttled so a long drift is not a noise loop,
        // nitro on engagement, shift cue on upshift under load.
        if (focusVehicle.drifting && timeRef.current - audio.skidAt > 1.4) {
          audio.skidAt = timeRef.current;
          playSound("skid");
        }
        if (focusVehicle.nitroActive && !audio.nitroWas) playSound("nitro");
        audio.nitroWas = focusVehicle.nitroActive;
        if (
          focusVehicle.shifted &&
          focusVehicle.gear > audio.prevGear &&
          input.throttle > 0.4
        ) {
          playSound("shift");
        }
        audio.prevGear = focusVehicle.gear;
      }
      if (!career.muted && !pausedRef.current) {
        if (driving) {
          const pick = pickEngineBed(
            focusVehicle.rpm,
            input.throttle,
            audio.bed,
            timeRef.current,
          );
          audio.bed = pick.state;
          const bedPlaying = audio.current?.startsWith("engine-") ?? false;
          if (
            (pick.switched && bedPlaying) ||
            timeRef.current >= audio.endsAt - 0.03
          ) {
            playSound(pick.sound);
          }
        } else if (timeRef.current >= audio.endsAt - 0.03) {
          audio.bed = null;
          playSound("city-ambience");
        }
      }

      // Render frame.
      const { width: fullW, height: fullH } = sizeRef.current;
      const w = Math.max(320, Math.floor(fullW * renderScaleRef.current));
      const h = Math.max(240, Math.floor(fullH * renderScaleRef.current));
      if (surfaceRef.current.wgpu && fullW > 0 && fullH > 0 && tickCount >= nextRenderTickRef.current) {
        try {
          // SHM only (direct present regressed Hero on GF65;
          // Underground never proved it). Re-enable behind
          // daemon/host version gate + device proof.
          const center = staticCenterRef.current;
          const staticId =
            currentScreen === "hartford" ? HARTFORD_STATIC_ID : STATIC_ID;
          const needStatic =
            staticDirtyRef.current ||
            staticIdRef.current !== staticId ||
            !center ||
            Math.hypot(focusVehicle.x - center.x, focusVehicle.z - center.z) >
              (currentScreen === "hartford" ? 60 : 38);
          const quality = career.wetQuality ?? 1;
          const userTier = qualityTier(quality);
          const tier = Math.max(
            0,
            Math.min(userTier, perfRef.current.tierCap) - renderFailRef.current,
          );
          if (perfTierRef.current !== -1 && perfTierRef.current !== tier) {
            // Tier change alters city static density: resend once.
            staticDirtyRef.current = true;
          }
          perfTierRef.current = tier;
          const driving = currentScreen === "race" || currentScreen === "roam" || currentScreen === "hartford";
          // Previous camera for the velocity buffer: the world
          // smears, the car (moving with the camera) stays
          // sharp. A big jump is a screen/teleport cut, not
          // motion — drop prev then.
          const prevCamera = prevCameraRef.current;
          if (
            prevCamera &&
            Math.hypot(
              prevCamera.eye[0] - camera.eye[0],
              prevCamera.eye[1] - camera.eye[1],
              prevCamera.eye[2] - camera.eye[2],
            ) <= 25
          ) {
            camera = {
              ...camera,
              prevEye: prevCamera.eye,
              prevTarget: prevCamera.target,
            };
          }
          prevCameraRef.current = {
            eye: [...camera.eye] as [number, number, number],
            target: [...camera.target] as [number, number, number],
          };
          const payload = frameJsonWithWorld(
            [
              ...nightSkyQuads(w, h),
              ...rainQuads(
                w,
                h,
                timeRef.current,
                driving ? vehicleSpeed(focusVehicle) : 0,
                tier,
              ),
              ...splashQuads(w, h, timeRef.current, tier),
              ...(driving
                ? sprayQuads(focusVehicle, w, h, timeRef.current, tier)
                : []),
            ],
            w,
            h,
            dynamic,
            camera,
            // v0.16 world protocol: daemon world + streaming
            // residency cells around the vehicle focus. No
            // synced actor: no vehicle actor kind yet. HUD
            // label reports only reply-proven state.
            undergroundWorld({
              tier,
              time: timeRef.current,
              center: [focusVehicle.x, focusVehicle.z],
              // JS owns traffic/peds (city traffic, Hartford
              // county sim) because only JS cars collide.
              // Daemon crowd agents are procedural box cars/
              // peds in fixed lanes with no collision channel
              // — they drove through buildings and the player.
              // Same for daemon vegetation trees.
              pedestrians: 0,
              vehicles: 0,
              vegetation: false,
            }),
            currentScreen === "hartford"
              ? // Hartford rig + the same explicit wet-night
                // wiring: tier/adaptive, clearcoat, height fog,
                // ground plane at the car's terrain height,
                // headlight shadow spots by tier. (Hartford
                // streetlight spots are derived from the road
                // network in hartfordLights and carry their own
                // shadow flags; the wrapper re-marks the leading
                // headlights, which is the same set.)
                applyRealismLights(
                  hartfordLights(ensureHartford(), timeRef.current, tier),
                  {
                    tier,
                    frameIndex: tickCount,
                    groundY: focusVehicle.y - 0.42,
                    shadowHeadlightSpots: shadowSpotPlan(tier).headlights,
                    adaptiveTargetMs: drsTargetMs(
                      displayRef.current.refreshMhz,
                    ),
                    knobs: career.adaptiveKnobs,
                    speedMps: vehicleSpeed(focusVehicle),
                  },
                )
              : nightLights(
                  city,
                  focusVehicle,
                  timeRef.current,
                  tier,
                  tickCount,
                  drsTargetMs(displayRef.current.refreshMhz),
                  setupFor(career, career.currentCar).neon,
                ),
            needStatic
              ? {
                  id: staticId,
                  meshes:
                    currentScreen === "hartford"
                      ? hartfordStaticInstances(ensureHartford())
                      : buildStaticInstances(city, focusVehicle.x, focusVehicle.z, tier),
                }
              : undefined,
            staticId,
          );
          const renderStart = Date.now();
          const reply = Sevyn.gameRender(SURFACE_ID, payload);
          const roundtrip = Math.max(1, Date.now() - renderStart);
          renderEmaRef.current = renderEmaRef.current === 0 ? roundtrip : renderEmaRef.current * 0.85 + roundtrip * 0.15;
          if (reply.ok) {
            perfRef.current = stepUndergroundPerf(
              perfRef.current,
              renderEmaRef.current,
              userTier,
            );
            renderScaleRef.current = perfRef.current.scale;
          }
          if (tickCount % 120 === 1) setWorldText(worldLabel(reply));
          // HUD perf line (Gate G0 settler): real rendered
          // fps over a ~1 s window + roundtrip EMA + tier +
          // DRS scale/resolution + present mode. Throttled
          // to the window so HUD re-render stays cheap.
          if (reply.ok) {
            if (perfSinceRef.current === 0) perfSinceRef.current = Date.now();
            perfFramesRef.current += 1;
            const elapsed = Date.now() - perfSinceRef.current;
            if (elapsed >= 1000) {
              const fps = Math.round((perfFramesRef.current * 1000) / elapsed);
              setPerfText(
                `perf: tier ${tier} · ${fps} fps · ${Math.round(renderEmaRef.current)} ms roundtrip · scale ${renderScaleRef.current.toFixed(2)} (${w}x${h}) · payload ${(payload.length / 1024).toFixed(1)} KB · SHM${reply.software ? " · software GL" : ""}`,
              );
              perfFramesRef.current = 0;
              perfSinceRef.current = Date.now();
            }
          }
          if (reply.ok) {
            renderFailRef.current = 0;
            staticDirtyRef.current = false;
            staticIdRef.current = staticId;
            staticCenterRef.current = { x: focusVehicle.x, z: focusVehicle.z };
          } else if ((reply.error ?? "").includes("static scene")) {
            staticDirtyRef.current = true;
          } else if (!reply.ok && reply.code === "game-restarting") {
            // Daemon respawning: keep the gate open, render
            // fails fast each tick and recovers on return.
            setSurface({ wgpu: true, label: "Game service restarting…" });
            setPresentText("Present: restarting sevyn-gamed…");
            renderFailRef.current = Math.min(3, renderFailRef.current + 1);
            nextRenderTickRef.current = tickCount + Math.min(300, 30 * 2 ** renderFailRef.current);
            presentRectRef.current = "";
            staticDirtyRef.current = true;
          } else if (!reply.ok) {
            const label = surfaceLabel(reply);
            setSurface({ wgpu: false, label });
            setPresentText("Present: unavailable — " + label);
            renderFailRef.current = Math.min(3, renderFailRef.current + 1);
            nextRenderTickRef.current = tickCount + Math.min(300, 30 * 2 ** renderFailRef.current);
            presentRectRef.current = "";
          }
          // Adaptive profile cache (~every 5 s): resolve the
          // key from STATUS + rendered resolution; any
          // component change invalidates and re-benchmarks
          // (daemon adaptive walk from the tier ceiling), and
          // the settled effectiveQuality/EMA snapshot is
          // persisted in the career save. Persist only on
          // invalidation or a materially changed benchmark.
          if (reply.ok && tickCount % 300 === 30) {
            try {
              const status = Sevyn.gameSurfaceStatus() as {
                ok: boolean;
                backend?: string;
                device?: string;
                deviceType?: string;
                software?: boolean;
                frameMsEma?: number;
                effectiveQuality?: Record<string, unknown>;
              };
              if (status.ok) {
                displayRef.current = readDisplayInfo();
                const components = profileComponents(
                  status,
                  w,
                  h,
                  displayRef.current,
                );
                const { cacheHit } = resolveAdaptiveProfile(
                  career,
                  components,
                );
                const recorded = recordAdaptiveBenchmark(
                  career,
                  components,
                  {
                    effectiveQuality: status.effectiveQuality ?? null,
                    frameMsEma: status.frameMsEma ?? null,
                  },
                );
                if (!cacheHit || recorded) saveCareer();
              }
            } catch {
              // Status poll is best-effort; rendering continues.
            }
          }
        } catch (e) {
          const label = surfaceLabel({
            ok: false,
            code: "game-unavailable",
            error: e instanceof Error ? e.message : String(e),
          });
          setSurface({ wgpu: false, label });
          setPresentText("Present: unavailable — " + label);
          presentRectRef.current = "";
        }
      } else if (tickCount % 300 === 0) {
        // Periodic re-probe while down (~5s): a daemon that
        // comes up late, restarts, or finishes its GPU probe
        // heals the surface without an app restart; the label
        // tracks unreachable vs probing vs no-adapter.
        try {
          const reply = Sevyn.gameSurfaceStatus();
          const label = surfaceLabel(reply);
          setSurface({ wgpu: reply.ok, label });
          if (reply.ok) {
            staticDirtyRef.current = true;
            presentRectRef.current = "";
            setPresentText(
              "Present: SHM fallback (direct swapchain starts in race/roam)",
            );
          } else {
            setPresentText("Present: unavailable — " + label);
          }
        } catch (e) {
          const label = surfaceLabel({
            ok: false,
            code: "game-unavailable",
            error: e instanceof Error ? e.message : String(e),
          });
          setSurface({ wgpu: false, label });
          setPresentText("Present: unavailable — " + label);
        }
      }
      // HUD re-render at ~1/3 tick rate: full RN tree every
      // frame competed with the render roundtrip.
      if (tickCount % 3 === 0) setFrame((f) => f + 1);
      // Pacing lock: when roundtrip EMA says we cannot hold
      // 60, lock to a clean 30 fps period instead of chasing
      // 16 ms against a 60 Hz vsync (phase-drift judder).
      timer = setTimeout(
        tick,
        tickDelayMs(Date.now() - tickStart, renderEmaRef.current > 22 ? 33 : 16),
      );
    };
    timer = setTimeout(tick, 16);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const career = careerRef.current;
  const level = careerLevel(career);
  const roam = roamRef.current;
  const race = raceRef.current;
  void frame;

  const nearestMarker = (): { label: string; action: () => void } | null => {
    if (!roam) return null;
    const v = roam.vehicle;
    const city = cityRef.current;
    if (Math.hypot(city.garage[0] - v.x, city.garage[1] - v.z) < 16) {
      return { label: "Enter garage (E / X)", action: () => goto("garage") };
    }
    for (const event of EVENTS) {
      const gate = routeForMode(event.mode)[0];
      if (Math.hypot(gate.x - v.x, gate.z - v.z) < 18) {
        if (level < event.levelReq) {
          return { label: `${event.name} — needs level ${event.levelReq}`, action: () => undefined };
        }
        return { label: `Start ${event.name} (E / X)`, action: () => startRace(event) };
      }
    }
    return null;
  };

  const menuItems = (): MenuItem[] => {
    switch (screen) {
      case "menu":
        return [
          { label: "Free Roam", detail: "Drive the district, find shards + events", action: () => goto("roam") },
          { label: "Hartford", detail: "Hartford County free-roam — downtown + 7 inner towns full streets/buildings, outer county highways (OSM ODbL)", action: () => goto("hartford") },
          { label: "Events", detail: "Circuit · Sprint · Drift · Drag", action: () => goto("events") },
          { label: "Garage", detail: "Cars, paint, neon, wheels, upgrades", action: () => goto("garage") },
          { label: "Career", detail: `Level ${level} · ${career.cash} credits · ${career.wins} wins`, action: () => goto("career") },
          { label: "LAN Versus", detail: "Host/join on your network", action: () => goto("lan") },
          { label: "Help / Controls", action: () => goto("help") },
        ];
      case "events":
        return [
          ...EVENTS.map((event) => ({
            label: `${event.name}  ·  ${event.mode}${event.mode === "circuit" ? ` x${event.laps}` : ""}`,
            detail:
              level < event.levelReq
                ? `Locked — level ${event.levelReq}`
                : `${event.blurb}  Win ${event.reward}cr` +
                  (career.eventBest[event.id] !== undefined
                    ? event.mode === "drift"
                      ? `  · best ${career.eventBest[event.id]}`
                      : `  · best P${career.eventBest[event.id]}`
                    : ""),
            disabled: level < event.levelReq,
            action: () => startRace(event),
          })),
          { label: "Back", action: () => goto("menu") },
        ];
      case "garage": {
        const setup = setupFor(career, career.currentCar);
        const tabs = ["Cars", "Paint", "Neon", "Wheels", "Spoiler", "Upgrades"];
        const tabItem: MenuItem = {
          label: `Tab: ${tabs[garageTab]}  (←/→ to change)`,
          action: () => setGarageTab((garageTab + 1) % tabs.length),
        };
        let items: MenuItem[] = [];
        if (garageTab === 0) {
          items = CARS.map((car) => ({
            label: `${car.name}${career.currentCar === car.id ? "  ●" : ""}`,
            detail: career.ownedCars.includes(car.id)
              ? car.blurb
              : `${car.price} credits — ${car.blurb}`,
            action: () => {
              const err = buyCar(career, car.id);
              setNotice(err ?? `${car.name} ready`);
              if (!err) {
                playSound("cash");
                saveCareer();
                roamRef.current = null;
                ensureRoam();
              }
              setFrame((f) => f + 1);
            },
          }));
        } else if (garageTab === 1) {
          items = PAINTS.map((p, i) => ({
            label: `${p.name}${setup.paint === i ? "  ●" : ""}`,
            detail: setup.paint === i ? "Fitted" : "250 credits",
            action: () => {
              if (setup.paint !== i) {
                if (career.cash < 250) return setNotice("Not enough credits");
                career.cash -= 250;
                setup.paint = i;
                playSound("cash");
                saveCareer();
              }
              setFrame((f) => f + 1);
            },
          }));
        } else if (garageTab === 2) {
          items = NEONS.map((p, i) => ({
            label: `${p.name} neon${setup.neon === i ? "  ●" : ""}`,
            detail: setup.neon === i ? "Fitted" : "400 credits",
            action: () => {
              if (setup.neon !== i) {
                if (career.cash < 400) return setNotice("Not enough credits");
                career.cash -= 400;
                setup.neon = i;
                playSound("cash");
                saveCareer();
              }
              setFrame((f) => f + 1);
            },
          }));
        } else if (garageTab === 3) {
          items = [
            ...WHEEL_STYLES.map((name, i) => ({
              label: `${name} wheels${setup.wheel === i ? "  ●" : ""}`,
              detail: setup.wheel === i ? "Fitted" : "600 credits",
              action: () => {
                if (setup.wheel !== i) {
                  if (career.cash < 600) return setNotice("Not enough credits");
                  career.cash -= 600;
                  setup.wheel = i;
                  playSound("cash");
                  saveCareer();
                }
                setFrame((f) => f + 1);
              },
            })),
            ...PAINTS.slice(0, 8).map((p, i) => ({
              label: `Rim colour: ${p.name}${setup.rim === i ? "  ●" : ""}`,
              detail: "Free",
              action: () => {
                setup.rim = i;
                saveCareer();
                setFrame((f) => f + 1);
              },
            })),
          ];
        } else if (garageTab === 4) {
          items = SPOILERS.map((name, i) => ({
            label: `${name}${setup.spoiler === i ? "  ●" : ""}`,
            detail: setup.spoiler === i ? "Fitted" : i === 0 ? "Free" : "900 credits",
            action: () => {
              if (setup.spoiler !== i && i > 0) {
                if (career.cash < 900) return setNotice("Not enough credits");
                career.cash -= 900;
                playSound("cash");
              }
              setup.spoiler = i;
              saveCareer();
              setFrame((f) => f + 1);
            },
          }));
        } else {
          items = UPGRADE_KINDS.map((kind) => {
            const tier = setup.upgrades[kind];
            return {
              label: `${UPGRADE_NAMES[kind]}  ${"●".repeat(tier)}${"○".repeat(3 - tier)}`,
              detail:
                tier >= 3 ? "Max tier" : `Tier ${tier + 1}: ${UPGRADE_PRICES[tier + 1]} credits`,
              action: () => {
                const err = buyUpgrade(career, kind);
                setNotice(err ?? `${UPGRADE_NAMES[kind]} upgraded`);
                if (!err) {
                  playSound("cash");
                  saveCareer();
                }
                setFrame((f) => f + 1);
              },
            };
          });
        }
        return [tabItem, ...items, { label: "Back", action: () => goto("menu") }];
      }
      case "career":
        return [
          {
            label: `Manual shifting: ${career.manualShift ? "On (E/Q, LB/RB)" : "Off (auto)"}`,
            action: () => {
              career.manualShift = !career.manualShift;
              saveCareer();
              setFrame((f) => f + 1);
            },
          },
          {
            label: `Sound: ${career.muted ? "Off" : "On"}`,
            action: () => {
              career.muted = !career.muted;
              if (career.muted) void Sevyn.audioStop().catch(() => "");
              saveCareer();
              setFrame((f) => f + 1);
            },
          },
          {
            label: `Volume: ${Math.round(sanitizeVolume(career.volume) * 100)}%`,
            detail: "Engine, effects and ambience level (M mutes)",
            action: () => {
              career.volume = cycleVolume(career.volume);
              if (career.volume > 0) career.muted = false;
              applyVolume();
              saveCareer();
              setFrame((f) => f + 1);
            },
          },
          {
            label: `Wet night realism: ${
              qualityTier(career.wetQuality) === 0
                ? "Off (dry, tier 0, faster, nearer props only)"
                : qualityTier(career.wetQuality) === 2
                  ? "High (wet, tier 2: full SSAO/planar, 4 shadow spots)"
                  : "On (wet, tier 1: rain, reflections, bloom, full street detail)"
            }`,
            action: () => {
              // Cycle 1 (default) -> 2 (high) -> 0 (dry) -> 1.
              career.wetQuality = (qualityTier(career.wetQuality) + 1) % 3;
              staticDirtyRef.current = true;
              saveCareer();
              setFrame((f) => f + 1);
            },
          },
          {
            label: `Adaptive mode: ${career.adaptiveKnobs?.mode ?? "auto"} (ceiling tier ${resolveAdaptiveKnobs(career.adaptiveKnobs ?? { mode: "auto", targetFps: 60, ssr: true, probeGi: true, clustered: true }, career.wetQuality).ceilingTier})`,
            detail: "Auto / performance / balanced / quality — moves the adaptive ceiling",
            action: () => {
              career.adaptiveKnobs = cycleAdaptiveMode(career.adaptiveKnobs ?? { mode: "auto", targetFps: 60, ssr: true, probeGi: true, clustered: true });
              staticDirtyRef.current = true;
              saveCareer();
              setFrame((f) => f + 1);
            },
          },
          {
            label: `Adaptive target: ${career.adaptiveKnobs?.targetFps ?? 60} fps`,
            action: () => {
              const k = career.adaptiveKnobs ?? { mode: "auto" as const, targetFps: 60 as const, ssr: true, probeGi: true, clustered: true };
              career.adaptiveKnobs = { ...k, targetFps: k.targetFps === 60 ? 30 : 60 };
              saveCareer();
              setFrame((f) => f + 1);
            },
          },
          ...(["ssr", "probeGi", "clustered"] as const).map((key) => ({
            label: `${key === "ssr" ? "SSR reflections" : key === "probeGi" ? "Probe GI" : "Clustered lighting"}: ${career.adaptiveKnobs?.[key] === false ? "Off (your choice)" : "On"}`,
            action: () => {
              const k = career.adaptiveKnobs ?? { mode: "auto" as const, targetFps: 60 as const, ssr: true, probeGi: true, clustered: true };
              career.adaptiveKnobs = { ...k, [key]: !k[key] };
              staticDirtyRef.current = true;
              saveCareer();
              setFrame((f) => f + 1);
            },
          })),
          { label: "Back", action: () => goto("menu") },
        ];
      case "lan":
        return [
          {
            label: "Host versus",
            detail: "Get a session code for your LAN",
            action: () => {
              try {
                const reply = Sevyn.gameNet(
                  JSON.stringify({ op: "host", name: "Underground", seed: 7 }),
                ) as { ok: boolean; code?: string | null; port?: number; error?: string };
                if (reply.ok) {
                  netRef.current = { mode: "host", peerId: 0 };
                  setNetText(
                    reply.code
                      ? `Hosting — code ${reply.code} (same LAN). Start when they join.`
                      : `Hosting on port ${reply.port ?? 47921} — join by IP:port on this network.`,
                  );
                } else {
                  setNetText("Host failed: " + (reply.error ?? "daemon unavailable"));
                }
              } catch (e) {
                setNetText("Host failed: " + (e instanceof Error ? e.message : String(e)));
              }
            },
          },
          {
            label: "Join with code above",
            action: () => {
              const code = joinCode.trim();
              if (!parseSessionCode(code) && !/^\d+\.\d+\.\d+\.\d+:\d+$/.test(code)) {
                setNetText("That code does not decode — check it and try again.");
                return;
              }
              try {
                const reply = Sevyn.gameNet(
                  JSON.stringify(
                    parseSessionCode(code)
                      ? { op: "join", name: "Underground", code }
                      : { op: "join", name: "Underground", addr: code },
                  ),
                ) as { ok: boolean; error?: string };
                if (reply.ok) {
                  netRef.current = { mode: "guest", peerId: 1 };
                  setNetText("Joined — waiting for the host to start the versus circuit.");
                } else {
                  setNetText("Join failed: " + (reply.error ?? "daemon unavailable"));
                }
              } catch (e) {
                setNetText("Join failed: " + (e instanceof Error ? e.message : String(e)));
              }
            },
          },
          {
            label: "Start versus circuit (host)",
            detail: "Ghost contact: you see each other, no collision",
            disabled: netRef.current.mode !== "host",
            action: () => {
              try {
                Sevyn.gameNet(JSON.stringify({ op: "start" }));
              } catch {
                // Start locally regardless; guest may need rejoin.
              }
              startRace(EVENTS[0], true);
            },
          },
          {
            label: "Free roam with ghost",
            disabled: netRef.current.mode === "off",
            action: () => goto("roam"),
          },
          {
            label: "Disconnect",
            action: () => {
              try {
                Sevyn.gameNet(JSON.stringify({ op: "leave" }));
              } catch {
                // Already gone.
              }
              netRef.current = { mode: "off", peerId: 0 };
              remoteRef.current = null;
              setNetText("LAN only — same network, no internet matchmaking or NAT traversal.");
            },
          },
          { label: "Back", action: () => goto("menu") },
        ];
      case "results": {
        const result = resultRef.current;
        return [
          {
            label: race ? `Race again: ${race.event.name}` : "Race again",
            action: () => race && startRace(race.event, versusRef.current),
          },
          { label: "Events", action: () => goto("events") },
          { label: "Free Roam", action: () => goto("roam") },
          { label: "Garage", detail: result ? `+${result.cash} credits banked` : "", action: () => goto("garage") },
          { label: "Main Menu", action: () => goto("menu") },
        ];
      }
      case "help":
        return [{ label: "Back", action: () => goto("menu") }];
      default:
        return [];
    }
  };

  menuActionRef.current = (key: string) => {
    if (key === "hud") {
      hudDebugRef.current = !hudDebugRef.current;
      setHudDebug(hudDebugRef.current);
      return;
    }
    if (key === "guidance") {
      guidanceRef.current = !guidanceRef.current;
      setGuidanceOn(guidanceRef.current);
      if (!guidanceRef.current) wrongWayRef.current = initialWrongWay();
      return;
    }
    const current = screenRef.current;
    if (
      key === "radar-zoom" &&
      (current === "race" || current === "roam" || current === "hartford")
    ) {
      radarZoomRef.current = cycleRadarZoom(radarZoomRef.current);
      setRadarZoomIdx(radarZoomRef.current);
      setNotice(
        `Map ${radarZoom(radarZoomRef.current).label} · ${radarScaleLabel(radarZoom(radarZoomRef.current).radiusM)}`,
      );
      return;
    }
    if (
      key === "radar-north" &&
      (current === "race" || current === "roam" || current === "hartford")
    ) {
      radarModeRef.current = radarModeRef.current === "heading" ? "north" : "heading";
      setRadarMode(radarModeRef.current);
      setNotice(radarModeRef.current === "north" ? "Map north-up" : "Map heading-up");
      return;
    }
    if (key === "mute") {
      careerRef.current.muted = !careerRef.current.muted;
      if (careerRef.current.muted) void Sevyn.audioStop().catch(() => "");
      saveCareer();
      setFrame((f) => f + 1);
      return;
    }
    if (key === "camera" && (current === "race" || current === "roam" || current === "hartford")) {
      cameraModeRef.current = (cameraModeRef.current + 1) % 2;
      return;
    }
    if (key === "reset" && current === "roam" && roamRef.current) {
      resetToRoad(roamRef.current.vehicle);
      return;
    }
    if (key === "reset" && current === "hartford" && hartfordRef.current) {
      resetHartfordToRoad(hartfordRef.current);
      staticDirtyRef.current = true;
      return;
    }
    if (key === "reset" && current === "race" && raceRef.current) {
      const player = playerRacer(raceRef.current);
      const gate = raceRef.current.route[player.gate];
      player.vehicle.x = gate.x;
      player.vehicle.z = gate.z;
      player.vehicle.heading = gate.heading;
      player.vehicle.vx = 0;
      player.vehicle.vz = 0;
      return;
    }
    if (key === "pause" && (current === "race" || current === "roam" || current === "hartford")) {
      pausedRef.current = !pausedRef.current;
      setPaused(pausedRef.current);
      return;
    }
    if (key === "interact" && current === "hartford" && hartfordRef.current) {
      setNotice(acceptCountyContract(hartfordRef.current));
      setFrame((f) => f + 1);
      return;
    }
    if (key === "interior" && current === "hartford" && hartfordRef.current) {
      const h = hartfordRef.current;
      const result = useCurrentInterior(h, careerRef.current.cash);
      if (result.cost > 0) {
        careerRef.current.cash -= result.cost;
        if (result.repaired) careerRef.current.repairsPaid = (careerRef.current.repairsPaid ?? 0) + result.cost;
      }
      storeDamage(careerRef.current, careerRef.current.currentCar, h.damage);
      setNotice(result.message);
      saveCareer();
      setFrame((f) => f + 1);
      return;
    }
    if (key === "repair" && current === "hartford" && hartfordRef.current) {
      const h = hartfordRef.current;
      const { repairCost, repairDamage } = countyRepair;
      const cost = repairCost(h.damage);
      if (cost <= 0) setNotice("No damage to repair");
      else if (careerRef.current.cash < cost) setNotice(`Repair needs ${cost}cr`);
      else {
        careerRef.current.cash -= repairDamage(h.damage);
        careerRef.current.repairsPaid =
          (careerRef.current.repairsPaid ?? 0) + cost;
        setNotice(`Repaired for ${cost}cr`);
        saveCareer();
      }
      setFrame((f) => f + 1);
      return;
    }
    if (key === "interact" && current === "roam") {
      nearestMarker()?.action();
      return;
    }
    if (current === "race" || current === "roam" || current === "hartford") {
      if (key === "back") goto("menu");
      return;
    }
    const items = menuItems();
    if (key === "up") setFocus((f) => (f - 1 + items.length) % items.length);
    else if (key === "down") setFocus((f) => (f + 1) % items.length);
    else if (key === "left" && current === "garage") {
      setGarageTab((t) => (t + 5) % 6);
      setFocus(0);
    } else if (key === "right" && current === "garage") {
      setGarageTab((t) => (t + 1) % 6);
      setFocus(0);
    } else if (key === "confirm") {
      const item = items[Math.min(focus, items.length - 1)];
      if (item && !item.disabled) item.action();
    } else if (key === "back" && current !== "menu") {
      goto("menu");
    }
  };

  const items = menuItems();
  const hartford = hartfordRef.current;
  const playerVehicle =
    screen === "race" && race
      ? playerRacer(race).vehicle
      : screen === "hartford"
        ? hartford?.vehicle
        : roam?.vehicle;
  const speedKmh = playerVehicle ? Math.round(vehicleSpeed(playerVehicle) * 3.6) : 0;
  const marker = screen === "roam" ? nearestMarker() : null;

  // Phone-maps style race map (Kevon: "look similar to maps on a
  // phone") on the Wave 7 radar: player
  // pinned to the centre, world rotates with heading (or
  // north-up), real road network, route/blips/shields on top.
  // Pure projection/styling lives in ./minimap (unit-tested);
  // this renders its segments as rotated Views.
  const minimap = (size: number): React.ReactElement => {
    const vehicle = playerVehicle;
    if (!vehicle) return <View style={{ width: size, height: size }} />;
    const zoom = radarZoom(radarZoomIdx);
    const view: RadarView = {
      cx: vehicle.x,
      cz: vehicle.z,
      heading: vehicle.heading,
      mode: radarMode,
      radiusM: effectiveRadiusM(zoom.radiusM, vehicleSpeed(vehicle)),
      size,
    };
    // Road source: downtown OSM ways at street/city scale inside
    // the Hartford clip, county OSM ways (I-84/I-91 refs) at
    // county/region scale or outside downtown, procedural grid
    // in race/roam. Never both Hartford layers at once (the
    // county arterials would double-draw downtown streets).
    let roads: readonly RadarRoad[];
    let sourceId: string;
    if (screen === "hartford") {
      if (view.radiusM <= 1200 && hartfordInBounds(vehicle.x, vehicle.z)) {
        roads = HARTFORD_RADAR_ROADS;
        sourceId = "hartford";
      } else {
        roads = countyRepair.countyRoads();
        sourceId = "county";
      }
    } else {
      roads = proceduralCityRoads();
      sourceId = "grid";
    }
    // Cached road layer: rebuilt only when the quantized centre
    // (12 m), heading (2 deg), radius or source changes, so the
    // hundreds of road Views bail out of most HUD frames.
    const cacheKey = [
      sourceId,
      view.mode,
      Math.round(view.cx / 12),
      Math.round(view.cz / 12),
      view.mode === "heading" ? Math.round(view.heading / 0.035) : 0,
      Math.round(view.radiusM / 25),
      size,
    ].join("|");
    let roadLayer: React.ReactElement;
    if (radarRoadCacheRef.current?.key === cacheKey) {
      roadLayer = radarRoadCacheRef.current.el;
    } else {
      const segments = buildRadarSegments(roads, view);
      roadLayer = (
        <>
          {segments.map((seg, i) => (
            <React.Fragment key={"rd" + i}>
              {seg.casing ? (
                <View
                  style={{
                    position: "absolute",
                    left: (seg.x1 + seg.x2) / 2 - seg.length / 2,
                    top: (seg.y1 + seg.y2) / 2 - (seg.widthPx + 2) / 2,
                    width: seg.length,
                    height: seg.widthPx + 2,
                    borderRadius: (seg.widthPx + 2) / 2,
                    opacity: seg.opacity,
                    backgroundColor: seg.casing,
                    transform: [{ rotate: seg.angleDeg + "deg" }],
                  }}
                />
              ) : null}
              <View
                style={{
                  position: "absolute",
                  left: (seg.x1 + seg.x2) / 2 - seg.length / 2,
                  top: (seg.y1 + seg.y2) / 2 - seg.widthPx / 2,
                  width: seg.length,
                  height: seg.widthPx,
                  borderRadius: seg.widthPx / 2,
                  opacity: seg.opacity,
                  backgroundColor: seg.color,
                  transform: [{ rotate: seg.angleDeg + "deg" }],
                }}
              />
            </React.Fragment>
          ))}
        </>
      );
      radarRoadCacheRef.current = { key: cacheKey, el: roadLayer };
    }
    const shields = buildInterstateShields(roads, view);
    const roadLabels = buildRoadLabels(roads, view);

    // Blips (POI / businesses / towns / events / rivals).
    const blipInputs: RadarBlipInput[] = [];
    if (screen === "race" && race) {
      for (const r of race.racers) {
        if (!r.isPlayer) blipInputs.push({ kind: "rival", x: r.vehicle.x, z: r.vehicle.z });
      }
    } else if (screen === "hartford" && hartford) {
      for (const it of countyRepair.COUNTY_INTERIORS) {
        blipInputs.push({ kind: it.kind, x: it.x, z: it.z, label: it.name });
      }
      for (const lm of HARTFORD_LANDMARKS) {
        blipInputs.push({ kind: "landmark", x: lm.x, z: lm.z, label: lm.n });
      }
      for (const place of countyRepair.COUNTY_PLACES) {
        blipInputs.push({ kind: "place", x: place.x, z: place.z, label: place.n });
      }
      if (hartford.contract) {
        blipInputs.push({
          kind: "board",
          x: hartford.contract.toX,
          z: hartford.contract.toZ,
          label: hartford.contract.to,
        });
      }
      for (const p of hartford.pursuers) {
        blipInputs.push({ kind: "rival", x: p.x, z: p.z });
      }
    } else if (roam) {
      const city = cityRef.current;
      blipInputs.push({ kind: "garage", x: city.garage[0], z: city.garage[1], label: "Garage" });
      for (const event of EVENTS) {
        const gate = routeForMode(event.mode)[0];
        blipInputs.push({ kind: "event", x: gate.x, z: gate.z, label: event.name });
      }
      city.shards.forEach(([sx, sz], i) => {
        if (!career.shards.includes(i)) blipInputs.push({ kind: "shard", x: sx, z: sz });
      });
    }
    const blips = projectBlips(blipInputs, view);

    // Race guidance overlay: route polyline + numbered markers
    // + NEXT/FIN, preserved from the old minimap but projected
    // through the rotating radar (rim-clamped when off-radar).
    let routeOverlay: React.ReactElement | null = null;
    if (screen === "race" && race && guidanceOn && race.event.mode !== "drift") {
      const player = playerRacer(race);
      const { segments, markers } = minimapRoute(
        race.route,
        player.gate,
        player.lap,
        race.event.laps,
        size,
        radarProjectFn(view),
        race.event.mode === "circuit",
      );
      routeOverlay = (
        <>
          {segments.map((seg, i) => {
            const w = seg.state === "next" ? 6 : 3;
            return (
              <React.Fragment key={"seg" + i}>
                {seg.state === "next" ? (
                  <View
                    style={{
                      position: "absolute",
                      left: (seg.x1 + seg.x2) / 2 - seg.length / 2,
                      top: (seg.y1 + seg.y2) / 2 - 4,
                      width: seg.length,
                      height: 8,
                      borderRadius: 4,
                      backgroundColor: RADAR_COLORS.routeCasing,
                      transform: [{ rotate: seg.angleDeg + "deg" }],
                    }}
                  />
                ) : null}
                <View
                  style={{
                    position: "absolute",
                    left: (seg.x1 + seg.x2) / 2 - seg.length / 2,
                    top: (seg.y1 + seg.y2) / 2 - w / 2,
                    width: seg.length,
                    height: w,
                    borderRadius: w / 2,
                    opacity: seg.state === "done" ? 0.35 : 1,
                    backgroundColor:
                      seg.state === "next"
                        ? RADAR_COLORS.route
                        : seg.state === "done"
                          ? GUIDANCE_COLORS.done
                          : RADAR_COLORS.routeUpcoming,
                    transform: [{ rotate: seg.angleDeg + "deg" }],
                  }}
                />
              </React.Fragment>
            );
          })}
          {markers.map((m) =>
            m.state === "next" || m.state === "final" ? (
              <React.Fragment key={"mk" + m.number}>
                <View
                  style={{
                    position: "absolute",
                    left: m.left - 7,
                    top: m.top - 7,
                    width: 14,
                    height: 14,
                    borderRadius: 7,
                    backgroundColor: RADAR_COLORS.destination,
                    borderWidth: 2,
                    borderColor: "#ffffff",
                  }}
                />
                <Text
                  style={{
                    position: "absolute",
                    left: Math.min(size - 34, Math.max(2, m.left - 12)),
                    top: Math.min(size - 14, Math.max(2, m.top - 20)),
                    fontSize: 9,
                    fontWeight: "bold",
                    color: "#ffffff",
                  }}
                >
                  {m.state === "final" ? "FIN" : "NEXT"}
                </Text>
              </React.Fragment>
            ) : (
              <View
                key={"mk" + m.number}
                style={{
                  position: "absolute",
                  left: m.left - 6,
                  top: m.top - 6,
                  width: 12,
                  height: 12,
                  borderRadius: 6,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor:
                    m.state === "done" ? "transparent" : GUIDANCE_COLORS.upcoming,
                  borderWidth: 1,
                  borderColor: GUIDANCE_COLORS.done,
                }}
              >
                <Text
                  style={{
                    fontSize: 8,
                    fontWeight: "bold",
                    color: GUIDANCE_COLORS.player,
                  }}
                >
                  {m.state === "done" ? "✓" : m.number}
                </Text>
              </View>
            ),
          )}
        </>
      );
    } else if (screen === "race" && race) {
      // Guidance off / drift: still show the target gate as a
      // rim-clamped event blip (old behaviour, radar-projected).
      const player = playerRacer(race);
      const gate = race.route[player.gate];
      if (gate) {
        const p = projectBlips([{ kind: "event", x: gate.x, z: gate.z }], view)[0];
        if (p) {
          routeOverlay = (
            <View
              style={{
                position: "absolute",
                left: p.left - 5,
                top: p.top - 5,
                width: 10,
                height: 10,
                borderRadius: 5,
                backgroundColor: "#4ade80",
                borderWidth: 2,
                borderColor: GUIDANCE_COLORS.player,
              }}
            />
          );
        }
      }
    }

    // Phone-nav turn chip: distance to next checkpoint.
    let turnChip: string | null = null;
    if (screen === "race" && race && guidanceOn) {
      const gate = race.route[playerRacer(race).gate];
      if (gate) {
        const d = Math.hypot(gate.x - vehicle.x, gate.z - vehicle.z);
        turnChip = d >= 1000 ? `NEXT ${(d / 1000).toFixed(1)} km` : `NEXT ${Math.round(d)} m`;
      }
    }
    const north = northIndicator(view);
    const centre = size / 2;
    return (
      <Pressable
        accessibilityLabel="Race map, tap to change zoom"
        onPress={() => menuActionRef.current("radar-zoom")}
        style={{
          width: size,
          height: size,
          borderRadius: 24,
          backgroundColor: RADAR_COLORS.land,
          borderWidth: 1,
          borderColor: RADAR_COLORS.ring,
          position: "relative",
          overflow: "hidden",
        }}
      >
        {/* Landmass disc + range rings */}
        <View
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            width: size,
            height: size,
            backgroundColor: RADAR_COLORS.land,
          }}
        />
        {[0.66, 0.33].map((f) => (
          <View
            key={"ring" + f}
            style={{
              position: "absolute",
              left: centre - centre * f,
              top: centre - centre * f,
              width: size * f,
              height: size * f,
              borderRadius: (size * f) / 2,
              borderWidth: 1,
              borderColor: "rgba(255,255,255,0.05)",
            }}
          />
        ))}
        {roadLayer}
        {/* Street labels along roads, phone-maps style */}
        {roadLabels.map((lb, i) => (
          <Text
            key={"rl" + i}
            style={{
              position: "absolute",
              left: lb.left - 40,
              top: lb.top - 7,
              width: 80,
              textAlign: "center",
              fontSize: lb.tier === "street" ? 8 : 9,
              fontWeight: lb.tier === "street" ? "normal" : "bold",
              color: RADAR_COLORS.label,
              transform: [{ rotate: lb.angleDeg + "deg" }],
            }}
          >
            {lb.text}
          </Text>
        ))}
        {routeOverlay}
        {/* POI blips */}
        {blips.map((b, i) =>
          b.kind === "rival" || b.kind === "place" ? (
            <View
              key={"blip" + i}
              style={{
                position: "absolute",
                left: b.left - 3,
                top: b.top - 3,
                width: 6,
                height: 6,
                borderRadius: 3,
                opacity: b.clamped ? 0.75 : 1,
                backgroundColor: b.color,
                borderWidth: 1,
                borderColor: "rgba(0,0,0,0.7)",
              }}
            />
          ) : (
            <View
              key={"blip" + i}
              style={{
                position: "absolute",
                left: b.left - 7,
                top: b.top - 7,
                width: 14,
                height: 14,
                borderRadius: 7,
                alignItems: "center",
                justifyContent: "center",
                opacity: b.clamped ? 0.8 : 1,
                backgroundColor: "rgba(32,36,42,0.92)",
                borderWidth: 1,
                borderColor: b.color,
              }}
            >
              <Text style={{ fontSize: 8, fontWeight: "bold", color: b.color }}>{b.glyph}</Text>
            </View>
          ),
        )}
        {/* Interstate shields */}
        {shields.map((sh) => (
          <View
            key={"shield" + sh.label}
            style={{
              position: "absolute",
              left: sh.left - 14,
              top: sh.top - 8,
              width: 28,
              height: 16,
              borderRadius: 4,
              overflow: "hidden",
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: RADAR_COLORS.shieldBg,
              borderWidth: 1,
              borderColor: RADAR_COLORS.shieldText,
            }}
          >
            <View style={{ position: "absolute", left: 0, right: 0, top: 0, height: 4, backgroundColor: RADAR_COLORS.shieldTop }} />
            <Text style={{ fontSize: 9, fontWeight: "bold", color: RADAR_COLORS.shieldText, marginTop: 3 }}>
              {sh.label}
            </Text>
          </View>
        ))}
        {/* Town names at county/region scale */}
        {blips
          .filter((b) => b.kind === "place" && b.label)
          .slice(0, 4)
          .map((b, i) => (
            <Text
              key={"place" + i}
              style={{
                position: "absolute",
                left: Math.min(size - 52, Math.max(2, b.left + 5)),
                top: Math.min(size - 14, Math.max(2, b.top - 6)),
                fontSize: 9,
                fontWeight: "bold",
                color: RADAR_COLORS.label,
              }}
            >
              {b.label}
            </Text>
          ))}
        {/* Navigation puck: accuracy halo + blue puck, centre */}
        <View style={{ position: "absolute", left: centre - 22, top: centre - 22, width: 44, height: 44, borderRadius: 22, backgroundColor: "rgba(10,132,255,0.18)" }} />
        <View style={{ position: "absolute", left: centre - 13, top: centre - 13, width: 26, height: 26, borderRadius: 13, backgroundColor: RADAR_COLORS.player, borderWidth: 2.5, borderColor: "#ffffff" }} />
        <View
          style={{
            position: "absolute",
            left: centre - 8,
            top: centre - 8,
            width: 16,
            height: 16,
            alignItems: "center",
            justifyContent: "center",
            transform: [{ rotate: playerArrowDeg(view) + "deg" }],
          }}
        >
          <View
            style={{
              width: 0,
              height: 0,
              borderLeftWidth: 7,
              borderRightWidth: 7,
              borderBottomWidth: 14,
              borderLeftColor: "transparent",
              borderRightColor: "transparent",
              borderBottomColor: "#ffffff",
              position: "absolute",
            }}
          />
          <View
            style={{
              width: 0,
              height: 0,
              borderLeftWidth: 5,
              borderRightWidth: 5,
              borderBottomWidth: 11,
              borderLeftColor: "transparent",
              borderRightColor: "transparent",
              borderBottomColor: RADAR_COLORS.player,
            }}
          />
        </View>
        {/* North indicator riding the rim */}
        <View
          style={{
            position: "absolute",
            left: north.left - 8,
            top: north.top - 8,
            width: 16,
            height: 16,
            borderRadius: 8,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: "#ffffff",
            borderWidth: 1,
            borderColor: "rgba(0,0,0,0.25)",
          }}
        >
          <Text style={{ fontSize: 9, fontWeight: "bold", color: "#ea4335" }}>N</Text>
        </View>
        {turnChip ? (
          <View style={{ position: "absolute", left: 8, top: 8, borderRadius: 12, paddingHorizontal: 8, paddingVertical: 4, backgroundColor: RADAR_COLORS.route }}>
            <Text style={{ fontSize: 10, fontWeight: "bold", color: "#ffffff" }}>{turnChip}</Text>
          </View>
        ) : null}
        {/* Zoom / scale readout */}
        <Text
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 7,
            textAlign: "center",
            fontSize: 9,
            fontWeight: "bold",
            color: RADAR_COLORS.labelMuted,
          }}
        >
          {`${radarScaleLabel(view.radiusM)}${view.mode === "north" ? " · N-up" : ""}`}
        </Text>
      </Pressable>
    );
  };

  const hud = (
    <>
      {/* Top-left: title / status */}
      <View style={{ position: "absolute", left: 16, top: 12 }}>
        {hudDebug ||
        (screen !== "race" && screen !== "roam" && screen !== "hartford") ? (
          <>
            <Text style={{ fontSize: 22, fontWeight: "bold", color: TEXT }}>
              SEVYN <Text style={{ color: ACCENT }}>UNDERGROUND</Text>
            </Text>
            <Text style={{ fontSize: 12, color: MUTED }}>
              {`Level ${level} · ${career.cash} credits · ${carById(career.currentCar).name}`}
            </Text>
          </>
        ) : null}
        {hudDebug ? (
          <>
            <Text style={{ fontSize: 11, color: MUTED }}>{surface.label}</Text>
            <Text style={{ fontSize: 11, color: MUTED }}>{presentText}</Text>
            <Text style={{ fontSize: 11, color: MUTED }}>{worldText}</Text>
            <Text style={{ fontSize: 11, color: MUTED }}>{perfText}</Text>
          </>
        ) : null}
        {audioRef.current.unavailable ? (
          <Text style={{ fontSize: 11, color: "#fbbf24" }}>
            Sound unavailable ({audioRef.current.unavailable})
          </Text>
        ) : null}
        {!surface.wgpu ? (
          <Text style={{ fontSize: 13, color: "#fbbf24", marginTop: 6, maxWidth: 420 }}>
            3D surface unavailable on this host — menus and career still work; driving
            needs sevyn-gamed with a wgpu adapter.
          </Text>
        ) : null}
      </View>

      {(screen === "race" || screen === "roam" || screen === "hartford") && playerVehicle ? (
        <>
          <View style={{ position: "absolute", right: 16, top: 12 }}>{minimap(168)}</View>
          {/* Speedo */}
          <View
            style={{
              position: "absolute",
              right: 18,
              bottom: 16,
              alignItems: "flex-end",
              backgroundColor: "rgba(6,10,20,0.72)",
              borderRadius: 18,
              borderWidth: 1,
              borderColor: "rgba(34,211,238,0.30)",
              borderTopWidth: 3,
              borderTopColor: ACCENT,
              paddingHorizontal: 16,
              paddingVertical: 12,
            }}
          >
            <Text style={{ fontSize: 48, fontWeight: "bold", color: TEXT, letterSpacing: -1 }}>
              {speedKmh}
              <Text style={{ fontSize: 15, color: MUTED }}> km/h</Text>
            </Text>
            <Text style={{ fontSize: 14, color: ACCENT }}>
              {playerVehicle.gear === 0 ? "R" : `Gear ${playerVehicle.gear}`} ·{" "}
              {Math.round(playerVehicle.rpm)} rpm
            </Text>
            <View
              style={{
                width: 170,
                height: 7,
                backgroundColor: "rgba(148,163,184,0.3)",
                borderRadius: 4,
                marginTop: 6,
              }}
            >
              <View
                style={{
                  width: Math.min(170, ((playerVehicle.rpm - 900) / 6700) * 170),
                  height: 7,
                  borderRadius: 4,
                  backgroundColor:
                    playerVehicle.rpm > 6800 ? "#ef4444" : ACCENT,
                }}
              />
            </View>
            <View
              style={{
                width: 170,
                height: 7,
                backgroundColor: "rgba(148,163,184,0.3)",
                borderRadius: 4,
                marginTop: 4,
              }}
            >
              <View
                style={{
                  width: Math.min(
                    170,
                    (playerVehicle.nitro /
                      Math.max(0.1, applyUpgrades(carById(career.currentCar), setupFor(career, career.currentCar)).nitroCapacity)) *
                      170,
                  ),
                  height: 7,
                  borderRadius: 4,
                  backgroundColor: PINK,
                }}
              />
            </View>
            <Text
              style={{
                fontSize: 11,
                fontWeight: "bold",
                letterSpacing: 1.5,
                color: playerVehicle.nitroActive ? PINK : MUTED,
                marginTop: 4,
              }}
            >
              NITRO{" "}
              {Math.round(
                (playerVehicle.nitro /
                  Math.max(
                    0.1,
                    applyUpgrades(
                      carById(career.currentCar),
                      setupFor(career, career.currentCar),
                    ).nitroCapacity,
                  )) *
                  100,
              )}
              %{playerVehicle.nitroActive ? " · BOOST" : ""}
            </Text>
          </View>
          {/* Touch controls (hidden once keyboard/pad seen) */}
          {touchUi ? (
            <>
          <View style={{ position: "absolute", left: 16, bottom: 16, flexDirection: "row" }}>
            {touchButton("◀", { steer: -1 })}
            {touchButton("▶", { steer: 1 })}
            {touchButton("DRIFT", { handbrake: true })}
          </View>
          <View style={{ position: "absolute", right: 210, bottom: 16, flexDirection: "row" }}>
            {touchButton("BRAKE", { brake: 1 })}
            {touchButton("GAS", { throttle: 1 })}
            {touchButton("NITRO", { nitro: true })}
          </View>
            </>
          ) : null}
        </>
      ) : null}

      {screen === "race" && race && guidanceOn && race.event.mode !== "drift"
        ? (() => {
            const player = playerRacer(race);
            const g = guidanceHud({
              route: race.route,
              gate: player.gate,
              lap: player.lap,
              laps: race.event.laps,
              mode: race.event.mode,
              position: racePositions(race).indexOf(player) + 1,
              fieldSize: race.racers.length,
              vehicle: player.vehicle,
            });
            const wrongWay = wrongWayRef.current.flagged;
            return (
              <View
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  top: 12,
                  alignItems: "center",
                }}
              >
                <View
                  style={{
                    backgroundColor: GUIDANCE_COLORS.panel,
                    borderRadius: 14,
                    borderWidth: 2,
                    borderColor: wrongWay
                      ? GUIDANCE_COLORS.wrongWay
                      : GUIDANCE_COLORS.next,
                    paddingHorizontal: 18,
                    paddingVertical: 8,
                    alignItems: "center",
                  }}
                >
                  <Text
                    style={{
                      fontSize: 36,
                      fontWeight: "bold",
                      color: GUIDANCE_COLORS.player,
                    }}
                  >
                    {g.glyph} {g.distanceLabel}
                    <Text style={{ fontSize: 16, color: GUIDANCE_COLORS.next }}>
                      {"  "}
                      {g.checkpointLabel}
                    </Text>
                  </Text>
                  <Text
                    style={{
                      fontSize: 19,
                      fontWeight: "bold",
                      color: GUIDANCE_COLORS.player,
                    }}
                  >
                    {g.positionLabel}
                    {g.lapLabel ? `  ·  ${g.lapLabel}` : ""}
                    <Text style={{ fontSize: 14, color: MUTED }}>
                      {"  ·  "}
                      {g.remainingLabel}
                    </Text>
                  </Text>
                </View>
                {wrongWay ? (
                  <View
                    style={{
                      marginTop: 10,
                      backgroundColor: GUIDANCE_COLORS.wrongWay,
                      borderRadius: 12,
                      borderWidth: 3,
                      borderColor: GUIDANCE_COLORS.outline,
                      paddingHorizontal: 20,
                      paddingVertical: 10,
                      opacity: Math.floor(timeRef.current * 2) % 2 === 0 ? 1 : 0.75,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 30,
                        fontWeight: "bold",
                        color: GUIDANCE_COLORS.outline,
                      }}
                    >
                      {"/// ⚠ WRONG WAY — TURN AROUND ///"}
                    </Text>
                  </View>
                ) : null}
              </View>
            );
          })()
        : null}

      {screen === "race" && race ? (
        <View
          style={{
            position: "absolute",
            left: 16,
            top: hudDebug ? 150 : 16,
            backgroundColor: PANEL,
            borderRadius: 12,
            padding: 12,
          }}
        >
          <Text style={{ fontSize: 17, fontWeight: "bold", color: TEXT }}>
            {race.event.name}
          </Text>
          {race.event.mode === "drift" ? (
            <>
              <Text style={{ fontSize: 15, color: ACCENT }}>
                Drift {race.driftScore} / {race.event.targetScore}
                {race.driftChain > 0 ? `  +${Math.round(race.driftChain)} chain` : ""}
              </Text>
              <Text style={{ fontSize: 13, color: MUTED }}>
                {Math.max(0, 120 - race.time).toFixed(0)}s left · best chain{" "}
                {race.driftBestChain}
              </Text>
            </>
          ) : (
            <>
              <Text style={{ fontSize: 15, color: ACCENT }}>
                Position {racePositions(race).indexOf(playerRacer(race)) + 1}/
                {race.racers.length}
                {versusRef.current && remoteRef.current
                  ? remoteRef.current.progress >
                    racerProgress(race, playerRacer(race))
                    ? " · rival ahead"
                    : " · you lead"
                  : ""}
              </Text>
              <Text style={{ fontSize: 13, color: MUTED }}>
                {race.event.mode === "circuit"
                  ? `Lap ${Math.min(race.event.laps, playerRacer(race).lap + 1)}/${race.event.laps} · `
                  : ""}
                {race.time.toFixed(1)}s · near misses {race.nearMisses}
              </Text>
              {racePositions(race)
                .slice(0, 6)
                .map((r, i) => (
                  <Text
                    key={r.name}
                    style={{
                      fontSize: 12,
                      color: r.isPlayer ? ACCENT : MUTED,
                    }}
                  >
                    {i + 1}. {r.name}
                    {r.finished ? `  ${r.finishTime.toFixed(1)}s` : ""}
                  </Text>
                ))}
            </>
          )}
          {race.message && race.time < race.messageUntil ? (
            <Text style={{ fontSize: 14, color: "#4ade80", marginTop: 4 }}>
              {race.message}
            </Text>
          ) : null}
          {race.launchQuality ? (
            <Text style={{ fontSize: 12, color: MUTED }}>{race.launchQuality}</Text>
          ) : null}
        </View>
      ) : null}

      {screen === "race" && race?.phase === "countdown" ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: height * 0.3,
            alignItems: "center",
          }}
        >
          <Text style={{ fontSize: 84, fontWeight: "bold", color: ACCENT }}>
            {Math.max(1, Math.ceil(race.countdown))}
          </Text>
          <Text style={{ fontSize: 15, color: TEXT }}>
            {race.event.mode === "drag"
              ? "Hold revs in the green — launch on GO"
              : "Get ready…"}
          </Text>
        </View>
      ) : null}

      {screen === "roam" ? (
        <View
          style={{
            position: "absolute",
            left: 16,
            top: hudDebug ? 150 : 16,
            backgroundColor: PANEL,
            borderRadius: 12,
            padding: 12,
          }}
        >
          <Text style={{ fontSize: 15, fontWeight: "bold", color: TEXT }}>Free Roam</Text>
          <Text style={{ fontSize: 12, color: MUTED }}>
            Pink arches = events · cyan = garage · shards {career.shards.length}/20
          </Text>
          {marker ? (
            <Pressable onPress={marker.action}>
              <Text style={{ fontSize: 15, color: "#4ade80", marginTop: 6 }}>
                {marker.label}
              </Text>
            </Pressable>
          ) : null}
          {notice ? (
            <Text style={{ fontSize: 13, color: ACCENT, marginTop: 4 }}>{notice}</Text>
          ) : null}
        </View>
      ) : null}

      {screen === "hartford" && hartford ? (
        <View
          style={{
            position: "absolute",
            left: 16,
            top: hudDebug ? 150 : 16,
            backgroundColor: PANEL,
            borderRadius: 12,
            padding: 12,
            maxWidth: 430,
          }}
        >
          {hudDebug ? (
            <Text style={{ fontSize: 15, fontWeight: "bold", color: TEXT }}>
              Hartford — real downtown free-roam
            </Text>
          ) : null}
          <Text style={{ fontSize: 12, color: MUTED }}>
            {(() => {
              const road = nearestHartfordRoad(
                hartford.vehicle.x,
                hartford.vehicle.z,
                hartford.vehicle.y - 0.42,
              );
              const near = nearestHartfordLandmark(hartford.vehicle.x, hartford.vehicle.z);
              const roadLabel = road.name
                ? road.name
                : road.ref
                  ? road.ref.replace(/^(I|US|CT) /, "$1-").split(";")[0]
                  : "";
              const biz = nearestHartfordBusiness(hartford.vehicle.x, hartford.vehicle.z);
              return (
                (roadLabel
                  ? `${roadLabel}${road.elevated ? " (elevated)" : ""} · `
                  : "") +
                (hudDebug
                  ? `elev ${(hartford.vehicle.y - 0.42).toFixed(0)} m`
                  : "") +
                (biz && biz.dist < 70
                  ? ` · ${biz.business.n} ${Math.round(biz.dist)} m`
                  : near
                    ? ` · ${near.landmark.n} ${Math.round(near.dist)} m`
                    : "")
              );
            })()}
          </Text>
          {hudDebug ? (
            <>
              <Text style={{ fontSize: 11, color: MUTED }}>
                {hartfordStatsLabel(hartford)}
              </Text>
              <Text style={{ fontSize: 11, color: MUTED }}>
                {`Landmarks visited ${hartford.visited.length}/${HARTFORD_LANDMARKS.length} · gold markers · R resets to road`}
              </Text>
            </>
          ) : null}
          <Text style={{ fontSize: 11, color: ACCENT }}>
            {countyHudLabel(hartford)}
          </Text>
          {hudDebug ? (
            <Text style={{ fontSize: 10, color: MUTED }}>
              County roads/towns are real OSM; buildings/terrain outside downtown are not modelled. E = contract · F = interior · G = repair · H = horn (traffic yields)
            </Text>
          ) : null}
          {notice ? (
            <Text style={{ fontSize: 13, color: "#4ade80", marginTop: 4 }}>{notice}</Text>
          ) : null}
          <Text style={{ fontSize: 9, color: MUTED, marginTop: 4 }}>
            {hudDebug
              ? HARTFORD_ATTRIBUTION + " County: " + COUNTY_ATTRIBUTION
              : "© OpenStreetMap contributors (ODbL) · USGS NED"}
          </Text>
        </View>
      ) : null}

      {paused ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: height * 0.36,
            alignItems: "center",
          }}
        >
          <View style={{ backgroundColor: PANEL, borderRadius: 14, padding: 22, alignItems: "center" }}>
            <Text style={{ fontSize: 30, fontWeight: "bold", color: TEXT }}>Paused</Text>
            <Pressable
              onPress={() => {
                pausedRef.current = false;
                setPaused(false);
              }}
              style={{ marginTop: 14, backgroundColor: ACCENT, borderRadius: 9, padding: 12 }}
            >
              <Text style={{ color: "#082f3a", fontWeight: "bold" }}>Resume</Text>
            </Pressable>
            <Pressable
              onPress={() => goto("menu")}
              style={{ marginTop: 10, backgroundColor: "rgba(148,163,184,0.25)", borderRadius: 9, padding: 12 }}
            >
              <Text style={{ color: TEXT, fontWeight: "bold" }}>Quit to menu</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {screen !== "race" && screen !== "roam" && screen !== "hartford" ? (
        <View
          style={{
            position: "absolute",
            left: 16,
            top: 110,
            width: Math.min(460, width - 32),
            maxHeight: height - 140,
            backgroundColor: PANEL,
            borderRadius: 14,
            padding: 14,
          }}
        >
          <Text style={{ fontSize: 20, fontWeight: "bold", color: TEXT, marginBottom: 8 }}>
            {screen === "menu"
              ? "Main Menu"
              : screen === "events"
                ? "Events"
                : screen === "garage"
                  ? `Garage — ${carById(career.currentCar).name}`
                  : screen === "career"
                    ? "Career"
                    : screen === "lan"
                      ? "LAN Versus"
                      : screen === "results"
                        ? "Results"
                        : "Help / Controls"}
          </Text>
          {screen === "career" ? (
            <Text style={{ fontSize: 13, color: MUTED, marginBottom: 10 }}>
              {`Level ${level} · rep ${career.rep} · ${career.cash} credits\n` +
                `Races ${career.races} · wins ${career.wins} · best drift ${career.bestDrift}\n` +
                `Cars owned ${career.ownedCars.length}/${CARS.length} · shards ${career.shards.length}/20\n` +
                "Credits are in-game only, saved on this device."}
            </Text>
          ) : null}
          {screen === "results" && resultRef.current && race ? (
            <Text style={{ fontSize: 15, color: TEXT, marginBottom: 10 }}>
              {race.event.mode === "drift"
                ? `Drift score ${race.driftScore} (target ${race.event.targetScore}) — ${resultRef.current.won ? "target smashed!" : "keep sliding"}`
                : `Finished P${resultRef.current.position} in ${race.event.name}${resultRef.current.won ? " — WINNER" : ""}`}
              {`\n+${resultRef.current.cash} credits · +${resultRef.current.rep} rep`}
            </Text>
          ) : null}
          {screen === "lan" ? (
            <>
              <Text style={{ fontSize: 13, color: MUTED, marginBottom: 8 }}>{netText}</Text>
              <TextInput
                value={joinCode}
                onChangeText={setJoinCode}
                placeholder="Session code or 192.168.1.5:47921"
                placeholderTextColor={MUTED}
                style={{
                  color: TEXT,
                  borderWidth: 1,
                  borderColor: "rgba(34,211,238,0.5)",
                  borderRadius: 9,
                  padding: 10,
                  marginBottom: 10,
                  fontSize: 15,
                }}
              />
            </>
          ) : null}
          {screen === "help" ? (
            <Text style={{ fontSize: 13, color: MUTED, marginBottom: 10 }}>
              {
                "DualSense / gamepad: left stick steer, R2 gas, L2 brake/reverse, " +
                "Cross handbrake, Circle nitro, Triangle camera, Options pause, " +
                "Create reset car, Square interact, LB/RB manual shift.\n\n" +
                "Keyboard: WASD/arrows drive, Space handbrake, Shift nitro, " +
                "E interact/shift up, Q shift down, R reset, C camera, P/Esc pause, M mute, " +
                "Tab debug HUD (adapter/present/perf/streaming lines). " +
                "N / D-pad Down toggles race guidance (road chevrons, checkpoint beacon, radar route, wrong-way warning). " +
                "Race map: phone-maps style, heading-up, labelled real roads, blue route (I-84/I-91 shields at county zoom); " +
                "Z / D-pad Up / tap radar cycles street-city-county-region zoom, B / right-stick click toggles north-up.\n\n" +
                "Drift: handbrake + steer at speed, counter-steer to hold it. " +
                "Drifting and near misses refill nitro. Ramps in the east plaza launch you.\n\n" +
                "Honest limits: AI uses mild rubber-banding (±8% pace by gap). " +
                "LAN is same-network only (no NAT traversal/matchmaking) and versus " +
                "contact is ghost (no collision with the rival). Engine sound is " +
                "synthesized RPM bands (load + throttle-lift coast variants), not " +
                "continuous pitch, and audiod is single-channel so effects briefly " +
                "interrupt the engine/ambience bed. Volume and mute live in Career. " +
                "Wet reflections are " +
                "streak/env approximations (not planar mirrors); turn Wet night realism " +
                "off in Career if the frame rate suffers.\n\n" +
                "Hartford: real downtown roads/buildings/landmarks from " +
                "OpenStreetMap + USGS NED bare-earth elevation (© OpenStreetMap contributors, " +
                "ODbL). Most building heights are estimates (only 94/1142 are " +
                "OSM-tagged); Capitol dome/Memorial Arch are simple silhouettes " +
                "at the real spots; I-84/I-91 decks are layer-derived " +
                "(~7 m/layer, drivable viaduct + ramps, guardrails). " +
                "Business/guide signs use real OSM names/destinations as " +
                "plain text (no logos). Hartford County: inner towns have " +
                "residential streets + building massing; outer towns are " +
                "roads/places only (outer tier), flat ground outside " +
                "downtown. Ray tracing is built in the engine but off by " +
                "default and unproven until RTX hardware. " +
                "Cone/barrier physics props are TS rigid bodies — the daemon " +
                "has no physics verb yet. " +
                "streaming cells load/unload around you (stats in the HUD)."
              }
            </Text>
          ) : null}
          {notice ? (
            <Text style={{ fontSize: 13, color: "#fbbf24", marginBottom: 8 }}>{notice}</Text>
          ) : null}
          {items.map((item, i) => (
            <Pressable
              key={item.label + i}
              onPress={() => {
                setFocus(i);
                if (!item.disabled) item.action();
              }}
              style={{
                paddingVertical: 8,
                paddingHorizontal: 10,
                borderRadius: 9,
                backgroundColor:
                  i === focus ? "rgba(34,211,238,0.22)" : "transparent",
                opacity: item.disabled ? 0.45 : 1,
              }}
            >
              <Text
                style={{
                  fontSize: 16,
                  fontWeight: i === focus ? "bold" : "normal",
                  color: i === focus ? ACCENT : TEXT,
                }}
              >
                {item.label}
              </Text>
              {item.detail ? (
                <Text style={{ fontSize: 12, color: MUTED }}>{item.detail}</Text>
              ) : null}
            </Pressable>
          ))}
          {screen === "garage" ? <GarageStats career={career} /> : null}
        </View>
      ) : null}
    </>
  );

  function touchButton(label: string, patch: Partial<VehicleInput>): React.ReactElement {
    return (
      <Pressable
        onPressIn={() => {
          touchUiRef.current = true;
          setTouchUi(true);
          touchRef.current = { ...touchRef.current, ...patch };
        }}
        onPressOut={() => {
          const next = { ...touchRef.current };
          for (const key of Object.keys(patch) as (keyof VehicleInput)[]) {
            delete next[key];
          }
          touchRef.current = next;
        }}
        style={{
          backgroundColor: "rgba(8,12,24,0.66)",
          borderRadius: 10,
          paddingHorizontal: 14,
          paddingVertical: 12,
          marginRight: 8,
          borderWidth: 1,
          borderColor: "rgba(34,211,238,0.35)",
        }}
      >
        <Text style={{ color: TEXT, fontWeight: "bold", fontSize: 13 }}>{label}</Text>
      </Pressable>
    );
  }

  return (
    <View
      style={{ flex: 1, backgroundColor: "#070b16" }}
      onLayout={(e) => {
        layoutRef.current = {
          x: e.nativeEvent.layout.x,
          y: e.nativeEvent.layout.y,
        };
      }}
    >
      {surface.wgpu ? (
        <SevynGameView
          surfaceId={SURFACE_ID}
          style={{ width, height, backgroundColor: "#0a1026", position: "relative" }}
        >
          {hud}
        </SevynGameView>
      ) : (
        <View style={{ width, height, backgroundColor: "#0a1026", position: "relative" }}>
          {hud}
        </View>
      )}
    </View>
  );
}

function GarageStats({ career }: { career: Career }): React.ReactElement {
  const car = carById(career.currentCar);
  const setup = setupFor(career, career.currentCar);
  const spec = applyUpgrades(car, setup);
  const bar = (label: string, frac: number): React.ReactElement => (
    <View key={label} style={{ flexDirection: "row", alignItems: "center", marginTop: 5 }}>
      <Text style={{ width: 86, fontSize: 12, color: MUTED }}>{label}</Text>
      <View
        style={{
          flex: 1,
          height: 8,
          borderRadius: 4,
          backgroundColor: "rgba(148,163,184,0.3)",
        }}
      >
        <View
          style={{
            width: `${Math.round(Math.max(4, Math.min(100, frac * 100)))}%`,
            height: 8,
            borderRadius: 4,
            backgroundColor: ACCENT,
          }}
        />
      </View>
    </View>
  );
  return (
    <View style={{ marginTop: 12 }}>
      {bar("Power", spec.engineAccel / 24)}
      {bar("Grip", spec.grip / 10)}
      {bar("Top speed", (75 * spec.topSpeedScale) / 92)}
      {bar("Nitro", spec.nitroCapacity / 10)}
      <Text style={{ fontSize: 12, color: MUTED, marginTop: 6 }}>
        {`${PAINTS[setup.paint].name} · ${NEONS[setup.neon].name} neon · ${WHEEL_STYLES[setup.wheel]} · ${SPOILERS[setup.spoiler]}`}
      </Text>
    </View>
  );
}
