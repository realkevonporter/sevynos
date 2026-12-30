// Sevyn Hero — arena melee (0.10.0 presentation pass).
// Cinematic intro (camera keyframes + letterbox) into wave
// melee vs AI, rendered by sevyn-gamed on the current engine
// pin; HUD is RN. Input: WASD/arrows move, J light, K heavy,
// L/Shift block, Space dodge, Enter skip/restart; gamepad:
// stick move, X light, Y heavy, LB block, A dodge.
// Honest limits labelled in HUD: procedural fighters, pose
// animation (no skeletal clips yet).

import * as React from "react";
import { Pressable, Text, useWindowDimensions, View } from "react-native";
import { SevynGameView } from "sevyn-game-view";
import {
  modelAssetPath,
  renderQualityForTier,
  surfaceLabel,
  type MeshInstance,
} from "@sevynos/game-engine";
import { GamepadButton, getGamepads, hasGamepadPermission } from "./gamepad";
import {
  frameJsonWithWorld,
  heroIntroCinematic,
  heroWorld,
  worldLabel,
} from "../game-world";
import {
  HERO_VERSION,
  NO_HERO_INPUT,
  ARCHETYPES,
  blendCinematic,
  cinematicFrame,
  fighterPaint,
  fighterPose,
  strikeFovKick,
  clothSway,
  heroDrsTargetMs,
  heroPerfLabel,
  heroTickDelayMs,
  initialHeroTier,
  stepHeroTier,
  newHero,
  nextHeroRenderScale,
  ragdollBlend,
  restartHero,
  stepHeroSubsteps,
  type HeroInput,
  type HeroState,
} from "./hero";

const SURFACE_ID = 3;
const STATIC_ID = "hero-arena";

export function HeroApp(): React.ReactElement {
  const { width, height } = useWindowDimensions();
  const stateRef = React.useRef<HeroState>(newHero());
  const keysRef = React.useRef<Set<number>>(new Set());
  const prevPadRef = React.useRef<boolean[]>([]);
  const staticSentRef = React.useRef(false);
  const layoutRef = React.useRef<{ x: number; y: number } | null>(null);
  const presentRef = React.useRef("shm");
  const presentRectRef = React.useRef("");
  const scaleRef = React.useRef(1);
  const tierRef = React.useRef(initialHeroTier());
  const emaRef = React.useRef(0);
  // 0.10.0 pose animation: previous positions derive ground
  // speed (movement writes pos directly, vx is knockback);
  // downSince stamps drive fall/settle + down fade.
  const prevPosRef = React.useRef<Map<string, { x: number; z: number }>>(new Map());
  const downSinceRef = React.useRef<Map<string, number>>(new Map());
  const targetRef = React.useRef(33.3);
  const [perfText, setPerfText] = React.useState("Perf: measuring…");
  const [, setFrame] = React.useState(0);
  const [surface, setSurface] = React.useState("Present: probing sevyn-gamed…");
  const [worldText, setWorldText] = React.useState("world: probing daemon…");

  React.useEffect(() => {
    try {
      Sevyn.onKey((ev: { key: number; pressed: boolean }) => {
        if (ev.pressed) keysRef.current.add(ev.key);
        else keysRef.current.delete(ev.key);
      });
    } catch {
      // Older host: gamepad/touch still play.
    }
    return () => {
      try {
        Sevyn.onKey(() => undefined);
      } catch {
        // Nothing to unregister.
      }
    };
  }, []);

  React.useEffect(() => {
    try {
      const parsed = JSON.parse(Sevyn.getDisplayStatus()) as {
        outputs?: Array<Record<string, unknown>>;
      };
      const out =
        parsed.outputs?.find((o) => o.primary === true && o.enabled !== false) ??
        parsed.outputs?.find((o) => o.enabled !== false) ??
        parsed.outputs?.[0];
      const mhz =
        typeof out?.refresh_mhz === "number" && out.refresh_mhz > 0
          ? out.refresh_mhz
          : null;
      targetRef.current = heroDrsTargetMs(mhz);
    } catch {
      targetRef.current = heroDrsTargetMs(null);
    }
    return () => {
      try {
        Sevyn.gamePresent(JSON.stringify({ action: "stop" }));
      } catch {
        // SHM path: nothing adopted.
      }
    };
  }, []);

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
      const state = stateRef.current;
      const keys = keysRef.current;
      const input: HeroInput = {
        ...NO_HERO_INPUT,
        moveX:
          (keys.has(30) || keys.has(105) ? -1 : 0) +
          (keys.has(32) || keys.has(106) ? 1 : 0),
        moveZ:
          (keys.has(17) || keys.has(103) ? 1 : 0) +
          (keys.has(31) || keys.has(108) ? -1 : 0),
        light: keys.has(36), // J
        heavy: keys.has(37), // K
        block: keys.has(38) || keys.has(42), // L / Shift
        dodge: keys.has(57), // Space
        skipIntro: keys.has(28), // Enter
      };
      try {
        if (hasGamepadPermission()) {
          const pad = getGamepads()[0];
          if (pad) {
            const prev = prevPadRef.current;
            const edge = (i: number) => !!pad.buttons[i] && !prev[i];
            if (Math.abs(pad.axes[0] ?? 0) > 0.18) input.moveX = pad.axes[0];
            if (Math.abs(pad.axes[1] ?? 0) > 0.18) input.moveZ = -pad.axes[1];
            if (edge(GamepadButton.X)) input.light = true;
            if (edge(GamepadButton.Y)) input.heavy = true;
            if (pad.buttons[GamepadButton.LeftBumper]) input.block = true;
            if (edge(GamepadButton.A)) input.dodge = true;
            if (edge(GamepadButton.Start)) input.skipIntro = true;
            prevPadRef.current = pad.buttons.slice();
          }
        }
      } catch {
        // Keyboard/touch still play.
      }
      if (state.phase === "defeat" && input.skipIntro) restartHero(state);
      stepHeroSubsteps(state, input, dt);
      // Render via sevyn-gamed.
      try {
        // SHM only: direct present regressed on GF65 (0.9.0 worse than 0.8.1);
        // re-enable only behind daemon/host version gate + device proof.
        const scale = scaleRef.current;
        const tier = tierRef.current.tier;
        const w = Math.max(160, Math.floor(width * scale));
        const h = Math.max(120, Math.floor(height * scale));
        const cine = state.phase === "intro"
          ? blendCinematic(cinematicFrame(state.introTime), state.introBlend)
          : null;
        const shakeX = state.shake * Math.sin(state.time * 71) * 0.14;
        const camera = cine
          ? { eye: cine.eye, target: cine.target, fov: cine.fov }
          : {
              eye: [
                state.player.x * 0.35 + shakeX,
                8.6,
                state.player.z * 0.35 + 16.5,
              ] as [number, number, number],
              target: [state.player.x * 0.55, 1.1, state.player.z * 0.55 - 2] as [
                number,
                number,
                number,
              ],
              fov: 58 + strikeFovKick(state.player),
            };
        const dynamic: MeshInstance[] = [];
        const addFighter = (
          key: string,
          model: string,
          f: HeroState["player"],
          basePaint: [number, number, number],
          scaleMul: number,
          phase: number,
        ) => {
          const prev = prevPosRef.current.get(key);
          const speed = prev && dt > 0
            ? Math.hypot(f.x - prev.x, f.z - prev.z) / dt : 0;
          prevPosRef.current.set(key, { x: f.x, z: f.z });
          let downAge: number | undefined;
          if (f.action === "down" || f.health <= 0) {
            if (!downSinceRef.current.has(key))
              downSinceRef.current.set(key, state.time);
            downAge = state.time - (downSinceRef.current.get(key) ?? state.time);
          } else downSinceRef.current.delete(key);
          const pose = fighterPose(f, {
            time: state.time + phase,
            // Knockback/dodge velocity is not walking.
            speed: f.action === "idle" || f.action === "block"
              ? Math.min(speed, 7) : 0,
            downAge,
          });
          dynamic.push({
            model: modelAssetPath("hero", model),
            pos: [f.x, pose.y, f.z],
            rotY: f.heading,
            rotX: pose.rotX,
            rotZ: pose.rotZ,
            scale: pose.scale * scaleMul,
            paint: fighterPaint(basePaint, f, downAge),
            castShadow: true,
          });
        };
        addFighter("player", "hero.glb", state.player, [0.16, 0.42, 0.72], 1, 0);
        for (const foe of state.foes) {
          addFighter(
            "foe" + foe.id,
            "foe.glb",
            foe,
            foe.archetype === "brute" ? [0.62, 0.22, 0.12]
              : foe.archetype === "skirmisher" ? [0.55, 0.3, 0.62]
              : [0.5, 0.18, 0.2],
            ARCHETYPES[foe.archetype].scale,
            foe.id * 1.7,
          );
        }
        const payload = frameJsonWithWorld(
          [],
          w,
          h,
          dynamic,
          camera,
          // v0.16 world protocol: synced actors, residency,
          // intro cinematic tracks. worldLabel in HUD.
          heroWorld({
            tier,
            time: state.time,
            heroPos: [state.player.x, 0, state.player.z],
            ragdollBlend: Math.max(
              0,
              ...state.foes.map((f) => ragdollBlend(f, tier)),
            ),
            clothWind: [3 + clothSway(state.player, state.time, tier) * 4, 0, 1],
            seq: tickCount,
            heroVel: [state.player.vx, 0, state.player.vz],
            cinematic:
              state.phase === "intro"
                ? heroIntroCinematic(
                    state.introTime,
                    Math.max(0, state.introTime - dt),
                  )
                : undefined,
          }),
          {
            // 0.9.2 quality rig: tier-2 ceiling + explicit
            // v0.20 quality fields (bloom/clearcoat/volumetric/
            // probe-GI/SSR strengths, shadow spots). No grade/
            // sharpen field exists in the v0.20 protocol.
            sun: {
              dir: [0.4, 0.75, 0.35],
              color: [1.0, 0.82, 0.6],
              intensity: 1.9,
              shadow: true,
            },
            ambient: {
              sky: [0.3, 0.38, 0.58],
              ground: [0.14, 0.12, 0.1],
              intensity: 1.0,
            },
            points: [
              { pos: [0, 7, 0], color: [1.0, 0.6, 0.25], intensity: 90, range: 42 },
              { pos: [-9, 4, -6], color: [0.35, 0.55, 1.0], intensity: 45, range: 34 },
            ],
            spots: [
              {
                pos: [6, 11, 8], dir: [-0.35, -0.85, -0.4],
                color: [1.0, 0.85, 0.65], intensity: 160, range: 44,
                inner: 24, outer: 42, shadow: true,
              },
              {
                pos: [-8, 9, -9], dir: [0.45, -0.8, 0.45],
                color: [0.45, 0.65, 1.0], intensity: 110, range: 40,
                inner: 22, outer: 40, shadow: true,
              },
            ],
            shadowCenter: [0, 0, 0],
            shadowRadius: 24,
            quality: renderQualityForTier(tier),
            adaptive: {
              enabled: true,
              targetMs: targetRef.current,
              drs: true,
            },
            exposure: 1.18,
            bloom: 0.35,
            clearcoat: { amount: 0.6, roughness: 0.25 },
            volumetric: { strength: 0.35 },
            probeGiStrength: 1.0,
            ssrStrength: 0.5,
            groundY: 0,
            frameIndex: tickCount,
            sceneId: STATIC_ID,
            motionBlurShutter: 0.35,
            fog: { color: [0.05, 0.07, 0.14], density: 0.006, heightFalloff: 0.04 },
            time: state.time,
          },
          staticSentRef.current
            ? undefined
            : {
                id: STATIC_ID,
                meshes: [
                  {
                    model: modelAssetPath("hero", "arena.glb"),
                    pos: [0, 0, 0] as [number, number, number],
                    castShadow: false,
                  },
                ],
              },
          STATIC_ID,
        );
        const renderStart = Date.now();
        const reply = Sevyn.gameRender(SURFACE_ID, payload);
        const roundtrip = Math.max(1, Date.now() - renderStart);
        emaRef.current =
          emaRef.current === 0
            ? roundtrip
            : emaRef.current * 0.85 + roundtrip * 0.15;
        tierRef.current = stepHeroTier(tierRef.current, emaRef.current);
        if (tickCount % 10 === 0) {
          scaleRef.current = nextHeroRenderScale(
            scaleRef.current,
            emaRef.current,
            targetRef.current,
          );
        }
        if (tickCount % 30 === 1) {
          setPerfText(
            heroPerfLabel({
              emaMs: emaRef.current,
              scale: scaleRef.current,
              w,
              h,
              software: reply.software,
              present: presentRef.current,
              tier: tierRef.current.tier,
            }),
          );
        }
        if (tickCount % 120 === 1) setWorldText(worldLabel(reply));
        if (reply.ok) {
          staticSentRef.current = true;
          if (tickCount % 120 === 1) {
            setSurface(
              "Present: " +
                (reply.software ? "software adapter (llvmpipe-class)" : "wgpu") +
                (reply.device ? " · " + reply.device : ""),
            );
          }
        } else if ((reply as { code?: string }).code === "game-restarting") {
          staticSentRef.current = false;
          setSurface("Present: restarting sevyn-gamed…");
        } else {
          staticSentRef.current = false;
          setSurface("Present: unavailable — " + surfaceLabel(reply));
        }
      } catch (e) {
        setSurface(
          "Present: unavailable — " +
            surfaceLabel({
              ok: false,
              code: "game-unavailable",
              error: e instanceof Error ? e.message : String(e),
            }),
        );
      }
      if (tickCount % 2 === 0) setFrame((f) => f + 1);
      timer = setTimeout(tick, heroTickDelayMs(Date.now() - tickStart));
    };
    timer = setTimeout(tick, 16);
    return () => clearTimeout(timer);
  }, [width, height]);

  const state = stateRef.current;
  const cine = state.phase === "intro"
    ? blendCinematic(cinematicFrame(state.introTime), state.introBlend)
    : null;
  const bar = cine ? Math.round(height * 0.11 * cine.letterbox) : 0;
  const hp = Math.max(0, state.player.health / state.player.maxHealth);
  const stamina = Math.max(0, state.player.stamina / 100);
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
      <SevynGameView surfaceId={SURFACE_ID} style={{ flex: 1 }} />
      {bar > 0 ? (
        <>
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: 0,
              height: bar,
              backgroundColor: "#000000",
            }}
          />
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 0,
              height: bar,
              backgroundColor: "#000000",
            }}
          />
        </>
      ) : null}
      {cine && cine.title ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: height * 0.38,
            alignItems: "center",
          }}
        >
          <Text
            style={{
              fontSize: 54,
              fontWeight: "bold",
              color: "#f8fafc",
              letterSpacing: 6,
            }}
          >
            {cine.title}
          </Text>
          <Text style={{ fontSize: 16, color: "#cbd5e1", marginTop: 6 }}>
            {cine.subtitle}
          </Text>
          <Text style={{ fontSize: 12, color: "#94a3b8", marginTop: 14 }}>
            Enter / Start to skip
          </Text>
        </View>
      ) : null}
      <View
        style={{
          position: "absolute",
          left: 16,
          top: 16,
          backgroundColor: "rgba(8,12,24,0.82)",
          borderRadius: 12,
          padding: 12,
          maxWidth: 430,
        }}
      >
        <Text style={{ fontSize: 16, fontWeight: "bold", color: "#f8fafc" }}>
          {`Sevyn Hero ${HERO_VERSION} · Wave ${state.wave} · Score ${state.score}`}
        </Text>
        <View
          style={{
            height: 10,
            backgroundColor: "#1e293b",
            borderRadius: 5,
            marginTop: 8,
          }}
        >
          <View
            style={{
              height: 10,
              width: `${Math.round(hp * 100)}%`,
              backgroundColor: "#4ade80",
              borderRadius: 5,
            }}
          />
        </View>
        <View
          style={{ height: 7, backgroundColor: "#1e293b", borderRadius: 4, marginTop: 5 }}
        >
          <View
            style={{
              height: 7,
              width: `${Math.round(stamina * 100)}%`,
              backgroundColor: "#38bdf8",
              borderRadius: 4,
            }}
          />
        </View>
        {state.foes.filter((f) => f.health > 0).map((foe) => {
          const frac = Math.max(0, foe.health / foe.maxHealth);
          const pips = Math.ceil(frac * 10);
          return (
            <View
              key={foe.id}
              style={{ flexDirection: "row", alignItems: "center", marginTop: 5 }}
            >
              <Text style={{ fontSize: 11, color: "#fca5a5", width: 86 }}>
                {ARCHETYPES[foe.archetype].label}
              </Text>
              {Array.from({ length: 10 }, (_, i) => (
                <View
                  key={i}
                  style={{
                    width: 14,
                    height: 7,
                    marginRight: 3,
                    borderRadius: 2,
                    backgroundColor: i < pips
                      ? frac > 0.35 ? "#ef4444" : "#f97316"
                      : "#1e293b",
                  }}
                />
              ))}
              <Text style={{ fontSize: 11, color: "#cbd5e1", marginLeft: 4 }}>
                {`${Math.ceil(foe.health)}/${foe.maxHealth}`}
              </Text>
            </View>
          );
        })}
        <Text style={{ fontSize: 12, color: "#cbd5e1", marginTop: 7 }}>
          {`combo x${state.player.combo} · parries ${state.parries} · WASD move · J light · K heavy · L block (tap = parry) · Space dodge`}
        </Text>
        {state.notice ? (
          <Text style={{ fontSize: 13, color: "#fbbf24", marginTop: 4 }}>
            {state.notice}
          </Text>
        ) : null}
        <Text style={{ fontSize: 10, color: "#94a3b8", marginTop: 4 }}>
          Procedural fighters, pose animation · archetype AI (feints/parries/poise) · root-motion strikes. {surface} · {worldText} · {perfText}
        </Text>
        {state.phase === "defeat" ? (
          <Pressable
            onPress={() => restartHero(stateRef.current)}
            style={{
              marginTop: 10,
              backgroundColor: "#38bdf8",
              borderRadius: 8,
              padding: 10,
              alignItems: "center",
            }}
          >
            <Text style={{ color: "#082f3a", fontWeight: "bold" }}>Retry</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
