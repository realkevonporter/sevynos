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
import { resolveAccent, typeStyle, useTheme } from "./theme";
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

type ViewName = "console" | "library" | "mixer" | "player" | "station";

const VIEWS: Array<{ id: ViewName; label: string }> = [
  { id: "console", label: "Console" },
  { id: "library", label: "Library" },
  { id: "mixer", label: "Live DJ Mixer" },
  { id: "player", label: "Player" },
  { id: "station", label: "Domain & Security" },
];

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
        borderRadius: 14,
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
  const theme = useTheme();
  const resolved = resolveAccent(theme.accent, theme.mode);
  const palette: Palette = {
    colors: theme.colors,
    accent: resolved.fill,
    onAccent: resolved.onFill,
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
          json: { email: email.trim(), password },
        });
        if (su.error && su.status !== 201) {
          setError(su.error);
          return;
        }
      }
      const li = await api({
        method: "POST",
        path: "/api/login",
        json: { email: email.trim(), password },
      });
      const token = li.json && typeof li.json.token === "string" ? li.json.token : "";
      if (!token) {
        setError(li.error || "Sign-in failed.");
        return;
      }
      save({ token, email: email.trim(), slug: state.slug });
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
        "Stream playback isn't available in the app yet (" +
          (e instanceof Error ? e.message : String(e)) +
          "). Listen at " +
          playerUrl(slug),
      );
    }
  };

  const scanLocal = React.useCallback(() => {
    try {
      const { code, out } = runCli("sevyn files list '/data/Music'");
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

  const authCard = (
    <Card palette={palette} title="Sign in to SevynMusic Radio">
      <Text style={{ ...typeStyle("body"), color: c.textSecondary, marginBottom: 14 }}>
        Free premium radio hosting — your station, AutoDJ, live DJ and stats, on
        music.sevynos.org.
      </Text>
      <Field
        palette={palette}
        label="Email"
        value={email}
        onChangeText={setEmail}
        placeholder="you@example.com"
      />
      <Field
        palette={palette}
        label="Password"
        value={password}
        onChangeText={setPassword}
        placeholder="8+ characters"
        secure
      />
      {error ? (
        <Text style={{ ...typeStyle("body"), color: "#F87171", marginBottom: 8 }}>
          {error}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row" }}>
        <ActionButton
          palette={palette}
          label={busy ? "Working…" : "Sign In"}
          primary
          disabled={busy}
          onPress={() => void signIn(false)}
        />
        <ActionButton
          palette={palette}
          label="Create Account"
          disabled={busy}
          onPress={() => void signIn(true)}
        />
      </View>
    </Card>
  );

  const createStationCard = (
    <Card palette={palette} title="Start your station">
      <Text style={{ ...typeStyle("body"), color: c.textSecondary, marginBottom: 14 }}>
        One free station per account. Name it and you're on air — upload music, AutoDJ
        does the rest.
      </Text>
      <Field
        palette={palette}
        label="Station name"
        value={stationName}
        onChangeText={setStationName}
        placeholder="Sevyn Radio"
      />
      <Field
        palette={palette}
        label="Genre"
        value={genre}
        onChangeText={setGenre}
        placeholder="Dancehall, talk, gospel…"
      />
      {error ? (
        <Text style={{ ...typeStyle("body"), color: "#F87171", marginBottom: 8 }}>
          {error}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row" }}>
        <ActionButton
          palette={palette}
          label={busy ? "Creating…" : "Create Station"}
          primary
          disabled={busy}
          onPress={() => void createStation()}
        />
      </View>
    </Card>
  );

  const consoleView = (
    <View>
      {station ? (
        <Card palette={palette} title={station.name}>
          <Row
            palette={palette}
            label="Status"
            value={station.live ? "● LIVE" : "AutoDJ on air"}
            accentValue={station.live}
          />
          <Row
            palette={palette}
            label="Now playing"
            value={
              nowPlaying && nowPlaying.title
                ? (nowPlaying.artist ? nowPlaying.artist + " – " : "") + nowPlaying.title
                : "—"
            }
          />
          <Row
            palette={palette}
            label="Listeners now"
            value={String(station.listeners)}
          />
          <Row palette={palette} label="Peak listeners" value={String(station.peak)} />
          <Row palette={palette} label="Genre" value={station.genre || "—"} />
          <Row palette={palette} label="Stream" value={streamUrl(station.slug)} />
          <View style={{ flexDirection: "row" }}>
            <ActionButton
              palette={palette}
              label="Refresh"
              onPress={() => void refresh(state.token, state.slug)}
            />
            <ActionButton
              palette={palette}
              label={playing ? "Stop Listening" : "Listen"}
              primary
              onPress={() => void togglePlay(station.slug)}
            />
          </View>
          {playError ? (
            <Text style={{ ...typeStyle("caption1"), color: "#F87171", marginTop: 8 }}>
              {playError}
            </Text>
          ) : null}
        </Card>
      ) : null}
      {stats ? (
        <Card palette={palette} title="Listener stats">
          <Row
            palette={palette}
            label="Sessions (30 days)"
            value={String(stats.sessions30d)}
          />
          <Row palette={palette} label="Peak" value={String(stats.peak)} />
          {stats.topTracks.slice(0, 5).map((t) => (
            <Row
              key={t.title}
              palette={palette}
              label={t.title}
              value={t.plays + " plays"}
            />
          ))}
        </Card>
      ) : null}
      {station ? (
        <Card palette={palette} title="AutoDJ schedule">
          {station.playlists.map((p) => (
            <Row
              key={String(p.id)}
              palette={palette}
              label={p.name}
              value={daypartLabel(p.daypartStart, p.daypartEnd) + " · weight " + p.weight}
            />
          ))}
          <View style={{ marginTop: 10 }}>
            <Field
              palette={palette}
              label="New playlist"
              value={playlistName}
              onChangeText={setPlaylistName}
              placeholder="Morning Drive"
            />
            <View style={{ flexDirection: "row" }}>
              <ActionButton
                palette={palette}
                label="Add Playlist"
                disabled={busy || !playlistName.trim()}
                onPress={() => void addPlaylist()}
              />
            </View>
          </View>
        </Card>
      ) : null}
      {nowPlaying && nowPlaying.history.length > 0 ? (
        <Card palette={palette} title="Recently played">
          {nowPlaying.history.slice(0, 8).map((h, i) => (
            <Text
              key={h + i}
              style={{
                ...typeStyle("body"),
                color: c.textSecondary,
                paddingTop: 3,
                paddingBottom: 3,
              }}
            >
              {h}
            </Text>
          ))}
        </Card>
      ) : null}
    </View>
  );

  const libraryView = (
    <View>
      <Card palette={palette} title="Station library">
        {station && station.tracks.length > 0 ? (
          station.tracks.map((t) => (
            <Row
              key={String(t.id)}
              palette={palette}
              label={(t.artist ? t.artist + " – " : "") + t.title}
              value={formatBytes(t.bytes)}
            />
          ))
        ) : (
          <Text style={{ ...typeStyle("body"), color: c.textSecondary }}>
            No tracks yet.
          </Text>
        )}
        {station ? (
          <Row
            palette={palette}
            label="Storage used"
            value={formatBytes(station.storageUsed) + " of 5 GB"}
          />
        ) : null}
      </Card>
      <Card palette={palette} title="Upload music">
        <Text style={{ ...typeStyle("body"), color: c.textSecondary }}>
          Uploads run through the web console for now — open {API_BASE} , sign in, pick
          your songs and they land in AutoDJ automatically. In-app upload arrives with the
          binary upload path.
        </Text>
      </Card>
      <Card palette={palette} title="On this device (/data/Music)">
        {localFiles.length > 0 ? (
          localFiles
            .slice(0, 20)
            .map((n) => <Row key={n} palette={palette} label={n} value="local" />)
        ) : (
          <Text style={{ ...typeStyle("body"), color: c.textSecondary }}>
            No audio files in /data/Music.
          </Text>
        )}
      </Card>
    </View>
  );

  const deck = (label: string, gain: number): React.ReactElement => (
    <View
      style={{
        flex: 1,
        backgroundColor: c.sunken,
        borderWidth: 1,
        borderColor: c.borderHairline,
        borderRadius: 12,
        padding: 14,
        marginRight: label === "Deck A" ? 12 : 0,
      }}
    >
      <Text style={{ ...typeStyle("headline"), color: c.textPrimary }}>{label}</Text>
      <Text style={{ ...typeStyle("caption1"), color: c.textMuted, marginTop: 4 }}>
        Gain {Math.round(gain * 100)}%
      </Text>
      <View
        style={{
          height: 8,
          borderRadius: 4,
          backgroundColor: c.elevated,
          marginTop: 10,
        }}
      >
        <View
          style={{
            height: 8,
            borderRadius: 4,
            backgroundColor: palette.accent,
            width: Math.round(gain * 100) + "%",
          }}
        />
      </View>
    </View>
  );

  const mixerView = (
    <View>
      <Card palette={palette} title="Live DJ mixer">
        <View style={{ flexDirection: "row" }}>
          {deck("Deck A", gains.a)}
          {deck("Deck B", gains.b)}
        </View>
        <Text
          style={{
            ...typeStyle("caption1"),
            color: c.textSecondary,
            marginTop: 14,
            marginBottom: 6,
          }}
        >
          Crossfader
        </Text>
        <View style={{ flexDirection: "row" }}>
          {[0, 0.25, 0.5, 0.75, 1].map((pos) => (
            <Pressable
              key={String(pos)}
              accessibilityLabel={"Crossfade " + Math.round(pos * 100) + "%"}
              onPress={() => moveCrossfade(pos)}
              style={{
                flex: 1,
                height: 34,
                marginRight: pos < 1 ? 6 : 0,
                borderRadius: 8,
                justifyContent: "center",
                alignItems: "center",
                backgroundColor: crossfade === pos ? palette.accent : c.elevated,
                borderWidth: 1,
                borderColor: crossfade === pos ? palette.accent : c.border,
              }}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: "bold",
                  color: crossfade === pos ? palette.onAccent : c.textPrimary,
                }}
              >
                {pos === 0 ? "A" : pos === 1 ? "B" : Math.round(pos * 100)}
              </Text>
            </Pressable>
          ))}
        </View>
        {deckTrack ? (
          <Text style={{ ...typeStyle("body"), color: c.textSecondary, marginTop: 12 }}>
            Playing: {deckTrack}
          </Text>
        ) : null}
        {playError ? (
          <Text style={{ ...typeStyle("caption1"), color: "#F87171", marginTop: 8 }}>
            {playError}
          </Text>
        ) : null}
      </Card>
      <Card palette={palette} title="Deck tracks (/data/Music)">
        {localFiles.length > 0 ? (
          localFiles.slice(0, 20).map((n) => (
            <View
              key={n}
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
                paddingTop: 4,
                paddingBottom: 4,
              }}
            >
              <Text style={{ ...typeStyle("body"), color: c.textPrimary }}>{n}</Text>
              <Pressable
                accessibilityLabel={"Play " + n}
                onPress={() => void playDeck(n)}
                style={{
                  backgroundColor: c.elevated,
                  borderWidth: 1,
                  borderColor: c.border,
                  borderRadius: 8,
                  paddingTop: 5,
                  paddingBottom: 5,
                  paddingLeft: 12,
                  paddingRight: 12,
                }}
              >
                <Text style={{ fontSize: 12, color: palette.accent, fontWeight: "bold" }}>
                  Play
                </Text>
              </Pressable>
            </View>
          ))
        ) : (
          <Text style={{ ...typeStyle("body"), color: c.textSecondary }}>
            No audio files in /data/Music — add some in Files or Music.
          </Text>
        )}
      </Card>
      {station ? (
        <Card palette={palette} title="Go live">
          <Text style={{ ...typeStyle("body"), color: c.textSecondary }}>
            Broadcast live with your station key — live audio preempts AutoDJ and hands
            back automatically when you disconnect.
          </Text>
          <Row
            palette={palette}
            label="Ingest"
            value={"PUT " + API_BASE + "/live/" + station.slug}
          />
          <Row
            palette={palette}
            label="Live key"
            value={station.liveKey || "—"}
            accentValue
          />
          <Row
            palette={palette}
            label="On air"
            value={station.live ? "● LIVE now" : "AutoDJ"}
            accentValue={station.live}
          />
        </Card>
      ) : null}
    </View>
  );

  const playerView = (
    <View>
      <Card palette={palette} title="Listener player">
        <Field
          palette={palette}
          label="Station slug"
          value={listenSlug}
          onChangeText={setListenSlug}
          placeholder="sevyn-radio"
        />
        {nowPlaying && listenSlug === state.slug ? (
          <View>
            <Row palette={palette} label="Station" value={nowPlaying.station} />
            <Row
              palette={palette}
              label="Now playing"
              value={
                nowPlaying.title
                  ? (nowPlaying.artist ? nowPlaying.artist + " – " : "") +
                    nowPlaying.title
                  : "—"
              }
            />
            <Row
              palette={palette}
              label="Listeners"
              value={String(nowPlaying.listeners)}
            />
          </View>
        ) : null}
        <View style={{ flexDirection: "row" }}>
          <ActionButton
            palette={palette}
            label={playing ? "Stop" : "Play Stream"}
            primary
            disabled={!listenSlug.trim()}
            onPress={() => void togglePlay(listenSlug.trim())}
          />
        </View>
        {playError ? (
          <Text style={{ ...typeStyle("caption1"), color: "#F87171", marginTop: 8 }}>
            {playError}
          </Text>
        ) : null}
        {listenSlug.trim() ? (
          <Text style={{ ...typeStyle("caption1"), color: c.textMuted, marginTop: 10 }}>
            Share: {playerUrl(listenSlug.trim())} · Stream: {streamUrl(listenSlug.trim())}
          </Text>
        ) : null}
      </Card>
    </View>
  );

  const stationView = (
    <View>
      <Card palette={palette} title="Domain">
        {station ? (
          <View>
            <Row
              palette={palette}
              label="Station address"
              value={stationHost(station.slug)}
              accentValue
            />
            <Row palette={palette} label="Player page" value={playerUrl(station.slug)} />
            <Row palette={palette} label="Stream URL" value={streamUrl(station.slug)} />
            <Text style={{ ...typeStyle("caption1"), color: c.textMuted, marginTop: 8 }}>
              Custom domain registration is coming — your station is already reachable at
              the addresses above with automatic SSL.
            </Text>
          </View>
        ) : (
          <Text style={{ ...typeStyle("body"), color: c.textSecondary }}>
            Create your station first.
          </Text>
        )}
      </Card>
      <Card palette={palette} title="Security">
        <Row
          palette={palette}
          label="SSL"
          value="Automatic (Let's Encrypt)"
          accentValue
        />
        <Row
          palette={palette}
          label="Firewall"
          value="Managed — 80/443 only"
          accentValue
        />
        <Row palette={palette} label="Ports" value="No open stream ports to manage" />
        <Row palette={palette} label="Live ingest" value="Station key required" />
        <Row palette={palette} label="Account" value={state.email || "—"} />
        <Text style={{ ...typeStyle("caption1"), color: c.textMuted, marginTop: 8 }}>
          SevynMusic Radio provides streaming software and hosting only and grants no
          music rights — you are responsible for owning or licensing everything you
          broadcast.
        </Text>
        <View style={{ flexDirection: "row" }}>
          <ActionButton
            palette={palette}
            label="Sign Out"
            onPress={() => {
              save(emptyRadioState());
              setStation(null);
              setStats(null);
            }}
          />
        </View>
      </Card>
    </View>
  );

  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 20,
          paddingRight: 20,
          paddingTop: 16,
          paddingBottom: 12,
        }}
      >
        <View
          style={{
            width: 40,
            height: 40,
            borderRadius: 11,
            backgroundColor: palette.accent,
            justifyContent: "center",
            alignItems: "center",
            marginRight: 12,
          }}
        >
          <Text style={{ fontSize: 19, fontWeight: "bold", color: palette.onAccent }}>
            R
          </Text>
        </View>
        <View style={{ flex: 1 }}>
          <Text style={{ ...typeStyle("title3"), color: c.textPrimary }}>
            SevynMusic Radio
          </Text>
          <Text style={{ ...typeStyle("caption1"), color: c.textMuted }}>
            {station
              ? station.name + (station.live ? " · ● LIVE" : " · AutoDJ on air")
              : "Free premium internet radio"}
          </Text>
        </View>
      </View>
      <View
        style={{
          flexDirection: "row",
          paddingLeft: 20,
          paddingRight: 20,
          paddingBottom: 12,
        }}
      >
        {VIEWS.map((v) => (
          <Pressable
            key={v.id}
            accessibilityLabel={v.label}
            onPress={() => setView(v.id)}
            style={{
              paddingTop: 7,
              paddingBottom: 7,
              paddingLeft: 13,
              paddingRight: 13,
              marginRight: 8,
              borderRadius: 999,
              backgroundColor: view === v.id ? palette.accent : c.surface,
              borderWidth: 1,
              borderColor: view === v.id ? palette.accent : c.borderHairline,
            }}
          >
            <Text
              style={{
                fontSize: 13,
                fontWeight: "bold",
                color: view === v.id ? palette.onAccent : c.textSecondary,
              }}
            >
              {v.label}
            </Text>
          </Pressable>
        ))}
      </View>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingLeft: 20, paddingRight: 20, paddingBottom: 24 }}
      >
        {!signedIn
          ? authCard
          : !station && view !== "player"
            ? createStationCard
            : view === "console"
              ? consoleView
              : view === "library"
                ? libraryView
                : view === "mixer"
                  ? mixerView
                  : view === "player"
                    ? playerView
                    : stationView}
        {signedIn && station && error ? (
          <Text style={{ ...typeStyle("body"), color: "#F87171" }}>{error}</Text>
        ) : null}
      </ScrollView>
    </View>
  );
}
