// SevynMusic Radio — pure library (no RN imports, node-testable).
//
// The app talks to the hosted backend at https://music.sevynos.org
// through `sevyn net fetch` via cli.exec (the Store/Maps precedent;
// there is no JS fetch in a Fabric app). This module builds those
// commands and parses the replies; Radio.tsx owns state + rendering.

export const API_BASE = "https://music.sevynos.org";
export const STATE_FILE = "/data/.radio-state.json";

/** Quote one CLI argument for the host exec bridge: it splits on
 * whitespace and strips DOUBLE quotes only (\" and \\ unescaped
 * inside) — single quotes pass through literally, which broke
 * every API call ('https scheme rejected by net fetch). Same
 * helper as music-lib. */
export function quoteArg(value: string): string {
  return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

export interface ApiRequest {
  method: "GET" | "POST";
  path: string;
  token?: string | null;
  json?: unknown;
}

/** The `sevyn net fetch` command for one API call. Header values and
 * the --data body are percent-encoded (the CLI decodes %XX in both;
 * the exec bridge splits on whitespace). */
export function apiCommand(req: ApiRequest): string {
  let cmd =
    "sevyn net fetch --method " + req.method + " " + quoteArg(API_BASE + req.path);
  cmd += " --header " + quoteArg("Accept:" + encodeURIComponent("application/json"));
  if (req.token) {
    cmd +=
      " --header " +
      quoteArg("Authorization:" + encodeURIComponent("Bearer " + req.token));
  }
  if (req.json !== undefined) {
    cmd +=
      " --header " + quoteArg("Content-Type:" + encodeURIComponent("application/json"));
    cmd += " --data " + quoteArg(encodeURIComponent(JSON.stringify(req.json)));
  }
  return cmd;
}

export interface ApiReply {
  status: number;
  json: Record<string, unknown> | null;
  error: string;
}

/** Parse `sevyn net fetch` output ("<status>\n<headers-json>\n<body>",
 * exit-code line already stripped by runCli). Never throws. */
export function parseApiReply(out: string): ApiReply {
  const firstNl = out.indexOf("\n");
  if (firstNl < 0) return { status: 0, json: null, error: "No reply from server" };
  const status = parseInt(out.slice(0, firstNl), 10);
  if (Number.isNaN(status))
    // Transport failure: net fetch prints "error: net fetch: ..."
    // on stderr (merged into the reply) — surface it verbatim.
    return {
      status: 0,
      json: null,
      error: out.slice(0, firstNl).trim() || "Bad reply from server",
    };
  const rest = out.slice(firstNl + 1);
  const secondNl = rest.indexOf("\n");
  const body = secondNl < 0 ? "" : rest.slice(secondNl + 1);
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object") json = parsed as Record<string, unknown>;
  } catch {
    json = null;
  }
  const err = json && typeof json.error === "string" ? json.error : "";
  return {
    status,
    json,
    error: status >= 200 && status < 300 ? "" : err || "Request failed (" + status + ")",
  };
}

export interface RadioState {
  token: string;
  email: string;
  slug: string;
}

export function emptyRadioState(): RadioState {
  return { token: "", email: "", slug: "" };
}

export function parseRadioState(text: string): RadioState {
  try {
    const raw: unknown = JSON.parse(text);
    if (!raw || typeof raw !== "object") return emptyRadioState();
    const r = raw as Record<string, unknown>;
    return {
      token: typeof r.token === "string" ? r.token : "",
      email: typeof r.email === "string" ? r.email : "",
      slug: typeof r.slug === "string" ? r.slug : "",
    };
  } catch {
    return emptyRadioState();
  }
}

export function serializeRadioState(state: RadioState): string {
  return JSON.stringify(state);
}

export interface Track {
  id: number;
  title: string;
  artist: string;
  bytes: number;
}

export interface Playlist {
  id: number;
  name: string;
  daypartStart: number;
  daypartEnd: number;
  weight: number;
}

export interface Station {
  slug: string;
  name: string;
  genre: string;
  liveKey: string;
  live: boolean;
  listeners: number;
  peak: number;
  storageUsed: number;
  tracks: Track[];
  playlists: Playlist[];
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}
function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** Normalize a GET /api/station reply. Null when it isn't one. */
export function parseStation(json: Record<string, unknown> | null): Station | null {
  if (!json || typeof json.slug !== "string") return null;
  const tracks: Track[] = [];
  if (Array.isArray(json.tracks)) {
    for (const t of json.tracks) {
      if (!t || typeof t !== "object") continue;
      const r = t as Record<string, unknown>;
      tracks.push({
        id: num(r.id),
        title: str(r.title) || "Untitled",
        artist: str(r.artist),
        bytes: num(r.bytes),
      });
    }
  }
  const playlists: Playlist[] = [];
  if (Array.isArray(json.playlists)) {
    for (const p of json.playlists) {
      if (!p || typeof p !== "object") continue;
      const r = p as Record<string, unknown>;
      playlists.push({
        id: num(r.id),
        name: str(r.name) || "Playlist",
        daypartStart: num(r.daypart_start),
        daypartEnd: typeof r.daypart_end === "number" ? r.daypart_end : 24,
        weight: typeof r.weight === "number" ? r.weight : 1,
      });
    }
  }
  return {
    slug: json.slug,
    name: str(json.name) || "My Station",
    genre: str(json.genre),
    liveKey: str(json.live_key),
    live: json.live === true,
    listeners: num(json.listeners),
    peak: num(json.peak),
    storageUsed: num(json.storageUsed),
    tracks,
    playlists,
  };
}

export interface NowPlaying {
  station: string;
  live: boolean;
  listeners: number;
  title: string;
  artist: string;
  history: string[];
}

export function parseNowPlaying(json: Record<string, unknown> | null): NowPlaying | null {
  if (!json || typeof json.station !== "string") return null;
  const np =
    json.nowPlaying && typeof json.nowPlaying === "object"
      ? (json.nowPlaying as Record<string, unknown>)
      : null;
  const history: string[] = [];
  if (Array.isArray(json.history)) {
    for (const h of json.history) {
      if (h && typeof h === "object") {
        const t = str((h as Record<string, unknown>).title);
        if (t) history.push(t);
      }
    }
  }
  return {
    station: json.station,
    live: json.live === true,
    listeners: num(json.listeners),
    title: np ? str(np.title) : "",
    artist: np ? str(np.artist) : "",
    history,
  };
}

export interface Stats {
  listeners: number;
  peak: number;
  sessions30d: number;
  topTracks: Array<{ title: string; plays: number }>;
}

export function parseStats(json: Record<string, unknown> | null): Stats | null {
  if (!json || typeof json.listeners !== "number") return null;
  const top: Array<{ title: string; plays: number }> = [];
  if (Array.isArray(json.topTracks)) {
    for (const t of json.topTracks) {
      if (!t || typeof t !== "object") continue;
      const r = t as Record<string, unknown>;
      top.push({ title: str(r.title), plays: num(r.plays) });
    }
  }
  return {
    listeners: num(json.listeners),
    peak: num(json.peak),
    sessions30d: num(json.sessions30d),
    topTracks: top,
  };
}

export function streamUrl(slug: string): string {
  return API_BASE + "/stream/" + slug;
}
export function playerUrl(slug: string): string {
  return API_BASE + "/player/" + slug;
}
export function stationHost(slug: string): string {
  return slug + ".music.sevynos.org";
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
}

export function daypartLabel(start: number, end: number): string {
  const fmt = (h: number): string => {
    const hh = ((h % 24) + 24) % 24;
    if (hh === 0) return "12 AM";
    if (hh === 12) return "12 PM";
    return hh < 12 ? hh + " AM" : hh - 12 + " PM";
  };
  if (start === 0 && end >= 24) return "All day";
  return fmt(start) + " – " + fmt(end);
}

/** Crossfader gains (equal-power) for position 0..1 (0 = deck A). */
export function crossfadeGains(pos: number): { a: number; b: number } {
  const p = Math.max(0, Math.min(1, pos));
  return {
    a: Math.cos((p * Math.PI) / 2),
    b: Math.cos(((1 - p) * Math.PI) / 2),
  };
}

export function isValidEmail(email: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim());
}
