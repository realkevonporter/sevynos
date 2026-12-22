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
//   sevyn music dj fx|fx2 <echo|reverb|flanger|phaser|gate|crush>
//        <on|off> [wet 0..100] [a|b|both] [beat <division>]
//        Two independent FX units, assignable per deck, beat
//        divisions off|1/4|1/2|3/4|1|2|4 (assigned deck's BPM).
//   sevyn music dj fx-assign <a|b|both>  (re-assigns unit 1)
//   sevyn music dj fx-division <off|1/4|1/2|3/4|1|2|4>
//   sevyn music dj mic on|off / mic level <0..150> /
//        mic talkover on|off / mic duck <0..100 %>
//        (mic into master+broadcast+record; talkover ducks the
//        music bus by up to duck% while the mic is hot. There is
//        no mic EQ/FX/mute in the engine — cough is mic off/on.)
//   sevyn music dj keylock <a|b> on|off
//   sevyn music dj keyshift <a|b> <-12..+12 semitones>
//   sevyn music dj jog <a|b> <delta-sec>   (scratch/platter drag)
//   sevyn music dj nudge <a|b> <pct -25..25> [ms]  (momentary
//        tempo bend; 0 pct cancels)
//   sevyn music dj slip|reverse|quantize <a|b> on|off
//   sevyn music dj pfl <a|b|off>  (monitor solos that deck
//        pre-crossfader; broadcast/record keep the full mix —
//        one output device, no separate headphone bus)
//   sevyn music dj beatgrid <a|b> set <bpm> <offsetSec>|
//        shift <sec>|halve|double   (TAP is app-side tap-tempo
//        feeding beatgrid set)
//   sevyn music dj beatjump <a|b> <beats>
//   sevyn music dj automix on|off|next /
//        automix mode crossfade|fade|cut /
//        automix crossfade <sec> / automix fade <sec> /
//        automix jingle <path>|off / automix jingle-every <n>
//   sevyn music dj autoqueue add <source> [token] /
//        autoqueue remove <index> / autoqueue clear
//        (station URLs ride with the login token; the engine
//        stores it per queue item and never reports it)
//   sevyn music dj sampler load <1..8> <path> / sampler play <n> /
//        sampler stop <n> / sampler clear <n> /
//        sampler mode <n> oneshot|loop / sampler gain <n> <0..150>
//        (the cart wall is the sampler)
//   sevyn music dj limiter on|off [ceilingDb] /
//        comp on|off [thresholdDb] [ratio] /
//        agc on|off [targetDb]
//   sevyn music dj record-mix <abs .wav>|off /
//        history [clear]   (history alone returns the full set)
//
// DJSTATUS sections (audiod): mic{on,level,duck,talkover,ducking,
// peak,error}, meters{masterPeak,masterRms,deckPeak[2],deckRms[2],
// micPeak,gainReductionDb}, dynamics{limiter,compressor,agc},
// automix{on,mode,state,crossfadeSec,fadeSec,queue,jinglePath,
// jingleEvery,…}, sampler{slots[8]}, record{active,path,
// durationSec}, history[{path,deck,startedAt,bpm,key,camelot}],
// pfl{deck,active,monitorOnly}, fx/fx2{type,assign,wet,param,
// beatDiv}, per-deck key/camelot/effectiveKey/keyLock/keyShift/
// slip/reverse/quantize/peak/rms. parseDjStatus tolerates their
// absence (older engine); mergeDjState keeps the previous section
// when a reply doesn't report it, so an optimistic toggle never
// flickers back on a partial status.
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
/** All six FX are real engine DSP in 1.4.0. */
export const SUPPORTED_FX: FxName[] = FX_NAMES.slice();
export type FxAssign = "a" | "b" | "both";
export const FX_DIVISIONS = ["off", "1/4", "1/2", "3/4", "1", "2", "4"] as const;
export type FxDivision = (typeof FX_DIVISIONS)[number];
export const CART_COUNT = 8;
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
  /** Analysis remembered from a deck load, when known. */
  bpm?: number;
  musicalKey?: string;
  camelot?: string;
}

/** Per-track analysis the app remembers from deck loads (audiod
 * analyses BPM/key at load; cues/grid/key-shift persist in the
 * engine per track and restore on the next load). */
export interface TrackPrep {
  bpm: number;
  musicalKey: string;
  camelot: string;
  prepared: boolean;
}

export interface MeterLevel {
  /** dBFS, null = engine didn't report a level (never faked). */
  peakDb: number | null;
  rmsDb: number | null;
}
export const emptyMeter = (): MeterLevel => ({ peakDb: null, rmsDb: null });

export interface MicState {
  on: boolean;
  /** Mic channel level, 0..150 (audiod DJMIC level). */
  level: number;
  talkover: boolean;
  /** Music-bus duck while talking, percent 0..100. */
  duck: number;
  /** Live duck amount 0..1 from the envelope follower. */
  ducking: number;
  error: string;
}
export interface MasterChainState {
  limiter: boolean;
  ceilingDb: number;
  comp: boolean;
  compThresholdDb: number;
  compRatio: number;
  agc: boolean;
  targetDb: number;
  gainReductionDb: number | null;
}
export interface QueueItem {
  source: string;
  title: string;
  artist: string;
  jingle: boolean;
}
export type AutomixMode = "crossfade" | "fade" | "cut";
export interface AutomixState {
  enabled: boolean;
  mode: AutomixMode;
  crossfadeSec: number;
  fadeSec: number;
  /** Jingle file spliced in every N songs ("" = none set). */
  jinglePath: string;
  jingleEvery: number;
  queue: QueueItem[];
  state: string;
  error: string;
}
export interface CartPad {
  slot: number;
  name: string;
  source: string;
  mode: "oneshot" | "loop";
  /** Sampler slot gain, 0..150. */
  gain: number;
  playing: boolean;
}
export interface RecordState {
  active: boolean;
  path: string;
  elapsedSec: number;
}
export interface HistoryEntry {
  title: string;
  artist: string;
  deck: string;
  at: string;
  bpm: number;
  musicalKey: string;
  camelot: string;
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
  keyLock: boolean;
  keyShift: number;
  camelot: string;
  /** Key after key-shift (and varispeed when key-lock is off). */
  effectiveKey: string;
  effectiveCamelot: string;
  keyConfidence: number;
  slip: boolean;
  reverse: boolean;
  quantize: boolean;
  pfl: boolean;
  meter: MeterLevel;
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
  fxAssign: FxAssign;
  fxDivision: FxDivision;
  /** Second FX unit (DJFX2), same six effects. */
  fx2: Record<FxName, boolean>;
  fx2Amount: number;
  mic: MicState;
  meters: Record<"a" | "b" | "master" | "mic" | "broadcast", MeterLevel>;
  masterChain: MasterChainState;
  automix: AutomixState;
  carts: CartPad[];
  record: RecordState;
  history: HistoryEntry[];
  /** Deck soloed on the monitor output by PFL (null = full mix).
   * Broadcast/record are unaffected — one output device. */
  pflDeck: DeckId | null;
  libraryPrep: Record<string, TrackPrep>;
  /** Additive sections this status actually reported. */
  reported: string[];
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
    keyLock: false,
    keyShift: 0,
    camelot: "",
    effectiveKey: "",
    effectiveCamelot: "",
    keyConfidence: 0,
    slip: false,
    reverse: false,
    quantize: false,
    pfl: false,
    meter: emptyMeter(),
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
    fxAssign: "both",
    fxDivision: "off",
    fx2: {
      echo: false,
      reverb: false,
      flanger: false,
      phaser: false,
      gate: false,
      crush: false,
    },
    fx2Amount: 50,
    mic: { on: false, level: 100, talkover: false, duck: 60, ducking: 0, error: "" },
    meters: {
      a: emptyMeter(),
      b: emptyMeter(),
      master: emptyMeter(),
      mic: emptyMeter(),
      broadcast: emptyMeter(),
    },
    masterChain: {
      limiter: true,
      ceilingDb: -0.3,
      comp: false,
      compThresholdDb: -18,
      compRatio: 3,
      agc: false,
      targetDb: -14,
      gainReductionDb: null,
    },
    automix: {
      enabled: false,
      mode: "crossfade",
      crossfadeSec: 8,
      fadeSec: 4,
      jinglePath: "",
      jingleEvery: 0,
      queue: [],
      state: "",
      error: "",
    },
    carts: Array.from({ length: CART_COUNT }, (_, i) => ({
      slot: i + 1,
      name: "",
      source: "",
      mode: "oneshot" as const,
      gain: 100,
      playing: false,
    })),
    record: { active: false, path: "", elapsedSec: 0 },
    history: [],
    pflDeck: null,
    libraryPrep: {},
    reported: [],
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
    const window = detentWindow !== undefined ? detentWindow : (max - min) * 0.03;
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

export interface CrateFilterOptions {
  /** Camelot code ("8A") or key name; "" = any. */
  key?: string;
  /** Only tracks with a remembered BPM/key analysis. */
  prepOnly?: boolean;
  bpmMin?: number;
  bpmMax?: number;
}

export function filterCrate(
  tracks: CrateTrack[],
  filter: CrateFilter,
  query: string,
  options?: CrateFilterOptions,
): CrateTrack[] {
  const q = query.trim().toLowerCase();
  const key = (options?.key || "").trim().toLowerCase();
  return tracks.filter((t) => {
    if (filter !== "all" && t.kind !== filter) return false;
    if (options?.prepOnly && !(t.bpm && t.bpm > 0)) return false;
    if (key) {
      const have = ((t.camelot || "") + " " + (t.musicalKey || "")).toLowerCase();
      if (!have.includes(key)) return false;
    }
    if (options?.bpmMin !== undefined && !(t.bpm && t.bpm >= options.bpmMin))
      return false;
    if (options?.bpmMax !== undefined && !(t.bpm && t.bpm <= options.bpmMax))
      return false;
    if (!q) return true;
    return (t.title + " " + t.artist).toLowerCase().includes(q);
  });
}

export type CrateSort = "title" | "bpm" | "key" | "artist";

/** Sort a copy; unknown BPM/key always sorts last (never 0 BPM
 * pretending to be the slowest track in the crate). */
export function sortCrate(tracks: CrateTrack[], sort: CrateSort): CrateTrack[] {
  const out = tracks.slice();
  const byTitle = (x: CrateTrack, y: CrateTrack): number =>
    x.title.localeCompare(y.title);
  if (sort === "bpm")
    out.sort((x, y) => (x.bpm || Infinity) - (y.bpm || Infinity) || byTitle(x, y));
  else if (sort === "key")
    out.sort(
      (x, y) =>
        camelotSortKey(x.camelot || "") - camelotSortKey(y.camelot || "") ||
        byTitle(x, y),
    );
  else if (sort === "artist")
    out.sort((x, y) => x.artist.localeCompare(y.artist) || byTitle(x, y));
  else out.sort(byTitle);
  return out;
}

export function camelotSortKey(code: string): number {
  const m = /^(1[0-2]|[1-9])([AB])$/i.exec(code.trim());
  if (!m) return 999;
  return parseInt(m[1], 10) * 2 + (m[2].toUpperCase() === "B" ? 1 : 0);
}

/** Harmonic-mix compatibility: same code, ±1 same letter, or the
 * relative major/minor (same number, other letter). */
export function camelotCompatible(a: string, b: string): boolean {
  const pa = /^(1[0-2]|[1-9])([AB])$/i.exec(a.trim());
  const pb = /^(1[0-2]|[1-9])([AB])$/i.exec(b.trim());
  if (!pa || !pb) return false;
  const na = parseInt(pa[1], 10);
  const nb = parseInt(pb[1], 10);
  const la = pa[2].toUpperCase();
  const lb = pb[2].toUpperCase();
  if (na === nb) return true;
  const diff = Math.min((na - nb + 12) % 12, (nb - na + 12) % 12);
  return diff === 1 && la === lb;
}

const CAMELOT_BY_KEY: Record<string, string> = {
  "a minor": "8A",
  "e minor": "9A",
  "b minor": "10A",
  "f# minor": "11A",
  "c# minor": "12A",
  "g# minor": "1A",
  "d# minor": "2A",
  "a# minor": "3A",
  "f minor": "4A",
  "c minor": "5A",
  "g minor": "6A",
  "d minor": "7A",
  "c major": "8B",
  "g major": "9B",
  "d major": "10B",
  "a major": "11B",
  "e major": "12B",
  "b major": "1B",
  "f# major": "2B",
  "c# major": "3B",
  "g# major": "4B",
  "d# major": "5B",
  "a# major": "6B",
  "f major": "7B",
  // Enharmonic spellings engines commonly emit.
  "ab minor": "1A",
  "eb minor": "2A",
  "bb minor": "3A",
  "db minor": "12A",
  "gb major": "2B",
  "db major": "3B",
  "ab major": "4B",
  "eb major": "5B",
  "bb major": "6B",
};

/** Camelot code for a key name ("F# minor", "Am", "8A" passes
 * through); "" when unknown — never invented. */
export function camelotForKey(key: string): string {
  const raw = key.trim();
  if (/^(1[0-2]|[1-9])[AB]$/i.test(raw)) return raw.toUpperCase();
  let norm = raw
    .toLowerCase()
    .replace(/\u266f/g, "#")
    .replace(/\u266d/g, "b");
  norm = norm.replace(/^([a-g][#b]?)m(in)?$/, "$1 minor");
  norm = norm.replace(/^([a-g][#b]?)maj$/, "$1 major");
  if (/^[a-g][#b]?$/.test(norm)) norm += " major";
  return CAMELOT_BY_KEY[norm] || "";
}

/** Merge remembered deck-load analysis into crate rows. */
export function applyLibraryPrep(
  tracks: CrateTrack[],
  prep: Record<string, TrackPrep>,
): CrateTrack[] {
  return tracks.map((t) => {
    const p = prep[t.source];
    if (!p) return t;
    return {
      ...t,
      bpm: p.bpm || t.bpm,
      musicalKey: p.musicalKey || t.musicalKey,
      camelot: p.camelot || camelotForKey(p.musicalKey) || t.camelot,
    };
  });
}

/** One-line prep summary for a crate row. */
export function prepLabel(t: CrateTrack): string {
  const bits: string[] = [];
  if (t.bpm) bits.push(t.bpm.toFixed(1) + " BPM");
  const code = t.camelot || camelotForKey(t.musicalKey || "");
  if (code) bits.push(code + (t.musicalKey ? " " + t.musicalKey : ""));
  else if (t.musicalKey) bits.push(t.musicalKey);
  return bits.length > 0 ? bits.join(" \u00b7 ") : "BPM/key analysed on deck load";
}

// --- `sevyn music dj …` command builders --------------------------

const DJ = "sevyn music dj";
const num1 = (v: number): string => String(Math.round(v * 10) / 10);

export function djStatusCommand(): string {
  return DJ + " status";
}
/** Station track id from "station:<id>" or a track-file URL. */
export function stationTrackId(source: string): string {
  const m =
    /^station:(\d+)$/.exec(source) || /\/api\/tracks\/(\d+)\/file(?:\?|$)/.exec(source);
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
    DJ +
    " eq " +
    deck +
    " " +
    num1(clampDb(eq.low)) +
    " " +
    num1(clampDb(eq.mid)) +
    " " +
    num1(clampDb(eq.high))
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
  const base = DJ + " crossfader " + String(Math.round(clamp(position, 0, 1) * 100));
  return curve ? base + " " + curve : base;
}
export function djCueSetCommand(deck: DeckId, seconds?: number): string {
  return (
    DJ +
    " cue-set " +
    deck +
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
function fxUnitCommand(
  unit: "fx" | "fx2",
  name: FxName,
  on: boolean,
  amount: number,
  assign?: FxAssign,
  division?: FxDivision,
): string {
  let cmd =
    DJ +
    " " +
    unit +
    " " +
    name +
    " " +
    (on ? "on" : "off") +
    " " +
    String(Math.round(clampPercent(amount)));
  if (assign) cmd += " " + assign;
  if (division) cmd += " beat " + division;
  return cmd;
}
export function djFxCommand(
  name: FxName,
  on: boolean,
  amount: number,
  assign?: FxAssign,
  division?: FxDivision,
): string {
  return fxUnitCommand("fx", name, on, amount, assign, division);
}
/** Second independent FX unit (DJFX2). */
export function djFx2Command(
  name: FxName,
  on: boolean,
  amount: number,
  assign?: FxAssign,
  division?: FxDivision,
): string {
  return fxUnitCommand("fx2", name, on, amount, assign, division);
}
export function djFxAssignCommand(assign: FxAssign): string {
  return DJ + " fx-assign " + assign;
}
export function djFxDivisionCommand(division: FxDivision): string {
  return DJ + " fx-division " + division;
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
    DJ +
    " broadcast " +
    quoteArg(liveChunkUrl(session)) +
    " " +
    quoteArg(session) +
    " " +
    quoteArg(token)
  );
}
export function djBroadcastOffCommand(): string {
  return DJ + " broadcast off";
}
export function djStopCommand(): string {
  return DJ + " stop";
}

// --- 1.4.0 premium radio-DJ verbs (engine forms) -------------------
const onOff = (on: boolean): string => (on ? "on" : "off");

export function djMicCommand(on: boolean): string {
  return DJ + " mic " + onOff(on);
}
/** Mic channel level, 0..150. */
export function djMicLevelCommand(level: number): string {
  return DJ + " mic level " + String(Math.round(clamp(level, 0, 150)));
}
export function djMicTalkoverCommand(on: boolean): string {
  return DJ + " mic talkover " + onOff(on);
}
/** Talkover duck depth, percent of the music bus (0..100). */
export function djMicDuckCommand(percent: number): string {
  return DJ + " mic duck " + String(Math.round(clampPercent(percent)));
}
export function djKeyLockCommand(deck: DeckId, on: boolean): string {
  return DJ + " keylock " + deck + " " + onOff(on);
}
export function djKeyShiftCommand(deck: DeckId, semitones: number): string {
  return DJ + " keyshift " + deck + " " + String(Math.round(clamp(semitones, -12, 12)));
}
/** Platter drag: signed seconds of track to scrub by. */
export function djJogCommand(deck: DeckId, deltaSec: number): string {
  return (
    DJ + " jog " + deck + " " + String(Math.round(clamp(deltaSec, -30, 30) * 1000) / 1000)
  );
}
/** Momentary tempo bend: pct for ms (0 pct cancels a held bend). */
export function djNudgeCommand(deck: DeckId, pct: number, ms = 500): string {
  return (
    DJ +
    " nudge " +
    deck +
    " " +
    num1(clamp(pct, -25, 25)) +
    " " +
    String(Math.round(clamp(ms, 10, 5000)))
  );
}
export function djSlipCommand(deck: DeckId, on: boolean): string {
  return DJ + " slip " + deck + " " + onOff(on);
}
export function djReverseCommand(deck: DeckId, on: boolean): string {
  return DJ + " reverse " + deck + " " + onOff(on);
}
export function djQuantizeCommand(deck: DeckId, on: boolean): string {
  return DJ + " quantize " + deck + " " + onOff(on);
}
/** PFL monitor solo: a deck, or null for the full mix. */
export function djPflCommand(deck: DeckId | null): string {
  return DJ + " pfl " + (deck === null ? "off" : deck);
}
export function djBeatJumpCommand(deck: DeckId, beats: number): string {
  return DJ + " beatjump " + deck + " " + num1(clamp(beats, -64, 64));
}
export function djBeatgridSetCommand(
  deck: DeckId,
  bpm: number,
  offsetSec: number,
): string {
  return (
    DJ +
    " beatgrid " +
    deck +
    " set " +
    num1(clamp(bpm, 40, 240)) +
    " " +
    String(Math.round(Math.max(0, offsetSec) * 1000) / 1000)
  );
}
export function djBeatgridHalveCommand(deck: DeckId): string {
  return DJ + " beatgrid " + deck + " halve";
}
export function djBeatgridDoubleCommand(deck: DeckId): string {
  return DJ + " beatgrid " + deck + " double";
}
export function djBeatgridShiftCommand(deck: DeckId, deltaSec: number): string {
  return (
    DJ +
    " beatgrid " +
    deck +
    " shift " +
    String(Math.round(clamp(deltaSec, -1, 1) * 1000) / 1000)
  );
}
export function djAutomixCommand(on: boolean): string {
  return DJ + " automix " + onOff(on);
}
export function djAutomixNextCommand(): string {
  return DJ + " automix next";
}
export function djAutomixModeCommand(mode: AutomixMode): string {
  return DJ + " automix mode " + mode;
}
export function djAutomixCrossfadeCommand(seconds: number): string {
  return DJ + " automix crossfade " + num1(clamp(seconds, 0, 60));
}
export function djAutomixFadeCommand(seconds: number): string {
  return DJ + " automix fade " + num1(clamp(seconds, 0, 60));
}
/** Jingle spliced into automix every N songs; "" clears it. */
export function djAutomixJinglePathCommand(path: string): string {
  return path ? DJ + " automix jingle " + quoteArg(path) : DJ + " automix jingle off";
}
export function djAutomixJingleCommand(every: number): string {
  const n = Math.round(clamp(every, 0, 50));
  return DJ + " automix jingle-every " + String(n);
}
/** Queue a crate track; station tracks ride the track-file URL +
 * login token exactly like a deck load (the engine stores the
 * token per queue item for the preload and never reports it). */
export function djAutomixQueueAddCommand(track: CrateTrack, token?: string): string {
  const id = track.kind === "station" ? stationTrackId(track.source) : "";
  if (id) {
    let cmd = DJ + " autoqueue add " + quoteArg(trackFileUrl(id));
    if (token) cmd += " " + quoteArg(token);
    return cmd;
  }
  return DJ + " autoqueue add " + quoteArg(track.source);
}
export function djAutomixQueueRemoveCommand(index: number): string {
  return DJ + " autoqueue remove " + String(Math.max(0, Math.floor(index)));
}
export function djAutomixQueueClearCommand(): string {
  return DJ + " autoqueue clear";
}
const cartSlot = (slot: number): string => String(clamp(Math.floor(slot), 1, CART_COUNT));
/** The cart wall is the engine sampler (DJSAMPLER). */
export function djCartAssignCommand(slot: number, path: string): string {
  return DJ + " sampler load " + cartSlot(slot) + " " + quoteArg(path);
}
export function djCartPlayCommand(slot: number): string {
  return DJ + " sampler play " + cartSlot(slot);
}
export function djCartStopCommand(slot: number): string {
  return DJ + " sampler stop " + cartSlot(slot);
}
export function djCartClearCommand(slot: number): string {
  return DJ + " sampler clear " + cartSlot(slot);
}
export function djCartModeCommand(slot: number, mode: "oneshot" | "loop"): string {
  return DJ + " sampler mode " + cartSlot(slot) + " " + mode;
}
export function djCartGainCommand(slot: number, gain: number): string {
  return (
    DJ + " sampler gain " + cartSlot(slot) + " " + String(Math.round(clamp(gain, 0, 150)))
  );
}
export function djLimiterCommand(on: boolean, ceilingDb?: number): string {
  return (
    DJ +
    " limiter " +
    onOff(on) +
    (ceilingDb === undefined ? "" : " " + num1(clamp(ceilingDb, -12, 0)))
  );
}
export function djLimiterCeilingCommand(on: boolean, db: number): string {
  return djLimiterCommand(on, db);
}
export function djCompCommand(on: boolean, thresholdDb?: number, ratio?: number): string {
  let cmd = DJ + " comp " + onOff(on);
  if (thresholdDb !== undefined) cmd += " " + num1(clamp(thresholdDb, -60, 0));
  if (thresholdDb !== undefined && ratio !== undefined)
    cmd += " " + num1(clamp(ratio, 1, 20));
  return cmd;
}
export function djAgcCommand(on: boolean, targetDb?: number): string {
  return (
    DJ +
    " agc " +
    onOff(on) +
    (targetDb === undefined ? "" : " " + num1(clamp(targetDb, -24, -6)))
  );
}
export function djAgcTargetCommand(on: boolean, db: number): string {
  return djAgcCommand(on, db);
}
/** Record the stereo mix bus to a WAV (never overwrites). */
export function djRecordCommand(path: string | null): string {
  return path ? DJ + " record-mix " + quoteArg(path) : DJ + " record-mix off";
}
export function djHistoryClearCommand(): string {
  return DJ + " history clear";
}
/** Full set history (status carries only the last 20). */
export function djHistoryCommand(): string {
  return DJ + " history";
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

// --- additive DJSTATUS parsing helpers (all fields optional) -------
function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}
function optNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function firstNum(r: Record<string, unknown>, keys: string[]): number | null {
  for (const k of keys) {
    const v = optNum(r[k]);
    if (v !== null) return v;
  }
  return null;
}
function firstBool(r: Record<string, unknown>, keys: string[]): boolean {
  for (const k of keys) if (typeof r[k] === "boolean") return r[k] as boolean;
  return false;
}
function firstStr(r: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) if (typeof r[k] === "string" && r[k]) return r[k] as string;
  return "";
}
/** Meter from {peakDb,rmsDb}, {peak,rms} (linear 0..1 converted),
 * or a bare number (dB when <= 0, else linear). Nulls when absent. */
export function parseMeter(raw: unknown): MeterLevel {
  const toDb = (v: number, isDb: boolean): number =>
    isDb ? clamp(v, -90, 12) : v <= 0 ? -90 : clamp(20 * Math.log10(v), -90, 12);
  if (typeof raw === "number" && Number.isFinite(raw))
    return { peakDb: toDb(raw, raw <= 0), rmsDb: null };
  const r = obj(raw);
  if (!r) return emptyMeter();
  const peakDb = optNum(r.peakDb) ?? optNum(r.peakDB);
  const rmsDb = optNum(r.rmsDb) ?? optNum(r.rmsDB);
  const peak = optNum(r.peak);
  const rms = optNum(r.rms);
  return {
    peakDb:
      peakDb !== null
        ? clamp(peakDb, -90, 12)
        : peak !== null
          ? toDb(peak, peak <= 0)
          : null,
    rmsDb:
      rmsDb !== null ? clamp(rmsDb, -90, 12) : rms !== null ? toDb(rms, rms <= 0) : null,
  };
}
function prepSourceKey(raw: string): string {
  const id = stationTrackId(raw);
  return id ? "station:" + id : raw;
}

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
  deck.channel = typeof r.channel === "number" ? clampPercent(r.channel) : 100;
  if (Array.isArray(r.eqDb)) {
    deck.eq = {
      low: clampDb(num(r.eqDb[0])),
      mid: clampDb(num(r.eqDb[1])),
      high: clampDb(num(r.eqDb[2])),
    };
  }
  deck.filter = clampFilter(num(r.filter));
  // 1.4.0 additive deck fields (absent on older engines).
  deck.musicalKey = firstStr(r, ["key", "musicalKey"]);
  deck.camelot = firstStr(r, ["camelot"]).toUpperCase() || camelotForKey(deck.musicalKey);
  deck.keyConfidence = clamp(num(r.keyConfidence), 0, 1);
  deck.effectiveKey = firstStr(r, ["effectiveKey"]) || deck.musicalKey;
  deck.effectiveCamelot = firstStr(r, ["effectiveCamelot"]).toUpperCase() || deck.camelot;
  deck.keyLock = r.keyLock === true;
  deck.keyShift = Math.round(clamp(num(r.keyShift), -12, 12));
  deck.slip = r.slip === true;
  deck.reverse = r.reverse === true;
  deck.quantize = r.quantize === true;
  // Deck peak/rms are linear 0..1 on the deck object itself.
  deck.meter = parseMeter({ peak: r.peak, rms: r.rms });
  return deck;
}

/** Normalize an audiod DJ reply (`{ok:true, dj:{…}}`, or the dj
 * object itself). Null when it isn't one (no decks array) so
 * callers keep their current state. */
export function parseDjStatus(json: Record<string, unknown> | null): DjState | null {
  if (!json || typeof json !== "object") return null;
  const root =
    json.dj && typeof json.dj === "object" ? (json.dj as Record<string, unknown>) : json;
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
    typeof root.xfader === "number" ? clamp((root.xfader + 100) / 200, 0, 1) : 0.5;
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

  // --- 1.4.0 additive sections; each optional, each recorded in
  // `reported` so mergeDjState can keep prior state for sections
  // an older/partial status doesn't mention.
  const parseFxUnit = (
    raw: unknown,
  ): { type: string; assign: FxAssign; wet: number; division: FxDivision } | null => {
    const fx = obj(raw);
    if (!fx) return null;
    const assignRaw = firstStr(fx, ["assign"]).toLowerCase();
    const assign: FxAssign = assignRaw === "a" || assignRaw === "b" ? assignRaw : "both";
    const beatDiv = optNum(fx.beatDiv);
    const division: FxDivision =
      beatDiv === null || beatDiv <= 0
        ? "off"
        : beatDiv === 0.25
          ? "1/4"
          : beatDiv === 0.5
            ? "1/2"
            : beatDiv === 0.75
              ? "3/4"
              : beatDiv === 1
                ? "1"
                : beatDiv === 2
                  ? "2"
                  : beatDiv === 4
                    ? "4"
                    : "off";
    return {
      type: str(fx.type),
      assign,
      wet: typeof fx.wet === "number" ? clampPercent(fx.wet) : 50,
      division,
    };
  };
  const fxUnit = parseFxUnit(root.fx);
  if (fxUnit) {
    state.fxAssign = fxUnit.assign;
    state.fxDivision = fxUnit.division;
    state.reported.push("fx");
  }
  const fx2Unit = parseFxUnit(root.fx2);
  if (fx2Unit) {
    for (const name of FX_NAMES) state.fx2[name] = fx2Unit.type === name;
    state.fx2Amount = fx2Unit.wet;
    state.reported.push("fx2");
  }
  const mic = obj(root.mic);
  if (mic) {
    state.mic = {
      on: mic.on === true,
      level: typeof mic.level === "number" ? clamp(mic.level, 0, 150) : 100,
      talkover: mic.talkover === true,
      duck: typeof mic.duck === "number" ? clampPercent(mic.duck) : 60,
      ducking: clamp(num(mic.ducking), 0, 1),
      error: str(mic.error),
    };
    state.reported.push("mic");
  }
  const meters = obj(root.meters);
  if (meters) {
    const deckPeak = Array.isArray(meters.deckPeak) ? meters.deckPeak : [];
    const deckRms = Array.isArray(meters.deckRms) ? meters.deckRms : [];
    const master = parseMeter({
      peak: meters.masterPeak,
      rms: meters.masterRms,
    });
    state.meters = {
      a: parseMeter({ peak: deckPeak[0], rms: deckRms[0] }),
      b: parseMeter({ peak: deckPeak[1], rms: deckRms[1] }),
      master,
      mic: parseMeter({ peak: meters.micPeak }),
      // Broadcast posts this same post-dynamics mix bus.
      broadcast: master,
    };
    state.reported.push("meters");
  }
  if (state.meters.a.peakDb === null) state.meters.a = state.decks.a.meter;
  if (state.meters.b.peakDb === null) state.meters.b = state.decks.b.meter;
  if (state.meters.master.peakDb === null && typeof root.peak === "number") {
    state.meters.master = parseMeter({ peak: root.peak, rms: root.rms });
    state.meters.broadcast = state.meters.master;
  }
  if (state.meters.mic.peakDb === null && mic && typeof mic.peak === "number")
    state.meters.mic = parseMeter({ peak: mic.peak });

  const dynamics = obj(root.dynamics);
  if (dynamics) {
    const limiter = obj(dynamics.limiter);
    const comp = obj(dynamics.compressor);
    const agc = obj(dynamics.agc);
    state.masterChain = {
      limiter: limiter ? limiter.on === true : true,
      ceilingDb: clamp((limiter ? optNum(limiter.ceilingDb) : null) ?? -0.3, -12, 0),
      comp: comp ? comp.on === true : false,
      compThresholdDb: clamp((comp ? optNum(comp.thresholdDb) : null) ?? -18, -60, 0),
      compRatio: clamp((comp ? optNum(comp.ratio) : null) ?? 3, 1, 20),
      agc: agc ? agc.on === true : false,
      targetDb: clamp((agc ? optNum(agc.targetDb) : null) ?? -14, -24, -6),
      gainReductionDb: meters ? optNum(meters.gainReductionDb) : null,
    };
    state.reported.push("masterChain");
  }
  const automix = obj(root.automix);
  if (automix) {
    const queue: QueueItem[] = [];
    if (Array.isArray(automix.queue)) {
      for (const item of automix.queue) {
        const r = obj(item);
        if (!r) continue;
        const source = prepSourceKey(firstStr(r, ["path", "source", "url"]));
        if (!source) continue;
        const stationId = stationTrackId(source);
        queue.push({
          source,
          title: stationId
            ? "Station track " + stationId
            : (source.split("/").pop() || source).replace(/\.[a-z0-9]+$/i, ""),
          artist: "",
          jingle: r.jingle === true,
        });
      }
    }
    const modeRaw = firstStr(automix, ["mode"]);
    state.automix = {
      enabled: automix.on === true,
      mode: modeRaw === "fade" || modeRaw === "cut" ? modeRaw : "crossfade",
      crossfadeSec: clamp(optNum(automix.crossfadeSec) ?? 8, 0, 60),
      fadeSec: clamp(optNum(automix.fadeSec) ?? 4, 0, 60),
      jinglePath: str(automix.jinglePath),
      jingleEvery: Math.max(0, Math.round(num(automix.jingleEvery))),
      queue,
      state: str(automix.state),
      error: str(automix.error),
    };
    state.reported.push("automix");
  }
  const sampler = obj(root.sampler);
  if (sampler && Array.isArray(sampler.slots)) {
    sampler.slots.slice(0, CART_COUNT).forEach((item, i) => {
      const r = obj(item);
      if (!r) return;
      const source = r.loaded === true ? str(r.path) : "";
      state.carts[i] = {
        slot: i + 1,
        name: source ? (source.split("/").pop() || "").replace(/\.[a-z0-9]+$/i, "") : "",
        source,
        mode: r.loop === true ? "loop" : "oneshot",
        gain: typeof r.gain === "number" ? clamp(r.gain, 0, 150) : 100,
        playing: r.playing === true,
      };
    });
    state.reported.push("carts");
  }
  const record = obj(root.record);
  if (record) {
    state.record = {
      active: record.active === true,
      path: str(record.path),
      elapsedSec: Math.max(0, num(record.durationSec)),
    };
    state.reported.push("record");
  }
  if (Array.isArray(root.history)) {
    state.history = parseHistoryEntries(root.history);
    state.reported.push("history");
  }
  const pfl = obj(root.pfl);
  if (pfl) {
    const deckRaw = str(pfl.deck).toLowerCase();
    state.pflDeck = deckRaw === "a" || deckRaw === "b" ? deckRaw : null;
    state.decks.a.pfl = state.pflDeck === "a";
    state.decks.b.pfl = state.pflDeck === "b";
    state.reported.push("pfl");
  }
  return state;
}

/** History entries from DJSTATUS/DJHISTORY ({path,deck,startedAt,
 * bpm,key,camelot}); station URLs read back as "station:<id>". */
export function parseHistoryEntries(raw: unknown): HistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: HistoryEntry[] = [];
  for (const item of raw) {
    const r = obj(item);
    if (!r) continue;
    const path = str(r.path);
    if (!path) continue;
    const stationId = stationTrackId(path);
    const startedAt = optNum(r.startedAt);
    out.push({
      title: stationId
        ? "Station track " + stationId
        : (path.split("/").pop() || path).replace(/\.[a-z0-9]+$/i, ""),
      artist: "",
      deck: str(r.deck),
      at:
        startedAt && startedAt > 0
          ? new Date(startedAt * 1000).toLocaleTimeString([], {
              hour: "numeric",
              minute: "2-digit",
            })
          : "",
      bpm: Math.max(0, num(r.bpm)),
      musicalKey: str(r.key),
      camelot: str(r.camelot).toUpperCase(),
    });
  }
  return out;
}

/** Parse a `dj history` reply ({ok:true,history:[…]} — no decks,
 * so parseDjStatus rightly rejects it). Null on refusal. */
export function parseHistoryReply(code: number, out: string): HistoryEntry[] | null {
  let json: Record<string, unknown> | null = null;
  for (const line of out.trim().split("\n").reverse()) {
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
  if (!json || code !== 0 || json.ok !== true) return null;
  return parseHistoryEntries(json.history);
}

/** Adopt engine truth without losing crate metadata audiod can't
 * report: when a deck still holds the same track (same source),
 * keep the previous title/artist (and any BPM/key/loop the UI
 * knew). A different track takes the engine's fields as-is. */
export function mergeDjState(prev: DjState, next: DjState): DjState {
  const mergeDeck = (before: DeckState, after: DeckState): DeckState => {
    if (!after.loaded || !before.loaded || before.source !== after.source) return after;
    return {
      ...after,
      title: after.title || before.title,
      artist: after.artist || before.artist,
      bpm: after.bpm || before.bpm,
      bpmConfidence: after.bpm ? after.bpmConfidence : before.bpmConfidence,
      musicalKey: after.musicalKey || before.musicalKey,
      camelot: after.camelot || before.camelot,
      effectiveKey: after.effectiveKey || before.effectiveKey,
      effectiveCamelot: after.effectiveCamelot || before.effectiveCamelot,
      peaks: after.peaks.length > 0 ? after.peaks : before.peaks,
    };
  };
  const has = (section: string): boolean => next.reported.includes(section);
  const decks = {
    a: mergeDeck(prev.decks.a, next.decks.a),
    b: mergeDeck(prev.decks.b, next.decks.b),
  };
  if (next.reported.length === 0) {
    // Older engine status: don't let its silence undo 1.4.0
    // optimistic toggles the engine never reported on.
    for (const id of ["a", "b"] as DeckId[]) {
      decks[id] = {
        ...decks[id],
        keyLock: prev.decks[id].keyLock,
        keyShift: prev.decks[id].keyShift,
        slip: prev.decks[id].slip,
        reverse: prev.decks[id].reverse,
        quantize: prev.decks[id].quantize,
        pfl: prev.decks[id].pfl,
        camelot: decks[id].camelot || prev.decks[id].camelot,
      };
    }
  }
  // Remember deck-load analysis per source so the crate can show
  // BPM/key and sort/filter by it after a track has loaded once.
  const libraryPrep = { ...prev.libraryPrep };
  for (const id of ["a", "b"] as DeckId[]) {
    const deck = decks[id];
    if (deck.loaded && deck.source && (deck.bpm > 0 || deck.camelot)) {
      libraryPrep[deck.source] = {
        bpm: deck.bpm,
        musicalKey: deck.musicalKey,
        camelot: deck.camelot,
        prepared: true,
      };
    }
  }
  return {
    ...next,
    decks,
    fxAssign: has("fx") ? next.fxAssign : prev.fxAssign,
    fxDivision: has("fx") ? next.fxDivision : prev.fxDivision,
    fx2: has("fx2") ? next.fx2 : prev.fx2,
    fx2Amount: has("fx2") ? next.fx2Amount : prev.fx2Amount,
    mic: has("mic") ? next.mic : prev.mic,
    meters: has("meters") ? next.meters : prev.meters,
    masterChain: has("masterChain") ? next.masterChain : prev.masterChain,
    automix: has("automix") ? next.automix : prev.automix,
    carts: has("carts") ? next.carts : prev.carts,
    record: has("record") ? next.record : prev.record,
    history: has("history") ? next.history : prev.history,
    pflDeck: has("pfl") ? next.pflDeck : prev.pflDeck,
    libraryPrep,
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
