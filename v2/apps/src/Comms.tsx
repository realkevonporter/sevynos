// SevynOS v2 M10 — the comms apps: Messages and Calls.
//
// One bundle, two apps: the identity comes from Sevyn.appId at
// runtime (the same one-bundle-many-manifests pattern as the M3
// template). The apps are thin UI over `sevyn comms` (commsd owns
// the Matrix account, E2EE crypto, and call signaling). Names are
// WORKING TITLES — Kevon picks the final names later.
//
//   messages — the iMessage equivalent: rooms, threads, send.
//   calls    — the FaceTime equivalent: voice + video calls in one
//              app, with a voice/video toggle (Kevon, 2026-12-04) and a
//              legacy/MatrixRTC toggle for Element X users (P5).
//
// The renderer is synchronous and the apps have no timers (the
// established pattern): reads happen on mount and on explicit
// Refresh, and after every action (login/send/answer/hangup).
// Incoming messages and calls appear on Refresh — a poll timer is
// follow-up work, not M10.
//
// Login: "Sign in with Sevyn ID" first (P3) — the app drives the
// hosted MAS pages in a WebView (the same capture as `sevyn id`:
// the code comes out of the tab URL, the daemon exchanges it at
// MAS and stores the account with the MAS token as the Matrix
// token). Raw Matrix ID + password + homeserver stays as the
// fallback, with the default homeserver matrix.sevynid.com.
// The password travels on the `sevyn comms login` command line
// (root-only visibility, the same precedent as `sevyn files write`);
// commsd stores the token at /data/comms/account.json (0600) and
// never logs it. Passwords may contain spaces — the daemon parses
// LOGIN as <user> <password...> [homeserver-url].
//
// RCS: Messages shows the staged state honestly ("carrier setup
// required") — real RCS needs a carrier deal + a SIM-bearing mobile
// device (Kevon's call, see M10_PLAN.md §8).

import * as React from "react";
import { View, Text, Pressable, ScrollView, TextInput } from "./host";
import { runCli, runCliAsync } from "./cli";
import { resolveAccent, tokens, typeStyle, useTheme } from "./theme";
import type { ModeColors } from "./theme";
import { WebView, type WebViewNavigationState } from "../../rn/renderer/webview";
import { SevynIdFlow, type SevynIdFlowState } from "../../shell/src/sevyn-id-flow";

// Double-quote one CLI argument (the host's tokenizer strips the
// quotes and unescapes \" / \\, so values with spaces pass through
// intact — same helper as Settings).
function q(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

type Room = {
  roomId: string;
  name: string;
  encrypted: boolean;
  members: string[];
  lastMessage: { sender: string; body: string; ts: number } | null;
};
type Msg = {
  eventId: string;
  sender: string;
  type: string;
  encrypted: boolean;
  decrypted: boolean;
  body: string | null;
  ts: number;
};
type Call = {
  callId: string;
  roomId: string;
  peer: string | null;
  video: boolean;
  direction: string;
  state: string;
  media: string;
  rtc?: boolean;
};
type Status = {
  loggedIn: boolean;
  userId: string | null;
  homeserver: string;
  deviceId: string | null;
  authMethod: string | null;
  sevynIdHandle: string | null;
  rooms: number;
  calls: Call[];
  bridge: string;
};

const SEVYNID_HOMESERVER = "https://matrix.sevynid.com";

function cliJson<T>(cmd: string): T | null {
  const { code, out } = runCli(cmd);
  if (code !== 0) return null;
  try {
    return JSON.parse(out) as T;
  } catch {
    return null;
  }
}

async function cliJsonAsync<T>(cmd: string): Promise<T | null> {
  const { code, out } = await runCliAsync(cmd);
  if (code !== 0) return null;
  try {
    return JSON.parse(out) as T;
  } catch {
    return null;
  }
}

function readStatus(): Status | null {
  return cliJson<Status>("sevyn comms status");
}

function readRooms(): Room[] {
  const data = cliJson<{ rooms: Room[] }>("sevyn comms rooms");
  return data ? data.rooms : [];
}

function readCalls(): Call[] {
  const data = cliJson<{ calls: Call[] }>("sevyn comms calls");
  return data ? data.calls : [];
}

function readMessages(roomId: string): Msg[] {
  const data = cliJson<{ messages: Msg[] }>("sevyn comms messages " + q(roomId) + " 20");
  return data ? data.messages : [];
}

function readRcs(): { staged: boolean; state: string; detail: string } | null {
  return cliJson<{ staged: boolean; state: string; detail: string }>(
    "sevyn comms rcs status",
  );
}

/** The style table for the three components below, built from
 * the theme: bodies from the palette, primary buttons + own-message
 * bubbles from the user's accent fill (with its onFill label).
 * The login flow, toggles and call layout are untouched. */
function commsStyles(
  colors: ModeColors,
  accentFill: string,
  accentOnFill: string,
  danger: string,
) {
  return {
    page: { flex: 1, backgroundColor: colors.appBody, padding: 20 },
    title: {
      ...typeStyle("largeTitle"),
      fontWeight: "700",
      color: colors.textPrimary,
      marginBottom: 4,
    },
    sub: { ...typeStyle("body"), color: colors.textSecondary, marginBottom: 16 },
    section: {
      ...typeStyle("body"),
      fontWeight: "700",
      color: colors.textPrimary,
      marginTop: 18,
      marginBottom: 8,
    },
    card: {
      backgroundColor: colors.elevated,
      borderRadius: 12,
      padding: 14,
      marginBottom: 10,
    },
    row: { flexDirection: "row", alignItems: "center" },
    name: {
      ...typeStyle("title2"),
      fontWeight: "600",
      color: colors.textPrimary,
    },
    body: { ...typeStyle("body"), color: colors.textPrimary, marginTop: 2 },
    meta: { ...typeStyle("callout"), color: colors.textMuted, marginTop: 2 },
    input: {
      backgroundColor: colors.elevated,
      borderRadius: 10,
      padding: 12,
      ...typeStyle("title3"),
      color: colors.textPrimary,
      marginBottom: 10,
    },
    button: {
      backgroundColor: accentFill,
      borderRadius: 10,
      padding: 12,
      alignItems: "center",
      marginTop: 4,
    },
    buttonText: {
      color: accentOnFill,
      ...typeStyle("title3"),
      fontWeight: "600",
    },
    ghost: {
      backgroundColor: colors.hover,
      borderRadius: 10,
      padding: 10,
      alignItems: "center",
      marginTop: 8,
    },
    ghostText: {
      color: colors.textPrimary,
      ...typeStyle("title3"),
      fontWeight: "600",
    },
    danger: { backgroundColor: danger },
    toggleRow: { flexDirection: "row", marginBottom: 10 },
    toggle: {
      flex: 1,
      borderRadius: 10,
      padding: 12,
      alignItems: "center",
    },
    toggleOn: { backgroundColor: accentFill },
    toggleOff: { backgroundColor: colors.hover },
    error: { ...typeStyle("body"), color: danger, marginTop: 8 },
    note: { ...typeStyle("body"), color: colors.textSecondary, marginTop: 12 },
    bubbleMe: {
      backgroundColor: accentFill,
      borderRadius: 12,
      padding: 10,
      marginBottom: 8,
      alignSelf: "flex-end",
      maxWidth: "85%",
    },
    bubbleThem: {
      backgroundColor: colors.surface,
      borderRadius: 12,
      padding: 10,
      marginBottom: 8,
      alignSelf: "flex-start",
      maxWidth: "85%",
    },
    bubbleTextMe: { color: accentOnFill, ...typeStyle("body") },
    bubbleTextThem: { color: colors.textPrimary, ...typeStyle("body") },
    sender: {
      ...typeStyle("callout"),
      color: colors.textSecondary,
      marginBottom: 2,
    },
  };
}

/** The style table for one component, from its theme. */
function useCommsStyles() {
  const { mode, colors, accent, accentFill } = useTheme();
  return commsStyles(
    colors,
    accentFill,
    resolveAccent(accent, mode).onFill,
    tokens.color.danger[mode],
  );
}

function SevynIdLogin(props: {
  onLoggedIn: (userId: string) => void;
  setError: (s: string) => void;
}): React.ReactElement {
  const S = useCommsStyles();
  const flowRef = React.useRef<SevynIdFlow | null>(null);
  const [flowState, setFlowState] = React.useState<SevynIdFlowState>("idle");
  const [authorizeUrl, setAuthorizeUrl] = React.useState<string>("");

  // The flow driver is the shell's `sevyn id` driver, pointed at
  // the comms daemon's MAS verbs instead of the Zitadel verbs: the
  // begin output is the daemon's JSON reply (not an
  // `authorize_url=` line) and the exchange output is JSON too.
  // The driver never sees a token — the code goes straight from
  // the tab URL into the exchange argv, and the tokens stay in
  // the daemon.
  function getFlow(): SevynIdFlow {
    if (!flowRef.current) {
      flowRef.current = new SevynIdFlow({
        beginCmd: "sevyn comms sevynid begin",
        createFlag: "",
        parseBegin: (out: string) => {
          try {
            const data = JSON.parse(out) as { authorizeUrl?: unknown };
            return typeof data.authorizeUrl === "string" ? data.authorizeUrl : null;
          } catch {
            return null;
          }
        },
        exchangeCmd: "sevyn comms sevynid exchange",
        parseExchange: (out: string) => {
          try {
            const data = JSON.parse(out) as {
              userId?: unknown;
              sevynIdHandle?: unknown;
            };
            if (typeof data.userId !== "string" || !data.userId) return null;
            return {
              handle:
                typeof data.sevynIdHandle === "string" && data.sevynIdHandle
                  ? data.sevynIdHandle
                  : data.userId,
              verified: true,
            };
          } catch {
            return null;
          }
        },
        onState: (s) => {
          setFlowState(s);
          const f = flowRef.current;
          if (!f) return;
          if (s === "loading") setAuthorizeUrl(f.authorizeUrl);
          if (s === "done") {
            Sevyn.log("COMMS sevynid login=" + f.handle);
            props.onLoggedIn(f.handle);
          }
          if (s === "error") props.setError(f.errorMessage);
        },
      });
    }
    return flowRef.current;
  }

  // Stop the tabs poll on unmount (the login screen goes away
  // once the flow reaches "done" — a running poll would keep
  // calling `sevyn browser tabs` behind the conversations list).
  React.useEffect(() => {
    return () => {
      flowRef.current?.stop();
    };
  }, []);

  function start(): void {
    props.setError("");
    getFlow().start(false);
  }

  function cancel(): void {
    getFlow().stop();
    setFlowState("idle");
    setAuthorizeUrl("");
  }

  if (flowState === "loading" && authorizeUrl) {
    return (
      <View>
        <Text style={S.section}>SIGN IN WITH SEVYN ID</Text>
        <View style={S.card}>
          <Text style={S.body}>
            Signing in with your Sevyn ID — the sign-in page opens below. Use your Sevyn
            ID email and password there; the app never sees them.
          </Text>
          <WebView
            source={{ uri: authorizeUrl }}
            style={{ height: 420 }}
            onNavigationStateChange={(nav: WebViewNavigationState) =>
              getFlow().onNavigationStateChange({ url: nav.url, tabId: nav.tabId })
            }
          />
          <Pressable style={S.ghost} onPress={cancel}>
            <Text style={S.ghostText}>Cancel sign-in</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <View>
      <Text style={S.section}>SIGN IN WITH SEVYN ID</Text>
      <View style={S.card}>
        <Pressable style={S.button} onPress={start}>
          <Text style={S.buttonText}>
            {flowState === "capturing" ? "Signing in…" : "Sign in with Sevyn ID"}
          </Text>
        </Pressable>
        <Text style={S.note}>
          Your Sevyn ID is your account for Messages and Calls — the same one you use in
          Element X. No Matrix password needed.
        </Text>
      </View>
    </View>
  );
}

function LoginForm(props: {
  onLoggedIn: (userId: string) => void;
  setError: (s: string) => void;
}): React.ReactElement {
  const S = useCommsStyles();
  const [user, setUser] = React.useState<string>("");
  const [password, setPassword] = React.useState<string>("");
  const [homeserver, setHomeserver] = React.useState<string>(SEVYNID_HOMESERVER);
  const [busy, setBusy] = React.useState<boolean>(false);

  async function login(): Promise<void> {
    if (!user || !password) {
      props.setError("Enter your Matrix ID and password.");
      return;
    }
    setBusy(true);
    props.setError("");
    const cmd =
      "sevyn comms login " +
      q(user) +
      " " +
      q(password) +
      " " +
      q(homeserver || SEVYNID_HOMESERVER);
    const data = await cliJsonAsync<{ userId: string }>(cmd);
    setBusy(false);
    if (!data || !data.userId) {
      props.setError("Login failed — check the Matrix ID, password, and homeserver.");
      return;
    }
    Sevyn.log("COMMS login=" + data.userId);
    props.onLoggedIn(data.userId);
  }

  return (
    <View>
      <SevynIdLogin onLoggedIn={props.onLoggedIn} setError={props.setError} />
      <Text style={S.section}>OR LOG IN WITH MATRIX</Text>
      <View style={S.card}>
        <TextInput
          style={S.input}
          placeholder="@you:sevynid.com"
          value={user}
          onChangeText={setUser}
        />
        <TextInput
          style={S.input}
          placeholder="Password"
          secureTextEntry={true}
          value={password}
          onChangeText={setPassword}
        />
        <TextInput
          style={S.input}
          placeholder={SEVYNID_HOMESERVER}
          value={homeserver}
          onChangeText={setHomeserver}
        />
        <Pressable style={S.button} onPress={login}>
          <Text style={S.buttonText}>{busy ? "Logging in…" : "Log in"}</Text>
        </Pressable>
        <Text style={S.note}>
          Your own Matrix account — messages are end-to-end encrypted. The account stays
          on this device until you log out.
        </Text>
      </View>
    </View>
  );
}

export function Comms(): React.ReactElement {
  const S = useCommsStyles();
  const mode = Sevyn.appId; // messages | calls
  const isCalls = mode === "calls";
  const title = mode === "messages" ? "Messages" : "Calls";
  // Voice/video is a toggle inside the one Calls app (Kevon,
  // 2026-12-04) — video is the default. MatrixRTC (P5) is a second
  // toggle: legacy calls go to SevynOS users and Element Web/Desktop;
  // MatrixRTC calls go to Element X users via LiveKit.
  const [wantVideo, setWantVideo] = React.useState<boolean>(true);
  const [wantMatrixRtc, setWantMatrixRtc] = React.useState<boolean>(false);
  const [status, setStatus] = React.useState<Status | null>(() => {
    const st = readStatus();
    Sevyn.log("COMMS app=" + mode + " loggedIn=" + (st && st.loggedIn ? "yes" : "no"));
    return st;
  });
  const [rooms, setRooms] = React.useState<Room[]>(() => readRooms());
  const [calls, setCalls] = React.useState<Call[]>(() => readCalls());
  const [roomId, setRoomId] = React.useState<string | null>(null);
  const [messages, setMessages] = React.useState<Msg[]>([]);
  const [draft, setDraft] = React.useState<string>("");
  const [target, setTarget] = React.useState<string>("");
  const [dmTarget, setDmTarget] = React.useState<string>("");
  const [error, setError] = React.useState<string>("");
  const [rcs, setRcs] = React.useState(() => readRcs());

  function refresh(): void {
    const st = readStatus();
    setStatus(st);
    if (st && st.loggedIn) {
      const rs = readRooms();
      setRooms(rs);
      Sevyn.log("COMMS rooms=" + rs.length);
      setCalls(readCalls());
      if (roomId) setMessages(readMessages(roomId));
    }
  }

  function onLoggedIn(userId: string): void {
    setStatus(readStatus());
    const rs = readRooms();
    setRooms(rs);
    Sevyn.log("COMMS rooms=" + rs.length);
    setCalls(readCalls());
  }

  async function logout(): Promise<void> {
    await runCliAsync("sevyn comms logout");
    setStatus(readStatus());
    setRooms([]);
    setCalls([]);
    setRoomId(null);
    setMessages([]);
    Sevyn.log("COMMS logout");
  }

  function openRoom(id: string): void {
    setRoomId(id);
    setMessages(readMessages(id));
  }

  async function send(): Promise<void> {
    if (!roomId || !draft.trim()) return;
    const text = draft;
    setDraft("");
    const data = await cliJsonAsync<{ eventId: string }>(
      "sevyn comms send " + q(roomId) + " " + q(text),
    );
    if (!data || !data.eventId) {
      setError("Could not send — try Refresh, then send again.");
      setDraft(text);
      return;
    }
    Sevyn.log("COMMS sent room=" + roomId);
    setMessages(readMessages(roomId));
  }

  // New message: resolve (or create) the DM room for a Matrix ID
  // and open it, so the composer appears even when the room list
  // is empty. Mirrors startCall's target input, but for messages.
  async function startDm(): Promise<void> {
    if (!dmTarget.trim()) {
      setError("Enter a Matrix ID to message.");
      return;
    }
    setError("");
    const data = await cliJsonAsync<{ roomId: string }>(
      "sevyn comms dm " + q(dmTarget.trim()),
    );
    if (!data || !data.roomId) {
      setError("Could not start the conversation.");
      return;
    }
    Sevyn.log("COMMS dm=" + data.roomId);
    setDmTarget("");
    setRooms(readRooms());
    openRoom(data.roomId);
  }

  async function startCall(): Promise<void> {
    if (!target.trim()) {
      setError("Enter a Matrix ID or room ID to call.");
      return;
    }
    setError("");
    const flag = wantVideo ? "--video" : "--audio";
    const verb = wantMatrixRtc ? "rtccall" : "call";
    const data = await cliJsonAsync<Call>(
      "sevyn comms " + verb + " " + q(target.trim()) + " " + flag,
    );
    if (!data || !data.callId) {
      setError("Could not start the call.");
      return;
    }
    Sevyn.log("COMMS call=" + data.callId + " state=" + data.state);
    setCalls(readCalls());
  }

  async function answer(callId: string): Promise<void> {
    const data = await cliJsonAsync<Call>("sevyn comms answer " + q(callId));
    if (!data) {
      setError("Could not answer the call.");
      return;
    }
    Sevyn.log("COMMS call=" + callId + " state=" + data.state);
    setCalls(readCalls());
  }

  async function hangup(callId: string): Promise<void> {
    const data = await cliJsonAsync<Call>("sevyn comms hangup " + q(callId));
    if (!data) {
      setError("Could not hang up.");
      return;
    }
    Sevyn.log("COMMS call=" + callId + " state=" + data.state);
    setCalls(readCalls());
  }

  const live = calls.filter(
    (c) => c.state === "incoming" || c.state === "ringing" || c.state === "connected",
  );
  const incoming = calls.find((c) => c.state === "incoming");
  const active = calls.find((c) => c.state === "connected" || c.state === "ringing");

  return (
    <ScrollView style={S.page}>
      <Text style={S.title}>{title}</Text>
      <Text style={S.sub}>
        {isCalls
          ? "Calls over Matrix — SevynOS to SevynOS, Element X via MatrixRTC."
          : "Messages over Matrix — end-to-end encrypted."}
      </Text>

      {!status || !status.loggedIn ? (
        <LoginForm onLoggedIn={onLoggedIn} setError={setError} />
      ) : (
        <View>
          <Text style={S.meta}>
            Logged in as {status.sevynIdHandle || status.userId} · {status.homeserver}
          </Text>
          <Pressable style={S.ghost} onPress={refresh}>
            <Text style={S.ghostText}>Refresh</Text>
          </Pressable>

          {isCalls ? (
            <View>
              {incoming ? (
                <View style={S.card}>
                  <Text style={S.name}>
                    Incoming {incoming.video ? "video" : "voice"} call
                    {incoming.rtc ? " (MatrixRTC)" : ""}
                  </Text>
                  <Text style={S.body}>From {incoming.peer || "unknown"}</Text>
                  <Pressable style={S.button} onPress={() => answer(incoming.callId)}>
                    <Text style={S.buttonText}>Answer</Text>
                  </Pressable>
                  <Pressable
                    style={[S.ghost, S.danger]}
                    onPress={() => hangup(incoming.callId)}
                  >
                    <Text style={[S.ghostText, { color: "#ffffff" }]}>Decline</Text>
                  </Pressable>
                </View>
              ) : null}
              {active && !incoming ? (
                <View style={S.card}>
                  <Text style={S.name}>
                    {active.video ? "Video call" : "Voice call"} — {active.state}
                    {active.rtc ? " (MatrixRTC)" : ""}
                  </Text>
                  <Text style={S.body}>With {active.peer || "unknown"}</Text>
                  <Text style={S.meta}>
                    {active.media === "connected"
                      ? "Media connected"
                      : active.media === "connecting"
                        ? "Connecting media…"
                        : "No media yet"}
                  </Text>
                  {wantVideo ? (
                    <Text style={S.note}>
                      Video shows in the call window (Chromium) — this window holds the
                      controls.
                    </Text>
                  ) : null}
                  <Pressable
                    style={[S.ghost, S.danger]}
                    onPress={() => hangup(active.callId)}
                  >
                    <Text style={[S.ghostText, { color: "#ffffff" }]}>Hang up</Text>
                  </Pressable>
                </View>
              ) : null}
              {!incoming && !active ? (
                <View>
                  <Text style={S.section}>START A CALL</Text>
                  <View style={S.card}>
                    <View style={S.toggleRow}>
                      <Pressable
                        style={[
                          S.toggle,
                          wantVideo ? S.toggleOn : S.toggleOff,
                          { marginRight: 6 },
                        ]}
                        onPress={() => setWantVideo(true)}
                      >
                        <Text style={wantVideo ? S.buttonText : S.ghostText}>Video</Text>
                      </Pressable>
                      <Pressable
                        style={[
                          S.toggle,
                          !wantVideo ? S.toggleOn : S.toggleOff,
                          { marginLeft: 6 },
                        ]}
                        onPress={() => setWantVideo(false)}
                      >
                        <Text style={!wantVideo ? S.buttonText : S.ghostText}>Voice</Text>
                      </Pressable>
                    </View>
                    <View style={S.toggleRow}>
                      <Pressable
                        style={[
                          S.toggle,
                          !wantMatrixRtc ? S.toggleOn : S.toggleOff,
                          { marginRight: 6 },
                        ]}
                        onPress={() => setWantMatrixRtc(false)}
                      >
                        <Text style={!wantMatrixRtc ? S.buttonText : S.ghostText}>
                          Legacy
                        </Text>
                      </Pressable>
                      <Pressable
                        style={[
                          S.toggle,
                          wantMatrixRtc ? S.toggleOn : S.toggleOff,
                          { marginLeft: 6 },
                        ]}
                        onPress={() => setWantMatrixRtc(true)}
                      >
                        <Text style={wantMatrixRtc ? S.buttonText : S.ghostText}>
                          MatrixRTC
                        </Text>
                      </Pressable>
                    </View>
                    <TextInput
                      style={S.input}
                      placeholder="@friend:sevynid.com or room ID"
                      value={target}
                      onChangeText={setTarget}
                    />
                    <Pressable style={S.button} onPress={startCall}>
                      <Text style={S.buttonText}>
                        Call {wantVideo ? "(video)" : "(voice)"}
                      </Text>
                    </Pressable>
                    <Text style={S.note}>
                      Legacy calls go to SevynOS users and Element Web/Desktop. MatrixRTC
                      calls go to Element X users, via LiveKit.
                    </Text>
                  </View>
                  {calls.length > 0 ? (
                    <View>
                      <Text style={S.section}>RECENT CALLS</Text>
                      {calls.slice(-5).map((c) => (
                        <View key={c.callId} style={S.card}>
                          <Text style={S.name}>
                            {c.video ? "Video" : "Voice"} · {c.state}
                            {c.rtc ? " · MatrixRTC" : ""}
                          </Text>
                          <Text style={S.meta}>
                            {c.direction} · {c.peer || c.roomId}
                          </Text>
                        </View>
                      ))}
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : roomId ? (
            <View>
              <Pressable style={S.ghost} onPress={() => setRoomId(null)}>
                <Text style={S.ghostText}>← All conversations</Text>
              </Pressable>
              <Text style={S.section}>
                {(rooms.find((r) => r.roomId === roomId) || { name: roomId }).name}
              </Text>
              {messages.length === 0 ? (
                <Text style={S.note}>No messages yet.</Text>
              ) : (
                messages.map((m) => {
                  const mine = m.sender === status.userId;
                  return (
                    <View key={m.eventId} style={mine ? S.bubbleMe : S.bubbleThem}>
                      {!mine ? <Text style={S.sender}>{m.sender}</Text> : null}
                      <Text style={mine ? S.bubbleTextMe : S.bubbleTextThem}>
                        {m.body ?? (m.encrypted ? "Encrypted — still decrypting…" : "")}
                      </Text>
                    </View>
                  );
                })
              )}
              <TextInput
                style={S.input}
                placeholder="Write a message…"
                value={draft}
                onChangeText={setDraft}
              />
              <Pressable style={S.button} onPress={send}>
                <Text style={S.buttonText}>Send</Text>
              </Pressable>
            </View>
          ) : (
            <View>
              <Text style={S.section}>CONVERSATIONS</Text>
              <TextInput
                style={S.input}
                placeholder="@friend:sevynid.com"
                value={dmTarget}
                onChangeText={setDmTarget}
              />
              <Pressable style={S.button} onPress={startDm}>
                <Text style={S.buttonText}>New message</Text>
              </Pressable>
              {rooms.length === 0 ? (
                <Text style={S.note}>
                  No conversations yet — they appear here after your first sync. Tap
                  Refresh if you just logged in.
                </Text>
              ) : (
                rooms.map((r) => (
                  <Pressable
                    key={r.roomId}
                    style={S.card}
                    onPress={() => openRoom(r.roomId)}
                  >
                    <Text style={S.name}>
                      {r.name}
                      {r.encrypted ? " · encrypted" : ""}
                    </Text>
                    {r.lastMessage ? (
                      <Text style={S.body} numberOfLines={1}>
                        {r.lastMessage.body}
                      </Text>
                    ) : (
                      <Text style={S.meta}>No messages yet</Text>
                    )}
                  </Pressable>
                ))
              )}
              {rcs ? (
                <View>
                  <Text style={S.section}>TEXTING IPHONES (RCS)</Text>
                  <View style={S.card}>
                    <Text style={S.name}>RCS — carrier setup required</Text>
                    <Text style={S.body}>{rcs.detail}</Text>
                  </View>
                </View>
              ) : null}
            </View>
          )}

          <Pressable style={S.ghost} onPress={logout}>
            <Text style={S.ghostText}>Log out</Text>
          </Pressable>
        </View>
      )}
      {error ? <Text style={S.error}>{error}</Text> : null}
      <Text style={S.note}>
        Working titles — Kevon picks the final app names. Calls to Element X use MatrixRTC
        + LiveKit (P5).
      </Text>
    </ScrollView>
  );
}
