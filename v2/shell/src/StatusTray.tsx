// SevynOS v2 M2 — live status tray (top bar, right side).
//
// Reads the statusd snapshot through the renderer's status store
// (useSyncExternalStore). The store refreshes on every statusd push, so
// the tray re-renders exactly when status changes. The shell never
// calls Sevyn.onStatus itself — the host exposes a single onStatus
// handler, owned by the renderer.
//
// Icons: each item is a drawn symbol next to its text label (the
// labels stay — they carry the state: "offline", the percentage, the
// volume number). The battery used to be a 🔋 emoji; the painter's
// font is DejaVu Sans, which has no color emoji, so it rendered
// unreliably — it is now a drawn outline whose fill is a View sized
// by the percentage.

import * as React from "react";
import { View, Text, Image, Pressable } from "./host";
import { subscribeStatus, getStatusSnapshot } from "../../rn/renderer/sevyn-renderer";
import { tokens } from "../../rn/renderer/tokens";
import { symbolPath, traySymbolPath } from "./icons";
import type { ShellMode } from "./ControlCenter";

export interface StatusSnapshot {
  battery?: string;
  wifi?: string;
  volume?: string;
  // P2 (God Mode): statusd owns this key (default "off"); the AI
  // daemon SETs it on/off as the mode changes. The tray shows the
  // amber GOD pill while it is on — the status-bar mark (D1).
  "ai.god_mode"?: string;
  // Relay (Phase 2): statusd owns this key (default "off"); it is
  // now the live relay *session* state (off/idle/on), owned by the
  // daemon + the `ai relay` CLI (the agent lifecycle) — SESSION
  // start from a relay client SETs it on, SESSION end SETs it idle,
  // `ai relay off` SETs it off. The 1b tailscale CLI no longer SETs
  // it on join/leave; the tailnet-join state stays visible in
  // Settings via `sevyn tailscale status`. The tray shows the blue
  // RELAY pill while a remote session is live — the status-bar mark,
  // distinct from the amber GOD pill.
  "ai.relay"?: string;
  // Screen (relay frames, R8/S2): statusd owns this key (default
  // "off"); the relay agent — not the daemon — SETs it on when the
  // first frame of a session is delivered and off when the session
  // ends. The tray shows the red SCREEN pill while frames are
  // flowing — the mark that someone can see the screen right now,
  // distinct from the blue RELAY pill (reachable/connected only).
  "ai.screen"?: string;
}

function batteryLabel(v?: string): string {
  if (v == null || v === "" || v === "unknown") return "—";
  return v + "%";
}

function wifiLabel(v?: string): string {
  if (v == null || v === "" || v === "unknown") return "offline";
  return v === "on" ? "Wi-Fi" : "offline";
}

function volumeLabel(v?: string): string {
  if (v == null || v === "" || v === "unknown") return "—";
  return "Vol " + v;
}

// Battery symbol geometry (v2/shell/icons/build_icons.py): the
// battery.png outline is 28x14; the clear area inside is x 2..22,
// y 2..11, so the fill is a 9px-high View starting at left 2.
const BATTERY_W = 28;
const BATTERY_H = 14;
const BATTERY_FILL_LEFT = 2;
const BATTERY_FILL_TOP = 2;
const BATTERY_FILL_H = 9;
const BATTERY_FILL_MAX_W = 20;

function batteryFillWidth(v?: string): number {
  const n = v == null ? NaN : parseFloat(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(
    0,
    Math.min(BATTERY_FILL_MAX_W, Math.round((n / 100) * BATTERY_FILL_MAX_W)),
  );
}

const itemStyle = {
  flexDirection: "row",
  alignItems: "center",
  marginLeft: 16,
} as const;

// The tray labels + symbols follow the mode (surface (i)): in light
// mode the bar is light glass, so the labels go dark and the symbols
// pick their dark variants (traySymbolPath). The GOD/RELAY/SCREEN
// pills are fixed colours and do not change.
function labelStyleFor(mode: ShellMode) {
  return {
    fontSize: 13,
    color: tokens.color[mode].textSecondary,
    marginLeft: 6,
  } as const;
}

export interface StatusTrayProps {
  mode: ShellMode;
  onControlCenterPress(): void;
  onPowerPress(): void;
}

export function StatusTray(props: StatusTrayProps): React.ReactElement {
  const { mode } = props;
  const palette = tokens.color[mode];
  const labelStyle = labelStyleFor(mode);
  const status = React.useSyncExternalStore(
    subscribeStatus,
    getStatusSnapshot,
  ) as StatusSnapshot;
  return (
    <React.Fragment>
      <View style={itemStyle}>
        <Image source={traySymbolPath("wifi", mode)} style={{ width: 20, height: 14 }} />
        <Text style={labelStyle}>{wifiLabel(status.wifi)}</Text>
      </View>
      <View style={itemStyle}>
        <View style={{ width: BATTERY_W, height: BATTERY_H }}>
          <Image
            source={traySymbolPath("battery", mode)}
            style={{ width: BATTERY_W, height: BATTERY_H }}
          />
          <View
            style={{
              position: "absolute",
              left: BATTERY_FILL_LEFT,
              top: BATTERY_FILL_TOP,
              width: batteryFillWidth(status.battery),
              height: BATTERY_FILL_H,
              backgroundColor: palette.textPrimary,
            }}
          />
        </View>
        <Text style={labelStyle}>{batteryLabel(status.battery)}</Text>
      </View>
      <View style={itemStyle}>
        <Image
          source={traySymbolPath("volume", mode)}
          style={{ width: 20, height: 16 }}
        />
        <Text style={labelStyle}>{volumeLabel(status.volume)}</Text>
      </View>
      {/* GOD pill (P2, D1): the status-bar mark while god mode is
          on. Renders only when on, so a god-mode-off system (CI,
          fresh boot) sees no change at all. Not a pressable — it
          is a mark, not a control; the toggle lives in Settings. */}
      {status["ai.god_mode"] === "on" ? (
        <View
          style={{
            height: tokens.topbar.pillHeight,
            marginLeft: 16,
            paddingHorizontal: 10,
            borderRadius: tokens.topbar.pillRadius,
            backgroundColor: "#b45309",
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          {/* The god mark is a drawn crown (symbols/god.png), white
              on the amber pill in both modes — the pill is a fixed
              colour, so the white symbol (symbolPath) is correct in
              both modes, not the dark tray variant (which exists for
              symbols that sit directly on the light bar). */}
          <Image source={symbolPath("god")} style={{ width: 16, height: 16 }} />
        </View>
      ) : null}
      {/* RELAY pill (Phase 2): the status-bar mark while a remote
          relay session is live (ai.relay === "on"). Renders only
          when on, so a relay-off/idle system (CI, fresh boot) sees
          no change at all. The key is now owned by the daemon +
          the `ai relay` CLI (the agent lifecycle: SESSION start
          -> on, SESSION end -> idle, `ai relay off` -> off), not
          by the tailscale CLI's join/leave. Blue, distinct from
          the amber GOD pill. Not a pressable — it is a mark, not
          a control; the toggle lives in Settings. */}
      {status["ai.relay"] === "on" ? (
        <View
          style={{
            height: tokens.topbar.pillHeight,
            marginLeft: 16,
            paddingHorizontal: 10,
            borderRadius: tokens.topbar.pillRadius,
            backgroundColor: "#1e40af",
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text style={{ fontSize: 13, color: "#dbeafe", fontWeight: "bold" }}>
            RELAY
          </Text>
        </View>
      ) : null}
      {/* SCREEN pill (relay frames, R8/S2): the status-bar mark
          while still frames are flowing to the paired cloud agent
          (ai.screen === "on"). Renders only when on, so a
          relay-off/idle system (CI, fresh boot) sees no change at
          all. The key is owned by the relay agent (first delivered
          frame -> on, session end -> off), not by the daemon. Red,
          distinct from the blue RELAY pill (reachable/connected
          only) and the amber GOD pill. Not a pressable — it is a
          mark, not a control; the toggle lives in Settings. */}
      {status["ai.screen"] === "on" ? (
        <View
          style={{
            height: tokens.topbar.pillHeight,
            marginLeft: 16,
            paddingHorizontal: 10,
            borderRadius: tokens.topbar.pillRadius,
            backgroundColor: "#991b1b",
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text style={{ fontSize: 13, color: "#fee2e2", fontWeight: "bold" }}>
            SCREEN
          </Text>
        </View>
      ) : null}
      {/* Control Center button (surface (i)): the two-slider
          symbol, immediately LEFT of Power so Power stays pinned to
          the right edge (the m9-check taps Power by coordinate).
          Once surface (h) removes Power, this becomes rightmost
          naturally. The 28x28 hit area matches tokens.controlCenter
          (iconHitArea 28, iconSize 20, radius 6). */}
      <Pressable
        testID="tray-control-center"
        onPress={props.onControlCenterPress}
        style={{
          width: tokens.controlCenter.iconHitArea,
          height: tokens.controlCenter.iconHitArea,
          marginLeft: 16,
          borderRadius: 6,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Image
          source={traySymbolPath("control-center", mode)}
          style={{
            width: tokens.controlCenter.iconSize,
            height: tokens.controlCenter.iconSize,
          }}
        />
      </Pressable>
      {/* Power button: the tray's only pressable. A text label, not a
          symbol — the tray font (DejaVu Sans) has no power glyph
          (U+23FB), so a symbol would render as tofu. Fixed 64px wide
          so its screen position is deterministic (right edge pinned
          to the bar's 16px padding — the m9-check taps it by
          coordinate). */}
      <Pressable
        testID="tray-power"
        onPress={props.onPowerPress}
        style={{
          width: 64,
          height: tokens.topbar.pillHeight,
          marginLeft: 16,
          borderRadius: tokens.topbar.pillRadius,
          backgroundColor: mode === "dark" ? "#26262e" : "#e5e7eb",
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ fontSize: 13, color: palette.textSecondary, textAlign: "center" }}>
          Power
        </Text>
      </Pressable>
    </React.Fragment>
  );
}
