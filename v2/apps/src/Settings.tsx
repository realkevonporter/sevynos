// SevynOS v2 M4 — the Settings system app.
//
// Redesign (2026-12-07, REPORT.md §5): macOS-style two-pane layout.
// A 220px sidebar carries the grouped navigation (General, Network &
// Internet, AI & Automations, Appearance & Display, System &
// Hardware) with a search field on top; the content pane shows one
// pane at a time in grouped cards (surface, border, radius 10).
// Control geometry follows the tokens: radius 6, 32px compact /
// 36px action heights, the accent as the only active signal (no
// neutral-inverted active states). Wi-Fi shows 4-bar signal
// indicators instead of the raw dBm readout. Transient inline
// messages became one persistent status banner at the top of the
// content pane, showing the active pane's last status.
//
// Every section's CLI/state logic is unchanged from the
// single-column version — only the render moved into per-pane
// components + sidebar nav + search. The harness-visible contracts
// are preserved: `sevyn update channel` still logs
// `SETTINGS channel=<c>` after every apply, `sevyn ai select`
// still logs `SETTINGS ai=<id>`, and the pane titles keep the
// strings the e2e checks assert on ("Channel: nightly", "AI:
// gemini-ai", "Relay: off", "Shut Down", "Restart", "Scan").
//
// SIDEBAR GEOMETRY — the e2e harness clicks nav rows by these
// coordinates (window coords = app coords + 40px title bar):
// search marginTop 8, height 32; group header height 24 with a
// 12px gap above it; nav rows 32px, no gaps. Row centres (app
// coords): About This SevynOS 92, Date & Time 124, Software Update
// 156, Sevyn Code 188, Wi-Fi 256, AI Relay 288, AI Assistant 356,
// Relay Agent 388, AI Activity 420, Appearance 488, Displays 520,
// Power 588, Sound 620, Notifications 652, Privacy & Security 684,
// Accessibility 716. If these metrics move, update m4-check.mjs,
// m4.5-check.mjs, m9-check.mjs and app-e2e-test.js in the same PR.
// Below 600px surface width (phone guest) the sidebar is a 64px
// icon rail instead — same bundle, responsive, no mobile fork.
//
// NEW panes and their backing (honest-placeholder policy — a pane
// shows a real control only where an underlying setting exists):
// About This SevynOS reads the live machine through `sevyn files
// cat` (port of v2/shell/src/about.ts: DMI, /proc/cpuinfo,
// /proc/meminfo, DRM PCI ids, `sevyn files volumes`,
// /usr/share/sevyn/os-version); unreadable fields read "Unknown",
// never guessed. Sound drives the real system volume — `sevyn
// volume set <n>` (statusd, the tray's source of truth) plus
// SevynAudio.setHardwareVolume (audiod MIXERVOLUME) — read back
// through SevynAudio.status(). Notifications and Accessibility
// have no underlying setting yet (no Do Not Disturb, text-scale or
// high-contrast verb exists), so they are honest placeholders, not
// fake controls. Privacy & Security has backing now: the passcode
// section drives `sevyn lock` (see readPasscodeStatus) — there is
// no per-app permission store yet, so that part stays out.
//
// Changes a real, persisted system value: the update channel
// (nightly vs stable), written to /data/update-config.json through
// `sevyn update channel` and read back through `sevyn update
// status`. The app logs SETTINGS channel=<c> after every apply —
// the harness asserts on that line, then reads the persisted value
// itself over the updater's control serial.
//
// Also shows Sevyn Code status (read-only) and the AI-choice surface
// (M4.5): which AI is plugged into the connector, picked through
// `sevyn ai select` and read back through `sevyn ai list`. The
// daemon persists the choice, so the selected AI survives a reboot.
//
// M9 adds the Wi-Fi section: scan for networks, connect with a
// password, show the connected state — through `sevyn net wifi`
// (scan/status/connect/disconnect/forget). Scan and connect run
// async (they wait seconds); the section degrades cleanly to "No
// Wi-Fi hardware" where there is no wlan device (QEMU). The body
// scrolls, so the new section never clips the older ones at the
// default 800x500 window.
//
// The Date & Time section shows the clock, last sync, and timezone
// through `sevyn time` (status/sync/timezone). Sync Now runs the
// NTP client in the CLI and the privileged set in statusd, so it
// works from the unprivileged session — the path Genesis lost in
// cc1639c. The section degrades to "unavailable" where statusd is
// unreachable.
//
// The Power section (shutdown fix) shuts down or restarts the
// system through `sevyn poweroff` / `sevyn reboot` — the same verbs
// the tray power menu runs.
//
// The Appearance section picks the light/dark mode, the desktop
// wallpaper (style + solid color), and the accent through `sevyn
// settings get/set`, backed by /data/settings.json. The shell
// re-reads the settings when Settings closes, so the new mode /
// wallpaper / accent applies then — not while Settings stays open.
// The mode is the SAME `mode` setting the shell reads and the
// Control Center writes (dark default) — there is one appearance
// source of truth, not a Settings-only one.

import * as React from "react";
import { View, Text, Pressable, ScrollView, TextInput } from "./host";
import { AgentAccess } from "./agent-access";
import { VectorIcon, VectorIconMCI } from "./vector-icon";
import {
  runCli,
  runCliAsync,
  runCliStream,
  parseField,
} from "./cli";
import {
  readThemeMode,
  resolveAccent,
  selectionTint,
  tokens,
  typeStyle,
  useTheme,
} from "./theme";
import { SevynAudio } from "../../rn/renderer/sevyn-audio";
import {
  subscribeStatus,
  getStatusSnapshot,
  subscribeSurfaceSize,
  getSurfaceSizeSnapshot,
} from "../../rn/renderer/sevyn-renderer";
import {
  parseUpdateStatus,
  deriveUpdateView,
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
  { name: "Violet", value: "violet", fill: "#5B5BD6" },
  { name: "Coral", value: "coral", fill: "#FF6B4A" },
  { name: "Teal", value: "teal", fill: "#0EA5A5" },
  { name: "Rose", value: "rose", fill: "#E84A7A" },
  { name: "Sky", value: "sky", fill: "#0284C7" },
] as const;

function readAccent(): string {
  const { out } = runCli("sevyn settings get accent");
  return parseField(out, "accent") ?? "violet";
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
// Parsing + state derivation live in update-ui.ts (pure, unit-tested);
// this file owns the CLI verbs (check / apply / cancel / restart —
// the daemon contract from PR #519) and the render. Nothing here
// downloads on its own: opening the pane checks the signed feed
// (manifest only), and the ~665 MB download starts only from the
// Download and Install button.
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
/** Idle auto-lock delays offered in the Privacy & Security pane (P4, D-L2); 0 = never. */
const LOCK_TIMEOUTS = [
  { label: "1 min", value: 1 },
  { label: "5 min", value: 5 },
  { label: "7 min", value: 7 },
  { label: "15 min", value: 15 },
  { label: "30 min", value: 30 },
  { label: "Never", value: 0 },
] as const;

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

/** The idle auto-lock delay in minutes (lockTimeout, default 7; 0 = never). */
function readLockTimeout(): number {
  const { out } = runCli("sevyn settings get lockTimeout");
  const n = parseInt(parseField(out, "lockTimeout") ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : 7;
}

/** Lock at boot (lockAtBoot, default on). */
function readLockAtBoot(): boolean {
  const { out } = runCli("sevyn settings get lockAtBoot");
  return parseField(out, "lockAtBoot") !== "0";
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
  | "accessibility";

const PANE_ICONS: Record<PaneId, string> = {
  about: "information",
  datetime: "time-outline",
  channel: "refresh",
  code: "code-slash",
  wifi: "wifi",
  relay: "locate-outline",
  ai: "sparkles",
  agent: "robot-outline",
  activity: "list-outline",
  appearance: "contrast-outline",
  displays: "desktop-outline",
  power: "flash",
  sound: "volume-high",
  notifications: "notifications",
  privacy: "lock-closed",
  accessibility: "accessibility",
};

const NAV_GROUPS: { title: string; items: { id: PaneId; label: string }[] }[] = [
  {
    title: "General",
    items: [
      { id: "about", label: "About This SevynOS" },
      { id: "datetime", label: "Date & Time" },
      // Pane id stays "channel" (the settings.section deep-link and
      // the launcher target key on it); the label is Software Update
      // since the pane grew check/download/install/restart
      // (2026-12-11). The channel picker lives inside it.
      { id: "channel", label: "Software Update" },
      { id: "code", label: "Sevyn Code" },
    ],
  },
  {
    title: "Network & Internet",
    items: [
      { id: "wifi", label: "Wi-Fi" },
      { id: "relay", label: "AI Relay" },
    ],
  },
  {
    title: "AI & Automations",
    items: [
      { id: "ai", label: "AI Assistant" },
      { id: "agent", label: "Relay Agent" },
      { id: "activity", label: "AI Activity" },
    ],
  },
  {
    title: "Appearance & Display",
    items: [
      { id: "appearance", label: "Appearance" },
      { id: "displays", label: "Displays" },
    ],
  },
  {
    title: "System & Hardware",
    items: [
      { id: "power", label: "Power" },
      { id: "sound", label: "Sound" },
      { id: "notifications", label: "Notifications" },
      { id: "privacy", label: "Privacy & Security" },
      { id: "accessibility", label: "Accessibility" },
    ],
  },
];

export function Settings(): React.ReactElement {
  // Lazy initializers: the reads run once, synchronously, on mount
  // (this renderer is sync; there is no effect flush to wait for).
  const [channel, setChannel] = React.useState<string>(() => readChannel());
  // Software Update pane state. `update` is the daemon's status line,
  // re-read on pane open, on the update.* status keys, and on a 1 s
  // poll while a check/apply is in flight. The rest is pane-local:
  // a Settings-triggered check, its failure (offline card), the
  // Later dismissals, the stall Keep Waiting ack, and the one-time
  // "Updated to" card.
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
  const [powerMessage, setPowerMessage] = React.useState<string>("");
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
  // P2 facelift: the palette for this app's bodies, rows and buttons
  // (read once on mount; a mode change applies on the next launch).
  // themeMode above stays the Appearance switch's own state.
  const { mode, colors, accent: themeAccent, accentFill } = useTheme();
  const resolvedAccent = resolveAccent(themeAccent, mode);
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
  // has no backlight ("unknown" — QEMU).
  const [brightness, setBrightness] = React.useState<number | null>(() =>
    readBrightness(),
  );

  // Redesign: the two-pane navigation. Wi-Fi is the default pane
  // (it comes first, and the mockup shows it selected). About is
  // read lazily on first pick (see selectPane), never on mount.
  const [pane, setPane] = React.useState<PaneId>("wifi");
  // Launcher deep-link (gap unit 20): the shell sets the
  // `settings.section` status key to a pane id before launching
  // Settings — on mount (fresh launch) and while running (a
  // single-instance focus). Read through the renderer's status
  // store (the Music mini-player pattern): the store owns the
  // single onStatus handler, so an app must never register its
  // own — and the store flushes synchronously, so the pane
  // switches on the very same present as the key arriving. Needs
  // the `status.read` manifest permission (make-bundles.py):
  // without it getStatus() returns {} and no push ever arrives.
  // An unknown id is ignored and the key is left, like Messages
  // leaves an unloaded room. A known id selects its pane and
  // clears the key so it fires once.
  const sectionSnapshot = React.useSyncExternalStore(
    subscribeStatus,
    getStatusSnapshot,
  ) as {
    "settings.section"?: string;
    "update.available"?: string;
    "update.phase"?: string;
    "notifications.focus"?: string;
  };
  const sectionId = sectionSnapshot["settings.section"] ?? null;
  // Phone width (the same bundle in the mobile guest, ~384px):
  // the 220px labelled sidebar would leave a ~164px pane, so
  // below 600px the sidebar collapses to a 64px icon rail (no
  // search, no group headers, no labels) and the pane takes the
  // rest. Desktop widths are untouched — the e2e sidebar
  // geometry in the header comment still holds there.
  const surfaceSize = React.useSyncExternalStore(
    subscribeSurfaceSize,
    getSurfaceSizeSnapshot,
  );
  const narrow = surfaceSize.width > 0 && surfaceSize.width < 600;
  // The daemon publishes update.available / update.phase (#519): a
  // change while the Software Update pane is open re-reads the full
  // status line, so a background check finding a version (or an
  // apply started in Terminal) shows up without reopening Settings.
  const updateAvailableKey = sectionSnapshot["update.available"] ?? null;
  const updatePhaseKey = sectionSnapshot["update.phase"] ?? null;
  // Focus (gap unit 28): the overlay owns the notification store
  // and publishes `notifications.focus`; Settings reads it live
  // through the same snapshot and writes it as a command (the
  // overlay adopts + persists).
  const focusOn = sectionSnapshot["notifications.focus"] === "on";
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
  // Software Update: re-read on the daemon's status keys, and poll
  // the status line once a second while a check/apply is in flight
  // (self-rescheduling timeout — no setInterval in this runtime).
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
  // Passcode (P4): the device lock code. The fields hold the codes
  // only until the attempt returns, then they are cleared — the
  // code is never left sitting in state, never logged (the audit
  // line carries only set/changed/cleared), and never echoed (the
  // inputs are secureTextEntry). The apply calls the argv form of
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

  // Lock screen (P4, D-L2): the idle auto-lock delay and the
  // lock-at-boot toggle. Read once at mount; each write goes
  // straight to the settings store (the shell's idle poll re-reads
  // the timeout on every tick, so a change here takes effect
  // without a restart).
  const [lockTimeout, setLockTimeout] = React.useState<number>(() => readLockTimeout());
  const [lockAtBoot, setLockAtBoot] = React.useState<boolean>(() => readLockAtBoot());
  function setLockTimeoutTo(next: number): void {
    const { code } = runCli("sevyn settings set lockTimeout " + String(next));
    if (code !== 0) {
      setMessage("Could not set the lock timeout.");
      return;
    }
    setLockTimeout(next);
  }
  function setLockAtBootTo(next: boolean): void {
    const { code } = runCli("sevyn settings set lockAtBoot " + (next ? "1" : "0"));
    if (code !== 0) {
      setMessage("Could not set lock at boot.");
      return;
    }
    setLockAtBoot(next);
  }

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
    // A channel switch changes what "available" means: re-read, and
    // check the new channel's feed right away.
    refreshUpdate();
    void checkForUpdates();
  }

  // --- Software Update actions -------------------------------------------
  // Every verb is the CLI's (one backend with Terminal): check /
  // apply / cancel / restart. Apply runs async and outlives this
  // pane — the CLI subscribes to the daemon and resolves at
  // restart-pending/failed, while the 1 s status poll below drives
  // the progress bar. Closing Settings never cancels an update.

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

  // Pane-open entry: fresh status, the one-time "Updated to" card,
  // and a feed check (manifest only) unless one just ran or an
  // apply/restart is already in flight.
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
  function joinRelay(): void {
    if (loginServer.trim() === "" || relayKey.trim() === "") {
      setRelayMessage("Enter a login server and an auth key first.");
      return;
    }
    const { code } = runCli(
      "sevyn files write /tmp/relay-authkey.tmp " + q(relayKey.trim()),
    );
    if (code !== 0) {
      setRelayMessage("Could not join the tailnet.");
      return;
    }
    const joined = runCli(
      "sevyn tailscale up --login-server " +
        q(loginServer.trim()) +
        " --file /tmp/relay-authkey.tmp --confirm --via settings",
    );
    if (joined.code !== 0) {
      setRelayMessage("Could not join the tailnet.");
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
  // the applied percent (the 5% floor clamps there).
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
    if (next === "about" && about === null) {
      setAbout(readAboutInfo());
    }
    if (next === "channel") {
      openUpdatePane();
    }
  }

  // The persistent status banner: the active pane's last status,
  // replacing the old transient inline messages (which shifted
  // layout and vanished). `message` is shared by the channel
  // switch, the AI select and god mode, so the AI pane shows it
  // too; the Appearance pane reports mode, then wallpaper, then
  // accent, first non-empty wins.

  // Typed-actions bridge (A3), refreshed each render. This copy
  // has no dock-position picker, so that one runs the same verbs
  // the Fabric pane runs (persist + live verb).
  settingsAgentBridge = {
    setWallpaper: (style, color) => {
      setWallpaperStyleTo(style);
      if (color !== undefined) setWallpaperColorTo(color);
    },
    setDockPosition: (position) => {
      const persisted = runCli("sevyn settings set dockPosition " + position);
      if (persisted.code === 0) publishSettingChanged("dockPosition", position);
      runCli("sevyn shell dock-position " + position);
    },
    forgetWifi: (ssid) => forgetWifi(ssid),
    openSection: (section) => selectPane(section as PaneId),
    section: () => pane,
  };

  function paneMessage(): string {
    switch (pane) {
      case "wifi":
        return wifiMessage;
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

  // ---- Redesign render helpers (token geometry) ----
  //
  // Cards: the host painter draws filled rects, not border strokes
  // (sevyn-renderer emits `rect` ops with colour + radius only), so
  // a visible 1px edge is the ControlCenter/dock edge-ring pattern:
  // the outer View is the edge colour with padding 1, the inner
  // View the surface fill. `borderWidth`/`borderColor` styles are
  // layout-only here and are never used for a painted edge.
  function card(content: React.ReactElement): React.ReactElement {
    return (
      <View
        style={{
          backgroundColor: colors.border,
          borderRadius: 10,
          padding: 1,
          marginTop: 12,
        }}
      >
        <View
          style={{
            backgroundColor: colors.surface,
            borderRadius: 9,
            padding: 15,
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
          backgroundColor: colors.border,
          borderRadius: 12,
          padding: 1,
          marginTop: 12,
        }}
      >
        <View
          style={{
            backgroundColor: colors.surface,
            borderRadius: 11,
            padding: 15,
          }}
        >
          {content}
        </View>
      </View>
    );
  }

  function paneTitle(title: string, subhead?: string): React.ReactElement {
    return (
      <View>
        <Text
          style={{
            ...typeStyle("title1"),
            fontWeight: "bold",
            color: colors.textPrimary,
          }}
        >
          {title}
        </Text>
        {subhead ? (
          <Text
            style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 4 }}
          >
            {subhead}
          </Text>
        ) : null}
      </View>
    );
  }

  // The persistent status banner: the active pane's last status
  // (see paneMessage). A surface card with an edge ring, above the
  // pane content — never an inline text that shifts layout.
  function statusBanner(): React.ReactElement | null {
    const text = paneMessage();
    if (text === "") return null;
    return (
      <View
        style={{
          backgroundColor: colors.border,
          borderRadius: 6,
          padding: 1,
          marginBottom: 12,
        }}
      >
        <View
          style={{
            backgroundColor: colors.surface,
            borderRadius: 5,
            padding: 11,
          }}
        >
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>{text}</Text>
        </View>
      </View>
    );
  }

  // The standard 44x24 toggle (radius 12, 20px knob): a Pressable
  // track, since the host has no Switch component. On = accent
  // track, knob right; off = hover track, knob left.
  function toggleSwitch(on: boolean, onPress: () => void): React.ReactElement {
    return (
      <Pressable
        onPress={onPress}
        style={{
          width: 44,
          height: 24,
          borderRadius: 12,
          backgroundColor: on ? accentFill : colors.hover,
          justifyContent: "center",
        }}
      >
        <View
          style={{
            width: 20,
            height: 20,
            borderRadius: 10,
            backgroundColor: "#ffffff",
            marginLeft: on ? 22 : 2,
          }}
        />
      </Pressable>
    );
  }

  // One dialog button (36px high, min width 96, gap 12 between
  // buttons — the caller puts a 12px spacer View between them).
  // Apple order: Cancel leading, Confirm trailing; the caller
  // renders them in that order.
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
          height: 36,
          borderRadius: 6,
          backgroundColor: primary ? fill : colors.hover,
          justifyContent: "center",
          alignItems: "center",
          paddingLeft: 12,
          paddingRight: 12,
        }}
      >
        <Text
          style={{
            ...typeStyle("body"),
            fontWeight: "bold",
            color: primary ? "#ffffff" : colors.textPrimary,
            textAlign: "center",
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  // A primary action button (36px high, radius 6, accent fill) and
  // a secondary button (36px high, radius 6, hover fill). Disabled
  // is opacity 0.4 (redesign §4) — never a fill swap.
  function primaryButton(
    label: string,
    onPress: () => void,
    disabled?: boolean,
  ): React.ReactElement {
    return (
      <Pressable
        onPress={onPress}
        style={{
          width: 120,
          height: 36,
          borderRadius: 6,
          backgroundColor: accentFill,
          opacity: disabled ? 0.4 : 1,
          justifyContent: "center",
          alignItems: "center",
          marginRight: 12,
        }}
      >
        <Text
          style={{
            ...typeStyle("body"),
            fontWeight: "bold",
            color: resolvedAccent.onFill,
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
          width: 120,
          height: 36,
          borderRadius: 6,
          backgroundColor: colors.hover,
          justifyContent: "center",
          alignItems: "center",
          marginRight: last ? 0 : 12,
        }}
      >
        <Text
          style={{ ...typeStyle("body"), color: colors.textPrimary, textAlign: "center" }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  // Software Update action button: primaryButton's geometry at a
  // wider fixed width — "Download and Install" / "Check for
  // Updates" do not fit the shared 120px button.
  function updateButton(
    label: string,
    onPress: () => void,
    primary: boolean,
    disabled?: boolean,
  ): React.ReactElement {
    return (
      <Pressable
        onPress={onPress}
        style={{
          width: 190,
          height: 36,
          borderRadius: 6,
          backgroundColor: primary ? accentFill : colors.hover,
          opacity: disabled ? 0.4 : 1,
          justifyContent: "center",
          alignItems: "center",
          marginRight: 12,
        }}
      >
        <Text
          style={{
            ...typeStyle("body"),
            fontWeight: primary ? "bold" : "normal",
            color: primary ? resolvedAccent.onFill : colors.textPrimary,
            textAlign: "center",
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  // A segmented control (32px high, radius 6): the container is
  // the hover fill and the active segment is the accent pill
  // (28px high, radius 4). The width is explicit (120px per
  // segment + 4px padding) so the m4 colour finder reads the
  // inactive half as one run — see the header comment.
  function segmentedControl(
    options: { label: string; value: string }[],
    current: string,
    onSelect: (value: string) => void,
  ): React.ReactElement {
    return (
      <View
        style={{
          flexDirection: "row",
          width: options.length * 120 + 4,
          backgroundColor: colors.hover,
          borderRadius: 6,
          padding: 2,
        }}
      >
        {options.map((o) => {
          const active = current === o.value;
          return (
            <Pressable
              key={o.value}
              onPress={() => onSelect(o.value)}
              style={{
                width: 120,
                height: 28,
                borderRadius: 4,
                backgroundColor: active ? accentFill : "transparent",
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text
                style={{
                  ...typeStyle("title3"),
                  fontWeight: active ? "bold" : "normal",
                  color: active ? resolvedAccent.onFill : colors.textPrimary,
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

  // A discrete option pill (32px high, radius 6, min width 120):
  // the AI backends and the per-output display modes. Active is
  // the accent fill; inactive is the hover fill — the m4.5 finder
  // reads the inactive pills as #374151 runs.
  function optionPill(
    label: string,
    active: boolean,
    onPress: () => void,
  ): React.ReactElement {
    return (
      <Pressable
        onPress={onPress}
        style={{
          minWidth: 120,
          height: 32,
          borderRadius: 6,
          backgroundColor: active ? accentFill : colors.hover,
          justifyContent: "center",
          alignItems: "center",
          marginRight: 12,
          paddingLeft: 12,
          paddingRight: 12,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Text
            style={{
              ...typeStyle("title3"),
              fontWeight: active ? "bold" : "normal",
              color: active ? resolvedAccent.onFill : colors.textPrimary,
              textAlign: "center",
            }}
          >
            {label.replace(/ ★$/, "")}
          </Text>
          {label.endsWith(" ★") ? (
            <VectorIcon
              name="star"
              size={13}
              color={active ? resolvedAccent.onFill : colors.textPrimary}
              style={{ marginLeft: 5 }}
            />
          ) : null}
        </View>
      </Pressable>
    );
  }

  // The Wi-Fi signal indicator: MCI wifi-strength glyph for the
  // bar count (0 = outline), accent coloured.
  function signalBars(bars: number): React.ReactElement {
    const clamped = Math.max(0, Math.min(4, bars));
    return (
      <VectorIconMCI
        name={clamped === 0 ? "wifi-strength-outline" : "wifi-strength-" + clamped}
        size={18}
        color={accentFill}
      />
    );
  }

  // One sidebar nav row (32px, radius 6): active is the accent
  // tint at 15% with accent text, inactive is plain primary text.
  function navRow(id: PaneId, label: string): React.ReactElement {
    const active = pane === id;
    return (
      <Pressable
        key={id}
        onPress={() => selectPane(id)}
        style={{
          height: 32,
          borderRadius: 6,
          marginLeft: 8,
          marginRight: 8,
          paddingLeft: narrow ? 0 : 12,
          paddingRight: narrow ? 0 : 12,
          justifyContent: "center",
          backgroundColor: active
            ? selectionTint(themeAccent, mode, 0.15)
            : "transparent",
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: narrow ? "center" : "flex-start",
          }}
        >
          {id === "agent" ? (
            <VectorIconMCI
              name={PANE_ICONS[id]}
              size={16}
              color={active ? resolvedAccent.text : colors.textPrimary}
              style={{ marginRight: narrow ? 0 : 8 }}
            />
          ) : (
            <VectorIcon
              name={PANE_ICONS[id]}
              size={16}
              color={active ? resolvedAccent.text : colors.textPrimary}
              style={{ marginRight: narrow ? 0 : 8 }}
            />
          )}
          {narrow ? null : (
            <Text
              style={{
                ...typeStyle("body"),
                color: active ? resolvedAccent.text : colors.textPrimary,
              }}
            >
              {label}
            </Text>
          )}
        </View>
      </Pressable>
    );
  }

  function aboutRow(label: string, value: string, first: boolean): React.ReactElement {
    return (
      <View style={{ flexDirection: "row", marginTop: first ? 0 : 8 }}>
        <Text style={{ ...typeStyle("body"), color: colors.textSecondary, width: 120 }}>
          {label}
        </Text>
        <Text style={{ ...typeStyle("body"), color: colors.textPrimary, flex: 1 }}>
          {value}
        </Text>
      </View>
    );
  }

  // An honest placeholder pane: a heading that says the setting is
  // not available yet, and why — never a control with nothing
  // behind it.
  function placeholderPane(
    title: string,
    heading: string,
    body: string,
  ): React.ReactElement {
    return (
      <View>
        {paneTitle(title)}
        {card(
          <>
            <Text
              style={{
                ...typeStyle("body"),
                fontWeight: "bold",
                color: colors.textPrimary,
              }}
            >
              {heading}
            </Text>
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 4 }}
            >
              {body}
            </Text>
          </>,
        )}
      </View>
    );
  }

  // Wi-Fi network row (44px, radius 6): SSID + Connected/Known
  // suffix, 4-bar signal indicator, Secured/Open badge. The tap
  // logic is unchanged — a saved secured network tries its stored
  // password first and prompts only if that fails; an unsaved
  // secured network prompts; an open network connects directly.
  function networkRow(n: WifiNetwork): React.ReactElement {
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
            // Saved secured network: try the stored password first.
            // If that fails (wrong/stale PSK), offer the password
            // prompt so the password can be re-typed — a saved
            // network used to fail forever with no way to re-enter
            // it.
            const ok = await connectWifi(n.ssid, "");
            if (!ok) {
              setSelected(n.ssid);
              setPassword("");
              setWifiUsername("");
            }
          } else {
            // Open network: connect without a prompt.
            void connectWifi(n.ssid, "");
          }
        }}
        style={{
          flexDirection: "row",
          alignItems: "center",
          backgroundColor: colors.elevated,
          borderRadius: 6,
          height: 44,
          paddingLeft: 12,
          paddingRight: 12,
          marginTop: 8,
        }}
      >
        <Text style={{ ...typeStyle("body"), color: colors.textPrimary, flex: 1 }}>
          {n.ssid}
          {isConnected ? " · Connected" : n.saved ? " · Known" : ""}
        </Text>
        {signalBars(signalBarsFor(n.signal))}
        <Text
          style={{ ...typeStyle("body"), color: colors.textSecondary, marginLeft: 8 }}
        >
          {n.akm === "enterprise" ? "Enterprise" : n.secured ? "Secured" : "Open"}
        </Text>
      </Pressable>
    );
  }

  // Inline password expansion below the selected network: 32px
  // input, 32px Connect (accent; disabled at opacity 0.4 until a
  // password is typed — an empty password used to reach the CLI as
  // a password-less connect, which saved an OPEN entry for the
  // secured SSID and trapped every later attempt).
  function passwordPrompt(n: WifiNetwork): React.ReactElement {
    const ssid = n.ssid;
    const enterprise = n.akm === "enterprise";
    const canConnect =
      password.length > 0 && (!enterprise || wifiUsername.trim().length > 0);
    const fieldStyle = {
      height: 32,
      backgroundColor: colors.elevated,
      borderRadius: 6,
      paddingLeft: 12,
      paddingRight: 12,
      marginTop: 8,
      ...typeStyle("body"),
      color: colors.textPrimary,
    };
    return (
      <View style={{ marginTop: 12 }}>
        <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
          {enterprise ? "Sign in to " + ssid : "Password for " + ssid}
        </Text>
        {enterprise ? (
          <React.Fragment>
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
            >
              Enter your username and password for this network.
            </Text>
            <TextInput
              value={wifiUsername}
              onChangeText={setWifiUsername}
              placeholder="Username"
              autoCapitalize="none"
              autoCorrect={false}
              style={fieldStyle}
            />
          </React.Fragment>
        ) : null}
        <TextInput
          value={password}
          onChangeText={setPassword}
          placeholder="Password"
          secureTextEntry={true}
          style={{
            height: 32,
            backgroundColor: colors.elevated,
            borderRadius: 6,
            paddingLeft: 12,
            paddingRight: 12,
            marginTop: 8,
            ...typeStyle("body"),
            color: colors.textPrimary,
          }}
        />
        <Text style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}>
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
                    width: 96,
                    height: 32,
                    borderRadius: 6,
                    backgroundColor: wifiEap === method ? accentFill : colors.elevated,
                    justifyContent: "center",
                    alignItems: "center",
                    marginRight: method === "peap" ? 8 : 0,
                  }}
                >
                  <Text
                    style={{
                      ...typeStyle("body"),
                      fontWeight: "bold",
                      color:
                        wifiEap === method
                          ? resolvedAccent.onFill
                          : colors.textPrimary,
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
              autoCapitalize="none"
              autoCorrect={false}
              style={fieldStyle}
            />
            <TextInput
              value={wifiCaCert}
              onChangeText={setWifiCaCert}
              placeholder="CA certificate path (optional)"
              autoCapitalize="none"
              autoCorrect={false}
              style={fieldStyle}
            />
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
            >
              The server certificate isn't verified unless a CA certificate is set.
            </Text>
          </React.Fragment>
        ) : null}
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
            width: 120,
            height: 32,
            borderRadius: 6,
            backgroundColor: accentFill,
            opacity: !canConnect || connecting ? 0.4 : 1,
            justifyContent: "center",
            alignItems: "center",
            marginTop: 12,
          }}
        >
          <Text
            style={{
              ...typeStyle("body"),
              fontWeight: "bold",
              color: resolvedAccent.onFill,
              textAlign: "center",
            }}
          >
            {connecting === ssid ? "Connecting…" : "Connect"}
          </Text>
        </Pressable>
      </View>
    );
  }

  // A wallpaper style thumbnail (80x60, radius 8): the style name
  // is the label — the styles have no preview pixels to show, so
  // the card is honest about what it is. Active shows its name
  // bold with an accent check below it.
  function wallpaperStyleCard(label: string, value: string): React.ReactElement {
    const active = wallpaperStyle === value;
    return (
      <Pressable
        key={value}
        onPress={() => setWallpaperStyleTo(value)}
        style={{
          width: 80,
          height: 60,
          borderRadius: 8,
          backgroundColor: colors.elevated,
          justifyContent: "center",
          alignItems: "center",
          marginRight: 8,
          marginTop: 8,
        }}
      >
        <Text
          style={{
            ...typeStyle("title3"),
            fontWeight: active ? "bold" : "normal",
            color: colors.textPrimary,
            textAlign: "center",
          }}
        >
          {label}
        </Text>
        <View style={{ height: 20, justifyContent: "center", alignItems: "center" }}>
          {active ? (
            <VectorIcon name="checkmark" size={16} color={resolvedAccent.text} />
          ) : null}
        </View>
      </Pressable>
    );
  }

  // A solid-colour swatch (36x36, radius 6) with a white check
  // when active.
  function wallpaperColorSwatch(name: string, value: string): React.ReactElement {
    const active = wallpaperColor === value;
    return (
      <Pressable
        key={value}
        onPress={() => setWallpaperColorTo(value)}
        style={{
          width: 36,
          height: 36,
          borderRadius: 6,
          backgroundColor: value,
          justifyContent: "center",
          alignItems: "center",
          marginRight: 8,
          marginTop: 8,
        }}
      >
        {active ? (
<VectorIcon name="checkmark" size={17} color="#ffffff" />
        ) : null}
      </Pressable>
    );
  }

  // An accent swatch (36x36, radius 6): the fill is the accent
  // colour, with a white check when active.
  function accentSwatch(name: string, value: string, fill: string): React.ReactElement {
    const active = accent === value;
    return (
      <Pressable
        key={value}
        onPress={() => setAccentTo(value)}
        style={{
          width: 36,
          height: 36,
          borderRadius: 6,
          backgroundColor: fill,
          justifyContent: "center",
          alignItems: "center",
          marginRight: 8,
          marginTop: 8,
        }}
      >
        {active ? (
<VectorIcon name="checkmark" size={17} color="#ffffff" />
        ) : null}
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
      <View
        key={output.name}
        style={{
          backgroundColor: colors.border,
          borderRadius: 10,
          padding: 1,
          marginTop: 12,
        }}
      >
        <View
          style={{
            backgroundColor: colors.surface,
            borderRadius: 9,
            padding: 15,
          }}
        >
          <Text
            style={{
              ...typeStyle("body"),
              fontWeight: "bold",
              color: colors.textPrimary,
            }}
          >
            {output.name}
            {output.primary ? " — built-in display" : ""}
          </Text>
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}>
            {current} @ {output.refresh} Hz · scale {output.scale}
            {output.primary ? " · mode is fixed" : ""}
            {!output.primary && remembered && remembered !== current
              ? " · remembered " + remembered + " (applies on extend)"
              : ""}
          </Text>
          {!output.primary && output.modes.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 8 }}>
              {output.modes.map((m) => {
                const label = m.w + "x" + m.h + (m.preferred ? " ★" : "");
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
          {!output.primary && output.modes.length === 0 ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 4 }}
            >
              No modes reported for this display.
            </Text>
          ) : null}
        </View>
      </View>
    );
  }

  // ---- Panes ----
  const connectedSsid =
    wifi.available && wifi.ssid && wifi.ssid !== "none" ? wifi.ssid : "";

  function renderAboutPane(): React.ReactElement {
    return (
      <View>
        {paneTitle("About This SevynOS", about?.deviceDescription ?? undefined)}
        {card(
          <>
            {aboutRow("Device", about?.deviceName ?? ABOUT_UNKNOWN, true)}
            {aboutRow("OS version", about?.osVersion ?? ABOUT_UNKNOWN, false)}
            {aboutRow("Processor", about?.processor ?? ABOUT_UNKNOWN, false)}
            {aboutRow("Graphics", about?.graphics ?? ABOUT_UNKNOWN, false)}
            {aboutRow("Memory", about?.memory ?? ABOUT_UNKNOWN, false)}
            {aboutRow("Startup disk", about?.startupDisk ?? ABOUT_UNKNOWN, false)}
            {aboutRow("Serial", about?.serial ?? ABOUT_UNKNOWN, false)}
          </>,
        )}
      </View>
    );
  }

  function renderWifiPane(): React.ReactElement {
    return (
      <View>
        {paneTitle("Wi-Fi", wifiStatusLine())}
        {fwState.needsDownload
          ? card(
              <>
                <Text style={{ ...typeStyle("body"), color: colors.text }}>
                  Wi-Fi firmware needed
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textSecondary,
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
                    ...typeStyle("body"),
                    fontWeight: "bold",
                    color: colors.textPrimary,
                  }}
                >
                  Sign-in required
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textSecondary,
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
            <View style={{ flexDirection: "row" }}>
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
            {networks.map((n) => (
              <React.Fragment key={n.ssid}>
                {networkRow(n)}
                {n.ssid === selected ? passwordPrompt(n) : null}
              </React.Fragment>
            ))}
            {networks.length === 0 && wifiMessage === "" ? (
              <Text
                style={{
                  ...typeStyle("body"),
                  color: colors.textSecondary,
                  marginTop: 12,
                }}
              >
                No networks in range yet — this list refreshes automatically.
              </Text>
            ) : null}
          </>,
        )}
      </View>
    );
  }

  // Software Update (2026-12-11): the channel picker stays first
  // (its segmented control is the pane's first pressable — the e2e
  // Tab count and the m4 colour finder key on that), then the
  // one-time "Updated to" card, then the state card for whichever
  // mockup state the daemon is in (update-ui.ts derives it).
  function renderChannelPane(): React.ReactElement {
    const nowSec = Math.floor(Date.now() / 1000);
    const local = {
      checking: updateChecking,
      checkFailed: updateCheckFailed,
      stallAckedAt: updateStallAckedAt,
    };
    // Optimistic downloading between the tap and the daemon's first
    // phase publish, so the pane answers the tap immediately.
    const effective: UpdateStatus =
      updateApplyStarted && update.phase === "idle" && !update.restartPending
        ? { ...update, phase: "downloading", applying: true }
        : update;
    const view = deriveUpdateView(effective, local, nowSec);
    const headline = (text: string): React.ReactElement => (
      <Text
        style={{ ...typeStyle("title3"), fontWeight: "bold", color: colors.textPrimary }}
      >
        {text}
      </Text>
    );
    const line = (text: string, top: number = 6): React.ReactElement => (
      <Text style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: top }}>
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
          backgroundColor: colors.hover,
          marginTop: 12,
        }}
      >
        <View
          style={{
            width: String(Math.max(0, Math.min(100, effective.percent))) + "%",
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
              {buttons(
                updateButton(
                  "Download and Install",
                  () => void downloadAndInstall(),
                  true,
                ),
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
            {effective.notes !== "" ? line(effective.notes, 10) : null}
            {buttons(
              <>
                {updateButton(
                  "Download and Install",
                  () => void downloadAndInstall(),
                  true,
                )}
                {updateButton("Later", () => setUpdateLaterVersion(version), false)}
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
            {buttons(updateButton("Cancel", () => void cancelUpdate(false), false))}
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
                {updateButton(
                  "Keep Waiting",
                  () => setUpdateStallAckedAt(effective.lastMovement),
                  true,
                )}
                {updateButton("Cancel & Retry", () => void cancelUpdate(true), false)}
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
            {buttons(
              <>
                {updateButton("Restart Now", () => void restartForUpdate(), true)}
                {effective.restartReason === "booted-old-slot"
                  ? updateButton(
                      "Repair Boot Partition",
                      () => void repairForUpdate(),
                      false,
                    )
                  : null}
                {updateRestartLater
                  ? null
                  : updateButton("Later", () => setUpdateRestartLater(true), false)}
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
            {buttons(updateButton("Try Again", () => void downloadAndInstall(), true))}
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
            {buttons(updateButton("Check Again", () => void checkForUpdates(), true))}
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
            {buttons(
              updateButton("Check for Updates", () => void checkForUpdates(), true),
            )}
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
            {buttons(
              updateButton("Check for Updates", () => void checkForUpdates(), true),
            )}
          </>,
        );
        break;
    }

    return (
      <View>
        {paneTitle("Software Update", "Check, download and install SevynOS updates.")}
        {card(
          <>
            <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
              Channel: {channel}
            </Text>
            <View style={{ flexDirection: "row", marginTop: 12 }}>
              {segmentedControl(
                [
                  { label: "Nightly", value: "nightly" },
                  { label: "Stable", value: "stable" },
                ],
                channel,
                (v) => setChannelTo(v),
              )}
            </View>
          </>,
        )}
        {updatedTo !== ""
          ? card(
              <>
                {headline("Updated to " + updatedTo)}
                {line("You're on the latest " + channelLabel(channel) + ".")}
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
              <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                {timeSyncLine()}
              </Text>
            ) : null}
            {timeState.available && timeState.rtc !== "" ? (
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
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
              style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 12 }}
            >
              Timezone (IANA name, e.g. America/New_York)
            </Text>
            <TextInput
              value={timezoneInput}
              onChangeText={setTimezoneInput}
              placeholder="America/New_York"
              style={{
                height: 32,
                backgroundColor: colors.elevated,
                borderRadius: 6,
                paddingLeft: 12,
                paddingRight: 12,
                marginTop: 8,
                ...typeStyle("body"),
                color: colors.textPrimary,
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
                  ...typeStyle("body"),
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
            <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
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
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={{
                    height: 32,
                    backgroundColor: colors.elevated,
                    borderRadius: 6,
                    paddingLeft: 12,
                    paddingRight: 12,
                    marginTop: 12,
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                  }}
                />
                <TextInput
                  value={relayKey}
                  onChangeText={setRelayKey}
                  placeholder="Auth key (from the tailnet admin)"
                  secureTextEntry={true}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={{
                    height: 32,
                    backgroundColor: colors.elevated,
                    borderRadius: 6,
                    paddingLeft: 12,
                    paddingRight: 12,
                    marginTop: 8,
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                  }}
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
                      width: 180,
                      height: 36,
                      borderRadius: 6,
                      backgroundColor: tokens.color.fixed.relayBackground,
                      justifyContent: "center",
                      alignItems: "center",
                    }}
                  >
                    <Text
                      style={{
                        ...typeStyle("body"),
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
                  ...typeStyle("body"),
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
              ...typeStyle("body"),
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
                <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                  Joining a tailnet makes this device reachable from it:
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - any node the tailnet ACL allows can reach this device
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - this device can reach the tailnet's nodes (per the ACL)
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - the tailnet's control plane (the login server) sees this device's
                  tailnet address and connection state
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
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
                      joinRelay();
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
    return (
      <View>
        {paneTitle("AI Assistant", "AI: " + ai.selected)}
        {card(
          <View style={{ flexDirection: "row" }}>
            {ai.backends.map((id) =>
              optionPill(providerLabel(id), ai.selected === id, () => selectAi(id)),
            )}
          </View>,
        )}
        {/* API keys, one per provider backend (P9f): a key entry
            for each installed backend that has one — the picker
            above lists whatever is installed, and this list
            follows it, so a new backend's key entry appears when
            it is installed. A third-party backend has no entry
            here; it reads its own key file. */}
        {ai.backends
          .filter((id) => PROVIDER_KEY_INFO[id])
          .map((id) => (
            <View key={id}>
              {card(
                <>
                  <Text
                    style={{
                      ...typeStyle("body"),
                      color: colors.textPrimary,
                    }}
                  >
                    {PROVIDER_KEY_INFO[id].hint}
                  </Text>
                  <TextInput
                    value={providerKey[id] ?? ""}
                    onChangeText={(v: string) =>
                      setProviderKey({ ...providerKey, [id]: v })
                    }
                    placeholder={PROVIDER_KEY_INFO[id].label + " API key"}
                    secureTextEntry={true}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={{
                      height: 32,
                      backgroundColor: colors.elevated,
                      borderRadius: 6,
                      paddingLeft: 12,
                      paddingRight: 12,
                      marginTop: 8,
                      ...typeStyle("body"),
                      color: colors.textPrimary,
                    }}
                  />
                  <View style={{ flexDirection: "row", marginTop: 12 }}>
                    <Pressable
                      onPress={() => void saveProviderKey(id)}
                      style={{
                        minWidth: 96,
                        height: 32,
                        borderRadius: 6,
                        backgroundColor: accentFill,
                        justifyContent: "center",
                        alignItems: "center",
                        marginRight: 12,
                        paddingLeft: 12,
                        paddingRight: 12,
                      }}
                    >
                      <Text
                        style={{
                          ...typeStyle("body"),
                          fontWeight: "bold",
                          color: resolvedAccent.onFill,
                          textAlign: "center",
                        }}
                      >
                        Save key
                      </Text>
                    </Pressable>
                    <Pressable
                      onPress={() => void clearProviderKey(id)}
                      style={{
                        minWidth: 96,
                        height: 32,
                        borderRadius: 6,
                        backgroundColor: colors.hover,
                        justifyContent: "center",
                        alignItems: "center",
                        paddingLeft: 12,
                        paddingRight: 12,
                      }}
                    >
                      <Text
                        style={{
                          ...typeStyle("body"),
                          color: colors.textPrimary,
                          textAlign: "center",
                        }}
                      >
                        Clear key
                      </Text>
                    </Pressable>
                  </View>
                </>,
              )}
            </View>
          ))}
        {card(
          <>
            {/* God mode (P2, D1): the 44x24 toggle. Pressing it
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
              <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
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
                  ...typeStyle("body"),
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
                <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                  God mode gives the AI full access to this device:
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - install and uninstall apps
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - reboot the device
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - apply system updates
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - read and write your files
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - run any sevyn command
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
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
        <AgentAccess
          palette={{
            text: colors.textPrimary,
            text2: colors.textSecondary,
            text3: colors.textMuted,
            card: colors.elevated,
            sep: colors.border,
            field: colors.elevated,
          }}
          accent={accentFill}
        />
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

  function renderPrivacyPane(): React.ReactElement {
    const isSet = passcodeState === "set";
    const digitsOnly = (s: string): string => s.replace(/[^0-9]/g, "").slice(0, 6);
    const canApply =
      passcodeNew.length === 6 &&
      passcodeConfirm.length === 6 &&
      (passcodeState !== "set" || passcodeCurrent.length === 6);
    const inputStyle = {
      height: 32,
      backgroundColor: colors.elevated,
      borderRadius: 6,
      paddingLeft: 12,
      paddingRight: 12,
      marginTop: 8,
      ...typeStyle("body"),
      color: colors.textPrimary,
    };
    return (
      <View>
        {paneTitle(
          "Privacy & Security",
          "The passcode unlocks this device on the lock screen. There is no per-app permission store yet.",
        )}
        {card(
          <>
            <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
              {passcodeState === "set"
                ? "Passcode: set"
                : passcodeState === "unset"
                  ? "Passcode: not set"
                  : passcodeState === "corrupt"
                    ? "Passcode: record unreadable"
                    : "Passcode: could not be read"}
            </Text>
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 4 }}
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
                    <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                      Current passcode:
                    </Text>
                    <TextInput
                      value={passcodeCurrent}
                      onChangeText={(t: string) => setPasscodeCurrent(digitsOnly(t))}
                      placeholder="Current passcode"
                      secureTextEntry={true}
                      style={inputStyle}
                    />
                  </>
                ) : null}
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: isSet ? 12 : 0,
                  }}
                >
                  New passcode:
                </Text>
                <TextInput
                  value={passcodeNew}
                  onChangeText={(t: string) => setPasscodeNew(digitsOnly(t))}
                  placeholder="New passcode"
                  secureTextEntry={true}
                  style={inputStyle}
                />
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 12,
                  }}
                >
                  Confirm passcode:
                </Text>
                <TextInput
                  value={passcodeConfirm}
                  onChangeText={(t: string) => setPasscodeConfirm(digitsOnly(t))}
                  placeholder="Confirm passcode"
                  secureTextEntry={true}
                  style={inputStyle}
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
        {passcodeClearConfirm
          ? dialogCard(
              <>
                <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                  Turning off the passcode means the lock screen will not ask for one. The
                  device will not lock until a new passcode is set.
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
        {card(
          <>
            <Text style={{ ...typeStyle("title3"), color: colors.textPrimary }}>
              Lock screen
            </Text>
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 4 }}
            >
              Lock automatically when the device has been idle for:
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 8 }}>
              {LOCK_TIMEOUTS.map((t) => (
                <Pressable
                  key={String(t.value)}
                  onPress={() => setLockTimeoutTo(t.value)}
                  style={{
                    paddingHorizontal: 14,
                    paddingVertical: 8,
                    borderRadius: 8,
                    backgroundColor: colors.elevated,
                    marginRight: 8,
                    marginTop: 8,
                  }}
                >
                  <Text
                    style={{
                      ...typeStyle("body"),
                      fontWeight: lockTimeout === t.value ? "bold" : "normal",
                      color:
                        lockTimeout === t.value
                          ? resolvedAccent.text
                          : colors.textPrimary,
                    }}
                  >
                    {t.label}
                  </Text>
                </Pressable>
              ))}
            </View>
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 12 }}
            >
              The idle lock is separate from the display turning off: the screen still
              dims after 5 minutes.
            </Text>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                marginTop: 12,
              }}
            >
              <View>
                <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                  Lock at boot
                </Text>
                <Text style={{ ...typeStyle("body"), color: colors.textSecondary }}>
                  Require the passcode every time the device starts.
                </Text>
              </View>
              {toggleSwitch(lockAtBoot, () => setLockAtBootTo(!lockAtBoot))}
            </View>
          </>,
        )}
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
            <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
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
              <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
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
                  width: 180,
                  height: 36,
                  borderRadius: 6,
                  backgroundColor: colors.hover,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text
                  style={{
                    ...typeStyle("body"),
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
              ...typeStyle("body"),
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
              ...typeStyle("body"),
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
                <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                  Turning the relay agent on lets the paired cloud agent run AI tasks on
                  this device:
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - the cloud agent connects over the tailnet only (no tailnet, no
                  connection)
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - it acts only with the AI permissions already granted on this device —
                  nothing more
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - it can read and write your files and run sevyn commands the AI is
                  allowed to run
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  - every action is logged to the AI audit log
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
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
                <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                  A cloud agent wants to pair with this device:
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  Peer: {agent.pendingPeer.slice(0, 16)}
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 4,
                  }}
                >
                  Pairing code: {agent.pendingCode}
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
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
                <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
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
                    ...typeStyle("body"),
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
                  ...typeStyle("body"),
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
        {paneTitle("Appearance")}
        {card(
          <>
            <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
              Mode: {themeMode === "light" ? "Light" : "Dark"}
            </Text>
            <Text
              style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}
            >
              Light or dark across the shell and the apps. It applies when Settings closes
              and is kept across reboots.
            </Text>
            <View style={{ flexDirection: "row", marginTop: 12 }}>
              {segmentedControl(
                [
                  { label: "Light", value: "light" },
                  { label: "Dark", value: "dark" },
                ],
                themeMode,
                (v) => setThemeModeTo(v),
              )}
            </View>
          </>,
        )}
        {card(
          <>
            <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
              Choose the desktop wallpaper. It applies when Settings closes and is kept
              across reboots.
            </Text>
            <Text
              style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}
            >
              Uploading your own photo is not supported yet — pick one of the built-in
              styles below, including the Frost and Glow photos.
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 12 }}>
              {WALLPAPER_STYLES.map((s) => wallpaperStyleCard(s.label, s.value))}
            </View>
            {wallpaperStyle === "solid" ? (
              <View>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 12,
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
        {card(
          <>
            <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
              Accent: {ACCENTS.find((a) => a.value === accent)?.name ?? accent}
            </Text>
            <Text
              style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}
            >
              The colour of folders and file icons, on the desktop and in Files. It
              applies when Settings closes.
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
              {ACCENTS.map((a) => accentSwatch(a.name, a.value, a.fill))}
            </View>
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
                  ...typeStyle("body"),
                  fontWeight: "bold",
                  color: colors.textPrimary,
                }}
              >
                Brightness
              </Text>
              <Text
                style={{
                  ...typeStyle("body"),
                  color: colors.textSecondary,
                  marginTop: 4,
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
                      ...typeStyle("body"),
                      fontWeight: "bold",
                      color: colors.textPrimary,
                    }}
                  >
                    Brightness
                  </Text>
                  <Text
                    style={{
                      ...typeStyle("body"),
                      color: colors.textSecondary,
                      marginTop: 2,
                    }}
                  >
                    Built-in display
                  </Text>
                </View>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textSecondary,
                    width: 46,
                    textAlign: "right",
                  }}
                >
                  {brightness}%
                </Text>
              </View>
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
                          brightness >= (i + 1) * 5 ? accentFill : colors.border,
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
                  ...typeStyle("body"),
                  fontWeight: "bold",
                  color: colors.textPrimary,
                }}
              >
                Display Manager Unavailable
              </Text>
              <Text
                style={{
                  ...typeStyle("body"),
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
                <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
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
                  )}
                </View>
                {displayModePref === "extend" ? (
                  <View>
                    <Text
                      style={{
                        ...typeStyle("body"),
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
    return (
      <View>
        {paneTitle("Power", "Shut down or restart SevynOS.")}
        {card(
          <View style={{ flexDirection: "row" }}>
            <Pressable
              onPress={() => void shutdownSystem()}
              style={{
                width: 120,
                height: 36,
                borderRadius: 6,
                backgroundColor: tokens.color.danger[mode],
                justifyContent: "center",
                alignItems: "center",
                marginRight: 12,
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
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
                    ...typeStyle("body"),
                    fontWeight: "bold",
                    color: colors.textPrimary,
                  }}
                >
                  Audio is unavailable
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textSecondary,
                    marginTop: 4,
                  }}
                >
                  The audio service could not be reached, so the volume cannot be read or
                  changed here.
                </Text>
              </>,
            )
          : volume === null
            ? card(
                <Text style={{ ...typeStyle("body"), color: colors.textSecondary }}>
                  Reading volume…
                </Text>,
              )
            : card(
                <>
                  <View style={{ flexDirection: "row", alignItems: "center" }}>
                    <Text
                      style={{ ...typeStyle("body"), color: colors.textPrimary, flex: 1 }}
                    >
                      Output volume
                    </Text>
                    <Pressable
                      onPress={() => {
                        if (volume > 0) setVolumeTo(volume - 10);
                      }}
                      style={{
                        width: 32,
                        height: 32,
                        borderRadius: 6,
                        backgroundColor: colors.hover,
                        opacity: volume === 0 ? 0.4 : 1,
                        justifyContent: "center",
                        alignItems: "center",
                      }}
                    >
                      <Text
                        style={{
                          ...typeStyle("title2"),
                          fontWeight: "bold",
                          color: colors.textPrimary,
                          textAlign: "center",
                        }}
                      >
                        -
                      </Text>
                    </Pressable>
                    <Text
                      style={{
                        ...typeStyle("body"),
                        fontWeight: "bold",
                        color: colors.textPrimary,
                        width: 48,
                        textAlign: "center",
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
                        borderRadius: 6,
                        backgroundColor: colors.hover,
                        opacity: volume === 100 ? 0.4 : 1,
                        justifyContent: "center",
                        alignItems: "center",
                      }}
                    >
                      <Text
                        style={{
                          ...typeStyle("title2"),
                          fontWeight: "bold",
                          color: colors.textPrimary,
                          textAlign: "center",
                        }}
                      >
                        +
                      </Text>
                    </Pressable>
                  </View>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      marginTop: 12,
                    }}
                  >
                    <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                      Mute
                    </Text>
                    {toggleSwitch(muted, () => toggleMute())}
                  </View>
                  <Text
                    style={{
                      ...typeStyle("body"),
                      color: colors.textSecondary,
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
                    color: colors.textPrimary,
                  }}
                >
                  Focus
                </Text>
                <Text
                  style={{
                    fontSize: 12.5,
                    lineHeight: 18,
                    color: colors.textSecondary,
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
                color: colors.textSecondary,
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
      case "accessibility":
        return placeholderPane(
          "Accessibility",
          "Accessibility is not available yet.",
          "Text scaling and high contrast have no system setting behind them yet, so there is nothing to configure here.",
        );
    }
  }

  // The sidebar search filters rows by label (case-insensitive);
  // a group with no matches hides its header too.
  const query = narrow ? "" : navSearch.trim().toLowerCase();
  const visibleGroups = NAV_GROUPS.map((g) => ({
    title: g.title,
    items: g.items.filter((it) => query === "" || it.label.toLowerCase().includes(query)),
  })).filter((g) => g.items.length > 0);

  return (
    <View
      style={{
        flex: 1,
        flexDirection: "row",
        backgroundColor: colors.appBody,
      }}
    >
      {/* Sidebar: 220px, search on top, grouped nav below. The
          dark fill is the mockup's #1A2234 (REPORT.md §5) — there
          is no sidebar token; light reuses the hover token. */}
      <View
        style={{
          width: narrow ? 64 : 220,
          backgroundColor: mode === "light" ? "#F3F4F6" : "#1A2234",
        }}
      >
        {narrow ? null : (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            height: 32,
            backgroundColor: colors.surface,
            borderRadius: 6,
            paddingLeft: 12,
            paddingRight: 12,
            margin: 8,
          }}
        >
          <VectorIcon name="search" size={14} color={colors.textSecondary} style={{ marginRight: 6 }} />
          <TextInput
            value={navSearch}
            onChangeText={setNavSearch}
            placeholder="Search"
            autoCapitalize="none"
            autoCorrect={false}
            style={{
              flex: 1,
              height: 32,
              ...typeStyle("body"),
              color: colors.textPrimary,
            }}
          />
        </View>
        )}
        <ScrollView style={{ flex: 1 }}>
          <View style={{ paddingBottom: 12, paddingTop: narrow ? 8 : 0 }}>
            {visibleGroups.map((g) => (
              <View key={g.title}>
                {narrow ? null : (
                  <View
                    style={{
                      height: 24,
                      marginTop: 12,
                      paddingLeft: 12,
                      paddingRight: 8,
                      justifyContent: "center",
                    }}
                  >
                    <Text
                      style={{
                        ...typeStyle("caption"),
                        fontWeight: "bold",
                        color: colors.textMuted,
                      }}
                    >
                      {g.title.toUpperCase()}
                    </Text>
                  </View>
                )}
                {g.items.map((it) => navRow(it.id, it.label))}
              </View>
            ))}
          </View>
        </ScrollView>
      </View>
      <View style={{ width: 1, backgroundColor: colors.border }} />
      <ScrollView style={{ flex: 1 }}>
        <View style={{ padding: narrow ? 16 : 24 }}>
          {statusBanner()}
          {renderPane()}
        </View>
      </ScrollView>
    </View>
  );
}
