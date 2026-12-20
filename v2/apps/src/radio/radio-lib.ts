// Sevyn Radio — pure library (no RN imports, node-testable).
//
// The app talks to the hosted backend at https://music.sevynos.org
// through `sevyn net fetch` via cli.exec (the Store/Maps precedent;
// there is no JS fetch in a Fabric app). This module builds those
// commands and parses the replies; Radio.tsx owns state + rendering.
//
// The Live DJ decks (1.1.0) talk to the on-device DJ engine
// (audiod) through the `sevyn music dj …` CLI, which translates
// these subverbs to audiod's DJ* line verbs (DJSTATUS/DJLOAD/…).
// Every verb replies with ONE JSON line: `{ok:true, dj:{…}}` on
// success (the audiod shape parsed by parseDjStatus) or
// `{ok:false, code, error}` on failure.
//
//   sevyn music dj status
//   sevyn music dj load <a|b> <source> [token]
//        source = the authenticated track-file URL for a station
//        track (https://music.sevynos.org/api/tracks/<id>/file,
//        built by djLoadCommand from "station:<id>") with the login
//        token as the trailing argument — audiod sends it as an
//        Authorization: Bearer header and never stores/logs it —
//        or an absolute local path ("/data/Music/…", spaces ok).
//   sevyn music dj play|pause|eject <a|b>
//   sevyn music dj cue <a|b>   (pause at the deck's cue point)
//   sevyn music dj cue-set <a|b> [seconds]   (set the cue point)
//   sevyn music dj cue-play <a|b>  (jump to cue and play)
//   sevyn music dj hotcue <a|b> <1..8> [set|jump|clear]
//        (no action: set when empty, jump when set)
//   sevyn music dj seek <a|b> <seconds>
//   sevyn music dj pitch <a|b> <percent>     (tempo/pitch fader;
//        UI range is a DJ-settings choice, engine allows -50..+50)
//   sevyn music dj sync <a|b>   (tempo-match to the other deck,
//        phase-align when both play; refuses honestly when either
//        deck has no confident BPM)
//   sevyn music dj loop <a|b> <off|0.5|1|2|4|8|16>  (beat loop
//        on the analysed beat grid; refuses without a BPM)
//   sevyn music dj wave <a|b>   (240 waveform peaks, parseWaveReply)
//   sevyn music dj channel <a|b> <0..100>    (channel volume)
//   sevyn music dj eq <a|b> <lowDb> <midDb> <highDb>  (-24..+6;
//        all three bands every time — audiod DJEQ is all-three)
//   sevyn music dj filter <a|b> <value>      (-100..+100;
//        negative = low-pass sweep, 0 = off, positive = high-pass)
//   sevyn music dj crossfader <0..100> [smooth|sharp]
//        (0 = deck A only, 50 = center, 100 = deck B only; the CLI
//        maps this to audiod DJXFADER -100..+100; smooth is the
//        equal-power curve, sharp the cut curve)
//   sevyn music dj master <0..100>
//   sevyn music dj fx <echo|reverb|flanger> <on|off> [wet 0..100]
//        One FX unit in audiod (assign BOTH). phaser/gate/crush
//        have no engine equivalent: the CLI refuses them with an
//        honest unsupported error instead of faking a toggle.
//   sevyn music dj fx-amount <0..100>        (shared wet amount)
//   sevyn music dj fx-param <value>  (echo delay ms / reverb decay
//        / flanger rate Hz, by the active FX)
//   sevyn music dj pad <1..6>          (airhorn/siren/rewind/
//        scratch/shot/echo-out — the CLI maps numbers to names)
//   sevyn music dj broadcast <chunk-url> <session> <token>
//   sevyn music dj broadcast off
//        ON AIR is a two-step the app owns: POST /api/live/start
//        with the login token and {format:"pcm_s16le",
//        sampleRate:48000, channels:2} returns {session}; then
//        `dj broadcast` points audiod's PCM chunk poster at
//        /api/live/chunk?session=<session>. Going off air is
//        `dj broadcast off` plus POST /api/live/stop?session=….
//   sevyn music dj stop                (both decks + broadcast
//        stop in audiod; the app also ends the live session)
//
// audiod state object (parseDjStatus): {ok, dj:{master, decks:
// [{loaded, playing, path, positionSec, durationSec, cueSec,
// pitchPct, channel, eqDb:[low,mid,high], filter, bpm,
// bpmConfidence, beatOffsetSec, synced, hotCues:[sec|-1 ×8],
// loop:{active,beats,startSec,endSec}}, …], xfader (-100..100),
// xfaderCurve, fx:{type, assign, wet, param}, broadcast:{active,
// state, session, error}}}. BPM is audiod's load-time onset-
// autocorrelation estimate (0 = none confident; the UI shows
// "— BPM", never an invented one). Decks carry no title/artist/
// key — the app merges crate metadata back in (mergeDjState).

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

// ------------------------------------------------------------------
// Live DJ decks (1.1.0) — pure state, command builders, reply
// parsing. Radio.tsx renders twin vinyl decks + center mixer +
// crate and sends these commands through cli.exec (runCliAsync).
// ------------------------------------------------------------------

export type DeckId = "a" | "b";
export type EqBand = "low" | "mid" | "high";
export type FxName = "echo" | "reverb" | "flanger" | "phaser" | "gate" | "crush";

export const FX_NAMES: FxName[] = [
  "echo",
  "reverb",
  "flanger",
  "phaser",
  "gate",
  "crush",
];
export const LOOP_BEATS: number[] = [0.5, 1, 2, 4, 8, 16];
export const HOT_CUE_COUNT = 8;
/** FX the engine actually has; phaser/gate/crush are refused by
 * the CLI with an honest unsupported error. */
export const SUPPORTED_FX: FxName[] = ["echo", "reverb", "flanger"];
/** audiod DJPAD names, in pad-number order (pad 1 = airhorn). */
export const DJ_PAD_SLUGS: string[] = [
  "airhorn",
  "siren",
  "rewind",
  "scratch",
  "shot",
  "echo-out",
];
export const PAD_COUNT = DJ_PAD_SLUGS.length;
export const DEFAULT_PAD_NAMES: string[] = [
  "Airhorn",
  "Siren",
  "Rewind",
  "Scratch",
  "Shot",
  "Echo Out",
];

/** One track the DJ can load: a station-library track (resolved by
 * the engine from its id) or a local file under /data/Music. */
export interface CrateTrack {
  kind: "station" | "local";
  /** Engine source string: "station:<id>" or the absolute path. */
  source: string;
  title: string;
  artist: string;
  /** Station tracks only; 0 for local files. */
  bytes: number;
}

export interface DeckState {
  loaded: boolean;
  title: string;
  artist: string;
  source: string;
  playing: boolean;
  positionSec: number;
  durationSec: number;
  /** 0 = unknown (the UI shows "—", never an invented BPM). */
  bpm: number;
  musicalKey: string;
  /** Tempo fader, percent (UI fader -8..+8; engine allows more). */
  pitch: number;
  /** Cue point, seconds (audiod cueSec). */
  cueSec: number;
  /** Channel volume, 0..100 (audiod DJCHANNEL — not a dB trim). */
  channel: number;
  eq: Record<EqBand, number>;
  /** -100..+100; negative low-pass, 0 off, positive high-pass. */
  filter: number;
  /** Beat-loop length in beats; 0 = off. */
  loop: number;
  loopStartSec: number;
  loopEndSec: number;
  /** audiod BPM confidence 0..1 (0 when bpm is 0/unknown). */
  bpmConfidence: number;
  beatOffsetSec: number;
  /** Effective BPM matches the other deck (engine-computed). */
  synced: boolean;
  /** Hot-cue positions in seconds, -1 = unset. Length 8. */
  hotCues: number[];
  /** Waveform peaks 0..100 from `dj wave` ([] until fetched). */
  peaks: number[];
}

export interface DjState {
  /** audiod broadcast.active — chunks are flowing to the station. */
  onAir: boolean;
  /** broadcast.state: "off" | "connecting" | "live" | "error" | "". */
  broadcastState: string;
  /** Live session id audiod is posting to ("" when off). Lets the
   * app end the server session even after an app restart. */
  broadcastSession: string;
  /** broadcast.error from audiod ("" when clean). */
  broadcastError: string;
  /** 0..1 (0 = deck A only, 0.5 center, 1 = deck B only). */
  crossfader: number;
  crossfaderCurve: "smooth" | "sharp";
  /** 0..100. */
  master: number;
  fx: Record<FxName, boolean>;
  /** Shared FX wet amount, 0..100. */
  fxAmount: number;
  /** Active FX parameter (echo ms / reverb decay / flanger Hz). */
  fxParam: number;
  padNames: string[];
  decks: Record<DeckId, DeckState>;
}

export function emptyDeckState(): DeckState {
  return {
    loaded: false,
    title: "",
    artist: "",
    source: "",
    playing: false,
    positionSec: 0,
    durationSec: 0,
    bpm: 0,
    musicalKey: "",
    pitch: 0,
    cueSec: 0,
    channel: 100,
    eq: { low: 0, mid: 0, high: 0 },
    filter: 0,
    loop: 0,
    loopStartSec: 0,
    loopEndSec: 0,
    bpmConfidence: 0,
    beatOffsetSec: 0,
    synced: false,
    hotCues: Array.from({ length: HOT_CUE_COUNT }, () => -1),
    peaks: [],
  };
}

export function emptyDjState(): DjState {
  return {
    onAir: false,
    broadcastState: "",
    broadcastSession: "",
    broadcastError: "",
    crossfader: 0.5,
    crossfaderCurve: "smooth",
    master: 100,
    fx: {
      echo: false,
      reverb: false,
      flanger: false,
      phaser: false,
      gate: false,
      crush: false,
    },
    fxAmount: 50,
    fxParam: 375,
    padNames: DEFAULT_PAD_NAMES.slice(),
    decks: { a: emptyDeckState(), b: emptyDeckState() },
  };
}

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}
export const clampPitch = (v: number): number => clamp(v, -50, 50);
export const clampDb = (v: number): number => clamp(v, -24, 6);
export const clampFilter = (v: number): number => clamp(v, -100, 100);
export const clampPercent = (v: number): number => clamp(v, 0, 100);

/** Value for tap segment `index` of `segments` across [min, max]
 * (segment centers — the Music scrub-bar precedent: a Fabric
 * Pressable carries no drag location, so sliders are tap segments).
 * A segment whose center lands within `detent` of `detentValue`
 * snaps to it exactly (center detents on EQ/filter/pitch). */
export function segmentValue(
  index: number,
  segments: number,
  min: number,
  max: number,
  detentValue?: number,
): number {
  const seg = Math.max(1, Math.floor(segments));
  const i = clamp(Math.floor(index), 0, seg - 1);
  const v = min + ((i + 0.5) / seg) * (max - min);
  if (detentValue !== undefined) {
    const step = (max - min) / seg;
    if (Math.abs(v - detentValue) <= step / 2) return detentValue;
  }
  return v;
}

/** How many of `segments` read as filled for `value` in [min, max]. */
/** Fraction 0..1 of `value` in [min, max] (slider fill/thumb). */
export function sliderFraction(value: number, min: number, max: number): number {
  if (max <= min) return 0;
  return clamp((value - min) / (max - min), 0, 1);
}

/** Snap `value` to `step` (when > 0), then to `detent` when within
 * `detentWindow` of it (center detents on pitch/EQ/filter/
 * crossfader — the thumb clicks home instead of hunting). */
export function snapSliderValue(
  value: number,
  min: number,
  max: number,
  step?: number,
  detent?: number,
  detentWindow?: number,
): number {
  let v = clamp(value, min, max);
  if (step && step > 0) v = clamp(Math.round(v / step) * step, min, max);
  if (detent !== undefined) {
    const window =
      detentWindow !== undefined ? detentWindow : (max - min) * 0.03;
    if (Math.abs(v - detent) <= window) v = detent;
  }
  // Kill float dust from step math (0.30000000004 readouts).
  return Math.round(v * 10000) / 10000;
}

/** Slider value for a touch at `x` px inside a track `width` px
 * wide (Gesture Pan/Tap payload x is track-local). */
export function sliderValueFromX(
  x: number,
  width: number,
  min: number,
  max: number,
  step?: number,
  detent?: number,
  detentWindow?: number,
): number {
  if (width <= 0) return snapSliderValue(min, min, max, step, detent, detentWindow);
  const frac = clamp(x / width, 0, 1);
  return snapSliderValue(min + frac * (max - min), min, max, step, detent, detentWindow);
}

export function filledSegments(
  value: number,
  segments: number,
  min: number,
  max: number,
): number {
  if (max <= min) return 0;
  const frac = clamp((value - min) / (max - min), 0, 1);
  return Math.round(frac * segments);
}

/** "3:07" / "1:02:03"; unknown/negative reads "–:––". */
export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "–:––";
  const total = Math.floor(seconds);
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const ss = (s < 10 ? "0" : "") + s;
  if (h > 0) return h + ":" + (m < 10 ? "0" : "") + m + ":" + ss;
  return m + ":" + ss;
}

/** Signed readout: "+2.0%", "-12 dB", "0". */
export function formatSigned(value: number, unit: string, digits: number): string {
  const fixed = Math.abs(value).toFixed(digits);
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return sign + fixed + unit;
}

/** Effective BPM after the pitch fader; 0 when BPM is unknown. */
export function effectiveBpm(deck: DeckState): number {
  if (deck.bpm <= 0) return 0;
  return deck.bpm * (1 + deck.pitch / 100);
}

/** The crate: station-library tracks first, then local files,
 * deduped by source. Local titles drop the file extension. */
export function crateTracks(stationTracks: Track[], localFiles: string[]): CrateTrack[] {
  const seen = new Set<string>();
  const out: CrateTrack[] = [];
  for (const t of stationTracks) {
    const source = "station:" + t.id;
    if (seen.has(source)) continue;
    seen.add(source);
    out.push({
      kind: "station",
      source,
      title: t.title,
      artist: t.artist,
      bytes: t.bytes,
    });
  }
  for (const name of localFiles) {
    const source = "/data/Music/" + name;
    if (seen.has(source)) continue;
    seen.add(source);
    out.push({
      kind: "local",
      source,
      title: name.replace(/\.[a-z0-9]+$/i, ""),
      artist: "Local file",
      bytes: 0,
    });
  }
  return out;
}

export type CrateFilter = "all" | "station" | "local";

export function filterCrate(
  tracks: CrateTrack[],
  filter: CrateFilter,
  query: string,
): CrateTrack[] {
  const q = query.trim().toLowerCase();
  return tracks.filter((t) => {
    if (filter !== "all" && t.kind !== filter) return false;
    if (!q) return true;
    return (t.title + " " + t.artist).toLowerCase().includes(q);
  });
}

// --- `sevyn music dj …` command builders --------------------------

const DJ = "sevyn music dj";
const num1 = (v: number): string => String(Math.round(v * 10) / 10);

export function djStatusCommand(): string {
  return DJ + " status";
}
/** Station track id from "station:<id>" or a track-file URL. */
export function stationTrackId(source: string): string {
  const m = /^station:(\d+)$/.exec(source) || /\/api\/tracks\/(\d+)\/file(?:\?|$)/.exec(source);
  return m ? m[1] : "";
}

/** Authenticated track-file URL a station track loads from. */
export function trackFileUrl(trackId: string): string {
  return API_BASE + "/api/tracks/" + trackId + "/file";
}

export function djLoadCommand(deck: DeckId, track: CrateTrack, token?: string): string {
  const id = track.kind === "station" ? stationTrackId(track.source) : "";
  if (id) {
    // The login token rides as the trailing argument; audiod sends
    // it as Authorization: Bearer and keeps it out of status/logs
    // (the deck path it reports is this URL, token-free).
    let cmd = DJ + " load " + deck + " " + quoteArg(trackFileUrl(id));
    if (token) cmd += " " + quoteArg(token);
    return cmd;
  }
  return DJ + " load " + deck + " " + quoteArg(track.source);
}
export function djTransportCommand(
  deck: DeckId,
  action: "play" | "pause" | "cue" | "eject",
): string {
  return DJ + " " + action + " " + deck;
}
export function djSeekCommand(deck: DeckId, seconds: number): string {
  return DJ + " seek " + deck + " " + num1(Math.max(0, seconds));
}
export function djPitchCommand(deck: DeckId, percent: number): string {
  return DJ + " pitch " + deck + " " + num1(clampPitch(percent));
}
export function djSyncCommand(deck: DeckId): string {
  return DJ + " sync " + deck;
}
export function djLoopCommand(deck: DeckId, beats: number): string {
  const b = LOOP_BEATS.includes(beats) ? String(beats) : "off";
  return DJ + " loop " + deck + " " + b;
}
export function djChannelCommand(deck: DeckId, percent: number): string {
  return DJ + " channel " + deck + " " + String(Math.round(clampPercent(percent)));
}
/** All three bands every time (audiod DJEQ takes low/mid/high). */
export function djEqCommand(deck: DeckId, eq: Record<EqBand, number>): string {
  return (
    DJ + " eq " + deck + " " + num1(clampDb(eq.low)) + " " +
    num1(clampDb(eq.mid)) + " " + num1(clampDb(eq.high))
  );
}
export function djFilterCommand(deck: DeckId, value: number): string {
  return DJ + " filter " + deck + " " + String(Math.round(clampFilter(value)));
}
/** position 0..1 → the CLI's 0..100 (0=A, 50=center, 100=B; the
 * CLI maps that to audiod DJXFADER -100..+100). */
export function djCrossfaderCommand(
  position: number,
  curve?: "smooth" | "sharp",
): string {
  const base =
    DJ + " crossfader " + String(Math.round(clamp(position, 0, 1) * 100));
  return curve ? base + " " + curve : base;
}
export function djCueSetCommand(deck: DeckId, seconds?: number): string {
  return (
    DJ + " cue-set " + deck +
    (seconds === undefined ? "" : " " + num1(Math.max(0, seconds)))
  );
}
export function djCuePlayCommand(deck: DeckId): string {
  return DJ + " cue-play " + deck;
}
export function djHotCueCommand(
  deck: DeckId,
  pad: number,
  action?: "set" | "jump" | "clear",
): string {
  const n = clamp(Math.floor(pad), 1, HOT_CUE_COUNT);
  return DJ + " hotcue " + deck + " " + n + (action ? " " + action : "");
}
export function djWaveCommand(deck: DeckId): string {
  return DJ + " wave " + deck;
}
export function djMasterCommand(percent: number): string {
  return DJ + " master " + String(Math.round(clampPercent(percent)));
}
export function djFxCommand(name: FxName, on: boolean, amount: number): string {
  return (
    DJ + " fx " + name + " " + (on ? "on" : "off") + " " +
    String(Math.round(clampPercent(amount)))
  );
}
export function djFxAmountCommand(percent: number): string {
  return DJ + " fx-amount " + String(Math.round(clampPercent(percent)));
}
export function djFxParamCommand(value: number): string {
  return DJ + " fx-param " + String(Math.round(value * 100) / 100);
}
export function djPadCommand(pad: number): string {
  return DJ + " pad " + String(clamp(Math.floor(pad), 1, PAD_COUNT));
}
/** Chunk endpoint audiod posts 250 ms PCM chunks to. The session
 * rides in the query (server contract) and in audiod's
 * X-Sevyn-Session header. */
export function liveChunkUrl(session: string): string {
  return API_BASE + "/api/live/chunk?session=" + encodeURIComponent(session);
}
export function djBroadcastCommand(session: string, token: string): string {
  return (
    DJ + " broadcast " + quoteArg(liveChunkUrl(session)) + " " +
    quoteArg(session) + " " + quoteArg(token)
  );
}
export function djBroadcastOffCommand(): string {
  return DJ + " broadcast off";
}
export function djStopCommand(): string {
  return DJ + " stop";
}

// --- ON AIR live-session API (the app half of broadcast) ----------

/** POST /api/live/start declaring audiod's raw PCM chunk format. */
export function liveStartRequest(token: string): ApiRequest {
  return {
    method: "POST",
    path: "/api/live/start",
    token,
    json: { format: "pcm_s16le", sampleRate: 48000, channels: 2 },
  };
}
export function liveStopRequest(token: string, session: string): ApiRequest {
  return {
    method: "POST",
    path: "/api/live/stop?session=" + encodeURIComponent(session),
    token,
  };
}
/** Session id from a /api/live/start reply ("" when absent). */
export function parseLiveSession(json: Record<string, unknown> | null): string {
  return json && typeof json.session === "string" ? json.session : "";
}

// --- reply parsing --------------------------------------------------

function parseDeck(raw: unknown): DeckState {
  const deck = emptyDeckState();
  if (!raw || typeof raw !== "object") return deck;
  const r = raw as Record<string, unknown>;
  deck.loaded = r.loaded === true;
  // audiod reports the deck path (local path or track-file URL,
  // never the auth token). Normalize a station URL back to the
  // crate's "station:<id>" source so loaded-on-deck matching and
  // metadata merging work; title/artist are merged from the crate
  // (mergeDjState) — audiod has no metadata to report.
  const path = str(r.path);
  const stationId = stationTrackId(path);
  deck.source = stationId ? "station:" + stationId : path;
  deck.title =
    deck.loaded && path && !stationId
      ? (path.split("/").pop() || "").replace(/\.[a-z0-9]+$/i, "")
      : "";
  deck.artist = "";
  deck.playing = deck.loaded && r.playing === true;
  deck.positionSec = Math.max(0, num(r.positionSec));
  deck.durationSec = Math.max(0, num(r.durationSec));
  deck.cueSec = Math.max(0, num(r.cueSec));
  // audiod load-time tempo estimate; 0 = none confident.
  deck.bpm = Math.max(0, num(r.bpm));
  deck.bpmConfidence = clamp(num(r.bpmConfidence), 0, 1);
  deck.beatOffsetSec = Math.max(0, num(r.beatOffsetSec));
  deck.synced = r.synced === true;
  deck.musicalKey = "";
  if (Array.isArray(r.hotCues)) {
    const hotCues: unknown[] = r.hotCues;
    deck.hotCues = Array.from({ length: HOT_CUE_COUNT }, (_, i) => {
      const v = hotCues[i];
      return typeof v === "number" && v >= 0 ? v : -1;
    });
  }
  if (r.loop && typeof r.loop === "object") {
    const loop = r.loop as Record<string, unknown>;
    deck.loop = loop.active === true ? Math.max(0, num(loop.beats)) : 0;
    deck.loopStartSec = Math.max(0, num(loop.startSec));
    deck.loopEndSec = Math.max(0, num(loop.endSec));
  }
  deck.pitch = clamp(num(r.pitchPct), -50, 50);
  deck.channel =
    typeof r.channel === "number" ? clampPercent(r.channel) : 100;
  if (Array.isArray(r.eqDb)) {
    deck.eq = {
      low: clampDb(num(r.eqDb[0])),
      mid: clampDb(num(r.eqDb[1])),
      high: clampDb(num(r.eqDb[2])),
    };
  }
  deck.filter = clampFilter(num(r.filter));
  return deck;
}

/** Normalize an audiod DJ reply (`{ok:true, dj:{…}}`, or the dj
 * object itself). Null when it isn't one (no decks array) so
 * callers keep their current state. */
export function parseDjStatus(json: Record<string, unknown> | null): DjState | null {
  if (!json || typeof json !== "object") return null;
  const root =
    json.dj && typeof json.dj === "object"
      ? (json.dj as Record<string, unknown>)
      : json;
  if (!Array.isArray(root.decks)) return null;
  const state = emptyDjState();
  const broadcast =
    root.broadcast && typeof root.broadcast === "object"
      ? (root.broadcast as Record<string, unknown>)
      : null;
  state.onAir = broadcast !== null && broadcast.active === true;
  state.broadcastState = broadcast ? str(broadcast.state) : "";
  state.broadcastSession = broadcast ? str(broadcast.session) : "";
  state.broadcastError = broadcast ? str(broadcast.error) : "";
  // audiod xfader -100 (A) .. +100 (B) → UI 0..1.
  state.crossfader =
    typeof root.xfader === "number"
      ? clamp((root.xfader + 100) / 200, 0, 1)
      : 0.5;
  state.crossfaderCurve = root.xfaderCurve === "sharp" ? "sharp" : "smooth";
  if (typeof root.master === "number") state.master = clampPercent(root.master);
  if (root.fx && typeof root.fx === "object") {
    const fx = root.fx as Record<string, unknown>;
    const type = str(fx.type);
    for (const name of FX_NAMES) state.fx[name] = type === name;
    if (typeof fx.wet === "number") state.fxAmount = clampPercent(fx.wet);
    if (typeof fx.param === "number") state.fxParam = fx.param;
  }
  state.padNames = DEFAULT_PAD_NAMES.slice();
  state.decks = { a: parseDeck(root.decks[0]), b: parseDeck(root.decks[1]) };
  return state;
}

/** Adopt engine truth without losing crate metadata audiod can't
 * report: when a deck still holds the same track (same source),
 * keep the previous title/artist (and any BPM/key/loop the UI
 * knew). A different track takes the engine's fields as-is. */
export function mergeDjState(prev: DjState, next: DjState): DjState {
  const mergeDeck = (before: DeckState, after: DeckState): DeckState => {
    if (!after.loaded || !before.loaded || before.source !== after.source)
      return after;
    return {
      ...after,
      title: after.title || before.title,
      artist: after.artist || before.artist,
      bpm: after.bpm || before.bpm,
      bpmConfidence: after.bpm ? after.bpmConfidence : before.bpmConfidence,
      musicalKey: after.musicalKey || before.musicalKey,
      peaks: after.peaks.length > 0 ? after.peaks : before.peaks,
    };
  };
  return {
    ...next,
    decks: {
      a: mergeDeck(prev.decks.a, next.decks.a),
      b: mergeDeck(prev.decks.b, next.decks.b),
    },
  };
}

export interface DjReply {
  ok: boolean;
  /** Full engine state when the reply carried one. */
  state: DjState | null;
  /** Honest, user-facing error ("" when ok). */
  error: string;
}

/** Parse one `sevyn music dj …` reply (exit code + output, the
 * runCli shape). Never throws. A missing/unknown DJ verb — an OS
 * build without the engine — is named as such, never swallowed. */
export function parseDjReply(code: number, out: string): DjReply {
  const text = out.trim();
  // The engine replies one JSON line; tolerate log noise around it
  // by taking the last line that parses as an object.
  let json: Record<string, unknown> | null = null;
  for (const line of text.split("\n").reverse()) {
    try {
      const parsed: unknown = JSON.parse(line.trim());
      if (parsed && typeof parsed === "object") {
        json = parsed as Record<string, unknown>;
        break;
      }
    } catch {
      // keep looking
    }
  }
  if (json && json.ok === true) {
    return { ok: true, state: parseDjStatus(json), error: "" };
  }
  if (json && json.ok === false) {
    const msg = str(json.error) || str(json.code) || "DJ engine refused the command";
    return { ok: false, state: null, error: msg };
  }
  if (code === 0 && json) {
    // JSON without an ok flag: treat a state object as success,
    // anything else as an unreadable reply.
    const state = parseDjStatus(json);
    if (state) return { ok: true, state, error: "" };
  }
  const firstLine = text.split("\n")[0] || "";
  if (code === 124) {
    // Host exec deadline killed the CLI (exit 124) before audiod
    // replied — a deck load downloads + decodes the whole track
    // first. Name the timeout, never a bare exit code.
    return {
      ok: false,
      state: null,
      error:
        "The DJ engine took too long to reply (host timeout) — the track may still be downloading. Try loading it again.",
    };
  }
  if (/unknown|usage|no such|not (a )?command|unrecognized/i.test(firstLine)) {
    return {
      ok: false,
      state: null,
      error:
        "DJ engine isn't in this OS build yet (sevyn music dj … not recognized) — update SevynOS, then try again.",
    };
  }
  return {
    ok: false,
    state: null,
    error: firstLine || "DJ engine didn't reply (exit " + code + ")",
  };
}

export interface WaveReply {
  ok: boolean;
  peaks: number[];
  bpm: number;
  durationSec: number;
  error: string;
}

/** Parse a `sevyn music dj wave <a|b>` reply ({ok:true,wave:{…}}).
 * Never throws; peaks clamp to 0..100. */
export function parseWaveReply(code: number, out: string): WaveReply {
  const fail = (error: string): WaveReply => ({
    ok: false,
    peaks: [],
    bpm: 0,
    durationSec: 0,
    error,
  });
  for (const line of out.trim().split("\n").reverse()) {
    try {
      const parsed: unknown = JSON.parse(line.trim());
      if (!parsed || typeof parsed !== "object") continue;
      const root = parsed as Record<string, unknown>;
      if (root.ok === false)
        return fail(str(root.error) || "DJ engine refused the waveform");
      const wave =
        root.wave && typeof root.wave === "object"
          ? (root.wave as Record<string, unknown>)
          : null;
      if (!wave || !Array.isArray(wave.peaks)) continue;
      return {
        ok: true,
        peaks: wave.peaks.map((v) =>
          typeof v === "number" ? clamp(Math.round(v), 0, 100) : 0,
        ),
        bpm: Math.max(0, num(wave.bpm)),
        durationSec: Math.max(0, num(wave.durationSec)),
        error: "",
      };
    } catch {
      // keep looking
    }
  }
  return fail(
    code === 124
      ? "The DJ engine took too long to reply (host timeout)."
      : "Waveform unavailable — update SevynOS, then try again.",
  );
}
