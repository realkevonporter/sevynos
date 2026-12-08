// SevynOS v2 M10 — the comms apps: Messages and Calls.
//
// One bundle, two apps: the identity comes from Sevyn.appId at
// runtime (the same one-bundle-many-manifests pattern as the M3
// template). The apps are thin UI over `sevyn comms` (commsd owns
// the Matrix account, E2EE crypto, and call signaling). Names are
// WORKING TITLES — Kevon picks the final names later.
//
//   messages — the iMessage equivalent: a two-pane room list +
//              thread with push updates (P4), bubbles with sender,
//              time, and encrypted/sent state.
//   calls    — the FaceTime equivalent: voice + video calls in one
//              app, with a voice/video call-button row (Kevon,
//              2026-12-04). Transport is automatic underneath —
//              there is no transport toggle in the UI (redesign
//              2026-12-07). The live camera preview (P5,
//              useCallsPreview) is a framed 16:10 card in the right
//              pane while the app is open and not on a call.
//
// The apps have no timers (the established pattern): reads happen
// on mount and on explicit Refresh, and after every action
// (login/send/answer/hangup). The one exception is the Calls live
// preview (P5): a self-rescheduling setTimeout renews camd's 5 s
// stream lease every 2 s while the preview is active — the Camera
// app's pattern, no setInterval anywhere. Messages additionally subscribes to
// the host push feed on mount (P4: Sevyn.subscribeComms, owned by
// the socket piece) and re-reads only the changed room on each
// event; without the host API it falls back to the mount + Refresh
// reads. There is no polling loop. Typing is a follow-up (it needs
// a typing-notify verb, not built here).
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
import { View, Text, Image, Pressable, ScrollView, TextInput } from "./host";
import { runCli, runCliAsync } from "./cli";
import { resolveAccent, stateStyle, tokens, typeStyle, useTheme } from "./theme";
import type { ModeColors } from "./theme";
import { symbolDarkPath, symbolPath } from "./icons";
import { WebView, type WebViewNavigationState } from "../../rn/renderer/webview";
import { SevynIdFlow, type SevynIdFlowState } from "../../shell/src/sevyn-id-flow";
import {
  getStatusSnapshot,
  getSurfaceSizeSnapshot,
  subscribeStatus,
  subscribeSurfaceSize,
} from "../../rn/renderer/sevyn-renderer";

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
  // Chromium bridge warm state ("ready" | "starting" | "failed"):
  // the daemon reports it so the app can say "media engine not
  // ready" instead of failing per tap. "ready" when there is no
  // bridge to warm (NullBridge).
  bridgeState: string;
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

// Like cliJsonAsync, but returns the daemon's error text as well.
// The CLI prints the daemon's {"ok":false,"error":...} JSON verbatim
// on stdout and exits 1, so the reason survives — cliJsonAsync
// throws it away and the UI can only ever say "Could not start
// the call." A call site that needs the real reason ("media engine
// still starting", "LiveKit join failed: ...") uses this instead —
// re-running the verb to fetch the error would dial twice.
async function cliJsonResult<T>(
  cmd: string,
): Promise<{ data: T | null; error: string | null }> {
  const { code, out } = await runCliAsync(cmd);
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(out);
  } catch {
    /* not JSON (daemon unreachable, empty output) */
  }
  if (parsed && typeof parsed === "object") {
    const p = parsed as { ok?: unknown; error?: unknown };
    if (p.ok === true) return { data: parsed as T, error: null };
    if (typeof p.error === "string" && p.error) return { data: null, error: p.error };
  }
  return { data: null, error: code === 0 ? null : "Command failed." };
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

// P5 preview — the live camera feed for Calls, framed as a 16:10
// card in the right pane (redesign 2026-12-07 — it used to be the
// full-window background).
//
// Reuses the Camera app's proven mechanism (Camera.tsx): camd's SHM
// stream (`sevyn camera stream start`, 5 s lease renewed every 2 s
// via `sevyn camera stream status`) rendered as one live image
// (`<Image source="camera:live" resizeMode="cover" />`, ~30 fps —
// the host re-presents on every new frame) inside the preview card.
// No new native code, no camd change.
//
// Consent is the Camera app's gate, shared: the grant is the
// /data/camera/.consent file (written by `sevyn files write`), so a
// grant in either app counts for both, and the Calls bundle holds
// the `camera` permission (make-bundles.py) the same way Camera's
// does. No preview until both hold.
//
// Lifecycle: the stream runs while the Calls app is open, logged in,
// and not on a call (`enabled`); it stops when the app closes or a
// call starts (the call's own media path takes over), and the 5 s
// lease ends the stream server-side even if the stop is missed.
// Live-only: unlike Camera there is no PNG fallback — without a
// stream the preview card shows its placeholder.
const CALLS_CAMERA_DIR = "/data/camera";
const CALLS_CONSENT_FILE = ".consent";
const CALLS_STREAM_RENEW_MS = 2000;

/** The P5 preview contract for the UI piece: the hook owns the
 * stream lifecycle + the consent gate; the UI piece only consumes
 * these values and the preview card in Comms below. */
export type CallsPreview = {
  /** True once camd's stream is up and the live image feeds the preview card. */
  previewActive: boolean;
  /** True once the user has granted camera permission (shared with the Camera app). */
  consentGranted: boolean;
  /** True when the Calls bundle holds the `camera` permission. */
  cameraPermitted: boolean;
  /** Record the grant (the same file the Camera app writes) — the UI
   * piece's Allow prompt calls this. */
  grantConsent: () => void;
};

function readCallsCameraConsent(): boolean {
  let code: number;
  let out: string;
  try {
    ({ code, out } = runCli("sevyn files list " + CALLS_CAMERA_DIR));
  } catch (e) {
    // See Camera.readConsent: a throw at mount used to blank the
    // window. No consent is the safe degradation — the app shows
    // the calls list with no live background instead of nothing.
    Sevyn.log(
      "CALLS consent read failed: " + (e instanceof Error ? e.message : String(e)),
    );
    return false;
  }
  if (code !== 0) return false;
  for (const line of out.split("\n")) {
    if (line === "f " + CALLS_CONSENT_FILE) return true;
  }
  return false;
}

/** Start camd's stream while the Calls app is open and not on a
 * call, and report whether the framed preview card is live. `enabled`
 * is the "open and not on a call" condition — the caller passes
 * `isCalls && loggedIn && !isOnCall`; the hook adds the consent
 * and permission gates. */
export function useCallsPreview(enabled: boolean): CallsPreview {
  const cameraPermitted = Sevyn.hasPermission("camera");
  const [consentGranted, setConsentGranted] = React.useState<boolean>(() =>
    readCallsCameraConsent(),
  );
  const [previewActive, setPreviewActive] = React.useState<boolean>(false);

  // The stream lifecycle, mirroring Camera.tsx's effect (live-only,
  // no PNG fallback): start once, renew the 5 s lease every 2 s
  // with a status poll, restart after two consecutive missed beats,
  // stop on cleanup. Self-rescheduling setTimeout throughout — there
  // is no setInterval in the app runtime.
  React.useEffect(() => {
    if (!enabled || !consentGranted || !cameraPermitted) return undefined;
    let stopped = false;
    let streamOn = false;
    let renewFails = 0;
    let renewTimer: ReturnType<typeof setTimeout> | undefined;
    const startStream = async (): Promise<void> => {
      try {
        const data = await cliJsonAsync<{ streaming?: unknown }>(
          "sevyn camera stream start",
        );
        if (stopped) {
          // The call started (or the app closed) while starting:
          // stop the stream just started so it does not outlive
          // the preview (the lease would stop it in 5 s, but do
          // not rely on that).
          if (data !== null && data["streaming"] === true)
            void runCliAsync("sevyn camera stream stop");
          return;
        }
        if (data !== null && data["streaming"] === true) {
          streamOn = true;
          renewFails = 0;
          setPreviewActive(true);
          Sevyn.log("CALLS preview stream started");
          renewTimer = setTimeout(renew, CALLS_STREAM_RENEW_MS);
          return;
        }
      } catch {
        // A throw starting the stream leaves the preview off; the
        // calls list still works.
      }
      Sevyn.log("CALLS preview stream unavailable");
    };
    // Lease renewal: a status poll every 2 s keeps the stream's
    // 5 s lease alive. If the stream died (lease expired, camd
    // restarted), restart it; one missed beat is survivable (the
    // lease is 5 s, the beat is 2 s), so the restart waits for two
    // consecutive failures. A failed restart leaves the preview
    // off until the effect re-runs (enabled / consent change).
    const renew = (): void => {
      if (stopped || !streamOn) return;
      void (async () => {
        let alive = false;
        try {
          const data = await cliJsonAsync<{ streaming?: unknown }>(
            "sevyn camera stream status",
          );
          alive = data !== null && data["streaming"] === true;
        } catch {
          alive = false;
        }
        if (stopped || !streamOn) return;
        if (alive) {
          renewFails = 0;
          renewTimer = setTimeout(renew, CALLS_STREAM_RENEW_MS);
          return;
        }
        renewFails++;
        if (renewFails < 2) {
          renewTimer = setTimeout(renew, CALLS_STREAM_RENEW_MS);
          return;
        }
        streamOn = false;
        setPreviewActive(false);
        void startStream();
      })();
    };
    void startStream();
    return () => {
      stopped = true;
      if (renewTimer !== undefined) clearTimeout(renewTimer);
      if (streamOn) {
        void runCliAsync("sevyn camera stream stop");
        streamOn = false;
      }
      setPreviewActive(false);
    };
    // The effect re-runs only when the open / consent /
    // permission gates change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, consentGranted, cameraPermitted]);

  function grantConsent(): void {
    const { code } = runCli(
      "sevyn files write " + CALLS_CAMERA_DIR + "/" + CALLS_CONSENT_FILE + " granted",
    );
    if (code === 0) {
      setConsentGranted(true);
      Sevyn.log("CALLS consent granted");
    }
  }

  return { previewActive, consentGranted, cameraPermitted, grantConsent };
}

/** One timeline event from the host push feed (P4 socket piece). */
type CommsTimelineEvent = {
  roomId: string;
  eventId: string;
  type: string;
  sender: string;
  body: string | null;
  ts: number;
};

/** The host side of the P4 push feed — optional until the socket
 * piece lands: the UI guards with a typeof check and falls back to
 * the mount + Refresh reads. */
type CommsHost = {
  subscribeComms?: (onEvent: (ev: CommsTimelineEvent) => void) => () => void;
};

/** A message time as HH:MM today, M/D HH:MM before that — manual
 * padding, no locale calls (the host is Hermes). */
function formatMessageTime(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number): string => (n < 10 ? "0" + n : "" + n);
  const hm = pad(d.getHours()) + ":" + pad(d.getMinutes());
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return hm;
  return d.getMonth() + 1 + "/" + d.getDate() + " " + hm;
}

/** A sender id as the short handle shown on a bubble — the local
 * part of a Sevyn ID ("@bob:sevynid.com" → "bob"). The full id
 * stays the identity; this is display only. */
function shortSender(sender: string): string {
  if (sender.startsWith("@")) {
    const bare = sender.slice(1);
    const colon = bare.indexOf(":");
    return colon >= 0 ? bare.slice(0, colon) : bare;
  }
  return sender;
}

/** The style table for the three components below, built from
 * the theme: bodies from the palette, primary buttons + own-message
 * bubbles from the user's accent fill (with its onFill label).
 * The login flow and toggles are untouched. The Messages two-pane
 * styles live here too (redesign, REPORT §3): the list pane is the
 * sunken sidebar with edge-to-edge 64px rows (hover tint is not
 * available — the host delivers no hover to Pressable — but the
 * selected row keeps the accent tint at the selection alpha, see
 * theme.stateStyle) separated by hairlines, and the avatars the
 * accent fill only while selected. The thread pane pins a 52px
 * header and a 60px composer bar around the timeline; bubbles
 * group into clusters (sender + meta once per cluster). */
function commsStyles(
  colors: ModeColors,
  accentFill: string,
  accentOnFill: string,
  danger: string,
  selectedBg: string,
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
    // Icon + label row inside a button (e.g. "+ New Call"): a row,
    // vertically centred, content centred in the button.
    buttonRow: { flexDirection: "row", alignItems: "center", justifyContent: "center" },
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
    error: { ...typeStyle("body"), color: danger, marginTop: 8 },
    note: { ...typeStyle("body"), color: colors.textSecondary, marginTop: 12 },
    bubbleMe: {
      backgroundColor: accentFill,
      borderRadius: 12,
      padding: 10,
      marginBottom: 4,
      alignSelf: "flex-end",
      maxWidth: "85%",
    },
    bubbleThem: {
      backgroundColor: colors.surface,
      borderRadius: 12,
      padding: 10,
      marginBottom: 4,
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
    bubbleMetaMe: {
      ...typeStyle("footnote"),
      color: accentOnFill,
      marginTop: 4,
      textAlign: "right",
    },
    bubbleMetaThem: {
      ...typeStyle("footnote"),
      color: colors.textMuted,
      marginTop: 4,
    },
    // Messages two-pane (redesign, REPORT §3): list left, thread
    // right. The list pane has no padding — the 64px rows run
    // edge-to-edge and only the header block is inset. The thread
    // pane has no padding either — the 52px header, the timeline,
    // and the pinned 60px composer bar own their insets.
    messagesRoot: {
      flex: 1,
      flexDirection: "row",
      backgroundColor: colors.appBody,
    },
    listPane: {
      width: 300,
      backgroundColor: colors.sunken,
    },
    listHeader: {
      paddingLeft: 16,
      paddingRight: 16,
      paddingTop: 16,
      paddingBottom: 12,
    },
    threadPane: {
      flex: 1,
      backgroundColor: colors.appBody,
    },
    listHeaderRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
    },
    headerButton: {
      backgroundColor: colors.hover,
      borderRadius: 10,
      padding: 10,
      alignItems: "center",
    },
    headerRefreshButton: {
      backgroundColor: colors.hover,
      borderRadius: 6,
      paddingTop: 4,
      paddingBottom: 4,
      paddingLeft: 10,
      paddingRight: 10,
      alignItems: "center",
      justifyContent: "center",
    },
    loginLine: {
      ...typeStyle("subhead"),
      color: colors.textSecondary,
      marginBottom: 8,
    },
    searchWrap: {
      flexDirection: "row",
      alignItems: "center",
    },
    searchRow: {
      flex: 1,
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: colors.elevated,
      borderRadius: 8,
      paddingLeft: 10,
      paddingRight: 10,
      height: 32,
    },
    searchInput: {
      flex: 1,
      paddingLeft: 6,
      paddingRight: 6,
      ...typeStyle("body"),
      color: colors.textPrimary,
    },
    plusButton: {
      width: 32,
      height: 32,
      borderRadius: 8,
      backgroundColor: colors.hover,
      alignItems: "center",
      justifyContent: "center",
      marginLeft: 8,
    },
    newMsgPopover: {
      backgroundColor: colors.elevated,
      borderRadius: 12,
      padding: 12,
      marginTop: 8,
    },
    newMsgInput: {
      backgroundColor: colors.sunken,
      borderRadius: 6,
      height: 32,
      paddingLeft: 10,
      paddingRight: 10,
      ...typeStyle("body"),
      color: colors.textPrimary,
      marginBottom: 8,
    },
    newMsgButtons: { flexDirection: "row" },
    newMsgPrimary: {
      flex: 1,
      marginRight: 6,
      backgroundColor: accentFill,
      borderRadius: 6,
      height: 36,
      alignItems: "center",
      justifyContent: "center",
    },
    newMsgPrimaryText: {
      ...typeStyle("headline"),
      color: accentOnFill,
    },
    newMsgCancel: {
      flex: 1,
      marginLeft: 6,
      backgroundColor: colors.hover,
      borderRadius: 6,
      height: 36,
      alignItems: "center",
      justifyContent: "center",
    },
    newMsgCancelText: {
      ...typeStyle("headline"),
      color: colors.textPrimary,
    },
    listScroll: { flex: 1 },
    listEmpty: { padding: 16 },
    listSectionPad: {
      paddingLeft: 16,
      paddingRight: 16,
      paddingBottom: 16,
    },
    listFooter: {
      paddingLeft: 16,
      paddingRight: 16,
      paddingBottom: 16,
      paddingTop: 8,
    },
    threadScroll: { flex: 1 },
    threadHeader: {
      height: 52,
      paddingLeft: 16,
      paddingRight: 16,
      justifyContent: "center",
    },
    threadContent: { padding: 16 },
    threadEmpty: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      padding: 24,
    },
    cluster: { marginBottom: 12 },
    hairline: { height: 1, backgroundColor: colors.borderHairline },
    roomSelected: { backgroundColor: selectedBg },
    roomRow: {
      height: 64,
      flexDirection: "row",
      alignItems: "center",
      paddingLeft: 12,
      paddingRight: 12,
    },
    roomTextCol: { flex: 1, marginLeft: 10 },
    roomNameRow: { flexDirection: "row", alignItems: "center" },
    roomName: {
      ...typeStyle("headline"),
      color: colors.textPrimary,
    },
    roomPreview: {
      ...typeStyle("body"),
      color: colors.textSecondary,
    },
    roomTime: {
      ...typeStyle("footnote"),
      color: colors.textMuted,
      marginLeft: 8,
    },
    avatar: {
      width: 36,
      height: 36,
      borderRadius: 18,
      alignItems: "center",
      justifyContent: "center",
    },
    avatarPlain: { backgroundColor: colors.hover },
    avatarSelected: { backgroundColor: accentFill },
    avatarText: {
      ...typeStyle("title3"),
      fontWeight: "700",
      color: colors.textPrimary,
    },
    avatarTextSelected: {
      ...typeStyle("title3"),
      fontWeight: "700",
      color: accentOnFill,
    },
    composerBar: {
      height: 60,
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: colors.surface,
      paddingLeft: 12,
      paddingRight: 12,
    },
    composerInput: {
      flex: 1,
      height: 36,
      backgroundColor: colors.sunken,
      borderRadius: 6,
      paddingLeft: 10,
      paddingRight: 10,
      ...typeStyle("body"),
      color: colors.textPrimary,
      marginRight: 8,
    },
    sendButton: {
      backgroundColor: accentFill,
      borderRadius: 6,
      height: 36,
      paddingLeft: 14,
      paddingRight: 14,
      alignItems: "center",
      justifyContent: "center",
    },
    sendText: {
      ...typeStyle("headline"),
      color: accentOnFill,
    },
    // Sign-in (redesign, REPORT §3): the Sevyn ID card is a
    // centered card capped at 420px; the Matrix fallback keeps its
    // place as the secondary section with sunken 32px inputs and a
    // secondary Log in button. All login strings stay verbatim —
    // the e2e checks and the P3 Tab order pin them, and the form
    // is shared with Calls.
    authCard: {
      width: "100%",
      maxWidth: 420,
      alignSelf: "center",
      padding: 24,
    },
    authPrimaryButton: {
      backgroundColor: accentFill,
      borderRadius: 6,
      height: 36,
      alignItems: "center",
      justifyContent: "center",
      marginTop: 4,
    },
    authPrimaryText: {
      ...typeStyle("headline"),
      color: accentOnFill,
    },
    authInput: {
      backgroundColor: colors.sunken,
      borderRadius: 6,
      height: 32,
      paddingLeft: 10,
      paddingRight: 10,
      ...typeStyle("body"),
      color: colors.textPrimary,
      marginBottom: 10,
    },
    // Calls redesign (2026-12-07) — two-pane idle: the 300px sunken
    // sidebar reuses the Messages listPane; the right pane holds a
    // framed 16:10 preview card + the dialer card. The sidebar rows
    // reuse the Messages avatar/room styles above.
    callsRoot: {
      flex: 1,
      flexDirection: "row",
      backgroundColor: colors.appBody,
    },
    callsPane: {
      flex: 1,
      backgroundColor: colors.appBody,
      padding: 16,
    },
    previewCard: {
      aspectRatio: 1.6,
      borderRadius: 12,
      backgroundColor: "#111827",
      alignItems: "center",
      justifyContent: "center",
      overflow: "hidden",
      marginBottom: 12,
    },
    previewImage: {
      flex: 1,
      width: "100%",
      borderRadius: 12,
    },
    previewLivePill: {
      position: "absolute",
      left: 10,
      top: 10,
      backgroundColor: "#111827",
      borderRadius: 6,
      paddingLeft: 8,
      paddingRight: 8,
      paddingTop: 3,
      paddingBottom: 3,
    },
    previewLiveText: {
      ...typeStyle("callout"),
      fontWeight: "600",
      color: "#ffffff",
    },
    previewPlaceholder: {
      ...typeStyle("body"),
      color: "#d1d5db",
      textAlign: "center",
      padding: 16,
    },
    dialerCardHighlighted: {
      borderWidth: 2,
      borderColor: accentFill,
    },
    dialerInput: {
      backgroundColor: colors.sunken,
      borderRadius: 10,
      padding: 12,
      ...typeStyle("title3"),
      color: colors.textPrimary,
      marginBottom: 10,
    },
    dialerButtons: { flexDirection: "row" },
    favMini: {
      padding: 6,
      paddingLeft: 10,
      paddingRight: 10,
      marginTop: 0,
      borderRadius: 8,
    },
    consentOverlay: {
      position: "absolute",
      left: 0,
      right: 0,
      top: 0,
      bottom: 0,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: "#00000080",
    },
    consentCard: {
      width: 440,
      backgroundColor: colors.elevated,
      borderRadius: 12,
      padding: 20,
    },
    // Dark pill text over video — the in-call remote-view name
    // pill (the Camera precedent: #111827, white text). Only bare
    // text over video uses it; opaque cards need no pill.
    pillText: { ...typeStyle("body"), color: "#e5e7eb" },
    // Small per-row call buttons (favourites): the button/ghost
    // fills with a compact padding; the text is callout, not title3.
    miniButtonText: {
      color: accentOnFill,
      ...typeStyle("callout"),
      fontWeight: "600",
    },
    miniGhostText: {
      color: colors.textPrimary,
      ...typeStyle("callout"),
      fontWeight: "600",
    },
    // In-call + incoming (full-window, black — FaceTime on a Mac).
    inCallRoot: { flex: 1, backgroundColor: "#000000" },
    remotePlaceholder: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      padding: 24,
    },
    remoteName: {
      ...typeStyle("title1"),
      fontWeight: "700",
      color: "#ffffff",
      textAlign: "center",
      marginTop: 16,
    },
    remoteState: {
      ...typeStyle("body"),
      color: "#d1d5db",
      textAlign: "center",
      marginTop: 6,
    },
    remoteNamePill: {
      position: "absolute",
      left: 16,
      top: 16,
      backgroundColor: "#111827",
      borderRadius: 8,
      paddingLeft: 10,
      paddingRight: 10,
      paddingTop: 6,
      paddingBottom: 6,
    },
    avatarLarge: {
      width: 96,
      height: 96,
      borderRadius: 48,
      backgroundColor: accentFill,
    },
    avatarIncoming: {
      width: 120,
      height: 120,
      borderRadius: 60,
      backgroundColor: accentFill,
    },
    avatarLargeText: {
      ...typeStyle("title1"),
      fontWeight: "700",
      color: accentOnFill,
    },
    selfView: {
      position: "absolute",
      right: 20,
      bottom: 96,
      width: 180,
      height: 135,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: "#111827",
    },
    selfPlaceholder: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
    },
    selfLabel: { ...typeStyle("body"), color: "#d1d5db" },
    selfTag: {
      position: "absolute",
      left: 6,
      bottom: 6,
      backgroundColor: "#111827",
      borderRadius: 6,
      paddingLeft: 6,
      paddingRight: 6,
      paddingTop: 2,
      paddingBottom: 2,
    },
    selfTagText: {
      ...typeStyle("callout"),
      fontWeight: "600",
      color: "#ffffff",
    },
    inCallControls: {
      position: "absolute",
      left: 0,
      right: 0,
      bottom: 24,
      alignItems: "center",
    },
    inCallBar: {
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: "#111827",
      borderRadius: 16,
      paddingLeft: 16,
      paddingRight: 16,
      paddingTop: 10,
      paddingBottom: 10,
    },
    inCallControl: {
      backgroundColor: "#1f2937",
      borderRadius: 8,
      padding: 10,
      paddingLeft: 12,
      paddingRight: 12,
      alignItems: "center",
      marginLeft: 4,
      marginRight: 4,
    },
    inCallControlText: {
      color: "#ffffff",
      ...typeStyle("callout"),
      fontWeight: "600",
    },
    inCallNote: {
      position: "absolute",
      left: 0,
      right: 0,
      bottom: 96,
      alignItems: "center",
    },
    inCallNotePill: {
      backgroundColor: "#111827",
      borderRadius: 8,
      paddingLeft: 10,
      paddingRight: 10,
      paddingTop: 6,
      paddingBottom: 6,
    },
    inCallNoteText: { ...typeStyle("callout"), color: "#e5e7eb" },
    hangupButton: {
      backgroundColor: danger,
      borderRadius: 10,
      padding: 10,
      paddingLeft: 16,
      paddingRight: 16,
      alignItems: "center",
      marginLeft: 4,
    },
    hangupText: {
      color: "#ffffff",
      ...typeStyle("title3"),
      fontWeight: "600",
    },
    incomingRoot: {
      flex: 1,
      backgroundColor: "#000000",
      alignItems: "center",
      justifyContent: "center",
      padding: 24,
    },
    incomingAppLabel: {
      ...typeStyle("callout"),
      color: "#9ca3af",
      marginBottom: 24,
    },
    incomingButtons: {
      position: "absolute",
      left: 0,
      right: 0,
      bottom: 48,
      flexDirection: "row",
      justifyContent: "center",
    },
    incomingAccept: { width: 120 },
    incomingDecline: { width: 120 },
    incomingState: {
      ...typeStyle("callout"),
      color: "#9ca3af",
      textAlign: "center",
      marginTop: 6,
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
    stateStyle(mode, "active", accent).backgroundColor || colors.hover,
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
        <View style={[S.card, S.authCard]}>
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
      <View style={[S.card, S.authCard]}>
        <Pressable style={S.authPrimaryButton} onPress={start}>
          <Text style={S.authPrimaryText}>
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
      <View style={[S.card, S.authCard]}>
        <TextInput
          style={S.authInput}
          placeholder="@you:sevynid.com"
          value={user}
          onChangeText={setUser}
        />
        <TextInput
          style={S.authInput}
          placeholder="Password"
          secureTextEntry={true}
          value={password}
          onChangeText={setPassword}
        />
        <TextInput
          style={S.authInput}
          placeholder={SEVYNID_HOMESERVER}
          value={homeserver}
          onChangeText={setHomeserver}
        />
        <Pressable style={S.ghost} onPress={login}>
          <Text style={S.ghostText}>{busy ? "Logging in…" : "Log in"}</Text>
        </Pressable>
        <Text style={S.note}>
          Your own Matrix account — messages are end-to-end encrypted. The account stays
          on this device until you log out.
        </Text>
      </View>
    </View>
  );
}

type MessagesTwoPaneProps = {
  status: Status;
  rooms: Room[];
  roomId: string | null;
  messages: Msg[];
  draft: string;
  dmTarget: string;
  query: string;
  error: string;
  rcs: { staged: boolean; state: string; detail: string } | null;
  onOpenRoom: (id: string) => void;
  onRefresh: () => void;
  onSend: () => void;
  onStartDm: () => void;
  onLogout: () => void;
  setDraft: (s: string) => void;
  setDmTarget: (s: string) => void;
  setQuery: (s: string) => void;
};

/** Messages in the redesign (REPORT §3): the room list on the
 * left, the open thread on the right — both visible at once, so
 * opening a room never leaves the list. The sidebar is dense
 * edge-to-edge 64px rows (avatar, name, preview, timestamp) with
 * hairline separators instead of padded cards; "New message" lives
 * behind the plus button as a popover; the thread groups bubbles
 * into clusters (sender name + meta once per cluster) and pins the
 * composer to the thread bottom. The header keeps the one Refresh
 * (the mount + Refresh reads stay the fallback when the host push
 * feed is absent). No Matrix branding here: the signed-in line
 * shows the Sevyn ID handle only, never the homeserver URL.
 *
 * Read state, honestly: `sevyn comms messages` carries no read
 * receipts, so an own message shows "Sent" (it is on the server
 * timeline — confirmed, not guessed) rather than a fabricated
 * "Read". True read receipts need a receipt verb — follow-up.
 *
 * Hover tint is not implemented: the host renderer delivers no
 * pointer-hover events to Pressable, so a row cannot tint on
 * hover; the accent-tint selection is the live state. */
function MessagesTwoPane(props: MessagesTwoPaneProps): React.ReactElement {
  const S = useCommsStyles();
  const { mode } = useTheme();
  // Transport / search glyphs: dark on light surfaces, white on
  // dark ones (the existing symbolDarkPath pattern, mode-aware —
  // the same helper Music uses).
  const glyph = (icon: string): string =>
    mode === "light" ? symbolDarkPath(icon) : symbolPath(icon);
  const selectedRoom = props.roomId
    ? props.rooms.find((r) => r.roomId === props.roomId) || null
    : null;
  const needle = props.query.trim().toLowerCase();
  const visibleRooms = needle
    ? props.rooms.filter(
        (r) =>
          r.name.toLowerCase().includes(needle) ||
          (r.lastMessage ? r.lastMessage.body.toLowerCase().includes(needle) : false),
      )
    : props.rooms;
  // New message lives behind the plus button: the popover opens
  // on plus, and closes when the DM succeeds — the pending ref
  // watches the DM target clear (startDm clears it only on
  // success), so a failed start leaves the popover open with the
  // error in the sidebar footer. Cancel closes without sending.
  const [newMsgOpen, setNewMsgOpen] = React.useState<boolean>(false);
  const dmPendingRef = React.useRef<boolean>(false);
  React.useEffect(() => {
    if (dmPendingRef.current && props.dmTarget === "") {
      dmPendingRef.current = false;
      setNewMsgOpen(false);
    }
  }, [props.dmTarget]);
  // Group consecutive messages from one sender into a cluster:
  // the sender name + meta render once per cluster, not per
  // bubble.
  type Cluster = { sender: string; mine: boolean; items: Msg[] };
  const clusters: Cluster[] = [];
  for (const m of props.messages) {
    const mine = m.sender === props.status.userId;
    const last = clusters[clusters.length - 1];
    if (last && last.sender === m.sender && last.mine === mine) {
      last.items.push(m);
    } else {
      clusters.push({ sender: m.sender, mine, items: [m] });
    }
  }

  return (
    <View style={S.messagesRoot}>
      <View style={S.listPane}>
        <View style={S.listHeader}>
          <View style={S.listHeaderRow}>
            <Text style={S.title}>Messages</Text>
            <Pressable style={S.headerRefreshButton} onPress={props.onRefresh}>
              <Text style={S.ghostText}>Refresh</Text>
            </Pressable>
          </View>
          <Text style={S.loginLine} numberOfLines={1}>
            Logged in as {props.status.sevynIdHandle || props.status.userId}
          </Text>
          <View style={S.searchWrap}>
            <View style={S.searchRow}>
              <Image source={glyph("search")} style={{ width: 16, height: 16 }} />
              <TextInput
                style={S.searchInput}
                placeholder="Search conversations"
                value={props.query}
                onChangeText={props.setQuery}
              />
            </View>
            <Pressable style={S.plusButton} onPress={() => setNewMsgOpen((o) => !o)}>
              <Image source={glyph("plus")} style={{ width: 16, height: 16 }} />
            </Pressable>
          </View>
          {newMsgOpen ? (
            <View style={S.newMsgPopover}>
              <TextInput
                style={S.newMsgInput}
                placeholder="@friend:sevynid.com"
                value={props.dmTarget}
                onChangeText={props.setDmTarget}
              />
              <View style={S.newMsgButtons}>
                <Pressable
                  style={S.newMsgPrimary}
                  onPress={() => {
                    if (!props.dmTarget.trim()) {
                      props.onStartDm();
                      return;
                    }
                    dmPendingRef.current = true;
                    props.onStartDm();
                  }}
                >
                  <Text style={S.newMsgPrimaryText}>New message</Text>
                </Pressable>
                <Pressable
                  style={S.newMsgCancel}
                  onPress={() => {
                    dmPendingRef.current = false;
                    props.setDmTarget("");
                    setNewMsgOpen(false);
                  }}
                >
                  <Text style={S.newMsgCancelText}>Cancel</Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </View>
        <ScrollView style={S.listScroll}>
          {visibleRooms.length === 0 ? (
            <View style={S.listEmpty}>
              <Text style={S.note}>
                {needle
                  ? "No conversations match that search."
                  : "No conversations yet — they appear here after your first sync. Tap Refresh if you just logged in."}
              </Text>
            </View>
          ) : (
            visibleRooms.map((r) => {
              const selected = r.roomId === props.roomId;
              const initial = (r.name || "?").charAt(0).toUpperCase();
              return (
                <View key={r.roomId}>
                  <Pressable
                    style={selected ? [S.roomRow, S.roomSelected] : S.roomRow}
                    onPress={() => props.onOpenRoom(r.roomId)}
                  >
                    <View style={[S.avatar, selected ? S.avatarSelected : S.avatarPlain]}>
                      <Text style={selected ? S.avatarTextSelected : S.avatarText}>
                        {initial}
                      </Text>
                    </View>
                    <View style={S.roomTextCol}>
                      <View style={S.roomNameRow}>
                        <View style={{ flex: 1 }}>
                          <Text style={S.roomName} numberOfLines={1}>
                            {r.name}
                            {r.encrypted ? " · encrypted" : ""}
                          </Text>
                        </View>
                        {r.lastMessage ? (
                          <Text style={S.roomTime}>
                            {formatMessageTime(r.lastMessage.ts)}
                          </Text>
                        ) : null}
                      </View>
                      {r.lastMessage ? (
                        <Text style={S.roomPreview} numberOfLines={1}>
                          {r.lastMessage.body}
                        </Text>
                      ) : (
                        <Text style={S.roomPreview}>No messages yet</Text>
                      )}
                    </View>
                  </Pressable>
                  <View style={S.hairline} />
                </View>
              );
            })
          )}
          {props.rcs ? (
            <View style={S.listSectionPad}>
              <Text style={S.section}>TEXTING IPHONES (RCS)</Text>
              <View style={S.card}>
                <Text style={S.name}>RCS — carrier setup required</Text>
                <Text style={S.body}>{props.rcs.detail}</Text>
              </View>
            </View>
          ) : null}
        </ScrollView>
        <View style={S.listFooter}>
          {props.error ? <Text style={S.error}>{props.error}</Text> : null}
          <Pressable style={S.ghost} onPress={props.onLogout}>
            <Text style={S.ghostText}>Log out</Text>
          </Pressable>
        </View>
      </View>
      <View style={S.threadPane}>
        {selectedRoom ? (
          <React.Fragment>
            <View style={S.threadHeader}>
              <Text style={S.name} numberOfLines={1}>
                {selectedRoom.name}
              </Text>
              <Text style={S.meta}>
                {selectedRoom.encrypted ? "End-to-end encrypted" : "Not encrypted"}
                {" · "}
                {selectedRoom.members.length}{" "}
                {selectedRoom.members.length === 1 ? "member" : "members"}
              </Text>
            </View>
            <View style={S.hairline} />
            <ScrollView style={S.threadScroll}>
              <View style={S.threadContent}>
                {clusters.length === 0 ? (
                  <Text style={S.note}>No messages yet.</Text>
                ) : (
                  clusters.map((c) => {
                    const first = c.items[0];
                    return (
                      <View key={first.eventId} style={S.cluster}>
                        {!c.mine ? (
                          <Text style={S.sender}>{shortSender(c.sender)}</Text>
                        ) : null}
                        {c.items.map((m, i) => {
                          const lastInCluster = i === c.items.length - 1;
                          const meta =
                            formatMessageTime(m.ts) +
                            (c.mine ? " · Sent" : m.encrypted ? " · Encrypted" : "");
                          return (
                            <View
                              key={m.eventId}
                              style={c.mine ? S.bubbleMe : S.bubbleThem}
                            >
                              {/* Read-only selection (fix 4d): the bubble
                                  body is selectable Text — drag over it to
                                  select, Ctrl+C copies, right-click opens
                                  Copy. One bubble at a time. */}
                              <Text
                                selectable
                                style={c.mine ? S.bubbleTextMe : S.bubbleTextThem}
                              >
                                {m.body ??
                                  (m.encrypted ? "Encrypted — still decrypting…" : "")}
                              </Text>
                              {lastInCluster ? (
                                <Text style={c.mine ? S.bubbleMetaMe : S.bubbleMetaThem}>
                                  {meta}
                                </Text>
                              ) : null}
                            </View>
                          );
                        })}
                      </View>
                    );
                  })
                )}
              </View>
            </ScrollView>
            <View style={S.hairline} />
            <View style={S.composerBar}>
              <TextInput
                style={S.composerInput}
                placeholder="Write a message…"
                value={props.draft}
                onChangeText={props.setDraft}
              />
              <Pressable style={S.sendButton} onPress={props.onSend}>
                <Text style={S.sendText}>Send</Text>
              </Pressable>
            </View>
          </React.Fragment>
        ) : (
          <View style={S.threadEmpty}>
            <Text style={[S.name, { textAlign: "center" }]}>Select a conversation</Text>
            <Text style={[S.note, { textAlign: "center" }]}>
              Choose a conversation on the left to read it — or start a new message.
            </Text>
          </View>
        )}
      </View>
    </View>
  );
}

type CallsTwoPaneProps = {
  status: Status;
  favourites: { peer: string; count: number; lastIndex: number }[];
  recents: Call[];
  target: string;
  error: string;
  preview: CallsPreview;
  consentDismissed: boolean;
  onRefresh: () => void;
  onLogout: () => void;
  onStartCall: (targetValue: string, video: boolean) => void;
  onNewCall: () => void;
  setTarget: (s: string) => void;
  onDismissConsent: () => void;
};

/** Calls in the redesign (2026-12-07): two-pane master-detail.
 * Sidebar (300px, sunken): "Calls", the Sevyn ID handle, a
 * prominent "+ New Call" button, Favourites (top 3, most-called
 * peers, with mini Voice/Video pills), Recent Calls rows (tap to
 * redial). Right pane: a framed 16:10 camera preview card (the
 * live feed is restrained to the card — the old full-window
 * background is gone) + the dialer card (input + side-by-side
 * Audio Call / Video Call). Transport is automatic underneath:
 * there is no Legacy/MatrixRTC toggle anywhere in the UI.
 *
 * "+ New Call" clears the target and highlights the dialer card
 * (the input is always visible in the right pane — the button
 * brings it to attention rather than opening a modal).
 *
 * First launch: the camera consent card is a centered 440px card
 * over the right pane, not an inline row in a scrolling column. */
function CallsTwoPane(props: CallsTwoPaneProps): React.ReactElement {
  const S = useCommsStyles();
  const { mode } = useTheme();
  const glyph = (icon: string): string =>
    mode === "light" ? symbolDarkPath(icon) : symbolPath(icon);
  const [dialerHighlighted, setDialerHighlighted] = React.useState<boolean>(false);
  const showConsent =
    props.preview.cameraPermitted &&
    !props.preview.consentGranted &&
    !props.consentDismissed;

  return (
    <View style={S.callsRoot}>
      <View style={S.listPane}>
        <View style={S.listHeaderRow}>
          <Text style={S.title}>Calls</Text>
          <Pressable style={S.headerButton} onPress={props.onRefresh}>
            <Text style={S.ghostText}>Refresh</Text>
          </Pressable>
        </View>
        <Text style={S.meta}>
          Logged in as {props.status.sevynIdHandle || props.status.userId}
        </Text>
        <Pressable
          style={S.button}
          onPress={() => {
            props.onNewCall();
            setDialerHighlighted(true);
          }}
        >
          <View style={S.buttonRow}>
            <Image
              source={glyph("plus")}
              style={{ width: 16, height: 16, marginRight: 6 }}
            />
            <Text style={S.buttonText}>+ New Call</Text>
          </View>
        </Pressable>
        <ScrollView style={S.listScroll}>
          {props.favourites.length > 0 ? (
            <View>
              <Text style={S.section}>FAVOURITES</Text>
              <Text style={S.meta}>Your most-called contacts.</Text>
              {props.favourites.map((f) => {
                const initial = (f.peer || "?").charAt(0).toUpperCase();
                return (
                  <View key={f.peer} style={S.card}>
                    <View style={S.row}>
                      <View style={[S.avatar, S.avatarPlain]}>
                        <Text style={S.avatarText}>{initial}</Text>
                      </View>
                      <View style={{ flex: 1, marginLeft: 10 }}>
                        <Text style={S.name}>{shortSender(f.peer)}</Text>
                        <Text style={S.meta}>
                          {f.count} {f.count === 1 ? "call" : "calls"}
                        </Text>
                      </View>
                      <Pressable
                        style={[S.ghost, S.favMini, { marginRight: 6 }]}
                        onPress={() => void props.onStartCall(f.peer, false)}
                      >
                        <Text style={S.miniGhostText}>Voice</Text>
                      </Pressable>
                      <Pressable
                        style={[S.button, S.favMini]}
                        onPress={() => void props.onStartCall(f.peer, true)}
                      >
                        <Text style={S.miniButtonText}>Video</Text>
                      </Pressable>
                    </View>
                  </View>
                );
              })}
            </View>
          ) : null}
          {props.recents.length > 0 ? (
            <View>
              <Text style={S.section}>RECENT CALLS</Text>
              {props.recents.map((c) => {
                const peer = c.peer || c.roomId;
                const initial = (peer || "?").charAt(0).toUpperCase();
                return (
                  <Pressable
                    key={c.callId}
                    style={S.card}
                    onPress={() => void props.onStartCall(peer, c.video)}
                  >
                    <View style={S.row}>
                      <View style={[S.avatar, S.avatarPlain]}>
                        <Text style={S.avatarText}>{initial}</Text>
                      </View>
                      <View style={{ flex: 1, marginLeft: 10 }}>
                        <Text style={S.name}>{shortSender(peer)}</Text>
                        <Text style={S.meta}>
                          {c.video ? "Video" : "Voice"} · {c.direction} · {c.state}
                        </Text>
                      </View>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </ScrollView>
        <Pressable style={S.ghost} onPress={props.onLogout}>
          <Text style={S.ghostText}>Log out</Text>
        </Pressable>
      </View>
      <View style={S.callsPane}>
        <View style={S.previewCard}>
          {props.preview.previewActive ? (
            <Image source="camera:live" resizeMode="cover" style={S.previewImage} />
          ) : (
            <Text style={S.previewPlaceholder}>
              Camera preview off — allow camera access to see yourself here.
            </Text>
          )}
          {props.preview.previewActive ? (
            <View style={S.previewLivePill}>
              <Text style={S.previewLiveText}>● Live</Text>
            </View>
          ) : null}
        </View>
        <View style={dialerHighlighted ? [S.card, S.dialerCardHighlighted] : S.card}>
          <TextInput
            style={S.dialerInput}
            placeholder="Enter Sevyn ID or handle…"
            value={props.target}
            onChangeText={(v: string) => {
              setDialerHighlighted(false);
              props.setTarget(v);
            }}
          />
          <View style={S.dialerButtons}>
            <Pressable
              style={[S.ghost, { flex: 1, marginRight: 6, marginTop: 0 }]}
              onPress={() => void props.onStartCall(props.target, false)}
            >
              <Text style={S.ghostText}>Audio Call</Text>
            </Pressable>
            <Pressable
              style={[S.button, { flex: 1, marginLeft: 6, marginTop: 0 }]}
              onPress={() => void props.onStartCall(props.target, true)}
            >
              <Text style={S.buttonText}>Video Call</Text>
            </Pressable>
          </View>
        </View>
        {props.error ? <Text style={S.error}>{props.error}</Text> : null}
        {showConsent ? (
          <View style={S.consentOverlay}>
            <View style={S.consentCard}>
              <Text style={S.name}>Allow Calls to use your camera?</Text>
              <Text style={S.body}>
                Your camera provides your self-view preview before and during calls.
                Nothing is recorded or sent without an active call.
              </Text>
              <Pressable style={S.button} onPress={props.preview.grantConsent}>
                <Text style={S.buttonText}>Allow Camera</Text>
              </Pressable>
              <Pressable style={S.ghost} onPress={props.onDismissConsent}>
                <Text style={S.ghostText}>Not now</Text>
              </Pressable>
            </View>
          </View>
        ) : null}
      </View>
    </View>
  );
}

/** Favourites, honestly derived: there is no favourites verb in
 * commsd, so the favourites are the most-called peers from the
 * call history (top 3 by count, ties broken by recency). The UI
 * says so ("Your most-called contacts") — pinning a favourite
 * needs a commsd verb and is a follow-up. */
function favouritesFrom(
  calls: Call[],
  max: number,
): { peer: string; count: number; lastIndex: number }[] {
  const byPeer = new Map<string, { count: number; lastIndex: number }>();
  calls.forEach((c, i) => {
    if (!c.peer) return;
    const cur = byPeer.get(c.peer) || { count: 0, lastIndex: i };
    cur.count += 1;
    cur.lastIndex = i;
    byPeer.set(c.peer, cur);
  });
  return [...byPeer.entries()]
    .map(([peer, v]) => ({ peer, count: v.count, lastIndex: v.lastIndex }))
    .sort((a, b) => b.count - a.count || b.lastIndex - a.lastIndex)
    .slice(0, max);
}

/** The incoming-call state, FaceTime-style: a full-window black
 * overlay with the caller's 120px avatar + name, the call kind,
 * and Accept (accent) / Decline (danger) 120px buttons pinned to
 * the bottom (48px) — it takes over the window until the call is
 * answered or declined. */
function IncomingCallView(props: {
  call: Call;
  onAnswer: () => void;
  onDecline: () => void;
}): React.ReactElement {
  const S = useCommsStyles();
  const peer = props.call.peer || "Unknown";
  const initial = (peer || "?").charAt(0).toUpperCase();
  return (
    <View style={S.incomingRoot}>
      <Text style={S.incomingAppLabel}>Calls</Text>
      <View style={[S.avatar, S.avatarIncoming]}>
        <Text style={S.avatarLargeText}>{initial}</Text>
      </View>
      <Text style={S.remoteName}>{shortSender(peer)}</Text>
      <Text style={S.incomingState}>
        Incoming {props.call.video ? "video" : "voice"} call
      </Text>
      <View style={S.incomingButtons}>
        <Pressable
          style={[S.ghost, S.danger, S.incomingDecline, { marginRight: 8 }]}
          onPress={props.onDecline}
        >
          <Text style={[S.ghostText, { color: "#ffffff" }]}>Decline</Text>
        </Pressable>
        <Pressable
          style={[S.button, S.incomingAccept, { marginLeft: 8 }]}
          onPress={props.onAnswer}
        >
          <Text style={S.buttonText}>Accept</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** The in-call layout, FaceTime-style: the remote view fills the
 * window, the self-view is a picture-in-picture tile (180x135,
 * right 20, bottom 96, "You" pill), the controls are a floating
 * pill bar (Mute, Camera off, Audio device, Hang up).
 *
 * Both videos use image sources the renderer + host painter
 * already provide — no new surface is built here:
 * - Remote: `<Image source="video:remote">` — the native-media
 *   SHM writer (#331) writes the peer's frames to
 *   /sevyn-remote-video and the painter draws them
 *   (drawLiveVideoImage); with no frame yet it draws nothing, so
 *   the peer's placeholder (avatar + name + media state) stays
 *   visible underneath — the view is honest about what it shows.
 * - Self: `<Image source="camera:live">` in the PiP — the call's
 *   own media path runs camd's stream into the same
 *   /sevyn-camera-frame SHM the preview reads, so the tile is
 *   live once media connects; before that the "You" placeholder
 *   shows.
 * Voice calls have no video tiles — just the peer + state.
 *
 * STAGED controls: Mute / Camera off / Audio device have no
 * backing — commsd has no mute, camera-off, or audio-device verb
 * at this base, and audiod has no output-device selection. Tapping
 * one says so instead of pretending to work (a local-only mute
 * would lie about the mic). The follow-up is the commsd verbs,
 * not more UI. */
function InCallView(props: {
  call: Call;
  surfaceSize: { width: number; height: number };
  onHangup: () => void;
}): React.ReactElement {
  const S = useCommsStyles();
  const peer = props.call.peer || "Unknown";
  const initial = (peer || "?").charAt(0).toUpperCase();
  const mediaLine =
    props.call.media === "connected"
      ? "Media connected"
      : props.call.media === "connecting"
        ? "Connecting media…"
        : "No media yet";
  const remoteLive = props.call.video && props.call.media === "connected";
  const selfLive = props.call.video && props.call.media === "connected";
  const [controlNote, setControlNote] = React.useState<string>("");
  function controlUnavailable(control: string): void {
    setControlNote(control + " needs a commsd verb — not built yet.");
  }
  return (
    <View style={S.inCallRoot}>
      <View style={S.remotePlaceholder}>
        <View style={[S.avatar, S.avatarLarge]}>
          <Text style={S.avatarLargeText}>{initial}</Text>
        </View>
        <Text style={S.remoteName}>{shortSender(peer)}</Text>
        <Text style={S.remoteState}>
          {props.call.video ? "Video call" : "Voice call"}
        </Text>
        <Text style={S.remoteState}>{mediaLine}</Text>
        {props.call.video && !remoteLive ? (
          <Text style={S.remoteState}>
            Remote video appears here when media connects.
          </Text>
        ) : null}
      </View>
      {remoteLive ? (
        <Image
          source="video:remote"
          resizeMode="cover"
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            width: props.surfaceSize.width,
            height: props.surfaceSize.height,
          }}
        />
      ) : null}
      {remoteLive ? (
        <View style={S.remoteNamePill}>
          <Text style={S.pillText}>{shortSender(peer)}</Text>
        </View>
      ) : null}
      {props.call.video ? (
        <View style={S.selfView}>
          <View style={S.selfPlaceholder}>
            <Text style={S.selfLabel}>You</Text>
          </View>
          {selfLive ? (
            <Image
              source="camera:live"
              resizeMode="cover"
              style={{
                position: "absolute",
                left: 0,
                top: 0,
                width: 180,
                height: 135,
              }}
            />
          ) : null}
          <View style={S.selfTag}>
            <Text style={S.selfTagText}>You</Text>
          </View>
        </View>
      ) : null}
      {controlNote ? (
        <View style={S.inCallNote}>
          <View style={S.inCallNotePill}>
            <Text style={S.inCallNoteText}>{controlNote}</Text>
          </View>
        </View>
      ) : null}
      <View style={S.inCallControls}>
        <View style={S.inCallBar}>
          <Pressable style={S.inCallControl} onPress={() => controlUnavailable("Mute")}>
            <Text style={S.inCallControlText}>Mute</Text>
          </Pressable>
          <Pressable
            style={S.inCallControl}
            onPress={() => controlUnavailable("Camera off")}
          >
            <Text style={S.inCallControlText}>Camera off</Text>
          </Pressable>
          <Pressable
            style={S.inCallControl}
            onPress={() => controlUnavailable("Audio device")}
          >
            <Text style={S.inCallControlText}>Audio device</Text>
          </Pressable>
          <Pressable style={S.hangupButton} onPress={props.onHangup}>
            <Text style={S.hangupText}>Hang up</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

export function Comms(): React.ReactElement {
  const S = useCommsStyles();
  const mode = Sevyn.appId; // messages | calls
  const isCalls = mode === "calls";
  const title = mode === "messages" ? "Messages" : "Calls";
  // Voice/video is a call-button row inside the one Calls app
  // (Kevon, 2026-12-04) — each button starts the call with its
  // kind. There is no transport toggle in the UI (redesign
  // 2026-12-07): the call always goes through the default `call`
  // verb and the daemon owns routing. Automatic negotiation by
  // the daemon (peer capabilities over Sevyn ID) is the follow-up
  // — the UI must not grow a toggle back for it.
  // The Allow prompt's "Not now" dismisses it for this mount —
  // the calls list still works, just with no live background.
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
  const [query, setQuery] = React.useState<string>("");
  const [error, setError] = React.useState<string>("");
  const [rcs, setRcs] = React.useState(() => readRcs());
  const [consentDismissed, setConsentDismissed] = React.useState<boolean>(false);

  // P5 preview: the live camera background while Calls is open and
  // not on a call. The surface size follows the live window (the
  // Camera.tsx useSyncExternalStore pattern); the hook owns the
  // stream lifecycle + the consent gate.
  const surfaceSize = React.useSyncExternalStore(
    subscribeSurfaceSize,
    getSurfaceSizeSnapshot,
  );
  const live = calls.filter(
    (c) => c.state === "incoming" || c.state === "ringing" || c.state === "connected",
  );
  const preview = useCallsPreview(
    isCalls && Boolean(status && status.loggedIn) && live.length === 0,
  );

  // P4 push: subscribe to the host's comms timeline feed on mount
  // (the socket piece owns the host API) and re-read only the
  // changed room on each event — the room list entry via
  // `sevyn comms rooms` (there is no per-room list read) and the
  // open thread via `sevyn comms messages <room>` when the event's
  // room is the open one. The ref carries the open room into the
  // once-mounted callback; the cleanup unsubscribes on unmount.
  // No polling loop: when the host API is absent the typeof guard
  // leaves the mount + Refresh reads as the fallback.
  const roomIdRef = React.useRef<string | null>(roomId);
  roomIdRef.current = roomId;
  React.useEffect(() => {
    const host = Sevyn as unknown as CommsHost;
    if (typeof host.subscribeComms !== "function") return undefined;
    const unsub = host.subscribeComms((ev) => {
      if (!ev || typeof ev.roomId !== "string" || !ev.roomId) return;
      Sevyn.log("COMMS event room=" + ev.roomId + " type=" + (ev.type || "?"));
      setRooms(readRooms());
      if (roomIdRef.current === ev.roomId) {
        setMessages(readMessages(ev.roomId));
      }
    });
    return () => {
      unsub();
    };
  }, []);

  // Notification open-room (notification system): the overlay sets
  // `messages.openRoom` when the user taps a banner / Center entry /
  // the Messages dock tile with unread mail. Select the room via the
  // existing openRoom() and clear the key so it fires once. If the
  // room is not in the loaded list yet (login still loading), leave
  // the key — the effect re-runs when rooms load.
  const statusSnapshot = React.useSyncExternalStore(
    subscribeStatus,
    getStatusSnapshot,
  ) as { "messages.openRoom"?: string };
  React.useEffect(() => {
    const openRoomId = statusSnapshot["messages.openRoom"];
    if (!openRoomId) return;
    if (!rooms.some((r) => r.roomId === openRoomId)) return;
    openRoom(openRoomId);
    Sevyn.setStatus("messages.openRoom", "");
  }, [statusSnapshot, rooms]);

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
  // is empty. Mirrors startCallWith's target input, but for messages.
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

  // Start a call to a target with a kind — the call-button row,
  // the favourite buttons, and a recent row all funnel here, so
  // the kind always comes from the pressed button. The verb is
  // always `call`: the redesign removed the Legacy/MatrixRTC
  // toggle, so there is no per-call transport choice in the UI;
  // the daemon owns routing (MatrixRTC first, legacy fallback).
  async function startCallWith(targetValue: string, video: boolean): Promise<void> {
    const to = targetValue.trim();
    if (!to) {
      setError("Enter a Matrix ID or room ID to call.");
      return;
    }
    setError("");
    const flag = video ? "--video" : "--audio";
    const cmd = "sevyn comms call " + q(to) + " " + flag;
    let data: Call | null;
    let error: string | null;
    try {
      ({ data, error } = await cliJsonResult<Call>(cmd));
      // A verb that lands while the Chromium bridge is still warming
      // fails fast with "media engine still starting" — the boot
      // warmup keeps running in the background, so retry once after
      // a short wait instead of showing a dead button. (The timer
      // is a plain setTimeout, not an effect — it fires in the app
      // runtime like the camera-preview renew timers above.)
      if (!data && error === "media engine still starting") {
        await new Promise((r) => setTimeout(r, 3000));
        ({ data, error } = await cliJsonResult<Call>(cmd));
      }
    } catch (e) {
      // execAsync rejected (the host refused the exec) — without
      // this the tap does literally nothing and the button looks
      // dead. Show the refusal instead of swallowing it.
      const msg = (e as { message?: unknown } | null)?.message;
      setError(typeof msg === "string" && msg ? msg : "Could not start the call.");
      return;
    }
    if (!data || !data.callId) {
      setError(error || "Could not start the call.");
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

  const incoming = calls.find((c) => c.state === "incoming");
  const active = calls.find((c) => c.state === "connected" || c.state === "ringing");
  // The idle screen's lists: favourites are the most-called
  // peers; recents are every finished call, newest first.
  const favourites = favouritesFrom(calls, 3);
  const recents = [...calls]
    .reverse()
    .filter(
      (c) => c.state !== "incoming" && c.state !== "ringing" && c.state !== "connected",
    );

  // Logged-in Messages is the two-pane app (P4); the scroll view
  // below serves the login form only.
  if (!isCalls && status && status.loggedIn) {
    return (
      <MessagesTwoPane
        status={status}
        rooms={rooms}
        roomId={roomId}
        messages={messages}
        draft={draft}
        dmTarget={dmTarget}
        query={query}
        error={error}
        rcs={rcs}
        onOpenRoom={openRoom}
        onRefresh={refresh}
        onSend={send}
        onStartDm={startDm}
        onLogout={logout}
        setDraft={setDraft}
        setDmTarget={setDmTarget}
        setQuery={setQuery}
      />
    );
  }

  // P5 FaceTime UI: an incoming or active call takes over the
  // window — the full-window incoming view, then the in-call
  // layout (remote view + self-view PiP + hang up). The idle
  // screen below only renders when no call is live.
  if (isCalls && status && status.loggedIn && incoming) {
    return (
      <IncomingCallView
        call={incoming}
        onAnswer={() => void answer(incoming.callId)}
        onDecline={() => void hangup(incoming.callId)}
      />
    );
  }
  if (isCalls && status && status.loggedIn && active && !incoming) {
    return (
      <InCallView
        call={active}
        surfaceSize={surfaceSize}
        onHangup={() => void hangup(active.callId)}
      />
    );
  }

  // Calls redesign (2026-12-07): the logged-in idle screen is the
  // two-pane CallsTwoPane, not the scrolling single column below
  // (that page now serves the login form only).
  if (isCalls && status && status.loggedIn) {
    return (
      <CallsTwoPane
        status={status}
        favourites={favourites}
        recents={recents}
        target={target}
        error={error}
        preview={preview}
        consentDismissed={consentDismissed}
        onRefresh={refresh}
        onLogout={logout}
        onStartCall={(t, v) => void startCallWith(t, v)}
        onNewCall={() => setTarget("")}
        setTarget={setTarget}
        onDismissConsent={() => setConsentDismissed(true)}
      />
    );
  }

  // The page below now serves the login form only: logged-in
  // Messages returns its two-pane above, logged-in Calls returns
  // CallsTwoPane above. The full-window live background is gone
  // (redesign 2026-12-07) — the preview lives in the framed card.
  return (
    <ScrollView style={S.page}>
      <Text style={S.title}>{title}</Text>
      <Text style={S.sub}>
        {isCalls
          ? "Voice and video calls with your Sevyn ID."
          : "Messages — end-to-end encrypted."}
      </Text>

      <LoginForm onLoggedIn={onLoggedIn} setError={setError} />
      {error ? <Text style={S.error}>{error}</Text> : null}
      <Text style={S.note}>Working titles — Kevon picks the final app names.</Text>
    </ScrollView>
  );
}
