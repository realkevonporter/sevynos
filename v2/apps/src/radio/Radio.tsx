// Sevyn Radio — Fabric console + player (2026-12-11).
//
// Same hosted backend as the web console (https://music.sevynos.org):
// accounts, one free station, AutoDJ playlists/dayparts, live DJ
// ingest, listener stats. API calls ride `sevyn net fetch` through
// cli.exec (Store/Maps precedent — no JS fetch in a Fabric app);
// command building + reply parsing live in radio-lib.ts.
//
// Honest limits (named in the UI, not hidden):
// - Track upload is web-console only for now: `sevyn net fetch
//   --data` carries percent-encoded text, not raw audio bytes, so
//   this app lists the library and points at the web uploader.
// - The Live DJ decks (1.1.0) drive the on-device DJ engine
//   (audiod) over `sevyn music dj …` (contract in radio-lib.ts):
//   twin decks, crossfader/EQ/filter/FX/dubplate pads. ON AIR
//   opens a PCM live session with the login token
//   (POST /api/live/start) and points audiod's chunk poster at it;
//   off air stops the poster and ends the session, handing back to
//   AutoDJ. Controls the engine can't do (SYNC/LOOP without BPM,
//   phaser/gate/crush FX) surface its honest refusal — nothing
//   pretends to play.
// - A Fabric Pressable carries no drag location (Music scrub-bar
//   precedent), so sliders are tap segments and crate assignment
//   is pick-up/drop: tap a track, tap a deck (or use →A / →B).

import * as React from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { runCli, runCliAsync } from "./cli";
import { SevynAudio } from "./sevyn-audio";
import { typeStyle } from "./theme";
import type { ModeColors } from "./theme";
import {
  API_BASE,
  FX_NAMES,
  LOOP_BEATS,
  STATE_FILE,
  apiCommand,
  crateTracks,
  crossfadeGains,
  daypartLabel,
  djBroadcastCommand,
  djBroadcastOffCommand,
  djChannelCommand,
  djCrossfaderCommand,
  djEqCommand,
  djFilterCommand,
  djFxAmountCommand,
  djFxCommand,
  djLoadCommand,
  djLoopCommand,
  djMasterCommand,
  djPadCommand,
  djPitchCommand,
  djSeekCommand,
  djStatusCommand,
  djStopCommand,
  djSyncCommand,
  djTransportCommand,
  effectiveBpm,
  emptyDjState,
  emptyRadioState,
  filledSegments,
  filterCrate,
  formatBytes,
  formatSigned,
  formatTime,
  isValidEmail,
  liveStartRequest,
  liveStopRequest,
  mergeDjState,
  parseApiReply,
  parseDjReply,
  parseLiveSession,
  parseNowPlaying,
  parseRadioState,
  parseStation,
  parseStats,
  playerUrl,
  quoteArg,
  segmentValue,
  serializeRadioState,
  stationHost,
  streamUrl,
} from "./radio-lib";
import type {
  ApiReply,
  ApiRequest,
  CrateFilter,
  CrateTrack,
  DeckId,
  DjState,
  EqBand,
  FxName,
  NowPlaying,
  RadioState,
  Station,
  Stats,
} from "./radio-lib";

type ViewName = "console" | "library" | "mixer" | "player" | "station" | "schedule" | "security";

const NAV: Array<{ section: string; items: Array<{ id: ViewName; label: string; badge?: string; glyph: string }> }> = [
  { section: "STATION CONSOLE", items: [
    { id: "console", label: "Overview", glyph: "▦" },
    { id: "mixer", label: "Live DJ Mixer", badge: "PRO", glyph: "🎚" },
    { id: "schedule", label: "AutoDJ Schedule", glyph: "▤" },
    { id: "library", label: "Library & Catalog", glyph: "◎" },
  ]},
  { section: "YOUR BUSINESS", items: [
    { id: "station", label: "Domain & Website", glyph: "🌐" },
    { id: "security", label: "Security", badge: "PROTECTED", glyph: "🛡" },
    { id: "player", label: "Listener Player", glyph: "▯" },
  ]},
];
// Approved mockup palette (sevynmusic-radio-mockup) — always dark violet.
const VIOLET = "#8B5CF6";
const PINK = "#E879C6";
const RED = "#FF5D73";
const GREEN = "#34E39A";
const AMBER = "#FFB648";
const TEAL = "#38E1D4";
const MOCKUP_COLORS = {
  background: "#0D0A18", appBody: "#0D0A18", surface: "#171126",
  elevated: "#221A3D", sunken: "#100B1F", hover: "#221A3D",
  border: "#342A58", borderHairline: "#2A2049",
  textPrimary: "#F4F1FF", textSecondary: "#A79FC0", textMuted: "#716A8F",
};

async function api(req: ApiRequest): Promise<ApiReply> {
  const { code, out } = await runCliAsync(apiCommand(req));
  if (code !== 0 && !out.includes("\n"))
    return { status: 0, json: null, error: "Could not reach music.sevynos.org" };
  return parseApiReply(out);
}

function loadState(): RadioState {
  try {
    const { code, out } = runCli("sevyn files cat " + quoteArg(STATE_FILE));
    if (code !== 0) return emptyRadioState();
    return parseRadioState(out);
  } catch {
    return emptyRadioState();
  }
}

function persistState(state: RadioState): void {
  try {
    runCli(
      "sevyn files write " +
        quoteArg(STATE_FILE) +
        " " +
        quoteArg(serializeRadioState(state)),
    );
  } catch (e) {
    Sevyn.log(
      "RADIO state write failed: " + (e instanceof Error ? e.message : String(e)),
    );
  }
}

interface Palette {
  colors: ModeColors;
  accent: string;
  onAccent: string;
}

function Card(props: {
  palette: Palette;
  title?: string;
  children?: React.ReactNode;
}): React.ReactElement {
  const c = props.palette.colors;
  return (
    <View
      style={{
        backgroundColor: c.surface,
        borderWidth: 1,
        borderColor: c.borderHairline,
        borderRadius: 18,
        padding: 16,
        marginBottom: 14,
      }}
    >
      {props.title ? (
        <Text
          style={{
            ...typeStyle("headline"),
            color: c.textPrimary,
            marginBottom: 10,
          }}
        >
          {props.title}
        </Text>
      ) : null}
      {props.children}
    </View>
  );
}

function Row(props: {
  palette: Palette;
  label: string;
  value: string;
  accentValue?: boolean;
}): React.ReactElement {
  const c = props.palette.colors;
  return (
    <View
      style={{
        flexDirection: "row",
        justifyContent: "space-between",
        paddingTop: 5,
        paddingBottom: 5,
      }}
    >
      <Text style={{ ...typeStyle("body"), color: c.textSecondary }}>{props.label}</Text>
      <Text
        style={{
          ...typeStyle("body"),
          color: props.accentValue ? props.palette.accent : c.textPrimary,
          fontWeight: "bold",
        }}
      >
        {props.value}
      </Text>
    </View>
  );
}

function ActionButton(props: {
  palette: Palette;
  label: string;
  onPress: () => void;
  primary?: boolean;
  disabled?: boolean;
}): React.ReactElement {
  const c = props.palette.colors;
  return (
    <Pressable
      accessibilityLabel={props.label}
      onPress={props.disabled ? undefined : props.onPress}
      style={{
        backgroundColor: props.primary ? props.palette.accent : c.elevated,
        borderWidth: 1,
        borderColor: props.primary ? props.palette.accent : c.border,
        borderRadius: 10,
        paddingTop: 9,
        paddingBottom: 9,
        paddingLeft: 16,
        paddingRight: 16,
        marginRight: 10,
        marginTop: 8,
        opacity: props.disabled ? 0.45 : 1,
      }}
    >
      <Text
        style={{
          ...typeStyle("body"),
          color: props.primary ? props.palette.onAccent : c.textPrimary,
          fontWeight: "bold",
        }}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

function Field(props: {
  palette: Palette;
  label: string;
  value: string;
  onChangeText: (v: string) => void;
  placeholder: string;
  secure?: boolean;
}): React.ReactElement {
  const c = props.palette.colors;
  const [shown, setShown] = React.useState(false);
  return (
    <View style={{ marginBottom: 12 }}>
      <Text
        style={{
          ...typeStyle("caption1"),
          color: c.textSecondary,
          marginBottom: 5,
        }}
      >
        {props.label}
      </Text>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          backgroundColor: c.sunken,
          borderWidth: 1,
          borderColor: c.border,
          borderRadius: 10,
          paddingLeft: 12,
          paddingRight: 4,
        }}
      >
        <TextInput
          value={props.value}
          onChangeText={props.onChangeText}
          placeholder={props.placeholder}
          placeholderTextColor={c.textMuted}
          accessibilityLabel={props.label}
          secureTextEntry={props.secure === true && !shown}
          autoCapitalize="none"
          autoCorrect={false}
          style={{
            flex: 1,
            height: 38,
            fontSize: 14,
            color: c.textPrimary,
          }}
        />
        {props.secure ? (
          <Pressable
            accessibilityLabel={(shown ? "Hide " : "Show ") + props.label}
            onPress={() => setShown(!shown)}
            style={{
              width: 52,
              height: 34,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ fontSize: 12, color: props.palette.accent }}>
              {shown ? "Hide" : "Show"}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

/** Tap-segment slider (Music scrub-bar precedent: a Fabric
 * Pressable carries no drag location, so a fader is a row of tap
 * targets). `isActive` paints the filled run — unipolar from the
 * left, or bipolar out from the center detent for EQ/filter/pitch. */
function SegmentSlider(props: {
  label: string;
  valueText: string;
  segments: number;
  color: string;
  isActive: (index: number) => boolean;
  isDetent?: (index: number) => boolean;
  onSegment: (index: number) => void;
  onLabelPress?: () => void;
  labelActive?: boolean;
}): React.ReactElement {
  const label = (
    <Text
      style={{
        fontSize: 11,
        fontWeight: "bold",
        letterSpacing: 1,
        color: props.labelActive ? RED : "#A79FC0",
      }}
    >
      {props.label}
    </Text>
  );
  return (
    <View style={{ marginTop: 10 }}>
      <View
        style={{
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        {props.onLabelPress ? (
          <Pressable
            accessibilityLabel={props.label + " kill toggle"}
            onPress={props.onLabelPress}
            style={{ paddingTop: 2, paddingBottom: 2, paddingRight: 10 }}
          >
            {label}
          </Pressable>
        ) : (
          label
        )}
        <Text style={{ fontSize: 11, color: "#F4F1FF", fontWeight: "bold" }}>
          {props.valueText}
        </Text>
      </View>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          height: 24,
          marginTop: 2,
        }}
      >
        {Array.from({ length: props.segments }, (_, i) => {
          const active = props.isActive(i);
          const detent = props.isDetent ? props.isDetent(i) : false;
          return (
            <Pressable
              key={i}
              accessibilityLabel={
                props.label + " " + Math.round(((i + 0.5) / props.segments) * 100) + "%"
              }
              onPress={() => props.onSegment(i)}
              style={{ flex: 1, height: 24, justifyContent: "center", paddingRight: 2 }}
            >
              <View
                style={{
                  height: detent ? 14 : active ? 10 : 6,
                  borderRadius: 3,
                  backgroundColor: active ? props.color : detent ? "#716A8F" : "#342A58",
                }}
              />
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function Radio(): React.ReactElement {
  // Mockup-locked dark-violet theme (Kevon 2026-12-12: app must look
  // exactly like the approved mockup) — NOT the OS light/dark mode.
  const palette: Palette = {
    colors: MOCKUP_COLORS as unknown as ModeColors,
    accent: VIOLET,
    onAccent: "#FFFFFF",
  };
  const c = palette.colors;

  const [view, setView] = React.useState<ViewName>("console");
  const [state, setState] = React.useState<RadioState>(() => loadState());
  const [station, setStation] = React.useState<Station | null>(null);
  const [nowPlaying, setNowPlaying] = React.useState<NowPlaying | null>(null);
  const [stats, setStats] = React.useState<Stats | null>(null);
  const [error, setError] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [email, setEmail] = React.useState(state.email);
  const [password, setPassword] = React.useState("");
  const [stationName, setStationName] = React.useState("");
  const [genre, setGenre] = React.useState("");
  const [playlistName, setPlaylistName] = React.useState("");
  const [listenSlug, setListenSlug] = React.useState(state.slug);
  const [playing, setPlaying] = React.useState(false);
  const [playError, setPlayError] = React.useState("");
  const [localFiles, setLocalFiles] = React.useState<string[]>([]);
  // Live DJ decks (1.1.0): engine state is the truth when it
  // answers; optimistic updates revert on a refusal (honest UI).
  const [dj, setDj] = React.useState<DjState>(() => emptyDjState());
  const [djError, setDjError] = React.useState("");
  const [djEngine, setDjEngine] = React.useState<"unknown" | "ok" | "missing">("unknown");
  const [carrying, setCarrying] = React.useState<CrateTrack | null>(null);
  // Deck currently downloading/decoding a track (load can take a
  // while over Wi-Fi; the deck says so instead of looking dead).
  const [djLoading, setDjLoading] = React.useState<DeckId | null>(null);
  const [crateFilter, setCrateFilter] = React.useState<CrateFilter>("all");
  const [crateQuery, setCrateQuery] = React.useState("");
  const [lastPad, setLastPad] = React.useState(0);
  const djRef = React.useRef(dj);
  djRef.current = dj;
  const djBusyRef = React.useRef(0);
  // Server live-session id while ON AIR (also recoverable from
  // audiod's broadcast.session after an app restart).
  const liveSessionRef = React.useRef("");

  const save = React.useCallback((next: RadioState) => {
    setState(next);
    persistState(next);
  }, []);

  const refresh = React.useCallback(
    async (token: string, slug: string) => {
      if (token) {
        const st = await api({ method: "GET", path: "/api/station", token });
        const parsed = parseStation(st.json);
        if (parsed) {
          setStation(parsed);
          slug = parsed.slug;
        } else if (st.status === 401) {
          save(emptyRadioState());
          setStation(null);
          setError("Session expired — sign in again.");
          return;
        }
        const ss = await api({ method: "GET", path: "/api/stats", token });
        setStats(parseStats(ss.json));
      }
      if (slug) {
        const np = await api({
          method: "GET",
          path: "/api/stations/" + slug + "/now-playing",
        });
        setNowPlaying(parseNowPlaying(np.json));
      }
    },
    [save],
  );

  React.useEffect(() => {
    void refresh(state.token, state.slug);
    const id = setInterval(() => {
      void refresh(state.token, state.slug);
    }, 15000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.token, state.slug]);

  const signIn = async (create: boolean): Promise<void> => {
    setError("");
    if (!isValidEmail(email)) {
      setError("Enter a valid email address.");
      return;
    }
    if (password.length < 8) {
      setError("Password needs 8+ characters.");
      return;
    }
    setBusy(true);
    try {
      if (create) {
        const su = await api({
          method: "POST",
          path: "/api/signup",
          json: { email: email.trim().toLowerCase(), password },
        });
        if (su.error && su.status !== 201 && su.status !== 409) {
          setError(su.error);
          return;
        }
        // 409 = account already exists (e.g. made on web) — fall
        // through to login with the same credentials.
      }
      const li = await api({
        method: "POST",
        path: "/api/login",
        json: { email: email.trim().toLowerCase(), password },
      });
      const token = li.json && typeof li.json.token === "string" ? li.json.token : "";
      if (!token) {
        setError(li.error || "Sign-in failed.");
        return;
      }
      save({ token, email: email.trim().toLowerCase(), slug: state.slug });
      setPassword("");
    } finally {
      setBusy(false);
    }
  };

  const createStation = async (): Promise<void> => {
    setError("");
    if (!stationName.trim()) {
      setError("Give your station a name.");
      return;
    }
    setBusy(true);
    try {
      const r = await api({
        method: "POST",
        path: "/api/station",
        token: state.token,
        json: { name: stationName.trim(), genre: genre.trim() },
      });
      const slug = r.json && typeof r.json.slug === "string" ? r.json.slug : "";
      if (!slug) {
        setError(r.error || "Could not create station.");
        return;
      }
      save({ ...state, slug });
      setListenSlug(slug);
      await refresh(state.token, slug);
    } finally {
      setBusy(false);
    }
  };

  const addPlaylist = async (): Promise<void> => {
    if (!playlistName.trim()) return;
    setBusy(true);
    try {
      const r = await api({
        method: "POST",
        path: "/api/playlists",
        token: state.token,
        json: { name: playlistName.trim(), daypartStart: 0, daypartEnd: 24, weight: 1 },
      });
      if (r.error) setError(r.error);
      else {
        setPlaylistName("");
        await refresh(state.token, state.slug);
      }
    } finally {
      setBusy(false);
    }
  };

  const togglePlay = async (slug: string): Promise<void> => {
    setPlayError("");
    try {
      if (playing) {
        await SevynAudio.stop();
        setPlaying(false);
      } else {
        await SevynAudio.play(streamUrl(slug));
        setPlaying(true);
      }
    } catch (e) {
      setPlaying(false);
      setPlayError(
        "Couldn't play the stream (" +
          (e instanceof Error ? e.message : String(e)) +
          "). Listen at " +
          playerUrl(slug),
      );
    }
  };

  const scanLocal = React.useCallback(() => {
    try {
      const { code, out } = runCli("sevyn files list " + quoteArg("/data/Music"));
      if (code !== 0) {
        setLocalFiles([]);
        return;
      }
      setLocalFiles(
        out
          .split("\n")
          .filter((l) => l.startsWith("f "))
          .map((l) => l.slice(2))
          .filter((n) => /\.(mp3|m4a|wav|flac|ogg|aac)$/i.test(n)),
      );
    } catch {
      setLocalFiles([]);
    }
  }, []);

  React.useEffect(() => {
    if (view === "mixer" || view === "library") scanLocal();
  }, [view, scanLocal]);

  // One `sevyn music dj …` command: apply the optimistic state,
  // adopt the engine's state on success, revert + surface the
  // refusal verbatim on failure. Nothing here pretends.
  const runDj = React.useCallback(
    async (cmd: string, optimistic?: (state: DjState) => DjState): Promise<boolean> => {
      const before = djRef.current;
      if (optimistic) {
        const next = optimistic(before);
        djRef.current = next;
        setDj(next);
      }
      djBusyRef.current += 1;
      try {
        const { code, out } = await runCliAsync(cmd);
        const reply = parseDjReply(code, out);
        if (reply.ok) {
          setDjEngine("ok");
          setDjError("");
          if (reply.state) {
            const merged = mergeDjState(djRef.current, reply.state);
            djRef.current = merged;
            setDj(merged);
          }
          return true;
        }
        djRef.current = before;
        setDj(before);
        setDjError(reply.error);
        if (reply.error.includes("isn't in this OS build")) setDjEngine("missing");
        return false;
      } catch (e) {
        djRef.current = before;
        setDj(before);
        setDjError(e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        djBusyRef.current = Math.max(0, djBusyRef.current - 1);
      }
    },
    [],
  );

  const patchDeck = (state: DjState, id: DeckId, patch: Partial<DjState["decks"][DeckId]>): DjState => ({
    ...state,
    decks: { ...state.decks, [id]: { ...state.decks[id], ...patch } },
  });

  // Engine truth poll while the mixer is open (positions, BPM,
  // ON AIR). Skipped mid-command so it never fights an optimistic
  // update; a missing engine is named once, not spammed.
  React.useEffect(() => {
    if (view !== "mixer") return;
    let alive = true;
    const poll = async (): Promise<void> => {
      if (djBusyRef.current > 0) return;
      try {
        const { code, out } = await runCliAsync(djStatusCommand());
        if (!alive) return;
        const reply = parseDjReply(code, out);
        if (reply.ok) {
          setDjEngine("ok");
          if (reply.state) {
            const merged = mergeDjState(djRef.current, reply.state);
            djRef.current = merged;
            setDj(merged);
            if (reply.state.broadcastError)
              setDjError("Broadcast: " + reply.state.broadcastError);
          }
        } else if (reply.error.includes("isn't in this OS build")) {
          setDjEngine("missing");
          setDjError((prev) => prev || reply.error);
        }
      } catch {
        // A refused exec is surfaced by the next explicit action.
      }
    };
    void poll();
    const id = setInterval(() => void poll(), 2500);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [view]);

  // Local position advance between engine polls (the vinyl orbit
  // and time readouts move; the next poll corrects to truth).
  const anyDeckPlaying = dj.decks.a.playing || dj.decks.b.playing;
  React.useEffect(() => {
    if (view !== "mixer" || !anyDeckPlaying) return;
    const id = setInterval(() => {
      setDj((state) => {
        const advance = (deck: DjState["decks"][DeckId]): DjState["decks"][DeckId] =>
          deck.playing
            ? {
                ...deck,
                positionSec:
                  deck.durationSec > 0
                    ? Math.min(deck.durationSec, deck.positionSec + 0.2)
                    : deck.positionSec + 0.2,
              }
            : deck;
        const next: DjState = {
          ...state,
          decks: { a: advance(state.decks.a), b: advance(state.decks.b) },
        };
        djRef.current = next;
        return next;
      });
    }, 200);
    return () => clearInterval(id);
  }, [view, anyDeckPlaying]);

  const loadTrack = (id: DeckId, track: CrateTrack): void => {
    setCarrying(null);
    if (track.kind === "station" && !state.token) {
      setDjError("Sign in first — station tracks load with your account token.");
      return;
    }
    setDjLoading(id);
    void runDj(djLoadCommand(id, track, state.token), (state) =>
      patchDeck(state, id, {
        loaded: true,
        title: track.title,
        artist: track.artist,
        source: track.source,
        playing: false,
        positionSec: 0,
        durationSec: 0,
        bpm: 0,
        musicalKey: "",
      }),
    ).finally(() => setDjLoading((cur) => (cur === id ? null : cur)));
  };

  const deckTransport = (id: DeckId, action: "play" | "pause" | "cue" | "eject"): void => {
    const deck = djRef.current.decks[id];
    if (action === "play" && !deck.loaded) {
      setDjError(
        "Deck " + id.toUpperCase() + " is empty — pick a track from the crate first.",
      );
      return;
    }
    if (action === "play" && playing) {
      // One audiod: deck playback takes over from the stream monitor.
      void SevynAudio.stop().catch(() => undefined);
      setPlaying(false);
    }
    void runDj(djTransportCommand(id, action), (state) =>
      action === "eject"
        ? patchDeck(state, id, {
            loaded: false, title: "", artist: "", source: "",
            playing: false, positionSec: 0, durationSec: 0, cueSec: 0, bpm: 0, musicalKey: "",
          })
        : patchDeck(state, id, {
            playing: action === "play",
            positionSec:
              action === "cue" ? state.decks[id].cueSec : state.decks[id].positionSec,
          }),
    );
  };

  // End the server live session (AutoDJ resumes). Best-effort:
  // the session also idles out server-side if this never lands.
  const endLiveSession = async (session: string): Promise<void> => {
    if (!session || !state.token) return;
    try {
      await api(liveStopRequest(state.token, session));
    } catch {
      // Named by the station still reading LIVE on next refresh.
    }
    if (liveSessionRef.current === session) liveSessionRef.current = "";
  };

  const toggleOnAir = (): void => {
    if (djRef.current.onAir) {
      // Off air: stop audiod's chunk poster, then end the server
      // session so AutoDJ resumes right away (not on idle timeout).
      const session = liveSessionRef.current || djRef.current.broadcastSession;
      void (async () => {
        await runDj(djBroadcastOffCommand(), (state) => ({ ...state, onAir: false }));
        await endLiveSession(session);
        void refresh(state.token, state.slug);
      })();
      return;
    }
    if (station !== null && station.live) {
      setDjError(
        "Station is already live from another source — stop that broadcast before going ON AIR from the decks.",
      );
      return;
    }
    if (!state.token || !station) {
      setDjError("ON AIR needs you signed in with a station — sign in and create the station first.");
      return;
    }
    void (async () => {
      // 1) Open the PCM live session with the login token.
      const started = await api(liveStartRequest(state.token));
      const session = parseLiveSession(started.json);
      if (!session) {
        setDjError(started.error || "Could not start the live session.");
        return;
      }
      liveSessionRef.current = session;
      // 2) Point audiod's chunk poster at it. If the engine
      // refuses, end the session again — never leave the station
      // live with no audio coming.
      const ok = await runDj(djBroadcastCommand(session, state.token), (state) => ({
        ...state,
        onAir: true,
        broadcastSession: session,
      }));
      if (!ok) await endLiveSession(session);
      void refresh(state.token, state.slug);
    })();
  };

  const firePad = (pad: number): void => {
    setLastPad(pad);
    void runDj(djPadCommand(pad)).then((ok) => {
      if (ok) setTimeout(() => setLastPad((cur) => (cur === pad ? 0 : cur)), 600);
      else setLastPad(0);
    });
  };

  const signedIn = state.token !== "";
  const gains = crossfadeGains(dj.crossfader);

  const tileColors = [VIOLET, TEAL, AMBER, PINK, GREEN, RED];
  const trackRow = (title: string, sub: string, right: string, i: number) => (
    <View key={title + i} style={{ flexDirection: "row", alignItems: "center", paddingTop: 7, paddingBottom: 7 }}>
      <View style={{ width: 38, height: 38, borderRadius: 10, backgroundColor: tileColors[i % tileColors.length], justifyContent: "center", alignItems: "center", marginRight: 12 }}>
        <Text style={{ color: "#0D0A18", fontWeight: "bold", fontSize: 15 }}>{(title.trim()[0] || "♪").toUpperCase()}</Text>
      </View>
      <View style={{ flex: 1 }}>
        <Text style={{ color: c.textPrimary, fontSize: 14, fontWeight: "bold" }}>{title}</Text>
        <Text style={{ color: c.textMuted, fontSize: 12 }}>{sub}</Text>
      </View>
      <Text style={{ color: c.textMuted, fontSize: 12 }}>{right}</Text>
    </View>
  );
  const statCard = (big: string, label: string, delta?: string) => (
    <View style={{ flex: 1, minWidth: 150, backgroundColor: c.surface, borderWidth: 1, borderColor: c.borderHairline, borderRadius: 16, padding: 16, marginRight: 12, marginBottom: 12 }}>
      <Text style={{ color: c.textPrimary, fontSize: 28, fontWeight: "bold" }}>{big}{delta ? <Text style={{ color: GREEN, fontSize: 12 }}>  {delta}</Text> : null}</Text>
      <Text style={{ color: c.textSecondary, fontSize: 12, marginTop: 4 }}>{label}</Text>
    </View>
  );
  const waveform = (
    <View style={{ flexDirection: "row", alignItems: "flex-end", height: 44, marginTop: 14 }}>
      {[10,16,12,22,18,30,24,36,28,20,34,42,30,24,38,26,18,32,40,28,22,36,30,20,26,16,24,14,20,12].map((h, i) => (
        <View key={i} style={{ width: 5, height: h, borderRadius: 3, marginRight: 4, backgroundColor: i < 12 ? PINK : VIOLET, opacity: i < 12 ? 1 : 0.75 }} />
      ))}
    </View>
  );

  const authCard = (
    <Card palette={palette} title="Sign in to Sevyn Radio">
      <Text style={{ ...typeStyle("body"), color: c.textSecondary, marginBottom: 14 }}>
        Free premium radio hosting — your station, AutoDJ, live DJ and stats, on music.sevynos.org.
      </Text>
      <Field palette={palette} label="Email" value={email} onChangeText={setEmail} placeholder="you@example.com" />
      <Field palette={palette} label="Password" value={password} onChangeText={setPassword} placeholder="8+ characters" secure />
      {error ? <Text style={{ ...typeStyle("body"), color: RED, marginBottom: 8 }}>{error}</Text> : null}
      <View style={{ flexDirection: "row" }}>
        <ActionButton palette={palette} label={busy ? "Working…" : "Sign In"} primary disabled={busy} onPress={() => void signIn(false)} />
        <ActionButton palette={palette} label="Create Account" disabled={busy} onPress={() => void signIn(true)} />
      </View>
    </Card>
  );

  const createStationCard = (
    <Card palette={palette} title="Start your station">
      <Text style={{ ...typeStyle("body"), color: c.textSecondary, marginBottom: 14 }}>
        One free station per account. Name it and you're on air — upload music, AutoDJ does the rest.
      </Text>
      <Field palette={palette} label="Station name" value={stationName} onChangeText={setStationName} placeholder="Sevyn Radio" />
      <Field palette={palette} label="Genre" value={genre} onChangeText={setGenre} placeholder="Dancehall, talk, gospel…" />
      {error ? <Text style={{ ...typeStyle("body"), color: RED, marginBottom: 8 }}>{error}</Text> : null}
      <View style={{ flexDirection: "row" }}>
        <ActionButton palette={palette} label={busy ? "Creating…" : "Create Station"} primary disabled={busy} onPress={() => void createStation()} />
      </View>
    </Card>
  );

  const consoleView = (
    <View>
      <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
        <View style={{ flex: 2, minWidth: 340, backgroundColor: "#1A142C", borderWidth: 1, borderColor: c.borderHairline, borderRadius: 18, padding: 22, marginRight: 14, marginBottom: 14 }}>
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <View style={{ width: 128, height: 128, borderRadius: 64, backgroundColor: "#08060F", borderWidth: 2, borderColor: "#2A2049", justifyContent: "center", alignItems: "center", marginRight: 22 }}>
              <View style={{ width: 52, height: 52, borderRadius: 26, backgroundColor: PINK, justifyContent: "center", alignItems: "center" }}>
                <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: "#0D0A18" }} />
              </View>
            </View>
            <View style={{ flex: 1 }}>
              <Text style={{ color: "#A78BFA", fontSize: 11, fontWeight: "bold", letterSpacing: 2 }}>{station && station.live ? "NOW PLAYING · LIVE" : "NOW PLAYING · AUTODJ"}</Text>
              <Text style={{ color: c.textPrimary, fontSize: 30, fontWeight: "bold", marginTop: 6 }}>
                {nowPlaying && nowPlaying.title ? nowPlaying.title : "AutoDJ"}
              </Text>
              <Text style={{ color: c.textSecondary, fontSize: 14, marginTop: 4 }}>{nowPlaying && nowPlaying.artist ? nowPlaying.artist : station ? station.name : ""}</Text>
              {waveform}
            </View>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", marginTop: 18 }}>
            <Pressable accessibilityLabel="Previous" style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: c.elevated, justifyContent: "center", alignItems: "center", marginRight: 12 }}>
              <Text style={{ color: c.textPrimary, fontSize: 16 }}>⏮</Text>
            </Pressable>
            <Pressable accessibilityLabel={playing ? "Stop" : "Listen"} onPress={() => station && void togglePlay(station.slug)} style={{ width: 58, height: 58, borderRadius: 29, backgroundColor: PINK, justifyContent: "center", alignItems: "center", marginRight: 12 }}>
              <Text style={{ color: "#FFFFFF", fontSize: 20, fontWeight: "bold" }}>{playing ? "❚❚" : "▶"}</Text>
            </Pressable>
            <Pressable accessibilityLabel="Next" style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: c.elevated, justifyContent: "center", alignItems: "center", marginRight: 16 }}>
              <Text style={{ color: c.textPrimary, fontSize: 16 }}>⏭</Text>
            </Pressable>
            <Text style={{ color: c.textMuted, fontSize: 12, flex: 1 }}>Monitor your stream — listeners hear this, everywhere, in sync.</Text>
          </View>
          {playError ? <Text style={{ ...typeStyle("caption1"), color: RED, marginTop: 10 }}>{playError}</Text> : null}
        </View>
        <View style={{ flex: 1, minWidth: 260, backgroundColor: c.surface, borderWidth: 1, borderColor: c.borderHairline, borderRadius: 18, padding: 18, marginBottom: 14 }}>
          <Text style={{ color: c.textPrimary, fontSize: 16, fontWeight: "bold" }}>Recently played</Text>
          <Text style={{ color: c.textMuted, fontSize: 12, marginBottom: 8 }}>AutoDJ history · requests jump the line</Text>
          {nowPlaying && nowPlaying.history.length > 0
            ? nowPlaying.history.slice(0, 5).map((h, i) => trackRow(h, station ? station.name : "", i === 0 ? "Last" : "", i))
            : <Text style={{ color: c.textSecondary, fontSize: 13 }}>Nothing played yet — upload music and AutoDJ starts.</Text>}
        </View>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
        {statCard(station ? String(station.listeners) : "0", "Listening right now")}
        {statCard(station ? String(station.peak) : "0", "Peak listeners")}
        {statCard(stats ? String(stats.sessions30d) : "0", "Sessions (30 days)")}
        {statCard(station ? formatBytes(station.storageUsed) : "0", "of 5 GB free storage")}
      </View>
      {stats && stats.topTracks.length > 0 ? (
        <Card palette={palette} title="Top tracks">
          {stats.topTracks.slice(0, 5).map((t, i) => trackRow(t.title, "Most played", t.plays + " plays", i))}
        </Card>
      ) : null}
    </View>
  );

  const scheduleView = (
    <View>
      <Card palette={palette} title="AutoDJ Schedule">
        {station && station.playlists.length > 0
          ? station.playlists.map((p, i) => trackRow(p.name, daypartLabel(p.daypartStart, p.daypartEnd), "weight " + p.weight, i))
          : <Text style={{ color: c.textSecondary, fontSize: 13 }}>No playlists yet — add one below.</Text>}
        <View style={{ marginTop: 12 }}>
          <Field palette={palette} label="New playlist" value={playlistName} onChangeText={setPlaylistName} placeholder="Morning Drive" />
          <View style={{ flexDirection: "row" }}>
            <ActionButton palette={palette} label="Add Playlist" primary disabled={busy || !playlistName.trim()} onPress={() => void addPlaylist()} />
          </View>
        </View>
      </Card>
    </View>
  );

  const libraryView = (
    <View>
      <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
        {statCard(station ? String(station.tracks.length) : "0", "Tracks in your library")}
        {statCard(station ? formatBytes(station.storageUsed) : "0", "of 5 GB free storage")}
        {statCard("Cleared", "Catalog tracks · rights included")}
        {statCard("128k", "MP3 stream · adaptive")}
      </View>
      <Card palette={palette}>
        <View style={{ flexDirection: "row", marginBottom: 8 }}>
          <Text style={{ flex: 2, color: c.textMuted, fontSize: 11, fontWeight: "bold", letterSpacing: 1 }}>TRACK</Text>
          <Text style={{ flex: 1, color: c.textMuted, fontSize: 11, fontWeight: "bold", letterSpacing: 1 }}>SIZE</Text>
          <Text style={{ color: c.textMuted, fontSize: 11, fontWeight: "bold", letterSpacing: 1 }}>RIGHTS</Text>
        </View>
        {station && station.tracks.length > 0
          ? station.tracks.map((t, i) => trackRow(t.title, t.artist || "Your upload", formatBytes(t.bytes) + " · Your upload", i))
          : <Text style={{ color: c.textSecondary, fontSize: 13 }}>No tracks yet.</Text>}
      </Card>
      <Card palette={palette} title="Import music">
        <Text style={{ color: c.textSecondary, fontSize: 13 }}>
          Uploads run through the web console for now — open {API_BASE}, sign in, pick your songs and they land in AutoDJ automatically. Import from AzuraCast is on the roadmap.
        </Text>
      </Card>
      <Card palette={palette} title="On this device (/data/Music)">
        {localFiles.length > 0
          ? localFiles.slice(0, 20).map((n, i) => trackRow(n, "Local file", "local", i))
          : <Text style={{ color: c.textSecondary, fontSize: 13 }}>No audio files in /data/Music.</Text>}
      </Card>
    </View>
  );

  // --- Live DJ decks (1.1.0) --------------------------------------
  const bipolar =
    (value: number, min: number, max: number, segments: number) =>
    (i: number): boolean => {
      const zero = Math.round(((0 - min) / (max - min)) * segments - 0.5);
      const at = Math.round(((value - min) / (max - min)) * segments - 0.5);
      return i >= Math.min(zero, at) && i <= Math.max(zero, at);
    };
  const unipolar =
    (value: number, min: number, max: number, segments: number) =>
    (i: number): boolean =>
      i < filledSegments(value, segments, min, max);

  const smallButton = (
    label: string,
    active: boolean,
    color: string,
    onPress: () => void,
    flexGrow?: boolean,
  ) => (
    <Pressable
      key={label}
      accessibilityLabel={label}
      onPress={onPress}
      style={{
        ...(flexGrow ? { flex: 1 } : {}),
        backgroundColor: active ? color : c.elevated,
        borderWidth: 1,
        borderColor: active ? color : c.border,
        borderRadius: 9,
        paddingTop: 8,
        paddingBottom: 8,
        paddingLeft: 12,
        paddingRight: 12,
        marginRight: 6,
        alignItems: "center",
      }}
    >
      <Text
        style={{
          fontSize: 12,
          fontWeight: "bold",
          color: active ? "#FFFFFF" : c.textPrimary,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );

  const deckView = (id: DeckId) => {
    const deck = dj.decks[id];
    const color = id === "a" ? PINK : TEAL;
    const gain = id === "a" ? gains.a : gains.b;
    const name = "Deck " + id.toUpperCase();
    // Vinyl orbit dot: 33⅓ rpm = 200°/s of track position. No
    // transform in the Fabric style surface — the dot is placed
    // by absolute left/top (stepped, like the rest of the app).
    const angle = ((deck.positionSec * 200) % 360) * (Math.PI / 180);
    const dotLeft = 94 + 78 * Math.cos(angle) - 6;
    const dotTop = 94 + 78 * Math.sin(angle) - 6;
    const bpm = effectiveBpm(deck);
    const eqSlider = (band: EqBand, label: string) => (
      <SegmentSlider
        label={label}
        valueText={deck.eq[band] <= -24 ? "KILL" : formatSigned(deck.eq[band], " dB", 0)}
        segments={15}
        color={color}
        isActive={bipolar(deck.eq[band], -24, 6, 15)}
        isDetent={(i) => i === 12}
        labelActive={deck.eq[band] <= -24}
        onLabelPress={() => {
          const next = deck.eq[band] <= -24 ? 0 : -24;
          void runDj(djEqCommand(id, { ...deck.eq, [band]: next }), (state) =>
            patchDeck(state, id, { eq: { ...state.decks[id].eq, [band]: next } }),
          );
        }}
        onSegment={(i) => {
          const next = Math.round(segmentValue(i, 15, -24, 6, 0));
          void runDj(djEqCommand(id, { ...deck.eq, [band]: next }), (state) =>
            patchDeck(state, id, { eq: { ...state.decks[id].eq, [band]: next } }),
          );
        }}
      />
    );
    return (
      <View
        style={{
          flex: 1,
          minWidth: 330,
          backgroundColor: "#100B1F",
          borderWidth: carrying ? 2 : 1,
          borderColor: carrying ? color : c.borderHairline,
          borderRadius: 18,
          padding: 18,
          marginRight: 14,
          marginBottom: 14,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Text style={{ color, fontSize: 13, fontWeight: "bold", letterSpacing: 2, flex: 1 }}>
            {name.toUpperCase()}
          </Text>
          <Text style={{ color: c.textMuted, fontSize: 11 }}>
            {djLoading === id
              ? "LOADING"
              : deck.loaded
                ? deck.source.startsWith("station:")
                  ? "STATION TRACK"
                  : "LOCAL FILE"
                : "EMPTY"}
            {"  ·  XF " + Math.round(gain * 100) + "%"}
          </Text>
        </View>
        <Pressable
          accessibilityLabel={
            carrying
              ? "Load " + carrying.title + " on " + name
              : deck.loaded
                ? (deck.playing ? "Pause " : "Play ") + name
                : name + " empty"
          }
          onPress={() => {
            if (carrying) loadTrack(id, carrying);
            else if (deck.loaded) deckTransport(id, deck.playing ? "pause" : "play");
            else
              setDjError(name + " is empty — pick a track from the crate below.");
          }}
          style={{ height: 204, marginTop: 8 }}
        >
          <View
            style={{
              position: "absolute",
              left: "50%",
              marginLeft: -94,
              top: 8,
              width: 188,
              height: 188,
              borderRadius: 94,
              backgroundColor: "#08060F",
              borderWidth: 2,
              borderColor: deck.playing ? color : "#2A2049",
            }}
          >
            {[160, 132, 104].map((size) => (
              <View
                key={size}
                style={{
                  position: "absolute",
                  left: (188 - size) / 2 - 2,
                  top: (188 - size) / 2 - 2,
                  width: size,
                  height: size,
                  borderRadius: size / 2,
                  borderWidth: 1,
                  borderColor: "#1C1533",
                }}
              />
            ))}
            <View
              style={{
                position: "absolute",
                left: 54,
                top: 54,
                width: 76,
                height: 76,
                borderRadius: 38,
                backgroundColor: deck.loaded ? color : "#241647",
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text style={{ color: "#0D0A18", fontSize: 20, fontWeight: "bold" }}>
                {deck.loaded ? (deck.title.trim()[0] || "♪").toUpperCase() : "—"}
              </Text>
            </View>
            <View
              style={{
                position: "absolute",
                left: 88,
                top: 88,
                width: 12,
                height: 12,
                borderRadius: 6,
                backgroundColor: "#F4F1FF",
              }}
            />
            {deck.loaded ? (
              <View
                style={{
                  position: "absolute",
                  left: dotLeft,
                  top: dotTop,
                  width: 12,
                  height: 12,
                  borderRadius: 6,
                  backgroundColor: "#FFFFFF",
                }}
              />
            ) : null}
          </View>
          {/* Tonearm, stepped (no transform on this surface). */}
          <View
            style={{
              position: "absolute",
              right: 10,
              top: 2,
              width: 26,
              height: 26,
              borderRadius: 13,
              backgroundColor: c.elevated,
              borderWidth: 1,
              borderColor: c.border,
            }}
          />
          {[0, 1, 2].map((step) => (
            <View
              key={step}
              style={{
                position: "absolute",
                right: 26 + step * 16,
                top: 24 + step * 20,
                width: 22,
                height: 5,
                borderRadius: 3,
                backgroundColor: deck.playing ? "#A79FC0" : "#342A58",
              }}
            />
          ))}
        </Pressable>
        {carrying ? (
          <Text style={{ color, fontSize: 12, fontWeight: "bold", textAlign: "center" }}>
            Tap the platter to load “{carrying.title}”
          </Text>
        ) : null}
        <Text
          style={{
            color: c.textPrimary,
            fontSize: 17,
            fontWeight: "bold",
            textAlign: "center",
            marginTop: 6,
          }}
        >
          {djLoading === id
            ? "Loading track…"
            : deck.loaded
              ? deck.title || "Station track"
              : "No track loaded"}
        </Text>
        <Text style={{ color: c.textMuted, fontSize: 12, textAlign: "center", marginTop: 2 }}>
          {djLoading === id
            ? "Downloading and decoding — a big track can take a bit"
            : deck.loaded
              ? deck.artist || "Unknown artist"
              : "Pick from the crate below"}
        </Text>
        <View
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            marginTop: 10,
          }}
        >
          <Text style={{ color: c.textSecondary, fontSize: 12 }}>
            {formatTime(deck.positionSec)} / {formatTime(deck.durationSec)}
          </Text>
          <Text style={{ color: c.textSecondary, fontSize: 12 }}>
            {bpm > 0 ? bpm.toFixed(1) + " BPM" : "— BPM"}
            {deck.musicalKey ? "  ·  " + deck.musicalKey : ""}
            {"  ·  " + formatSigned(deck.pitch, "%", 1)}
          </Text>
        </View>
        <SegmentSlider
          label="POSITION"
          valueText={
            deck.durationSec > 0
              ? Math.round((deck.positionSec / deck.durationSec) * 100) + "%"
              : "—"
          }
          segments={24}
          color={color}
          isActive={unipolar(deck.positionSec, 0, Math.max(1, deck.durationSec), 24)}
          onSegment={(i) => {
            if (!deck.loaded) {
              setDjError(name + " is empty — load a track before seeking.");
              return;
            }
            if (deck.durationSec <= 0) {
              setDjError("Track length unknown yet — seek unlocks when the engine reports it.");
              return;
            }
            const target = segmentValue(i, 24, 0, deck.durationSec);
            void runDj(djSeekCommand(id, target), (state) =>
              patchDeck(state, id, { positionSec: target }),
            );
          }}
        />
        <View style={{ flexDirection: "row", marginTop: 14 }}>
          {smallButton("CUE", false, color, () => deckTransport(id, "cue"), true)}
          <Pressable
            accessibilityLabel={(deck.playing ? "Pause " : "Play ") + name}
            onPress={() => deckTransport(id, deck.playing ? "pause" : "play")}
            style={{
              flex: 2,
              backgroundColor: color,
              borderRadius: 10,
              paddingTop: 10,
              paddingBottom: 10,
              marginRight: 6,
              alignItems: "center",
            }}
          >
            <Text style={{ color: "#FFFFFF", fontSize: 14, fontWeight: "bold" }}>
              {deck.playing ? "❚❚ PAUSE" : "▶ PLAY"}
            </Text>
          </Pressable>
          {smallButton("SYNC", false, color, () => {
            void runDj(djSyncCommand(id));
          }, true)}
          {smallButton("EJECT", false, color, () => deckTransport(id, "eject"), true)}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", marginTop: 12 }}>
          <Text
            style={{
              color: "#A79FC0",
              fontSize: 11,
              fontWeight: "bold",
              letterSpacing: 1,
              marginRight: 8,
            }}
          >
            LOOP
          </Text>
          {smallButton("OFF", deck.loop === 0, color, () => {
            void runDj(djLoopCommand(id, 0), (state) => patchDeck(state, id, { loop: 0 }));
          })}
          {LOOP_BEATS.map((beats) =>
            smallButton(String(beats), deck.loop === beats, color, () => {
              void runDj(djLoopCommand(id, beats), (state) =>
                patchDeck(state, id, { loop: beats }),
              );
            }),
          )}
        </View>
        <SegmentSlider
          label="PITCH"
          valueText={formatSigned(deck.pitch, "%", 1)}
          segments={17}
          color={color}
          isActive={bipolar(deck.pitch, -8, 8, 17)}
          isDetent={(i) => i === 8}
          onSegment={(i) => {
            const next = Math.round(segmentValue(i, 17, -8, 8, 0) * 10) / 10;
            void runDj(djPitchCommand(id, next), (state) =>
              patchDeck(state, id, { pitch: next }),
            );
          }}
        />
        <SegmentSlider
          label="CHANNEL"
          valueText={Math.round(deck.channel) + "%"}
          segments={20}
          color={color}
          isActive={unipolar(deck.channel, 0, 100, 20)}
          onSegment={(i) => {
            const next = Math.round(segmentValue(i, 20, 0, 100));
            void runDj(djChannelCommand(id, next), (state) =>
              patchDeck(state, id, { channel: next }),
            );
          }}
        />
        {eqSlider("high", "EQ HIGH")}
        {eqSlider("mid", "EQ MID")}
        {eqSlider("low", "EQ LOW")}
        <SegmentSlider
          label="FILTER"
          valueText={
            deck.filter === 0
              ? "OFF"
              : deck.filter < 0
                ? "LP " + Math.abs(deck.filter)
                : "HP " + deck.filter
          }
          segments={21}
          color={color}
          isActive={bipolar(deck.filter, -100, 100, 21)}
          isDetent={(i) => i === 10}
          onSegment={(i) => {
            const next = Math.round(segmentValue(i, 21, -100, 100, 0));
            void runDj(djFilterCommand(id, next), (state) =>
              patchDeck(state, id, { filter: next }),
            );
          }}
        />
      </View>
    );
  };

  const onAirNow = dj.onAir || (station !== null && station.live);
  const centerView = (
    <View
      style={{
        flex: 1,
        minWidth: 300,
        backgroundColor: c.surface,
        borderWidth: 1,
        borderColor: onAirNow ? RED : c.borderHairline,
        borderRadius: 18,
        padding: 18,
        marginRight: 14,
        marginBottom: 14,
      }}
    >
      <Pressable
        accessibilityLabel={onAirNow ? "Go off air" : "Go on air"}
        onPress={toggleOnAir}
        style={{
          backgroundColor: onAirNow ? RED : "#2A1018",
          borderWidth: 1,
          borderColor: RED,
          borderRadius: 14,
          paddingTop: 14,
          paddingBottom: 14,
          alignItems: "center",
        }}
      >
        <Text style={{ color: "#FFFFFF", fontSize: 17, fontWeight: "bold", letterSpacing: 2 }}>
          {onAirNow ? "● ON AIR — LIVE" : "○ GO ON AIR"}
        </Text>
        <Text style={{ color: onAirNow ? "#FFE3E8" : "#FF8FA0", fontSize: 11, marginTop: 3 }}>
          {onAirNow
            ? "Listeners hear the decks — tap to hand back to AutoDJ"
            : station
              ? "Broadcast the decks live on " + station.name
              : "Create your station to broadcast"}
        </Text>
      </Pressable>
      <Text
        style={{
          color: djEngine === "ok" ? GREEN : djEngine === "missing" ? AMBER : c.textMuted,
          fontSize: 11,
          textAlign: "center",
          marginTop: 8,
        }}
      >
        {djEngine === "ok"
          ? "DJ engine connected · sevyn music dj"
          : djEngine === "missing"
            ? "DJ engine not in this OS build — controls will say so"
            : "Checking DJ engine…"}
      </Text>
      <SegmentSlider
        label="CROSSFADER"
        valueText={
          dj.crossfader === 0.5
            ? "CENTER"
            : dj.crossfader < 0.5
              ? "A " + Math.round(gains.a * 100) + "%"
              : "B " + Math.round(gains.b * 100) + "%"
        }
        segments={21}
        color={VIOLET}
        isActive={bipolar(dj.crossfader * 2 - 1, -1, 1, 21)}
        isDetent={(i) => i === 10}
        onSegment={(i) => {
          const next = segmentValue(i, 21, 0, 1, 0.5);
          void runDj(djCrossfaderCommand(next), (state) => ({
            ...state,
            crossfader: next,
          }));
        }}
      />
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        <Text style={{ color: PINK, fontSize: 11, fontWeight: "bold" }}>
          A · {Math.round(gains.a * 100)}%
        </Text>
        <Text style={{ color: TEAL, fontSize: 11, fontWeight: "bold" }}>
          B · {Math.round(gains.b * 100)}%
        </Text>
      </View>
      <SegmentSlider
        label="MASTER"
        valueText={Math.round(dj.master) + "%"}
        segments={20}
        color={AMBER}
        isActive={unipolar(dj.master, 0, 100, 20)}
        onSegment={(i) => {
          const next = Math.round(segmentValue(i, 20, 0, 100));
          void runDj(djMasterCommand(next), (state) => ({ ...state, master: next }));
        }}
      />
      <Text
        style={{
          color: "#A79FC0",
          fontSize: 11,
          fontWeight: "bold",
          letterSpacing: 1,
          marginTop: 16,
          marginBottom: 8,
        }}
      >
        FX
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
        {FX_NAMES.map((name: FxName) => (
          <Pressable
            key={name}
            accessibilityLabel={"FX " + name + (dj.fx[name] ? " off" : " on")}
            onPress={() => {
              const next = !djRef.current.fx[name];
              void runDj(djFxCommand(name, next, djRef.current.fxAmount), (state) => ({
                ...state,
                fx: { ...state.fx, [name]: next },
              }));
            }}
            style={{
              width: "31%",
              backgroundColor: dj.fx[name] ? VIOLET : c.elevated,
              borderWidth: 1,
              borderColor: dj.fx[name] ? VIOLET : c.border,
              borderRadius: 10,
              paddingTop: 10,
              paddingBottom: 10,
              marginRight: 6,
              marginBottom: 6,
              alignItems: "center",
            }}
          >
            <Text
              style={{
                fontSize: 12,
                fontWeight: "bold",
                color: dj.fx[name] ? "#FFFFFF" : c.textPrimary,
              }}
            >
              {name.toUpperCase()}
            </Text>
          </Pressable>
        ))}
      </View>
      <SegmentSlider
        label="FX AMOUNT"
        valueText={Math.round(dj.fxAmount) + "%"}
        segments={20}
        color={VIOLET}
        isActive={unipolar(dj.fxAmount, 0, 100, 20)}
        onSegment={(i) => {
          const next = Math.round(segmentValue(i, 20, 0, 100));
          void runDj(djFxAmountCommand(next), (state) => ({ ...state, fxAmount: next }));
        }}
      />
      <Text
        style={{
          color: "#A79FC0",
          fontSize: 11,
          fontWeight: "bold",
          letterSpacing: 1,
          marginTop: 16,
          marginBottom: 8,
        }}
      >
        DUBPLATE PADS
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
        {dj.padNames.map((padName, i) => (
          <Pressable
            key={padName + i}
            accessibilityLabel={"Dubplate pad " + (i + 1) + " " + padName}
            onPress={() => firePad(i + 1)}
            style={{
              width: "23%",
              backgroundColor: lastPad === i + 1 ? AMBER : "#221A3D",
              borderWidth: 1,
              borderColor: lastPad === i + 1 ? AMBER : c.border,
              borderRadius: 10,
              paddingTop: 10,
              paddingBottom: 10,
              marginRight: 6,
              marginBottom: 6,
              alignItems: "center",
            }}
          >
            <Text
              style={{
                fontSize: 11,
                fontWeight: "bold",
                color: lastPad === i + 1 ? "#0D0A18" : c.textPrimary,
              }}
            >
              {padName}
            </Text>
            <Text style={{ fontSize: 9, color: lastPad === i + 1 ? "#0D0A18" : c.textMuted }}>
              PAD {i + 1}
            </Text>
          </Pressable>
        ))}
      </View>
      <Pressable
        accessibilityLabel="Stop both decks"
        onPress={() => {
          const session = liveSessionRef.current || djRef.current.broadcastSession;
          void runDj(djStopCommand(), (state) => ({
            ...state,
            onAir: false,
            decks: {
              a: { ...state.decks.a, playing: false },
              b: { ...state.decks.b, playing: false },
            },
          })).then(() => endLiveSession(session));
        }}
        style={{
          borderWidth: 1,
          borderColor: c.border,
          borderRadius: 10,
          paddingTop: 9,
          paddingBottom: 9,
          marginTop: 10,
          alignItems: "center",
        }}
      >
        <Text style={{ color: c.textSecondary, fontSize: 12, fontWeight: "bold" }}>
          ■ STOP BOTH DECKS
        </Text>
      </Pressable>
    </View>
  );

  const crate = crateTracks(station ? station.tracks : [], localFiles);
  const crateShown = filterCrate(crate, crateFilter, crateQuery);
  const crateView = (
    <Card palette={palette} title="Crate">
      <Text style={{ color: c.textSecondary, fontSize: 12, marginBottom: 10 }}>
        Station library + local /data/Music. Tap a track to pick it up, then tap a
        deck platter to drop it — or load straight with →A / →B.
      </Text>
      <Field
        palette={palette}
        label="Search crate"
        value={crateQuery}
        onChangeText={setCrateQuery}
        placeholder="Title or artist"
      />
      <View style={{ flexDirection: "row", marginBottom: 6 }}>
        {smallButton("All · " + crate.length, crateFilter === "all", VIOLET, () =>
          setCrateFilter("all"),
        )}
        {smallButton(
          "Station · " + crate.filter((t) => t.kind === "station").length,
          crateFilter === "station",
          VIOLET,
          () => setCrateFilter("station"),
        )}
        {smallButton(
          "Local · " + crate.filter((t) => t.kind === "local").length,
          crateFilter === "local",
          VIOLET,
          () => setCrateFilter("local"),
        )}
        {smallButton("Rescan local", false, VIOLET, scanLocal)}
      </View>
      {carrying ? (
        <View
          style={{
            backgroundColor: "#241647",
            borderWidth: 1,
            borderColor: VIOLET,
            borderRadius: 10,
            padding: 10,
            marginBottom: 8,
          }}
        >
          <Text style={{ color: c.textPrimary, fontSize: 13, fontWeight: "bold" }}>
            Carrying “{carrying.title}” — tap Deck A or Deck B platter to drop it,
            or tap the track again to put it back.
          </Text>
        </View>
      ) : null}
      {crateShown.length > 0 ? (
        crateShown.slice(0, 30).map((track, i) => {
          const isCarrying = carrying !== null && carrying.source === track.source;
          const onDeck =
            dj.decks.a.source === track.source
              ? "A"
              : dj.decks.b.source === track.source
                ? "B"
                : "";
          return (
            <View
              key={track.source}
              style={{
                flexDirection: "row",
                alignItems: "center",
                backgroundColor: isCarrying ? "#241647" : "transparent",
                borderRadius: 10,
                paddingLeft: 6,
                paddingRight: 6,
              }}
            >
              <Pressable
                accessibilityLabel={
                  (isCarrying ? "Put back " : "Pick up ") + track.title
                }
                onPress={() => setCarrying(isCarrying ? null : track)}
                style={{ flex: 1 }}
              >
                {trackRow(
                  track.title,
                  (track.artist || "Unknown artist") +
                    " · " +
                    (track.kind === "station" ? "Station" : "Local") +
                    (onDeck ? " · on Deck " + onDeck : ""),
                  track.kind === "station" ? formatBytes(track.bytes) : "local",
                  i,
                )}
              </Pressable>
              {smallButton("→A", false, PINK, () => loadTrack("a", track))}
              {smallButton("→B", false, TEAL, () => loadTrack("b", track))}
            </View>
          );
        })
      ) : (
        <Text style={{ color: c.textSecondary, fontSize: 13 }}>
          {crate.length === 0
            ? "Crate is empty — upload tracks in the web console (" +
              API_BASE +
              ") or add audio files to /data/Music."
            : "No tracks match this filter/search."}
        </Text>
      )}
      {crateShown.length > 30 ? (
        <Text style={{ color: c.textMuted, fontSize: 12, marginTop: 6 }}>
          Showing 30 of {crateShown.length} — search to narrow the crate.
        </Text>
      ) : null}
    </Card>
  );

  const mixerView = (
    <View>
      {djError ? (
        <View
          style={{
            backgroundColor: "#2A1018",
            borderWidth: 1,
            borderColor: "#5C2432",
            borderRadius: 12,
            padding: 12,
            marginBottom: 14,
          }}
        >
          <Text style={{ color: "#FF8FA0", fontSize: 13, fontWeight: "bold" }}>
            {djError}
          </Text>
        </View>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
        {deckView("a")}
        {centerView}
        {deckView("b")}
      </View>
      {crateView}
      {station ? (
        <Card palette={palette} title="Go live">
          <Text style={{ color: c.textSecondary, fontSize: 13 }}>
            ON AIR broadcasts the master mix to your station — live audio preempts
            AutoDJ and hands back automatically when you go off air. External DJ
            software can use the same ingest:
          </Text>
          <Row palette={palette} label="Ingest" value={"PUT " + API_BASE + "/live/" + station.slug} />
          <Row palette={palette} label="Live key" value={station.liveKey || "—"} accentValue />
          <Row
            palette={palette}
            label="On air"
            value={onAirNow ? "● LIVE now" : "AutoDJ"}
            accentValue={onAirNow}
          />
        </Card>
      ) : null}
    </View>
  );

  const playerView = (
    <View>
      <View style={{ backgroundColor: "#1A142C", borderWidth: 1, borderColor: c.borderHairline, borderRadius: 18, padding: 24, marginBottom: 14, alignItems: "center" }}>
        <View style={{ width: 140, height: 140, borderRadius: 70, backgroundColor: "#08060F", borderWidth: 2, borderColor: "#2A2049", justifyContent: "center", alignItems: "center" }}>
          <View style={{ width: 56, height: 56, borderRadius: 28, backgroundColor: PINK }} />
        </View>
        <Text style={{ color: c.textPrimary, fontSize: 24, fontWeight: "bold", marginTop: 16 }}>
          {nowPlaying && listenSlug === state.slug && nowPlaying.title ? nowPlaying.title : "Listener Player"}
        </Text>
        <Text style={{ color: c.textSecondary, fontSize: 13, marginTop: 4 }}>
          {nowPlaying && listenSlug === state.slug ? nowPlaying.station + " · " + nowPlaying.listeners + " listening" : "Enter a station slug to listen"}
        </Text>
        {waveform}
        <Pressable accessibilityLabel={playing ? "Stop" : "Play Stream"} onPress={() => listenSlug.trim() && void togglePlay(listenSlug.trim())}
          style={{ width: 62, height: 62, borderRadius: 31, backgroundColor: PINK, justifyContent: "center", alignItems: "center", marginTop: 16 }}>
          <Text style={{ color: "#FFFFFF", fontSize: 22, fontWeight: "bold" }}>{playing ? "❚❚" : "▶"}</Text>
        </Pressable>
        {playError ? <Text style={{ ...typeStyle("caption1"), color: RED, marginTop: 10 }}>{playError}</Text> : null}
      </View>
      <Card palette={palette}>
        <Field palette={palette} label="Station slug" value={listenSlug} onChangeText={setListenSlug} placeholder="sevyn-radio" />
        {listenSlug.trim() ? <Text style={{ color: c.textMuted, fontSize: 12 }}>Share: {playerUrl(listenSlug.trim())} · Stream: {streamUrl(listenSlug.trim())}</Text> : null}
      </Card>
    </View>
  );

  const stationView = (
    <View>
      <Card palette={palette} title="Domain & Website">
        {station ? (
          <View>
            <Row palette={palette} label="Station address" value={stationHost(station.slug)} accentValue />
            <Row palette={palette} label="Player page" value={playerUrl(station.slug)} />
            <Row palette={palette} label="Stream URL" value={streamUrl(station.slug)} />
            <Text style={{ color: c.textMuted, fontSize: 12, marginTop: 8 }}>Custom domain registration is coming — your station is already reachable at the addresses above with automatic SSL.</Text>
          </View>
        ) : <Text style={{ color: c.textSecondary, fontSize: 13 }}>Create your station first.</Text>}
      </Card>
    </View>
  );

  const securityView = (
    <View>
      <Card palette={palette} title="Security">
        <Row palette={palette} label="SSL" value="Automatic (Let's Encrypt)" accentValue />
        <Row palette={palette} label="Firewall" value="Managed — 80/443 only" accentValue />
        <Row palette={palette} label="Ports" value="No open stream ports to manage" />
        <Row palette={palette} label="Live ingest" value="Station key required" />
        <Row palette={palette} label="Account" value={state.email || "—"} />
        <Text style={{ color: c.textMuted, fontSize: 12, marginTop: 8 }}>
          Sevyn Radio provides streaming software and hosting only and grants no music rights — you are responsible for owning or licensing everything you broadcast.
        </Text>
        <View style={{ flexDirection: "row" }}>
          <ActionButton palette={palette} label="Sign Out" onPress={() => { save(emptyRadioState()); setStation(null); setStats(null); }} />
        </View>
      </Card>
    </View>
  );

  const titles: Record<ViewName, { title: string; sub: string }> = {
    console: { title: station ? station.name : "Sevyn Radio", sub: station ? (station.genre || "Internet radio") + " — broadcasting 24/7. No server to babysit, no panels to decode." : "Free premium internet radio" },
    mixer: { title: "Live DJ Mixer", sub: "Twin vinyl decks, crossfader, EQ, filter, FX and dubplates — go ON AIR over AutoDJ." },
    schedule: { title: "AutoDJ Schedule", sub: "Playlists and dayparts run your station around the clock." },
    library: { title: "Library & Catalog", sub: "Your uploads plus the Sevyn Radio community catalog — creator-owned tracks you're cleared to play, with tips flowing back to the artists." },
    station: { title: "Domain & Website", sub: "Your station address, player page and stream — SSL automatic." },
    security: { title: "Security", sub: "Firewall, ports and ingest protection, managed for you." },
    player: { title: "Listener Player", sub: "What your listeners hear, everywhere, in sync." },
  };

  return (
    <View style={{ flex: 1, flexDirection: "row", backgroundColor: "#0D0A18" }}>
      <View style={{ width: 216, backgroundColor: "#08060F", borderRightWidth: 1, borderRightColor: "#1C1533", padding: 16 }}>
        <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 22 }}>
          <View style={{ width: 38, height: 38, borderRadius: 11, backgroundColor: PINK, justifyContent: "center", alignItems: "center", marginRight: 10 }}>
            <Text style={{ color: "#FFFFFF", fontSize: 16, fontWeight: "bold" }}>📻</Text>
          </View>
          <View>
            <Text style={{ color: c.textPrimary, fontSize: 16, fontWeight: "bold" }}>Sevyn</Text>
            <Text style={{ color: c.textMuted, fontSize: 10, letterSpacing: 3 }}>RADIO</Text>
          </View>
        </View>
        {NAV.map((group) => (
          <View key={group.section} style={{ marginBottom: 16 }}>
            <Text style={{ color: c.textMuted, fontSize: 10, fontWeight: "bold", letterSpacing: 2, marginBottom: 8 }}>{group.section}</Text>
            {group.items.map((item) => (
              <Pressable key={item.id} accessibilityLabel={item.label} onPress={() => setView(item.id)}
                style={{ flexDirection: "row", alignItems: "center", paddingTop: 9, paddingBottom: 9, paddingLeft: 12, paddingRight: 10, borderRadius: 11, marginBottom: 4, backgroundColor: view === item.id ? "#241647" : "transparent", borderWidth: 1, borderColor: view === item.id ? "#342A58" : "transparent" }}>
                <Text style={{ color: view === item.id ? "#FFFFFF" : c.textSecondary, fontSize: 13, marginRight: 9 }}>{item.glyph}</Text>
                <Text style={{ flex: 1, color: view === item.id ? "#FFFFFF" : c.textSecondary, fontSize: 13, fontWeight: view === item.id ? "bold" : "normal" }}>{item.label}</Text>
                {item.badge ? (
                  <View style={{ backgroundColor: item.badge === "PRO" ? "#123B2A" : "#123B2A", borderRadius: 999, paddingLeft: 7, paddingRight: 7, paddingTop: 2, paddingBottom: 2 }}>
                    <Text style={{ color: GREEN, fontSize: 9, fontWeight: "bold" }}>{item.badge}</Text>
                  </View>
                ) : null}
              </Pressable>
            ))}
          </View>
        ))}
        <View style={{ flex: 1 }} />
        <View style={{ backgroundColor: "#171126", borderWidth: 1, borderColor: "#2A2049", borderRadius: 14, padding: 14 }}>
          <Text style={{ color: c.textPrimary, fontSize: 13, fontWeight: "bold" }}>Growth plan</Text>
          <Text style={{ color: c.textSecondary, fontSize: 11, marginTop: 5 }}>Started free. Caps lift as your audience grows — never a surprise bill.</Text>
          <View style={{ height: 6, borderRadius: 3, backgroundColor: c.elevated, marginTop: 10 }}>
            <View style={{ height: 6, borderRadius: 3, backgroundColor: PINK, width: "35%" }} />
          </View>
          <Text style={{ color: c.textMuted, fontSize: 10, marginTop: 7 }}>Free tier · 50 listeners · 3,000 listener-hours</Text>
        </View>
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 24, paddingBottom: 28 }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", marginBottom: 18 }}>
          {station ? (
            <View style={{ flexDirection: "row", alignItems: "center", backgroundColor: "#1A142C", borderWidth: 1, borderColor: VIOLET, borderRadius: 13, paddingTop: 8, paddingBottom: 8, paddingLeft: 10, paddingRight: 14, marginRight: 10, marginBottom: 8 }}>
              <View style={{ width: 34, height: 34, borderRadius: 9, backgroundColor: PINK, justifyContent: "center", alignItems: "center", marginRight: 10 }}>
                <Text style={{ color: "#0D0A18", fontWeight: "bold" }}>{(station.name.trim()[0] || "R").toUpperCase()}</Text>
              </View>
              <View>
                <Text style={{ color: c.textPrimary, fontSize: 13, fontWeight: "bold" }}>{station.name}</Text>
                <Text style={{ color: c.textMuted, fontSize: 11 }}>{station.listeners} listening</Text>
              </View>
              <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: GREEN, marginLeft: 12 }} />
            </View>
          ) : null}
          <View style={{ flexDirection: "row", alignItems: "center", backgroundColor: "#100B1F", borderWidth: 1, borderColor: "#2A2049", borderRadius: 13, paddingTop: 8, paddingBottom: 8, paddingLeft: 12, paddingRight: 14, marginRight: 10, marginBottom: 8 }}>
            <Text style={{ color: c.textSecondary, fontSize: 15, marginRight: 8 }}>＋</Text>
            <View>
              <Text style={{ color: c.textPrimary, fontSize: 13, fontWeight: "bold" }}>New station</Text>
              <Text style={{ color: c.textMuted, fontSize: 11 }}>Live in minutes</Text>
            </View>
          </View>
          <View style={{ flex: 1 }} />
          <View style={{ flexDirection: "row", alignItems: "center", borderWidth: 1, borderColor: "#5C2432", backgroundColor: "#2A1018", borderRadius: 999, paddingTop: 8, paddingBottom: 8, paddingLeft: 14, paddingRight: 14, marginRight: 10, marginBottom: 8 }}>
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: RED, marginRight: 8 }} />
            <Text style={{ color: "#FF8FA0", fontSize: 12, fontWeight: "bold", letterSpacing: 1 }}>{(station && station.live) || dj.onAir ? "ON AIR · LIVE" : "ON AIR · AUTODJ"}</Text>
          </View>
          <Pressable accessibilityLabel="Go Live" onPress={() => setView("mixer")} style={{ backgroundColor: RED, borderRadius: 999, paddingTop: 10, paddingBottom: 10, paddingLeft: 18, paddingRight: 18, marginBottom: 8 }}>
            <Text style={{ color: "#FFFFFF", fontSize: 13, fontWeight: "bold" }}>● Go Live</Text>
          </Pressable>
        </View>
        <Text style={{ color: c.textPrimary, fontSize: 34, fontWeight: "bold" }}>{titles[view].title}</Text>
        <Text style={{ color: c.textSecondary, fontSize: 13, marginTop: 6, marginBottom: 20 }}>{titles[view].sub}</Text>
        {!signedIn ? authCard
          : !station && view !== "player" ? createStationCard
          : view === "console" ? consoleView
          : view === "library" ? libraryView
          : view === "mixer" ? mixerView
          : view === "schedule" ? scheduleView
          : view === "player" ? playerView
          : view === "security" ? securityView
          : stationView}
        {signedIn && station && error ? <Text style={{ color: RED, fontSize: 13 }}>{error}</Text> : null}
      </ScrollView>
    </View>
  );
}
