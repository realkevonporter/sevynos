// Sevyn Runner — Native screen (2026-12-25, engine slice 1).
// Same track/look as the Three.js embed, played on the native
// engine sim (engine.ts mirror of v2/game-engine Rust core) and
// drawn from its projection draw-list as native RN Views. Honest
// limits, labeled in-app: the wgpu surface backend is not in this
// slice, and Fabric delivers no arrow keys to apps yet (WASD +
// Space work through the key-capture field; gamepad + touch are
// primary). Input: Sevyn.gamepads (dpad/stick steer, A jump,
// B slide, Start pause/start), touch buttons, WASD/Space.

import * as React from "react";
import { Pressable, Text, TextInput, useWindowDimensions, View } from "react-native";
import { GamepadButton, getGamepads, hasGamepadPermission } from "./gamepad";
import {
  NO_INPUT,
  SKY,
  advanceNative,
  nativeDrawList,
  nativeScore,
  newNativeRunner,
  type NativeInput,
  type NativeRunner as NativeState,
} from "./engine";

const ACCENT = "#f97316";
const TEXT = "#f9fafb";
const MUTED = "#9ca3af";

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

  // Game loop: self-rescheduling timeout (no setInterval/rAF
  // guarantee in this runtime), fixed-step sim inside advanceNative.
  React.useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let last = Date.now();
    const tick = () => {
      const now = Date.now();
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      const input: NativeInput = { ...pendingRef.current };
      pendingRef.current = { ...NO_INPUT };
      // Gamepad: poll the real Sevyn.gamepads snapshot, edge-detect.
      try {
        if (hasGamepadPermission()) {
          const pad = getGamepads()[0];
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
      if (s.status === "over" && s.best > savedBestRef.current) {
        savedBestRef.current = s.best;
        saveBest(s.best);
      }
      setFrame((f) => f + 1);
      timer = setTimeout(tick, 16);
    };
    timer = setTimeout(tick, 16);
    return () => clearTimeout(timer);
  }, []);

  const s = stateRef.current;
  const quads = nativeDrawList(s, width, height);
  const score = nativeScore(s);

  const onKey = (key: string): void => {
    const k = key.toLowerCase();
    if (k === "a") queue({ steer: -1 });
    else if (k === "d") queue({ steer: 1 });
    else if (k === "w" || k === " " || k === "enter") queue({ jump: true, start: true });
    else if (k === "s") queue({ slide: true });
    else if (k === "p") queue({ pause: true });
  };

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

  return (
    <View style={{ flex: 1 }}>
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
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", marginTop: 10 }}>
        {touchBtn("◀", { steer: -1 })}
        {touchBtn("▶", { steer: 1 })}
        {touchBtn("Jump", { jump: true, start: true })}
        {touchBtn("Slide", { slide: true })}
        {touchBtn(s.status === "paused" ? "Resume" : "Pause", { pause: true })}
        <TextInput
          value=""
          placeholder="tap for WASD/Space"
          onChangeText={() => undefined}
          onKeyPress={(e) => onKey(e.nativeEvent.key)}
          style={{
            flex: 1,
            color: TEXT,
            backgroundColor: "#1f2937",
            borderRadius: 10,
            paddingLeft: 12,
            paddingTop: 9,
            paddingBottom: 9,
            fontSize: 13,
          }}
        />
      </View>
      <Text style={{ fontSize: 12, color: MUTED, marginTop: 8, marginBottom: 12 }}>
        Native engine slice 1 (Rust ECS core, RN draw-list — wgpu surface next).
        Stick/D-pad steer · A jump · B slide · Start pause. Arrow keys don't reach Fabric
        apps yet; WASD/Space work in the field above. Compare with the Embed tab.
      </Text>
    </View>
  );
}
