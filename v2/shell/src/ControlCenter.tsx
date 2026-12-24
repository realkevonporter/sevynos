// SevynOS v2 — Control Center (polish surface (i), manifest §4a).
//
// A panel, not a menu: it hangs off the control icon at the bar's
// right end (top 40, right 16, 320 wide). Slice 2 (RN shell
// mockups): the panel is the mockup's shape — title, Light/Dark
// segmented, a 2x2 tile grid (Wi-Fi / Bluetooth / Focus /
// Airplane), Brightness + Volume sliders, Battery, the six-accent
// picker, and a Lock / Settings / Power footer. Every control is
// wired to its real verb (below); nothing is faked. Live: the mode
// segmented control (light/dark), the volume slider, the
// brightness slider (gap unit 26 — statusd owns the backlight;
// when the status key reads "unknown" there is no backlight on
// this hardware and the row stays dimmed with an honest "—"),
// and the Bluetooth toggle (`sevyn bt power on|off`; the state
// reads statusd's `bluetooth` key, which the CLI announces on
// every power/status call — opening the panel re-reads
// `sevyn bt status` so a change made in Settings shows here).
// The Wi-Fi tile is a real toggle too (`sevyn net wifi on|off`);
// its state is read from `sevyn net wifi status` on open (the
// statusd `wifi` key only says associated-or-not, not radio
// on/off) and shows the SSID when associated. Airplane Mode has
// no single verb — it composes the two radio verbs, saving each
// radio's prior state in statusd keys (`airplane`,
// `airplane.wifi`, `airplane.bluetooth`) so disengaging restores
// exactly what was on; manually re-enabling a radio disengages
// it (control-center-model.ts). The accent picker writes the
// `accent` setting through the shell (live retheme, like mode).
//
// Volume is TWO writes on release, because the two halves are
// separate daemons and neither updates the other:
//   - `SevynAudio.setHardwareVolume(n)` (audiod's MIXERVOLUME:
//     the hardware Master level — the one system volume, so the
//     slider scales Music AND Chromium; the reply's mixerVolume
//     is the level actually applied), and
//   - `sevyn volume set <n>` (statusd, the source of truth the
//     tray reads — the SET broadcasts and the tray re-renders).
// The slider deliberately does NOT call SevynAudio.setVolume:
// that is audiod's software level (Music's own per-app volume),
// and driving both would double-attenuate (n% x n%). The
// software level stays where Music left it (100 by default, so
// it is bypassed) and the hardware Master is the single control.
// If audiod is unreachable (the m9 guest runs no audiod) the
// statusd value still lands and the failure is logged via
// Sevyn.log — the setting is applied, the daemon apply is
// best-effort. A drag that never commits changes nothing.
//
// The slider geometry is deterministic (fixed label/% widths, the
// panel anchored to the window's right edge), so the track position
// is computed from constants, not measured: panelLeft =
// Sevyn.width − anchorRight − width; trackLeft = panelLeft + 1
// (edge ring) + padding + label width + gap. The e2e test and the
// m9 check recompute the same numbers from the same constants.
//
// Dismiss: the backdrop, Esc / Tab (the renderer's overlay key
// slot, shared with the context menu — the panel is the topmost
// overlay while open, and menus are closed then), or the icon.

import * as React from "react";
import { View, Text, Pressable } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { resolveAccent, typeStyle } from "./theme";
import {
  subscribePointerMove,
  subscribePointerUp,
  subscribeStatus,
  getStatusSnapshot,
  subscribeSurfaceSize,
  getSurfaceSizeSnapshot,
  setContextMenuKeyHandler,
  type PressEvent,
} from "../../rn/renderer/sevyn-renderer";
import { SevynAudio } from "../../rn/renderer/sevyn-audio";
import { parseShortcutBindings, type ShortcutBinding } from "./genesis-shell";
import { VectorIcon, batteryIconName } from "./vector-icon";
import { parseWifiStatus } from "./wifi-menu";
import {
  CC_ACCENTS,
  airplanePlan,
  focusTileLabel,
  wifiTileLabel,
  type RadioStates,
} from "./control-center-model";

export type ShellMode = "dark" | "light";

export function normalizeMode(v: string | null | undefined): ShellMode {
  return v === "light" ? "light" : "dark";
}

export interface ControlCenterProps {
  mode: ShellMode;
  accent: string;
  onModeChange(next: ShellMode): void;
  // Accent picker: the shell persists `accent` + pushes
  // settings.changed so the whole shell rethemes live (the mode
  // path's shape).
  onAccentChange(name: string): void;
  // Footer (mockup): Lock / Settings / Power. Power is confirmed
  // inline in the panel before onPower runs — a stray tap must
  // never power the machine off.
  onLock(): void;
  onSettings(): void;
  onPower(): void;
  onClose(): void;
}

type CcStatus = {
  battery?: string;
  "battery.state"?: string;
  "battery.time_remaining"?: string;
  wifi?: string;
  volume?: string;
  bluetooth?: string;
  brightness?: string;
  "notifications.focus"?: string;
  airplane?: string;
  "airplane.wifi"?: string;
  "airplane.bluetooth"?: string;
};

export function parseVolume(v: string | undefined): number {
  const n = v == null ? NaN : parseFloat(v);
  if (!Number.isFinite(n)) return 50;
  return Math.max(0, Math.min(100, Math.round(n)));
}

// The brightness percent, or null when statusd reports no
// backlight ("unknown" — QEMU, desktops without a panel). The
// slider's floor is 5: statusd clamps there too (0% is a black
// screen with no TTY recovery), the UI just never asks for less.
export const BRIGHTNESS_FLOOR = 5;
export function parseBrightness(v: string | undefined): number | null {
  if (v == null || v === "" || v === "unknown") return null;
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

// The one brightness commit, shared by the Control Center slider,
// the Settings Displays slider shape, and the brightness keys
// (gap unit 27): `sevyn brightness set <n>` asks statusd to write
// the sysfs backlight; the broadcast re-renders every reader.
// Best-effort with a logged failure, like commitSystemVolume.
export function commitSystemBrightness(n: number, source: string): void {
  const clamped = Math.max(BRIGHTNESS_FLOOR, Math.min(100, Math.round(n)));
  void Sevyn.execAsync("sevyn brightness set " + clamped).then((raw) => {
    const code = parseInt(raw.split("\n")[0], 10);
    if (code !== 0) {
      Sevyn.log(source + ": sevyn brightness set " + clamped + " exited " + code);
    }
  });
}

// Battery row value: "82% · Charging · 1h 20m to full" /
// "42% · 2h 6m left" / "—" with no battery. Time is statusd's
// battery.time_remaining minutes (to full while charging, to
// empty while discharging, "unknown" with no rate).
export function batteryStatusLabel(status: CcStatus): string {
  const raw = status.battery;
  if (raw == null || raw === "" || raw === "unknown") return "—";
  const pct = parseFloat(raw);
  if (!Number.isFinite(pct)) return "—";
  const parts = [Math.max(0, Math.min(100, Math.round(pct))) + "%"];
  const state = status["battery.state"];
  if (state === "charging") parts.push("Charging");
  else if (state === "full") parts.push("Full");
  else if (state === "not-charging") parts.push("Not charging");
  const minsRaw = status["battery.time_remaining"];
  const mins = minsRaw == null ? NaN : parseFloat(minsRaw);
  if (
    Number.isFinite(mins) &&
    mins >= 0 &&
    (state === "charging" || state === "discharging")
  ) {
    const h = Math.floor(mins / 60);
    const m = Math.round(mins % 60);
    const t = h > 0 ? h + "h " + m + "m" : m + "m";
    parts.push(state === "charging" ? t + " to full" : t + " left");
  }
  return parts.join(" · ");
}

type WifiRadio = "on" | "off" | "unavailable" | "unknown";

// Slider geometry (manifest §4a + tokens.controlCenter). The panel
// is 320 wide with a 1px edge ring and 12px padding, so the content
// is 294 wide; the volume row is label 64 + gap 8 + track (flex) +
// gap 8 + % label 40, so the track is 174 wide. The knob centre
// ranges 10px in from each end of the track (it stays on the track).
// The panel is positioned by an explicit `left` (surface width −
// anchorRight − width) rather than `right`: same visual result, and
// the e2e mock's layout only honours `left` for absolute children
// (the real Yoga honours both — the power menu proves `right`
// on-device — but `left` keeps the mock faithful too).
const CC = tokens.controlCenter;
const LABEL_W = 64;
const PCT_W = 40;
const ROW_GAP = 8;
const CONTENT_W = CC.width - 2 - 2 * CC.padding; // 294
const TRACK_W = CONTENT_W - LABEL_W - ROW_GAP - PCT_W - ROW_GAP; // 174
const KNOB_TRAVEL = TRACK_W - CC.sliderKnob; // 154
const TRACK_TOP = (CC.sliderRowHeight - CC.sliderTrackHeight) / 2; // 26
const KNOB_TOP = (CC.sliderRowHeight - CC.sliderKnob) / 2; // 18

export function volumeTrackGeometry(windowWidth: number): {
  trackLeft: number;
  trackWidth: number;
} {
  const panelLeft = windowWidth - CC.anchorRight - CC.width;
  return {
    trackLeft: panelLeft + 1 + CC.padding + LABEL_W + ROW_GAP,
    trackWidth: TRACK_W,
  };
}

function valueFromX(x: number, trackLeft: number, floor = 0): number {
  const v = Math.round(((x - (trackLeft + CC.sliderKnob / 2)) / KNOB_TRAVEL) * 100);
  return Math.max(floor, Math.min(100, v));
}

// The one system-volume commit, shared by the Control Center
// slider and the volume keys (gap unit 25): statusd first (the
// tray updates from the broadcast), then the hardware Master
// level. Both are best-effort; a failure is logged, never hidden,
// and the statusd value stands. `source` names the caller in the
// failure log ("control-center" / "volume-key").
export function commitSystemVolume(n: number, source: string): void {
  void Sevyn.execAsync("sevyn volume set " + n).then((raw) => {
    const code = parseInt(raw.split("\n")[0], 10);
    if (code !== 0) {
      Sevyn.log(source + ": sevyn volume set " + n + " exited " + code);
    }
  });
  void SevynAudio.setHardwareVolume(n).catch((e: { code?: string }) => {
    Sevyn.log(
      source + ": audioMixerVolume " + n + " failed (" + (e?.code ?? "unknown") + ")",
    );
  });
}

export function ControlCenter(props: ControlCenterProps): React.ReactElement {
  const { mode, accent } = props;
  const palette = tokens.color[mode];
  // The volume fill is the accent's resolved hex fill for the
  // mode — never the accent NAME: the host painter only accepts
  // #hex / rgb() / rgba() (v2/rn/host/common.cc parseColor), so
  // the old `backgroundColor: accent` ("violet") painted nothing
  // on-device. See theme.resolveAccent.
  const accentFill = resolveAccent(accent, mode).fill;
  // The surface size (the shell's established source — AiSidebar,
  // DesktopIcons, Dock all read it this way; Sevyn.width is the
  // host's raw property and the mock does not set it).
  const size = React.useSyncExternalStore(subscribeSurfaceSize, getSurfaceSizeSnapshot);
  const panelLeft = size.width - CC.anchorRight - CC.width;
  const status = React.useSyncExternalStore(
    subscribeStatus,
    getStatusSnapshot,
  ) as CcStatus;
  const statusVolume = parseVolume(status.volume);
  // Bluetooth toggle: statusd's `bluetooth` key is the shared
  // truth (the CLI SETs it on power/status), with a local override
  // while a toggle is in flight so the knob answers the tap at
  // once. "unknown" (never announced — no adapter, or the panel
  // opened before the first status read) shows Off.
  const [btOverride, setBtOverride] = React.useState<boolean | null>(null);
  const btOn = btOverride ?? status.bluetooth === "on";
  const [btBusy, setBtBusy] = React.useState(false);
  // Global shortcuts (Genesis #80): the consent surface. Apps
  // bind chords only with the "global-shortcuts" manifest
  // permission (install-time consent, shown like camera); this
  // section lists every live binding and revokes one tap at a
  // time — consent withdrawal. Loaded on mount (the panel
  // mounts per open).
  const [shortcuts, setShortcuts] = React.useState<ShortcutBinding[]>([]);
  React.useEffect(() => {
    if (typeof Sevyn.listGlobalShortcuts === "function") {
      setShortcuts(parseShortcutBindings(Sevyn.listGlobalShortcuts()));
    }
  }, []);
  function revokeShortcut(binding: ShortcutBinding): void {
    if (typeof Sevyn.revokeGlobalShortcut !== "function") return;
    const reply = Sevyn.revokeGlobalShortcut(binding.session, binding.id);
    if (reply) {
      setShortcuts(parseShortcutBindings(reply));
      Sevyn.log("SHORTCUTS revoked " + binding.id + " " + binding.trigger);
    } else {
      Sevyn.log("SHORTCUTS revoke " + binding.id + " failed");
    }
  }

  // Opening the panel re-reads the adapter: `sevyn bt status`
  // announces the real power state to statusd, whose broadcast
  // re-renders this row (and clears any stale override).
  React.useEffect(() => {
    let live = true;
    void Sevyn.execAsync("sevyn bt status").then((raw) => {
      if (!live) return;
      const code = parseInt(raw.split("\n")[0], 10);
      if (code !== 0) setBtOverride(false);
    });
    return () => {
      live = false;
    };
  }, []);

  // One Bluetooth power command with the optimistic knob + honest
  // fallback. Resolves true when the radio took the state.
  function setBluetooth(next: boolean): Promise<boolean> {
    setBtOverride(next);
    setBtBusy(true);
    return Sevyn.execAsync("sevyn bt power " + (next ? "on" : "off")).then((raw) => {
      setBtBusy(false);
      const code = parseInt(raw.split("\n")[0], 10);
      if (code !== 0) {
        // The toggle did not take (no adapter): fall back to
        // the statusd truth and log — never show a state the
        // radio is not in.
        setBtOverride(null);
        Sevyn.log("control-center: sevyn bt power exited " + code);
        return false;
      }
      return true;
    });
  }
  function toggleBluetooth(): void {
    if (btBusy || radioBusy) return;
    const next = !btOn;
    void setBluetooth(next).then((ok) => {
      // Manually re-enabling a radio disengages Airplane Mode
      // (the mockup's setBt(true) clears state.plane).
      if (ok && next && airplaneOn) Sevyn.setStatus("airplane", "off");
    });
  }

  // Wi-Fi tile: radio state + SSID from `sevyn net wifi status`
  // on open (the statusd key cannot distinguish radio-off from
  // unassociated). "unavailable" = no wireless interface (the
  // verb exits non-zero); the tile then shows it and does not
  // pretend to toggle.
  const [wifiRadio, setWifiRadio] = React.useState<WifiRadio>("unknown");
  const [wifiSsid, setWifiSsid] = React.useState<string | null>(null);
  const [wifiCaptive, setWifiCaptive] = React.useState<"yes" | "no" | "unknown">(
    "unknown",
  );
  const [wifiBusy, setWifiBusy] = React.useState(false);
  const refreshWifi = React.useCallback((): Promise<void> => {
    return Sevyn.execAsync("sevyn net wifi status").then((raw) => {
      const code = parseInt(raw.split("\n")[0], 10);
      if (code !== 0) {
        setWifiRadio("unavailable");
        setWifiSsid(null);
        setWifiCaptive("unknown");
        return;
      }
      const parsed = parseWifiStatus(raw);
      setWifiRadio(parsed.radioOn ? "on" : "off");
      setWifiSsid(parsed.currentSsid);
      setWifiCaptive(parsed.captive);
    });
  }, []);
  React.useEffect(() => {
    void refreshWifi();
  }, [refreshWifi]);

  function setWifi(next: boolean): Promise<boolean> {
    setWifiBusy(true);
    // Optimistic tile; the refresh after the verb is the truth.
    setWifiRadio(next ? "on" : "off");
    if (!next) {
      setWifiSsid(null);
      setWifiCaptive("unknown");
    }
    return Sevyn.execAsync("sevyn net wifi " + (next ? "on" : "off")).then((raw) => {
      setWifiBusy(false);
      const code = parseInt(raw.split("\n")[0], 10);
      if (code !== 0) {
        Sevyn.log("control-center: sevyn net wifi exited " + code);
      }
      void refreshWifi();
      return code === 0;
    });
  }
  function toggleWifi(): void {
    if (wifiBusy || radioBusy || wifiRadio === "unavailable") return;
    const next = wifiRadio !== "on";
    void setWifi(next).then((ok) => {
      if (ok && next && airplaneOn) Sevyn.setStatus("airplane", "off");
    });
  }

  // Airplane Mode: composed from the two radio verbs; the prior
  // state persists in statusd so closing the panel (or rebooting
  // the shell) does not forget what to restore.
  const airplaneOn = status.airplane === "on";
  const [radioBusy, setRadioBusy] = React.useState(false);
  const [powerConfirm, setPowerConfirm] = React.useState(false);
  function toggleAirplane(): void {
    if (radioBusy || wifiBusy || btBusy) return;
    const current: RadioStates = {
      wifiOn: wifiRadio === "on",
      bluetoothOn: btOn,
    };
    const saved: RadioStates | null =
      status["airplane.wifi"] != null || status["airplane.bluetooth"] != null
        ? {
            wifiOn: status["airplane.wifi"] === "on",
            bluetoothOn: status["airplane.bluetooth"] === "on",
          }
        : null;
    const plan = airplanePlan(!airplaneOn, current, saved);
    setRadioBusy(true);
    const jobs: Promise<boolean>[] = [];
    if (plan.wifi) jobs.push(setWifi(plan.wifi === "on"));
    if (plan.bluetooth) jobs.push(setBluetooth(plan.bluetooth === "on"));
    void Promise.all(jobs).then((results) => {
      setRadioBusy(false);
      if (results.every(Boolean)) {
        if (plan.savePrior) {
          Sevyn.setStatus("airplane.wifi", plan.savePrior.wifiOn ? "on" : "off");
          Sevyn.setStatus(
            "airplane.bluetooth",
            plan.savePrior.bluetoothOn ? "on" : "off",
          );
        }
        Sevyn.setStatus("airplane", airplaneOn ? "off" : "on");
      } else {
        // A radio refused: do not claim Airplane changed state.
        Sevyn.log("control-center: airplane toggle partially failed");
        void refreshWifi();
      }
    });
  }
  const statusBrightness = parseBrightness(status.brightness);

  // The drag value while the pointer is down; null means the slider
  // follows the status store (the source of truth).
  const [dragValue, setDragValue] = React.useState<number | null>(null);
  const [dragBrightness, setDragBrightness] = React.useState<number | null>(null);
  const sessionRef = React.useRef<{
    active: boolean;
    kind: "volume" | "brightness";
  } | null>(null);
  const dragValueRef = React.useRef<number | null>(null);
  dragValueRef.current = dragValue;
  const dragBrightnessRef = React.useRef<number | null>(null);
  dragBrightnessRef.current = dragBrightness;
  const statusVolumeRef = React.useRef(statusVolume);
  statusVolumeRef.current = statusVolume;
  const statusBrightnessRef = React.useRef(statusBrightness);
  statusBrightnessRef.current = statusBrightness;
  // The surface size for the drag geometry (a ref, like the values
  // above — the move/up subscriptions are registered once).
  const sizeRef = React.useRef(size);
  sizeRef.current = size;

  const shownValue = dragValue ?? statusVolume;
  const shownBrightness = dragBrightness ?? statusBrightness;

  function commitVolume(n: number): void {
    commitSystemVolume(n, "control-center");
  }

  const commitVolumeRef = React.useRef(commitVolume);
  commitVolumeRef.current = commitVolume;

  React.useEffect(() => {
    const unsubMove = subscribePointerMove((ev) => {
      const s = sessionRef.current;
      if (!s || !s.active) return false;
      if (ev.x < 0 || ev.y < 0) return false;
      const { trackLeft } = volumeTrackGeometry(sizeRef.current.width);
      if (s.kind === "brightness") {
        setDragBrightness(valueFromX(ev.x, trackLeft, BRIGHTNESS_FLOOR));
      } else {
        setDragValue(valueFromX(ev.x, trackLeft));
      }
      return true;
    });
    const unsubUp = subscribePointerUp((ev) => {
      const s = sessionRef.current;
      if (!s || !s.active) return false;
      sessionRef.current = null;
      // A leave is not a release — the pointer left the surface, so
      // the drag cancels and nothing is written.
      if (ev.left) {
        setDragValue(null);
        setDragBrightness(null);
        return true;
      }
      if (s.kind === "brightness") {
        const n = dragBrightnessRef.current ?? statusBrightnessRef.current ?? 50;
        setDragBrightness(null);
        commitSystemBrightness(n, "control-center");
        return true;
      }
      const n = dragValueRef.current ?? statusVolumeRef.current;
      setDragValue(null);
      commitVolumeRef.current(n);
      return true;
    });
    return () => {
      unsubMove();
      unsubUp();
    };
  }, []);

  // Esc / Tab dismisses the panel (the renderer's overlay key slot,
  // shared with the context menu — the panel is the topmost overlay
  // while open). Registered on mount, cleared on unmount.
  React.useLayoutEffect(() => {
    setContextMenuKeyHandler((ev: { key: number }) => {
      if (ev.key === 1 || ev.key === 15) {
        props.onClose();
        return true;
      }
      return false;
    });
    return () => setContextMenuKeyHandler(null);
  });

  function onVolumePress(ev: PressEvent): void {
    if (typeof ev.nativeEvent.x !== "number") return;
    sessionRef.current = { active: true, kind: "volume" };
    const { trackLeft } = volumeTrackGeometry(size.width);
    setDragValue(valueFromX(ev.nativeEvent.x, trackLeft));
  }

  function onBrightnessPress(ev: PressEvent): void {
    if (typeof ev.nativeEvent.x !== "number") return;
    if (statusBrightness === null) return;
    sessionRef.current = { active: true, kind: "brightness" };
    const { trackLeft } = volumeTrackGeometry(size.width);
    setDragBrightness(valueFromX(ev.nativeEvent.x, trackLeft, BRIGHTNESS_FLOOR));
  }

  const knobLeft = (shownValue / 100) * KNOB_TRAVEL;
  const fillWidth = CC.sliderKnob / 2 + knobLeft;
  // The brightness knob follows the status percent; with no
  // backlight ("unknown") it sits dimmed at 50% and never moves.
  const brightKnobLeft = ((shownBrightness ?? 50) / 100) * KNOB_TRAVEL;
  const brightFillWidth = CC.sliderKnob / 2 + brightKnobLeft;

  const rowGap = { marginTop: CC.rowGap };

  // One 2x2 tile (mockup .cc-tile): 52 high, radius 12, the 32px
  // icon disc in the accent fill when on / muted when off (the
  // white vector glyph reads on both), label + state line.
  function tile(
    testID: string,
    icon: string,
    label: string,
    state: string,
    on: boolean,
    onPress: () => void,
  ): React.ReactElement {
    return (
      <Pressable
        testID={testID}
        onPress={onPress}
        style={{
          flex: 1,
          height: 52,
          borderRadius: 12,
          backgroundColor: palette.sunken,
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 10,
          paddingRight: 10,
        }}
      >
        <View
          style={{
            width: 32,
            height: 32,
            borderRadius: 16,
            backgroundColor: on ? accentFill : palette.textMuted,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <VectorIcon name={icon} size={18} color="#ffffff" />
        </View>
        <View style={{ flex: 1, marginLeft: 10 }}>
          <Text
            style={{
              fontSize: 13,
              fontWeight: "bold",
              color: palette.textPrimary,
            }}
          >
            {label}
          </Text>
          <Text
            testID={testID + "-state"}
            style={{ fontSize: 12, color: palette.textSecondary }}
          >
            {state}
          </Text>
        </View>
      </Pressable>
    );
  }

  // One footer button (mockup .cc-foot): 40 high, glyph + label.
  // The glyph takes the mode's primary text colour — white on
  // dark, dark on light (the tray-glyph rule).
  function footerButton(
    testID: string,
    icon: string,
    label: string,
    onPress: () => void,
  ): React.ReactElement {
    return (
      <Pressable
        testID={testID}
        onPress={onPress}
        style={{
          flex: 1,
          height: 40,
          borderRadius: 8,
          backgroundColor: palette.sunken,
          flexDirection: "row",
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <VectorIcon name={icon} size={15} color={palette.textPrimary} />
        <Text
          style={{
            marginLeft: 6,
            fontSize: 13,
            fontWeight: "bold",
            color: palette.textPrimary,
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  return (
    <React.Fragment>
      {/* Backdrop: click-away dismisses. The panel itself is a
          sibling after this, so taps on it do not hit the backdrop. */}
      <Pressable
        testID="control-center-backdrop"
        onPress={props.onClose}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: size.width,
          height: size.height,
        }}
      />
      {/* Edge ring (manifest: dialog shadow is a proposal; until
          then, edge rings as the dock already does): the outer View
          is the edge colour, the inner View the surface fill. The
          inner container is a Pressable with a no-op onPress so a
          tap on a non-interactive part of the panel (the Wi-Fi row,
          the dimmed rows, the gaps) is swallowed here instead of
          falling through to the backdrop and dismissing the panel —
          plain Views emit no hit rect, so without this the panel
          would close when the user taps its own dead space. Child
          Pressables (segments, slider) are smaller hit rects, so
          they still win the hit test. */}
      <View
        testID="control-center-panel"
        style={{
          position: "absolute",
          top: CC.anchorTop,
          left: panelLeft,
          width: CC.width,
          borderRadius: CC.radius,
          backgroundColor: tokens.topbar.glass.edge[mode],
          padding: 1,
        }}
      >
        <Pressable
          onPress={() => {}}
          style={{
            borderRadius: CC.radius - 1,
            backgroundColor: palette.surface,
            padding: CC.padding,
          }}
        >
          {/* Title (mockup h3). */}
          <Text
            style={{
              fontSize: 14,
              fontWeight: "bold",
              color: palette.textPrimary,
              marginBottom: CC.rowGap,
            }}
          >
            Control Center
          </Text>
          {/* Appearance: Light / Dark segmented, 32 high. The
              container is the sunken well; the active segment is
              the raised surface. */}
          <View
            style={{
              flexDirection: "row",
              height: CC.segmentedHeight,
              borderRadius: 8,
              backgroundColor: palette.sunken,
              padding: 2,
            }}
          >
            {(["light", "dark"] as const).map((m) => {
              const active = mode === m;
              return (
                <Pressable
                  key={m}
                  testID={"cc-mode-" + m}
                  onPress={() => {
                    if (!active) props.onModeChange(m);
                  }}
                  style={{
                    flex: 1,
                    flexDirection: "row",
                    justifyContent: "center",
                    alignItems: "center",
                    borderRadius: tokens.radii.button,
                    backgroundColor: active ? palette.elevated : "transparent",
                  }}
                >
                  <VectorIcon
                    name={m === "light" ? "sunny" : "moon"}
                    size={14}
                    color={palette.textPrimary}
                    style={{ marginRight: 6 }}
                  />
                  <Text
                    style={{
                      ...typeStyle("body"),
                      color: active ? palette.textPrimary : palette.textSecondary,
                      fontWeight: active ? "bold" : "normal",
                    }}
                  >
                    {m === "light" ? "Light" : "Dark"}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {/* 2x2 tile grid (mockup .cc-grid/.cc-tile): 52 high,
              radius 12, 32px icon disc in the accent when on and
              muted when off, label + state line. Each tile is the
              real toggle for its verb (see the state logic above). */}
          <View style={{ ...rowGap, flexDirection: "row" }}>
            {tile(
              "cc-wifi-toggle",
              wifiRadio === "on" ? "wifi" : "wifi-outline",
              "Wi-Fi",
              wifiTileLabel(wifiRadio, wifiSsid, wifiCaptive),
              wifiRadio === "on",
              toggleWifi,
            )}
            <View style={{ width: CC.rowGap }} />
            {tile(
              "cc-bluetooth-toggle",
              "bluetooth",
              "Bluetooth",
              btOn ? "On" : "Off",
              btOn,
              toggleBluetooth,
            )}
          </View>
          <View style={{ ...rowGap, flexDirection: "row" }}>
            {tile(
              "cc-focus-toggle",
              status["notifications.focus"] === "on" ? "moon" : "moon-outline",
              "Focus",
              focusTileLabel(status["notifications.focus"] === "on"),
              status["notifications.focus"] === "on",
              () =>
                Sevyn.setStatus(
                  "notifications.focus",
                  status["notifications.focus"] === "on" ? "off" : "on",
                ),
            )}
            <View style={{ width: CC.rowGap }} />
            {tile(
              "cc-airplane-toggle",
              "airplane",
              "Airplane",
              airplaneOn ? "On" : "Off",
              airplaneOn,
              toggleAirplane,
            )}
          </View>

          {/* Brightness slider (gap unit 26): the volume row's
              geometry and commit-on-release shape. With no
              backlight on this hardware the row is dimmed, not a
              Pressable, and the value reads "—" — honest, not
              SOON: the feature exists, the panel does not. */}
          <View
            style={{
              ...rowGap,
              flexDirection: "row",
              alignItems: "center",
              height: CC.sliderRowHeight,
            }}
          >
            <Text
              style={{
                width: LABEL_W,
                ...typeStyle("body"),
                color:
                  statusBrightness === null ? palette.textMuted : palette.textPrimary,
              }}
            >
              Brightness
            </Text>
            {statusBrightness === null ? (
              <View
                style={{
                  flex: 1,
                  height: CC.sliderRowHeight,
                  justifyContent: "center",
                  marginLeft: ROW_GAP,
                }}
              >
                <View
                  style={{
                    height: CC.sliderTrackHeight,
                    borderRadius: 2,
                    backgroundColor: palette.border,
                  }}
                />
                <View
                  style={{
                    position: "absolute",
                    left: 0,
                    top: TRACK_TOP,
                    width: brightFillWidth,
                    height: CC.sliderTrackHeight,
                    borderRadius: 2,
                    backgroundColor: palette.textMuted,
                  }}
                />
                <View
                  style={{
                    position: "absolute",
                    left: brightKnobLeft,
                    top: KNOB_TOP,
                    width: CC.sliderKnob,
                    height: CC.sliderKnob,
                    borderRadius: CC.sliderKnob / 2,
                    backgroundColor: palette.textMuted,
                  }}
                />
              </View>
            ) : (
              <Pressable
                testID="cc-brightness-slider"
                onPress={onBrightnessPress}
                style={{
                  flex: 1,
                  height: CC.sliderRowHeight,
                  justifyContent: "center",
                  marginLeft: ROW_GAP,
                }}
              >
                <View
                  style={{
                    height: CC.sliderTrackHeight,
                    borderRadius: 2,
                    backgroundColor: palette.border,
                  }}
                />
                <View
                  style={{
                    position: "absolute",
                    left: 0,
                    top: TRACK_TOP,
                    width: brightFillWidth,
                    height: CC.sliderTrackHeight,
                    borderRadius: 2,
                    backgroundColor: accentFill,
                  }}
                />
                <View
                  style={{
                    position: "absolute",
                    left: brightKnobLeft,
                    top: KNOB_TOP,
                    width: CC.sliderKnob,
                    height: CC.sliderKnob,
                    borderRadius: CC.sliderKnob / 2,
                    backgroundColor: palette.textPrimary,
                  }}
                />
              </Pressable>
            )}
            <Text
              testID="cc-brightness-value"
              style={{
                width: PCT_W,
                marginLeft: ROW_GAP,
                ...typeStyle("body"),
                color:
                  statusBrightness === null ? palette.textMuted : palette.textSecondary,
                textAlign: "right",
              }}
            >
              {shownBrightness === null ? "—" : shownBrightness + "%"}
            </Text>
          </View>

          {/* Volume slider row, 56 high. The Pressable is the
              track's hit area (full row height, track width);
              press arms the drag, moves update it, release
              commits both backend writes. */}
          <View
            style={{
              ...rowGap,
              flexDirection: "row",
              alignItems: "center",
              height: CC.sliderRowHeight,
            }}
          >
            <Text
              style={{
                width: LABEL_W,
                ...typeStyle("body"),
                color: palette.textPrimary,
              }}
            >
              Volume
            </Text>
            <Pressable
              testID="cc-volume-slider"
              onPress={onVolumePress}
              style={{
                flex: 1,
                height: CC.sliderRowHeight,
                justifyContent: "center",
                marginLeft: ROW_GAP,
              }}
            >
              <View
                style={{
                  height: CC.sliderTrackHeight,
                  borderRadius: 2,
                  backgroundColor: palette.border,
                }}
              />
              <View
                style={{
                  position: "absolute",
                  left: 0,
                  top: TRACK_TOP,
                  width: fillWidth,
                  height: CC.sliderTrackHeight,
                  borderRadius: 2,
                  backgroundColor: accentFill,
                }}
              />
              <View
                style={{
                  position: "absolute",
                  left: knobLeft,
                  top: KNOB_TOP,
                  width: CC.sliderKnob,
                  height: CC.sliderKnob,
                  borderRadius: CC.sliderKnob / 2,
                  backgroundColor: palette.textPrimary,
                }}
              />
            </Pressable>
            <Text
              testID="cc-volume-value"
              style={{
                width: PCT_W,
                marginLeft: ROW_GAP,
                ...typeStyle("body"),
                color: palette.textSecondary,
                textAlign: "right",
              }}
            >
              {shownValue + "%"}
            </Text>
          </View>

          {/* Battery status row, 44 high. Status only — the
              detail (health, time) lives in Settings → Power. */}
          <View
            style={{
              ...rowGap,
              flexDirection: "row",
              alignItems: "center",
              height: CC.toggleRowHeight,
            }}
          >
            <VectorIcon
              name={batteryIconName(
                status.battery == null || status.battery === "unknown"
                  ? null
                  : parseFloat(status.battery),
                status["battery.state"] === "charging",
              )}
              size={20}
              color={palette.textPrimary}
              style={{ marginRight: 8 }}
            />
            <Text style={{ flex: 1, ...typeStyle("body"), color: palette.textPrimary }}>
              Battery
            </Text>
            <Text
              testID="cc-battery-status"
              style={{ ...typeStyle("body"), color: palette.textSecondary }}
            >
              {batteryStatusLabel(status)}
            </Text>
          </View>

          {/* Accent picker (mockup .accent-row): the six token
              accents as 28px swatches; the selected one carries
              the ring. Picking rethemes the whole shell live via
              the shell's onAccentChange (settings + push). */}
          <View style={{ ...rowGap }}>
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <Text
                style={{
                  flex: 1,
                  ...typeStyle("body"),
                  fontWeight: "bold",
                  color: palette.textPrimary,
                }}
              >
                Accent
              </Text>
              <Text style={{ fontSize: 12, color: palette.textSecondary }}>
                selection · toggles · AI
              </Text>
            </View>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                marginTop: CC.rowGap,
              }}
            >
              {CC_ACCENTS.map((name, i) => {
                const fill = resolveAccent(name, mode).fill;
                const selected = resolveAccent(accent, mode).name === name;
                return (
                  <Pressable
                    key={name}
                    testID={"cc-accent-" + name}
                    onPress={() => props.onAccentChange(name)}
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: 14,
                      marginLeft: i === 0 ? 0 : 10,
                      backgroundColor: fill,
                      borderWidth: selected ? 2 : 0,
                      borderColor: palette.textPrimary,
                      justifyContent: "center",
                      alignItems: "center",
                    }}
                  >
                    {selected ? (
                      <VectorIcon
                        name="checkmark"
                        size={14}
                        color={resolveAccent(name, mode).onFill}
                      />
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* Global shortcuts: live app bindings + revoke (the
              consent surface — see the state comment above). */}
          <View style={{ ...rowGap }}>
            <Text style={{ ...typeStyle("body"), color: palette.textPrimary }}>
              Global Shortcuts
            </Text>
            {shortcuts.length === 0 ? (
              <Text
                testID="cc-shortcuts-empty"
                style={{ ...typeStyle("body"), color: palette.textMuted }}
              >
                No app shortcuts bound
              </Text>
            ) : (
              shortcuts.map((binding) => (
                <View
                  key={binding.session + ":" + binding.id}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    height: CC.toggleRowHeight,
                  }}
                >
                  <Text
                    style={{
                      flex: 1,
                      ...typeStyle("body"),
                      color: palette.textSecondary,
                    }}
                  >
                    {(binding.description || binding.id) + "  " + binding.trigger}
                  </Text>
                  <Pressable
                    testID={"cc-shortcut-revoke-" + binding.id}
                    onPress={() => revokeShortcut(binding)}
                    style={{
                      paddingLeft: 8,
                      paddingRight: 8,
                      height: CC.toggleRowHeight,
                      justifyContent: "center",
                    }}
                  >
                    <Text style={{ ...typeStyle("body"), color: palette.textPrimary }}>
                      Revoke
                    </Text>
                  </Pressable>
                </View>
              ))
            )}
          </View>
          {/* Footer (mockup .cc-foot): Lock / Settings / Power.
              Power asks inline first — the mockup's confirm
              dialog, kept in-panel so a stray tap can never
              power the machine off. */}
          {powerConfirm ? (
            <View style={{ ...rowGap, flexDirection: "row", alignItems: "center" }}>
              <Text
                style={{
                  flex: 1,
                  ...typeStyle("body"),
                  color: palette.textPrimary,
                }}
              >
                Shut down?
              </Text>
              <Pressable
                testID="cc-power-cancel"
                onPress={() => setPowerConfirm(false)}
                style={{
                  height: 40,
                  paddingLeft: 12,
                  paddingRight: 12,
                  borderRadius: 8,
                  backgroundColor: palette.sunken,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text style={{ ...typeStyle("body"), color: palette.textPrimary }}>
                  Cancel
                </Text>
              </Pressable>
              <Pressable
                testID="cc-power-confirm"
                onPress={() => {
                  setPowerConfirm(false);
                  props.onClose();
                  props.onPower();
                }}
                style={{
                  height: 40,
                  marginLeft: CC.rowGap,
                  paddingLeft: 12,
                  paddingRight: 12,
                  borderRadius: 8,
                  backgroundColor: tokens.color.danger[mode],
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text
                  style={{
                    ...typeStyle("body"),
                    fontWeight: "bold",
                    color: "#ffffff",
                  }}
                >
                  Shut Down
                </Text>
              </Pressable>
            </View>
          ) : (
            <View style={{ ...rowGap, flexDirection: "row" }}>
              {footerButton("cc-lock", "lock-closed", "Lock", () => {
                props.onClose();
                props.onLock();
              })}
              <View style={{ width: CC.rowGap }} />
              {footerButton("cc-settings", "settings-outline", "Settings", () => {
                props.onClose();
                props.onSettings();
              })}
              <View style={{ width: CC.rowGap }} />
              {footerButton("cc-power", "power", "Power…", () => setPowerConfirm(true))}
            </View>
          )}
        </Pressable>
      </View>
    </React.Fragment>
  );
}
