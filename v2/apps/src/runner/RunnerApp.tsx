// Sevyn Runner 1.4.0 — Native (engine slice 3: procedural
// materials/particles/juice/physics-lite/audio on the wgpu
// surface via sevyn-gamed, rumble, arrow keys; RN Views fallback
// labeled) + Tester (native
// RN, Sevyn.gamepads) +
// Runner (the exact Three.js game from games.sevynos.org embedded
// in a WPE surface via SevynWebView + `sevyn web open-tab`, the
// Sevyn Code workbench pattern). Kevon 2026-12-25: Store runner
// must look like the browser one; embedding is interim until
// SevynOS has its own game engine. The embed loads the live URL,
// so the Runner screen needs network — labeled honestly in-app;
// Tester works offline. Gamepad inside the embed arrives via WPE
// navigator.getGamepads() (daemon-fed); Tester proves the RN API.

import * as React from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { SevynWebView } from "sevyn-web-view";
import { NativeRunner } from "./NativeRunner";
import {
  getGamepads,
  hasGamepadPermission,
  rumbleGamepad,
  subscribeGamepad,
} from "./gamepad";
import {
  AXIS_LABELS,
  BUTTON_LABELS,
  applyPadEvent,
  formatAxis,
  testerStatus,
} from "./runner";

export const RUNNER_URL = "https://games.sevynos.org/runner";

const BG = "#111827";
const PANEL = "#1f2937";
const ACCENT = "#f97316";
const GOOD = "#22c55e";
const TEXT = "#f9fafb";
const MUTED = "#9ca3af";

type Screen = "native" | "tester" | "runner";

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
    return { permission, error: e instanceof Error ? e.message : String(e), pads: [] };
  }
}

/** Parse tab id from `sevyn web open-tab` output ("<code>\n<json>"). */
export function parseTabId(raw: string): string | null {
  const nl = raw.indexOf("\n");
  const body = nl >= 0 ? raw.slice(nl + 1) : raw;
  try {
    const d = JSON.parse(body) as { tab?: { id?: string }; id?: string };
    return d.tab?.id ?? d.id ?? null;
  } catch {
    return null;
  }
}

function TabButton(props: {
  label: string;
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
        }}
      >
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

function PadCard(props: { pad: SevynGamepad }): React.ReactElement {
  const pad = props.pad;
  const [rumbleMsg, setRumbleMsg] = React.useState<string | null>(null);
  const testRumble = (): void => {
    try {
      const reply = rumbleGamepad(pad.index, 0.8, 0.8, 400);
      setRumbleMsg(
        reply.ok
          ? "Rumble sent — pad should buzz."
          : "Rumble not supported on this pad: " + (reply.error ?? "daemon refused"),
      );
    } catch (e) {
      setRumbleMsg("Rumble unavailable: " + (e instanceof Error ? e.message : String(e)));
    }
  };
  return (
    <View
      style={{ backgroundColor: PANEL, borderRadius: 12, padding: 16, marginBottom: 12 }}
    >
      <Text style={{ fontSize: 17, fontWeight: "bold", color: TEXT }}>
        {(pad.name || pad.id || "Controller " + pad.index) + "  #" + pad.index}
        {pad.battery !== null && pad.battery !== undefined
          ? "  ·  battery " +
            Math.round(pad.battery) +
            "%" +
            (pad.batteryCharging ? " (charging)" : "")
          : ""}
        {pad.rumble ? "  ·  rumble" : ""}
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 12 }}>
        {BUTTON_LABELS.map((label, i) => (
          <View
            key={label}
            style={{
              borderRadius: 8,
              backgroundColor: pad.buttons[i] ? GOOD : "#374151",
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
                color: pad.buttons[i] ? "#052e16" : MUTED,
              }}
            >
              {label}
            </Text>
          </View>
        ))}
      </View>
      {AXIS_LABELS.map((label, i) => (
        <Text key={label} style={{ fontSize: 13, color: MUTED, marginTop: 6 }}>
          {label + "  " + formatAxis(pad.axes[i] ?? 0)}
        </Text>
      ))}
      <View style={{ flexDirection: "row", alignItems: "center", marginTop: 12 }}>
        <Pressable
          onPress={testRumble}
          style={{
            backgroundColor: ACCENT,
            borderRadius: 8,
            paddingLeft: 14,
            paddingRight: 14,
            paddingTop: 8,
            paddingBottom: 8,
            marginRight: 12,
          }}
        >
          <Text style={{ color: "#ffffff", fontWeight: "bold", fontSize: 14 }}>
            Test rumble
          </Text>
        </Pressable>
        <Text style={{ fontSize: 13, color: MUTED, flex: 1 }}>
          {rumbleMsg ??
            (pad.rumble
              ? "Pad reports force feedback."
              : "Pad does not report force feedback — test anyway, the daemon answers honestly.")}
        </Text>
      </View>
    </View>
  );
}

export function RunnerApp(): React.ReactElement {
  const [screen, setScreen] = React.useState<Screen>("native");
  const [snap, setSnap] = React.useState<PadSnapshot>(() => snapshot());
  const [tabId, setTabId] = React.useState<string | null>(null);
  const [embedError, setEmbedError] = React.useState<string | null>(null);
  const tabRef = React.useRef<string | null>(null);

  // Live pads for Tester + header status.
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
      off = null;
    }
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      setSnap(snapshot());
      timer = setTimeout(tick, 250);
    };
    timer = setTimeout(tick, 250);
    return () => {
      clearTimeout(timer);
      if (off) off();
    };
  }, []);

  const openRunner = React.useCallback(async (): Promise<void> => {
    setEmbedError(null);
    if (tabRef.current !== null) {
      await Sevyn.execAsync(
        'sevyn web close-tab "' + tabRef.current.replace(/"/g, "") + '"',
      ).catch(() => "");
      tabRef.current = null;
      setTabId(null);
    }
    try {
      const raw = await Sevyn.execAsync('sevyn web open-tab "' + RUNNER_URL + '"');
      const id = parseTabId(raw);
      if (id !== null) {
        tabRef.current = id;
        setTabId(id);
      } else {
        setEmbedError("Runner failed to open — webd did not answer. " + raw.trim());
      }
    } catch (e) {
      setEmbedError(
        "Runner failed to open — " + (e instanceof Error ? e.message : String(e)),
      );
    }
  }, []);

  // Open the embed only when its tab is first shown (Native is
  // the default screen now and needs no network); close on unmount.
  React.useEffect(() => {
    if (screen === "runner" && tabRef.current === null) void openRunner();
  }, [screen, openRunner]);
  React.useEffect(
    () => () => {
      if (tabRef.current !== null) {
        void Sevyn.execAsync(
          'sevyn web close-tab "' + tabRef.current.replace(/"/g, "") + '"',
        ).catch(() => "");
      }
    },
    [],
  );

  const status = testerStatus(snap.permission, snap.error, snap.pads);

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: BG,
        paddingLeft: 24,
        paddingRight: 24,
        paddingTop: 18,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 14 }}>
        <Text style={{ fontSize: 22, fontWeight: "bold", color: TEXT, marginRight: 20 }}>
          Sevyn Runner
        </Text>
        <TabButton
          label="Native"
          active={screen === "native"}
          onPress={() => setScreen("native")}
        />
        <TabButton
          label="Embed"
          active={screen === "runner"}
          onPress={() => setScreen("runner")}
        />
        <TabButton
          label="Tester"
          active={screen === "tester"}
          onPress={() => setScreen("tester")}
        />
        <View style={{ flex: 1 }} />
        <Text style={{ fontSize: 13, color: status.kind === "connected" ? GOOD : MUTED }}>
          {status.kind === "connected"
            ? status.message
            : status.kind === "no-pads"
              ? "No controller"
              : status.kind === "error"
                ? "Daemon unreachable"
                : "No permission"}
        </Text>
      </View>

      {screen === "native" ? (
        <NativeRunner />
      ) : screen === "tester" ? (
        <ScrollView style={{ flex: 1 }}>
          <Text style={{ fontSize: 15, color: MUTED, marginBottom: 14 }}>
            {status.message}
          </Text>
          {snap.pads.map((pad) => (
            <PadCard key={pad.index} pad={pad} />
          ))}
          <Text style={{ fontSize: 13, color: MUTED, marginTop: 4, marginBottom: 18 }}>
            Buttons and axes above are the live standard mapping from sevyn-gamepadd,
            through the native Sevyn.gamepads API.
          </Text>
        </ScrollView>
      ) : tabId !== null ? (
        <View style={{ flex: 1 }}>
          <SevynWebView tabId={tabId} style={{ flex: 1 }} />
          <Text style={{ fontSize: 12, color: MUTED, marginTop: 8, marginBottom: 12 }}>
            Three.js runner from games.sevynos.org (needs network). Stick/D-pad steer · A
            jump · B slide · Start pause.
          </Text>
        </View>
      ) : (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <Text style={{ fontSize: 17, fontWeight: "bold", color: TEXT }}>
            {embedError !== null ? "Runner unavailable" : "Loading runner…"}
          </Text>
          {embedError !== null ? (
            <>
              <Text
                style={{ fontSize: 14, color: MUTED, marginTop: 8, textAlign: "center" }}
              >
                {embedError}
              </Text>
              <Pressable
                onPress={() => void openRunner()}
                style={{
                  marginTop: 16,
                  backgroundColor: ACCENT,
                  borderRadius: 8,
                  paddingLeft: 18,
                  paddingRight: 18,
                  paddingTop: 9,
                  paddingBottom: 9,
                }}
              >
                <Text style={{ color: "#ffffff", fontWeight: "bold" }}>Retry</Text>
              </Pressable>
            </>
          ) : null}
        </View>
      )}
    </View>
  );
}
