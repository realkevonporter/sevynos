// Sevyn Runner — controller test game (Store app, Kevon 2026-12-25).
//
// Two screens over the real Sevyn.gamepads API (gamepad.ts, manifest
// permission "gamepad"):
//   Tester — every pad the daemon reports, all 17 standard-mapping
//     buttons and 4 axes live; honest no-permission / daemon-down /
//     no-pads states, never a simulated pad.
//   Runner — lane dodge/jump game: left stick / D-pad steer, A
//     jump, Start pause/restart, B back to Tester. Keyboard
//     (arrows/AD, Space, P, Esc) and on-screen buttons are the
//     no-pad fallback so the game is testable without a controller.
//
// Pure logic lives in runner.ts (unit-tested); this file is host
// Views + polling/subscription. Animation is a 33ms JS-thread tick
// with flat shapes only (Solitaire/dock perf lessons: no blur).

import * as React from "react";
import { View, Text, Pressable, ScrollView } from "./host";
import { VectorIcon } from "./vector-icon";
import { setAppKeyHandler } from "../../rn/renderer/sevyn-renderer";
import { getGamepads, hasGamepadPermission, subscribeGamepad } from "./gamepad";
import {
  AXIS_LABELS,
  BUTTON_LABELS,
  applyPadEvent,
  formatAxis,
  inputFromPad,
  newRunner,
  startRunner,
  stepRunner,
  testerStatus,
  togglePause,
  type RunnerState,
} from "./runner.js";

const BG = "#111827";
const PANEL = "#1f2937";
const ACCENT = "#f97316";
const GOOD = "#22c55e";
const TEXT = "#f9fafb";
const MUTED = "#9ca3af";

// Linux evdev keycodes (the renderer's handleKey map).
const KEY_ESCAPE = 1;
const KEY_P = 25;
const KEY_A = 30;
const KEY_D = 32;
const KEY_SPACE = 57;
const KEY_UP = 103;
const KEY_LEFT = 105;
const KEY_RIGHT = 106;

type Screen = "tester" | "runner";

interface PadSnapshot {
  permission: boolean;
  error: string | null;
  pads: SevynGamepad[];
}

function snapshot(): PadSnapshot {
  let permission = false;
  try {
    permission = hasGamepadPermission();
  } catch {
    permission = false;
  }
  if (!permission) return { permission, error: null, pads: [] };
  try {
    return { permission, error: null, pads: getGamepads() };
  } catch (e) {
    return {
      permission,
      error: e instanceof Error ? e.message : String(e),
      pads: [],
    };
  }
}

function TabButton(props: {
  label: string;
  icon: string;
  active: boolean;
  onPress: () => void;
}): React.ReactElement {
  return (
    <Pressable onPress={props.onPress}>
      <View
        style={{
          borderRadius: 8,
          backgroundColor: props.active ? ACCENT : PANEL,
          paddingLeft: 14,
          paddingRight: 14,
          paddingTop: 7,
          paddingBottom: 7,
          marginRight: 8,
          flexDirection: "row",
          alignItems: "center",
        }}
      >
        <VectorIcon
          name={props.icon}
          size={16}
          color={props.active ? "#ffffff" : MUTED}
          style={{ marginRight: 6 }}
        />
        <Text
          style={{
            fontSize: 15,
            fontWeight: "bold",
            color: props.active ? "#ffffff" : MUTED,
          }}
        >
          {props.label}
        </Text>
      </View>
    </Pressable>
  );
}

function AxisBar(props: { label: string; value: number }): React.ReactElement {
  const v = Math.max(-1, Math.min(1, props.value || 0));
  const width = 120;
  const fill = Math.abs(v) * (width / 2);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", marginTop: 6 }}>
      <Text style={{ fontSize: 13, color: MUTED, width: 32 }}>{props.label}</Text>
      <View
        style={{
          width,
          height: 12,
          borderRadius: 6,
          backgroundColor: "#374151",
          position: "relative",
        }}
      >
        <View
          style={{
            position: "absolute",
            left: v < 0 ? width / 2 - fill : width / 2,
            top: 0,
            width: Math.max(fill, 2),
            height: 12,
            borderRadius: 6,
            backgroundColor: ACCENT,
          }}
        />
      </View>
      <Text style={{ fontSize: 13, color: TEXT, marginLeft: 8 }}>{formatAxis(v)}</Text>
    </View>
  );
}

function PadCard(props: { pad: SevynGamepad }): React.ReactElement {
  const pad = props.pad;
  return (
    <View
      style={{
        backgroundColor: PANEL,
        borderRadius: 12,
        padding: 16,
        marginBottom: 12,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <VectorIcon name="game-controller" size={22} color={GOOD} />
        <Text
          style={{
            fontSize: 17,
            fontWeight: "bold",
            color: TEXT,
            marginLeft: 8,
          }}
        >
          {pad.name || pad.id || "Controller " + pad.index}
        </Text>
        <Text style={{ fontSize: 13, color: MUTED, marginLeft: 10 }}>
          {"#" + pad.index}
          {pad.battery !== null && pad.battery !== undefined
            ? "  ·  battery " +
              Math.round(pad.battery) +
              "%" +
              (pad.batteryCharging ? " (charging)" : "")
            : ""}
          {pad.rumble ? "  ·  rumble" : ""}
        </Text>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 12 }}>
        {BUTTON_LABELS.map((label, i) => {
          const pressed = !!pad.buttons[i];
          const value = pad.buttonValues ? pad.buttonValues[i] : undefined;
          return (
            <View
              key={label}
              style={{
                borderRadius: 8,
                backgroundColor: pressed ? GOOD : "#374151",
                paddingLeft: 9,
                paddingRight: 9,
                paddingTop: 5,
                paddingBottom: 5,
                marginRight: 6,
                marginBottom: 6,
              }}
            >
              <Text
                style={{
                  fontSize: 13,
                  fontWeight: "bold",
                  color: pressed ? "#052e16" : MUTED,
                }}
              >
                {label}
                {value !== undefined && value > 0 && value < 1
                  ? " " + Math.round(value * 100) + "%"
                  : ""}
              </Text>
            </View>
          );
        })}
      </View>
      {AXIS_LABELS.map((label, i) => (
        <AxisBar key={label} label={label} value={pad.axes[i] ?? 0} />
      ))}
    </View>
  );
}

export function Runner(): React.ReactElement {
  const width = Sevyn.width || 800;
  const height = Sevyn.height || 500;
  const [screen, setScreen] = React.useState<Screen>("tester");
  const [snap, setSnap] = React.useState<PadSnapshot>(() => snapshot());
  const [game, setGame] = React.useState<RunnerState>(() => newRunner());

  const screenRef = React.useRef(screen);
  screenRef.current = screen;
  const gameRef = React.useRef(game);
  gameRef.current = game;
  const snapRef = React.useRef(snap);
  snapRef.current = snap;
  // Edge detection + held-steer re-arm for the pad, and the
  // keyboard/touch fallback queue consumed by the game tick.
  const prevButtonsRef = React.useRef<boolean[] | null>(null);
  const steerArmedRef = React.useRef(true);
  const queuedRef = React.useRef({ steer: 0, jump: false });

  const queueSteer = React.useCallback((dir: number) => {
    queuedRef.current.steer = dir;
  }, []);
  const queueJump = React.useCallback(() => {
    queuedRef.current.jump = true;
  }, []);
  const pressStart = React.useCallback(() => {
    const g = gameRef.current;
    if (g.status === "ready" || g.status === "over") {
      setGame(startRunner(g));
    } else {
      setGame(togglePause(g));
    }
  }, []);

  // Live pads: subscribe for instant state events, poll as the
  // authoritative fallback (daemon restart, missed events). The
  // poll also drives Runner input edges at the same cadence.
  React.useEffect(() => {
    let off: (() => void) | null = null;
    try {
      if (hasGamepadPermission()) {
        off = subscribeGamepad((ev) => {
          setSnap((prev) => ({
            permission: true,
            error: null,
            pads: applyPadEvent(prev.pads, ev),
          }));
        });
      }
    } catch {
      off = null; // poll below surfaces the real error honestly
    }
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      setSnap(snapshot());
      timer = setTimeout(tick, 120);
    };
    timer = setTimeout(tick, 120);
    return () => {
      clearTimeout(timer);
      if (off) off();
    };
  }, []);

  // Pad edges (A jump / Start pause-restart / B back) + steer.
  React.useEffect(() => {
    const pad = snap.pads[0];
    const input = inputFromPad(pad, prevButtonsRef.current);
    prevButtonsRef.current = pad ? pad.buttons.slice() : null;
    if (input.steer === 0) steerArmedRef.current = true;
    if (screenRef.current === "runner") {
      if (input.back) setScreen("tester");
      if (input.pause) pressStart();
      if (input.jump) {
        if (gameRef.current.status === "running") queueJump();
        else pressStart();
      }
      if (input.steer !== 0 && steerArmedRef.current) {
        queueSteer(input.steer);
        steerArmedRef.current = false;
      }
    } else if (input.pause || input.jump) {
      setScreen("runner");
    }
  }, [snap, pressStart, queueJump, queueSteer]);

  // Keyboard fallback through the renderer's app-key slot (never
  // Sevyn.onKey directly — the host holds one handler).
  React.useEffect(() => {
    setAppKeyHandler((ev) => {
      if (!ev.pressed) return false;
      if (screenRef.current !== "runner") return false;
      if (ev.key === KEY_LEFT || ev.key === KEY_A) {
        queueSteer(-1);
        return true;
      }
      if (ev.key === KEY_RIGHT || ev.key === KEY_D) {
        queueSteer(1);
        return true;
      }
      if (ev.key === KEY_SPACE || ev.key === KEY_UP) {
        if (gameRef.current.status === "running") queueJump();
        else pressStart();
        return true;
      }
      if (ev.key === KEY_P) {
        pressStart();
        return true;
      }
      if (ev.key === KEY_ESCAPE) {
        setScreen("tester");
        return true;
      }
      return false;
    });
    return () => setAppKeyHandler(null);
  }, [pressStart, queueJump, queueSteer]);

  // Game tick.
  React.useEffect(() => {
    if (screen !== "runner") return;
    let timer: ReturnType<typeof setTimeout>;
    let last = Date.now();
    const tick = () => {
      const now = Date.now();
      const dt = (now - last) / 1000;
      last = now;
      const q = queuedRef.current;
      queuedRef.current = { steer: 0, jump: false };
      setGame((g) => stepRunner(g, dt, q));
      timer = setTimeout(tick, 33);
    };
    timer = setTimeout(tick, 33);
    return () => clearTimeout(timer);
  }, [screen]);

  const status = testerStatus(snap.permission, snap.error, snap.pads);

  // Track geometry (flat shapes, perspective by z scale).
  const trackW = Math.min(width - 48, 560);
  const trackH = Math.max(height - 230, 220);
  const laneX = (lane: number, z: number) => {
    const spread = 0.35 + 0.65 * z;
    return trackW / 2 + (lane - 1) * (trackW / 3) * spread;
  };
  const zY = (z: number) => trackH * (0.12 + 0.8 * z * z);

  return (
    <View
      style={{
        width,
        height,
        backgroundColor: BG,
        paddingLeft: 24,
        paddingRight: 24,
        paddingTop: 18,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <VectorIcon name="game-controller" size={26} color={ACCENT} />
        <Text
          style={{
            fontSize: 22,
            fontWeight: "bold",
            color: TEXT,
            marginLeft: 10,
            marginRight: 20,
          }}
        >
          Sevyn Runner
        </Text>
        <TabButton
          label="Tester"
          icon="pulse"
          active={screen === "tester"}
          onPress={() => setScreen("tester")}
        />
        <TabButton
          label="Runner"
          icon="play"
          active={screen === "runner"}
          onPress={() => setScreen("runner")}
        />
        <View style={{ flex: 1 }} />
        <Text
          style={{
            fontSize: 13,
            color: status.kind === "connected" ? GOOD : MUTED,
          }}
        >
          {status.kind === "connected"
            ? status.message
            : status.kind === "no-pads"
              ? "No controller"
              : status.kind === "error"
                ? "Daemon unreachable"
                : "No permission"}
        </Text>
      </View>

      {screen === "tester" ? (
        <ScrollView style={{ marginTop: 16, height: height - 90 }}>
          <Text style={{ fontSize: 15, color: MUTED, marginBottom: 14 }}>
            {status.message}
          </Text>
          {snap.pads.map((pad) => (
            <PadCard key={pad.index} pad={pad} />
          ))}
          <Text style={{ fontSize: 13, color: MUTED, marginTop: 4 }}>
            Press Start or A on the pad — or tap Runner — to play. Buttons and axes above
            are the live standard mapping from sevyn-gamepadd.
          </Text>
        </ScrollView>
      ) : (
        <View style={{ alignItems: "center", marginTop: 14 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              width: trackW,
            }}
          >
            <Text style={{ fontSize: 17, fontWeight: "bold", color: TEXT }}>
              Score {Math.floor(game.score)}
            </Text>
            <View style={{ flex: 1 }} />
            <Text style={{ fontSize: 13, color: MUTED }}>
              {snap.pads.length > 0
                ? "Stick/D-pad steer · A jump · Start pause · B back"
                : "Arrows/AD steer · Space jump · P pause · Esc back"}
            </Text>
          </View>

          <View
            style={{
              width: trackW,
              height: trackH,
              backgroundColor: "#0b1220",
              borderRadius: 14,
              marginTop: 10,
              position: "relative",
              overflow: "hidden",
            }}
          >
            {[0, 1, 2].map((lane) => (
              <View
                key={lane}
                style={{
                  position: "absolute",
                  left: laneX(lane, 1) - trackW / 6 + 6,
                  top: zY(0),
                  width: trackW / 3 - 12,
                  height: trackH - zY(0) - 8,
                  borderRadius: 10,
                  backgroundColor: "#16213a",
                }}
              />
            ))}
            {game.obstacles.map((o) => {
              const size = 18 + 54 * o.z;
              return (
                <View
                  key={o.id}
                  style={{
                    position: "absolute",
                    left: laneX(o.lane, o.z) - size / 2,
                    top: zY(o.z) - size,
                    width: size,
                    height: size,
                    borderRadius: 8,
                    backgroundColor: "#ef4444",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <VectorIcon
                    name="warning"
                    size={Math.max(12, size * 0.55)}
                    color="#ffffff"
                  />
                </View>
              );
            })}
            <View
              style={{
                position: "absolute",
                left: laneX(game.playerX, 1) - 27,
                top: zY(1) - 54 - game.jumpY * 90,
                width: 54,
                height: 54,
                borderRadius: 27,
                backgroundColor: ACCENT,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <VectorIcon name="rocket" size={30} color="#ffffff" />
            </View>
            {game.status !== "running" ? (
              <View
                style={{
                  position: "absolute",
                  left: trackW / 2 - 170,
                  top: trackH / 2 - 70,
                  width: 340,
                  borderRadius: 14,
                  backgroundColor: PANEL,
                  padding: 18,
                  alignItems: "center",
                }}
              >
                <Text style={{ fontSize: 24, fontWeight: "bold", color: TEXT }}>
                  {game.status === "ready"
                    ? "Ready?"
                    : game.status === "paused"
                      ? "Paused"
                      : "Game over"}
                </Text>
                <Text style={{ fontSize: 14, color: MUTED, marginTop: 6 }}>
                  {game.status === "over"
                    ? "Score " + Math.floor(game.score) + " — dodge or jump the barriers."
                    : "Dodge or jump the barriers. Survive as speed rises."}
                </Text>
                <Pressable onPress={pressStart}>
                  <View
                    style={{
                      borderRadius: 8,
                      backgroundColor: ACCENT,
                      paddingLeft: 18,
                      paddingRight: 18,
                      paddingTop: 8,
                      paddingBottom: 8,
                      marginTop: 14,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 15,
                        fontWeight: "bold",
                        color: "#ffffff",
                      }}
                    >
                      {game.status === "paused"
                        ? "Resume"
                        : game.status === "over"
                          ? "Play again"
                          : "Start"}
                    </Text>
                  </View>
                </Pressable>
              </View>
            ) : null}
          </View>

          <View
            style={{
              flexDirection: "row",
              marginTop: 12,
              alignItems: "center",
            }}
          >
            <Pressable onPress={() => queueSteer(-1)}>
              <View
                style={{
                  borderRadius: 8,
                  backgroundColor: PANEL,
                  paddingLeft: 16,
                  paddingRight: 16,
                  paddingTop: 8,
                  paddingBottom: 8,
                  marginRight: 8,
                }}
              >
                <VectorIcon name="chevron-back" size={18} color={TEXT} />
              </View>
            </Pressable>
            <Pressable
              onPress={() => (game.status === "running" ? queueJump() : pressStart())}
            >
              <View
                style={{
                  borderRadius: 8,
                  backgroundColor: ACCENT,
                  paddingLeft: 20,
                  paddingRight: 20,
                  paddingTop: 8,
                  paddingBottom: 8,
                  marginRight: 8,
                }}
              >
                <Text
                  style={{
                    fontSize: 15,
                    fontWeight: "bold",
                    color: "#ffffff",
                  }}
                >
                  Jump
                </Text>
              </View>
            </Pressable>
            <Pressable onPress={() => queueSteer(1)}>
              <View
                style={{
                  borderRadius: 8,
                  backgroundColor: PANEL,
                  paddingLeft: 16,
                  paddingRight: 16,
                  paddingTop: 8,
                  paddingBottom: 8,
                }}
              >
                <VectorIcon name="chevron-forward" size={18} color={TEXT} />
              </View>
            </Pressable>
          </View>
        </View>
      )}
    </View>
  );
}
