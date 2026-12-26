// Sevyn Runner — Native screen (engine slice 2, 2026-12-25).
// Same track/look as the Three.js embed, played on the native
// engine sim (@sevynos/game-engine ts/engine.ts mirror of the Rust core in realkevonporter/sevyn-game-engine) and
// rendered by the wgpu backend: each frame's projection
// draw-list goes to sevyn-gamed via Sevyn.gameRender and the
// SevynGameView surface composites the wgpu frame. When no
// wgpu adapter/daemon answers, the same draw-list draws as
// native RN Views — labeled honestly in-app with the reason,
// and the surface label always names the real adapter
// (software adapters are called software). Input:
// Sevyn.gamepads (dpad/stick steer, A jump, B slide, Start
// pause/start, rumble on coin/crash), arrow keys/WASD/Space
// via Sevyn.onKey (Fabric delivers unconsumed keys — no capture
// field anymore), touch buttons.

import * as React from "react";
import { Pressable, Text, useWindowDimensions, View } from "react-native";
import { SevynGameView } from "sevyn-game-view";
import {
  GamepadButton,
  getGamepads,
  hasGamepadPermission,
  rumbleGamepad,
} from "./gamepad";
import {
  NO_INPUT,
  SKY,
  advanceNative,
  drawListJson,
  keyToInput,
  nativeDrawList,
  nativeScore,
  newNativeRunner,
  surfaceLabel,
  type NativeInput,
  type NativeRunner as NativeState,
  type Quad,
} from "@sevynos/game-engine";

const ACCENT = "#f97316";
const TEXT = "#f9fafb";
const MUTED = "#9ca3af";
const SURFACE_ID = 1;

function loadBest(): Promise<number> {
  return Sevyn.execAsync("sevyn settings get runnerBest")
    .then((raw) => {
      const nl = raw.indexOf("\n");
      const n = parseInt((nl >= 0 ? raw.slice(nl + 1) : raw).trim(), 10);
      return isFinite(n) && n > 0 ? n : 0;
    })
    .catch(() => 0);
}

function saveBest(best: number): void {
  void Sevyn.execAsync("sevyn settings set runnerBest " + String(best)).catch(() => "");
}

interface SurfaceState {
  wgpu: boolean;
  label: string;
}

function probeSurface(): SurfaceState {
  try {
    if (!Sevyn.hasPermission("game"))
      return {
        wgpu: false,
        label: surfaceLabel({ ok: false, error: "no game permission" }),
      };
    const reply = Sevyn.gameSurfaceStatus();
    return { wgpu: reply.ok, label: surfaceLabel(reply) };
  } catch (e) {
    return {
      wgpu: false,
      label: surfaceLabel({
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      }),
    };
  }
}

export function NativeRunner(): React.ReactElement {
  const dims = useWindowDimensions();
  const width = Math.max(320, dims.width - 48);
  const height = Math.max(320, dims.height - 210);
  const stateRef = React.useRef<NativeState>(newNativeRunner(7, 0));
  const [, setFrame] = React.useState(0);
  const pendingRef = React.useRef<NativeInput>({ ...NO_INPUT });
  const prevButtonsRef = React.useRef<boolean[]>([]);
  const prevSteerRef = React.useRef(0);
  const savedBestRef = React.useRef(0);
  const padIndexRef = React.useRef<number | null>(null);
  const quadsRef = React.useRef<Quad[]>([]);
  const sizeRef = React.useRef({ width, height });
  sizeRef.current = { width, height };
  const [surface, setSurface] = React.useState<SurfaceState>(() => probeSurface());
  const surfaceRef = React.useRef(surface);
  surfaceRef.current = surface;

  React.useEffect(() => {
    let live = true;
    void loadBest().then((best) => {
      if (live && best > stateRef.current.best) {
        stateRef.current.best = best;
        savedBestRef.current = best;
        setFrame((f) => f + 1);
      }
    });
    return () => {
      live = false;
    };
  }, []);

  const queue = React.useCallback((patch: Partial<NativeInput>) => {
    pendingRef.current = { ...pendingRef.current, ...patch };
  }, []);

  // Arrow keys / WASD / Space: Fabric delivers keys no focused
  // field consumed to Sevyn.onKey as evdev codes (slice 2).
  React.useEffect(() => {
    try {
      Sevyn.onKey((ev: { key: number; pressed: boolean }) => {
        if (!ev.pressed) return;
        const patch = keyToInput(ev.key);
        if (patch) queue(patch);
      });
    } catch {
      // Older host without onKey: gamepad + touch still play.
    }
    return () => {
      try {
        Sevyn.onKey(() => undefined);
      } catch {
        // Nothing to unregister on an older host.
      }
    };
  }, [queue]);

  // Game loop: self-rescheduling timeout (no setInterval/rAF
  // guarantee in this runtime), fixed-step sim inside advanceNative.
  React.useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let last = Date.now();
    let tickCount = 0;
    const tick = () => {
      const now = Date.now();
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      tickCount++;
      const input: NativeInput = { ...pendingRef.current };
      pendingRef.current = { ...NO_INPUT };
      // Gamepad: poll the real Sevyn.gamepads snapshot, edge-detect.
      try {
        if (hasGamepadPermission()) {
          const pad = getGamepads()[0];
          padIndexRef.current = pad ? pad.index : null;
          if (pad) {
            const prev = prevButtonsRef.current;
            const edge = (i: number) => !!pad.buttons[i] && !prev[i];
            let steer = 0;
            if (pad.buttons[GamepadButton.DpadLeft]) steer = -1;
            else if (pad.buttons[GamepadButton.DpadRight]) steer = 1;
            else if ((pad.axes[0] ?? 0) <= -0.35) steer = -1;
            else if ((pad.axes[0] ?? 0) >= 0.35) steer = 1;
            if (steer !== 0 && steer !== prevSteerRef.current) input.steer = steer;
            prevSteerRef.current = steer;
            if (edge(GamepadButton.A)) {
              input.jump = true;
              input.start = true;
            }
            if (edge(GamepadButton.B)) input.slide = true;
            if (edge(GamepadButton.Start)) {
              input.pause = true;
              input.start = true;
            }
            prevButtonsRef.current = pad.buttons.slice();
          }
        }
      } catch {
        // Daemon unreachable: touch/keyboard still play; Tester
        // screen reports the daemon state honestly.
      }
      stateRef.current = advanceNative(stateRef.current, dt, input);
      const s = stateRef.current;
      // Rumble: coin = short weak buzz, crash = strong thump.
      // An unsupported pad answers {ok:false} — ignored here,
      // the Tester button reports it honestly.
      if ((s.coinEvent || s.crashEvent) && padIndexRef.current !== null) {
        try {
          if (s.crashEvent) rumbleGamepad(padIndexRef.current, 1, 0.6, 350);
          else rumbleGamepad(padIndexRef.current, 0.15, 0.45, 80);
        } catch {
          // No permission/daemon: play on without rumble.
        }
      }
      if (s.status === "over" && s.best > savedBestRef.current) {
        savedBestRef.current = s.best;
        saveBest(s.best);
      }
      // wgpu frame: send this frame's draw-list to sevyn-gamed.
      // A failed render flips to the labeled RN Views fallback;
      // a periodic re-probe (~5 s) recovers if the daemon came up.
      const { width: w, height: h } = sizeRef.current;
      const quads = nativeDrawList(s, w, h);
      quadsRef.current = quads;
      if (surfaceRef.current.wgpu) {
        try {
          const reply = Sevyn.gameRender(SURFACE_ID, drawListJson(quads, w, h));
          if (!reply.ok) setSurface({ wgpu: false, label: surfaceLabel(reply) });
        } catch (e) {
          setSurface({
            wgpu: false,
            label: surfaceLabel({
              ok: false,
              error: e instanceof Error ? e.message : String(e),
            }),
          });
        }
      } else if (tickCount % 300 === 0) {
        const probed = probeSurface();
        if (probed.wgpu) setSurface(probed);
      }
      setFrame((f) => f + 1);
      timer = setTimeout(tick, 16);
    };
    timer = setTimeout(tick, 16);
    return () => clearTimeout(timer);
  }, []);

  const s = stateRef.current;
  const quads =
    quadsRef.current.length > 0 ? quadsRef.current : nativeDrawList(s, width, height);
  const score = nativeScore(s);

  const touchBtn = (label: string, patch: Partial<NativeInput>): React.ReactElement => (
    <Pressable
      onPress={() => queue(patch)}
      style={{
        backgroundColor: "rgba(17,24,39,0.72)",
        borderRadius: 10,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 10,
        paddingBottom: 10,
        marginRight: 8,
      }}
    >
      <Text style={{ color: TEXT, fontWeight: "bold", fontSize: 15 }}>{label}</Text>
    </Pressable>
  );

  const hud = (
    <>
      <View style={{ position: "absolute", left: 14, top: 10 }}>
        <Text style={{ fontSize: 20, fontWeight: "bold", color: "#111827" }}>
          {score}
        </Text>
        <Text style={{ fontSize: 13, color: "#374151" }}>
          {"coins " +
            s.coins +
            " · best " +
            Math.max(s.best, score) +
            " · speed " +
            s.speed.toFixed(0)}
        </Text>
      </View>
      {s.status !== "running" ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: height * 0.34,
            alignItems: "center",
          }}
        >
          <Text style={{ fontSize: 30, fontWeight: "bold", color: "#111827" }}>
            {s.status === "ready"
              ? "Sevyn Runner — Native"
              : s.status === "paused"
                ? "Paused"
                : "Crash! Score " + score}
          </Text>
          <Text style={{ fontSize: 15, color: "#374151", marginTop: 6 }}>
            {s.status === "over"
              ? "Best " + s.best + " — press Start / A / Space to run again"
              : "Press Start / A / Space to run"}
          </Text>
          <Pressable
            onPress={() => queue({ start: true })}
            style={{
              marginTop: 14,
              backgroundColor: ACCENT,
              borderRadius: 10,
              paddingLeft: 22,
              paddingRight: 22,
              paddingTop: 10,
              paddingBottom: 10,
            }}
          >
            <Text style={{ color: "#ffffff", fontWeight: "bold", fontSize: 16 }}>
              {s.status === "over" ? "Run again" : "Start"}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </>
  );

  return (
    <View style={{ flex: 1 }}>
      {surface.wgpu ? (
        <SevynGameView
          surfaceId={SURFACE_ID}
          style={{
            width,
            height,
            backgroundColor: SKY,
            borderRadius: 12,
            overflow: "hidden",
            position: "relative",
          }}
        >
          {hud}
        </SevynGameView>
      ) : (
        <View
          style={{
            width,
            height,
            backgroundColor: SKY,
            borderRadius: 12,
            overflow: "hidden",
            position: "relative",
          }}
        >
          {quads.map((q, i) => (
            <View
              key={i}
              style={{
                position: "absolute",
                left: q.x,
                top: q.y,
                width: Math.max(1, q.w),
                height: Math.max(1, q.h),
                backgroundColor: q.color,
                borderRadius: Math.min(q.radius, Math.max(1, q.w) / 2),
              }}
            />
          ))}
          {hud}
        </View>
      )}

      <View style={{ flexDirection: "row", alignItems: "center", marginTop: 10 }}>
        {touchBtn("◀", { steer: -1 })}
        {touchBtn("▶", { steer: 1 })}
        {touchBtn("Jump", { jump: true, start: true })}
        {touchBtn("Slide", { slide: true })}
        {touchBtn(s.status === "paused" ? "Resume" : "Pause", { pause: true })}
      </View>
      <Text style={{ fontSize: 12, color: MUTED, marginTop: 8, marginBottom: 12 }}>
        {"Native engine slice 2 — " + surface.label + ". "}
        Stick/D-pad steer · A jump · B slide · Start pause · arrows/WASD/Space steer,
        jump, slide. Rumble on coin + crash. Compare with the Embed tab.
      </Text>
    </View>
  );
}
