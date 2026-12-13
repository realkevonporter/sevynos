// SevynMusic Radio — Fabric console + player (2026-12-11).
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
// - The mixer decks play local /data/Music files through audiod
//   (one playback stream — the crossfader rides its volume);
//   broadcasting live uses the station live key + PUT ingest,
//   shown in the Mixer view.

import * as React from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { runCli, runCliAsync } from "./cli";
import { SevynAudio } from "./sevyn-audio";
import { typeStyle } from "./theme";
import type { ModeColors } from "./theme";
import {
  API_BASE,
  STATE_FILE,
  apiCommand,
  crossfadeGains,
  daypartLabel,
  emptyRadioState,
  formatBytes,
  isValidEmail,
  parseApiReply,
  parseNowPlaying,
  parseRadioState,
  parseStation,
  parseStats,
  playerUrl,
  quoteArg,
  serializeRadioState,
  stationHost,
  streamUrl,
} from "./radio-lib";
import type {
  ApiReply,
  ApiRequest,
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
  const [crossfade, setCrossfade] = React.useState(0.5);
  const [deckTrack, setDeckTrack] = React.useState("");
  const [localFiles, setLocalFiles] = React.useState<string[]>([]);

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

  const playDeck = async (name: string): Promise<void> => {
    setPlayError("");
    try {
      await SevynAudio.play("/data/Music/" + name);
      setDeckTrack(name);
      setPlaying(true);
    } catch (e) {
      setPlayError(e instanceof Error ? e.message : String(e));
    }
  };

  const moveCrossfade = (pos: number): void => {
    setCrossfade(pos);
    const gains = crossfadeGains(pos);
    void SevynAudio.setVolume(Math.round(Math.max(gains.a, gains.b) * 100)).catch(
      () => undefined,
    );
  };

  const signedIn = state.token !== "";
  const gains = crossfadeGains(crossfade);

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
    <Card palette={palette} title="Sign in to SevynMusic Radio">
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

  const deck = (label: string, gain: number) => (
    <View style={{ flex: 1, minWidth: 220, backgroundColor: "#100B1F", borderWidth: 1, borderColor: c.borderHairline, borderRadius: 16, padding: 18, marginRight: label === "Deck A" ? 14 : 0, marginBottom: 12 }}>
      <View style={{ width: 92, height: 92, borderRadius: 46, backgroundColor: "#08060F", borderWidth: 2, borderColor: "#2A2049", justifyContent: "center", alignItems: "center", alignSelf: "center" }}>
        <View style={{ width: 38, height: 38, borderRadius: 19, backgroundColor: label === "Deck A" ? PINK : TEAL }} />
      </View>
      <Text style={{ color: c.textPrimary, fontSize: 16, fontWeight: "bold", textAlign: "center", marginTop: 12 }}>{label}</Text>
      <Text style={{ color: c.textMuted, fontSize: 12, textAlign: "center", marginTop: 4 }}>Gain {Math.round(gain * 100)}%</Text>
      <View style={{ height: 8, borderRadius: 4, backgroundColor: c.elevated, marginTop: 12 }}>
        <View style={{ height: 8, borderRadius: 4, backgroundColor: label === "Deck A" ? PINK : TEAL, width: Math.round(gain * 100) + "%" }} />
      </View>
    </View>
  );

  const mixerView = (
    <View>
      <Card palette={palette} title="Live DJ Mixer">
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>{deck("Deck A", gains.a)}{deck("Deck B", gains.b)}</View>
        <Text style={{ color: c.textSecondary, fontSize: 12, marginTop: 6, marginBottom: 6 }}>Crossfader</Text>
        <View style={{ flexDirection: "row" }}>
          {[0, 0.25, 0.5, 0.75, 1].map((pos) => (
            <Pressable key={String(pos)} accessibilityLabel={"Crossfade " + Math.round(pos * 100) + "%"} onPress={() => moveCrossfade(pos)}
              style={{ flex: 1, height: 36, marginRight: pos < 1 ? 6 : 0, borderRadius: 9, justifyContent: "center", alignItems: "center", backgroundColor: crossfade === pos ? VIOLET : c.elevated, borderWidth: 1, borderColor: crossfade === pos ? VIOLET : c.border }}>
              <Text style={{ fontSize: 12, fontWeight: "bold", color: crossfade === pos ? "#FFFFFF" : c.textPrimary }}>{pos === 0 ? "A" : pos === 1 ? "B" : Math.round(pos * 100)}</Text>
            </Pressable>
          ))}
        </View>
        {deckTrack ? <Text style={{ color: c.textSecondary, fontSize: 13, marginTop: 12 }}>Playing: {deckTrack}</Text> : null}
        {playError ? <Text style={{ ...typeStyle("caption1"), color: RED, marginTop: 8 }}>{playError}</Text> : null}
      </Card>
      <Card palette={palette} title="Deck tracks (/data/Music)">
        {localFiles.length > 0 ? localFiles.slice(0, 20).map((n, i) => (
          <View key={n} style={{ flexDirection: "row", alignItems: "center" }}>
            <View style={{ flex: 1 }}>{trackRow(n, "Local file", "", i)}</View>
            <Pressable accessibilityLabel={"Play " + n} onPress={() => void playDeck(n)} style={{ backgroundColor: VIOLET, borderRadius: 9, paddingTop: 7, paddingBottom: 7, paddingLeft: 16, paddingRight: 16 }}>
              <Text style={{ fontSize: 12, color: "#FFFFFF", fontWeight: "bold" }}>Play</Text>
            </Pressable>
          </View>
        )) : <Text style={{ color: c.textSecondary, fontSize: 13 }}>No audio files in /data/Music — add some in Files or Music.</Text>}
      </Card>
      {station ? (
        <Card palette={palette} title="Go live">
          <Text style={{ color: c.textSecondary, fontSize: 13 }}>Broadcast live with your station key — live audio preempts AutoDJ and hands back automatically when you disconnect.</Text>
          <Row palette={palette} label="Ingest" value={"PUT " + API_BASE + "/live/" + station.slug} />
          <Row palette={palette} label="Live key" value={station.liveKey || "—"} accentValue />
          <Row palette={palette} label="On air" value={station.live ? "● LIVE now" : "AutoDJ"} accentValue={station.live} />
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
          SevynMusic Radio provides streaming software and hosting only and grants no music rights — you are responsible for owning or licensing everything you broadcast.
        </Text>
        <View style={{ flexDirection: "row" }}>
          <ActionButton palette={palette} label="Sign Out" onPress={() => { save(emptyRadioState()); setStation(null); setStats(null); }} />
        </View>
      </Card>
    </View>
  );

  const titles: Record<ViewName, { title: string; sub: string }> = {
    console: { title: station ? station.name : "SevynMusic Radio", sub: station ? (station.genre || "Internet radio") + " — broadcasting 24/7. No server to babysit, no panels to decode." : "Free premium internet radio" },
    mixer: { title: "Live DJ Mixer", sub: "Two decks, one crossfader — go live over AutoDJ." },
    schedule: { title: "AutoDJ Schedule", sub: "Playlists and dayparts run your station around the clock." },
    library: { title: "Library & Catalog", sub: "Your uploads plus the SevynMusic community catalog — creator-owned tracks you're cleared to play, with tips flowing back to the artists." },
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
            <Text style={{ color: c.textPrimary, fontSize: 16, fontWeight: "bold" }}>SevynMusic</Text>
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
            <Text style={{ color: "#FF8FA0", fontSize: 12, fontWeight: "bold", letterSpacing: 1 }}>{station && station.live ? "ON AIR · LIVE" : "ON AIR · AUTODJ"}</Text>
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
