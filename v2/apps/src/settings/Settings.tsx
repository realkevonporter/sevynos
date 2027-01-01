// SevynOS Settings — React Native (Fabric) rebuild, S1
// (2026-12-11). A parity port of the reconciler Settings
// (../Settings.tsx, which stays until S3 proves parity): all 16
// panes, every CLI verb unchanged, the harness-visible contracts
// preserved (`SETTINGS channel=<c>`, `SETTINGS ai=<id>`, the pane
// title strings "Channel: nightly", "AI: gemini-ai", "Relay:
// off", "Shut Down", "Restart", "Scan", "Mode: Dark").
//
// Design: the approved mockup (space sevynos-settings-rn-mockup)
// exactly as the Fabric surface allows — 252px glass sidebar with
// grouped nav and coloured gradient pane tiles, glass-dark cards
// (radius 14), violet accent #8b5cf6, Appearance theme/accent
// cards. Where the mockup invented controls or data with no
// backing setting (dock size, battery, fake networks/keys), the
// real pane content wins: parity over mockup fiction, and the
// Accessibility is a real pane since 2026-12-12 (the six
// onboarding toggles, editable after setup); Language & Region
// and Keyboard panes landed the same day, Privacy gained its
// four onboarding toggles, and Power shows the battery level. Window chrome (traffic lights, menu bar, dock) is
// the shell's, not duplicated here.
//
// Secret fields: every API-key/password field is SecretField
// (./SecretField.tsx) — eye show/hide, masked by default,
// per-field, re-masked on pane switch. Covers the Wi-Fi password,
// the relay auth key, the Muse/ChatGPT/Gemini keys, and the
// passcode current/new/confirm fields. No secret in logs/status.
//
// Deep-link contract (unit 20): the launcher sets the
// `settings.section` status key to a pane id; Settings validates
// it against NAV_GROUPS, selects the pane, and clears the key so
// it fires once. An unknown id is ignored and the key left. Read
// through the host status store (Sevyn.getStatus + Sevyn.onStatus,
// the Messages Fabric pattern — the reconciler's
// useSyncExternalStore(subscribeStatus) lives in sevyn-renderer,
// which a Fabric bundle must not import). Needs the `status.read`
// manifest permission.
//
// Theme/accent apply inside Settings the moment they change (the
// palette below derives from the live mode/accent state). The
// shell-wide instant apply is S2; until it lands the shell still
// re-reads on Settings close, and the pane copy says so.
//
// Pane backing is unchanged from the reconciler app: About reads
// the live machine through `sevyn files cat` (unreadable fields
// read "Unknown"); Sound drives `sevyn volume set` plus
// SevynAudio.setHardwareVolume, read back through
// SevynAudio.status(); Privacy & Security drives `sevyn lock`;
// Wi-Fi through `sevyn net wifi` (async scan/connect); Date &
// Time through `sevyn time`; Power through `sevyn poweroff` /
// `sevyn reboot`; Displays through Sevyn.getDisplayStatus /
// setDisplayMode / setDisplayOutput with prefs in `sevyn
// settings`; Software Update through `sevyn update
// status/check/apply/cancel/restart/channel` (the update UI,
// 2026-12-11 — same pane as the reconciler app, logic in
// ./update-ui.ts, a synced copy of ../update-ui.ts);
// AI choice/keys/god mode through `sevyn ai ...`; the tailnet
// relay through `sevyn tailscale ...`; the relay agent through
// `sevyn ai relay ...`.

import * as React from "react";
import {
  DeviceEventEmitter,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from "react-native";
import {
  runCli,
  runCliAsync,
  runCliStream,
  parseField,
} from "./cli";
import { VectorIcon, VectorIconMCI, batteryIconName } from "./vector-icon";
import {
  GAMEPAD_BUTTON_NAMES,
  batteryLabel,
  bluetoothDeviceType,
  bluetoothKindIcon,
  gamepadDisplayName,
  normalizeBattery,
  parseGamepadList,
  readGamepadStateFromApi,
  readGamepadsFromApi,
  type GamepadState,
} from "./gamepad";
import { SecretField } from "./SecretField";
import { AgentAccess } from "./AgentAccess";
import { readThemeMode, resolveAccent, tokens } from "./theme";
import { SevynAudio } from "./sevyn-audio";
import {
  parseUpdateStatus,
  deriveUpdateView,
  changesFor,
  updateNeedsPoll,
  formatMB,
  formatSpeed,
  formatEta,
  formatEpoch,
  formatPublished,
  channelLabel,
  plainFailure,
  restartPendingDetail,
  type UpdateStatus,
} from "./update-ui";
import { action, declareActions, param, ActionError } from "@sevynos/agent";
import {
  WIFI_AUTOSCAN_INTERVAL_MS,
  mergeWifiNetworks,
  wifiAutoscanDelayMs,
  wifiNetworksChanged,
  wifiStateIsConnecting,
  parseWifiCaptive,
  type WifiCaptiveState,
} from "./wifi-autoscan";

function readWallpaperStyle(): string {
  const { out } = runCli("sevyn settings get wallpaperStyle");
  return parseField(out, "wallpaperStyle") ?? "default";
}

function readWallpaperColor(): string {
  const { out } = runCli("sevyn settings get wallpaperColor");
  return parseField(out, "wallpaperColor") ?? "#090b11";
}

const WALLPAPER_STYLES = [
  { label: "Default", value: "default" },
  { label: "Solid", value: "solid" },
  { label: "Cosmic", value: "cosmic" },
  { label: "Minimal", value: "minimal" },
  { label: "macOS", value: "macos" },
  { label: "macOS Light", value: "macos-light" },
  { label: "Frost", value: "frost" },
  { label: "Glow", value: "glow" },
] as const;

/** Flat colors offered for the solid wallpaper style. */
const WALLPAPER_COLORS = [
  { name: "Sevyn Night", value: "#090b11" },
  { name: "Slate", value: "#1E293B" },
  { name: "Indigo", value: "#312E81" },
  { name: "Violet", value: "#4C1D95" },
  { name: "Crimson", value: "#7F1D1D" },
  { name: "Forest", value: "#14532D" },
  { name: "Amber", value: "#78350F" },
  { name: "Teal", value: "#0F766E" },
] as const;

/** The six accents (v2/rn/renderer/tokens.js, accents.*.light):
    the folder/file icon colour. The swatch shows the fill. */
const ACCENTS = [
  { name: "Neutral", value: "neutral", fill: "#14141A" },
  { name: "Violet", value: "violet", fill: "#8b5cf6" },
  { name: "Coral", value: "coral", fill: "#FF6B4A" },
  { name: "Teal", value: "teal", fill: "#0EA5A5" },
  { name: "Rose", value: "rose", fill: "#E84A7A" },
  { name: "Sky", value: "sky", fill: "#0284C7" },
] as const;

function readSessionRestore(): boolean {
  const { out } = runCli("sevyn settings get sessionRestore");
  return parseField(out, "sessionRestore") !== "0";
}

// Remaining-sections completion (2026-12-12): the settings keys
// onboarding writes (accessibility*, privacy*, language, region,
// keyboard) had no Settings surface after setup — Accessibility
// was an honest placeholder and the rest were unreachable. All
// keys already exist in the `sevyn settings` allowlist
// (v2/update/sevyn.c SETTINGS_KEYS) with validators; these panes
// only read/write them, instant-apply like every other pane.
// Labels/descriptions match onboarding verbatim where they exist.
type ToggleDef = { key: string; label: string; desc: string };
const ACCESSIBILITY_TOGGLES: ToggleDef[] = [
  {
    key: "accessibilityScreenReader",
    label: "Screen Reader",
    desc: "Reads the screen aloud and describes what\u2019s focused.",
  },
  {
    key: "accessibilityMagnifier",
    label: "Magnifier",
    desc: "Zoom into any part of the screen.",
  },
  {
    key: "accessibilityHighContrast",
    label: "High Contrast",
    desc: "Stronger contrast between text and background.",
  },
  {
    key: "accessibilityStickyKeys",
    label: "Sticky Keys",
    desc: "Press modifier keys one at a time instead of holding them.",
  },
  {
    key: "accessibilitySlowKeys",
    label: "Slow Keys",
    desc: "Keys must be held briefly before they register.",
  },
  {
    key: "accessibilityBounceKeys",
    label: "Bounce Keys",
    desc: "Ignores accidental repeated presses of the same key.",
  },
];
const PRIVACY_TOGGLES: ToggleDef[] = [
  {
    key: "privacyCrashReports",
    label: "Crash Reports",
    desc: "Share anonymous reports when SevynOS crashes, so bugs can be fixed.",
  },
  {
    key: "privacyUsageAnalytics",
    label: "Usage Analytics",
    desc: "Share anonymous statistics about how you use SevynOS.",
  },
  {
    key: "privacyPersonalizedSuggestions",
    label: "Personalized Suggestions",
    desc: "Let SevynOS suggest apps and content based on what you do.",
  },
];
// Location Services (2027-01-01): the master switch for the real
// sevyn-locationd service (GPS / manual / approximate IP). It
// lives in its own Privacy card with live service status, the
// current fix, and the manual-location controls — not buried in
// Data & Suggestions, whose copy used to claim no location
// service existed. Default OFF: the daemon refuses every fix
// until this is on, and per-app grants below still apply.
const LOCATION_TOGGLE: ToggleDef = {
  key: "privacyLocationServices",
  label: "Location Services",
  desc: "Let apps with location permission use this device's location (GPS when available, otherwise approximate).",
};
const LANGUAGE_OPTIONS = [
  { label: "English", value: "en" },
  { label: "Espa\u00f1ol", value: "es" },
  { label: "Fran\u00e7ais", value: "fr" },
  { label: "Deutsch", value: "de" },
  { label: "Portugu\u00eas", value: "pt" },
  { label: "Italiano", value: "it" },
  { label: "Nederlands", value: "nl" },
  { label: "\u65e5\u672c\u8a9e", value: "ja" },
  { label: "\u4e2d\u6587", value: "zh" },
  { label: "\ud55c\uad6d\uc5b4", value: "ko" },
  { label: "\u0627\u0644\u0639\u0631\u0628\u064a\u0629", value: "ar" },
  { label: "\u0939\u093f\u0928\u094d\u0926\u0940", value: "hi" },
];
const REGION_OPTIONS = [
  { label: "United States", value: "US" },
  { label: "Canada", value: "CA" },
  { label: "United Kingdom", value: "GB" },
  { label: "Jamaica", value: "JM" },
  { label: "Mexico", value: "MX" },
  { label: "Germany", value: "DE" },
  { label: "France", value: "FR" },
  { label: "Spain", value: "ES" },
  { label: "Italy", value: "IT" },
  { label: "Portugal", value: "PT" },
  { label: "Japan", value: "JP" },
  { label: "China", value: "CN" },
  { label: "India", value: "IN" },
  { label: "Australia", value: "AU" },
  { label: "Brazil", value: "BR" },
];
const KEYBOARD_OPTIONS = [
  { label: "US", value: "us" },
  { label: "UK", value: "uk" },
  { label: "Dvorak", value: "dvorak" },
  { label: "Colemak", value: "colemak" },
];
// Suspend (2026-12-14): idle auto-suspend delays (minutes, "0" =
// never) and the lid-close action, persisted as
// idleSuspendBatteryMins / idleSuspendAcMins / lidAction in
// `sevyn settings` and pushed to the compositor with
// `sevyn suspend-policy apply` on every change (the shell also
// applies them at boot). A value set from the Terminal outside
// these choices simply shows no segment selected until picked.
const IDLE_SUSPEND_OPTIONS = [
  { label: "Never", value: "0" },
  { label: "5 min", value: "5" },
  { label: "10 min", value: "10" },
  { label: "15 min", value: "15" },
  { label: "30 min", value: "30" },
  { label: "60 min", value: "60" },
];
const LID_ACTION_OPTIONS = [
  { label: "Sleep", value: "suspend" },
  { label: "Lock only", value: "lock" },
  { label: "Do nothing", value: "ignore" },
];

function readSettingValue(key: string, fallback: string): string {
  const { out } = runCli("sevyn settings get " + key);
  return parseField(out, key) ?? fallback;
}

function readToggleSettings(): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const t of [...ACCESSIBILITY_TOGGLES, ...PRIVACY_TOGGLES]) {
    out[t.key] = readSettingValue(t.key, "0") === "1";
  }
  return out;
}

function readAccent(): string {
  const { out } = runCli("sevyn settings get accent");
  return parseField(out, "accent") ?? "violet";
}

// Dock position (dock fix slice C): bottom / left / right, the
// `dockPosition` setting the shell's registry sync reads every
// 2 s. `sevyn shell dock-position` is the live verb (prints
// dockPosition=..., setting it live-switches the stock dock and
// relaunches a custom one); the settings key is the persisted
// mirror the shell falls back to on an older CLI. Read the verb
// first, then the setting; anything unknown reads as bottom.
const DOCK_POSITION_OPTIONS = [
  { label: "Bottom", value: "bottom" },
  { label: "Left", value: "left" },
  { label: "Right", value: "right" },
];

function readDockPositionSetting(): string {
  const { out } = runCli("sevyn shell dock-position");
  const fromVerb = parseField(out, "dockPosition");
  if (fromVerb === "bottom" || fromVerb === "left" || fromVerb === "right") {
    return fromVerb;
  }
  const setting = readSettingValue("dockPosition", "bottom");
  return setting === "left" || setting === "right" ? setting : "bottom";
}

// Displays (HDMI P5): the compositor's display-status reply — the
// arrangement mode, the extend side, and every output's geometry,
// current mode, scale, and reported modes. Null when the
// compositor cannot be reached (the section degrades to
// "unavailable"). The reply is the bridge JSON, parsed here.
type DisplayModeInfo = {
  w: number;
  h: number;
  refresh: number;
  preferred: boolean;
};

type DisplayOutputInfo = {
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  primary: boolean;
  mode_w: number;
  mode_h: number;
  refresh: number;
  scale: number;
  modes: DisplayModeInfo[];
};

type DisplayStatus = {
  ok: boolean;
  mode: string;
  side?: string;
  outputs: DisplayOutputInfo[];
};

function readDisplayStatus(): DisplayStatus | null {
  const raw = Sevyn.getDisplayStatus();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as DisplayStatus;
    if (!parsed || parsed.ok !== true || !Array.isArray(parsed.outputs)) return null;
    return parsed;
  } catch {
    return null;
  }
}

// The remembered display prefs, persisted through `sevyn settings
// get/set` (backed by /data/settings.json). displayMode is
// "mirror" | "extend"; displaySide is "left" | "right";
// displayOutputs is a comma-separated list of NAME=WxH pairs
// ("SEVYN-2=1920x1080") — one pair per secondary output. The value
// carries no quotes or spaces: write_settings writes values
// unescaped, so a JSON object here would corrupt the file.
// The panel brightness percent, or null for no backlight /
// unreadable (gap unit 26). statusd owns the hardware and the 5%
// floor; this only reads its published value.
function readBrightness(): number | null {
  const { code, out } = runCli("sevyn brightness get");
  if (code !== 0) return null;
  const v = parseField(out, "brightness");
  if (v === null || v === "unknown") return null;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null;
}

function readDisplayModePref(): string {
  const { out } = runCli("sevyn settings get displayMode");
  return parseField(out, "displayMode") ?? "mirror";
}

function readDisplaySidePref(): string {
  const { out } = runCli("sevyn settings get displaySide");
  return parseField(out, "displaySide") ?? "right";
}

function readDisplayOutputsPref(): Record<string, string> {
  const { out } = runCli("sevyn settings get displayOutputs");
  const raw = parseField(out, "displayOutputs") ?? "";
  const map: Record<string, string> = {};
  if (!raw) return map;
  for (const pair of raw.split(",")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    map[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return map;
}

// Instant live-apply (S2): publish `settings.changed` after a
// successful settings write so the shell (re-reads on render,
// re-renders on status pushes) and apps (theme.useTheme) repaint
// immediately while Settings stays open. Value carries key +
// new value + nonce (statusd drops unchanged values); never a
// secret — only appearance/display keys use this.
function publishSettingChanged(key: string, value: string): void {
  try {
    if (typeof Sevyn.setStatus === "function") {
      Sevyn.setStatus("settings.changed", key + "=" + value + ":" + Date.now());
    }
  } catch {
    /* statusd unreachable: the write still persisted */
  }
}

function writeDisplayOutputsPref(map: Record<string, string>): boolean {
  const value = Object.keys(map)
    .sort()
    .map((k) => k + "=" + map[k])
    .join(",");
  // An empty map clears the pref: the value is the quoted empty
  // string (the CLI tokenizer keeps "" as an empty token).
  const { code } = runCli(
    "sevyn settings set displayOutputs " + (value === "" ? '""' : value),
  );
  if (code === 0) publishSettingChanged("displayOutputs", value);
  return code === 0;
}


// Typed actions (A3): the component registers its own UI
// functions here each render (setWallpaperStyleTo /
// setWallpaperColorTo / setDockPositionTo / forgetWifi /
// selectPane), so an agent invoke runs the exact code the
// Appearance and Wi-Fi panes run. Before mount, handlers fall
// back to the identical `sevyn` verbs those functions run.
// There is no image-file wallpaper in SevynOS today — the
// wallpaper is a style (+ solid colour), so set_wallpaper takes
// those, honestly, instead of pretending to set a photo.
interface SettingsAgentBridge {
  setWallpaper(style: string, color?: string): void;
  setDockPosition(position: string): void;
  forgetWifi(ssid: string): Promise<void>;
  openSection(section: string): void;
  section(): string;
}
let settingsAgentBridge: SettingsAgentBridge | null = null;

const SETTINGS_SECTIONS = [
  "about",
  "datetime",
  "channel",
  "code",
  "wifi",
  "relay",
  "ai",
  "agent",
  "activity",
  "appearance",
  "displays",
  "power",
  "sound",
  "notifications",
  "privacy",
  "accessibility",
];

declareActions({
  description: "Settings — wallpaper, dock position, Wi-Fi networks, and opening panes.",
  state: () => ({
    wallpaperStyle: readWallpaperStyle(),
    wallpaperColor: readWallpaperColor(),
    section: settingsAgentBridge !== null ? settingsAgentBridge.section() : null,
  }),
  actions: [
    action("set_wallpaper", {
      description: "Set the desktop wallpaper style",
      risk: "routine",
      params: {
        style: param.enum(
          ["default", "solid", "cosmic", "minimal", "macos", "macos-light", "frost", "glow"],
          { required: true, describe: "Wallpaper style" },
        ),
        color: param.string({
          maxLength: 7,
          pattern: "^#[0-9a-fA-F]{6}$",
          describe: "Solid colour as #rrggbb, for the solid style",
        }),
      },
      run: ({ style, color }) => {
        if (settingsAgentBridge !== null) {
          settingsAgentBridge.setWallpaper(
            String(style),
            typeof color === "string" && color !== "" ? color : undefined,
          );
        } else {
          const { code, out } = runCli("sevyn settings set wallpaperStyle " + String(style));
          if (code !== 0) {
            throw new ActionError("failed", out.trim() || "could not set the wallpaper");
          }
          publishSettingChanged("wallpaperStyle", String(style));
          if (typeof color === "string" && color !== "") {
            const c = runCli("sevyn settings set wallpaperColor " + color);
            if (c.code === 0) publishSettingChanged("wallpaperColor", color);
          }
        }
        return { wallpaperStyle: readWallpaperStyle() };
      },
    }),
    action("set_dock_position", {
      description: "Move the dock to the bottom, left or right edge",
      risk: "routine",
      params: {
        position: param.enum(["bottom", "left", "right"], {
          required: true,
          describe: "Dock edge",
        }),
      },
      run: ({ position }) => {
        if (settingsAgentBridge !== null) {
          settingsAgentBridge.setDockPosition(String(position));
        } else {
          const persisted = runCli("sevyn settings set dockPosition " + String(position));
          if (persisted.code === 0) publishSettingChanged("dockPosition", String(position));
          const live = runCli("sevyn shell dock-position " + String(position));
          if (persisted.code !== 0 && live.code !== 0) {
            throw new ActionError("failed", "could not set the dock position");
          }
        }
        return { dockPosition: String(position) };
      },
    }),
    action("forget_wifi_network", {
      description: "Forget a saved Wi-Fi network",
      risk: "sensitive",
      params: {
        ssid: param.string({ required: true, maxLength: 64, describe: "Network name to forget" }),
      },
      run: async ({ ssid }) => {
        if (settingsAgentBridge !== null) {
          await settingsAgentBridge.forgetWifi(String(ssid));
        } else {
          const { code, out } = await runCliAsync(
            "sevyn net wifi forget " + q(String(ssid)),
          );
          if (code !== 0) {
            throw new ActionError(
              "failed",
              out.trim() || "could not forget " + String(ssid),
            );
          }
        }
        return { forgot: String(ssid) };
      },
    }),
    action("open_section", {
      description: "Open a Settings section",
      risk: "routine",
      foreground: true,
      params: {
        section: param.enum(SETTINGS_SECTIONS, {
          required: true,
          describe: "Settings section to open",
        }),
      },
      run: ({ section }) => {
        if (settingsAgentBridge !== null) {
          settingsAgentBridge.openSection(String(section));
        } else if (typeof Sevyn.setStatus === "function") {
          // The launcher deep-link: Settings validates and selects
          // the pane when it mounts.
          Sevyn.setStatus("settings.section", String(section));
        } else {
          throw new ActionError("not_ready", "Settings is not open.");
        }
        return { section: String(section) };
      },
    }),
  ],
});

function readChannel(): string {
  const { out } = runCli("sevyn update status");
  return parseField(out, "channel") ?? "unknown";
}

// Software Update pane (2026-12-11): the full update state from the
// same `sevyn update status` line readChannel reads one field of.
// Parsing + state derivation live in update-ui.ts (pure, unit-tested;
// synced copy of ../update-ui.ts); this file owns the CLI verbs
// (check / apply / cancel / restart — the daemon contract from PR
// #519) and the render. Nothing here downloads on its own: opening
// the pane checks the signed feed (manifest only), and the ~665 MB
// download starts only from the Download and Install button.
function readUpdateStatus(): UpdateStatus {
  const { out } = runCli("sevyn update status");
  return parseUpdateStatus(out);
}

// "Updated to <version>" shows once after a restart into a new
// version: the last version this pane saw, in a marker file under
// /data/.sevyn/ (the notifications-store precedent — never on the
// Desktop, where a file would render as an icon). First ever read
// records silently; a changed version shows the card once and
// re-records. Best-effort: a failed read/write just skips the card.
// q() is defined below (function declaration, hoisted).
const UPDATE_SEEN_FILE = "/data/.sevyn/update-seen-version";
function readUpdateSeen(): string {
  const { code, out } = runCli("sevyn files cat " + UPDATE_SEEN_FILE);
  return code === 0 ? out.trim() : "";
}
function writeUpdateSeen(version: string): void {
  runCli("sevyn files mkdir /data/.sevyn");
  runCli("sevyn files write " + UPDATE_SEEN_FILE + " " + q(version));
}

// Passcode (P4): the lock screen's gate. `sevyn lock status`
// prints only `passcode:` + `locked:` — no secret material in the
// output — so the pane can read it on mount like every other
// reader here. "unknown" when the read itself fails (the harness
// stub answers nothing for unhandled commands); the pane renders
// the set form anyway and says the state could not be read.
type PasscodeState = "set" | "unset" | "corrupt" | "unknown";
function readPasscodeStatus(): PasscodeState {
  const { code, out } = runCli("sevyn lock status");
  if (code !== 0) return "unknown";
  switch (parseField(out, "passcode")) {
    case "yes":
      return "set";
    case "no":
      return "unset";
    case "corrupt":
      return "corrupt";
    default:
      return "unknown";
  }
}

function readAi(): { selected: string; backends: string[]; godMode: boolean } {
  const { out } = runCli("sevyn ai list");
  const selected = parseField(out, "selected") ?? "unknown";
  const backends = parseField(out, "backends");
  // P2: god mode is live state, read from the daemon's STATUS (the
  // e2e handler does not cover `ai status`, so it returns "0\n"
  // there and godMode reads false — god mode is off in the harness).
  const status = runCli("sevyn ai status");
  const godMode = parseField(status.out, "god_mode") === "on";
  return { selected, backends: backends ? backends.split(",") : [], godMode };
}

// P9f: the built-in provider backends — their display names, the
// short id `sevyn ai key --backend` takes, and where their key
// comes from. The picker itself lists whatever backends are
// installed (ai.backends, read above); this map only covers the
// key entries, so a third-party backend shows in the picker with
// no key field here — it reads its own key file, and Settings
// cannot know its path. The picker label falls back to the raw id
// for a backend with no entry.
const PROVIDER_KEY_INFO: Record<string, { label: string; short: string; hint: string }> =
  {
    "muse-ai": {
      label: "Muse",
      short: "muse",
      hint: "Muse API key — the muse-ai backend needs a Model API key (dev.meta.ai). It is stored on this device only.",
    },
    "openai-ai": {
      label: "ChatGPT",
      short: "openai",
      hint: "ChatGPT API key — the openai-ai backend needs an OpenAI API key (platform.openai.com). It is stored on this device only.",
    },
    "gemini-ai": {
      label: "Gemini",
      short: "gemini",
      hint: "Gemini API key — the gemini-ai backend needs a Google AI Studio API key (aistudio.google.com). It is stored on this device only.",
    },
  };

function providerLabel(id: string): string {
  return PROVIDER_KEY_INFO[id]?.label ?? id;
}

function providerShort(id: string): string {
  return PROVIDER_KEY_INFO[id]?.short ?? id.replace(/-ai$/, "");
}

type RelayState = {
  status: string;
  relay: boolean;
  tailnet: string;
  hostname: string;
  loginServer: string;
  authUrl: string;
};

// Relay 1b: the tailnet join state, read from `sevyn tailscale
// status`. `status` is the daemon's live state (parseField would
// only take the first word of "not logged in", so the line is
// matched whole). `relay` is the R6 marker (the user joined and
// wants to stay joined); `tailnet` is the 100.x address when the
// daemon is running and joined; `loginServer` comes from the
// marker (prefills the join form on a re-join); `authUrl` is the
// pending interactive-login URL, while a Terminal-initiated `up`
// waits for approval. The e2e handler does not cover `tailscale
// status`, so it returns "0\n" there and the relay reads off.
function readRelay(): RelayState {
  const { code, out } = runCli("sevyn tailscale status");
  const off: RelayState = {
    status: "unknown",
    relay: false,
    tailnet: "",
    hostname: "",
    loginServer: "",
    authUrl: "",
  };
  if (code !== 0) return off;
  let status = "unknown";
  if (out.includes("status: running")) status = "running";
  else if (out.includes("status: not logged in")) status = "not logged in";
  else if (out.includes("status: stopped")) status = "stopped";
  return {
    status,
    relay: parseField(out, "relay") === "enabled",
    tailnet: parseField(out, "tailnet") ?? "",
    hostname: parseField(out, "hostname") ?? "",
    loginServer: parseField(out, "login_server") ?? "",
    authUrl: parseField(out, "auth_url") ?? "",
  };
}

/* The last few audit log entries (P2, §2.5). Only real audit lines
 * are shown: a timestamped entry, or the CLI's own "No AI activity
 * yet." — anything else (e.g. the harness's empty "0") is not an
 * audit line and is dropped. */
function readAudit(): string[] {
  const { out } = runCli("sevyn ai audit 5");
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter(
      (l) =>
        l !== "" &&
        ((l.startsWith("20") && l.includes(" -> ")) || l === "No AI activity yet."),
    );
}

type AgentState = {
  enabled: boolean;
  paired: string;
  pendingPeer: string;
  pendingCode: string;
  session: string;
  // Screen observation (relay frames, R8/S2): live while the
  // paired agent is receiving still frames. `since` is the session
  // start (ISO) and `frames` the delivered count, from the
  // `screen:` line of `sevyn ai relay status` (the agent writes
  // the state file on the first frame of a session).
  screenLive: boolean;
  screenSince: string;
  screenFrames: string;
};

// Relay agent (Phase 2): the cloud-agent listener, read from
// `sevyn ai relay status` — one line per fact, `relay: ...` style
// like `tailscale status` (INTERFACES.md §CLI). The CLI's exact
// lines (sevyn.c, cmd_ai_relay status branch): `relay agent:
// enabled|disabled`, `agent: running (pid N)|not running`,
// `fingerprint: <full>`, `paired: <fp16>|unpaired`,
// `pairing: pending <fp16> code <code>` (only while a pairing is
// pending), `screen: live since <iso> frames=<n>|off` (frames
// flowing — the agent writes the state file on the first frame of
// a session), `daemon relay: on|idle|off|unknown` (or
// `daemon: unreachable`). `paired` is the pinned peer fingerprint,
// or "unpaired"; `session` is the daemon's live state (on/idle/off).
// parseField is unanchored (cli.ts), so "relay agent:" also matches
// a bare "agent" key — the reads below use the full field names so
// they do not depend on that accident. A stub that returns "0\n"
// reads as disabled/unpaired, like the tailnet relay does in the
// harness.
function readAgent(): AgentState {
  const { code, out } = runCli("sevyn ai relay status");
  const off: AgentState = {
    enabled: false,
    paired: "",
    pendingPeer: "",
    pendingCode: "",
    session: "",
    screenLive: false,
    screenSince: "",
    screenFrames: "",
  };
  if (code !== 0) return off;
  const enabled =
    parseField(out, "relay agent") === "enabled" ||
    parseField(out, "agent") === "enabled" ||
    parseField(out, "agent") === "on";
  const pairedField =
    parseField(out, "paired") ?? parseField(out, "peer_fingerprint") ?? "";
  const paired = pairedField === "unpaired" || pairedField === "none" ? "" : pairedField;
  const sessionField =
    parseField(out, "session") ?? parseField(out, "daemon relay") ?? "";
  const session =
    sessionField === "on" || sessionField === "idle" || sessionField === "off"
      ? sessionField
      : "";
  // The pending pairing rides one line: `pairing: pending <fp16>
  // code <code>`. parseField cannot split it (it returns the first
  // token only), so match the whole line.
  const pairingLine = out.match(/pairing:\s*pending\s+(\S+)\s+code\s+(\S+)/);
  // The screen state rides one line too: `screen: live since
  // <iso> frames=<n>` (or `screen: off`).
  const screenLine = out.match(/screen:\s*live since\s+(\S+)\s+frames=(\d+)/);
  return {
    enabled,
    paired,
    pendingPeer: pairingLine ? pairingLine[1] : "",
    pendingCode: pairingLine ? pairingLine[2] : "",
    session,
    screenLive: screenLine !== null,
    screenSince: screenLine ? screenLine[1] : "",
    screenFrames: screenLine ? screenLine[2] : "",
  };
}

type WifiState = {
  available: boolean;
  state: string;
  ssid: string;
  address: string;
  captive: WifiCaptiveState;
  portal: string | null;
};

function readWifi(): WifiState {
  const { code, out } = runCli("sevyn net wifi status");
  if (code !== 0)
    return {
      available: false,
      state: "",
      ssid: "",
      address: "",
      captive: "unknown",
      portal: null,
    };
  const verdict = parseWifiCaptive(out);
  return {
    available: true,
    state: parseField(out, "state") ?? "unknown",
    ssid: parseField(out, "ssid") ?? "none",
    address: parseField(out, "address") ?? "none",
    captive: verdict.captive,
    portal: verdict.portal,
  };
}

// Broadcom Wi-Fi assistant: BCM4331 (2012 MacBook Pro, firmware
// download, 2.4 GHz only) and BCM4360 (2013-2017 MacBook Air,
// driver built on-device from Broadcom's download, dual-band).
// Neither can be bundled; both install on-device with consent.
type WifiFirmwareState = {
  needsDownload: boolean;
  chip: string;
  persistent: boolean;
};
function readWifiFirmwareState(): WifiFirmwareState {
  const { code, out } = runCli("sevyn net wifi firmware status");
  const field = (name: string) =>
    out.match(new RegExp(name + "=([^\\s]+)"))?.[1] ?? "";
  return {
    needsDownload: code === 0 && out.includes("needs_download=yes"),
    chip: field("chip"),
    persistent: !out.includes("persistent=no"),
  };
}

type WifiNetwork = {
  ssid: string;
  signal: number;
  secured: boolean;
  saved: boolean;
  akm: string;
};

type BluetoothState = {
  available: boolean;
  power: boolean;
  name: string;
  connected: number;
};

function readBluetooth(): BluetoothState {
  const { code, out } = runCli("sevyn bt status");
  if (code !== 0) return { available: false, power: false, name: "", connected: 0 };
  return {
    available: true,
    power: parseField(out, "power") === "on",
    name: parseField(out, "name") ?? "SevynOS",
    connected: parseInt(parseField(out, "connected") ?? "0", 10) || 0,
  };
}

type BluetoothDevice = {
  addr: string;
  name: string;
  paired: boolean;
  connected: boolean;
  // BlueZ Icon (input-gaming = controller, input-keyboard, …)
  // and battery percent, when the CLI emits them. `sevyn bt list`
  // does not yet (sevyn.c prints addr/paired/connected/name only),
  // so both are optional: the row types controllers by name —
  // labeled "by name" — until `icon=` lands (see ./gamepad.ts).
  icon?: string;
  battery?: number | null;
};

// `sevyn bt list|scan` device lines:
// device AA:BB:CC:DD:EE:FF paired=yes connected=no name=<rest>
// Optional icon=<bluez-icon> / battery=<percent> fields may sit
// between connected= and name= when the CLI grows them.
function parseBluetoothDevices(out: string): BluetoothDevice[] {
  const found: BluetoothDevice[] = [];
  for (const line of out.split("\n")) {
    const m = line.match(
      /^device ([0-9A-Fa-f:]{17}) paired=(yes|no) connected=(yes|no)(?:\s+(.*?))?\s+name=(.*)$/,
    );
    if (m) {
      const extra = m[4] ?? "";
      const batteryRaw = extra.match(/(?:^|\s)battery=([0-9]+(?:\.[0-9]+)?)/)?.[1];
      found.push({
        addr: m[1],
        paired: m[2] === "yes",
        connected: m[3] === "yes",
        name: m[5] || m[1],
        icon: extra.match(/(?:^|\s)icon=([^\s]+)/)?.[1],
        battery:
          batteryRaw === undefined
            ? undefined
            : normalizeBattery(parseFloat(batteryRaw)),
      });
    }
  }
  return found;
}

type TimeState = {
  available: boolean;
  now: string;
  lastSync: string;
  offsetMs: string;
  source: string;
  timezone: string;
  rtc: string;
};

function readTime(): TimeState {
  const unavailable: TimeState = {
    available: false,
    now: "",
    lastSync: "",
    offsetMs: "",
    source: "",
    timezone: "",
    rtc: "",
  };
  const { code, out } = runCli("sevyn time status");
  if (code !== 0) return unavailable;
  return {
    available: true,
    now: parseField(out, "now") ?? "",
    lastSync: parseField(out, "last_sync") ?? "never",
    offsetMs: parseField(out, "offset_ms") ?? "",
    source: parseField(out, "source") ?? "",
    timezone: parseField(out, "timezone") ?? "",
    rtc: parseField(out, "rtc") ?? "",
  };
}

// Double-quote one CLI argument (the host's tokenizer strips the
// quotes and unescapes \" / \\, so SSIDs and passwords with spaces
// pass through intact).
function q(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

// Hand-rolled query parsing for the Sevyn ID sign-in flow (the
// sevyn-id-flow.ts pattern): decodeURIComponent only, never
// `new URL` / URLSearchParams — Hermes here does not guarantee
// them, and the authorize/callback URLs are fixed-shape.
function parseQueryParams(query: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of query.split("&")) {
    if (!pair) continue;
    const eq = pair.indexOf("=");
    const rawKey = eq < 0 ? pair : pair.slice(0, eq);
    const rawVal = eq < 0 ? "" : pair.slice(eq + 1);
    try {
      out[decodeURIComponent(rawKey)] = decodeURIComponent(
        rawVal.replace(/\+/g, " "),
      );
    } catch {
      out[rawKey] = rawVal;
    }
  }
  return out;
}

function queryParamsOf(url: string): Record<string, string> {
  const hash = url.indexOf("#");
  const noHash = hash < 0 ? url : url.slice(0, hash);
  const mark = noHash.indexOf("?");
  return mark < 0 ? {} : parseQueryParams(noHash.slice(mark + 1));
}

// The connect failure line to show: the CLI may print a
// "note: ... retrying once ..." line before the final verdict
// (Jamaica M3 stall, 2026-12-15 — showing the first line hid why
// the retry also failed). Prefer the LAST "error:" line; exit
// 124 (host deadline kill) is an honest timeout; else the last
// non-note line, else the fallback. A "note:" is never the
// verdict. (wifi-menu.ts twin.)
function wifiConnectError(
  out: string,
  fallback: string,
  code?: number,
): string {
  const lines = out
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith("error:")) return lines[i];
  }
  // Exit 124 = the host exec deadline SIGKILLed the CLI
  // (Jamaica ladder hang, 2026-12-16: output held only the
  // step-2 retry note, which the UI then showed as the final
  // message, looking like a hang forever). A note: is never
  // the verdict.
  if (code === 124)
    return "error: connect timed out — the attempt was cut short before it finished; try again";
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith("note:")) return lines[i];
  }
  return fallback;
}

// Hidden SSIDs arrive from wpa_cli as literal \x00 escapes;
// the CLI scan normalizes them, this is the UI-side guard so a
// raw escape row can never render (GF65 scan list, 2026-12-16).
function wifiDisplaySsid(ssid: string): string {
  const stripped = ssid.replace(/\\x[0-9a-fA-F]{2}/g, "").trim();
  return stripped.length > 0 ? ssid : "Hidden network";
}

// About This SevynOS (port of v2/shell/src/about.ts — the same
// parsers, read through runCli instead of Sevyn.exec). Every field
// comes from the machine's ACTUAL data, read when the About pane
// is first picked — never from a hardcoded spec. A field that
// cannot be read is "Unknown" — never blank, never guessed.
const ABOUT_UNKNOWN = "Unknown";

type AboutInfo = {
  deviceName: string;
  deviceDescription: string | null;
  processor: string;
  graphics: string;
  memory: string;
  startupDisk: string;
  serial: string;
  osVersion: string;
};

// One `sevyn files cat` read: the file body, or null when the call
// fails or the file is empty.
function readExecFile(path: string): string | null {
  const { code, out } = runCli("sevyn files cat " + path);
  if (code !== 0) return null;
  const body = out.trim();
  return body === "" ? null : body;
}

// DMI placeholder strings: the firmware's "no value" markers.
// Any of these (or an empty read) means the field is unknown.
const DMI_PLACEHOLDERS = new Set([
  "To be filled by O.E.M.",
  "Default string",
  "Not Applicable",
  "Not Specified",
  "None",
  "Unknown",
  "O.E.M.",
]);

function parseDmi(text: string | null): string | null {
  if (text === null) return null;
  const value = text.trim();
  if (value === "" || DMI_PLACEHOLDERS.has(value)) return null;
  return value;
}

// /proc/cpuinfo: the first "model name" line's value.
function parseCpuModel(cpuinfo: string | null): string {
  if (cpuinfo === null) return ABOUT_UNKNOWN;
  for (const line of cpuinfo.split("\n")) {
    const m = line.match(/^model name\s*:\s*(.+?)\s*$/);
    if (m) return m[1];
  }
  return ABOUT_UNKNOWN;
}

// /proc/meminfo: "MemTotal:  16384000 kB" -> "16 GB" (whole GB,
// the way macOS shows memory — no false precision).
function parseMemTotal(meminfo: string | null): string {
  if (meminfo === null) return ABOUT_UNKNOWN;
  const m = meminfo.match(/^MemTotal:\s*(\d+)\s*kB/m);
  if (!m) return ABOUT_UNKNOWN;
  const gb = Math.round(parseInt(m[1], 10) / 1024 / 1024);
  return gb + " GB";
}

// PCI vendor ids the OS runs on (from pci.ids, the same table
// lspci uses — the id is hardware data, the name is its lookup).
const PCI_VENDORS: { [id: string]: string } = {
  "0x8086": "Intel",
  "0x10de": "NVIDIA",
  "0x1002": "AMD",
};

// The DRM render device: vendor name + hex device id. A device
// whose id is not in the table still shows honestly ("Graphics
// (1234:5678)") — the id is real data, not a guess.
function parseGraphics(vendor: string | null, device: string | null): string {
  if (vendor === null) return ABOUT_UNKNOWN;
  const v = vendor.trim().toLowerCase();
  const name = PCI_VENDORS[v];
  const vendorHex = v.replace(/^0x/, "").toUpperCase();
  if (device === null) {
    return name !== undefined ? name + " Graphics" : "Graphics (" + vendorHex + ")";
  }
  const deviceHex = device.trim().toLowerCase().replace(/^0x/, "").toUpperCase();
  if (name !== undefined) return name + " Graphics (" + vendorHex + ":" + deviceHex + ")";
  return "Graphics (" + vendorHex + ":" + deviceHex + ")";
}

// `sevyn files volumes`: one "mount\tlabel\tremovable\tsize\tavail"
// line per volume. The startup disk is the row mounted at / — its
// label when it has one, else the mount point — plus its size.
function parseStartupDisk(volumes: string | null): string {
  if (volumes === null) return ABOUT_UNKNOWN;
  for (const line of volumes.split("\n")) {
    const fields = line.split("\t");
    if (fields.length < 5 || fields[0] !== "/") continue;
    const label = fields[1].trim();
    const size = parseInt(fields[3], 10);
    const name = label === "" ? "/" : label;
    if (!Number.isFinite(size) || size <= 0) return name;
    return name + " (" + Math.round(size / 1e9) + " GB)";
  }
  return ABOUT_UNKNOWN;
}

// The os-version file's content, trimmed; null when unreadable.
function parseOsVersion(text: string | null): string {
  if (text === null) return ABOUT_UNKNOWN;
  const value = text.trim();
  return value === "" ? ABOUT_UNKNOWN : value;
}

// Read every About field from the live machine. Called once,
// when the About pane is first picked — never on render (each
// read forks the CLI; eight forks on pane open is cheap, eight
// per render is not).
function readAboutInfo(): AboutInfo {
  const name = parseDmi(readExecFile("/sys/class/dmi/id/product_name"));
  const version = parseDmi(readExecFile("/sys/class/dmi/id/product_version"));
  const serial = parseDmi(readExecFile("/sys/class/dmi/id/product_serial"));
  const volumes = runCli("sevyn files volumes");
  return {
    deviceName: name ?? ABOUT_UNKNOWN,
    deviceDescription: version,
    processor: parseCpuModel(readExecFile("/proc/cpuinfo")),
    graphics: parseGraphics(
      readExecFile("/sys/class/drm/card0/device/vendor"),
      readExecFile("/sys/class/drm/card0/device/device"),
    ),
    memory: parseMemTotal(readExecFile("/proc/meminfo")),
    startupDisk: parseStartupDisk(
      volumes.code === 0 && volumes.out.trim() !== "" ? volumes.out : null,
    ),
    serial: serial ?? ABOUT_UNKNOWN,
    osVersion: parseOsVersion(readExecFile("/usr/share/sevyn/os-version")),
  };
}

// Wi-Fi signal: the CLI reports dBm (negative); the rows show
// 4-bar indicators instead. Thresholds are the usual ones:
// -50 dBm or better is full strength, -80 dBm or worse is one
// bar, below that is no usable signal.
function signalBarsFor(signal: number): number {
  if (signal >= -50) return 4;
  if (signal >= -60) return 3;
  if (signal >= -70) return 2;
  if (signal >= -80) return 1;
  return 0;
}

// The sidebar navigation: one pane per row, grouped macOS-style.
// The label is both the nav row text and the pane title.
type PaneId =
  | "about"
  | "datetime"
  | "channel"
  | "code"
  | "wifi"
  | "bluetooth"
  | "relay"
  | "ai"
  | "agent"
  | "activity"
  | "appearance"
  | "displays"
  | "power"
  | "sound"
  | "notifications"
  | "privacy"
  | "accounts"
  | "storage"
  | "accessibility"
  | "language"
  | "keyboard"
  | "controllers";

type NavItem = {
  id: PaneId;
  label: string;
  // The mockup tile gradient (145deg, first stop -> second stop).
  tile: [string, string];
  // Legacy glyph/symbol names, mapped to vector icons below.
  glyph?: string;
  symbol?: string;
};

const NAV_GROUPS: { title: string; items: NavItem[] }[] = [
  {
    title: "General",
    items: [
      {
        id: "about",
        label: "About This SevynOS",
        tile: ["#a8b2c1", "#6e7a8c"],
        glyph: "i",
      },
      {
        id: "datetime",
        label: "Date & Time",
        tile: ["#3a3a44", "#17171e"],
        symbol: "clock",
      },
      {
        // Pane id stays "channel" (the settings.section deep-link
        // and the launcher target key on it); the label is
        // Software Update since the pane grew
        // check/download/install/restart (2026-12-11). The
        // channel picker lives inside it.
        id: "channel",
        label: "Software Update",
        tile: ["#5b8cff", "#2f5fe0"],
        glyph: "\u21bb",
      },
      { id: "code", label: "Sevyn Code", tile: ["#4a6cf7", "#2743c4"], glyph: "</>" },
      {
        id: "language",
        label: "Language & Region",
        tile: ["#38bdf8", "#0369a1"],
        glyph: "A",
      },
    ],
  },
  {
    title: "Network & Internet",
    items: [
      { id: "wifi", label: "Wi-Fi", tile: ["#2fb9ff", "#0a6cff"], symbol: "wifi" },
      {
        id: "bluetooth",
        label: "Bluetooth",
        tile: ["#3b82f6", "#1d4ed8"],
        glyph: "\u16d2",
      },
      { id: "relay", label: "AI Relay", tile: ["#2dd4bf", "#0d9488"], glyph: "\u25ce" },
    ],
  },
  {
    title: "AI & Automations",
    items: [
      { id: "ai", label: "AI Assistant", tile: ["#c084fc", "#7c3aed"], glyph: "\u2726" },
      { id: "agent", label: "Relay Agent", tile: ["#f0abfc", "#a21caf"] },
      {
        id: "activity",
        label: "AI Activity",
        tile: ["#fda4af", "#e11d48"],
        glyph: "\u2261",
      },
    ],
  },
  {
    title: "Appearance & Display",
    items: [
      {
        id: "appearance",
        label: "Appearance",
        tile: ["#f9a8d4", "#db2777"],
        glyph: "\u25d0",
      },
      { id: "displays", label: "Displays", tile: ["#67e8f9", "#0891b2"] },
    ],
  },
  {
    title: "System & Hardware",
    items: [
      { id: "power", label: "Power", tile: ["#fde047", "#eab308"], symbol: "bolt" },
      { id: "sound", label: "Sound", tile: ["#fca5a5", "#dc2626"], symbol: "volume" },
      {
        id: "notifications",
        label: "Notifications",
        tile: ["#fdba74", "#ea580c"],
        symbol: "bell",
      },
      { id: "privacy", label: "Privacy & Security", tile: ["#93c5fd", "#2563eb"] },
      { id: "accounts", label: "Accounts", tile: ["#a5b4fc", "#4f46e5"], glyph: "@" },
      { id: "storage", label: "Storage", tile: ["#d6d3d1", "#78716c"], glyph: "▤" },
      { id: "accessibility", label: "Accessibility", tile: ["#6ee7b7", "#059669"] },
      {
        id: "keyboard",
        label: "Keyboard",
        tile: ["#94a3b8", "#475569"],
        glyph: "\u2328",
      },
      {
        id: "controllers",
        label: "Controllers",
        tile: ["#818cf8", "#4f46e5"],
      },
    ],
  },
];

// Sidebar tile icons (@expo/vector-icons): the staged symbol
// names map to Ionicons; the old text glyphs / drawn tiles map
// by pane id. White on the coloured tile, 16px (the old symbol
// PNG size). MCI only where Ionicons has no glyph (robot,
// keyboard).
const SYMBOL_ICONS: Record<string, string> = {
  clock: "time-outline",
  wifi: "wifi",
  bolt: "flash",
  volume: "volume-high",
  bell: "notifications",
};
const PANE_ICONS: Record<string, { name: string; mci?: boolean }> = {
  about: { name: "information" },
  channel: { name: "refresh" },
  code: { name: "code-slash" },
  language: { name: "language-outline" },
  bluetooth: { name: "bluetooth" },
  relay: { name: "locate-outline" },
  ai: { name: "sparkles" },
  agent: { name: "robot-outline", mci: true },
  activity: { name: "list-outline" },
  appearance: { name: "contrast-outline" },
  displays: { name: "desktop-outline" },
  privacy: { name: "lock-closed" },
  accounts: { name: "at" },
  storage: { name: "server-outline" },
  accessibility: { name: "accessibility" },
  keyboard: { name: "keyboard-outline", mci: true },
  controllers: { name: "game-controller" },
};

// The mockup palette (sevynos-settings-rn-mockup CSS variables),
// both modes. The window fill is the mockup's solid fallback
// (--win-solid): a Fabric window surface is opaque, so the glass
// translucency is carried by the sidebar/card/field alphas over
// that solid, exactly as the mockup's no-glass mode stacks them.
interface Palette {
  text: string;
  text2: string;
  text3: string;
  win: string;
  sidebar: string;
  card: string;
  cardHover: string;
  sep: string;
  field: string;
  fieldBorder: string;
  seg: string;
  segOn: string;
  switchOff: string;
  toast: string;
}

const PALETTES: Record<"light" | "dark", Palette> = {
  dark: {
    text: "#f5f5f7",
    text2: "rgba(235,235,245,0.62)",
    text3: "rgba(235,235,245,0.38)",
    win: "#23232f",
    sidebar: "rgba(255,255,255,0.045)",
    card: "rgba(255,255,255,0.055)",
    cardHover: "rgba(255,255,255,0.085)",
    sep: "rgba(255,255,255,0.09)",
    field: "rgba(0,0,0,0.28)",
    fieldBorder: "rgba(255,255,255,0.12)",
    seg: "rgba(255,255,255,0.08)",
    segOn: "rgba(255,255,255,0.20)",
    switchOff: "rgba(255,255,255,0.22)",
    toast: "rgba(38,38,52,0.92)",
  },
  light: {
    text: "#1d1d1f",
    text2: "rgba(60,60,67,0.68)",
    text3: "rgba(60,60,67,0.42)",
    win: "#f2f2f7",
    sidebar: "rgba(255,255,255,0.38)",
    card: "rgba(255,255,255,0.62)",
    cardHover: "rgba(255,255,255,0.85)",
    sep: "rgba(0,0,0,0.09)",
    field: "rgba(255,255,255,0.78)",
    fieldBorder: "rgba(0,0,0,0.13)",
    seg: "rgba(0,0,0,0.07)",
    segOn: "#ffffff",
    switchOff: "rgba(0,0,0,0.18)",
    toast: "rgba(255,255,255,0.94)",
  },
};

// The mockup accent. The user's accent setting still drives the
// UI accent; violet (the default) is the mockup's #8b5cf6 rather
// than the token violet, so the default window matches the
// mockup exactly.
const MOCKUP_ACCENT = "#8b5cf6";

/** The host status snapshot (the Messages useOpenRoomId pattern):
 * the `settings.section` deep-link key, the daemon's
 * `update.available` / `update.phase` keys (#519) and
 * `notifications.focus` (gap unit 28) all read through it. One
 * hook, because the host has a single onStatus handler — a second
 * registration would replace the first. */
function useStatusSnapshot(): { [key: string]: string } {
  const [snapshot, setSnapshot] = React.useState<{ [key: string]: string }>(() => {
    try {
      return typeof Sevyn.getStatus === "function" ? Sevyn.getStatus() : {};
    } catch {
      return {};
    }
  });
  React.useEffect(() => {
    if (typeof Sevyn.onStatus !== "function") return undefined;
    Sevyn.onStatus(() => {
      try {
        setSnapshot(Sevyn.getStatus());
      } catch {
        /* keep the last snapshot */
      }
    });
    return undefined;
  }, []);
  return snapshot;
}

export function Settings(): React.ReactElement {
  // Lazy initializers: the reads run once, synchronously, on mount
  // (this renderer is sync; there is no effect flush to wait for).
  const [channel, setChannel] = React.useState<string>(() => readChannel());
  // Software Update pane state. `update` is the daemon's status
  // line, re-read on pane open, on the update.* status keys, and
  // on a 1 s poll while a check/apply is in flight. The rest is
  // pane-local: a Settings-triggered check, its failure (offline
  // card), the Later dismissals, the stall Keep Waiting ack, and
  // the one-time "Updated to" card.
  const [update, setUpdate] = React.useState<UpdateStatus>(() => readUpdateStatus());
  const [updateChecking, setUpdateChecking] = React.useState<boolean>(false);
  const [updateCheckFailed, setUpdateCheckFailed] = React.useState<boolean>(false);
  const [updateCheckDetail, setUpdateCheckDetail] = React.useState<string>("");
  const [updateLaterVersion, setUpdateLaterVersion] = React.useState<string>("");
  const [updateRestartLater, setUpdateRestartLater] = React.useState<boolean>(false);
  const [updateStallAckedAt, setUpdateStallAckedAt] = React.useState<number>(0);
  const [updateApplyStarted, setUpdateApplyStarted] = React.useState<boolean>(false);
  const [updatedTo, setUpdatedTo] = React.useState<string>("");
  const updateRetryRef = React.useRef<boolean>(false);
  const [ai, setAi] = React.useState<{
    selected: string;
    backends: string[];
    godMode: boolean;
  }>(() => readAi());
  // God mode (P2, D1): the two-step confirm. The toggle opens the
  // dialog; Confirm runs the enable. The dialog lists every power
  // in plain language — there is no one-tap enable.
  const [godConfirm, setGodConfirm] = React.useState<boolean>(false);
  // Relay (1b, R1-R6): the tailnet join. The login server is
  // prefilled from the marker when re-joining (it is empty on a
  // first join); the auth-key input is cleared after a join so the
  // single-use key does not sit in the field.
  const [relay, setRelay] = React.useState<RelayState>(() => readRelay());
  const [loginServer, setLoginServer] = React.useState<string>(relay.loginServer);
  const [relayKey, setRelayKey] = React.useState<string>("");
  const [relayConfirm, setRelayConfirm] = React.useState<boolean>(false);
  const [relayMessage, setRelayMessage] = React.useState<string>("");
  const [relayJoining, setRelayJoining] = React.useState<boolean>(false);
  // Relay agent (Phase 2): the cloud-agent listener. `agentConfirm`
  // is the two-step enable dialog; `revokeConfirm` the two-step
  // forget dialog; `pairingDismissed` holds the fingerprint of a
  // pending peer the user dismissed, so Dismiss hides the dialog
  // without clearing the pending pairing (a different peer re-opens
  // it). The pairing code is never logged.
  const [agent, setAgent] = React.useState<AgentState>(() => readAgent());
  const [agentConfirm, setAgentConfirm] = React.useState<boolean>(false);
  const [revokeConfirm, setRevokeConfirm] = React.useState<boolean>(false);
  const [pairingDismissed, setPairingDismissed] = React.useState<string>("");
  const [agentMessage, setAgentMessage] = React.useState<string>("");
  const [auditLines, setAuditLines] = React.useState<string[]>(() => readAudit());
  // API keys, one per provider backend (P9f): the key is typed
  // here, written to a temp file, and handed to
  // `sevyn ai key --backend <id> --file` (which unlinks the temp
  // file) — the key itself never appears in a log or on screen.
  // Only the built-in providers have an entry; a third-party
  // backend reads its own key file.
  const [providerKey, setProviderKey] = React.useState<Record<string, string>>({});
  const [providerKeyMessage, setProviderKeyMessage] = React.useState<
    Record<string, string>
  >({});
  const [codeInfo, setCodeInfo] = React.useState<string>(() =>
    runCli("sevyn code status").out.trim(),
  );
  const [message, setMessage] = React.useState<string>("");
  const [wifi, setWifi] = React.useState<WifiState>(() => readWifi());
  const [networks, setNetworks] = React.useState<WifiNetwork[]>([]);
  const [scanning, setScanning] = React.useState<boolean>(false);
  const [connecting, setConnecting] = React.useState<string>("");
  const [selected, setSelected] = React.useState<string>("");
  const [password, setPassword] = React.useState<string>("");
  const [wifiUsername, setWifiUsername] = React.useState<string>("");
  const [wifiEap, setWifiEap] = React.useState<"peap" | "ttls">("peap");
  const [wifiDomain, setWifiDomain] = React.useState<string>("");
  const [wifiCaCert, setWifiCaCert] = React.useState<string>("");
  const [captiveChecking, setCaptiveChecking] = React.useState<boolean>(false);
  const [wifiMessage, setWifiMessage] = React.useState<string>("");
  const [fwState, setFwState] = React.useState<WifiFirmwareState>(() =>
    readWifiFirmwareState(),
  );
  const [fwInstalling, setFwInstalling] = React.useState<boolean>(false);
  // Automatic scanning (wifi-autoscan.ts): the timer tick reads
  // refs, not state, so a tick armed renders ago never acts on a
  // stale connecting/selected/radio picture. The mirrors are
  // assigned on every render below the state they track.
  const wifiRef = React.useRef(wifi);
  wifiRef.current = wifi;
  const networksRef = React.useRef(networks);
  networksRef.current = networks;
  const wifiMessageRef = React.useRef(wifiMessage);
  wifiMessageRef.current = wifiMessage;
  const scanningRef = React.useRef(false);
  const connectingRef = React.useRef("");
  const selectedRef = React.useRef(selected);
  selectedRef.current = selected;
  const fwInstallingRef = React.useRef(fwInstalling);
  fwInstallingRef.current = fwInstalling;
  const scanWifiRef = React.useRef<(auto: boolean) => Promise<boolean>>(
    async () => false,
  );
  const [bluetooth, setBluetooth] = React.useState<BluetoothState>(() => readBluetooth());
  const [btDevices, setBtDevices] = React.useState<BluetoothDevice[]>([]);
  const [btScanning, setBtScanning] = React.useState<boolean>(false);
  const [btBusyAddr, setBtBusyAddr] = React.useState<string>("");
  const [btMessage, setBtMessage] = React.useState<string>("");
  // Controllers pane (gamepad.ts): the pad list, the pad under
  // test, and where the data came from. "unavailable" (no RN API
  // and the CLI verb failed — an older build) is worded apart
  // from "none" (support present, nothing connected).
  const [gamepads, setGamepads] = React.useState<GamepadState[]>([]);
  const [gamepadSource, setGamepadSource] = React.useState<
    "api" | "cli" | "none" | "unavailable"
  >("none");
  const [gamepadSelected, setGamepadSelected] = React.useState<number>(0);
  const [gamepadMessage, setGamepadMessage] = React.useState<string>("");
  const [gamepadRumbling, setGamepadRumbling] = React.useState<boolean>(false);
  const [powerMessage, setPowerMessage] = React.useState<string>("");
  // Suspend settings (2026-12-14): read on mount, re-read when the
  // Power pane opens (the Terminal may have changed them), written
  // the moment they change — instant-apply like every other pane.
  const [idleSuspendBattery, setIdleSuspendBattery] = React.useState<string>(() =>
    readSettingValue("idleSuspendBatteryMins", "15"),
  );
  const [idleSuspendAc, setIdleSuspendAc] = React.useState<string>(() =>
    readSettingValue("idleSuspendAcMins", "30"),
  );
  const [lidAction, setLidAction] = React.useState<string>(() =>
    readSettingValue("lidAction", "suspend"),
  );
  function refreshPowerSettings(): void {
    setIdleSuspendBattery(readSettingValue("idleSuspendBatteryMins", "15"));
    setIdleSuspendAc(readSettingValue("idleSuspendAcMins", "30"));
    setLidAction(readSettingValue("lidAction", "suspend"));
  }
  const [timeState, setTimeState] = React.useState<TimeState>(() => readTime());
  const [timezoneInput, setTimezoneInput] = React.useState<string>(timeState.timezone);
  const [syncing, setSyncing] = React.useState<boolean>(false);
  const [timeMessage, setTimeMessage] = React.useState<string>("");
  const [wallpaperStyle, setWallpaperStyle] = React.useState<string>(() =>
    readWallpaperStyle(),
  );
  const [wallpaperColor, setWallpaperColor] = React.useState<string>(() =>
    readWallpaperColor(),
  );
  const [wallpaperMessage, setWallpaperMessage] = React.useState<string>("");
  const [accent, setAccent] = React.useState<string>(() => readAccent());
  const [accentMessage, setAccentMessage] = React.useState<string>("");
  // Mode (P2 facelift foundation): Light / Dark, the same `mode`
  // setting the shell reads and the Control Center writes — the
  // Settings door onto the one appearance source of truth.
  const [themeMode, setThemeMode] = React.useState<string>(() => readThemeMode());
  const [modeMessage, setModeMessage] = React.useState<string>("");
  // Dock position (dock fix slice C): the Shell Components
  // section's Bottom/Left/Right picker.
  const [dockPosition, setDockPosition] = React.useState<string>(() =>
    readDockPositionSetting(),
  );
  const [dockPositionMessage, setDockPositionMessage] =
    React.useState<string>("");
  // The mockup palette, derived from the LIVE mode/accent state:
  // picking Light/Dark or an accent in Appearance repaints this
  // window the moment it changes (the shell-wide apply is S2).
  // `colors` keeps the reconciler pane code's field names, mapped
  // onto the mockup palette.
  const mode: "light" | "dark" = themeMode === "light" ? "light" : "dark";
  const palette = PALETTES[mode];
  const colors = {
    textPrimary: palette.text,
    textSecondary: palette.text2,
  };
  const resolvedAccent = resolveAccent(accent, mode);
  const accentFill =
    resolvedAccent.name === "violet" ? MOCKUP_ACCENT : resolvedAccent.fill;
  const onAccent = resolvedAccent.name === "violet" ? "#ffffff" : resolvedAccent.onFill;
  // Displays (HDMI P5): the live status from the compositor plus
  // the remembered prefs. The status is read once on mount; every
  // apply re-reads it, so the section always shows the mode in
  // effect. The prefs are the source of truth for what the shell
  // applies at startup (Settings owns the UI, the shell owns the
  // apply — see Shell.tsx).
  const [displayStatus, setDisplayStatus] = React.useState<DisplayStatus | null>(() =>
    readDisplayStatus(),
  );
  const [displayModePref, setDisplayModePref] = React.useState<string>(() =>
    readDisplayModePref(),
  );
  const [displaySidePref, setDisplaySidePref] = React.useState<string>(() =>
    readDisplaySidePref(),
  );
  const [displayOutputsPref, setDisplayOutputsPref] = React.useState<
    Record<string, string>
  >(() => readDisplayOutputsPref());
  const [displayMessage, setDisplayMessage] = React.useState<string>("");
  // Brightness (gap unit 26): the internal panel percent from
  // statusd (`sevyn brightness get`), or null when this hardware
  // has no backlight ("unknown" — QEMU). Read on mount; every
  // apply re-reads the applied value statusd replies with.
  const [brightness, setBrightness] = React.useState<number | null>(() =>
    readBrightness(),
  );

  // Redesign: the two-pane navigation. Wi-Fi is the default pane
  // (it comes first, and the mockup shows it selected). About is
  // read lazily on first pick (see selectPane), never on mount.
  const [pane, setPane] = React.useState<PaneId>("wifi");
  const [sessionRestore, setSessionRestore] = React.useState<boolean>(() =>
    readSessionRestore(),
  );
  // Accessibility/privacy toggles + language/region/keyboard
  // choices (2026-12-12): read on mount, re-read when their pane
  // opens (onboarding or Terminal may have changed them), written
  // the moment they flip — instant-apply, no Save button.
  const [toggleSettings, setToggleSettings] = React.useState<Record<string, boolean>>(
    () => readToggleSettings(),
  );
  const [language, setLanguage] = React.useState<string>(() =>
    readSettingValue("language", "en"),
  );
  const [region, setRegion] = React.useState<string>(() =>
    readSettingValue("region", "US"),
  );
  const [keyboardLayout, setKeyboardLayout] = React.useState<string>(() =>
    readSettingValue("keyboard", "us"),
  );
  function refreshChoiceSettings(): void {
    setToggleSettings(readToggleSettings());
    setLanguage(readSettingValue("language", "en"));
    setRegion(readSettingValue("region", "US"));
    setKeyboardLayout(readSettingValue("keyboard", "us"));
  }
  // Per-app permissions: apps whose manifest declares camera /
  // microphone / notifications / location, with the user's
  // revocation state from `sevyn perm` (/data/permissions.json;
  // host-enforced). The manifest declaration is the install-time
  // grant; these toggles revoke it (S4 for notifications/location).
  type AppPerm = { appId: string; appName: string; name: string; on: boolean };
  const [appPerms, setAppPerms] = React.useState<AppPerm[]>([]);
  function refreshAppPerms(): void {
    const out: AppPerm[] = [];
    try {
      for (const app of Sevyn.listApps() || []) {
        for (const name of ["camera", "microphone", "notifications", "location"]) {
          if (!(app.permissions || []).includes(name)) continue;
          const { out: line } = runCli("sevyn perm get " + app.id + " " + name);
          out.push({
            appId: app.id,
            appName: app.name,
            name,
            on: parseField(line, app.id + "." + name) !== "0",
          });
        }
      }
    } catch {
      /* listApps unavailable: pane shows no app rows */
    }
    setAppPerms(out);
  }
  function setAppPerm(perm: AppPerm, next: boolean): void {
    const { code } = runCli(
      "sevyn perm set " + perm.appId + " " + perm.name + " " + (next ? "1" : "0"),
    );
    if (code === 0) {
      setAppPerms((prev) =>
        prev.map((x) =>
          x.appId === perm.appId && x.name === perm.name ? { ...x, on: next } : x,
        ),
      );
      Sevyn.log(
        "SETTINGS perm " + perm.appId + "." + perm.name + "=" + (next ? "1" : "0"),
      );
    }
  }
  // Location service state (sevyn-locationd via `sevyn location
  // status` / `get --app settings`; Settings declares the
  // location permission so it can show the current fix here).
  // Status is read when the Privacy pane opens and on Refresh;
  // the fix itself is only fetched on demand (an IP lookup can
  // take seconds — async exec, never freeze the pane).
  type LocationStatus = {
    enabled?: boolean;
    source?: string;
    accuracy?: number;
    hasFix?: boolean;
    fixAgeMs?: number;
    gps?: { present?: boolean; device?: string; fix?: boolean; satellites?: number };
    manual?: boolean;
    watchers?: number;
    geofences?: number;
    daemon?: boolean;
  };
  type LocationFix = {
    latitude?: number;
    longitude?: number;
    accuracy?: number;
    source?: string;
    city?: string;
    region?: string;
    country?: string;
    stale?: boolean;
    error?: string;
  };
  const [locationStatus, setLocationStatus] =
    React.useState<LocationStatus | null>(null);
  const [locationFix, setLocationFix] = React.useState<LocationFix | null>(null);
  const [locationMessage, setLocationMessage] = React.useState<string>("");
  const [manualLat, setManualLat] = React.useState<string>("");
  const [manualLon, setManualLon] = React.useState<string>("");
  function refreshLocationStatus(): void {
    try {
      const { out } = runCli("sevyn location status");
      const parsed = JSON.parse(out.trim().split("\n").pop() || "{}");
      setLocationStatus(parsed);
    } catch {
      setLocationStatus({ enabled: false, source: "none", daemon: false });
    }
  }
  async function refreshLocationFix(): Promise<void> {
    setLocationMessage("Finding your location…");
    const { code, out } = await runCliAsync("sevyn location get --app settings");
    try {
      const parsed = JSON.parse(out.trim().split("\n").pop() || "{}");
      if (code === 0 && parsed.ok) {
        setLocationFix(parsed);
        setLocationMessage("");
      } else {
        setLocationFix(null);
        setLocationMessage(
          parsed.error || "Location unavailable right now. Nothing was fabricated.",
        );
      }
    } catch {
      setLocationFix(null);
      setLocationMessage("Location unavailable right now. Nothing was fabricated.");
    }
    refreshLocationStatus();
  }
  function applyManualLocation(): void {
    const lat = manualLat.trim();
    const lon = manualLon.trim();
    const latN = Number(lat);
    const lonN = Number(lon);
    if (
      !lat || !lon || Number.isNaN(latN) || Number.isNaN(lonN) ||
      latN < -90 || latN > 90 || lonN < -180 || lonN > 180
    ) {
      setLocationMessage("Enter a latitude between -90 and 90 and a longitude between -180 and 180.");
      return;
    }
    const { code, out } = runCli("sevyn location set-manual " + lat + " " + lon);
    if (code === 0) {
      setLocationMessage("Manual location set. Apps will use it when no GPS fix is available.");
      Sevyn.log("SETTINGS location manual set");
    } else {
      setLocationMessage(out.trim() || "Could not set the manual location.");
    }
    refreshLocationStatus();
  }
  function clearManualLocation(): void {
    const { code, out } = runCli("sevyn location clear-manual");
    if (code === 0) {
      setManualLat("");
      setManualLon("");
      setLocationMessage("Manual location cleared.");
      Sevyn.log("SETTINGS location manual cleared");
    } else {
      setLocationMessage(out.trim() || "Could not clear the manual location.");
    }
    refreshLocationStatus();
  }
  function setToggleSetting(key: string, next: boolean): void {
    const { code } = runCli("sevyn settings set " + key + " " + (next ? "1" : "0"));
    if (code === 0) {
      setToggleSettings((prev) => ({ ...prev, [key]: next }));
      Sevyn.log("SETTINGS " + key + "=" + (next ? "1" : "0"));
    }
  }
  function setChoiceSetting(
    key: string,
    value: string,
    apply: (v: string) => void,
  ): void {
    const { code } = runCli("sevyn settings set " + key + " " + value);
    if (code === 0) {
      apply(value);
      Sevyn.log("SETTINGS " + key + "=" + value);
    }
  }
  // Narrow windows (mockup <=640px): the sidebar becomes an
  // overlay opened from the content bar's back button.
  const [navOpen, setNavOpen] = React.useState<boolean>(false);
  const { width: windowWidth } = useWindowDimensions();
  // Launcher deep-link (gap unit 20): the shell sets the
  // `settings.section` status key to a pane id before launching
  // Settings — on mount (fresh launch) and while running (a
  // single-instance focus). Needs the `status.read` manifest
  // permission: without it getStatus() returns {} and no push
  // ever arrives. An unknown id is ignored and the key is left,
  // like Messages leaves an unloaded room. A known id selects
  // its pane and clears the key so it fires once.
  const statusSnapshot = useStatusSnapshot();
  const sectionId =
    typeof statusSnapshot["settings.section"] === "string" &&
    statusSnapshot["settings.section"]
      ? statusSnapshot["settings.section"]
      : null;
  const updateAvailableKey =
    typeof statusSnapshot["update.available"] === "string"
      ? statusSnapshot["update.available"]
      : null;
  const updatePhaseKey =
    typeof statusSnapshot["update.phase"] === "string"
      ? statusSnapshot["update.phase"]
      : null;
  // Focus (gap unit 28): the overlay owns the notification store
  // and publishes `notifications.focus`; Settings reads it live
  // and writes it as a command (the overlay adopts + persists).
  const focusOn = statusSnapshot["notifications.focus"] === "on";
  function toggleFocus(): void {
    const next = focusOn ? "off" : "on";
    try {
      if (typeof Sevyn.setStatus === "function")
        Sevyn.setStatus("notifications.focus", next);
    } catch {
      /* the toggle re-reads the snapshot; a failed write shows */
    }
    Sevyn.log("SETTINGS focus=" + next);
  }
  React.useEffect(() => {
    if (!sectionId) return;
    const valid = NAV_GROUPS.some((g) => g.items.some((it) => it.id === sectionId));
    if (!valid) return;
    selectPane(sectionId as PaneId);
    try {
      if (typeof Sevyn.setStatus === "function") Sevyn.setStatus("settings.section", "");
    } catch {
      /* the key clears on the next mount if the set fails */
    }
    // selectPane is stable for this component (defined below).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sectionId]);
  // Software Update: the daemon publishes update.available /
  // update.phase (#519) — a change while the pane is open re-reads
  // the full status line, so a background check finding a version
  // (or an apply started in Terminal) shows up without reopening
  // Settings. While a check/apply is in flight, poll the status
  // line once a second (self-rescheduling timeout).
  React.useEffect(() => {
    if (pane === "channel") refreshUpdate();
    // refreshUpdate is stable for this component (defined below).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [updateAvailableKey, updatePhaseKey]);
  React.useEffect(() => {
    if (pane !== "channel") return undefined;
    const local = {
      checking: updateChecking,
      checkFailed: updateCheckFailed,
      stallAckedAt: updateStallAckedAt,
    };
    if (!updateApplyStarted && !updateNeedsPoll(update, local)) return undefined;
    const timer = setTimeout(() => refreshUpdate(), 1000);
    return () => clearTimeout(timer);
    // refreshUpdate is stable for this component (defined below).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane, update, updateChecking, updateCheckFailed, updateApplyStarted]);
  // Automatic Wi-Fi scanning: while the Wi-Fi pane is on screen,
  // scan on entry and keep re-scanning (wifi-autoscan.ts cadence)
  // so a network that comes into range appears in the list with
  // no manual Scan tap — the button stays as an extra. The tick
  // re-reads the radio status first (cheap, and the only way an
  // off->on flip from the tray menu is noticed), then stays
  // silent and keeps the shown list when a connect is in flight
  // (this pane's or the supplicant's own retry — the CLI gate is
  // the backstop), while a password is being typed for a selected
  // network, or while firmware installs. A busy/deferred/failed
  // scan backs off; it never clears the list or overwrites a
  // message. Self-rescheduling setTimeout (no setInterval in
  // this runtime), unref'd where the runtime offers it so test
  // processes are not held open.
  React.useEffect(() => {
    if (pane !== "wifi") return undefined;
    let stopped = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (ms: number): void => {
      timer = setTimeout(() => void tick(), ms);
      if (typeof timer === "object" && timer !== null && "unref" in timer) {
        (timer as { unref: () => void }).unref();
      }
    };
    const tick = async (): Promise<void> => {
      if (stopped) return;
      const fresh = readWifi();
      if (
        fresh.available !== wifiRef.current.available ||
        fresh.state !== wifiRef.current.state ||
        fresh.ssid !== wifiRef.current.ssid ||
        fresh.address !== wifiRef.current.address ||
        fresh.captive !== wifiRef.current.captive ||
        fresh.portal !== wifiRef.current.portal
      ) {
        setWifi(fresh);
      }
      if (
        !fresh.available ||
        fresh.state === "off" ||
        connectingRef.current !== "" ||
        selectedRef.current !== "" ||
        fwInstallingRef.current ||
        wifiStateIsConnecting(fresh.state)
      ) {
        arm(WIFI_AUTOSCAN_INTERVAL_MS);
        return;
      }
      const ok = await scanWifiRef.current(true);
      if (stopped) return;
      failures = ok ? 0 : failures + 1;
      arm(wifiAutoscanDelayMs(failures));
    };
    arm(0);
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [pane]);
  const [navSearch, setNavSearch] = React.useState<string>("");
  const [about, setAbout] = React.useState<AboutInfo | null>(null);
  // Sound: the hardware Master level, read back from audiod on
  // mount (null until the read lands, so the pane never shows a
  // level it did not read). Mute remembers the pre-mute level for
  // the session; the level itself persists in audiod/statusd.
  const [volumeError, setVolumeError] = React.useState<boolean>(false);
  const [volume, setVolume] = React.useState<number | null>(() => {
    try {
      void SevynAudio.status()
        .then((s) => setVolume(s.mixerVolume))
        .catch(() => setVolumeError(true));
    } catch {
      setVolumeError(true);
    }
    return null;
  });
  const [muted, setMuted] = React.useState<boolean>(false);
  const [preMuteVolume, setPreMuteVolume] = React.useState<number>(100);
  const [soundMessage, setSoundMessage] = React.useState<string>("");
  // Accounts (gap unit 45): the Sevyn ID record, read through
  // `sevyn id status` (handle/verified/expiry only — never a
  // token). Re-read on pane open and after sign-out. An expired
  // access token still reads signed-in with needsRefresh (the
  // refresh token is the session); refreshAccount renews it.
  const [account, setAccount] = React.useState<{
    signedIn: boolean;
    handle: string;
    verified: boolean;
    expiresIn: number;
    needsRefresh: boolean;
  } | null>(null);
  const [accountMessage, setAccountMessage] = React.useState<string>("");
  const [accountSigningIn, setAccountSigningIn] =
    React.useState<boolean>(false);
  // Guards: one renewal at a time; one sign-in flow at a time
  // (its private Falcon tab, poll timer, and cancel flag).
  const accountRefreshingRef = React.useRef<boolean>(false);
  const accountSignInRef = React.useRef<{
    tabId: string;
    timer: ReturnType<typeof setTimeout> | undefined;
    cancelled: boolean;
  } | null>(null);
  // Storage (gap unit 47): disk usage from `sevyn storage status`,
  // re-read on pane open. Unknown volumes say so.
  const [storage, setStorage] = React.useState<{
    dataTotal: number;
    dataUsed: number;
    dataFree: number;
    systemTotal: number;
    systemUsed: number;
    systemFree: number;
  } | null>(null);
  function refreshStorage(): void {
    const { code, out } = runCli("sevyn storage status");
    if (code !== 0) {
      setStorage(null);
      return;
    }
    const num = (key: string): number => {
      const v = parseField(out, key);
      const n = v === null ? NaN : parseInt(v, 10);
      return Number.isFinite(n) ? n : -1;
    };
    setStorage({
      dataTotal: num("data.totalBytes"),
      dataUsed: num("data.usedBytes"),
      dataFree: num("data.freeBytes"),
      systemTotal: num("system.totalBytes"),
      systemUsed: num("system.usedBytes"),
      systemFree: num("system.freeBytes"),
    });
  }
  function readAccount(): {
    signedIn: boolean;
    handle: string;
    verified: boolean;
    expiresIn: number;
    needsRefresh: boolean;
  } | null {
    const { code, out } = runCli("sevyn id status");
    if (code !== 0) return null;
    const signedIn = parseField(out, "signed_in") === "1";
    return {
      signedIn,
      handle: signedIn ? (parseField(out, "handle") ?? "") : "",
      verified: parseField(out, "verified") === "1",
      expiresIn: parseInt(parseField(out, "expires_in") ?? "0", 10) || 0,
      needsRefresh: parseField(out, "needs_refresh") === "1",
    };
  }
  function refreshAccount(): void {
    const current = readAccount();
    if (current === null) {
      setAccount(null);
      setAccountMessage("Could not read the Sevyn ID record.");
      return;
    }
    setAccount(current);
    setAccountMessage("");
    // Access token expired/near expiry: renew once through
    // `sevyn id refresh`, then re-read. This is the renewal
    // nothing used to run, so the account showed signed out
    // after every update/reboot past one token lifetime. The
    // CLI keeps the session on transport failure (offline) and
    // signs out only on a dead refresh token — the re-read
    // tells the two apart for the message.
    if (
      current.signedIn &&
      current.needsRefresh &&
      !accountRefreshingRef.current
    ) {
      accountRefreshingRef.current = true;
      void runCliAsync("sevyn id refresh")
        .then(({ code }) => {
          accountRefreshingRef.current = false;
          const after = readAccount();
          if (after === null) {
            setAccount(null);
            setAccountMessage("Could not read the Sevyn ID record.");
            return;
          }
          setAccount(after);
          if (code !== 0 && after.signedIn) {
            setAccountMessage(
              "Session renewal didn't go through — you're still " +
                "signed in. Check your connection and tap Refresh " +
                "to retry.",
            );
          } else if (code !== 0 && !after.signedIn) {
            setAccountMessage(
              "Your Sevyn ID session expired. Sign in again below.",
            );
          } else {
            setAccountMessage("");
          }
        })
        .catch(() => {
          accountRefreshingRef.current = false;
        });
    }
  }
  function signOutAccount(): void {
    const { code } = runCli("sevyn id signout");
    if (code !== 0) {
      setAccountMessage("Sign out failed. You are still signed in.");
      return;
    }
    Sevyn.log("SETTINGS account signed-out");
    refreshAccount();
  }
  // Sign in (or create) a Sevyn ID from Settings: `sevyn id
  // begin` mints the authorize URL (PKCE pending record in the
  // CLI), the hosted page opens in a PRIVATE WPE Browser tab
  // (`sevyn web open-tab --private` — never Chromium), and this
  // pane polls `sevyn web tabs` for that tab reaching the
  // redirect URI, then closes the tab and exchanges the code.
  // The password is only ever typed into the hosted page; the
  // code/state are never logged or shown. A webd-down or
  // open-tab failure is an honest message — no fallback engine.
  function stopAccountSignIn(closeTab: boolean): void {
    const flow = accountSignInRef.current;
    if (!flow) return;
    flow.cancelled = true;
    if (flow.timer !== undefined) clearTimeout(flow.timer);
    accountSignInRef.current = null;
    setAccountSigningIn(false);
    if (closeTab && flow.tabId) {
      void runCliAsync("sevyn web close-tab " + q(flow.tabId)).catch(
        () => undefined,
      );
    }
  }
  function cancelAccountSignIn(): void {
    stopAccountSignIn(true);
    setAccountMessage("Sign-in cancelled.");
  }
  async function startAccountSignIn(create: boolean): Promise<void> {
    if (accountSignInRef.current) return;
    setAccountSigningIn(true);
    setAccountMessage(
      create
        ? "Opening the Sevyn ID create-account page in Falcon…"
        : "Opening the Sevyn ID sign-in page in Falcon…",
    );
    const flow: {
      tabId: string;
      timer: ReturnType<typeof setTimeout> | undefined;
      cancelled: boolean;
    } = { tabId: "", timer: undefined, cancelled: false };
    accountSignInRef.current = flow;
    const fail = (message: string): void => {
      if (accountSignInRef.current === flow) stopAccountSignIn(true);
      setAccountMessage(message);
    };
    let authorizeUrl = "";
    try {
      const begin = await runCliAsync(
        create ? "sevyn id begin --create" : "sevyn id begin",
      );
      if (flow.cancelled) return;
      if (begin.code === 0) {
        for (const line of begin.out.split("\n")) {
          if (line.indexOf("authorize_url=") === 0) {
            authorizeUrl = line.slice("authorize_url=".length).trim();
            break;
          }
        }
      }
    } catch {
      authorizeUrl = "";
    }
    if (!authorizeUrl) {
      fail(
        "Couldn't start Sevyn ID sign-in. Check your connection " +
          "and try again.",
      );
      return;
    }
    const authorizeParams = queryParamsOf(authorizeUrl);
    const redirectUri = authorizeParams["redirect_uri"] ?? "";
    const expectedState = authorizeParams["state"] ?? "";
    if (!redirectUri || !expectedState) {
      fail("Couldn't start Sevyn ID sign-in. Try again.");
      return;
    }
    let tabId = "";
    try {
      const opened = await runCliAsync(
        "sevyn web open-tab --private " + q(authorizeUrl),
      );
      if (opened.code === 0) {
        const parsed = JSON.parse(opened.out) as {
          tab?: { id?: unknown };
        };
        if (parsed.tab && typeof parsed.tab.id === "string")
          tabId = parsed.tab.id;
      }
    } catch {
      tabId = "";
    }
    if (flow.cancelled) {
      // Cancelled while the tab was opening: close the tab we
      // just learned about so it never lingers.
      if (tabId)
        void runCliAsync("sevyn web close-tab " + q(tabId)).catch(
          () => undefined,
        );
      return;
    }
    if (!tabId) {
      fail(
        "Couldn't open the sign-in page — Falcon's web " +
          "engine may be down. Try again in a moment.",
      );
      return;
    }
    flow.tabId = tabId;
    let browserOpened = false;
    if (typeof Sevyn.launchApp === "function") {
      try {
        browserOpened = Sevyn.launchApp("browser") === true;
      } catch {
        browserOpened = false;
      }
    }
    setAccountMessage(
      browserOpened
        ? "Finish signing in in the Falcon tab, then come back " +
            "here — this pane completes the sign-in for you."
        : "The sign-in page is open in a private Falcon tab — " +
            "open Falcon to finish signing in.",
    );
    const deadline = Date.now() + 5 * 60 * 1000;
    let pollFailures = 0;
    const poll = async (): Promise<void> => {
      if (flow.cancelled || accountSignInRef.current !== flow) return;
      if (Date.now() > deadline) {
        fail(
          "Sign-in timed out after 5 minutes. Tap Sign In to " +
            "try again.",
        );
        return;
      }
      let tabUrl: string | null = null;
      let tabSeen = false;
      try {
        const tabs = await runCliAsync("sevyn web tabs");
        if (tabs.code !== 0) throw new Error("tabs failed");
        const parsed = JSON.parse(tabs.out) as {
          tabs?: { id?: unknown; url?: unknown }[];
        };
        for (const tab of parsed.tabs ?? []) {
          if (tab.id === flow.tabId) {
            tabSeen = true;
            tabUrl = typeof tab.url === "string" ? tab.url : "";
            break;
          }
        }
        pollFailures = 0;
      } catch {
        pollFailures += 1;
        if (pollFailures >= 5) {
          fail(
            "Lost contact with Falcon's web engine during " +
              "sign-in. Try again in a moment.",
          );
          return;
        }
      }
      if (flow.cancelled || accountSignInRef.current !== flow) return;
      if (pollFailures === 0 && !tabSeen) {
        // Closed after the loopback callback listener completed
        // sign-in is success, not a cancel.
        const done = readAccount();
        if (done?.signedIn) {
          stopAccountSignIn(false);
          Sevyn.log("SETTINGS account signed-in");
          refreshAccount();
          return;
        }
        fail(
          "The sign-in tab was closed before sign-in finished. " +
            "Tap Sign In to try again.",
        );
        return;
      }
      if (tabUrl !== null && tabUrl.indexOf(redirectUri) === 0) {
        const callback = queryParamsOf(tabUrl);
        // The code is single-use: close the tab first so it can
        // never be re-read, then exchange.
        stopAccountSignIn(true);
        if (callback["error"]) {
          setAccountMessage(
            "Sevyn ID sign-in didn't complete. Tap Sign In to " +
              "try again.",
          );
          return;
        }
        const code = callback["code"] ?? "";
        const state = callback["state"] ?? "";
        if (!code || !state || state !== expectedState) {
          setAccountMessage(
            "Sevyn ID sign-in didn't complete (the reply didn't " +
              "match this attempt). Tap Sign In to try again.",
          );
          return;
        }
        setAccountMessage("Finishing sign-in…");
        try {
          const exchanged = await runCliAsync(
            "sevyn id exchange " + q(code) + " " + q(state),
          );
          if (exchanged.code !== 0) {
            // The loopback callback listener `sevyn id begin`
            // spawns may already have exchanged this single-use
            // code — then this exchange fails on the spent code
            // even though the device IS signed in.
            const done = readAccount();
            refreshAccount();
            if (done?.signedIn) {
              Sevyn.log("SETTINGS account signed-in");
              return;
            }
            setAccountMessage(
              "Sevyn ID sign-in didn't complete. Check your " +
                "connection and tap Sign In to try again.",
            );
            return;
          }
        } catch {
          refreshAccount();
          setAccountMessage(
            "Sevyn ID sign-in didn't complete. Check your " +
              "connection and tap Sign In to try again.",
          );
          return;
        }
        Sevyn.log("SETTINGS account signed-in");
        refreshAccount();
        return;
      }
      flow.timer = setTimeout(() => void poll(), 1000);
    };
    flow.timer = setTimeout(() => void poll(), 1000);
  }
  // Closing Settings mid-sign-in cancels the flow and its tab —
  // a private tab left polling behind the user's back is worse
  // than an honest restart.
  React.useEffect(() => {
    return () => {
      const flow = accountSignInRef.current;
      if (flow) {
        flow.cancelled = true;
        if (flow.timer !== undefined) clearTimeout(flow.timer);
        if (flow.tabId) runCli("sevyn web close-tab " + q(flow.tabId));
        accountSignInRef.current = null;
      }
    };
  }, []);
  // Passcode (P4): the device lock code. The fields hold the codes
  // only until the attempt returns, then they are cleared — the
  // code is never left sitting in state, never logged (the audit
  // line carries only set/changed/cleared), and never echoed (the
  // inputs are SecretFields, masked by default). The apply calls
  // `sevyn lock set-passcode` — the same verb the Terminal app
  // calls, one backend — because the exec bridge gives the child
  // stdin /dev/null and no prompt can be read there.
  const [passcodeState, setPasscodeState] = React.useState<PasscodeState>(() =>
    readPasscodeStatus(),
  );
  const [passcodeCurrent, setPasscodeCurrent] = React.useState<string>("");
  const [passcodeNew, setPasscodeNew] = React.useState<string>("");
  const [passcodeConfirm, setPasscodeConfirm] = React.useState<string>("");
  const [passcodeClearConfirm, setPasscodeClearConfirm] = React.useState<boolean>(false);
  const [passcodeMessage, setPasscodeMessage] = React.useState<string>("");
  // Passkeys (WebAuthn): resident credentials on this device, from
  // `sevyn passkey list` (no secret material). Removal is gated on
  // the device passcode, same as a ceremony.
  const [passkeys, setPasskeys] = React.useState<
    { id: string; rpId: string; rpName: string; userName: string; created: number }[] | null
  >(null);
  const [passkeyRemovingId, setPasskeyRemovingId] = React.useState<string | null>(null);
  const [passkeyRemoveCode, setPasskeyRemoveCode] = React.useState<string>("");
  const [passkeyMessage, setPasskeyMessage] = React.useState<string>("");

  function setChannelTo(next: string): void {
    const { code } = runCli("sevyn update channel " + next);
    if (code !== 0) {
      setMessage("Could not set the channel.");
      return;
    }
    const current = readChannel();
    setChannel(current);
    setMessage(
      current === next ? "Channel set to " + next + "." : "Channel is " + current + ".",
    );
    Sevyn.log("SETTINGS channel=" + current);
    // A channel switch changes what "available" means: re-read,
    // and check the new channel's feed right away.
    refreshUpdate();
    void checkForUpdates();
  }

  // --- Software Update actions -------------------------------------
  // Every verb is the CLI's (one backend with Terminal): check /
  // apply / cancel / restart. Apply runs async and outlives this
  // pane — the CLI subscribes to the daemon and resolves at
  // restart-pending/failed, while the 1 s status poll above
  // drives the progress bar. Closing Settings never cancels an
  // update.

  function refreshUpdate(): UpdateStatus {
    const next = readUpdateStatus();
    setUpdate(next);
    setChannel(next.channel);
    if (next.phase !== "idle" || next.restartPending || next.failure !== "") {
      setUpdateApplyStarted(false);
    }
    if (updateRetryRef.current && next.phase === "idle" && !next.applying) {
      // Cancel & Retry: the cancel landed, start the download again.
      updateRetryRef.current = false;
      void downloadAndInstall();
    }
    return next;
  }

  async function checkForUpdates(): Promise<void> {
    if (updateChecking) return;
    setUpdateChecking(true);
    setUpdateCheckFailed(false);
    setUpdateCheckDetail("");
    const { code, out } = await runCliAsync("sevyn update check");
    setUpdateChecking(false);
    const reply = out.trim();
    if (code === 0 && (reply.startsWith("none") || reply.startsWith("available"))) {
      refreshUpdate();
      Sevyn.log("SETTINGS update-check=" + reply.split(/\s+/)[0]);
      return;
    }
    // Offline / check failed: plain card + the daemon's detail line.
    setUpdateCheckFailed(true);
    setUpdateCheckDetail(reply.replace(/^error:\s*/, "").split("\n")[0] ?? "");
    refreshUpdate();
    Sevyn.log("SETTINGS update-check=failed");
  }

  async function downloadAndInstall(): Promise<void> {
    // The one place a download starts: the user's tap. Never
    // auto-download (the tray notification only opens this pane).
    setUpdateLaterVersion("");
    setUpdateCheckFailed(false);
    setUpdateStallAckedAt(0);
    setUpdateApplyStarted(true);
    Sevyn.log("SETTINGS update-apply");
    const { code } = await runCliAsync("sevyn update apply");
    setUpdateApplyStarted(false);
    refreshUpdate();
    Sevyn.log("SETTINGS update-apply-done=" + code);
  }

  async function cancelUpdate(retry: boolean): Promise<void> {
    updateRetryRef.current = retry;
    Sevyn.log("SETTINGS update-cancel" + (retry ? "-retry" : ""));
    await runCliAsync("sevyn update cancel");
    refreshUpdate();
  }

  async function restartForUpdate(): Promise<void> {
    Sevyn.log("SETTINGS update-restart");
    const { code, out } = await runCliAsync("sevyn update restart");
    if (code !== 0) {
      setMessage(out.trim().split("\n")[0] || "Could not restart for the update.");
      refreshUpdate();
    }
  }

  async function repairForUpdate(): Promise<void> {
    Sevyn.log("SETTINGS update-repair");
    const { code, out } = await runCliAsync("sevyn update repair");
    setMessage(
      code === 0
        ? "Boot partition repaired — restart to finish the update."
        : out.trim().split("\n")[0] || "Could not repair the boot partition.",
    );
    refreshUpdate();
  }

  // Pane-open entry: fresh status, the one-time "Updated to"
  // card, and a feed check (manifest only) unless one just ran or
  // an apply/restart is already in flight.
  function openUpdatePane(): void {
    const next = refreshUpdate();
    if (next.version !== "" && !next.restartPending) {
      const seen = readUpdateSeen();
      if (seen === "") {
        writeUpdateSeen(next.version);
      } else if (seen !== next.version && next.active === next.good) {
        setUpdatedTo(next.version);
        writeUpdateSeen(next.version);
      }
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      next.phase === "idle" &&
      !next.applying &&
      !next.restartPending &&
      nowSec - next.lastChecked >= 60
    ) {
      void checkForUpdates();
    }
  }

  function selectAi(next: string): void {
    const { code } = runCli("sevyn ai select " + next);
    if (code !== 0) {
      setMessage("Could not select that AI.");
      return;
    }
    const current = readAi();
    setAi(current);
    setMessage(
      current.selected === next
        ? "AI set to " + next + "."
        : "AI is " + current.selected + ".",
    );
    Sevyn.log("SETTINGS ai=" + current.selected);
  }

  // Save one provider's API key (P9f): write it to a temp file,
  // then let `sevyn ai key --backend <id> --file` move it into
  // /data/ai/<id>-key (0600) and unlink the temp file. The input
  // is cleared on success so the key does not sit in the field.
  function saveProviderKey(id: string): void {
    const short = providerShort(id);
    const label = providerLabel(id);
    const value = (providerKey[id] ?? "").trim();
    if (value === "") {
      setProviderKeyMessage({
        ...providerKeyMessage,
        [id]: "Enter a " + label + " API key first.",
      });
      return;
    }
    const { code } = runCli("sevyn files write /tmp/" + short + "-key.tmp " + q(value));
    if (code !== 0) {
      setProviderKeyMessage({
        ...providerKeyMessage,
        [id]: "Could not save the key.",
      });
      return;
    }
    const saved = runCli(
      "sevyn ai key --backend " + short + " --file /tmp/" + short + "-key.tmp",
    );
    if (saved.code !== 0) {
      setProviderKeyMessage({
        ...providerKeyMessage,
        [id]: "Could not save the key.",
      });
      return;
    }
    setProviderKey({ ...providerKey, [id]: "" });
    setProviderKeyMessage({
      ...providerKeyMessage,
      [id]: label + " API key saved.",
    });
    Sevyn.log("SETTINGS " + short + "-key=saved");
  }

  function clearProviderKey(id: string): void {
    const short = providerShort(id);
    const label = providerLabel(id);
    const { code } = runCli("sevyn ai key --backend " + short + " --clear");
    if (code !== 0) {
      setProviderKeyMessage({
        ...providerKeyMessage,
        [id]: "Could not clear the key.",
      });
      return;
    }
    setProviderKey({ ...providerKey, [id]: "" });
    setProviderKeyMessage({
      ...providerKeyMessage,
      [id]: label + " API key cleared.",
    });
    Sevyn.log("SETTINGS " + short + "-key=cleared");
  }

  // God mode (P2, D1-D2): enable runs the two-step confirm — the
  // caller (the dialog's Confirm button) already showed the powers,
  // and the CLI refuses a bare enable anyway. Disable is immediate
  // (revoking access needs no confirm). After either, the state is
  // re-read from the daemon and the audit view refreshed, so the
  // enable/disable event shows up below.
  function setGodMode(on: boolean): void {
    const { code } = runCli(
      on ? "sevyn ai god on --confirm --via settings" : "sevyn ai god off",
    );
    if (code !== 0) {
      setMessage(on ? "Could not turn god mode on." : "Could not turn god mode off.");
      return;
    }
    const current = readAi();
    setAi(current);
    setAuditLines(readAudit());
    setMessage(current.godMode ? "God mode is on." : "God mode is off.");
    Sevyn.log("SETTINGS god_mode=" + (current.godMode ? "on" : "off"));
  }

  // Relay (1b): join runs the two-step confirm — the caller (the
  // dialog's Confirm button) already showed the exposure, and the
  // CLI refuses a bare join anyway. The auth key travels through a
  // temp file (`--file`, which unlinks it), like the Muse key.
  // Leave is immediate (revoking access needs no confirm). After
  // either, the state is re-read, so the banner and the pill follow
  // the real state.
  async function joinRelay(): Promise<void> {
    if (relayJoining) return;
    const key = relayKey.trim();
    if (loginServer.trim() === "" || key === "") {
      setRelayMessage("Enter a login server and an auth key first.");
      return;
    }
    // Format/length validation before spending the single-use key:
    // a truncated paste must say so, with the character count.
    if (
      (!key.startsWith("hskey-auth-") && !key.startsWith("tskey-auth-")) ||
      key.length < 40 ||
      /\s/.test(key)
    ) {
      setRelayMessage(
        "That auth key looks incomplete (" +
          key.length +
          " characters) — paste the whole hskey-auth-… key and try again.",
      );
      return;
    }
    setRelayJoining(true);
    setRelayMessage("Joining the tailnet…");
    try {
      const { code } = await runCliAsync(
        "sevyn files write /tmp/relay-authkey.tmp " + q(key),
      );
      if (code !== 0) {
        setRelayMessage("Could not stage the auth key on this device.");
        return;
      }
      const joined = await runCliAsync(
        "sevyn tailscale up --login-server " +
          q(loginServer.trim()) +
          " --file /tmp/relay-authkey.tmp --confirm --via settings",
      );
      if (joined.code !== 0) {
        const detail = joined.out
          .trim()
          .replace(/^error:\s*/, "")
          .split("\n")
          .filter(Boolean)
          .pop();
        setRelayMessage(
          detail
            ? "Could not join the tailnet: " + detail
            : "Could not join the tailnet.",
        );
        return;
      }
    setRelayKey("");
    const current = readRelay();
    setRelay(current);
    setRelayMessage(
      current.tailnet !== ""
        ? "Joined the tailnet at " + current.tailnet + "."
        : "Joined the tailnet.",
    );
    Sevyn.log("SETTINGS relay=on tailnet=" + current.tailnet);
    } finally {
      setRelayJoining(false);
    }
  }

  function leaveRelay(): void {
    const { code } = runCli("sevyn tailscale down");
    if (code !== 0) {
      setRelayMessage("Could not leave the tailnet.");
      return;
    }
    const current = readRelay();
    setRelay(current);
    setRelayMessage("Left the tailnet.");
    Sevyn.log("SETTINGS relay=off");
  }

  // Relay agent (Phase 2): enable runs the two-step confirm — the
  // caller (the dialog's Confirm button) already showed the
  // exposure, and the CLI refuses a bare enable anyway. Disable is
  // immediate (revoking access needs no confirm). Pair approves a
  // pending pairing; revoke deletes the keys and the pin (two-step,
  // via its own dialog — the caller already showed what is deleted).
  // After each, the state is re-read and the audit view refreshed,
  // so the banner and the pairing dialog follow the real state. The
  // pairing code is never logged.
  function enableAgent(): void {
    const { code } = runCli("sevyn ai relay on --confirm --via settings");
    if (code !== 0) {
      setAgentMessage("Could not turn the relay agent on.");
      return;
    }
    const current = readAgent();
    setAgent(current);
    setAuditLines(readAudit());
    setAgentMessage(current.enabled ? "Relay agent is on." : "Relay agent is off.");
    Sevyn.log("SETTINGS relay_agent=on");
  }

  function disableAgent(): void {
    const { code } = runCli("sevyn ai relay off");
    if (code !== 0) {
      setAgentMessage("Could not turn the relay agent off.");
      return;
    }
    const current = readAgent();
    setAgent(current);
    setAuditLines(readAudit());
    setAgentMessage("Relay agent is off.");
    Sevyn.log("SETTINGS relay_agent=off");
  }

  function pairAgent(): void {
    const { code } = runCli("sevyn ai relay pair --confirm");
    if (code !== 0) {
      setAgentMessage("Could not pair the cloud agent.");
      return;
    }
    const current = readAgent();
    setAgent(current);
    setAuditLines(readAudit());
    setAgentMessage("Cloud agent paired.");
    Sevyn.log("SETTINGS relay_agent=paired");
  }

  function revokeAgent(): void {
    const { code } = runCli("sevyn ai relay revoke --confirm");
    if (code !== 0) {
      setAgentMessage("Could not forget the pairing.");
      return;
    }
    const current = readAgent();
    setAgent(current);
    setAuditLines(readAudit());
    setAgentMessage("Pairing forgotten.");
    Sevyn.log("SETTINGS relay_agent=revoked");
  }

  function agentStatusLine(): string {
    if (!agent.enabled) return "Relay agent: disabled";
    let line = "Relay agent: enabled";
    line +=
      agent.paired !== "" ? " — paired to " + agent.paired.slice(0, 16) : " — unpaired";
    if (agent.session === "on") line += " — session live";
    else if (agent.session === "idle") line += " — session idle";
    return line;
  }

  // Wallpaper (port of #123): the choice is written to
  // /data/settings.json and the shell picks it up when Settings
  // closes — it does not apply while Settings stays open.
  function setWallpaperStyleTo(next: string): void {
    const { code } = runCli("sevyn settings set wallpaperStyle " + next);
    if (code === 0) publishSettingChanged("wallpaperStyle", next);
    if (code !== 0) {
      setWallpaperMessage("Could not set the wallpaper style.");
      return;
    }
    const current = readWallpaperStyle();
    setWallpaperStyle(current);
    setWallpaperMessage(
      current === next
        ? "Wallpaper style set to " + next + ". Applies when Settings closes."
        : "Wallpaper style is " + current + ".",
    );
    Sevyn.log("SETTINGS wallpaperStyle=" + current);
  }

  function setWallpaperColorTo(next: string): void {
    const { code } = runCli("sevyn settings set wallpaperColor " + next);
    if (code === 0) publishSettingChanged("wallpaperColor", next);
    if (code !== 0) {
      setWallpaperMessage("Could not set the wallpaper color.");
      return;
    }
    const current = readWallpaperColor();
    setWallpaperColor(current);
    setWallpaperMessage(
      current === next
        ? "Wallpaper color set. Applies when Settings closes."
        : "Wallpaper color is " + current + ".",
    );
    Sevyn.log("SETTINGS wallpaperColor=" + current);
  }

  // Accent (folder/file icon colour): written the same way as the
  // wallpaper — the shell and Files pick it up when Settings closes.
  function setAccentTo(next: string): void {
    const { code } = runCli("sevyn settings set accent " + next);
    if (code === 0) publishSettingChanged("accent", next);
    if (code !== 0) {
      setAccentMessage("Could not set the accent.");
      return;
    }
    const current = readAccent();
    setAccent(current);
    setAccentMessage(
      current === next
        ? "Accent set to " + next + ". Applies when Settings closes."
        : "Accent is " + current + ".",
    );
    Sevyn.log("SETTINGS accent=" + current);
  }

  // Mode (light/dark): written the same way as the wallpaper —
  // the shell and the apps pick it up when Settings closes. The
  // switch itself is instant; the apps apply it on their next
  // launch (theme.useTheme reads the mode once on mount).
  function setThemeModeTo(next: string): void {
    const { code } = runCli("sevyn settings set mode " + next);
    if (code === 0) publishSettingChanged("mode", next);
    if (code !== 0) {
      setModeMessage("Could not set the mode.");
      return;
    }
    const current = readThemeMode();
    setThemeMode(current);
    setModeMessage(
      current === next
        ? "Mode set to " + next + ". Applies when Settings closes."
        : "Mode is " + current + ".",
    );
    Sevyn.log("SETTINGS mode=" + current);
  }

  // Dock position (dock fix slice C): persist the setting (the
  // shell sync's fallback + the value across reboots), then the
  // live verb so the dock moves now — a custom dock relaunches
  // at the new edge behind the stock one. Either write landing
  // is enough for the shell to pick it up within its 2 s sync;
  // both failing reports the failure.
  function setDockPositionTo(next: string): void {
    const persisted = runCli("sevyn settings set dockPosition " + next);
    if (persisted.code === 0) publishSettingChanged("dockPosition", next);
    const live = runCli("sevyn shell dock-position " + next);
    if (persisted.code !== 0 && live.code !== 0) {
      setDockPositionMessage("Could not set the dock position.");
      return;
    }
    const current = readDockPositionSetting();
    setDockPosition(current);
    setDockPositionMessage(
      current === next
        ? "Dock position set to " + next + "."
        : "Dock position is " + current + ".",
    );
    Sevyn.log("SETTINGS dockPosition=" + current);
  }

  // Displays (HDMI P5): the arrangement + per-output mode. Each
  // apply persists the pref first (so the shell re-applies it at
  // startup), then drives the compositor live, then re-reads the
  // status so the section shows the mode in effect. A live apply
  // that fails leaves the pref written — the shell re-applies it
  // at startup, when the display may be present.
  function setDisplayModeTo(next: string): void {
    const { code } = runCli("sevyn settings set displayMode " + next);
    if (code === 0) publishSettingChanged("displayMode", next);
    if (code !== 0) {
      setDisplayMessage("Could not set the display mode.");
      return;
    }
    const pref = readDisplayModePref();
    setDisplayModePref(pref);
    const side = readDisplaySidePref();
    if (!Sevyn.setDisplayMode(pref, side)) {
      setDisplayMessage("Display mode saved, but the compositor refused it.");
    } else {
      setDisplayMessage(
        pref === "extend"
          ? "Extended desktop. Drag windows across the shared edge."
          : "Mirrored. Every display shows the same scene.",
      );
    }
    setDisplayStatus(readDisplayStatus());
    Sevyn.log("SETTINGS displayMode=" + pref);
  }

  // Brightness (gap unit 26): one write — `sevyn brightness set`
  // asks statusd to drive the sysfs backlight and replies with
  // the applied percent (the 5% floor clamps there). The reply is
  // the truth shown; a failure leaves the last read value.
  function setBrightnessTo(next: number): void {
    const n = Math.max(5, Math.min(100, Math.round(next)));
    const { code, out } = runCli("sevyn brightness set " + n);
    if (code !== 0) {
      setDisplayMessage("Could not set the brightness.");
      return;
    }
    const applied = parseField(out, "brightness");
    const parsed = applied === null ? NaN : parseInt(applied, 10);
    setBrightness(Number.isFinite(parsed) ? parsed : n);
    setDisplayMessage("");
    Sevyn.log("SETTINGS brightness=" + (Number.isFinite(parsed) ? parsed : n));
  }

  function setDisplaySideTo(next: string): void {
    const { code } = runCli("sevyn settings set displaySide " + next);
    if (code === 0) publishSettingChanged("displaySide", next);
    if (code !== 0) {
      setDisplayMessage("Could not set the display side.");
      return;
    }
    const pref = readDisplaySidePref();
    setDisplaySidePref(pref);
    const mode = readDisplayModePref();
    if (mode === "extend" && !Sevyn.setDisplayMode(mode, pref)) {
      setDisplayMessage("Display side saved, but the compositor refused it.");
    } else {
      setDisplayMessage(
        mode === "extend"
          ? "Second display is on the " + pref + "."
          : "Side saved — it applies when you extend the desktop.",
      );
    }
    setDisplayStatus(readDisplayStatus());
    Sevyn.log("SETTINGS displaySide=" + pref);
  }

  function setDisplayOutputTo(outputName: string, w: number, h: number): void {
    if (!Sevyn.setDisplayOutput(outputName, w, h)) {
      setDisplayMessage("Could not set that mode for " + outputName + ".");
      return;
    }
    const next = { ...displayOutputsPref, [outputName]: w + "x" + h };
    if (!writeDisplayOutputsPref(next)) {
      setDisplayMessage("Mode applied, but the preference did not save.");
    } else {
      setDisplayMessage(
        outputName + " is now " + w + "x" + h + ". It is remembered for next time.",
      );
    }
    setDisplayOutputsPref(readDisplayOutputsPref());
    setDisplayStatus(readDisplayStatus());
    Sevyn.log("SETTINGS displayOutput " + outputName + "=" + w + "x" + h);
  }

  // Primary display (Genesis display-primary): persist the
  // choice (the shell re-applies it at boot), then switch —
  // Genesis re-homes its primary and the shell/overlay layer
  // surfaces follow. An honest message when the compositor
  // refuses; the preference still saves for next boot.
  function setDisplayPrimaryTo(outputName: string): void {
    const { code } = runCli("sevyn settings set displayPrimary " + outputName);
    if (code === 0) publishSettingChanged("displayPrimary", outputName);
    if (
      typeof Sevyn.setDisplayPrimary !== "function" ||
      !Sevyn.setDisplayPrimary(outputName)
    ) {
      setDisplayMessage("Primary saved, but the compositor refused the switch.");
    } else {
      setDisplayMessage(outputName + " is now the primary display.");
    }
    setDisplayStatus(readDisplayStatus());
    Sevyn.log("SETTINGS displayPrimary=" + outputName);
  }

  async function shutdownSystem(): Promise<void> {
    const { code } = await runCliAsync("sevyn poweroff");
    setPowerMessage(
      code === 0 ? "Shutting down…" : "Could not shut down (status daemon unreachable).",
    );
    Sevyn.log("SETTINGS power=shutdown");
  }

  async function restartSystem(): Promise<void> {
    const { code } = await runCliAsync("sevyn reboot");
    setPowerMessage(
      code === 0 ? "Restarting…" : "Could not restart (status daemon unreachable).",
    );
    Sevyn.log("SETTINGS power=restart");
  }

  // Sleep now (2026-12-14): the compositor owns suspend (lock
  // grace, displays off, wake relocks) — this only asks, through
  // `sevyn suspend`. The reply lands before the machine sleeps or
  // not at all until wake; either way the message is the honest
  // state of the request.
  async function sleepSystem(): Promise<void> {
    const { code } = await runCliAsync("sevyn suspend");
    setPowerMessage(
      code === 0 ? "Sleeping…" : "Could not sleep (compositor unreachable).",
    );
    Sevyn.log("SETTINGS power=sleep");
  }

  // One suspend setting change: persist, reflect, then push the
  // whole policy to the compositor best-effort. A compositor
  // without the policy op refuses — the setting stays saved (the
  // shell re-applies at boot) and the message says exactly that
  // instead of pretending the change is live.
  async function setSuspendSetting(
    key: string,
    value: string,
    apply: (v: string) => void,
  ): Promise<void> {
    const { code } = runCli("sevyn settings set " + key + " " + value);
    if (code !== 0) {
      setPowerMessage("Could not save that sleep setting.");
      return;
    }
    apply(value);
    Sevyn.log("SETTINGS " + key + "=" + value);
    const applied = await runCliAsync("sevyn suspend-policy apply");
    setPowerMessage(
      applied.code === 0
        ? "Sleep settings saved."
        : "Saved. Idle and lid sleep need a newer compositor to take effect.",
    );
  }

  // One scan, manual (the Scan button) or automatic (the pane
  // timer above). Returns whether a fresh list landed, so the
  // timer can back off on busy/deferred/failed scans. An
  // automatic scan is silent: no "Scanning…" button churn, no
  // message overwrite, and the shown list is kept on failure.
  // The ref guard (not the `scanning` state, which a timer tick
  // could read stale) makes overlapping scans impossible from
  // this pane; the CLI scan lock covers other surfaces.
  async function scanWifi(auto = false): Promise<boolean> {
    if (scanningRef.current || connectingRef.current !== "") return false;
    scanningRef.current = true;
    if (!auto) {
      setScanning(true);
      setWifiMessage("");
    }
    const { code, out } = await runCliAsync("sevyn net wifi scan");
    if (code !== 0) {
      scanningRef.current = false;
      if (!auto) {
        setScanning(false);
        setWifiMessage(out.trim().split("\n")[0] || "Scan failed.");
      }
      return false;
    }
    const found: WifiNetwork[] = [];
    // The saved list marks known networks: a saved secured network
    // tries its stored password on tap (the CLI's stored-password
    // path) and prompts only if that fails, so a wrong/stale PSK
    // can be re-typed; an unsaved secured network prompts.
    const savedRes = await runCliAsync("sevyn net wifi saved");
    const saved = new Set(
      savedRes.code === 0
        ? savedRes.out
            .split("\n")
            .map((l) => l.trim())
            .filter((l) => l)
        : [],
    );
    for (const line of out.split("\n")) {
      const parts = line.split("\t");
      if (parts.length >= 3 && parts[0]) {
        found.push({
          ssid: wifiDisplaySsid(parts[0]),
          signal: parseInt(parts[1], 10) || 0,
          secured: parts[2] === "secured",
          saved: saved.has(parts[0]),
          akm: parts.length >= 4 ? parts[3] : "unknown",
        });
      }
    }
    scanningRef.current = false;
    // Merge, don't replace: rows keep their position across
    // automatic refreshes (signal jitter must not reshuffle the
    // list), new networks append, vanished ones drop out.
    const merged = mergeWifiNetworks(networksRef.current, found);
    networksRef.current = merged;
    if (!auto || wifiNetworksChanged(networks, merged)) {
      setNetworks(merged);
    }
    if (!auto) {
      setScanning(false);
      setWifiMessage(found.length === 0 ? "No networks found." : "");
    } else if (found.length > 0 && wifiMessageRef.current === "No networks found.") {
      setWifiMessage("");
    }
    return true;
  }
  scanWifiRef.current = scanWifi;

  async function connectWifi(
    ssid: string,
    psk: string,
    enterprise?: {
      identity: string;
      eap: "peap" | "ttls";
      domain?: string;
      caCert?: string;
    },
  ): Promise<boolean> {
    if (connectingRef.current !== "") return true;
    connectingRef.current = ssid;
    setConnecting(ssid);
    setWifiMessage("");
    const cmd =
      "sevyn net wifi connect " +
      q(ssid) +
      (psk ? " " + q(psk) : "") +
      (enterprise
        ? " --identity " +
          q(enterprise.identity) +
          " --eap " +
          enterprise.eap +
          (enterprise.domain ? " --domain " + q(enterprise.domain) : "") +
          (enterprise.caCert ? " --ca-cert " + q(enterprise.caCert) : "")
        : "");
    setWifiMessage("Connecting to " + ssid + "…");
    // Ladder notes stream in as live progress; the final
    // verdict below always replaces them (a note is never
    // the final toast — Jamaica 2026-12-17).
    const { code, out } = await runCliStream(cmd, (line) => {
      const t = line.trim();
      if (t.startsWith("note:"))
        setWifiMessage(t.slice("note:".length).trim());
    });
    connectingRef.current = "";
    setConnecting("");
    if (code !== 0) {
      setWifiMessage(wifiConnectError(out, "Could not connect.", code));
      return false;
    }
    setWifi(readWifi());
    setSelected("");
    setPassword("");
    setWifiUsername("");
    setWifiMessage("Connected to " + ssid + ".");
    Sevyn.log("SETTINGS wifi=" + ssid);
    // Captive portal: explicit connect, so open the sign-in
    // page right away instead of leaving connected-no-internet.
    const verdict = parseWifiCaptive(out);
    if (verdict.captive === "yes" && verdict.portal) {
      Sevyn.log("SETTINGS wifi captive portal " + verdict.portal);
      Sevyn.launchApp("browser", verdict.portal);
    }
    return true;
  }

  // "Check again" on the captive banner: one fresh probe, then
  // the banner follows the verdict — including honest unknown
  // (the verb exits 1 then, lines still printed).
  async function checkCaptive(): Promise<void> {
    if (captiveChecking) return;
    setCaptiveChecking(true);
    const { out } = await runCliAsync("sevyn net wifi captive");
    setCaptiveChecking(false);
    const verdict = parseWifiCaptive(out);
    setWifi((prev) => ({ ...prev, captive: verdict.captive, portal: verdict.portal }));
    if (verdict.captive === "unknown")
      setWifiMessage("Could not check for a sign-in page — try again in a moment.");
  }

  async function disconnectWifi(): Promise<void> {
    const { code } = await runCliAsync("sevyn net wifi disconnect");
    if (code !== 0) {
      setWifiMessage("Could not disconnect.");
      return;
    }
    setWifi(readWifi());
    setWifiMessage("Disconnected.");
  }

  async function forgetWifi(ssid: string): Promise<void> {
    const { code } = await runCliAsync("sevyn net wifi forget " + q(ssid));
    if (code !== 0) {
      setWifiMessage("Could not forget " + ssid + ".");
      return;
    }
    const remaining = networksRef.current.filter((n) => n.ssid !== ssid);
    networksRef.current = remaining;
    setNetworks(remaining);
    setWifi(readWifi());
    setWifiMessage("Forgot " + ssid + ".");
  }

  async function installWifiFirmware(): Promise<void> {
    if (fwInstalling) return;
    setFwInstalling(true);
    setWifiMessage("Downloading Wi-Fi firmware…");
    const { code, out } = await runCliAsync(
      "sevyn net wifi firmware install",
    );
    setFwInstalling(false);
    setFwState(readWifiFirmwareState());
    setWifi(readWifi());
    setWifiMessage(
      code === 0
        ? fwState.chip === "bcm4360"
          ? "Wi-Fi driver installed. Networks appear automatically (2.4 + 5 GHz)."
          : "Wi-Fi firmware installed. Networks appear automatically (2.4 GHz only on this chip)."
        : out.trim().split("\n").pop() ||
            "Firmware download failed. Plug in ethernet and try again.",
    );
  }

  function wifiStatusLine(): string {
    if (!wifi.available) return "No Wi-Fi hardware on this device.";
    if (wifi.ssid && wifi.ssid !== "none")
      return "Connected to " + wifi.ssid + " (" + wifi.address + ")";
    return "Not connected";
  }

  // Bluetooth actions (`sevyn bt ...`, the wifi pattern: async CLI,
  // re-read state after, message on failure). While this pane is
  // open the allow-pairing marker exists, so the pairing agent
  // confirms incoming requests the user can see; leaving the pane
  // removes it and unsolicited pairing is rejected again.
  React.useEffect(() => {
    if (pane !== "bluetooth") return undefined;
    setBluetooth(readBluetooth());
    void runCliAsync("sevyn bt list").then(({ code, out }) => {
      if (code === 0) setBtDevices(parseBluetoothDevices(out));
    });
    void runCliAsync("sevyn files mkdir /data/bluetooth").then(() =>
      runCliAsync("sevyn files write /data/bluetooth/allow-pairing 1"),
    );
    return () => {
      void runCliAsync("sevyn files delete /data/bluetooth/allow-pairing");
    };
    // pane is the trigger; the setters are stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane]);

  async function refreshBluetooth(): Promise<void> {
    setBluetooth(readBluetooth());
    const { code, out } = await runCliAsync("sevyn bt list");
    if (code === 0) setBtDevices(parseBluetoothDevices(out));
  }

  async function toggleBluetoothPower(): Promise<void> {
    const next = !bluetooth.power;
    setBtMessage("");
    const { code, out } = await runCliAsync("sevyn bt power " + (next ? "on" : "off"));
    if (code !== 0) {
      setBtMessage(out.trim().split("\n")[0] || "Could not change Bluetooth power.");
      return;
    }
    await refreshBluetooth();
    setBtMessage(next ? "Bluetooth is on." : "Bluetooth is off.");
  }

  async function scanBluetooth(): Promise<void> {
    if (btScanning) return;
    setBtScanning(true);
    setBtMessage("");
    const { code, out } = await runCliAsync("sevyn bt scan");
    setBtScanning(false);
    if (code !== 0) {
      setBtMessage(out.trim().split("\n")[0] || "Scan failed.");
      return;
    }
    const found = parseBluetoothDevices(out);
    setBtDevices(found);
    setBtMessage(found.length === 0 ? "No devices found." : "");
  }

  async function bluetoothDeviceAction(
    device: BluetoothDevice,
    verb: "pair" | "connect" | "disconnect" | "forget",
  ): Promise<void> {
    if (btBusyAddr) return;
    setBtBusyAddr(device.addr);
    setBtMessage(verb === "pair" ? "Pairing with " + device.name + "…" : "");
    const { code, out } = await runCliAsync("sevyn bt " + verb + " " + device.addr);
    setBtBusyAddr("");
    if (code !== 0) {
      setBtMessage(
        out.trim().split("\n")[0] || "Could not " + verb + " " + device.name + ".",
      );
      return;
    }
    await refreshBluetooth();
    const audio = out.includes("audio: bluetooth") ? " Audio now plays through it." : "";
    setBtMessage(
      verb === "pair"
        ? "Paired with " + device.name + "." + audio
        : verb === "connect"
          ? "Connected to " + device.name + "." + audio
          : verb === "disconnect"
            ? "Disconnected " + device.name + "."
            : "Forgot " + device.name + ".",
    );
    Sevyn.log("SETTINGS bluetooth=" + verb + " " + device.addr);
  }

  // Controllers (gamepad.ts): the RN API first (live buttons and
  // sticks), `sevyn gamepad list` as the fallback. While the pane
  // is open it polls on a self-rescheduling timeout (no
  // setInterval guarantee in this runtime) — 100 ms against the
  // API so the test visualizer tracks presses, 500 ms against
  // the CLI — and re-reads at once on the DeviceEvents when the
  // host emits them. State only lands when the picture changed
  // (axes rounded), so an idle pad does not re-render the pane.
  const gamepadSelectedRef = React.useRef(gamepadSelected);
  gamepadSelectedRef.current = gamepadSelected;

  async function refreshGamepads(): Promise<void> {
    const api = await readGamepadsFromApi();
    if (api !== null) {
      setGamepads(api);
      setGamepadSource(api.length > 0 ? "api" : "none");
      return;
    }
    const { code, out } = await runCliAsync("sevyn gamepad list");
    if (code === 0) {
      const pads = parseGamepadList(out);
      setGamepads(pads);
      setGamepadSource(pads.length > 0 ? "cli" : "none");
    } else {
      setGamepads([]);
      setGamepadSource("unavailable");
    }
  }

  React.useEffect(() => {
    if (pane !== "controllers") return undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cliInFlight = false;
    let signature = "";
    const apply = (pads: GamepadState[], source: typeof gamepadSource): void => {
      if (stopped) return;
      const next =
        source +
        JSON.stringify(
          pads.map((p) => [
            p.index,
            p.id,
            p.connected,
            p.battery,
            p.buttons.map((b) => Math.round(b.value * 20)),
            p.axes.map((a) => Math.round(a * 50)),
          ]),
        );
      if (next === signature) return;
      signature = next;
      setGamepads(pads);
      setGamepadSource(source);
      if (
        pads.length > 0 &&
        !pads.some((p) => p.index === gamepadSelectedRef.current)
      ) {
        const first = pads.find((p) => p.connected) ?? pads[0];
        gamepadSelectedRef.current = first.index;
        setGamepadSelected(first.index);
      }
    };
    // One read; returns the poll delay for the next. Events call
    // this directly (no extra timer chain); an in-flight read is
    // never doubled.
    let readInFlight = false;
    const readOnce = async (): Promise<number> => {
      if (readInFlight) return 100;
      readInFlight = true;
      try {
        const api = await readGamepadsFromApi();
        if (api !== null) {
          // The selected pad's live state, when the list read is
          // coarser than the per-pad read.
          const live = await readGamepadStateFromApi(
            gamepadSelectedRef.current,
          );
          apply(
            live ? api.map((p) => (p.index === live.index ? live : p)) : api,
            api.length > 0 ? "api" : "none",
          );
          return 100;
        }
        if (!cliInFlight) {
          cliInFlight = true;
          const { code, out } = await runCliAsync("sevyn gamepad list");
          cliInFlight = false;
          if (code === 0) {
            const pads = parseGamepadList(out);
            apply(pads, pads.length > 0 ? "cli" : "none");
          } else {
            apply([], "unavailable");
          }
        }
        return 500;
      } finally {
        readInFlight = false;
      }
    };
    const tick = (): void => {
      if (stopped) return;
      void readOnce().then((delay) => {
        if (!stopped) timer = setTimeout(tick, delay);
      });
    };
    tick();
    const subs: Array<{ remove(): void }> = [];
    try {
      // The host subscription (connected/disconnected/button/axis)
      // and its DeviceEventEmitter twin; either just prompts an
      // immediate re-read — the poll remains the state feed, so a
      // missed event never leaves the pane stale.
      const host = Sevyn as unknown as {
        subscribeGamepad?: (fn: (ev: unknown) => void) => () => void;
      };
      if (typeof host.subscribeGamepad === "function") {
        const off = host.subscribeGamepad(() => void readOnce());
        if (typeof off === "function") subs.push({ remove: off });
      }
      if (typeof DeviceEventEmitter?.addListener === "function") {
        for (const name of [
          "sevynGamepad",
          "gamepadconnected",
          "gamepaddisconnected",
          "gamepadbutton",
        ]) {
          subs.push(
            DeviceEventEmitter.addListener(name, () => void readOnce()),
          );
        }
      }
    } catch {
      // No event surface on this build — the poll above is the feed.
    }
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      for (const sub of subs) {
        try {
          sub.remove();
        } catch {
          // Already gone.
        }
      }
    };
    // pane is the trigger; the setters and refs are stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane]);

  async function rumbleGamepad(pad: GamepadState): Promise<void> {
    if (gamepadRumbling) return;
    setGamepadRumbling(true);
    setGamepadMessage("");
    const { code, out } = await runCliAsync(
      "sevyn gamepad rumble " + pad.index + " 400",
    );
    setGamepadRumbling(false);
    if (code !== 0) {
      setGamepadMessage(
        out.trim().split("\n")[0] ||
          "Rumble failed — this controller may not support it.",
      );
      return;
    }
    setGamepadMessage("Rumble sent to " + gamepadDisplayName(pad) + ".");
    Sevyn.log("SETTINGS gamepad=rumble " + pad.index);
  }

  function bluetoothStatusLine(): string {
    if (!bluetooth.available) return "No Bluetooth hardware on this device.";
    if (!bluetooth.power) return "Bluetooth is off.";
    if (bluetooth.connected > 0)
      return (
        bluetooth.connected +
        (bluetooth.connected === 1 ? " device connected" : " devices connected")
      );
    return "On — discoverable as " + bluetooth.name + " while this pane is open.";
  }

  function timeStatusLine(): string {
    if (!timeState.available)
      return "Clock status unavailable (status daemon unreachable).";
    return "Clock: " + (timeState.now || "unknown");
  }

  function timeSyncLine(): string {
    if (!timeState.available) return "";
    if (!timeState.lastSync || timeState.lastSync === "never") return "Never synced.";
    const offset =
      timeState.offsetMs !== ""
        ? " (offset " +
          timeState.offsetMs +
          " ms" +
          (timeState.source !== "" ? ", " + timeState.source : "") +
          ")"
        : "";
    return "Last synced " + timeState.lastSync + offset + ".";
  }

  async function syncTime(): Promise<void> {
    if (syncing) return;
    setSyncing(true);
    setTimeMessage("");
    const { code, out } = await runCliAsync("sevyn time sync");
    setSyncing(false);
    if (code !== 0) {
      setTimeMessage(out.trim().split("\n")[0] || "Sync failed.");
      return;
    }
    setTimeState(readTime());
    setTimeMessage("Clock synced.");
    Sevyn.log("SETTINGS time=synced");
  }

  async function applyTimezone(): Promise<void> {
    const tz = timezoneInput.trim();
    if (tz === "") return;
    setTimeMessage("");
    const { code, out } = await runCliAsync("sevyn time timezone " + q(tz));
    if (code !== 0) {
      setTimeMessage(out.trim().split("\n")[0] || "Could not set the timezone.");
      return;
    }
    setTimeState(readTime());
    setTimeMessage("Timezone set to " + tz + ".");
    Sevyn.log("SETTINGS timezone=" + tz);
  }

  // Sound: the system volume is TWO writes on commit (the
  // Control Center's rule — the two halves are separate daemons
  // and neither updates the other): `sevyn volume set <n>` for
  // statusd (the source of truth the tray reads) and
  // SevynAudio.setHardwareVolume (audiod's MIXERVOLUME, the
  // hardware Master level — the one system volume, so the level
  // scales Music AND Chromium). Never setVolume (audiod's software
  // level, Music only) — driving both would double-attenuate.
  function setVolumeTo(next: number): void {
    const n = Math.max(0, Math.min(100, Math.round(next)));
    const { code } = runCli("sevyn volume set " + n);
    if (code !== 0) {
      setSoundMessage("Could not set the volume.");
      return;
    }
    void SevynAudio.setHardwareVolume(n).catch(() => {
      setSoundMessage("Volume saved, but the audio service did not apply it.");
    });
    setVolume(n);
    setMuted(n === 0);
    setSoundMessage("");
    Sevyn.log("SETTINGS volume=" + n);
  }

  // Mute sets the Master to 0 and remembers the level, so
  // unmuting restores it. The mute state itself is session-only;
  // the level persists in audiod/statusd.
  function toggleMute(): void {
    if (muted) {
      setVolumeTo(preMuteVolume);
    } else {
      setPreMuteVolume(volume ?? 100);
      setVolumeTo(0);
    }
  }

  // Pane navigation. The search clears on select so the full nav
  // returns; About reads its fields on first pick (eight CLI
  // forks — cheap once, not per render).
  function selectPane(next: PaneId): void {
    setPane(next);
    setNavSearch("");
    setNavOpen(false);
    if (next === "about" && about === null) {
      setAbout(readAboutInfo());
    }
    if (next === "channel") {
      openUpdatePane();
    }
    if (next === "accounts") {
      refreshAccount();
    }
    if (next === "storage") {
      refreshStorage();
    }
    if (next === "power") {
      refreshPowerSettings();
    }
    if (
      next === "accessibility" ||
      next === "privacy" ||
      next === "language" ||
      next === "keyboard"
    ) {
      refreshChoiceSettings();
    }
    if (next === "privacy") {
      refreshAppPerms();
      refreshLocationStatus();
      refreshPasskeys();
    }
  }

  // The persistent status banner: the active pane's last status,
  // replacing the old transient inline messages (which shifted
  // layout and vanished). `message` is shared by the channel
  // switch, the AI select and god mode, so the AI pane shows it
  // too; the Appearance pane reports mode, then wallpaper, then
  // accent, first non-empty wins.

  // Typed-actions bridge (A3), refreshed each render.
  settingsAgentBridge = {
    setWallpaper: (style, color) => {
      setWallpaperStyleTo(style);
      if (color !== undefined) setWallpaperColorTo(color);
    },
    setDockPosition: (position) => setDockPositionTo(position),
    forgetWifi: (ssid) => forgetWifi(ssid),
    openSection: (section) => selectPane(section as PaneId),
    section: () => pane,
  };

  function paneMessage(): string {
    switch (pane) {
      case "wifi":
        return wifiMessage;
      case "bluetooth":
        return btMessage;
      case "controllers":
        return gamepadMessage;
      case "channel":
        return message;
      case "datetime":
        return timeMessage;
      case "ai": {
        if (message !== "") return message;
        for (const id of Object.keys(providerKeyMessage)) {
          if (providerKeyMessage[id] !== "") return providerKeyMessage[id];
        }
        return "";
      }
      case "relay":
        return relayMessage;
      case "agent":
        return agentMessage;
      case "appearance":
        if (modeMessage !== "") return modeMessage;
        if (wallpaperMessage !== "") return wallpaperMessage;
        return accentMessage;
      case "displays":
        return displayMessage;
      case "power":
        return powerMessage;
      case "sound":
        return soundMessage;
      case "privacy":
        return passcodeMessage;
      default:
        return "";
    }
  }

  // ---- Mockup render helpers ----
  //
  // Geometry/colour are the mockup's: cards radius 14 on the
  // glass card fill with a 1px separator edge (an edge-ring outer
  // View, the pattern the reconciler app used — it paints the
  // same 1px on Fabric), rows 13px/16px at min-height 52, buttons
  // radius 9 / min-height 36, segmented radius 10, switch 51x31,
  // nav rows min-height 36 radius 9 with 27px gradient tiles.
  function card(content: React.ReactElement): React.ReactElement {
    return (
      <View
        style={{
          backgroundColor: palette.sep,
          borderRadius: 14,
          padding: 1,
          marginTop: 12,
        }}
      >
        <View
          style={{
            backgroundColor: palette.card,
            borderRadius: 13,
            paddingHorizontal: 16,
            paddingVertical: 14,
          }}
        >
          {content}
        </View>
      </View>
    );
  }

  // A card whose rows carry their own padding (About, Wi-Fi list):
  // no inner padding, separators between rows.
  function cardFlush(content: React.ReactElement): React.ReactElement {
    return (
      <View
        style={{
          backgroundColor: palette.sep,
          borderRadius: 14,
          padding: 1,
          marginTop: 12,
        }}
      >
        <View
          style={{
            backgroundColor: palette.card,
            borderRadius: 13,
            overflow: "hidden",
          }}
        >
          {content}
        </View>
      </View>
    );
  }

  function dialogCard(content: React.ReactElement): React.ReactElement {
    return (
      <View
        style={{
          backgroundColor: palette.sep,
          borderRadius: 14,
          padding: 1,
          marginTop: 12,
        }}
      >
        <View
          style={{
            backgroundColor: palette.card,
            borderRadius: 13,
            paddingHorizontal: 16,
            paddingVertical: 14,
          }}
        >
          {content}
        </View>
      </View>
    );
  }

  // Mockup h2: 13px uppercase section label above a card.
  function sectionLabel(text: string): React.ReactElement {
    return (
      <Text
        style={{
          fontSize: 13,
          lineHeight: 18,
          fontWeight: "bold",
          letterSpacing: 0.65,
          color: palette.text3,
          marginTop: 26,
          marginLeft: 4,
          marginBottom: -4,
        }}
      >
        {text.toUpperCase()}
      </Text>
    );
  }

  function paneTitle(title: string, subhead?: string): React.ReactElement {
    return (
      <View>
        <Text
          style={{
            fontSize: 27,
            lineHeight: 33,
            fontWeight: "bold",
            letterSpacing: -0.27,
            color: palette.text,
          }}
        >
          {title}
        </Text>
        {subhead ? (
          <Text
            style={{
              fontSize: 14,
              lineHeight: 20,
              color: palette.text2,
              marginTop: 5,
              marginBottom: 10,
            }}
          >
            {subhead}
          </Text>
        ) : (
          <View style={{ height: 10 }} />
        )}
      </View>
    );
  }

  // The status toast (mockup .toast): a centred pill at the
  // bottom of the window carrying the active pane's last status.
  // It stays until the next action replaces it — the reconciler
  // banner was persistent, and a status that vanishes on a timer
  // can take an error message with it.
  function statusToast(): React.ReactElement | null {
    const text = paneMessage();
    if (text === "") return null;
    return (
      <View
        style={{
          position: "absolute",
          left: 24,
          right: 24,
          bottom: 22,
          alignItems: "center",
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            backgroundColor: palette.toast,
            borderWidth: 1,
            borderColor: palette.sep,
            borderRadius: 99,
            paddingVertical: 10,
            paddingHorizontal: 17,
            maxWidth: 560,
          }}
        >
          <View
            style={{
              width: 9,
              height: 9,
              borderRadius: 5,
              backgroundColor: accentFill,
              marginRight: 9,
            }}
          />
          <Text
            style={{
              fontSize: 13.5,
              lineHeight: 18,
              fontWeight: "bold",
              color: palette.text,
              flexShrink: 1,
            }}
          >
            {text}
          </Text>
        </View>
      </View>
    );
  }

  // Mockup .switch: 51x31 pill, 27px knob, accent when on.
  function toggleSwitch(on: boolean, onPress: () => void): React.ReactElement {
    return (
      <Pressable
        onPress={onPress}
        style={{
          width: 51,
          height: 31,
          borderRadius: 99,
          backgroundColor: on ? accentFill : palette.switchOff,
          justifyContent: "center",
        }}
      >
        <View
          style={{
            width: 27,
            height: 27,
            borderRadius: 14,
            backgroundColor: "#ffffff",
            marginLeft: on ? 22 : 2,
          }}
        />
      </Pressable>
    );
  }

  // Mockup .btn: radius 9, min-height 36, padding 7px 16px.
  // Primary is the accent fill; secondary the card fill with a
  // separator edge. Disabled is opacity 0.45 (mockup .btn:disabled).
  function dialogButton(
    label: string,
    primary: boolean,
    fill: string,
    onPress: () => void,
  ): React.ReactElement {
    return (
      <Pressable
        onPress={onPress}
        style={{
          minWidth: 96,
          minHeight: 36,
          borderRadius: 9,
          backgroundColor: primary ? fill : palette.card,
          borderWidth: primary ? 0 : 1,
          borderColor: palette.sep,
          justifyContent: "center",
          alignItems: "center",
          paddingVertical: 7,
          paddingHorizontal: 16,
        }}
      >
        <Text
          style={{
            fontSize: 14,
            lineHeight: 19,
            fontWeight: "bold",
            color: primary ? "#ffffff" : palette.text,
            textAlign: "center",
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  function primaryButton(
    label: string,
    onPress: () => void,
    disabled?: boolean,
  ): React.ReactElement {
    return (
      <Pressable
        onPress={onPress}
        style={{
          minWidth: 120,
          minHeight: 36,
          borderRadius: 9,
          backgroundColor: accentFill,
          opacity: disabled ? 0.45 : 1,
          justifyContent: "center",
          alignItems: "center",
          paddingVertical: 7,
          paddingHorizontal: 16,
          marginRight: 12,
        }}
      >
        <Text
          style={{
            fontSize: 14,
            lineHeight: 19,
            fontWeight: "bold",
            color: onAccent,
            textAlign: "center",
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  function secondaryButton(
    label: string,
    onPress: () => void,
    last?: boolean,
  ): React.ReactElement {
    return (
      <Pressable
        onPress={onPress}
        style={{
          minWidth: 120,
          minHeight: 36,
          borderRadius: 9,
          backgroundColor: palette.card,
          borderWidth: 1,
          borderColor: palette.sep,
          justifyContent: "center",
          alignItems: "center",
          paddingVertical: 7,
          paddingHorizontal: 16,
          marginRight: last ? 0 : 12,
        }}
      >
        <Text
          style={{
            fontSize: 14,
            lineHeight: 19,
            fontWeight: "bold",
            color: palette.text,
            textAlign: "center",
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  // Mockup .segmented: seg track radius 10 padding 2.5, segments
  // radius 8 padding 5px 14px; the on segment is the raised seg-on
  // fill, or the accent fill for the mockup's accent-on controls
  // (provider, channel, display mode).
  function segmentedControl(
    options: { label: string; value: string }[],
    current: string,
    onSelect: (value: string) => void,
    accentOn?: boolean,
  ): React.ReactElement {
    return (
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          backgroundColor: palette.seg,
          borderRadius: 10,
          padding: 2.5,
        }}
      >
        {options.map((o) => {
          const active = current === o.value;
          return (
            <Pressable
              key={o.value}
              onPress={() => onSelect(o.value)}
              style={{
                minHeight: 30,
                borderRadius: 8,
                backgroundColor: active
                  ? accentOn
                    ? accentFill
                    : palette.segOn
                  : "transparent",
                justifyContent: "center",
                alignItems: "center",
                paddingVertical: 5,
                paddingHorizontal: 14,
                marginRight: 2,
              }}
            >
              <Text
                style={{
                  fontSize: 13.5,
                  lineHeight: 18,
                  fontWeight: "bold",
                  color: active ? (accentOn ? onAccent : palette.text) : palette.text2,
                  textAlign: "center",
                }}
              >
                {o.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    );
  }

  // A discrete option pill (display modes): segmented geometry,
  // accent when active.
  function optionPill(
    label: string,
    active: boolean,
    onPress: () => void,
  ): React.ReactElement {
    return (
      <Pressable
        onPress={onPress}
        style={{
          minHeight: 32,
          borderRadius: 8,
          backgroundColor: active ? accentFill : palette.seg,
          justifyContent: "center",
          alignItems: "center",
          marginRight: 8,
          marginTop: 8,
          paddingVertical: 5,
          paddingHorizontal: 14,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Text
            style={{
              fontSize: 13.5,
              lineHeight: 18,
              fontWeight: "bold",
              color: active ? onAccent : palette.text2,
              textAlign: "center",
            }}
          >
            {label.replace(/ \u2605$/, "")}
          </Text>
          {label.endsWith(" \u2605") ? (
            <VectorIcon
              name="star"
              size={12}
              color={active ? onAccent : palette.text2}
              style={{ marginLeft: 5 }}
            />
          ) : null}
        </View>
      </Pressable>
    );
  }

  // Wi-Fi signal strength (MCI wifi-strength-1..4; the outline
  // glyph at zero bars — no usable signal).
  function signalBars(bars: number): React.ReactElement {
    return (
      <VectorIconMCI
        name={bars > 0 ? "wifi-strength-" + bars : "wifi-strength-outline"}
        size={18}
        color={palette.text}
      />
    );
  }

  // One sidebar nav row (mockup .nav-item): 27px gradient tile
  // with a white glyph, label 14px; active is the accent fill
  // with white text.
  function tileContent(item: NavItem): React.ReactElement {
    const icon =
      item.symbol !== undefined
        ? { name: SYMBOL_ICONS[item.symbol] ?? "ellipse" }
        : PANE_ICONS[item.id];
    if (icon !== undefined && "mci" in icon && icon.mci) {
      return <VectorIconMCI name={icon.name} size={16} color="#ffffff" />;
    }
    return (
      <VectorIcon name={icon?.name ?? "ellipse"} size={16} color="#ffffff" />
    );
  }

  function navRow(item: NavItem): React.ReactElement {
    const active = pane === item.id;
    return (
      <Pressable
        key={item.id}
        onPress={() => selectPane(item.id)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          minHeight: 36,
          borderRadius: 9,
          paddingVertical: 6,
          paddingHorizontal: 8,
          backgroundColor: active ? accentFill : "transparent",
        }}
      >
        <View
          style={{
            width: 27,
            height: 27,
            borderRadius: 7,
            backgroundColor: item.tile[1],
            backgroundImage:
              "linear-gradient(145deg, " + item.tile[0] + ", " + item.tile[1] + ")",
            justifyContent: "center",
            alignItems: "center",
            marginRight: 10,
          }}
        >
          {tileContent(item)}
        </View>
        <Text
          style={{
            fontSize: 14,
            lineHeight: 19,
            color: active ? "#ffffff" : palette.text,
            flex: 1,
          }}
        >
          {item.label}
        </Text>
      </Pressable>
    );
  }

  // Mockup .row: label left (14.5/550), value right (14, text2),
  // 13px/16px padding, separator above except the first row.
  function aboutRow(label: string, value: string, first: boolean): React.ReactElement {
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          minHeight: 52,
          paddingVertical: 13,
          paddingHorizontal: 16,
          borderTopWidth: first ? 0 : 1,
          borderTopColor: palette.sep,
        }}
      >
        <Text
          style={{
            fontSize: 14.5,
            lineHeight: 19,
            fontWeight: "bold",
            color: palette.text,
            flex: 1,
          }}
        >
          {label}
        </Text>
        <Text
          style={{
            fontSize: 14,
            lineHeight: 19,
            color: palette.text2,
            textAlign: "right",
            flexShrink: 1,
          }}
        >
          {value}
        </Text>
      </View>
    );
  }

  // An honest placeholder pane: a heading that says the setting is
  // not available yet, and why — never a control with nothing
  // behind it (the mockup's fake switches for these panes are not
  // ported).
  // One labelled switch row (Accessibility/Privacy): label +
  // description left, the mockup switch right; the whole row is
  // not pressable — the switch is the control, like Focus/Mute.
  function toggleRow(def: ToggleDef, first: boolean): React.ReactElement {
    const on = toggleSettings[def.key] === true;
    return (
      <View
        key={def.key}
        style={{
          flexDirection: "row",
          alignItems: "center",
          paddingTop: first ? 0 : 12,
          marginTop: first ? 0 : 12,
          borderTopWidth: first ? 0 : 1,
          borderTopColor: palette.sep,
        }}
      >
        <View style={{ flex: 1, marginRight: 16 }}>
          <Text style={{ fontSize: 14, lineHeight: 19, color: palette.text }}>
            {def.label}
          </Text>
          <Text style={{ fontSize: 12.5, lineHeight: 17, color: palette.text2 }}>
            {def.desc}
          </Text>
        </View>
        {toggleSwitch(on, () => setToggleSetting(def.key, !on))}
      </View>
    );
  }

  // Wi-Fi network row (mockup .net-row): signal bars, SSID with
  // Connected/Known suffix, connected check in the accent,
  // Secured/Open at the trailing edge. The tap logic is unchanged
  // — a saved secured network tries its stored password first and
  // prompts only if that fails; an unsaved secured network
  // prompts; an open network connects directly.
  function networkRow(n: WifiNetwork, first: boolean): React.ReactElement {
    const isConnected = wifi.available && wifi.ssid === n.ssid;
    return (
      <Pressable
        key={n.ssid}
        onPress={async () => {
          if (isConnected) return;
          if (n.secured && !n.saved) {
            setSelected(n.ssid);
            setPassword("");
            setWifiUsername("");
          } else if (n.secured) {
            const ok = await connectWifi(n.ssid, "");
            if (!ok) {
              setSelected(n.ssid);
              setPassword("");
              setWifiUsername("");
            }
          } else {
            void connectWifi(n.ssid, "");
          }
        }}
        style={{
          flexDirection: "row",
          alignItems: "center",
          minHeight: 52,
          paddingVertical: 13,
          paddingHorizontal: 16,
          borderTopWidth: first ? 0 : 1,
          borderTopColor: palette.sep,
        }}
      >
        {signalBars(signalBarsFor(n.signal))}
        <Text
          style={{
            fontSize: 14.5,
            lineHeight: 19,
            fontWeight: "bold",
            color: palette.text,
            flex: 1,
            marginLeft: 12,
          }}
        >
          {n.ssid}
          {isConnected ? " · Connected" : n.saved ? " · Known" : ""}
        </Text>
        {isConnected ? (
<VectorIcon name="checkmark" size={16} color={accentFill} style={{ marginRight: 8 }} />
        ) : null}
        <Text style={{ fontSize: 12.5, lineHeight: 17, color: palette.text2 }}>
          {n.akm === "enterprise" ? "Enterprise" : n.secured ? "Secured" : "Open"}
        </Text>
      </Pressable>
    );
  }

  // Inline password expansion below the selected network (mockup
  // .join-box): the secret field with its eye, Cancel / Connect.
  // Connect stays disabled until a password is typed — an empty
  // password used to reach the CLI as a password-less connect,
  // which saved an OPEN entry for the secured SSID and trapped
  // every later attempt.
  function passwordPrompt(n: WifiNetwork): React.ReactElement {
    const ssid = n.ssid;
    const enterprise = n.akm === "enterprise";
    const canConnect =
      password.length > 0 && (!enterprise || wifiUsername.trim().length > 0);
    const fieldStyle = {
      height: 40,
      backgroundColor: palette.field,
      borderWidth: 1,
      borderColor: palette.fieldBorder,
      borderRadius: 10,
      paddingLeft: 12,
      paddingRight: 12,
      marginTop: 10,
      fontSize: 14,
      color: palette.text,
    };
    return (
      <View
        style={{
          paddingVertical: 14,
          paddingHorizontal: 16,
          borderTopWidth: 1,
          borderTopColor: palette.sep,
        }}
      >
        <Text
          style={{
            fontSize: 15,
            lineHeight: 20,
            fontWeight: "bold",
            color: palette.text,
          }}
        >
          {enterprise ? "Sign in to " + ssid : "Password for " + ssid}
        </Text>
        {enterprise ? (
          <React.Fragment>
            <Text
              style={{
                fontSize: 12.5,
                lineHeight: 18,
                color: palette.text2,
                marginTop: 6,
              }}
            >
              Enter your username and password for this network.
            </Text>
            <TextInput
              value={wifiUsername}
              onChangeText={setWifiUsername}
              placeholder="Username"
              placeholderTextColor={palette.text3}
              accessibilityLabel="Wi-Fi username"
              autoCapitalize="none"
              autoCorrect={false}
              style={fieldStyle}
            />
          </React.Fragment>
        ) : null}
        <SecretField
          key={"wifi-" + ssid}
          value={password}
          onChangeText={setPassword}
          placeholder="Password"
          label="Wi-Fi password"
          palette={palette}
          accent={accentFill}
          resetKey={pane}
          marginTop={10}
        />
        <Text
          style={{
            fontSize: 12.5,
            lineHeight: 18,
            color: palette.text2,
            marginTop: 8,
          }}
        >
          The password is saved on this device, so the network reconnects without asking
          again.
        </Text>
        {enterprise ? (
          <React.Fragment>
            <View style={{ flexDirection: "row", marginTop: 12 }}>
              {(["peap", "ttls"] as const).map((method) => (
                <Pressable
                  key={method}
                  onPress={() => setWifiEap(method)}
                  style={{
                    minWidth: 96,
                    minHeight: 36,
                    borderRadius: 9,
                    backgroundColor: wifiEap === method ? accentFill : palette.card,
                    borderWidth: 1,
                    borderColor: palette.sep,
                    justifyContent: "center",
                    alignItems: "center",
                    paddingVertical: 7,
                    paddingHorizontal: 16,
                    marginRight: method === "peap" ? 12 : 0,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 14,
                      lineHeight: 19,
                      fontWeight: "bold",
                      color: wifiEap === method ? onAccent : palette.text,
                    }}
                  >
                    {method.toUpperCase()}
                  </Text>
                </Pressable>
              ))}
            </View>
            <TextInput
              value={wifiDomain}
              onChangeText={setWifiDomain}
              placeholder="Domain (optional)"
              placeholderTextColor={palette.text3}
              accessibilityLabel="Wi-Fi domain"
              autoCapitalize="none"
              autoCorrect={false}
              style={fieldStyle}
            />
            <TextInput
              value={wifiCaCert}
              onChangeText={setWifiCaCert}
              placeholder="CA certificate path (optional)"
              placeholderTextColor={palette.text3}
              accessibilityLabel="Wi-Fi CA certificate path"
              autoCapitalize="none"
              autoCorrect={false}
              style={fieldStyle}
            />
            <Text
              style={{
                fontSize: 12.5,
                lineHeight: 18,
                color: palette.text2,
                marginTop: 8,
              }}
            >
              The server certificate isn't verified unless a CA certificate is set.
            </Text>
          </React.Fragment>
        ) : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", marginTop: 12 }}>
          {secondaryButton("Cancel", () => {
            setSelected("");
            setPassword("");
            setWifiUsername("");
          })}
          <Pressable
            onPress={() => {
              if (!canConnect) return;
              void connectWifi(
                ssid,
                password,
                enterprise
                  ? {
                      identity: wifiUsername.trim(),
                      eap: wifiEap,
                      domain: wifiDomain.trim() || undefined,
                      caCert: wifiCaCert.trim() || undefined,
                    }
                  : undefined,
              );
            }}
            style={{
              minWidth: 120,
              minHeight: 36,
              borderRadius: 9,
              backgroundColor: accentFill,
              opacity: !canConnect || connecting ? 0.45 : 1,
              justifyContent: "center",
              alignItems: "center",
              paddingVertical: 7,
              paddingHorizontal: 16,
            }}
          >
            <Text
              style={{
                fontSize: 14,
                lineHeight: 19,
                fontWeight: "bold",
                color: onAccent,
                textAlign: "center",
              }}
            >
              {connecting === ssid ? "Connecting…" : "Connect"}
            </Text>
          </Pressable>
        </View>
      </View>
    );
  }

  // A wallpaper style thumbnail (mockup .wall-thumb): 72px tall,
  // gradient fill, name bottom-left, accent border when active.
  // The eight real styles map onto gradient families in the
  // mockup's aurora/ember/forest language; the name is the label.
  const WALLPAPER_GRADIENTS: Record<string, [string, string, string]> = {
    default: ["#8b5cf6", "#141a38", "#0b0e1d"],
    solid: ["#3a3a44", "#23232f", "#17171e"],
    cosmic: ["#7c3aed", "#1a2150", "#0b0e1d"],
    minimal: ["#67e8f9", "#0d3040", "#071620"],
    macos: ["#2fb9ff", "#1a2150", "#0b0e1d"],
    "macos-light": ["#a5c8ff", "#e3e9fb", "#c9d4f2"],
    frost: ["#bae6fd", "#164e63", "#082f49"],
    glow: ["#ff9f0a", "#33143c", "#160a1e"],
  };

  function wallpaperStyleCard(label: string, value: string): React.ReactElement {
    const active = wallpaperStyle === value;
    const g = WALLPAPER_GRADIENTS[value] ?? WALLPAPER_GRADIENTS.default;
    return (
      <Pressable
        key={value}
        onPress={() => setWallpaperStyleTo(value)}
        style={{
          width: "31%",
          height: 72,
          borderRadius: 11,
          borderWidth: 2,
          borderColor: active ? accentFill : "transparent",
          backgroundColor: g[2],
          backgroundImage:
            "linear-gradient(150deg, " + g[0] + ", " + g[1] + " 55%, " + g[2] + ")",
          marginRight: 8,
          marginTop: 12,
          overflow: "hidden",
        }}
      >
        <View style={{ flex: 1, justifyContent: "flex-end", padding: 9 }}>
          <Text
            style={{
              fontSize: 11.5,
              lineHeight: 15,
              fontWeight: "bold",
              color: "#ffffff",
            }}
          >
            {label}
          </Text>
        </View>
      </Pressable>
    );
  }

  // A round swatch (mockup .swatch): 34px circle, white tick and
  // a 2.5px ring in its own colour when active. The 44px wrapper
  // keeps layout still when the ring appears.
  function roundSwatch(
    name: string,
    fill: string,
    active: boolean,
    onPress: () => void,
  ): React.ReactElement {
    return (
      <Pressable
        key={name}
        accessibilityLabel={name}
        onPress={onPress}
        style={{
          width: 44,
          height: 44,
          borderRadius: 22,
          borderWidth: active ? 2.5 : 0,
          borderColor: fill,
          justifyContent: "center",
          alignItems: "center",
          marginRight: 4,
          marginTop: 4,
        }}
      >
        <View
          style={{
            width: 34,
            height: 34,
            borderRadius: 17,
            backgroundColor: fill,
            backgroundImage: "linear-gradient(145deg, " + fill + "cc, " + fill + ")",
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          {active ? (
<VectorIcon name="checkmark" size={15} color="#ffffff" />
          ) : null}
        </View>
      </Pressable>
    );
  }

  function wallpaperColorSwatch(name: string, value: string): React.ReactElement {
    return roundSwatch(name, value, wallpaperColor === value, () =>
      setWallpaperColorTo(value),
    );
  }

  function accentSwatch(name: string, value: string, fill: string): React.ReactElement {
    return roundSwatch(name, fill, accent === value, () => setAccentTo(value));
  }

  // Mockup .theme-card: a mini window preview (sidebar pills +
  // main bars, the selected pill and last bar in the accent),
  // name below with an accent check circle when active, accent
  // border + ring on the card.
  function themeCard(pick: "light" | "dark", label: string): React.ReactElement {
    const active = themeMode === pick;
    const dark = pick === "dark";
    const pillDots = ["rgba(255,255,255,0.9)", "#0a84ff", "#ff9f0a", "#30d158"];
    const barWidths = ["55%", "88%", "72%", "40%"];
    return (
      <Pressable
        key={pick}
        accessibilityLabel={label + " theme"}
        onPress={() => setThemeModeTo(pick)}
        style={{
          flex: 1,
          borderRadius: 14,
          borderWidth: 2,
          borderColor: active ? accentFill : palette.sep,
          backgroundColor: palette.card,
          padding: 12,
          marginRight: pick === "light" ? 14 : 0,
        }}
      >
        <View
          style={{
            height: 104,
            borderRadius: 9,
            overflow: "hidden",
            flexDirection: "row",
            backgroundColor: dark ? "#1c1c28" : "#e9e9f2",
            backgroundImage: dark
              ? "linear-gradient(150deg, #2b2b3d, #1c1c28)"
              : "linear-gradient(150deg, #ffffff, #e9e9f2)",
          }}
        >
          <View
            style={{
              width: "34%",
              paddingVertical: 9,
              paddingHorizontal: 8,
              backgroundColor: dark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.05)",
            }}
          >
            {pillDots.map((dot, i) => (
              <View
                key={i}
                style={{
                  height: 15,
                  borderRadius: 5,
                  flexDirection: "row",
                  alignItems: "center",
                  paddingHorizontal: 5,
                  marginTop: i === 0 ? 0 : 6,
                  backgroundColor: i === 0 ? accentFill : "transparent",
                }}
              >
                <View
                  style={{
                    width: 9,
                    height: 9,
                    borderRadius: 3,
                    backgroundColor: dot,
                    marginRight: 5,
                  }}
                />
                <View
                  style={{
                    flex: 1,
                    height: 5,
                    borderRadius: 99,
                    backgroundColor:
                      i === 0
                        ? "rgba(255,255,255,0.85)"
                        : dark
                          ? "rgba(255,255,255,0.24)"
                          : "rgba(0,0,0,0.2)",
                  }}
                />
              </View>
            ))}
          </View>
          <View style={{ flex: 1, paddingVertical: 11, paddingHorizontal: 10 }}>
            {barWidths.map((w, i) => (
              <View
                key={i}
                style={{
                  width: w,
                  height: 7,
                  borderRadius: 99,
                  marginTop: i === 0 ? 0 : 7,
                  backgroundColor:
                    i === 3
                      ? accentFill
                      : dark
                        ? "rgba(255,255,255,0.24)"
                        : "rgba(0,0,0,0.2)",
                }}
              />
            ))}
          </View>
        </View>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            marginTop: 11,
          }}
        >
          <Text
            style={{
              fontSize: 14.5,
              lineHeight: 19,
              fontWeight: "bold",
              color: palette.text,
              flex: 1,
            }}
          >
            {label}
          </Text>
          {active ? (
            <View
              style={{
                width: 21,
                height: 21,
                borderRadius: 11,
                backgroundColor: accentFill,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
<VectorIcon name="checkmark" size={11} color="#ffffff" />
            </View>
          ) : null}
        </View>
      </Pressable>
    );
  }

  // Displays (HDMI P5): one card per output — the name, the mode
  // in effect, and the mode pills. The primary output is
  // read-only — its mode is fixed at startup — and its scale is
  // shown read-only (live per-output scale is C2/C3 work).
  function displayOutputSection(output: DisplayOutputInfo): React.ReactElement {
    const current = output.mode_w + "x" + output.mode_h;
    const remembered = displayOutputsPref[output.name];
    return (
      <View key={output.name}>
        {card(
          <>
            <Text
              style={{
                fontSize: 14.5,
                lineHeight: 19,
                fontWeight: "bold",
                color: palette.text,
              }}
            >
              {output.name}
              {output.primary ? " — primary display" : ""}
            </Text>
            <Text
              style={{
                fontSize: 14,
                lineHeight: 20,
                color: palette.text,
                marginTop: 4,
              }}
            >
              {current} @ {output.refresh} Hz · scale {output.scale}
              {output.primary ? " · mode is fixed" : ""}
              {!output.primary && remembered && remembered !== current
                ? " · remembered " + remembered + " (applies on extend)"
                : ""}
            </Text>
            {!output.primary && output.modes.length > 0 ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
                {output.modes.map((m) => {
                  const label = m.w + "x" + m.h + (m.preferred ? " \u2605" : "");
                  const active = m.w === output.mode_w && m.h === output.mode_h;
                  return (
                    <View key={m.w + "x" + m.h + "@" + m.refresh}>
                      {optionPill(label, active, () =>
                        setDisplayOutputTo(output.name, m.w, m.h),
                      )}
                    </View>
                  );
                })}
              </View>
            ) : null}
            {!output.primary ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
                {optionPill("Make Primary", false, () =>
                  setDisplayPrimaryTo(output.name),
                )}
              </View>
            ) : null}
            {!output.primary && output.modes.length === 0 ? (
              <Text
                style={{
                  fontSize: 12.5,
                  lineHeight: 18,
                  color: palette.text2,
                  marginTop: 4,
                }}
              >
                No modes reported for this display.
              </Text>
            ) : null}
          </>,
        )}
      </View>
    );
  }

  // ---- Panes ----
  const connectedSsid =
    wifi.available && wifi.ssid && wifi.ssid !== "none" ? wifi.ssid : "";

  function renderAboutPane(): React.ReactElement {
    return (
      <View>
        {paneTitle(
          "About This SevynOS",
          "This device and the SevynOS build it's running.",
        )}
        {cardFlush(
          <>
            <View
              style={{
                alignItems: "center",
                paddingTop: 34,
                paddingBottom: 26,
                paddingHorizontal: 20,
              }}
            >
              <View
                style={{
                  width: 92,
                  height: 92,
                  borderRadius: 26,
                  backgroundColor: accentFill,
                  backgroundImage:
                    "linear-gradient(145deg, " +
                    accentFill +
                    "cc, " +
                    accentFill +
                    " 55%, " +
                    accentFill +
                    ")",
                  justifyContent: "center",
                  alignItems: "center",
                  marginBottom: 16,
                }}
              >
                <Text
                  style={{
                    fontSize: 52,
                    lineHeight: 60,
                    fontWeight: "bold",
                    color: "#ffffff",
                    textAlign: "center",
                  }}
                >
                  7
                </Text>
              </View>
              <Text
                style={{
                  fontSize: 25,
                  lineHeight: 31,
                  fontWeight: "bold",
                  color: palette.text,
                  textAlign: "center",
                }}
              >
                SevynOS
              </Text>
              <Text
                style={{
                  fontSize: 14,
                  lineHeight: 20,
                  color: palette.text2,
                  marginTop: 4,
                  textAlign: "center",
                }}
              >
                {about?.deviceDescription ?? about?.osVersion ?? ABOUT_UNKNOWN}
              </Text>
            </View>
            {aboutRow("Device", about?.deviceName ?? ABOUT_UNKNOWN, false)}
            {aboutRow("OS version", about?.osVersion ?? ABOUT_UNKNOWN, false)}
            {aboutRow("Processor", about?.processor ?? ABOUT_UNKNOWN, false)}
            {aboutRow("Graphics", about?.graphics ?? ABOUT_UNKNOWN, false)}
            {aboutRow("Memory", about?.memory ?? ABOUT_UNKNOWN, false)}
            {aboutRow("Startup disk", about?.startupDisk ?? ABOUT_UNKNOWN, false)}
            {aboutRow("Serial", about?.serial ?? ABOUT_UNKNOWN, false)}
          </>,
        )}
        {cardFlush(
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: 16,
              paddingVertical: 13,
            }}
          >
            <View style={{ flexShrink: 1, paddingRight: 12 }}>
              <Text style={{ fontSize: 14, lineHeight: 19, color: palette.text }}>
                Reopen apps on startup
              </Text>
              <Text style={{ fontSize: 12.5, lineHeight: 17, color: palette.text2 }}>
                Apps that were open when you shut down reopen after login.
              </Text>
            </View>
            {toggleSwitch(sessionRestore, () => {
              const next = !sessionRestore;
              const { code } = runCli(
                "sevyn settings set sessionRestore " + (next ? "1" : "0"),
              );
              if (code === 0) setSessionRestore(next);
            })}
          </View>,
        )}
        <Text
          style={{
            fontSize: 12.5,
            lineHeight: 19,
            color: palette.text2,
            marginTop: 9,
            marginLeft: 4,
          }}
        >
          Settings ships in the system image, so Wi-Fi, passcode, and update controls
          exist on a fresh install with no network.
        </Text>
      </View>
    );
  }

  function renderWifiPane(): React.ReactElement {
    return (
      <View>
        {paneTitle(
          "Wi-Fi",
          "Join networks and manage your connection. Passwords stay masked until you tap the eye.",
        )}
        {fwState.needsDownload
          ? card(
              <>
                <Text
                  style={{
                    fontSize: 14.5,
                    lineHeight: 19,
                    fontWeight: "bold",
                    color: palette.text,
                  }}
                >
                  Wi-Fi firmware needed
                </Text>
                <Text
                  style={{
                    fontSize: 12.5,
                    lineHeight: 18,
                    color: palette.text2,
                    marginTop: 4,
                    marginBottom: 12,
                  }}
                >
                  {fwState.chip === "bcm4360"
                    ? "This MacBook Air's Wi-Fi chip needs a Broadcom driver SevynOS can't bundle. Download it now (ethernet or phone tether connected) and it builds on this device; Wi-Fi will be 2.4 + 5 GHz." +
                      (fwState.persistent
                        ? ""
                        : " Try mode keeps nothing on disk, so this lasts for this session only.")
                    : "This MacBook's Wi-Fi chip needs Broadcom firmware SevynOS can't bundle. Download it now (ethernet connected); Wi-Fi will be 2.4 GHz only."}
                </Text>
                {primaryButton(
                  fwInstalling
                    ? "Downloading…"
                    : fwState.chip === "bcm4360"
                      ? "Download driver"
                      : "Download firmware",
                  () => void installWifiFirmware(),
                  fwInstalling,
                )}
              </>,
            )
          : null}
        {wifi.captive === "yes" && connectedSsid
          ? card(
              <>
                <Text
                  style={{
                    fontSize: 14.5,
                    lineHeight: 19,
                    fontWeight: "bold",
                    color: palette.text,
                  }}
                >
                  Sign-in required
                </Text>
                <Text
                  style={{
                    fontSize: 12.5,
                    lineHeight: 18,
                    color: palette.text2,
                    marginTop: 4,
                    marginBottom: 12,
                  }}
                >
                  Sign-in required — this network needs you to sign in before internet
                  works.
                </Text>
                <View style={{ flexDirection: "row" }}>
                  {primaryButton("Sign in", () => {
                    if (wifi.portal) Sevyn.launchApp("browser", wifi.portal);
                  })}
                  {secondaryButton(
                    captiveChecking ? "Checking…" : "Check again",
                    () => void checkCaptive(),
                    true,
                  )}
                </View>
              </>,
            )
          : null}
        {card(
          <>
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <View
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 4,
                  backgroundColor: connectedSsid ? "#30d158" : palette.text3,
                  marginRight: 12,
                }}
              />
              <View style={{ flex: 1 }}>
                <Text
                  style={{
                    fontSize: 14.5,
                    lineHeight: 19,
                    fontWeight: "bold",
                    color: palette.text,
                  }}
                >
                  {connectedSsid || "Wi-Fi"}
                </Text>
                <Text
                  style={{
                    fontSize: 12.5,
                    lineHeight: 18,
                    color: palette.text2,
                    marginTop: 2,
                  }}
                >
                  {wifiStatusLine()}
                </Text>
              </View>
            </View>
            <View style={{ flexDirection: "row", marginTop: 14 }}>
              {primaryButton(
                scanning ? "Scanning…" : "Scan",
                () => void scanWifi(),
                scanning,
              )}
              {connectedSsid
                ? secondaryButton("Disconnect", () => void disconnectWifi())
                : null}
              {connectedSsid
                ? secondaryButton("Forget", () => void forgetWifi(connectedSsid), true)
                : null}
            </View>
          </>,
        )}
        {sectionLabel("Networks")}
        {networks.length > 0
          ? cardFlush(
              <>
                {networks.map((n, i) => (
                  <React.Fragment key={n.ssid}>
                    {networkRow(n, i === 0)}
                    {n.ssid === selected ? passwordPrompt(n) : null}
                  </React.Fragment>
                ))}
              </>,
            )
          : card(
              <Text style={{ fontSize: 12.5, lineHeight: 18, color: palette.text2 }}>
                {wifiMessage === ""
                  ? "No networks in range yet — this list refreshes automatically."
                  : wifiMessage}
              </Text>,
            )}
      </View>
    );
  }

  function bluetoothDeviceRow(
    device: BluetoothDevice,
    first: boolean,
  ): React.ReactElement {
    const busy = btBusyAddr === device.addr;
    // Device type (gamepad.ts): BlueZ Icon=input-gaming when the
    // CLI emits it, else a labeled name heuristic for controllers.
    const type = bluetoothDeviceType(device);
    const isController = type.kind === "controller";
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: 16,
          paddingVertical: 12,
          borderTopWidth: first ? 0 : 1,
          borderTopColor: palette.sep,
        }}
      >
        <View
          style={{
            width: 36,
            height: 36,
            borderRadius: 10,
            backgroundColor: isController ? accentFill : palette.seg,
            justifyContent: "center",
            alignItems: "center",
            marginRight: 12,
          }}
        >
          <VectorIcon
            name={bluetoothKindIcon(type.kind)}
            size={19}
            color={isController ? onAccent : palette.text2}
          />
          <View
            style={{
              position: "absolute",
              right: -2,
              bottom: -2,
              width: 10,
              height: 10,
              borderRadius: 5,
              borderWidth: 2,
              borderColor: palette.card,
              backgroundColor: device.connected ? "#30d158" : palette.text3,
            }}
          />
        </View>
        <View style={{ flex: 1, marginRight: 12 }}>
          <Text
            style={{
              fontSize: 14.5,
              lineHeight: 19,
              fontWeight: "bold",
              color: palette.text,
            }}
          >
            {device.name}
          </Text>
          <Text
            style={{
              fontSize: 12.5,
              lineHeight: 18,
              color: palette.text2,
              marginTop: 2,
            }}
          >
            {type.kind !== "unknown" ? type.label + " · " : ""}
            {device.connected ? "Connected" : device.paired ? "Paired" : "Not paired"}
            {device.battery !== undefined && device.battery !== null
              ? " · " + batteryLabel(device.battery)
              : ""}{" "}
            · {device.addr}
          </Text>
        </View>
        {device.battery !== undefined && device.battery !== null ? (
          <VectorIcon
            name={batteryIconName(device.battery)}
            size={20}
            color={palette.text2}
            style={{ marginRight: 12 }}
          />
        ) : null}
        {device.connected
          ? secondaryButton(
              busy ? "…" : "Disconnect",
              () => void bluetoothDeviceAction(device, "disconnect"),
            )
          : device.paired
            ? secondaryButton(
                busy ? "…" : "Connect",
                () => void bluetoothDeviceAction(device, "connect"),
              )
            : primaryButton(
                busy ? "Pairing…" : "Pair",
                () => void bluetoothDeviceAction(device, "pair"),
                busy,
              )}
        {device.paired
          ? secondaryButton(
              "Forget",
              () => void bluetoothDeviceAction(device, "forget"),
              true,
            )
          : null}
      </View>
    );
  }

  function renderBluetoothPane(): React.ReactElement {
    return (
      <View>
        {paneTitle(
          "Bluetooth",
          "Pair headphones, speakers, keyboards, mice and game controllers. Audio devices take over sound output when they connect.",
        )}
        {card(
          <>
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <View
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 4,
                  backgroundColor:
                    bluetooth.available && bluetooth.power ? "#30d158" : palette.text3,
                  marginRight: 12,
                }}
              />
              <View style={{ flex: 1 }}>
                <Text
                  style={{
                    fontSize: 14.5,
                    lineHeight: 19,
                    fontWeight: "bold",
                    color: palette.text,
                  }}
                >
                  Bluetooth
                </Text>
                <Text
                  style={{
                    fontSize: 12.5,
                    lineHeight: 18,
                    color: palette.text2,
                    marginTop: 2,
                  }}
                >
                  {bluetoothStatusLine()}
                </Text>
              </View>
              {bluetooth.available
                ? toggleSwitch(bluetooth.power, () => void toggleBluetoothPower())
                : null}
            </View>
            {bluetooth.available && bluetooth.power ? (
              <View style={{ flexDirection: "row", marginTop: 14 }}>
                {primaryButton(
                  btScanning ? "Scanning…" : "Scan for devices",
                  () => void scanBluetooth(),
                  btScanning,
                )}
                {btDevices.some(
                  (d) => bluetoothDeviceType(d).kind === "controller",
                )
                  ? secondaryButton("Controller test", () =>
                      selectPane("controllers"),
                    )
                  : null}
              </View>
            ) : null}
          </>,
        )}
        {sectionLabel("Devices")}
        {btDevices.length > 0
          ? cardFlush(
              <>
                {btDevices.map((d, i) => (
                  <React.Fragment key={d.addr}>
                    {bluetoothDeviceRow(d, i === 0)}
                  </React.Fragment>
                ))}
              </>,
            )
          : card(
              <Text style={{ fontSize: 12.5, lineHeight: 18, color: palette.text2 }}>
                {bluetooth.available && bluetooth.power
                  ? "No devices yet. Scan above, then pair."
                  : "Turn Bluetooth on to see nearby devices."}
              </Text>,
            )}
      </View>
    );
  }

  // Controllers: connected pads with battery, a live button/stick
  // test for the selected pad (polled in the effect above), a
  // rumble test through the CLI, and the pairing shortcut. No pad
  // and no support are different states and read differently.
  function renderControllersPane(): React.ReactElement {
    const selectedPad =
      gamepads.find((p) => p.index === gamepadSelected) ?? gamepads[0];
    const stickWell = (label: string, x: number, y: number): React.ReactElement => (
      <View style={{ alignItems: "center", marginRight: 20 }}>
        <View
          style={{
            width: 104,
            height: 104,
            borderRadius: 52,
            backgroundColor: palette.seg,
            borderWidth: 1,
            borderColor: palette.sep,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <View
            style={{
              width: 8,
              height: 8,
              borderRadius: 4,
              backgroundColor: palette.text3,
              position: "absolute",
            }}
          />
          <View
            style={{
              width: 26,
              height: 26,
              borderRadius: 13,
              backgroundColor: accentFill,
              position: "absolute",
              left: 39 + Math.round(x * 34),
              top: 39 + Math.round(y * 34),
            }}
          />
        </View>
        <Text
          style={{ fontSize: 12.5, lineHeight: 18, color: palette.text2, marginTop: 8 }}
        >
          {label} · {x.toFixed(2)}, {y.toFixed(2)}
        </Text>
      </View>
    );
    const triggerBar = (label: string, value: number): React.ReactElement => (
      <View style={{ flexDirection: "row", alignItems: "center", marginTop: 10 }}>
        <Text
          style={{
            fontSize: 12.5,
            lineHeight: 18,
            fontWeight: "bold",
            color: palette.text2,
            width: 32,
          }}
        >
          {label}
        </Text>
        <View
          style={{
            flex: 1,
            height: 8,
            borderRadius: 4,
            backgroundColor: palette.seg,
          }}
        >
          <View
            style={{
              width: (String(Math.round(value * 100)) + "%") as `${number}%`,
              height: 8,
              borderRadius: 4,
              backgroundColor: accentFill,
            }}
          />
        </View>
        <Text
          style={{
            fontSize: 12.5,
            lineHeight: 18,
            color: palette.text2,
            width: 44,
            textAlign: "right",
          }}
        >
          {Math.round(value * 100)}%
        </Text>
      </View>
    );
    return (
      <View>
        {paneTitle(
          "Controllers",
          "Xbox, PlayStation and other game controllers work over Bluetooth or USB. The d-pad moves around the dock and launcher, A selects, B goes back, and Guide opens the launcher.",
        )}
        {gamepads.length === 0
          ? card(
              <>
                <View style={{ flexDirection: "row", alignItems: "center" }}>
                  <VectorIcon
                    name="game-controller-outline"
                    size={28}
                    color={palette.text3}
                    style={{ marginRight: 14 }}
                  />
                  <View style={{ flex: 1 }}>
                    <Text
                      style={{
                        fontSize: 14.5,
                        lineHeight: 19,
                        fontWeight: "bold",
                        color: palette.text,
                      }}
                    >
                      {gamepadSource === "unavailable"
                        ? "Controller support is not available on this build yet"
                        : "No controller connected"}
                    </Text>
                    <Text
                      style={{
                        fontSize: 12.5,
                        lineHeight: 18,
                        color: palette.text2,
                        marginTop: 2,
                      }}
                    >
                      {gamepadSource === "unavailable"
                        ? "Neither the controller service nor the sevyn gamepad command answered. Update SevynOS, then check here again."
                        : "Put the controller in pairing mode and pair it in Bluetooth, or plug it in with a USB cable — it will appear here."}
                    </Text>
                  </View>
                </View>
                <View style={{ flexDirection: "row", marginTop: 14 }}>
                  {primaryButton("Pair via Bluetooth", () =>
                    selectPane("bluetooth"),
                  )}
                  {secondaryButton("Refresh", () => void refreshGamepads())}
                </View>
              </>,
            )
          : cardFlush(
              <>
                {gamepads.map((pad, i) => {
                  const active = selectedPad?.index === pad.index;
                  return (
                    <Pressable
                      key={pad.index}
                      onPress={() => setGamepadSelected(pad.index)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        paddingHorizontal: 16,
                        paddingVertical: 12,
                        borderTopWidth: i === 0 ? 0 : 1,
                        borderTopColor: palette.sep,
                        backgroundColor: active ? palette.cardHover : "transparent",
                      }}
                    >
                      <View
                        style={{
                          width: 36,
                          height: 36,
                          borderRadius: 10,
                          backgroundColor: accentFill,
                          justifyContent: "center",
                          alignItems: "center",
                          marginRight: 12,
                        }}
                      >
                        <VectorIcon name="game-controller" size={19} color={onAccent} />
                      </View>
                      <View style={{ flex: 1, marginRight: 12 }}>
                        <Text
                          style={{
                            fontSize: 14.5,
                            lineHeight: 19,
                            fontWeight: "bold",
                            color: palette.text,
                          }}
                        >
                          {gamepadDisplayName(pad)}
                        </Text>
                        <Text
                          style={{
                            fontSize: 12.5,
                            lineHeight: 18,
                            color: palette.text2,
                            marginTop: 2,
                          }}
                        >
                          {pad.connected ? "Connected" : "Not connected"} ·{" "}
                          {batteryLabel(pad.battery)}
                          {active ? " · Testing" : ""}
                        </Text>
                      </View>
                      <VectorIcon
                        name={batteryIconName(pad.battery)}
                        size={20}
                        color={palette.text2}
                      />
                    </Pressable>
                  );
                })}
              </>,
            )}
        {selectedPad ? (
          <>
            {sectionLabel("Test — " + gamepadDisplayName(selectedPad))}
            {card(
              <>
                {gamepadSource === "cli" ? (
                  <Text
                    style={{
                      fontSize: 12.5,
                      lineHeight: 18,
                      color: palette.text2,
                      marginBottom: 12,
                    }}
                  >
                    Live button and stick state is not available from the
                    command-line list on this build — the pad above is real,
                    this test view just cannot see presses yet.
                  </Text>
                ) : null}
                <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
                  {GAMEPAD_BUTTON_NAMES.map((name, i) => {
                    const button = selectedPad.buttons[i];
                    const pressed = button?.pressed === true;
                    return (
                      <View
                        key={name}
                        style={{
                          minWidth: 52,
                          minHeight: 36,
                          borderRadius: 9,
                          backgroundColor: pressed ? accentFill : palette.seg,
                          justifyContent: "center",
                          alignItems: "center",
                          paddingHorizontal: 10,
                          paddingVertical: 7,
                          marginRight: 8,
                          marginBottom: 8,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 13,
                            lineHeight: 18,
                            fontWeight: "bold",
                            color: pressed ? onAccent : palette.text2,
                            textAlign: "center",
                          }}
                        >
                          {name}
                        </Text>
                      </View>
                    );
                  })}
                </View>
                {triggerBar("LT", selectedPad.buttons[6]?.value ?? 0)}
                {triggerBar("RT", selectedPad.buttons[7]?.value ?? 0)}
                <View style={{ flexDirection: "row", marginTop: 18 }}>
                  {stickWell(
                    "Left stick",
                    selectedPad.axes[0] ?? 0,
                    selectedPad.axes[1] ?? 0,
                  )}
                  {stickWell(
                    "Right stick",
                    selectedPad.axes[2] ?? 0,
                    selectedPad.axes[3] ?? 0,
                  )}
                </View>
                <View style={{ flexDirection: "row", marginTop: 18 }}>
                  {primaryButton(
                    gamepadRumbling ? "Rumbling…" : "Test rumble",
                    () => void rumbleGamepad(selectedPad),
                    gamepadRumbling || !selectedPad.connected,
                  )}
                  {secondaryButton("Pair another via Bluetooth", () =>
                    selectPane("bluetooth"),
                  )}
                </View>
              </>,
            )}
          </>
        ) : null}
      </View>
    );
  }

  // Software Update (2026-12-11): the channel picker stays first,
  // then the one-time "Updated to" card, then the state card for
  // whichever mockup state the daemon is in (update-ui.ts derives
  // it). Same states/copy as the reconciler pane.
  function renderChannelPane(): React.ReactElement {
    const nowSec = Math.floor(Date.now() / 1000);
    const local = {
      checking: updateChecking,
      checkFailed: updateCheckFailed,
      stallAckedAt: updateStallAckedAt,
    };
    // Optimistic downloading between the tap and the daemon's
    // first phase publish, so the pane answers the tap immediately.
    const effective: UpdateStatus =
      updateApplyStarted && update.phase === "idle" && !update.restartPending
        ? { ...update, phase: "downloading", applying: true }
        : update;
    const view = deriveUpdateView(effective, local, nowSec);
    const headline = (text: string): React.ReactElement => (
      <Text
        style={{
          fontSize: 16,
          lineHeight: 21,
          fontWeight: "bold",
          color: palette.text,
        }}
      >
        {text}
      </Text>
    );
    const line = (text: string, top: number = 6): React.ReactElement => (
      <Text
        style={{
          fontSize: 13.5,
          lineHeight: 19,
          color: palette.text2,
          marginTop: top,
        }}
      >
        {text}
      </Text>
    );
    const buttons = (row: React.ReactElement): React.ReactElement => (
      <View style={{ flexDirection: "row", marginTop: 14 }}>{row}</View>
    );
    const progressBar = (): React.ReactElement => (
      <View
        style={{
          height: 8,
          borderRadius: 4,
          backgroundColor: palette.seg,
          marginTop: 12,
        }}
      >
        <View
          style={{
            width: (String(Math.max(0, Math.min(100, effective.percent))) +
              "%") as `${number}%`,
            height: 8,
            borderRadius: 4,
            backgroundColor: accentFill,
          }}
        />
      </View>
    );
    const progressLines = (): React.ReactElement => (
      <>
        {progressBar()}
        {line(
          effective.percent +
            "% · " +
            formatMB(effective.bytesDone) +
            " of " +
            formatMB(effective.bytesTotal),
          8,
        )}
        {line(
          formatSpeed(effective.speedBps) +
            (formatEta(effective.bytesDone, effective.bytesTotal, effective.speedBps)
              ? " · " +
                formatEta(effective.bytesDone, effective.bytesTotal, effective.speedBps)
              : ""),
          2,
        )}
      </>
    );
    const changesList = (
      title: string,
      items: string[],
    ): React.ReactElement | null =>
      items.length === 0 ? null : (
        <View style={{ marginTop: 12 }}>
          <Text
            style={{
              fontSize: 13.5,
              lineHeight: 19,
              fontWeight: "bold",
              color: palette.text,
            }}
          >
            {title}
          </Text>
          {items.map((item, i) => (
            <View
              key={i}
              style={{ flexDirection: "row", marginTop: 4, paddingRight: 8 }}
            >
              <Text
                style={{ fontSize: 13.5, lineHeight: 19, color: palette.text2 }}
              >
                {"•  "}
              </Text>
              <Text
                style={{
                  flex: 1,
                  fontSize: 13.5,
                  lineHeight: 19,
                  color: palette.text2,
                }}
              >
                {item}
              </Text>
            </View>
          ))}
        </View>
      );
    const lastCheckedLine = (): string =>
      effective.lastChecked > 0
        ? "Last checked " + formatEpoch(effective.lastChecked)
        : "Not checked yet on this boot";

    let stateCard: React.ReactElement;
    switch (view) {
      case "checking":
        stateCard = card(
          <>
            {headline("Checking for updates…")}
            {line("Asking the " + channelLabel(channel) + " channel what's new.")}
          </>,
        );
        break;
      case "available": {
        const version = effective.available;
        if (updateLaterVersion === version) {
          stateCard = card(
            <>
              {headline("Update " + version + " is available")}
              {line("Download it whenever you're ready — nothing downloads on its own.")}
              {changesList(
                "What's in this update",
                changesFor(effective, version),
              )}
              {buttons(
                primaryButton("Download and Install", () => void downloadAndInstall()),
              )}
            </>,
          );
          break;
        }
        const meta: string[] = [channelLabel(channel)];
        const published = formatPublished(effective.publishedAt);
        if (published !== "") meta.push("published " + published);
        if (effective.downloadBytes > 0) {
          meta.push(formatMB(effective.downloadBytes) + " download");
        }
        stateCard = card(
          <>
            {headline("Update available: " + version)}
            {line(meta.join(" · "))}
            {changesFor(effective, version).length > 0
              ? changesList(
                  "What's in this update",
                  changesFor(effective, version),
                )
              : effective.notes !== ""
                ? line(effective.notes, 10)
                : null}
            {buttons(
              <>
                {primaryButton("Download and Install", () => void downloadAndInstall())}
                {secondaryButton("Later", () => setUpdateLaterVersion(version), true)}
              </>,
            )}
          </>,
        );
        break;
      }
      case "downloading":
        stateCard = card(
          <>
            {headline("Downloading system image…")}
            {progressLines()}
            {changesList(
              "What's in this update",
              changesFor(effective, effective.available),
            )}
            {buttons(secondaryButton("Cancel", () => void cancelUpdate(false), true))}
          </>,
        );
        break;
      case "stalled": {
        const stalledFor = nowSec - effective.lastMovement;
        stateCard = card(
          <>
            {headline("Download stalled")}
            {line(
              "No data for " +
                stalledFor +
                " seconds — the connection may have dropped. SevynOS will keep retrying on its own.",
            )}
            {progressLines()}
            {buttons(
              <>
                {primaryButton("Keep Waiting", () =>
                  setUpdateStallAckedAt(effective.lastMovement),
                )}
                {secondaryButton("Cancel & Retry", () => void cancelUpdate(true), true)}
              </>,
            )}
          </>,
        );
        break;
      }
      case "verifying":
        stateCard = card(
          <>
            {headline("Verifying download…")}
            {line("Checking the signature and fingerprint before anything is installed.")}
            {progressBar()}
            {changesList(
              "What's in this update",
              changesFor(effective, effective.available),
            )}
          </>,
        );
        break;
      case "installing":
        stateCard = card(
          <>
            {headline(
              effective.phase === "esp-sync" ? "Preparing restart…" : "Installing…",
            )}
            {line(
              "Writing the new system to the standby slot. Your current system stays untouched until restart.",
            )}
            {progressBar()}
            {changesList(
              "What's in this update",
              changesFor(effective, effective.available),
            )}
          </>,
        );
        break;
      case "restart-needed": {
        const version =
          effective.available !== "unknown" && effective.available !== "none"
            ? effective.available
            : "";
        stateCard = card(
          <>
            {headline("Update ready")}
            {line(
              (version !== "" ? version + " is installed. " : "") +
                "Restart to finish — SevynOS will keep reminding you with a badge until you do.",
            )}
            {line(restartPendingDetail(effective), 10)}
            {changesList(
              "What's in this update",
              changesFor(effective, version),
            )}
            {buttons(
              <>
                {primaryButton("Restart Now", () => void restartForUpdate())}
                {effective.restartReason === "booted-old-slot"
                  ? secondaryButton(
                      "Repair Boot Partition",
                      () => void repairForUpdate(),
                      true,
                    )
                  : null}
                {updateRestartLater
                  ? null
                  : secondaryButton("Later", () => setUpdateRestartLater(true), true)}
              </>,
            )}
          </>,
        );
        break;
      }
      case "failed":
        stateCard = card(
          <>
            {headline("Update couldn't finish")}
            {line(plainFailure(effective.failure))}
            {effective.failure !== "" ? line("Detail: " + effective.failure, 10) : null}
            {buttons(primaryButton("Try Again", () => void downloadAndInstall()))}
          </>,
        );
        break;
      case "offline":
        stateCard = card(
          <>
            {headline("Couldn't check for updates")}
            {line(
              "No connection right now. " +
                (effective.lastChecked > 0
                  ? "Last successful check: " + formatEpoch(effective.lastChecked) + "."
                  : "No successful check yet."),
            )}
            {updateCheckDetail !== "" ? line("Detail: " + updateCheckDetail, 10) : null}
            {buttons(primaryButton("Check Again", () => void checkForUpdates()))}
          </>,
        );
        break;
      case "fallback":
        stateCard = card(
          <>
            {headline("The update didn't start")}
            {line(
              "SevynOS went back to " +
                (effective.version !== "" ? effective.version : "the previous version") +
                ", which is running now. You can check for updates again whenever you're ready.",
            )}
            {line(
              "Boot attempts: " +
                effective.attempts +
                (effective.booted !== "" && effective.booted !== "?"
                  ? " · running slot " + effective.booted
                  : "") +
                (effective.active !== ""
                  ? " · update slot " + effective.active
                  : ""),
              10,
            )}
            {buttons(primaryButton("Check for Updates", () => void checkForUpdates()))}
          </>,
        );
        break;
      default:
        stateCard = card(
          <>
            {headline("SevynOS is up to date")}
            {line(
              (effective.version !== "" ? "Version " + effective.version + " · " : "") +
                channelLabel(channel) +
                " channel",
            )}
            {line(lastCheckedLine(), 2)}
            {changesList(
              "What's new in " + effective.version,
              changesFor(effective, effective.version),
            )}
            {buttons(primaryButton("Check for Updates", () => void checkForUpdates()))}
          </>,
        );
        break;
    }

    return (
      <View>
        {paneTitle("Software Update", "Check, download and install SevynOS updates.")}
        {card(
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <View style={{ flex: 1, marginRight: 16 }}>
              <Text
                style={{
                  fontSize: 14.5,
                  lineHeight: 19,
                  fontWeight: "bold",
                  color: palette.text,
                }}
              >
                Channel: {channel}
              </Text>
              <Text
                style={{
                  fontSize: 12.5,
                  lineHeight: 18,
                  color: palette.text2,
                  marginTop: 2,
                }}
              >
                Nightly gets every build; Stable gets tested releases.
              </Text>
            </View>
            {segmentedControl(
              [
                { label: "Nightly", value: "nightly" },
                { label: "Stable", value: "stable" },
              ],
              channel,
              (v) => setChannelTo(v),
              true,
            )}
          </View>,
        )}
        {updatedTo !== ""
          ? card(
              <>
                {headline("Updated to " + updatedTo)}
                {line("You're on the latest " + channelLabel(channel) + ".")}
                {changesList(
                  "What's new in " + updatedTo,
                  changesFor(effective, updatedTo),
                )}
              </>,
            )
          : null}
        {stateCard}
      </View>
    );
  }

  function renderDateTimePane(): React.ReactElement {
    return (
      <View>
        {paneTitle("Date & Time", timeStatusLine())}
        {card(
          <>
            {timeState.available ? (
              <Text style={{ fontSize: 14, lineHeight: 20, color: colors.textPrimary }}>
                {timeSyncLine()}
              </Text>
            ) : null}
            {timeState.available && timeState.rtc !== "" ? (
              <Text
                style={{
                  fontSize: 14,
                  lineHeight: 20,
                  color: colors.textPrimary,
                  marginTop: 4,
                }}
              >
                Hardware clock: {timeState.rtc}
              </Text>
            ) : null}
            <View style={{ flexDirection: "row", marginTop: 12 }}>
              {primaryButton(
                syncing ? "Syncing…" : "Sync Now",
                () => void syncTime(),
                syncing,
              )}
            </View>
            <Text
              style={{
                fontSize: 14,
                lineHeight: 20,
                color: colors.textPrimary,
                marginTop: 12,
              }}
            >
              Timezone (IANA name, e.g. America/New_York)
            </Text>
            <TextInput
              value={timezoneInput}
              onChangeText={setTimezoneInput}
              placeholder="America/New_York"
              placeholderTextColor={palette.text3}
              accessibilityLabel="Timezone"
              autoCapitalize="none"
              autoCorrect={false}
              style={{
                height: 40,
                backgroundColor: palette.field,
                borderWidth: 1,
                borderColor: palette.fieldBorder,
                borderRadius: 10,
                paddingLeft: 12,
                paddingRight: 12,
                marginTop: 8,
                fontSize: 14,
                color: palette.text,
              }}
            />
            <View style={{ flexDirection: "row", marginTop: 12 }}>
              {primaryButton("Apply", () => void applyTimezone())}
            </View>
          </>,
        )}
      </View>
    );
  }

  function renderCodePane(): React.ReactElement {
    return (
      <View>
        {paneTitle(
          "Sevyn Code",
          "Diagnostics — read-only status from the Sevyn Code server.",
        )}
        {card(
          <>
            {codeInfo.split("\n").map((line, i) => (
              <Text
                key={i}
                style={{
                  fontSize: 14,
                  lineHeight: 20,
                  color: colors.textPrimary,
                  marginTop: i === 0 ? 0 : 4,
                }}
              >
                {line || " "}
              </Text>
            ))}
          </>,
        )}
      </View>
    );
  }

  function renderRelayPane(): React.ReactElement {
    return (
      <View>
        {paneTitle(
          "AI Relay",
          "Let the cloud agent reach this device over its own tailnet (Tailscale). The device is addressable by its tailnet IP only; the tailnet's ACL decides which nodes may reach it.",
        )}
        {card(
          <>
            <Text style={{ fontSize: 14, lineHeight: 20, color: colors.textPrimary }}>
              Relay:{" "}
              {relay.tailnet !== ""
                ? "on — " +
                  relay.tailnet +
                  (relay.hostname ? " (" + relay.hostname + ")" : "")
                : relay.relay
                  ? "on, reconnecting…"
                  : "off"}
            </Text>
            {relay.relay ? (
              <View style={{ flexDirection: "row", marginTop: 12 }}>
                {secondaryButton("Leave tailnet", () => void leaveRelay(), true)}
              </View>
            ) : (
              <View>
                <TextInput
                  value={loginServer}
                  onChangeText={setLoginServer}
                  placeholder="https://headscale.sevynos.org"
                  placeholderTextColor={palette.text3}
                  accessibilityLabel="Login server"
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={{
                    height: 40,
                    backgroundColor: palette.field,
                    borderWidth: 1,
                    borderColor: palette.fieldBorder,
                    borderRadius: 10,
                    paddingLeft: 12,
                    paddingRight: 12,
                    marginTop: 12,
                    fontSize: 14,
                    color: palette.text,
                  }}
                />
                <SecretField
                  key="relay-auth-key"
                  value={relayKey}
                  onChangeText={setRelayKey}
                  placeholder="Auth key (from the tailnet admin)"
                  label="Relay auth key"
                  palette={palette}
                  accent={accentFill}
                  resetKey={pane}
                  marginTop={8}
                />
                <View style={{ flexDirection: "row", marginTop: 12 }}>
                  <Pressable
                    onPress={() => {
                      if (loginServer.trim() === "" || relayKey.trim() === "") {
                        setRelayMessage("Enter a login server and an auth key first.");
                        return;
                      }
                      setRelayConfirm(true);
                    }}
                    style={{
                      minWidth: 180,
                      minHeight: 36,
                      borderRadius: 9,
                      paddingVertical: 7,
                      paddingHorizontal: 16,
                      backgroundColor: accentFill,
                      justifyContent: "center",
                      alignItems: "center",
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 14,
                        lineHeight: 20,
                        fontWeight: "bold",
                        color: "#ffffff",
                        textAlign: "center",
                      }}
                    >
                      Join tailnet
                    </Text>
                  </Pressable>
                </View>
              </View>
            )}
            {relay.authUrl !== "" ? (
              <Text
                style={{
                  fontSize: 14,
                  lineHeight: 20,
                  color: colors.textPrimary,
                  marginTop: 12,
                }}
              >
                Approve the join on another device: {relay.authUrl}
              </Text>
            ) : null}
          </>,
        )}
        {/* Persistent banner while the relay is on (R6): the mode
            is never silent — the banner, the tray's RELAY pill,
            and the boot re-join all say so. Blue, distinct from
            god mode's amber — a deliberate semantic chip. */}
        {relay.tailnet !== "" ? (
          <Text
            style={{
              fontSize: 14,
              lineHeight: 20,
              color: "#1e40af",
              backgroundColor: "#dbeafe",
              marginTop: 12,
              padding: 12,
              borderRadius: 8,
            }}
          >
            Relay is ON — this device is reachable from the tailnet at {relay.tailnet}. It
            stays joined across reboots.
          </Text>
        ) : null}
        {/* Two-step confirm (R1/R3): the dialog lists what joining
            exposes, in plain language. Apple button order: Cancel
            leading, Confirm trailing. */}
        {relayConfirm
          ? dialogCard(
              <>
                <Text style={{ fontSize: 14, lineHeight: 20, color: colors.textPrimary }}>
                  Joining a tailnet makes this device reachable from it:
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - any node the tailnet ACL allows can reach this device
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - this device can reach the tailnet's nodes (per the ACL)
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - the tailnet's control plane (the login server) sees this device's
                  tailnet address and connection state
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  The device stays joined across reboots until you leave.
                </Text>
                <View style={{ flexDirection: "row", marginTop: 12 }}>
                  {dialogButton("Cancel", false, "", () => setRelayConfirm(false))}
                  <View style={{ width: 12 }} />
                  {dialogButton(
                    "Confirm",
                    true,
                    tokens.color.fixed.relayBackground,
                    () => {
                      setRelayConfirm(false);
                      void joinRelay();
                    },
                  )}
                </View>
              </>,
            )
          : null}
      </View>
    );
  }

  function renderAiPane(): React.ReactElement {
    const providerMarks: Record<string, { glyph: string; tile: [string, string] }> = {
      "muse-ai": { glyph: "C", tile: ["#e08a5f", "#c45a2e"] },
      "openai-ai": { glyph: "G", tile: ["#2bb39a", "#0e7a68"] },
      "gemini-ai": { glyph: "\u2726", tile: ["#5b8cff", "#7a4fe0"] },
    };
    const keyBackends = ai.backends.filter((id) => PROVIDER_KEY_INFO[id]);
    return (
      <View>
        {paneTitle(
          "AI Assistant",
          "AI: " +
            ai.selected +
            " — provider API keys are masked by default; tap the eye on any field to see it in plain text. Leaving this pane re-masks everything.",
        )}
        {sectionLabel("Default Provider")}
        {card(
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <View style={{ flex: 1, marginRight: 16 }}>
              <Text
                style={{
                  fontSize: 14.5,
                  lineHeight: 19,
                  fontWeight: "bold",
                  color: palette.text,
                }}
              >
                Answer with
              </Text>
              <Text
                style={{
                  fontSize: 12.5,
                  lineHeight: 18,
                  color: palette.text2,
                  marginTop: 2,
                }}
              >
                Used by the assistant, Relay Agent, and Sevyn Code.
              </Text>
            </View>
            {segmentedControl(
              ai.backends.map((id) => ({ label: providerLabel(id), value: id })),
              ai.selected,
              (v) => selectAi(v),
              true,
            )}
          </View>,
        )}
        {/* API keys, one per provider backend (P9f): a key entry
            for each installed backend that has one — the picker
            above lists whatever is installed, and this list
            follows it, so a new backend's key entry appears when
            it is installed. A third-party backend has no entry
            here; it reads its own key file. */}
        {keyBackends.length > 0 ? sectionLabel("Provider Keys") : null}
        {keyBackends.length > 0
          ? cardFlush(
              <>
                {keyBackends.map((id, i) => {
                  const mark = providerMarks[id];
                  return (
                    <View
                      key={id}
                      style={{
                        paddingVertical: 13,
                        paddingHorizontal: 16,
                        borderTopWidth: i === 0 ? 0 : 1,
                        borderTopColor: palette.sep,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center" }}>
                        <View
                          style={{
                            width: 34,
                            height: 34,
                            borderRadius: 9,
                            backgroundColor: mark.tile[1],
                            backgroundImage:
                              "linear-gradient(145deg, " +
                              mark.tile[0] +
                              ", " +
                              mark.tile[1] +
                              ")",
                            justifyContent: "center",
                            alignItems: "center",
                            marginRight: 11,
                          }}
                        >
                          {mark.glyph === "\u2726" ? (
                            <VectorIcon name="sparkles" size={15} color="#ffffff" />
                          ) : (
                            <Text
                              style={{
                                fontSize: 15,
                                lineHeight: 19,
                                fontWeight: "bold",
                                color: "#ffffff",
                                textAlign: "center",
                              }}
                            >
                              {mark.glyph}
                            </Text>
                          )}
                        </View>
                        <View style={{ flex: 1 }}>
                          <Text
                            style={{
                              fontSize: 14.5,
                              lineHeight: 19,
                              fontWeight: "bold",
                              color: palette.text,
                            }}
                          >
                            {PROVIDER_KEY_INFO[id].label}
                          </Text>
                          <Text
                            style={{
                              fontSize: 12.5,
                              lineHeight: 18,
                              color: palette.text2,
                              marginTop: 2,
                            }}
                          >
                            {PROVIDER_KEY_INFO[id].hint}
                          </Text>
                        </View>
                      </View>
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          marginTop: 10,
                        }}
                      >
                        <View style={{ flex: 1, marginRight: 10 }}>
                          <SecretField
                            key={"ai-" + id}
                            value={providerKey[id] ?? ""}
                            onChangeText={(v: string) =>
                              setProviderKey({ ...providerKey, [id]: v })
                            }
                            placeholder={PROVIDER_KEY_INFO[id].label + " API key"}
                            label={PROVIDER_KEY_INFO[id].label + " API key"}
                            palette={palette}
                            accent={accentFill}
                            resetKey={pane}
                          />
                        </View>
                        {primaryButton("Save key", () => void saveProviderKey(id))}
                        {secondaryButton(
                          "Clear key",
                          () => void clearProviderKey(id),
                          true,
                        )}
                      </View>
                    </View>
                  );
                })}
              </>,
            )
          : null}
        {card(
          <>
            {/* God mode (P2, D1): the mockup switch. Pressing it
                while off opens the confirm dialog below (which
                lists every power); pressing it while on turns god
                mode off immediately. */}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <Text style={{ fontSize: 14, lineHeight: 20, color: colors.textPrimary }}>
                God mode
              </Text>
              {toggleSwitch(ai.godMode, () => {
                if (ai.godMode) setGodMode(false);
                else setGodConfirm(true);
              })}
            </View>
            {/* Persistent banner while god mode is on (D1): the
                mode is never silent — the banner, the tray's GOD
                pill, and the boot log line all say so. The amber
                chip is a deliberate semantic colour; it reads in
                both modes. */}
            {ai.godMode ? (
              <Text
                style={{
                  fontSize: 14,
                  lineHeight: 20,
                  color: "#78350F",
                  backgroundColor: "#FEF3C7",
                  marginTop: 12,
                  padding: 12,
                  borderRadius: 8,
                }}
              >
                God mode is ON — the AI has full access to this device. Every action is
                logged.
              </Text>
            ) : null}
          </>,
        )}
        {/* Two-step confirm (D1): the dialog lists every power in
            plain language. Apple button order: Cancel leading,
            Confirm trailing. */}
        {godConfirm
          ? dialogCard(
              <>
                <Text style={{ fontSize: 14, lineHeight: 20, color: colors.textPrimary }}>
                  God mode gives the AI full access to this device:
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - install and uninstall apps
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - reboot the device
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - apply system updates
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - read and write your files
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - run any sevyn command
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  Every action is logged to the AI audit log.
                </Text>
                <View style={{ flexDirection: "row", marginTop: 12 }}>
                  {dialogButton("Cancel", false, "", () => setGodConfirm(false))}
                  <View style={{ width: 12 }} />
                  {dialogButton("Confirm", true, tokens.color.fixed.godBackground, () => {
                    setGodConfirm(false);
                    setGodMode(true);
                  })}
                </View>
              </>,
            )
          : null}
        {/* Typed actions (A4): App access grants, Activity
            receipts, and opt-in Memory. */}
        <AgentAccess palette={palette} accent={accentFill} />
      </View>
    );
  }

  // Passcode (P4): map the CLI's first output line to the pane's
  // honest error. Anything unrecognized falls back to the raw line
  // (never a guessed message, never the code — the CLI never
  // prints one).
  function passcodeErrorMessage(out: string): string {
    const first = out.split("\n").find((l) => l.trim() !== "") ?? "";
    if (first.includes("passcodes do not match"))
      return "The new passcodes do not match.";
    if (first.includes("exactly 6 digits")) return "Passcode must be exactly 6 digits.";
    if (first.includes("current passcode is incorrect"))
      return "The current passcode is incorrect.";
    if (first.includes("already set"))
      return "A passcode is already set — enter the current one first.";
    if (first.includes("unreadable"))
      return "The passcode record is unreadable. Turn it off below, then set a new one.";
    if (first !== "") return first;
    return "Could not set the passcode.";
  }

  function refreshPasscodeState(): void {
    setPasscodeState(readPasscodeStatus());
  }

  function applyPasscode(): void {
    // Local check first: the confirm must match before anything
    // reaches the CLI, so a typo costs a retype, not a failed
    // write. The CLI re-checks (same texts) — the backend stays
    // the authority.
    if (passcodeNew !== passcodeConfirm) {
      setPasscodeMessage("The new passcodes do not match.");
      setPasscodeNew("");
      setPasscodeConfirm("");
      return;
    }
    const cmd =
      passcodeState === "set"
        ? "sevyn lock set-passcode " +
          q(passcodeCurrent) +
          " " +
          q(passcodeNew) +
          " " +
          q(passcodeConfirm)
        : "sevyn lock set-passcode " + q(passcodeNew) + " " + q(passcodeConfirm);
    const { code, out } = runCli(cmd);
    const wasSet = passcodeState === "set";
    setPasscodeCurrent("");
    setPasscodeNew("");
    setPasscodeConfirm("");
    if (code === 0) {
      setPasscodeMessage(wasSet ? "Passcode changed." : "Passcode set.");
      Sevyn.log("SETTINGS passcode=" + (wasSet ? "changed" : "set"));
      refreshPasscodeState();
    } else {
      setPasscodeMessage(passcodeErrorMessage(out));
    }
  }

  function clearPasscode(): void {
    const { code, out } = runCli("sevyn lock clear-passcode");
    setPasscodeClearConfirm(false);
    if (code === 0) {
      setPasscodeMessage("Passcode turned off.");
      Sevyn.log("SETTINGS passcode=cleared");
      refreshPasscodeState();
    } else {
      setPasscodeMessage(passcodeErrorMessage(out));
    }
  }

  function refreshPasskeys(): void {
    const { code, out } = runCli("sevyn passkey list");
    if (code !== 0) {
      setPasskeys(null);
      return;
    }
    try {
      const parsed = JSON.parse(out) as {
        passkeys?: { id: string; rpId: string; rpName: string; userName: string; created: number }[];
      };
      setPasskeys(Array.isArray(parsed.passkeys) ? parsed.passkeys : null);
    } catch {
      setPasskeys(null);
    }
  }

  function removePasskey(): void {
    if (!passkeyRemovingId || passkeyRemoveCode.length !== 6) return;
    const { code, out } = runCli(
      "sevyn passkey remove " + q(passkeyRemoveCode) + " " + q(passkeyRemovingId),
    );
    setPasskeyRemoveCode("");
    if (code === 0) {
      setPasskeyMessage("Passkey removed. The site will ask for another way to sign in.");
      setPasskeyRemovingId(null);
      Sevyn.log("SETTINGS passkey=removed");
      refreshPasskeys();
    } else {
      let reason = "Could not remove the passkey.";
      try {
        const parsed = JSON.parse(out) as { error?: string };
        if (parsed.error) reason = parsed.error;
      } catch {
        // keep the plain fallback
      }
      setPasskeyMessage(
        reason === "incorrect passcode" ? "Incorrect passcode. Try again." : reason,
      );
    }
  }

  function renderPrivacyPane(): React.ReactElement {
    const isSet = passcodeState === "set";
    const digitsOnly = (s: string): string => s.replace(/[^0-9]/g, "").slice(0, 6);
    const canApply =
      passcodeNew.length === 6 &&
      passcodeConfirm.length === 6 &&
      (passcodeState !== "set" || passcodeCurrent.length === 6);
    return (
      <View>
        {paneTitle(
          "Privacy & Security",
          "The passcode unlocks this device on the lock screen. Location, app camera, and microphone access are controlled below.",
        )}
        {card(
          <>
            <Text style={{ fontSize: 14, lineHeight: 20, color: colors.textPrimary }}>
              {passcodeState === "set"
                ? "Passcode: set"
                : passcodeState === "unset"
                  ? "Passcode: not set"
                  : passcodeState === "corrupt"
                    ? "Passcode: record unreadable"
                    : "Passcode: could not be read"}
            </Text>
            <Text
              style={{
                fontSize: 14,
                lineHeight: 20,
                color: colors.textSecondary,
                marginTop: 4,
              }}
            >
              {passcodeState === "corrupt"
                ? "The record cannot be read. Turn it off below to clear it, then set a new one."
                : "The lock screen asks for this code. It is stored salted and hashed, and never shown here."}
            </Text>
          </>,
        )}
        {passcodeState === "corrupt"
          ? null
          : card(
              <>
                {isSet ? (
                  <>
                    <Text
                      style={{ fontSize: 14, lineHeight: 20, color: colors.textPrimary }}
                    >
                      Current passcode:
                    </Text>
                    <SecretField
                      key="passcode-current"
                      value={passcodeCurrent}
                      onChangeText={(t: string) => setPasscodeCurrent(digitsOnly(t))}
                      placeholder="Current passcode"
                      label="Current passcode"
                      palette={palette}
                      accent={accentFill}
                      resetKey={pane}
                      wide={true}
                      marginTop={8}
                    />
                  </>
                ) : null}
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: isSet ? 12 : 0,
                  }}
                >
                  New passcode:
                </Text>
                <Text
                  style={{
                    fontSize: 12.5,
                    lineHeight: 18,
                    color: palette.text2,
                    marginTop: 2,
                  }}
                >
                  Exactly 6 digits. Tap the eye to check what you typed.
                </Text>
                <SecretField
                  key="passcode-new"
                  value={passcodeNew}
                  onChangeText={(t: string) => setPasscodeNew(digitsOnly(t))}
                  placeholder="New passcode"
                  label="New passcode"
                  palette={palette}
                  accent={accentFill}
                  resetKey={pane}
                  wide={true}
                  marginTop={8}
                />
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 12,
                  }}
                >
                  Confirm passcode:
                </Text>
                <SecretField
                  key="passcode-confirm"
                  value={passcodeConfirm}
                  onChangeText={(t: string) => setPasscodeConfirm(digitsOnly(t))}
                  placeholder="Confirm passcode"
                  label="Confirm passcode"
                  palette={palette}
                  accent={accentFill}
                  resetKey={pane}
                  wide={true}
                  marginTop={8}
                />
                <View style={{ flexDirection: "row", marginTop: 12 }}>
                  {primaryButton(
                    isSet ? "Change passcode" : "Set passcode",
                    applyPasscode,
                    !canApply,
                  )}
                </View>
              </>,
            )}
        {isSet || passcodeState === "corrupt" ? (
          <View style={{ marginTop: 12 }}>
            {secondaryButton("Turn Off Passcode", () => setPasscodeClearConfirm(true))}
          </View>
        ) : null}
        {card(
          <>
            <Text
              style={{
                fontSize: 14,
                lineHeight: 19,
                fontWeight: "bold",
                color: palette.text,
                marginBottom: 4,
              }}
            >
              Passkeys
            </Text>
            <Text style={{ fontSize: 12.5, lineHeight: 18, color: palette.text2 }}>
              Passkeys sign you in to websites from this device, verified
              with your device passcode. They are created in Falcon when a
              site offers one. USB security keys aren&apos;t supported on
              this device, and a passkey here does not unlock the lock
              screen.
              {passcodeState !== "set"
                ? " Set a device passcode above before creating one."
                : ""}
            </Text>
            {passkeys === null ? (
              <Text
                style={{ fontSize: 12.5, lineHeight: 18, color: palette.text2, marginTop: 10 }}
              >
                Passkeys could not be read.
              </Text>
            ) : passkeys.length === 0 ? (
              <Text
                style={{ fontSize: 12.5, lineHeight: 18, color: palette.text2, marginTop: 10 }}
              >
                No passkeys on this device yet.
              </Text>
            ) : (
              passkeys.map((pk) => (
                <View
                  key={pk.id}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    marginTop: 12,
                  }}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 14, lineHeight: 19, color: colors.textPrimary }}>
                      {pk.rpName && pk.rpName !== pk.rpId
                        ? pk.rpName + " (" + pk.rpId + ")"
                        : pk.rpId}
                    </Text>
                    <Text style={{ fontSize: 12.5, lineHeight: 17, color: palette.text2 }}>
                      {(pk.userName ? pk.userName + " · " : "") +
                        "Created " +
                        new Date(pk.created * 1000).toLocaleDateString()}
                    </Text>
                  </View>
                  {secondaryButton(
                    passkeyRemovingId === pk.id ? "Cancel" : "Remove",
                    () => {
                      setPasskeyRemovingId(
                        passkeyRemovingId === pk.id ? null : pk.id,
                      );
                      setPasskeyRemoveCode("");
                      setPasskeyMessage("");
                    },
                    true,
                  )}
                </View>
              ))
            )}
            {passkeyRemovingId ? (
              <>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 14,
                  }}
                >
                  Enter your device passcode to remove this passkey:
                </Text>
                <SecretField
                  key="passkey-remove-code"
                  value={passkeyRemoveCode}
                  onChangeText={(t: string) =>
                    setPasskeyRemoveCode(t.replace(/[^0-9]/g, "").slice(0, 6))
                  }
                  placeholder="Device passcode"
                  label="Device passcode"
                  palette={palette}
                  accent={accentFill}
                  resetKey={pane}
                  wide={true}
                  marginTop={8}
                />
                <View style={{ flexDirection: "row", marginTop: 12 }}>
                  {primaryButton(
                    "Remove passkey",
                    removePasskey,
                    passkeyRemoveCode.length !== 6,
                  )}
                </View>
              </>
            ) : null}
            {passkeyMessage ? (
              <Text
                style={{ fontSize: 12.5, lineHeight: 18, color: palette.text2, marginTop: 10 }}
              >
                {passkeyMessage}
              </Text>
            ) : null}
          </>,
        )}
        {card(
          <>
            <Text
              style={{
                fontSize: 14,
                lineHeight: 19,
                fontWeight: "bold",
                color: palette.text,
                marginBottom: 4,
              }}
            >
              Location
            </Text>
            {toggleRow(LOCATION_TOGGLE, true)}
            <Text
              style={{
                fontSize: 12.5,
                lineHeight: 18,
                color: palette.text2,
                marginTop: 12,
              }}
            >
              {locationStatus === null
                ? "Checking the location service…"
                : locationStatus.daemon === false
                  ? "The location service is not running on this build yet — update SevynOS, then reopen Settings. No location is shared."
                  : toggleSettings[LOCATION_TOGGLE.key] !== true
                    ? "Off. Apps cannot get your location until you turn this on, and each app still needs its own permission below."
                    : "On. " +
                      (locationStatus.gps?.present
                        ? locationStatus.gps.fix
                          ? "GPS receiver connected with a fix" +
                            (locationStatus.gps.satellites
                              ? " (" + locationStatus.gps.satellites + " satellites)"
                              : "") +
                            "."
                          : "GPS receiver connected, waiting for a fix — approximate location is used meanwhile."
                        : "No GPS receiver on this device, so location is approximate (from your network connection).") +
                      (locationStatus.manual
                        ? " A manual location is set and is used when there is no GPS fix."
                        : "")}
            </Text>
            {locationFix ? (
              <Text
                style={{
                  fontSize: 14,
                  lineHeight: 20,
                  color: palette.text,
                  marginTop: 12,
                }}
              >
                {(locationFix.city
                  ? locationFix.city +
                    (locationFix.region ? ", " + locationFix.region : "") +
                    " — "
                  : "") +
                  (locationFix.source === "gps"
                    ? "GPS"
                    : locationFix.source === "manual"
                      ? "Set manually"
                      : "Approximate (IP)") +
                  (locationFix.accuracy
                    ? " · ±" + Math.round(locationFix.accuracy) + " m"
                    : "") +
                  (locationFix.stale ? " · last known" : "")}
              </Text>
            ) : null}
            {locationMessage ? (
              <Text
                style={{
                  fontSize: 12.5,
                  lineHeight: 18,
                  color: palette.text2,
                  marginTop: 8,
                }}
              >
                {locationMessage}
              </Text>
            ) : null}
            <View style={{ flexDirection: "row", marginTop: 12 }}>
              {primaryButton("Show My Location", () => {
                void refreshLocationFix();
              }, toggleSettings[LOCATION_TOGGLE.key] !== true)}
              {secondaryButton("Refresh Status", () => refreshLocationStatus(), true)}
            </View>
            <Text
              style={{
                fontSize: 12.5,
                lineHeight: 18,
                color: palette.text2,
                marginTop: 16,
              }}
            >
              Manual location (optional): used when there is no GPS fix, for
              example on a desktop. Leave blank to use approximate location.
            </Text>
            <View style={{ flexDirection: "row", marginTop: 4 }}>
              <TextInput
                value={manualLat}
                onChangeText={setManualLat}
                placeholder="Latitude, e.g. 41.7637"
                placeholderTextColor={palette.text3}
                accessibilityLabel="Manual latitude"
                autoCapitalize="none"
                autoCorrect={false}
                style={{
                  flex: 1,
                  height: 40,
                  backgroundColor: palette.field,
                  borderWidth: 1,
                  borderColor: palette.fieldBorder,
                  borderRadius: 10,
                  paddingLeft: 12,
                  paddingRight: 12,
                  marginTop: 10,
                  marginRight: 12,
                  fontSize: 14,
                  color: palette.text,
                }}
              />
              <TextInput
                value={manualLon}
                onChangeText={setManualLon}
                placeholder="Longitude, e.g. -72.6851"
                placeholderTextColor={palette.text3}
                accessibilityLabel="Manual longitude"
                autoCapitalize="none"
                autoCorrect={false}
                style={{
                  flex: 1,
                  height: 40,
                  backgroundColor: palette.field,
                  borderWidth: 1,
                  borderColor: palette.fieldBorder,
                  borderRadius: 10,
                  paddingLeft: 12,
                  paddingRight: 12,
                  marginTop: 10,
                  fontSize: 14,
                  color: palette.text,
                }}
              />
            </View>
            <View style={{ flexDirection: "row", marginTop: 12 }}>
              {secondaryButton("Set Manual Location", () => applyManualLocation())}
              {secondaryButton("Clear Manual", () => clearManualLocation(), true)}
            </View>
          </>,
        )}
        {card(
          <>
            <Text
              style={{
                fontSize: 14,
                lineHeight: 19,
                fontWeight: "bold",
                color: palette.text,
                marginBottom: 12,
              }}
            >
              App Permissions
            </Text>
            {appPerms.length === 0 ? (
              <Text style={{ fontSize: 12.5, lineHeight: 18, color: palette.text2 }}>
                No installed app declares camera, microphone, notifications, or location access.
              </Text>
            ) : (
              appPerms.map((perm, i) => (
                <View
                  key={perm.appId + "." + perm.name}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    paddingTop: i === 0 ? 0 : 12,
                    marginTop: i === 0 ? 0 : 12,
                    borderTopWidth: i === 0 ? 0 : 1,
                    borderTopColor: palette.sep,
                  }}
                >
                  <View style={{ flex: 1, marginRight: 16 }}>
                    <Text style={{ fontSize: 14, lineHeight: 19, color: palette.text }}>
                      {perm.appName} —{" "}
                      {perm.name === "camera"
                        ? "Camera"
                        : perm.name === "microphone"
                          ? "Microphone"
                          : perm.name === "notifications"
                            ? "Notifications"
                            : "Location"}
                    </Text>
                    <Text
                      style={{ fontSize: 12.5, lineHeight: 17, color: palette.text2 }}
                    >
                      {perm.on
                        ? "Allowed when the app asks."
                        : "Blocked. The app cannot use it."}
                    </Text>
                  </View>
                  {toggleSwitch(perm.on, () => setAppPerm(perm, !perm.on))}
                </View>
              ))
            )}
          </>,
        )}
        {card(
          <>
            <Text
              style={{
                fontSize: 14,
                lineHeight: 19,
                fontWeight: "bold",
                color: palette.text,
                marginBottom: 12,
              }}
            >
              Data & Suggestions
            </Text>
            {PRIVACY_TOGGLES.map((def, i) => toggleRow(def, i === 0))}
            <Text
              style={{
                fontSize: 12.5,
                lineHeight: 18,
                color: palette.text2,
                marginTop: 12,
              }}
            >
              These choices save immediately. SevynOS has no crash reporter, analytics
              pipeline, or suggestion engine yet — each one must honour your choice
              here when it arrives. Location is separate, above: the location
              service enforces that switch on every request.
            </Text>
          </>,
        )}
        {passcodeClearConfirm
          ? dialogCard(
              <>
                <Text style={{ fontSize: 14, lineHeight: 20, color: colors.textPrimary }}>
                  Turning off the passcode means the lock screen will not ask for one. The
                  device will lock without a code.
                </Text>
                <View style={{ flexDirection: "row", marginTop: 12 }}>
                  {dialogButton("Cancel", false, "", () =>
                    setPasscodeClearConfirm(false),
                  )}
                  <View style={{ width: 12 }} />
                  {dialogButton("Turn Off", true, accentFill, () => clearPasscode())}
                </View>
              </>,
            )
          : null}
      </View>
    );
  }

  function renderAgentPane(): React.ReactElement {
    return (
      <View>
        {paneTitle(
          "Relay Agent",
          "Let the paired cloud agent run AI tasks on this device over the tailnet. It acts only with the AI permissions already granted here, and every action is logged.",
        )}
        {card(
          <>
            <Text style={{ fontSize: 14, lineHeight: 20, color: colors.textPrimary }}>
              {agentStatusLine()}
            </Text>
            {/* Relay agent (Phase 2): the cloud-agent listener. The
                toggle opens the confirm dialog when turning on; off
                is immediate (revoking access needs no confirm). */}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                marginTop: 12,
              }}
            >
              <Text style={{ fontSize: 14, lineHeight: 20, color: colors.textPrimary }}>
                Relay agent
              </Text>
              {toggleSwitch(agent.enabled, () => {
                if (agent.enabled) disableAgent();
                else setAgentConfirm(true);
              })}
            </View>
            <View style={{ flexDirection: "row", marginTop: 12 }}>
              <Pressable
                onPress={() => {
                  if (agent.paired !== "") setRevokeConfirm(true);
                  else setAgentMessage("Nothing paired to forget.");
                }}
                style={{
                  minWidth: 180,
                  minHeight: 36,
                  borderRadius: 9,
                  borderWidth: 1,
                  borderColor: palette.sep,
                  paddingVertical: 7,
                  paddingHorizontal: 16,
                  backgroundColor: palette.card,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    fontWeight: "bold",
                    color: colors.textPrimary,
                    textAlign: "center",
                  }}
                >
                  Forget this pairing
                </Text>
              </Pressable>
            </View>
          </>,
        )}
        {/* Persistent banner while the agent is enabled: blue like
            the tailnet banner, but it names the paired agent (not
            the tailnet address), so the two are never confused. */}
        {agent.enabled ? (
          <Text
            style={{
              fontSize: 14,
              lineHeight: 20,
              color: "#1e40af",
              backgroundColor: "#dbeafe",
              marginTop: 12,
              padding: 12,
              borderRadius: 8,
            }}
          >
            Relay agent is ON —{" "}
            {agent.paired !== ""
              ? "paired to " + agent.paired.slice(0, 16)
              : "waiting for the cloud agent to pair"}
            {agent.session === "on" ? ". A remote session is live." : "."}
          </Text>
        ) : null}
        {/* SCREEN LIVE banner (relay frames, R8/S2): red, distinct
            from the blue relay banner — it says someone can see
            the screen right now, not just that a remote session
            is live. It names the paired agent and the session
            start (S2), and states the view-only rule (S4). A Text,
            not a Pressable, so it never shifts the focus order.
            The red chip is a deliberate semantic colour. */}
        {agent.enabled && agent.screenLive ? (
          <Text
            style={{
              fontSize: 14,
              lineHeight: 20,
              color: "#991b1b",
              backgroundColor: "#fee2e2",
              marginTop: 12,
              padding: 12,
              borderRadius: 8,
            }}
          >
            SCREEN LIVE —{" "}
            {agent.paired !== ""
              ? agent.paired.slice(0, 16) + " can see this screen"
              : "the paired cloud agent can see this screen"}{" "}
            since {agent.screenSince}. Frames are view-only and never saved.
          </Text>
        ) : null}
        {/* Two-step confirm (D1): the dialog lists what enabling
            exposes, in plain language. Apple button order. */}
        {agentConfirm
          ? dialogCard(
              <>
                <Text style={{ fontSize: 14, lineHeight: 20, color: colors.textPrimary }}>
                  Turning the relay agent on lets the paired cloud agent run AI tasks on
                  this device:
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - the cloud agent connects over the tailnet only (no tailnet, no
                  connection)
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - it acts only with the AI permissions already granted on this device —
                  nothing more
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - it can read and write your files and run sevyn commands the AI is
                  allowed to run
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - every action is logged to the AI audit log
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  The agent stays on across reboots until you turn it off.
                </Text>
                <View style={{ flexDirection: "row", marginTop: 12 }}>
                  {dialogButton("Cancel", false, "", () => setAgentConfirm(false))}
                  <View style={{ width: 12 }} />
                  {dialogButton(
                    "Confirm",
                    true,
                    tokens.color.fixed.relayBackground,
                    () => {
                      setAgentConfirm(false);
                      enableAgent();
                    },
                  )}
                </View>
              </>,
            )
          : null}
        {/* Pairing dialog (Phase 2): shown while a pending pairing
            exists. Confirm pins the peer key; Dismiss only hides
            this dialog — the pending pairing stays until approved
            or revoked. Apple order: Dismiss leading, Confirm
            trailing. */}
        {agent.pendingPeer !== "" && pairingDismissed !== agent.pendingPeer
          ? dialogCard(
              <>
                <Text style={{ fontSize: 14, lineHeight: 20, color: colors.textPrimary }}>
                  A cloud agent wants to pair with this device:
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  Peer: {agent.pendingPeer.slice(0, 16)}
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  Pairing code: {agent.pendingCode}
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  Compare the code with the one the cloud agent shows. Confirm only if
                  they match.
                </Text>
                <View style={{ flexDirection: "row", marginTop: 12 }}>
                  {dialogButton("Dismiss", false, "", () =>
                    setPairingDismissed(agent.pendingPeer),
                  )}
                  <View style={{ width: 12 }} />
                  {dialogButton("Confirm", true, tokens.color.fixed.relayBackground, () =>
                    pairAgent(),
                  )}
                </View>
              </>,
            )
          : null}
        {/* Two-step confirm for Forget: revoking deletes the device
            keypair and the pinned peer key, so it needs the confirm
            step. Apple order. */}
        {revokeConfirm
          ? dialogCard(
              <>
                <Text style={{ fontSize: 14, lineHeight: 20, color: colors.textPrimary }}>
                  Forgetting this pairing deletes the device keypair and the pinned
                  cloud-agent key. The cloud agent will have to pair again from scratch.
                </Text>
                <View style={{ flexDirection: "row", marginTop: 12 }}>
                  {dialogButton("Cancel", false, "", () => setRevokeConfirm(false))}
                  <View style={{ width: 12 }} />
                  {dialogButton(
                    "Confirm",
                    true,
                    tokens.color.fixed.relayBackground,
                    () => {
                      setRevokeConfirm(false);
                      revokeAgent();
                    },
                  )}
                </View>
              </>,
            )
          : null}
      </View>
    );
  }

  function renderActivityPane(): React.ReactElement {
    return (
      <View>
        {paneTitle("AI Activity")}
        {card(
          <>
            {auditLines.length > 0 ? (
              auditLines.map((line, i) => (
                <Text
                  key={i}
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.textSecondary,
                    marginTop: i === 0 ? 0 : 4,
                  }}
                >
                  {/* Phase 2: audit lines from a relay session carry
                      " via=relay" — they show a "remote" badge (the
                      lines render as plain Text, so the badge is a
                      suffix, not a separate View). */}
                  {line.includes("via=relay") ? line + " · remote" : line}
                </Text>
              ))
            ) : (
              <Text
                style={{
                  fontSize: 14,
                  lineHeight: 20,
                  color: colors.textSecondary,
                  textAlign: "center",
                }}
              >
                No AI activity recorded yet. Actions taken by local or remote agents will
                appear here.
              </Text>
            )}
          </>,
        )}
      </View>
    );
  }

  function renderAppearancePane(): React.ReactElement {
    return (
      <View>
        {paneTitle(
          "Appearance",
          "Theme and accent repaint this window the moment you pick them. The rest of SevynOS follows when Settings closes.",
        )}
        {sectionLabel("Theme")}
        <View style={{ flexDirection: "row", marginTop: 16 }}>
          {themeCard("light", "Light")}
          {themeCard("dark", "Dark")}
        </View>
        <Text
          style={{
            fontSize: 12.5,
            lineHeight: 18,
            color: palette.text2,
            marginTop: 9,
            marginLeft: 4,
          }}
        >
          Mode: {themeMode === "light" ? "Light" : "Dark"} — light or dark across the
          shell and the apps, kept across reboots.
        </Text>
        {sectionLabel("Accent Color")}
        {cardFlush(
          <>
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                paddingTop: 11,
                paddingBottom: 11,
                paddingHorizontal: 12,
              }}
            >
              {ACCENTS.map((a) => accentSwatch(a.name, a.value, a.fill))}
            </View>
            <View
              style={{
                paddingVertical: 13,
                paddingHorizontal: 16,
                borderTopWidth: 1,
                borderTopColor: palette.sep,
              }}
            >
              <Text
                style={{
                  fontSize: 14.5,
                  lineHeight: 19,
                  fontWeight: "bold",
                  color: palette.text,
                }}
              >
                Accent: {ACCENTS.find((a) => a.value === accent)?.name ?? accent}
              </Text>
              <Text
                style={{
                  fontSize: 12.5,
                  lineHeight: 18,
                  color: palette.text2,
                  marginTop: 2,
                }}
              >
                Folders, selection, switches, and highlights follow the accent. It is the
                colour of folders and file icons, on the desktop and in Files.
              </Text>
            </View>
          </>,
        )}
        {sectionLabel("Shell Components")}
        {card(
          <>
            <Text style={{ fontSize: 14, lineHeight: 20, color: palette.text }}>
              Replace the dock, top bar, launcher, Control Center, notification center, or desktop widgets with your own React Native components. The lock screen is never replaceable.
            </Text>
            <Text style={{ fontSize: 12.5, lineHeight: 18, color: palette.text2, marginTop: 4 }}>
              Build one with: sevyn shell component create ~/Projects/my-dock --slot dock, then sevyn shell component dev. Enable with sevyn shell component enable dock &lt;id&gt;. A component only replaces the stock one once it is actually on screen, and if it dies the stock component comes back right away while it relaunches.
            </Text>
            <Text style={{ fontSize: 14, lineHeight: 20, color: palette.text, marginTop: 14 }}>
              Dock position
            </Text>
            <Text style={{ fontSize: 12.5, lineHeight: 18, color: palette.text2, marginTop: 2, marginBottom: 8 }}>
              Where the dock sits. Applies live — a custom dock relaunches at the new edge.
            </Text>
            {segmentedControl(DOCK_POSITION_OPTIONS, dockPosition, (v) =>
              setDockPositionTo(v),
            )}
            {dockPositionMessage !== "" ? (
              <Text style={{ fontSize: 12.5, lineHeight: 18, color: palette.text2, marginTop: 8 }}>
                {dockPositionMessage}
              </Text>
            ) : null}
            <Pressable onPress={() => { try { runCli("sevyn shell reset"); } catch (e) {} }} style={{ marginTop: 12, paddingVertical: 10, paddingHorizontal: 14, borderRadius: 10, backgroundColor: palette.card2 }}>
              <Text style={{ fontSize: 14, fontWeight: "bold", color: palette.text }}>Reset shell components to stock</Text>
            </Pressable>
          </>,
        )}
        {sectionLabel("Wallpaper")}
        {card(
          <>
            <Text style={{ fontSize: 14, lineHeight: 20, color: palette.text }}>
              Choose the desktop wallpaper. It applies when Settings closes and is kept
              across reboots.
            </Text>
            <Text
              style={{
                fontSize: 12.5,
                lineHeight: 18,
                color: palette.text2,
                marginTop: 4,
              }}
            >
              Uploading your own photo is not supported yet — pick one of the built-in
              styles below, including the Frost and Glow photos.
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
              {WALLPAPER_STYLES.map((s) => wallpaperStyleCard(s.label, s.value))}
            </View>
            {wallpaperStyle === "solid" ? (
              <View>
                <Text
                  style={{
                    fontSize: 14.5,
                    lineHeight: 19,
                    fontWeight: "bold",
                    color: palette.text,
                    marginTop: 16,
                  }}
                >
                  Color:{" "}
                  {WALLPAPER_COLORS.find((c) => c.value === wallpaperColor)?.name ??
                    wallpaperColor}
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
                  {WALLPAPER_COLORS.map((c) => wallpaperColorSwatch(c.name, c.value))}
                </View>
              </View>
            ) : null}
          </>,
        )}
      </View>
    );
  }

  function renderDisplaysPane(): React.ReactElement {
    return (
      <View>
        {paneTitle("Displays")}
        {card(
          brightness === null ? (
            <>
              <Text
                style={{
                  fontSize: 14.5,
                  lineHeight: 19,
                  fontWeight: "bold",
                  color: palette.text,
                }}
              >
                Brightness
              </Text>
              <Text
                style={{
                  fontSize: 12.5,
                  lineHeight: 18,
                  color: palette.text2,
                  marginTop: 2,
                }}
              >
                No panel backlight on this hardware, so there is no brightness to adjust.
                External displays keep their own controls.
              </Text>
            </>
          ) : (
            <>
              <View style={{ flexDirection: "row", alignItems: "center" }}>
                <View style={{ flex: 1, marginRight: 16 }}>
                  <Text
                    style={{
                      fontSize: 14.5,
                      lineHeight: 19,
                      fontWeight: "bold",
                      color: palette.text,
                    }}
                  >
                    Brightness
                  </Text>
                  <Text
                    style={{
                      fontSize: 12.5,
                      lineHeight: 18,
                      color: palette.text2,
                      marginTop: 2,
                    }}
                  >
                    Built-in display
                  </Text>
                </View>
                <Text
                  style={{
                    fontSize: 13.5,
                    lineHeight: 18,
                    color: palette.text2,
                    width: 46,
                    textAlign: "right",
                  }}
                >
                  {brightness}%
                </Text>
              </View>
              {/* The Sound pane's tap-segment track: 20 segments,
                  5% each (the statusd floor), filled to the level
                  in the accent. */}
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  marginTop: 14,
                }}
              >
                {Array.from({ length: 20 }, (_, i) => (
                  <Pressable
                    key={i}
                    accessibilityLabel={"Brightness " + (i + 1) * 5 + "%"}
                    onPress={() => setBrightnessTo((i + 1) * 5)}
                    style={{
                      flex: 1,
                      height: 18,
                      justifyContent: "center",
                      marginRight: i === 19 ? 0 : 2,
                    }}
                  >
                    <View
                      style={{
                        height: 5,
                        borderRadius: 99,
                        backgroundColor:
                          brightness >= (i + 1) * 5 ? accentFill : palette.switchOff,
                      }}
                    />
                  </Pressable>
                ))}
              </View>
            </>
          ),
        )}
        {displayStatus === null ? (
          card(
            <>
              <Text
                style={{
                  fontSize: 14,
                  lineHeight: 20,
                  fontWeight: "bold",
                  color: colors.textPrimary,
                }}
              >
                Display Manager Unavailable
              </Text>
              <Text
                style={{
                  fontSize: 14,
                  lineHeight: 20,
                  color: colors.textSecondary,
                  marginTop: 4,
                }}
              >
                The display compositor could not be reached. Output configuration is
                disabled.
              </Text>
            </>,
          )
        ) : (
          <View>
            {card(
              <>
                <Text style={{ fontSize: 14, lineHeight: 20, color: colors.textPrimary }}>
                  {displayStatus.mode === "extend"
                    ? "Extended desktop — windows live across the displays."
                    : "Mirrored — every display shows the same scene."}
                </Text>
                <View style={{ flexDirection: "row", marginTop: 12 }}>
                  {segmentedControl(
                    [
                      { label: "Mirror", value: "mirror" },
                      { label: "Extend", value: "extend" },
                    ],
                    displayModePref,
                    (v) => setDisplayModeTo(v),
                    true,
                  )}
                </View>
                {displayModePref === "extend" ? (
                  <View>
                    <Text
                      style={{
                        fontSize: 14,
                        lineHeight: 20,
                        color: colors.textPrimary,
                        marginTop: 12,
                      }}
                    >
                      Second display goes on the:
                    </Text>
                    <View style={{ flexDirection: "row", marginTop: 12 }}>
                      {segmentedControl(
                        [
                          { label: "Left", value: "left" },
                          { label: "Right", value: "right" },
                        ],
                        displaySidePref,
                        (v) => setDisplaySideTo(v),
                      )}
                    </View>
                  </View>
                ) : null}
              </>,
            )}
            {displayStatus.outputs.map((o) => displayOutputSection(o))}
          </View>
        )}
      </View>
    );
  }

  function renderPowerPane(): React.ReactElement {
    // Battery level from statusd's `battery` key (capacity percent,
    // "unknown" with no battery) through the status snapshot — the
    // same value the top bar shows, live while the pane is open.
    const batteryRaw = statusSnapshot["battery"];
    const batteryPct =
      typeof batteryRaw === "string" && /^[0-9]+$/.test(batteryRaw.trim())
        ? Math.max(0, Math.min(100, parseInt(batteryRaw.trim(), 10)))
        : null;
    // Battery detail keys (statusd): state, AC, minutes remaining
    // (to empty, or to full while charging), health percent. Each
    // is "unknown" when the hardware does not report it — the row
    // is then omitted, never faked.
    const batteryState = statusSnapshot["battery.state"];
    const batteryAc = statusSnapshot["battery.ac"];
    const batteryMinsRaw = statusSnapshot["battery.time_remaining"];
    const batteryMins =
      typeof batteryMinsRaw === "string" && /^[0-9]+$/.test(batteryMinsRaw.trim())
        ? parseInt(batteryMinsRaw.trim(), 10)
        : null;
    const batteryHealthRaw = statusSnapshot["battery.health"];
    const batteryHealth =
      typeof batteryHealthRaw === "string" && /^[0-9]+$/.test(batteryHealthRaw.trim())
        ? Math.max(0, Math.min(100, parseInt(batteryHealthRaw.trim(), 10)))
        : null;
    const batteryStateText =
      batteryState === "charging"
        ? "Charging"
        : batteryState === "discharging"
          ? "On battery"
          : batteryState === "full"
            ? "Fully charged"
            : batteryState === "not-charging"
              ? "Plugged in, not charging"
              : null;
    const batteryTimeText =
      batteryMins === null ||
      (batteryState !== "charging" && batteryState !== "discharging")
        ? null
        : (() => {
            const h = Math.floor(batteryMins / 60);
            const m = batteryMins % 60;
            const t = h > 0 ? h + "h " + m + "m" : m + "m";
            return batteryState === "charging" ? t + " until full" : t + " remaining";
          })();
    const batteryLow =
      batteryPct !== null &&
      batteryPct <= 20 &&
      batteryState !== "charging" &&
      batteryState !== "full";
    const batteryDetailRow = (label: string, value: string) => (
      <View style={{ flexDirection: "row", alignItems: "center", marginTop: 10 }}>
        <Text
          style={{
            flex: 1,
            fontSize: 14,
            lineHeight: 19,
            color: palette.text,
          }}
        >
          {label}
        </Text>
        <Text style={{ fontSize: 14, lineHeight: 19, color: palette.text2 }}>
          {value}
        </Text>
      </View>
    );
    return (
      <View>
        {paneTitle("Power", "Battery, sleep, shut down, or restart SevynOS.")}
        {card(
          <>
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <View style={{ flex: 1, marginRight: 16 }}>
                <Text style={{ fontSize: 14, lineHeight: 19, color: palette.text }}>
                  Battery
                </Text>
                <Text style={{ fontSize: 12.5, lineHeight: 17, color: palette.text2 }}>
                  {batteryPct === null
                    ? "No battery reported on this device."
                    : batteryStateText !== null
                      ? batteryStateText +
                        (batteryTimeText !== null ? " · " + batteryTimeText : "")
                      : "Charge level reported by the system."}
                </Text>
              </View>
              {batteryPct === null ? null : (
                <Text style={{ fontSize: 14, lineHeight: 19, color: palette.text2 }}>
                  {batteryPct}%
                </Text>
              )}
            </View>
            {batteryPct === null ? null : (
              <View
                style={{
                  height: 8,
                  borderRadius: 4,
                  backgroundColor: palette.switchOff,
                  marginTop: 12,
                }}
              >
                <View
                  style={{
                    height: 8,
                    borderRadius: 4,
                    backgroundColor: batteryLow ? "#ff3b30" : accentFill,
                    width: batteryPct + "%",
                  }}
                />
              </View>
            )}
            {batteryPct !== null && batteryAc === "on"
              ? batteryDetailRow("Power source", "AC adapter")
              : batteryPct !== null && batteryAc === "off"
                ? batteryDetailRow("Power source", "Battery")
                : null}
            {batteryPct !== null && batteryTimeText !== null
              ? batteryDetailRow(
                  batteryState === "charging" ? "Time until full" : "Time remaining",
                  batteryTimeText.replace(/ (until full|remaining)$/, ""),
                )
              : null}
            {batteryPct !== null && batteryHealth !== null
              ? batteryDetailRow("Battery health", batteryHealth + "%")
              : null}
          </>,
        )}
        {card(
          <>
            <Text style={{ fontSize: 14, lineHeight: 19, color: palette.text }}>
              Sleep when idle
            </Text>
            <Text style={{ fontSize: 12.5, lineHeight: 17, color: palette.text2 }}>
              How long SevynOS waits with no activity before sleeping.
            </Text>
            <Text
              style={{
                fontSize: 13,
                lineHeight: 18,
                color: palette.text,
                marginTop: 14,
              }}
            >
              On battery
            </Text>
            <View style={{ flexDirection: "row", marginTop: 8 }}>
              {segmentedControl(
                IDLE_SUSPEND_OPTIONS,
                idleSuspendBattery,
                (v) =>
                  void setSuspendSetting(
                    "idleSuspendBatteryMins",
                    v,
                    setIdleSuspendBattery,
                  ),
              )}
            </View>
            <Text
              style={{
                fontSize: 13,
                lineHeight: 18,
                color: palette.text,
                marginTop: 14,
              }}
            >
              On AC power
            </Text>
            <View style={{ flexDirection: "row", marginTop: 8 }}>
              {segmentedControl(
                IDLE_SUSPEND_OPTIONS,
                idleSuspendAc,
                (v) => void setSuspendSetting("idleSuspendAcMins", v, setIdleSuspendAc),
              )}
            </View>
            <Text
              style={{
                fontSize: 13,
                lineHeight: 18,
                color: palette.text,
                marginTop: 14,
              }}
            >
              When the lid closes
            </Text>
            <View style={{ flexDirection: "row", marginTop: 8 }}>
              {segmentedControl(
                LID_ACTION_OPTIONS,
                lidAction,
                (v) => void setSuspendSetting("lidAction", v, setLidAction),
              )}
            </View>
          </>,
        )}
        {card(
          <View style={{ flexDirection: "row" }}>
            {secondaryButton("Sleep", () => void sleepSystem())}
            <Pressable
              onPress={() => void shutdownSystem()}
              style={{
                minWidth: 120,
                minHeight: 36,
                borderRadius: 9,
                paddingVertical: 7,
                paddingHorizontal: 16,
                backgroundColor: "#ff453a",
                justifyContent: "center",
                alignItems: "center",
                marginRight: 12,
              }}
            >
              <Text
                style={{
                  fontSize: 14,
                  lineHeight: 20,
                  fontWeight: "bold",
                  color: "#ffffff",
                  textAlign: "center",
                }}
              >
                Shut Down
              </Text>
            </Pressable>
            {secondaryButton("Restart", () => void restartSystem(), true)}
          </View>,
        )}
      </View>
    );
  }

  function renderSoundPane(): React.ReactElement {
    return (
      <View>
        {paneTitle("Sound", "Output volume for this device.")}
        {volumeError
          ? card(
              <>
                <Text
                  style={{
                    fontSize: 14.5,
                    lineHeight: 19,
                    fontWeight: "bold",
                    color: palette.text,
                  }}
                >
                  Audio is unavailable
                </Text>
                <Text
                  style={{
                    fontSize: 12.5,
                    lineHeight: 18,
                    color: palette.text2,
                    marginTop: 2,
                  }}
                >
                  The audio service could not be reached, so the volume cannot be read or
                  changed here.
                </Text>
              </>,
            )
          : volume === null
            ? card(
                <Text style={{ fontSize: 12.5, lineHeight: 18, color: palette.text2 }}>
                  Reading volume…
                </Text>,
              )
            : card(
                <>
                  <View style={{ flexDirection: "row", alignItems: "center" }}>
                    <View style={{ flex: 1, marginRight: 16 }}>
                      <Text
                        style={{
                          fontSize: 14.5,
                          lineHeight: 19,
                          fontWeight: "bold",
                          color: palette.text,
                        }}
                      >
                        Output volume
                      </Text>
                      <Text
                        style={{
                          fontSize: 12.5,
                          lineHeight: 18,
                          color: palette.text2,
                          marginTop: 2,
                        }}
                      >
                        Built-in speakers
                      </Text>
                    </View>
                    <Pressable
                      onPress={() => {
                        if (volume > 0) setVolumeTo(volume - 10);
                      }}
                      style={{
                        width: 32,
                        height: 32,
                        borderRadius: 8,
                        backgroundColor: palette.seg,
                        opacity: volume === 0 ? 0.45 : 1,
                        justifyContent: "center",
                        alignItems: "center",
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 17,
                          lineHeight: 21,
                          fontWeight: "bold",
                          color: palette.text,
                          textAlign: "center",
                        }}
                      >
                        -
                      </Text>
                    </Pressable>
                    <Text
                      style={{
                        fontSize: 13.5,
                        lineHeight: 18,
                        color: palette.text2,
                        width: 46,
                        textAlign: "right",
                      }}
                    >
                      {volume}%
                    </Text>
                    <Pressable
                      onPress={() => {
                        if (volume < 100) setVolumeTo(volume + 10);
                      }}
                      style={{
                        width: 32,
                        height: 32,
                        borderRadius: 8,
                        backgroundColor: palette.seg,
                        opacity: volume === 100 ? 0.45 : 1,
                        justifyContent: "center",
                        alignItems: "center",
                        marginLeft: 8,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 17,
                          lineHeight: 21,
                          fontWeight: "bold",
                          color: palette.text,
                          textAlign: "center",
                        }}
                      >
                        +
                      </Text>
                    </Pressable>
                  </View>
                  {/* The mockup's range track, as tap segments (a
                      Fabric Pressable carries no drag position —
                      the Music scrub pattern): 20 segments, filled
                      to the level in the accent. */}
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      marginTop: 14,
                    }}
                  >
                    {Array.from({ length: 20 }, (_, i) => (
                      <Pressable
                        key={i}
                        accessibilityLabel={"Volume " + (i + 1) * 5 + "%"}
                        onPress={() => setVolumeTo((i + 1) * 5)}
                        style={{
                          flex: 1,
                          height: 18,
                          justifyContent: "center",
                          marginRight: i === 19 ? 0 : 2,
                        }}
                      >
                        <View
                          style={{
                            height: 5,
                            borderRadius: 99,
                            backgroundColor:
                              volume >= (i + 1) * 5 ? accentFill : palette.switchOff,
                          }}
                        />
                      </Pressable>
                    ))}
                  </View>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      marginTop: 14,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 14.5,
                        lineHeight: 19,
                        fontWeight: "bold",
                        color: palette.text,
                      }}
                    >
                      Mute
                    </Text>
                    {toggleSwitch(muted, () => toggleMute())}
                  </View>
                  <Text
                    style={{
                      fontSize: 12.5,
                      lineHeight: 18,
                      color: palette.text2,
                      marginTop: 12,
                    }}
                  >
                    Input volume is not adjustable from Settings yet — SevynOS exposes no
                    system input-volume setting.
                  </Text>
                </>,
              )}
      </View>
    );
  }

  // Notifications (gap unit 28): the system is built (store,
  // banner, Center, badges, Focus) — this pane was a stale
  // placeholder claiming otherwise. Focus-only v1 (scope
  // decision): the toggle writes `notifications.focus`, the
  // overlay adopts + persists it (the same command path as the
  // tray moon and the Center toggle). Per-app toggles need a
  // store schema change and stay a follow-up.
  function renderNotificationsPane(): React.ReactElement {
    return (
      <View>
        {paneTitle("Notifications", "Banners, badges, and Focus.")}
        {card(
          <>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <View style={{ flex: 1, marginRight: 16 }}>
                <Text
                  style={{
                    fontSize: 14.5,
                    lineHeight: 19,
                    fontWeight: "bold",
                    color: palette.text,
                  }}
                >
                  Focus
                </Text>
                <Text
                  style={{
                    fontSize: 12.5,
                    lineHeight: 18,
                    color: palette.text2,
                    marginTop: 2,
                  }}
                >
                  Banners stay quiet; badges still count. Calls still ring.
                </Text>
              </View>
              {toggleSwitch(focusOn, () => toggleFocus())}
            </View>
            <Text
              style={{
                fontSize: 12.5,
                lineHeight: 18,
                color: palette.text2,
                marginTop: 12,
              }}
            >
              Notifications collect in the Notification Center (bell or clock in the top
              bar) whether Focus is on or off. Per-app notification settings are not
              available yet.
            </Text>
          </>,
        )}
      </View>
    );
  }

  function renderAccountsPane(): React.ReactElement {
    const expiry =
      account && account.signedIn && account.expiresIn > 0
        ? account.expiresIn >= 86400
          ? Math.floor(account.expiresIn / 86400) + " days"
          : account.expiresIn >= 3600
            ? Math.floor(account.expiresIn / 3600) + " hours"
            : Math.max(1, Math.floor(account.expiresIn / 60)) + " minutes"
        : null;
    return (
      <View>
        {paneTitle("Accounts", "Your Sevyn ID on this device.")}
        {card(
          <>
            <Text
              style={{
                fontSize: 14.5,
                lineHeight: 19,
                fontWeight: "bold",
                color: palette.text,
              }}
            >
              {account === null
                ? "Sevyn ID"
                : account.signedIn
                  ? "@" + account.handle
                  : "Not signed in"}
            </Text>
            <Text
              style={{
                fontSize: 12.5,
                lineHeight: 18,
                color: palette.text2,
                marginTop: 4,
              }}
            >
              {account === null
                ? "Reading the Sevyn ID record…"
                : account.signedIn
                  ? (account.verified
                      ? "Verified account."
                      : "Account not verified yet.") +
                    (expiry
                      ? " Session renews within " + expiry + "."
                      : account.needsRefresh
                        ? " Session renewal is due — it renews " +
                          "automatically, or tap Refresh."
                        : "")
                  : "Sign in with your Sevyn ID to use it on this device, or create one. There are no local user accounts yet — SevynOS is single-user."}
            </Text>
            {accountMessage ? (
              <Text
                style={{
                  fontSize: 12.5,
                  lineHeight: 18,
                  color: palette.text2,
                  marginTop: 8,
                }}
              >
                {accountMessage}
              </Text>
            ) : null}
            <View
              style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 14 }}
            >
              {accountSigningIn ? (
                secondaryButton("Cancel Sign-In", () =>
                  cancelAccountSignIn(),
                )
              ) : account?.signedIn ? (
                <>
                  {secondaryButton("Refresh", () => refreshAccount())}
                  {secondaryButton("Sign Out", () => signOutAccount(), true)}
                </>
              ) : (
                <>
                  {primaryButton("Sign In", () =>
                    void startAccountSignIn(false),
                  )}
                  {secondaryButton("Create Account", () =>
                    void startAccountSignIn(true),
                  )}
                  {secondaryButton("Refresh", () => refreshAccount(), true)}
                </>
              )}
            </View>
          </>,
        )}
      </View>
    );
  }

  function renderStoragePane(): React.ReactElement {
    const fmt = (bytes: number): string => {
      if (bytes < 0) return "unknown";
      if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(1) + " GB";
      if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + " MB";
      return Math.round(bytes / 1024) + " KB";
    };
    const volume = (
      label: string,
      sub: string,
      total: number,
      used: number,
      free: number,
    ): React.ReactElement => (
      <View style={{ marginTop: 14 }}>
        <Text
          style={{
            fontSize: 14.5,
            lineHeight: 19,
            fontWeight: "bold",
            color: palette.text,
          }}
        >
          {label}
        </Text>
        <Text
          style={{
            fontSize: 12.5,
            lineHeight: 18,
            color: palette.text2,
            marginTop: 4,
          }}
        >
          {storage === null
            ? "Reading disk usage…"
            : total < 0
              ? "This volume could not be read."
              : fmt(used) + " used of " + fmt(total) + " · " + fmt(free) + " free"}
        </Text>
        <Text
          style={{
            fontSize: 12.5,
            lineHeight: 18,
            color: palette.text2,
            marginTop: 2,
          }}
        >
          {sub}
        </Text>
      </View>
    );
    return (
      <View>
        {paneTitle("Storage", "Disk space on this device.")}
        {card(
          <>
            {volume(
              "Data",
              "Your files, apps and downloads (/data).",
              storage?.dataTotal ?? -1,
              storage?.dataUsed ?? -1,
              storage?.dataFree ?? -1,
            )}
            {volume(
              "System",
              "SevynOS itself (/). Updates install here.",
              storage?.systemTotal ?? -1,
              storage?.systemUsed ?? -1,
              storage?.systemFree ?? -1,
            )}
            <View style={{ flexDirection: "row", marginTop: 14 }}>
              {secondaryButton("Refresh", () => refreshStorage(), true)}
            </View>
          </>,
        )}
      </View>
    );
  }

  // Accessibility (2026-12-12): the six onboarding toggles,
  // editable after setup. Honest limit, same as onboarding: the
  // preferences persist immediately; enforcement (Genesis C14
  // bridge + host wiring, the shell screen reader) is separate
  // work, and the pane says so instead of pretending.
  function renderAccessibilityPane(): React.ReactElement {
    return (
      <View>
        {paneTitle("Accessibility", "Vision and keyboard assistance for this device.")}
        {card(
          <>
            {ACCESSIBILITY_TOGGLES.map((def, i) => toggleRow(def, i === 0))}
            <Text
              style={{
                fontSize: 12.5,
                lineHeight: 18,
                color: palette.text2,
                marginTop: 12,
              }}
            >
              Choices save immediately and are the same ones setup asked about. System
              enforcement is still landing, so a toggle may not change behaviour yet.
            </Text>
          </>,
        )}
      </View>
    );
  }

  // Language & Region (2026-12-12): the onboarding language/region
  // keys, changeable after setup. Region sets date/time formats;
  // language is the preferred system language.
  function renderLanguagePane(): React.ReactElement {
    return (
      <View>
        {paneTitle(
          "Language & Region",
          "Your language, and the region that sets dates, times, and formats.",
        )}
        {card(
          <>
            <Text
              style={{
                fontSize: 14,
                lineHeight: 19,
                fontWeight: "bold",
                color: palette.text,
                marginBottom: 10,
              }}
            >
              Language
            </Text>
            {segmentedControl(LANGUAGE_OPTIONS, language, (v) =>
              setChoiceSetting("language", v, setLanguage),
            )}
            <Text
              style={{
                fontSize: 14,
                lineHeight: 19,
                fontWeight: "bold",
                color: palette.text,
                marginTop: 16,
                marginBottom: 10,
              }}
            >
              Region
            </Text>
            {segmentedControl(REGION_OPTIONS, region, (v) =>
              setChoiceSetting("region", v, setRegion),
            )}
            <Text
              style={{
                fontSize: 12.5,
                lineHeight: 18,
                color: palette.text2,
                marginTop: 12,
              }}
            >
              Changes save immediately. Apps adopt the new language and formats as they
              next launch.
            </Text>
          </>,
        )}
      </View>
    );
  }

  // Keyboard (2026-12-12): the layout picked in setup, changeable
  // here. Same honest limit as onboarding: the choice persists
  // immediately; the host keymap wiring is separate work.
  function renderKeyboardPane(): React.ReactElement {
    return (
      <View>
        {paneTitle("Keyboard", "The layout that matches your keys.")}
        {card(
          <>
            <Text
              style={{
                fontSize: 14,
                lineHeight: 19,
                fontWeight: "bold",
                color: palette.text,
                marginBottom: 10,
              }}
            >
              Layout
            </Text>
            {segmentedControl(KEYBOARD_OPTIONS, keyboardLayout, (v) =>
              setChoiceSetting("keyboard", v, setKeyboardLayout),
            )}
            <Text
              style={{
                fontSize: 12.5,
                lineHeight: 18,
                color: palette.text2,
                marginTop: 12,
              }}
            >
              The layout choice saves immediately. Keymap enforcement in the input host is
              still landing, so typing may not change yet.
            </Text>
          </>,
        )}
      </View>
    );
  }

  function renderPane(): React.ReactElement {
    switch (pane) {
      case "about":
        return renderAboutPane();
      case "datetime":
        return renderDateTimePane();
      case "channel":
        return renderChannelPane();
      case "code":
        return renderCodePane();
      case "wifi":
        return renderWifiPane();
      case "bluetooth":
        return renderBluetoothPane();
      case "relay":
        return renderRelayPane();
      case "ai":
        return renderAiPane();
      case "agent":
        return renderAgentPane();
      case "activity":
        return renderActivityPane();
      case "appearance":
        return renderAppearancePane();
      case "displays":
        return renderDisplaysPane();
      case "power":
        return renderPowerPane();
      case "sound":
        return renderSoundPane();
      case "notifications":
        return renderNotificationsPane();
      case "privacy":
        return renderPrivacyPane();
      case "accounts":
        return renderAccountsPane();
      case "storage":
        return renderStoragePane();
      case "accessibility":
        return renderAccessibilityPane();
      case "language":
        return renderLanguagePane();
      case "keyboard":
        return renderKeyboardPane();
      case "controllers":
        return renderControllersPane();
    }
  }

  // The sidebar search filters rows by label (case-insensitive);
  // a group with no matches hides its header too.
  const query = navSearch.trim().toLowerCase();
  const visibleGroups = NAV_GROUPS.map((g) => ({
    title: g.title,
    items: g.items.filter((it) => query === "" || it.label.toLowerCase().includes(query)),
  })).filter((g) => g.items.length > 0);

  const narrow = windowWidth > 0 && windowWidth <= 640;
  const sidebarWidth = windowWidth > 0 && windowWidth <= 820 ? 232 : 252;
  const paneLabel =
    NAV_GROUPS.flatMap((g) => g.items).find((it) => it.id === pane)?.label ?? "Settings";

  const sidebar = (
    <View
      style={{
        width: narrow ? "100%" : sidebarWidth,
        flex: narrow ? 1 : undefined,
        backgroundColor: narrow ? palette.win : palette.sidebar,
        borderRightWidth: narrow ? 0 : 1,
        borderRightColor: palette.sep,
      }}
    >
      {/* Profile row (mockup .profile): avatar + name, opens
          About. There is no identity read in Settings yet, so it
          names the device, not a person — never a hardcoded user. */}
      <Pressable
        onPress={() => selectPane("about")}
        style={{
          flexDirection: "row",
          alignItems: "center",
          marginTop: 12,
          marginHorizontal: 14,
          paddingVertical: 9,
          paddingHorizontal: 10,
          borderRadius: 12,
        }}
      >
        <View
          style={{
            width: 42,
            height: 42,
            borderRadius: 21,
            backgroundColor: accentFill,
            backgroundImage:
              "linear-gradient(140deg, " + accentFill + "cc, " + accentFill + ")",
            justifyContent: "center",
            alignItems: "center",
            marginRight: 11,
          }}
        >
          <Text
            style={{
              fontSize: 17,
              lineHeight: 21,
              fontWeight: "bold",
              color: "#ffffff",
              textAlign: "center",
            }}
          >
            7
          </Text>
        </View>
        <View style={{ flex: 1 }}>
          <Text
            style={{
              fontSize: 14.5,
              lineHeight: 18,
              fontWeight: "bold",
              color: palette.text,
            }}
          >
            SevynOS
          </Text>
          <Text style={{ fontSize: 12, lineHeight: 16, color: palette.text2 }}>
            About this device
          </Text>
        </View>
      </Pressable>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          height: 32,
          borderRadius: 9,
          borderWidth: 1,
          borderColor: palette.fieldBorder,
          backgroundColor: palette.field,
          marginTop: 10,
          marginHorizontal: 14,
          marginBottom: 4,
          paddingLeft: 9,
          paddingRight: 10,
        }}
      >
<VectorIcon name="search" size={15} color={palette.text} style={{ marginRight: 6 }} />
        <TextInput
          value={navSearch}
          onChangeText={setNavSearch}
          placeholder="Search"
          placeholderTextColor={palette.text3}
          accessibilityLabel="Search settings"
          autoCapitalize="none"
          autoCorrect={false}
          style={{ flex: 1, height: 32, fontSize: 13.5, color: palette.text }}
        />
      </View>
      <ScrollView style={{ flex: 1 }}>
        <View
          style={{
            paddingTop: 8,
            paddingHorizontal: 10,
            paddingBottom: 16,
          }}
        >
          {visibleGroups.map((g, gi) => (
            <View key={g.title}>
              <Text
                style={{
                  fontSize: 11,
                  lineHeight: 15,
                  fontWeight: "bold",
                  letterSpacing: 0.66,
                  color: palette.text3,
                  marginTop: gi === 0 ? 6 : 16,
                  marginHorizontal: 8,
                  marginBottom: 5,
                }}
              >
                {g.title.toUpperCase()}
              </Text>
              {g.items.map((it) => navRow(it))}
            </View>
          ))}
          {visibleGroups.length === 0 ? (
            <Text
              style={{
                fontSize: 13,
                lineHeight: 18,
                color: palette.text2,
                paddingVertical: 14,
                paddingHorizontal: 10,
              }}
            >
              No settings match.
            </Text>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );

  return (
    <View
      style={{
        flex: 1,
        flexDirection: "row",
        backgroundColor: palette.win,
      }}
    >
      {narrow ? null : sidebar}
      <View style={{ flex: 1 }}>
        {narrow ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              paddingVertical: 12,
              paddingHorizontal: 16,
              borderBottomWidth: 1,
              borderBottomColor: palette.sep,
            }}
          >
            <Pressable
              onPress={() => setNavOpen(true)}
              style={{
                flexDirection: "row",
                alignItems: "center",
                paddingVertical: 6,
                paddingRight: 8,
              }}
            >
<VectorIcon name="chevron-back" size={18} color={accentFill} style={{ marginRight: 4 }} />
              <Text
                style={{
                  fontSize: 15,
                  lineHeight: 20,
                  fontWeight: "bold",
                  color: accentFill,
                }}
              >
                Settings
              </Text>
            </Pressable>
            <Text
              style={{
                fontSize: 16,
                lineHeight: 21,
                fontWeight: "bold",
                color: palette.text,
                marginLeft: 10,
              }}
            >
              {paneLabel}
            </Text>
          </View>
        ) : null}
        <ScrollView style={{ flex: 1 }}>
          <View
            style={{
              alignItems: "center",
              paddingTop: narrow ? 20 : 30,
              paddingHorizontal: narrow ? 16 : windowWidth <= 820 ? 22 : 38,
              paddingBottom: 88,
            }}
          >
            <View style={{ width: "100%", maxWidth: 680 }}>{renderPane()}</View>
          </View>
        </ScrollView>
        {statusToast()}
      </View>
      {narrow && navOpen ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: 0,
            bottom: 0,
            zIndex: 25,
            backgroundColor: palette.win,
          }}
        >
          {sidebar}
        </View>
      ) : null}
    </View>
  );
}
