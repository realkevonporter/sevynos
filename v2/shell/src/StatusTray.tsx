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
  // Battery detail (statusd, enumerated by power_supply type):
  // state charging|discharging|full|not-charging|unknown, ac
  // on|off|unknown, time_remaining minutes (to empty, or to full
  // while charging), health percent. The tray uses state for the
  // charging bolt + red-when-low fill.
  "battery.state"?: string;
  "battery.ac"?: string;
  "battery.time_remaining"?: string;
  "battery.health"?: string;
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
  // Timezone (statusd-owned): JS Date caches the shell's launch
  // zone (UTC), so the clock renders now+offset with UTC getters.
  "time.timezone"?: string;
  "time.offset_minutes"?: string;
}

const CLOCK_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const CLOCK_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

// The tray clock label (gap unit 31): "Sat Dec 12 2:54 PM" —
// weekday + month + day + 12-hour time, the macOS menu-bar shape.
// Pure so the shape is pinned by the shell e2e tray assertion.
export function formatClockLabel(d: Date, offsetMinutes?: number): string {
  if (offsetMinutes != null && Number.isFinite(offsetMinutes)) {
    const shifted = new Date(d.getTime() + offsetMinutes * 60000);
    let h = shifted.getUTCHours();
    const mins = String(shifted.getUTCMinutes()).padStart(2, "0");
    const ap = h >= 12 ? "PM" : "AM";
    h = h % 12;
    if (h === 0) h = 12;
    return (
      CLOCK_DAYS[shifted.getUTCDay()] + " " +
      CLOCK_MONTHS[shifted.getUTCMonth()] + " " +
      shifted.getUTCDate() + " " + h + ":" + mins + " " + ap
    );
  }
  let hours = d.getHours();
  const minutes = String(d.getMinutes()).padStart(2, "0");
  const ampm = hours >= 12 ? "PM" : "AM";
  hours = hours % 12;
  if (hours === 0) hours = 12;
  return (
    CLOCK_DAYS[d.getDay()] +
    " " +
    CLOCK_MONTHS[d.getMonth()] +
    " " +
    d.getDate() +
    " " +
    hours +
    ":" +
    minutes +
    " " +
    ampm
  );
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

export function batteryPercent(v?: string): number | null {
  if (v == null || v === "" || v === "unknown") return null;
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

// Low = at/under 20% and not on charge (charging/full never reads
// as an emergency). The fill + label go red; the overlay posts the
// 20/10/5 notifications.
export function batteryIsLow(pct: number | null, state?: string): boolean {
  return pct !== null && pct <= 20 && state !== "charging" && state !== "full";
}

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
  marginLeft: tokens.topbar.itemGap,
} as const;

// The tray labels + symbols follow the mode (surface (i)): in light
// mode the bar is light glass, so the labels go dark and the symbols
// pick their dark variants (traySymbolPath). The GOD/RELAY/SCREEN
// pills are fixed colours and do not change.
function labelStyleFor(mode: ShellMode) {
  return {
    fontSize: tokens.topbar.labelSize,
    color: tokens.color[mode].textSecondary,
    marginLeft: 6,
  } as const;
}

export interface StatusTrayProps {
  mode: ShellMode;
  onControlCenterPress(): void;
  // The WiFi item is a control: tapping it opens the WiFi dropdown
  // (wifi-menu.ts). `wifiBusy` is the scan/connect in progress —
  // the label reads "Scanning…" while the menu's scan runs, so the
  // ~4 s wait has feedback.
  onWifiPress(): void;
  wifiBusy?: boolean;
  // The search icon opens the Launcher (Spotlight). The top-bar
  // icon is the always-available trigger — Cmd+Space only fires
  // while the shell has keyboard focus (see Shell.tsx).
  onSearchPress(): void;
  // Notifications (mockup notes 3–4): the bell opens the
  // Notification Center; the red dot shows while anything is unread.
  // The clock opens the Center too. While Focus is on, the bell is
  // replaced by the moon — tapping the moon turns Focus off.
  unreadCount?: number;
  focusOn?: boolean;
  onNotificationsPress(): void;
  onFocusOff(): void;
}

export function StatusTray(props: StatusTrayProps): React.ReactElement {
  const { mode } = props;
  const palette = tokens.color[mode];
  const labelStyle = labelStyleFor(mode);
  const status = React.useSyncExternalStore(
    subscribeStatus,
    getStatusSnapshot,
  ) as StatusSnapshot;
  // Clock (mockup): the menu-bar clock opens the Center too. It
  // ticks every 30 s from Date on a self-rescheduling timeout (no
  // setInterval anywhere) — the time-service resync in Shell.tsx
  // keeps the clock itself right; this only re-renders the label.
  // The label carries the date (gap unit 31, macOS shape:
  // "Sat Dec 12 2:54 PM") — the audit found the clock built but
  // dateless. No 24-hour setting yet (deferred in the unit scope;
  // the format stays locale-less 12-hour).
  const [clockTick, setClockTick] = React.useState(0);
  React.useEffect(() => {
    const timer = setTimeout(() => setClockTick((t) => t + 1), 30 * 1000);
    return () => clearTimeout(timer);
  }, [clockTick]);
  const tzOffset = status["time.offset_minutes"] != null
    ? parseInt(status["time.offset_minutes"], 10)
    : NaN;
  const clockLabel = formatClockLabel(
    new Date(),
    Number.isFinite(tzOffset) ? tzOffset : undefined,
  );
  const battPct = batteryPercent(status.battery);
  const battCharging = status["battery.state"] === "charging";
  const battLow = batteryIsLow(battPct, status["battery.state"]);
  return (
    <React.Fragment>
      <Pressable testID="tray-wifi" onPress={props.onWifiPress} style={itemStyle}>
        <Image source={traySymbolPath("wifi", mode)} style={{ width: 20, height: 14 }} />
        <Text style={labelStyle}>
          {props.wifiBusy ? "Scanning…" : wifiLabel(status.wifi)}
        </Text>
      </Pressable>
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
              backgroundColor: battLow ? "#ff3b30" : palette.textPrimary,
            }}
          />
          {/* Charging bolt: stepped Views (the host has no
              transform, and no bolt symbol is staged) centred on
              the outline. Amber reads on both the dark fill
              (light bar) and the white fill (dark bar). */}
          {battCharging ? (
            <View
              testID="tray-battery-bolt"
              style={{ position: "absolute", left: 9, top: 1, width: 10, height: 12 }}
            >
              <View
                style={{
                  position: "absolute",
                  left: 5,
                  top: 0,
                  width: 3,
                  height: 5,
                  backgroundColor: "#ffd60a",
                }}
              />
              <View
                style={{
                  position: "absolute",
                  left: 2,
                  top: 4,
                  width: 6,
                  height: 3,
                  backgroundColor: "#ffd60a",
                }}
              />
              <View
                style={{
                  position: "absolute",
                  left: 2,
                  top: 7,
                  width: 3,
                  height: 5,
                  backgroundColor: "#ffd60a",
                }}
              />
            </View>
          ) : null}
        </View>
        <Text style={battLow ? { ...labelStyle, color: "#ff3b30" } : labelStyle}>
          {batteryLabel(status.battery)}
        </Text>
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
            marginLeft: tokens.topbar.itemGap,
            paddingHorizontal: 10,
            borderRadius: tokens.topbar.pillRadius,
            backgroundColor: tokens.color.fixed.godBackground,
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
            marginLeft: tokens.topbar.itemGap,
            paddingHorizontal: 10,
            borderRadius: tokens.topbar.pillRadius,
            backgroundColor: tokens.color.fixed.relayBackground,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text
            style={{
              fontSize: 13,
              color: tokens.color.fixed.relayText,
              fontWeight: "bold",
            }}
          >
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
            marginLeft: tokens.topbar.itemGap,
            paddingHorizontal: 10,
            borderRadius: tokens.topbar.pillRadius,
            backgroundColor: tokens.color.fixed.screenBackground,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text
            style={{
              fontSize: 13,
              color: tokens.color.fixed.screenText,
              fontWeight: "bold",
            }}
          >
            SCREEN
          </Text>
        </View>
      ) : null}
      {/* Search icon (P3 Launcher): the magnifying glass, next to
          the WiFi item and BEFORE the Control Center button — the
          right-end control stays last. The 28x28 hit area matches
          the Control Center button's. */}
      <Pressable
        testID="tray-search"
        onPress={props.onSearchPress}
        style={{
          width: tokens.controlCenter.iconHitArea,
          height: tokens.controlCenter.iconHitArea,
          marginLeft: tokens.topbar.itemGap,
          borderRadius: tokens.radii.button,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Image
          source={traySymbolPath("search", mode)}
          style={{ width: 20, height: 20 }}
        />
      </Pressable>
      {/* Notifications bell (mockup note 3): opens the Center. The
          red dot shows while anything is unread. While Focus is on
          (note 4) the bell is replaced by the moon — tapping the
          moon turns Focus off; the clock stays the Center opener. */}
      {props.focusOn ? (
        <Pressable
          testID="tray-focus"
          onPress={props.onFocusOff}
          style={{
            width: tokens.controlCenter.iconHitArea,
            height: tokens.controlCenter.iconHitArea,
            marginLeft: tokens.topbar.itemGap,
            borderRadius: tokens.radii.button,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Image
            source={traySymbolPath("moon", mode)}
            style={{ width: 20, height: 20 }}
          />
        </Pressable>
      ) : (
        <Pressable
          testID="tray-notifications"
          onPress={props.onNotificationsPress}
          style={{
            width: tokens.controlCenter.iconHitArea,
            height: tokens.controlCenter.iconHitArea,
            marginLeft: tokens.topbar.itemGap,
            borderRadius: tokens.radii.button,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Image
            source={traySymbolPath("bell", mode)}
            style={{ width: 20, height: 20 }}
          />
          {props.unreadCount != null && props.unreadCount > 0 ? (
            <View
              style={{
                position: "absolute",
                right: 2,
                top: 2,
                width: 8,
                height: 8,
                borderRadius: 4,
                backgroundColor: "#ff3b30",
              }}
            />
          ) : null}
        </Pressable>
      )}
      {/* Clock (mockup): the menu-bar clock opens the Center too. */}
      <Pressable
        testID="tray-clock"
        onPress={props.onNotificationsPress}
        style={{
          height: tokens.controlCenter.iconHitArea,
          marginLeft: tokens.topbar.itemGap,
          borderRadius: tokens.radii.button,
          justifyContent: "center",
          alignItems: "center",
          paddingLeft: 6,
          paddingRight: 6,
        }}
      >
        <Text style={labelStyle}>{clockLabel}</Text>
      </Pressable>
      {/* Control Center button (surface (i)): the two-slider
          symbol, at the bar's right end (M5 removed Power — the
          power actions live in the SevynOS-logo system menu now,
          manifest §5a). The 28x28 hit area matches
          tokens.controlCenter (iconHitArea 28, iconSize 20,
          radius 6). */}
      <Pressable
        testID="tray-control-center"
        onPress={props.onControlCenterPress}
        style={{
          width: tokens.controlCenter.iconHitArea,
          height: tokens.controlCenter.iconHitArea,
          marginLeft: tokens.topbar.itemGap,
          borderRadius: tokens.radii.button,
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
    </React.Fragment>
  );
}
