// SevynOS v2 M4 — the Settings system app.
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
import { runCli, runCliAsync, parseField } from "./cli";
import { readThemeMode, stateStyle, typeStyle, useTheme } from "./theme";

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
  return code === 0;
}

function readChannel(): string {
  const { out } = runCli("sevyn update status");
  return parseField(out, "channel") ?? "unknown";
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
};

function readWifi(): WifiState {
  const { code, out } = runCli("sevyn net wifi status");
  if (code !== 0) return { available: false, state: "", ssid: "", address: "" };
  return {
    available: true,
    state: parseField(out, "state") ?? "unknown",
    ssid: parseField(out, "ssid") ?? "none",
    address: parseField(out, "address") ?? "none",
  };
}

type WifiNetwork = { ssid: string; signal: number; secured: boolean; saved: boolean };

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

export function Settings(): React.ReactElement {
  // Lazy initializers: the reads run once, synchronously, on mount
  // (this renderer is sync; there is no effect flush to wait for).
  const [channel, setChannel] = React.useState<string>(() => readChannel());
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
  const [wifiMessage, setWifiMessage] = React.useState<string>("");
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
  const { mode, colors } = useTheme();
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

  function setDisplaySideTo(next: string): void {
    const { code } = runCli("sevyn settings set displaySide " + next);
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

  async function scanWifi(): Promise<void> {
    if (scanning) return;
    setScanning(true);
    setWifiMessage("");
    const { code, out } = await runCliAsync("sevyn net wifi scan");
    setScanning(false);
    if (code !== 0) {
      setWifiMessage(out.trim().split("\n")[0] || "Scan failed.");
      return;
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
          ssid: parts[0],
          signal: parseInt(parts[1], 10) || 0,
          secured: parts[2] === "secured",
          saved: saved.has(parts[0]),
        });
      }
    }
    setNetworks(found);
    setWifiMessage(found.length === 0 ? "No networks found." : "");
  }

  async function connectWifi(ssid: string, psk: string): Promise<boolean> {
    if (connecting) return true;
    setConnecting(ssid);
    setWifiMessage("");
    const cmd = "sevyn net wifi connect " + q(ssid) + (psk ? " " + q(psk) : "");
    const { code, out } = await runCliAsync(cmd);
    setConnecting("");
    if (code !== 0) {
      setWifiMessage(out.trim().split("\n")[0] || "Could not connect.");
      return false;
    }
    setWifi(readWifi());
    setSelected("");
    setPassword("");
    setWifiMessage("Connected to " + ssid + ".");
    Sevyn.log("SETTINGS wifi=" + ssid);
    return true;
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
    setNetworks(networks.filter((n) => n.ssid !== ssid));
    setWifi(readWifi());
    setWifiMessage("Forgot " + ssid + ".");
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
          borderRadius: 8,
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 10,
          paddingBottom: 10,
          marginTop: 8,
        }}
      >
        <Text style={{ ...typeStyle("body"), color: colors.textPrimary, flex: 1 }}>
          {n.ssid}
          {isConnected ? " · Connected" : n.saved ? " · Known" : ""}
        </Text>
        <Text
          style={{ ...typeStyle("body"), color: colors.textSecondary, marginRight: 8 }}
        >
          {n.signal} dBm
        </Text>
        <Text style={{ ...typeStyle("body"), color: colors.textSecondary }}>
          {n.secured ? "Secured" : "Open"}
        </Text>
      </Pressable>
    );
  }

  function passwordPrompt(ssid: string): React.ReactElement {
    return (
      <View style={{ marginTop: 12 }}>
        <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
          Password for {ssid}
        </Text>
        <TextInput
          value={password}
          onChangeText={setPassword}
          placeholder="Password"
          secureTextEntry={true}
          style={{
            height: 36,
            backgroundColor: colors.elevated,
            borderRadius: 8,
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
        {/* The Connect button stays disabled until a password is
            typed: an empty password used to reach the CLI as a
            password-less connect, which saved an OPEN entry for the
            secured SSID and trapped every later attempt. */}
        <Pressable
          onPress={() => {
            if (password.length > 0) void connectWifi(ssid, password);
          }}
          style={{
            width: 120,
            height: 36,
            borderRadius: 8,
            backgroundColor:
              password.length === 0 || connecting ? colors.textMuted : colors.textPrimary,
            ...(password.length === 0 || connecting ? stateStyle(mode, "disabled") : {}),
            justifyContent: "center",
            alignItems: "center",
            marginTop: 12,
          }}
        >
          <Text
            style={{
              ...typeStyle("body"),
              fontWeight: "bold",
              color: colors.appBody,
              textAlign: "center",
            }}
          >
            {connecting === ssid ? "Connecting…" : "Connect"}
          </Text>
        </Pressable>
      </View>
    );
  }

  function aiButton(label: string, value: string): React.ReactElement {
    const active = ai.selected === value;
    return (
      <Pressable
        onPress={() => selectAi(value)}
        style={{
          width: 120,
          height: 36,
          borderRadius: 8,
          backgroundColor: active ? colors.textPrimary : colors.hover,
          justifyContent: "center",
          alignItems: "center",
          marginRight: 12,
        }}
      >
        <Text
          style={{
            ...typeStyle("title3"),
            fontWeight: active ? "bold" : "normal",
            color: active ? colors.appBody : colors.textPrimary,
            textAlign: "center",
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  function channelButton(label: string, value: string): React.ReactElement {
    const active = channel === value;
    return (
      <Pressable
        onPress={() => setChannelTo(value)}
        style={{
          width: 120,
          height: 36,
          borderRadius: 8,
          backgroundColor: active ? colors.textPrimary : colors.hover,
          justifyContent: "center",
          alignItems: "center",
          marginRight: 12,
        }}
      >
        <Text
          style={{
            ...typeStyle("title3"),
            fontWeight: active ? "bold" : "normal",
            color: active ? colors.appBody : colors.textPrimary,
            textAlign: "center",
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  function wallpaperStyleButton(label: string, value: string): React.ReactElement {
    const active = wallpaperStyle === value;
    return (
      <Pressable
        onPress={() => setWallpaperStyleTo(value)}
        style={{
          width: 120,
          height: 36,
          borderRadius: 8,
          backgroundColor: active ? colors.textPrimary : colors.hover,
          justifyContent: "center",
          alignItems: "center",
          marginRight: 12,
        }}
      >
        <Text
          style={{
            ...typeStyle("title3"),
            fontWeight: active ? "bold" : "normal",
            color: active ? colors.appBody : colors.textPrimary,
            textAlign: "center",
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  function wallpaperColorSwatch(name: string, value: string): React.ReactElement {
    const active = wallpaperColor === value;
    return (
      <Pressable
        key={value}
        onPress={() => setWallpaperColorTo(value)}
        style={{
          width: 44,
          height: 44,
          borderRadius: 8,
          backgroundColor: value,
          justifyContent: "center",
          alignItems: "center",
          marginRight: 8,
          marginTop: 8,
        }}
      >
        {active ? (
          <Text
            style={{
              ...typeStyle("title2"),
              fontWeight: "bold",
              color: "#ffffff",
              textAlign: "center",
            }}
          >
            ✓
          </Text>
        ) : null}
      </Pressable>
    );
  }

  function accentSwatch(name: string, value: string, fill: string): React.ReactElement {
    const active = accent === value;
    return (
      <Pressable
        key={value}
        onPress={() => setAccentTo(value)}
        style={{
          width: 44,
          height: 44,
          borderRadius: 8,
          backgroundColor: fill,
          justifyContent: "center",
          alignItems: "center",
          marginRight: 8,
          marginTop: 8,
        }}
      >
        {active ? (
          <Text
            style={{
              ...typeStyle("title2"),
              fontWeight: "bold",
              color: "#ffffff",
              textAlign: "center",
            }}
          >
            ✓
          </Text>
        ) : null}
      </Pressable>
    );
  }

  // Displays (HDMI P5): the arrangement buttons (Mirror / Extend)
  // and the side buttons (Left / Right) use the same dark-active
  // pill as the wallpaper styles. The per-output mode picker is a
  // row of "WxH" pills per reported mode; the active one is the
  // mode in effect, and the display's preferred (native) mode is
  // marked. The primary output is read-only — its mode is fixed
  // at startup — and its scale is shown read-only (live per-output
  // scale is C2/C3 work).
  function displayPill(
    label: string,
    active: boolean,
    onPress: () => void,
  ): React.ReactElement {
    return (
      <Pressable
        onPress={onPress}
        style={{
          minWidth: 120,
          height: 36,
          borderRadius: 8,
          backgroundColor: active ? colors.textPrimary : colors.hover,
          justifyContent: "center",
          alignItems: "center",
          marginRight: 12,
          marginTop: 8,
          paddingLeft: 12,
          paddingRight: 12,
        }}
      >
        <Text
          style={{
            ...typeStyle("title3"),
            fontWeight: active ? "bold" : "normal",
            color: active ? colors.appBody : colors.textPrimary,
            textAlign: "center",
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  function displayOutputSection(output: DisplayOutputInfo): React.ReactElement {
    const current = output.mode_w + "x" + output.mode_h;
    const remembered = displayOutputsPref[output.name];
    return (
      <View key={output.name} style={{ marginTop: 16 }}>
        <Text
          style={{ ...typeStyle("body"), fontWeight: "bold", color: colors.textPrimary }}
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
          <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
            {output.modes.map((m) => {
              const label = m.w + "x" + m.h + (m.preferred ? " ★" : "");
              const active = m.w === output.mode_w && m.h === output.mode_h;
              return (
                <View key={m.w + "x" + m.h + "@" + m.refresh}>
                  {displayPill(label, active, () =>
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
    );
  }

  const connectedSsid =
    wifi.available && wifi.ssid && wifi.ssid !== "none" ? wifi.ssid : "";

  return (
    <View
      style={{
        flex: 1,
        flexDirection: "column",
        backgroundColor: colors.appBody,
      }}
    >
      <ScrollView style={{ flex: 1 }}>
        <View
          style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 16, paddingBottom: 24 }}
        >
          <Text
            style={{
              ...typeStyle("title2"),
              fontWeight: "bold",
              color: colors.textPrimary,
            }}
          >
            Wi-Fi
          </Text>
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}>
            {wifiStatusLine()}
          </Text>
          <View style={{ flexDirection: "row", marginTop: 12 }}>
            <Pressable
              onPress={() => void scanWifi()}
              style={{
                width: 120,
                height: 36,
                borderRadius: 8,
                backgroundColor: scanning ? colors.textMuted : colors.textPrimary,
                ...(scanning ? stateStyle(mode, "disabled") : {}),
                justifyContent: "center",
                alignItems: "center",
                marginRight: 12,
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  fontWeight: "bold",
                  color: colors.appBody,
                  textAlign: "center",
                }}
              >
                {scanning ? "Scanning…" : "Scan"}
              </Text>
            </Pressable>
            {connectedSsid ? (
              <Pressable
                onPress={() => void disconnectWifi()}
                style={{
                  width: 120,
                  height: 36,
                  borderRadius: 8,
                  backgroundColor: colors.hover,
                  justifyContent: "center",
                  alignItems: "center",
                  marginRight: 12,
                }}
              >
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    textAlign: "center",
                  }}
                >
                  Disconnect
                </Text>
              </Pressable>
            ) : null}
            {connectedSsid ? (
              <Pressable
                onPress={() => void forgetWifi(connectedSsid)}
                style={{
                  width: 120,
                  height: 36,
                  borderRadius: 8,
                  backgroundColor: colors.hover,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    textAlign: "center",
                  }}
                >
                  Forget
                </Text>
              </Pressable>
            ) : null}
          </View>
          {networks.map((n) => (
            <React.Fragment key={n.ssid}>
              {networkRow(n)}
              {n.ssid === selected ? passwordPrompt(n.ssid) : null}
            </React.Fragment>
          ))}
          {wifiMessage ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
            >
              {wifiMessage}
            </Text>
          ) : null}
          <Text
            style={{
              ...typeStyle("title2"),
              fontWeight: "bold",
              color: colors.textPrimary,
              marginTop: 24,
            }}
          >
            Update channel
          </Text>
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}>
            Channel: {channel}
          </Text>
          <View style={{ flexDirection: "row", marginTop: 12 }}>
            {channelButton("Nightly", "nightly")}
            {channelButton("Stable", "stable")}
          </View>
          {message ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
            >
              {message}
            </Text>
          ) : null}
          <Text
            style={{
              ...typeStyle("title2"),
              fontWeight: "bold",
              color: colors.textPrimary,
              marginTop: 24,
            }}
          >
            Date & Time
          </Text>
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}>
            {timeStatusLine()}
          </Text>
          {timeState.available ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
            >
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
            <Pressable
              onPress={() => void syncTime()}
              style={{
                width: 120,
                height: 36,
                borderRadius: 8,
                backgroundColor: syncing ? colors.textMuted : colors.textPrimary,
                ...(syncing ? stateStyle(mode, "disabled") : {}),
                justifyContent: "center",
                alignItems: "center",
                marginRight: 12,
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  fontWeight: "bold",
                  color: colors.appBody,
                  textAlign: "center",
                }}
              >
                {syncing ? "Syncing…" : "Sync Now"}
              </Text>
            </Pressable>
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
              height: 36,
              backgroundColor: colors.elevated,
              borderRadius: 8,
              paddingLeft: 12,
              paddingRight: 12,
              marginTop: 8,
              ...typeStyle("body"),
              color: colors.textPrimary,
            }}
          />
          <View style={{ flexDirection: "row", marginTop: 12 }}>
            <Pressable
              onPress={() => void applyTimezone()}
              style={{
                width: 120,
                height: 36,
                borderRadius: 8,
                backgroundColor: colors.textPrimary,
                justifyContent: "center",
                alignItems: "center",
                marginRight: 12,
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  fontWeight: "bold",
                  color: colors.appBody,
                  textAlign: "center",
                }}
              >
                Apply
              </Text>
            </Pressable>
          </View>
          {timeMessage ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
            >
              {timeMessage}
            </Text>
          ) : null}
          <Text
            style={{
              ...typeStyle("title2"),
              fontWeight: "bold",
              color: colors.textPrimary,
              marginTop: 24,
            }}
          >
            Sevyn Code
          </Text>
          {codeInfo.split("\n").map((line, i) => (
            <Text
              key={i}
              style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
            >
              {line || " "}
            </Text>
          ))}
          <Text
            style={{
              ...typeStyle("title2"),
              fontWeight: "bold",
              color: colors.textPrimary,
              marginTop: 24,
            }}
          >
            AI assistant
          </Text>
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}>
            AI: {ai.selected}
          </Text>
          <View style={{ flexDirection: "row", marginTop: 12 }}>
            {ai.backends.map((id) => aiButton(providerLabel(id), id))}
          </View>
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
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 16,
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
                    height: 36,
                    backgroundColor: colors.elevated,
                    borderRadius: 8,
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
                      width: 120,
                      height: 36,
                      borderRadius: 8,
                      backgroundColor: colors.textPrimary,
                      justifyContent: "center",
                      alignItems: "center",
                      marginRight: 12,
                    }}
                  >
                    <Text
                      style={{
                        ...typeStyle("body"),
                        fontWeight: "bold",
                        color: colors.appBody,
                        textAlign: "center",
                      }}
                    >
                      Save key
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => void clearProviderKey(id)}
                    style={{
                      width: 120,
                      height: 36,
                      borderRadius: 8,
                      backgroundColor: colors.hover,
                      justifyContent: "center",
                      alignItems: "center",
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
                {providerKeyMessage[id] ? (
                  <Text
                    style={{
                      ...typeStyle("body"),
                      color: colors.textPrimary,
                      marginTop: 8,
                    }}
                  >
                    {providerKeyMessage[id]}
                  </Text>
                ) : null}
              </View>
            ))}
          {/* God mode (P2, D1): the toggle. The amber fill is a
              deliberate semantic colour (warning), not chrome.
              Pressing it while off
              opens the confirm dialog below (which lists every
              power); pressing it while on turns god mode off
              immediately. One focusable, after Clear key. */}
          <View style={{ flexDirection: "row", marginTop: 16 }}>
            <Pressable
              onPress={() => {
                if (ai.godMode) setGodMode(false);
                else setGodConfirm(true);
              }}
              style={{
                width: 180,
                height: 36,
                borderRadius: 8,
                backgroundColor: ai.godMode ? "#b45309" : colors.hover,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  fontWeight: "bold",
                  color: ai.godMode ? "#ffffff" : colors.textPrimary,
                  textAlign: "center",
                }}
              >
                {ai.godMode ? "Turn god mode off" : "Turn god mode on"}
              </Text>
            </Pressable>
          </View>
          {/* Persistent banner while god mode is on (D1): the mode
              is never silent — the banner, the tray's GOD pill, and
              the boot log line all say so. The amber chip is a
              deliberate semantic colour; it reads in both modes. */}
          {ai.godMode ? (
            <Text
              style={{
                ...typeStyle("body"),
                color: "#92400e",
                backgroundColor: "#fef3c7",
                marginTop: 12,
                padding: 12,
                borderRadius: 8,
              }}
            >
              God mode is ON — the AI has full access to this device. Every action is
              logged.
            </Text>
          ) : null}
          {/* Two-step confirm (D1): the dialog lists every power in
              plain language. Its buttons exist only while it is
              open, so they never shift the focus order. */}
          {godConfirm ? (
            <View style={{ marginTop: 12 }}>
              <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                God mode gives the AI full access to this device:
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
              >
                - install and uninstall apps
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
              >
                - reboot the device
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
              >
                - apply system updates
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
              >
                - read and write your files
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
              >
                - run any sevyn command
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
              >
                Every action is logged to the AI audit log.
              </Text>
              <View style={{ flexDirection: "row", marginTop: 12 }}>
                <Pressable
                  onPress={() => {
                    setGodConfirm(false);
                    setGodMode(true);
                  }}
                  style={{
                    width: 120,
                    height: 36,
                    borderRadius: 8,
                    backgroundColor: "#b45309",
                    justifyContent: "center",
                    alignItems: "center",
                    marginRight: 12,
                  }}
                >
                  <Text
                    style={{
                      ...typeStyle("body"),
                      fontWeight: "bold",
                      color: colors.appBody,
                      textAlign: "center",
                    }}
                  >
                    Confirm
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => setGodConfirm(false)}
                  style={{
                    width: 120,
                    height: 36,
                    borderRadius: 8,
                    backgroundColor: colors.hover,
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <Text
                    style={{
                      ...typeStyle("body"),
                      color: colors.textPrimary,
                      textAlign: "center",
                    }}
                  >
                    Cancel
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
          {/* Relay (1b, R1-R6): the tailnet join. The join form is
              only shown while the relay is off (login server, auth
              key, Join — three focusables); the Leave button only
              while it is on (one focusable). The dialog buttons exist
              only while the dialog is open, so they never shift the
              focus order. The Join button validates the fields before
              opening the dialog. */}
          <Text
            style={{
              ...typeStyle("title2"),
              fontWeight: "bold",
              color: colors.textPrimary,
              marginTop: 24,
            }}
          >
            AI relay
          </Text>
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}>
            Let the cloud agent reach this device over its own tailnet (Tailscale). The
            device is addressable by its tailnet IP only; the tailnet's ACL decides which
            nodes may reach it.
          </Text>
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}>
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
              <Pressable
                onPress={() => void leaveRelay()}
                style={{
                  width: 180,
                  height: 36,
                  borderRadius: 8,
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
                  Leave tailnet
                </Text>
              </Pressable>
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
                  height: 36,
                  backgroundColor: colors.elevated,
                  borderRadius: 8,
                  paddingLeft: 12,
                  paddingRight: 12,
                  marginTop: 8,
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
                  height: 36,
                  backgroundColor: colors.elevated,
                  borderRadius: 8,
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
                    borderRadius: 8,
                    backgroundColor: "#1e40af",
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <Text
                    style={{
                      ...typeStyle("body"),
                      fontWeight: "bold",
                      color: colors.appBody,
                      textAlign: "center",
                    }}
                  >
                    Join tailnet
                  </Text>
                </Pressable>
              </View>
            </View>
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
              Relay is ON — this device is reachable from the tailnet at {relay.tailnet}.
              It stays joined across reboots.
            </Text>
          ) : null}
          {/* Auth-URL row (1b): while a Terminal-initiated interactive
              login waits, the URL to approve is shown here — approve
              it on another device (your phone). */}
          {relay.authUrl !== "" ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 12 }}
            >
              Approve the join on another device: {relay.authUrl}
            </Text>
          ) : null}
          {relayMessage ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}
            >
              {relayMessage}
            </Text>
          ) : null}
          {/* Two-step confirm (R1/R3): the dialog lists what joining
              exposes, in plain language. Its buttons exist only
              while it is open, so they never shift the focus order. */}
          {relayConfirm ? (
            <View style={{ marginTop: 12 }}>
              <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                Joining a tailnet makes this device reachable from it:
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
              >
                - any node the tailnet ACL allows can reach this device
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
              >
                - this device can reach the tailnet's nodes (per the ACL)
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
              >
                - the tailnet's control plane (the login server) sees this device's
                tailnet address and connection state
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
              >
                The device stays joined across reboots until you leave.
              </Text>
              <View style={{ flexDirection: "row", marginTop: 12 }}>
                <Pressable
                  onPress={() => {
                    setRelayConfirm(false);
                    joinRelay();
                  }}
                  style={{
                    width: 120,
                    height: 36,
                    borderRadius: 8,
                    backgroundColor: "#1e40af",
                    justifyContent: "center",
                    alignItems: "center",
                    marginRight: 12,
                  }}
                >
                  <Text
                    style={{
                      ...typeStyle("body"),
                      fontWeight: "bold",
                      color: colors.appBody,
                      textAlign: "center",
                    }}
                  >
                    Confirm
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => setRelayConfirm(false)}
                  style={{
                    width: 120,
                    height: 36,
                    borderRadius: 8,
                    backgroundColor: colors.hover,
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <Text
                    style={{
                      ...typeStyle("body"),
                      color: colors.textPrimary,
                      textAlign: "center",
                    }}
                  >
                    Cancel
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
          {/* Relay agent (Phase 2): the cloud-agent listener, below
              the tailnet join block. The toggle and Forget are always
              present (two focusables); the dialogs' buttons exist
              only while their dialog is open, so they never shift the
              focus order. The pairing dialog opens whenever a pending
              pairing exists, unless this peer was dismissed. */}
          <Text
            style={{
              ...typeStyle("title2"),
              fontWeight: "bold",
              color: colors.textPrimary,
              marginTop: 24,
            }}
          >
            Relay agent
          </Text>
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}>
            Let the paired cloud agent run AI tasks on this device over the tailnet. It
            acts only with the AI permissions already granted here, and every action is
            logged.
          </Text>
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}>
            {agentStatusLine()}
          </Text>
          <View style={{ flexDirection: "row", marginTop: 12 }}>
            <Pressable
              onPress={() => {
                if (agent.enabled) disableAgent();
                else setAgentConfirm(true);
              }}
              style={{
                width: 180,
                height: 36,
                borderRadius: 8,
                backgroundColor: agent.enabled ? "#1e40af" : colors.hover,
                justifyContent: "center",
                alignItems: "center",
                marginRight: 12,
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  fontWeight: "bold",
                  color: agent.enabled ? "#ffffff" : colors.textPrimary,
                  textAlign: "center",
                }}
              >
                {agent.enabled ? "Turn relay agent off" : "Turn relay agent on"}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => {
                if (agent.paired !== "") setRevokeConfirm(true);
                else setAgentMessage("Nothing paired to forget.");
              }}
              style={{
                width: 180,
                height: 36,
                borderRadius: 8,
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
          {agentMessage ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}
            >
              {agentMessage}
            </Text>
          ) : null}
          {/* Two-step confirm (D1): the dialog lists what enabling
              exposes, in plain language. Its buttons exist only
              while it is open, so they never shift the focus order. */}
          {agentConfirm ? (
            <View style={{ marginTop: 12 }}>
              <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                Turning the relay agent on lets the paired cloud agent run AI tasks on
                this device:
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
              >
                - the cloud agent connects over the tailnet only (no tailnet, no
                connection)
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
              >
                - it acts only with the AI permissions already granted on this device —
                nothing more
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
              >
                - it can read and write your files and run sevyn commands the AI is
                allowed to run
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
              >
                - every action is logged to the AI audit log
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
              >
                The agent stays on across reboots until you turn it off.
              </Text>
              <View style={{ flexDirection: "row", marginTop: 12 }}>
                <Pressable
                  onPress={() => {
                    setAgentConfirm(false);
                    enableAgent();
                  }}
                  style={{
                    width: 120,
                    height: 36,
                    borderRadius: 8,
                    backgroundColor: "#1e40af",
                    justifyContent: "center",
                    alignItems: "center",
                    marginRight: 12,
                  }}
                >
                  <Text
                    style={{
                      ...typeStyle("body"),
                      fontWeight: "bold",
                      color: colors.appBody,
                      textAlign: "center",
                    }}
                  >
                    Confirm
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => setAgentConfirm(false)}
                  style={{
                    width: 120,
                    height: 36,
                    borderRadius: 8,
                    backgroundColor: colors.hover,
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <Text
                    style={{
                      ...typeStyle("body"),
                      color: colors.textPrimary,
                      textAlign: "center",
                    }}
                  >
                    Cancel
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
          {/* Pairing dialog (Phase 2): shown while a pending pairing
              exists. Confirm pins the peer key; Dismiss only hides
              this dialog — the pending pairing stays until approved
              or revoked. Its buttons exist only while it is open, so
              they never shift the focus order. */}
          {agent.pendingPeer !== "" && pairingDismissed !== agent.pendingPeer ? (
            <View style={{ marginTop: 12 }}>
              <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                A cloud agent wants to pair with this device:
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
              >
                Peer: {agent.pendingPeer.slice(0, 16)}
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
              >
                Pairing code: {agent.pendingCode}
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 4 }}
              >
                Compare the code with the one the cloud agent shows. Confirm only if they
                match.
              </Text>
              <View style={{ flexDirection: "row", marginTop: 12 }}>
                <Pressable
                  onPress={() => pairAgent()}
                  style={{
                    width: 120,
                    height: 36,
                    borderRadius: 8,
                    backgroundColor: "#1e40af",
                    justifyContent: "center",
                    alignItems: "center",
                    marginRight: 12,
                  }}
                >
                  <Text
                    style={{
                      ...typeStyle("body"),
                      fontWeight: "bold",
                      color: colors.appBody,
                      textAlign: "center",
                    }}
                  >
                    Confirm
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => setPairingDismissed(agent.pendingPeer)}
                  style={{
                    width: 120,
                    height: 36,
                    borderRadius: 8,
                    backgroundColor: colors.hover,
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <Text
                    style={{
                      ...typeStyle("body"),
                      color: colors.textPrimary,
                      textAlign: "center",
                    }}
                  >
                    Dismiss
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
          {/* Two-step confirm for Forget: revoking deletes the device
              keypair and the pinned peer key, so it needs the confirm
              step. Its buttons exist only while it is open, so they
              never shift the focus order. */}
          {revokeConfirm ? (
            <View style={{ marginTop: 12 }}>
              <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                Forgetting this pairing deletes the device keypair and the pinned
                cloud-agent key. The cloud agent will have to pair again from scratch.
              </Text>
              <View style={{ flexDirection: "row", marginTop: 12 }}>
                <Pressable
                  onPress={() => {
                    setRevokeConfirm(false);
                    revokeAgent();
                  }}
                  style={{
                    width: 120,
                    height: 36,
                    borderRadius: 8,
                    backgroundColor: "#1e40af",
                    justifyContent: "center",
                    alignItems: "center",
                    marginRight: 12,
                  }}
                >
                  <Text
                    style={{
                      ...typeStyle("body"),
                      fontWeight: "bold",
                      color: colors.appBody,
                      textAlign: "center",
                    }}
                  >
                    Confirm
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => setRevokeConfirm(false)}
                  style={{
                    width: 120,
                    height: 36,
                    borderRadius: 8,
                    backgroundColor: colors.hover,
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <Text
                    style={{
                      ...typeStyle("body"),
                      color: colors.textPrimary,
                      textAlign: "center",
                    }}
                  >
                    Cancel
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
          {/* AI activity (P2, §2.5): the last few audit log entries.
              Text lines, not focusable. */}
          <Text
            style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 16 }}
          >
            AI activity
          </Text>
          {auditLines.length > 0 ? (
            auditLines.map((line, i) => (
              <Text
                key={i}
                style={{
                  ...typeStyle("body"),
                  color: colors.textSecondary,
                  marginTop: 4,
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
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 4 }}
            >
              No AI activity yet.
            </Text>
          )}
          <Text
            style={{
              ...typeStyle("title2"),
              fontWeight: "bold",
              color: colors.textPrimary,
              marginTop: 24,
            }}
          >
            Power
          </Text>
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}>
            Shut down or restart SevynOS.
          </Text>
          <View style={{ flexDirection: "row", marginTop: 12 }}>
            <Pressable
              onPress={() => void shutdownSystem()}
              style={{
                width: 120,
                height: 36,
                borderRadius: 8,
                backgroundColor: colors.textPrimary,
                justifyContent: "center",
                alignItems: "center",
                marginRight: 12,
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  fontWeight: "bold",
                  color: colors.appBody,
                  textAlign: "center",
                }}
              >
                Shut Down
              </Text>
            </Pressable>
            <Pressable
              onPress={() => void restartSystem()}
              style={{
                width: 120,
                height: 36,
                borderRadius: 8,
                backgroundColor: colors.hover,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  color: colors.textPrimary,
                  textAlign: "center",
                }}
              >
                Restart
              </Text>
            </Pressable>
          </View>
          {powerMessage ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
            >
              {powerMessage}
            </Text>
          ) : null}
          <Text
            style={{
              ...typeStyle("title2"),
              fontWeight: "bold",
              color: colors.textPrimary,
              marginTop: 24,
            }}
          >
            Appearance
          </Text>
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}>
            Mode: {themeMode === "light" ? "Light" : "Dark"}
          </Text>
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}>
            Light or dark across the shell and the apps. It applies when Settings closes
            and is kept across reboots.
          </Text>
          <View style={{ flexDirection: "row", marginTop: 12 }}>
            {displayPill("Light", themeMode === "light", () => setThemeModeTo("light"))}
            {displayPill("Dark", themeMode === "dark", () => setThemeModeTo("dark"))}
          </View>
          {modeMessage ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
            >
              {modeMessage}
            </Text>
          ) : null}
          <Text
            style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 16 }}
          >
            Choose the desktop wallpaper. It applies when Settings closes and is kept
            across reboots.
          </Text>
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}>
            Uploading your own photo is not supported yet — pick one of the built-in
            styles below, including the Frost and Glow photos.
          </Text>
          <View style={{ flexDirection: "row", marginTop: 12 }}>
            {WALLPAPER_STYLES.map((s) => wallpaperStyleButton(s.label, s.value))}
          </View>
          {wallpaperStyle === "solid" ? (
            <View>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 12 }}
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
          {wallpaperMessage ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
            >
              {wallpaperMessage}
            </Text>
          ) : null}
          <Text
            style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 16 }}
          >
            Accent: {ACCENTS.find((a) => a.value === accent)?.name ?? accent}
          </Text>
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}>
            The colour of folders and file icons, on the desktop and in Files. It applies
            when Settings closes.
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
            {ACCENTS.map((a) => accentSwatch(a.name, a.value, a.fill))}
          </View>
          {accentMessage ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
            >
              {accentMessage}
            </Text>
          ) : null}
          <Text
            style={{
              ...typeStyle("title2"),
              fontWeight: "bold",
              color: colors.textPrimary,
              marginTop: 24,
            }}
          >
            Displays
          </Text>
          {displayStatus === null ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}
            >
              Display information is unavailable — the compositor could not be reached.
            </Text>
          ) : (
            <View>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}
              >
                {displayStatus.mode === "extend"
                  ? "Extended desktop — windows live across the displays."
                  : "Mirrored — every display shows the same scene."}
              </Text>
              <View style={{ flexDirection: "row", marginTop: 12 }}>
                {displayPill("Mirror", displayModePref === "mirror", () =>
                  setDisplayModeTo("mirror"),
                )}
                {displayPill("Extend", displayModePref === "extend", () =>
                  setDisplayModeTo("extend"),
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
                  <View style={{ flexDirection: "row" }}>
                    {displayPill("Left", displaySidePref === "left", () =>
                      setDisplaySideTo("left"),
                    )}
                    {displayPill("Right", displaySidePref === "right", () =>
                      setDisplaySideTo("right"),
                    )}
                  </View>
                </View>
              ) : null}
              {displayStatus.outputs.map((o) => displayOutputSection(o))}
            </View>
          )}
          {displayMessage ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
            >
              {displayMessage}
            </Text>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
}
