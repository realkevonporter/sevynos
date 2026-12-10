// SevynOS Messages on Fabric (Phase 1 of the Messages rebuild).
//
// The Messages half of v2/apps/src/Comms.tsx, ported to the real
// React Native runtime under Fabric (SCOPE §3/D3). Calls stays in
// Comms.tsx on the reconciler comms.hbc — this file never renders
// Calls, and Comms.tsx never renders Messages again.
//
// What this port keeps from the reconciler version, verbatim where
// it matters:
//   - the Matrix backend (commsd owns the account, E2EE, history);
//     the UI is a thin layer over `sevyn comms` CLI verbs.
//   - "Sign in with Sevyn ID" primary (SevynIdFlow driver) +
//     subordinate Matrix fallback; no Matrix branding in the
//     signed-in surface (the signed-in line shows the Sevyn ID
//     handle only, never a homeserver URL or Matrix ID).
//   - the SUBSCRIBE push feed (Sevyn.subscribeComms) with the
//     mount + Refresh reads as the fallback; no polling loop.
//   - "Sent"-not-"Read" honesty: `sevyn comms messages` carries
//     no read receipts, so own messages show "Sent", never a
//     fabricated "Read".
//   - the new-message popover behind the plus button (no permanent
//     DM-target input), clustered bubbles (sender name + meta once
//     per cluster), the pinned composer.
//
// What changes (the approved redesign, built to the RENDERED
// mockup — see SCOPE §3 + the mockup space):
//   - 300px sunken sidebar, "Messages" largeTitle-26 + Refresh,
//     "Logged in as …" sub-line, 32px search + violet circular
//     plus button; 64px edge-to-edge rows with 36px avatars +
//     unread badges; 52px thread header ("End-to-end encrypted ·
//     N members" + Voice/Video buttons); day separators; bubbles
//     own = violet / theirs = sunken, radius 12, max-width 72%,
//     meta "2:43 PM · Sent · Encrypted"; pinned 60px composer with
//     attach button + 36px input + violet Send. Light + dark
//     first-class, violet accent, tokens only. Mobile ≤680px:
//     panes stack, sidebar full-width, first 3 rows shown.
//   - The staged-text section is gone (D1): no section, no
//     `sevyn comms rcs status` read, no staging copy anywhere.
//   - Honest decryption states (D2): the bubble renders
//     "still decrypting…" ONLY while commsd says the event is
//     still being decrypted; a permanent failure reads
//     "Couldn't decrypt — key unavailable". When the new
//     commsd fields are absent the bubble falls back to the
//     old string (the fields landed in PR #477).
//   - Sign-in WebView: the Fabric runtime has no WebView
//     component (no descriptor in sevyn-fabric.cc, no WebView
//     export in the vendored react-native 0.88) — the reconciler
//     WebView cannot mount under Fabric (see VERIFICATION.md
//     for the exact failure). The Sevyn ID flow therefore uses
//     its own designed backup: the driver opens the authorize
//     URL in the Browser app (`sevyn browser open`) and the
//     tabs poll captures the redirect, exactly as the driver
//     was written to do (sevyn-id-flow.ts pollTabs). Same
//     driver, same begin/exchange, same PKCE; the app never
//     sees the password. The Matrix fallback is unchanged.
//
// Gaps the mockup wants but the device cannot render yet (see
// README.md for the full list — each is a missing asset, not a
// redesign choice):
//   - Avatar gradients: the host painter has no gradient fill,
//     so the port uses the mockup gradient's first stop as a
//     solid fill (same hue, deterministic per room).
//   - Refresh / Voice / Video are text buttons: no refresh,
//     phone, or video symbol PNG is staged (build_icons.py).
//   - Attach shows an honest "not available yet" note: no
//     file-send verb exists.
//   - The unread badge renders only when the room carries an
//     unread count; commsd does not report one yet.

import * as React from "react";
import {
  View,
  Text,
  Image,
  Pressable,
  ScrollView,
  TextInput,
  useWindowDimensions,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { runCli, runCliAsync } from "./cli";
import { resolveAccent, stateStyle, tokens, typeStyle, useTheme } from "./theme";
import type { ModeColors } from "./theme";
import { symbolDarkPath, symbolPath } from "./icons";
import { SevynIdFlow, type SevynIdFlowState } from "./sevyn-id-flow";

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
  // Unread count when the backend reports one (commsd does not
  // yet — the badge renders only when the field is present).
  unreadCount?: number;
};
type Msg = {
  eventId: string;
  sender: string;
  type: string;
  encrypted: boolean;
  decrypted: boolean;
  body: string | null;
  ts: number;
  // Phase 2 Step 1 fields (commsd PR #477): present on a current
  // daemon, absent on an older one — the bubble treats absence as
  // "unknown", i.e. the old behaviour, never as a failure.
  decryptionFailureReason?: string | null;
  isBeingDecrypted?: boolean;
  session_id?: string | null;
  sender_key?: string | null;
};
type Status = {
  loggedIn: boolean;
  userId: string | null;
  homeserver: string;
  deviceId: string | null;
  authMethod: string | null;
  sevynIdHandle: string | null;
  rooms: number;
  calls: { callId: string }[];
  bridge: string;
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
// (Same helper as Comms.tsx: the CLI prints the daemon's
// {"ok":false,"error":...} JSON verbatim on stdout and exits 1,
// so the reason survives — cliJsonAsync throws it away.)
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

function readMessages(roomId: string): Msg[] {
  const data = cliJson<{ messages: Msg[] }>("sevyn comms messages " + q(roomId) + " 20");
  return data ? data.messages : [];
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
 * the mount + Refresh reads. subscribeComms THROWS when the daemon
 * is unreachable, so the caller wraps it in try/catch. */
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

/** A day separator label: "Today", "Yesterday", else M/D. */
function dayLabel(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const startOf = (x: Date): Date => new Date(x.getFullYear(), x.getMonth(), x.getDate());
  const dayMs = 24 * 60 * 60 * 1000;
  const diff = Math.round((startOf(now).getTime() - startOf(d).getTime()) / dayMs);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return d.getMonth() + 1 + "/" + d.getDate();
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

// Avatar fills: the mockup's avatars are 140° gradients
// (c1 #7a7ae0→#4a4ac4, c2 #f08a6b→#d95d43, c3 #3db8a6→#1d7f73,
// c4 #e06ba8→#b23a7d, c5 #5aa9e6→#2f6fb3). The host painter has no
// gradient fill, so the port uses each gradient's FIRST stop as a
// solid fill — same hue family, deterministic per room (a simple
// hash of the room id, so a room keeps its colour across mounts).
const AVATAR_GRADIENT_STARTS = ["#7a7ae0", "#f08a6b", "#3db8a6", "#e06ba8", "#5aa9e6"];
function avatarColorFor(roomId: string): string {
  let h = 0;
  for (let i = 0; i < roomId.length; i++) h = (h * 31 + roomId.charCodeAt(i)) >>> 0;
  return AVATAR_GRADIENT_STARTS[h % AVATAR_GRADIENT_STARTS.length];
}

/** The honest bubble body (D2). A decrypted message shows its
 * body. An encrypted message with no body yet is either still
 * decrypting (the daemon says so — keep the old string) or
 * permanently failed (the daemon names a failure reason — say
 * so plainly, never perpetual "still decrypting…"). When the
 * daemon predates the failure fields, both are absent: fall
 * back to the old string, exactly as the reconciler version did.
 * The last case — not pending, no named reason, no body — is a
 * decrypted event with no displayable text (a reaction, a
 * membership event, …): the SDK sets a reason on every real
 * decryption failure, so there is no failure to name here, and
 * the bubble renders empty (the meta line still shows), the
 * same as the reconciler renders a bodiless clear event. */
function decryptionBody(m: Msg): string {
  if (m.body !== null) return m.body;
  if (!m.encrypted) return "";
  if (m.isBeingDecrypted === true) return "Encrypted — still decrypting…";
  if (typeof m.decryptionFailureReason === "string" && m.decryptionFailureReason) {
    return "Couldn't decrypt — key unavailable";
  }
  if (m.isBeingDecrypted === false) {
    // Not pending, no named failure, no body: a decrypted event
    // with no text (see above) — nothing to claim.
    return "";
  }
  return "Encrypted — still decrypting…";
}

/** The style table's shape, key by key: Text keys are
 * TextStyle, everything else ViewStyle. The annotation matters —
 * without it the object literal's string values widen to `string`
 * (alignItems: "center" becomes `string`) and every JSX use fails
 * typecheck against the ambient react-native declarations. With it
 * the literals are contextually typed at the definition site, and a
 * typo'd S.<key> is still a type error at the use site. */
type MessagesStyles = {
  page: ViewStyle;
  title: TextStyle;
  sub: TextStyle;
  section: TextStyle;
  card: ViewStyle;
  body: TextStyle;
  name: TextStyle;
  ghost: ViewStyle;
  ghostText: TextStyle;
  error: TextStyle;
  note: TextStyle;
  notice: TextStyle;
  messagesRoot: ViewStyle;
  messagesRootNarrow: ViewStyle;
  listPane: ViewStyle;
  listPaneNarrow: ViewStyle;
  listHeader: ViewStyle;
  listHeaderRow: ViewStyle;
  headerRefreshButton: ViewStyle;
  headerRefreshText: TextStyle;
  loginLine: TextStyle;
  searchWrap: ViewStyle;
  searchRow: ViewStyle;
  searchInput: TextStyle;
  plusButton: ViewStyle;
  newMsgPopoverWrap: ViewStyle;
  newMsgPopover: ViewStyle;
  newMsgInput: TextStyle;
  newMsgButtons: ViewStyle;
  newMsgPrimary: ViewStyle;
  newMsgPrimaryText: TextStyle;
  newMsgCancel: ViewStyle;
  newMsgCancelText: TextStyle;
  listScroll: ViewStyle;
  listScrollNarrow: ViewStyle;
  listEmpty: ViewStyle;
  listFooter: ViewStyle;
  threadPane: ViewStyle;
  threadHeader: ViewStyle;
  threadHeaderTitle: ViewStyle;
  threadHeaderSub: TextStyle;
  callButton: ViewStyle;
  callButtonText: TextStyle;
  threadScroll: ViewStyle;
  threadContent: ViewStyle;
  threadEmpty: ViewStyle;
  daySeparator: TextStyle;
  cluster: ViewStyle;
  sender: TextStyle;
  hairline: ViewStyle;
  roomSelected: ViewStyle;
  roomRow: ViewStyle;
  roomTextCol: ViewStyle;
  roomNameRow: ViewStyle;
  roomName: TextStyle;
  roomPreview: TextStyle;
  roomTime: TextStyle;
  unreadBadge: ViewStyle;
  unreadBadgeText: TextStyle;
  avatar: ViewStyle;
  avatarText: TextStyle;
  bubbleMe: ViewStyle;
  bubbleThem: ViewStyle;
  bubbleTextMe: TextStyle;
  bubbleTextThem: TextStyle;
  bubbleMetaMe: TextStyle;
  bubbleMetaThem: TextStyle;
  composerBar: ViewStyle;
  attachButton: ViewStyle;
  attachButtonText: TextStyle;
  composerInput: TextStyle;
  sendButton: ViewStyle;
  sendText: TextStyle;
  authCard: ViewStyle;
  authPrimaryButton: ViewStyle;
  authPrimaryText: TextStyle;
  authInput: TextStyle;
};

/** The style table, built from the theme: bodies from the palette,
 * primary buttons + own-message bubbles from the user's accent fill
 * (with its onFill label). Geometry is the rendered mockup's
 * (SCOPE §3); every colour/type is a token — no invented values,
 * except the two mockup-only numbers noted inline (the 12.5px
 * sub-line and the -0.02em title tracking, which have no token). */
function messagesStyles(
  colors: ModeColors,
  accentFill: string,
  accentOnFill: string,
  danger: string,
  selectedBg: string,
): MessagesStyles {
  return {
    page: { flex: 1, backgroundColor: colors.appBody, padding: 20 },
    title: {
      ...typeStyle("largeTitle"),
      fontWeight: "700",
      letterSpacing: -0.52,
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
    body: { ...typeStyle("body"), color: colors.textPrimary, marginTop: 2 },
    name: {
      ...typeStyle("title2"),
      fontWeight: "600",
      letterSpacing: -0.17,
      color: colors.textPrimary,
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
    error: { ...typeStyle("body"), color: danger, marginTop: 8 },
    note: { ...typeStyle("body"), color: colors.textSecondary, marginTop: 12 },
    notice: { ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 },
    // Messages two-pane (redesign, REPORT §3 + rendered mockup):
    // the list pane is the sunken sidebar with edge-to-edge 64px
    // rows (hairline separators, accent-tint selection) and the
    // thread pane pins a 52px header and a 60px composer bar
    // around the timeline; bubbles group into clusters (sender
    // name + meta once per cluster) under day separators.
    messagesRoot: {
      flex: 1,
      flexDirection: "row",
      backgroundColor: colors.appBody,
    },
    messagesRootNarrow: {
      flexDirection: "column",
    },
    listPane: {
      width: 300,
      backgroundColor: colors.sunken,
    },
    listPaneNarrow: {
      width: "100%",
    },
    listHeader: {
      paddingLeft: 16,
      paddingRight: 16,
      paddingTop: 16,
      paddingBottom: 10,
    },
    listHeaderRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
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
    headerRefreshText: {
      color: colors.textPrimary,
      ...typeStyle("title3"),
      fontWeight: "600",
    },
    loginLine: {
      fontSize: 12.5,
      color: colors.textSecondary,
      marginTop: 2,
      marginBottom: 8,
    },
    searchWrap: {
      flexDirection: "row",
      alignItems: "center",
      paddingLeft: 14,
      paddingRight: 14,
      paddingTop: 4,
      paddingBottom: 12,
    },
    searchRow: {
      flex: 1,
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: colors.elevated,
      borderRadius: 6,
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
      borderRadius: 16,
      backgroundColor: accentFill,
      alignItems: "center",
      justifyContent: "center",
      marginLeft: 8,
    },
    newMsgPopoverWrap: {
      paddingLeft: 14,
      paddingRight: 14,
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
    // Narrow (≤680px): the list pane is a column child with no
    // definite height, so a flex:1 ScrollView inside it collapses
    // (the pane sizes to ~210px and the footer + thread pane
    // overlap rows 2–3 — found by the headless narrow run). The
    // pane must size to its content, so in narrow mode the row
    // ScrollView takes NO flex at all — flex:1 sets flexBasis 0,
    // and Yoga lets flexBasis override height, so {flex:1,
    // height:195} still collapses — and instead the exact height
    // of the 3 shown rows (3 × 65px: 64px row + 1px hairline),
    // letting the pane grow around it (measured pane total 397px
    // at 600px wide: header + search + 195 + footer).
    listScrollNarrow: { height: 195 },
    listEmpty: { padding: 16 },
    listFooter: {
      paddingLeft: 16,
      paddingRight: 16,
      paddingBottom: 16,
      paddingTop: 8,
    },
    threadPane: {
      flex: 1,
      backgroundColor: colors.appBody,
    },
    threadHeader: {
      height: 52,
      flexDirection: "row",
      alignItems: "center",
      paddingLeft: 16,
      paddingRight: 16,
    },
    threadHeaderTitle: {
      flex: 1,
    },
    threadHeaderSub: {
      ...typeStyle("callout"),
      color: colors.textMuted,
    },
    callButton: {
      backgroundColor: colors.hover,
      borderRadius: 6,
      height: 32,
      paddingLeft: 12,
      paddingRight: 12,
      alignItems: "center",
      justifyContent: "center",
      marginLeft: 8,
    },
    callButtonText: {
      ...typeStyle("callout"),
      fontWeight: "600",
      color: colors.textPrimary,
    },
    threadScroll: { flex: 1 },
    threadContent: {
      paddingTop: 18,
      paddingBottom: 18,
      paddingLeft: 20,
      paddingRight: 20,
    },
    threadEmpty: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      padding: 24,
    },
    daySeparator: {
      fontSize: 11,
      fontWeight: "600",
      color: colors.textMuted,
      textAlign: "center",
      marginTop: 2,
      marginBottom: 12,
    },
    cluster: { marginBottom: 12 },
    sender: {
      fontSize: 11.5,
      fontWeight: "600",
      color: colors.textSecondary,
      marginTop: 12,
      marginBottom: 4,
      marginLeft: 2,
    },
    hairline: { height: 1, backgroundColor: colors.borderHairline },
    roomSelected: { backgroundColor: selectedBg },
    roomRow: {
      height: 64,
      flexDirection: "row",
      alignItems: "center",
      paddingLeft: 14,
      paddingRight: 14,
    },
    roomTextCol: { flex: 1, marginLeft: 11 },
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
    unreadBadge: {
      width: 18,
      height: 18,
      borderRadius: 9,
      backgroundColor: accentFill,
      alignItems: "center",
      justifyContent: "center",
      marginLeft: 8,
    },
    unreadBadgeText: {
      fontSize: 10.5,
      fontWeight: "700",
      color: "#FFFFFF",
    },
    avatar: {
      width: 36,
      height: 36,
      borderRadius: 18,
      alignItems: "center",
      justifyContent: "center",
    },
    avatarText: {
      fontSize: 13,
      fontWeight: "700",
      color: "#FFFFFF",
    },
    bubbleMe: {
      backgroundColor: accentFill,
      borderRadius: 12,
      paddingTop: 8,
      paddingBottom: 8,
      paddingLeft: 12,
      paddingRight: 12,
      marginBottom: 4,
      alignSelf: "flex-end",
      maxWidth: "72%",
    },
    bubbleThem: {
      backgroundColor: colors.sunken,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 12,
      paddingTop: 8,
      paddingBottom: 8,
      paddingLeft: 12,
      paddingRight: 12,
      marginBottom: 4,
      alignSelf: "flex-start",
      maxWidth: "72%",
    },
    bubbleTextMe: { color: accentOnFill, ...typeStyle("body") },
    bubbleTextThem: { color: colors.textPrimary, ...typeStyle("body") },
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
    composerBar: {
      minHeight: 60,
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: colors.surface,
      paddingTop: 10,
      paddingBottom: 10,
      paddingLeft: 14,
      paddingRight: 14,
    },
    attachButton: {
      width: 32,
      height: 32,
      alignItems: "center",
      justifyContent: "center",
      marginRight: 10,
    },
    attachButtonText: {
      fontSize: 20,
      color: colors.textSecondary,
    },
    composerInput: {
      flex: 1,
      height: 36,
      backgroundColor: colors.sunken,
      borderRadius: 6,
      paddingLeft: 12,
      paddingRight: 12,
      ...typeStyle("body"),
      color: colors.textPrimary,
      marginRight: 10,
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
    // the e2e checks and the P3 Tab order pin them.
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
  };
}

/** The style table for one component, from its theme. */
function useMessagesStyles() {
  const { mode, colors, accent, accentFill } = useTheme();
  return messagesStyles(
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
  const S = useMessagesStyles();
  const flowRef = React.useRef<SevynIdFlow | null>(null);
  const [flowState, setFlowState] = React.useState<SevynIdFlowState>("idle");
  const [authorizeUrl, setAuthorizeUrl] = React.useState<string>("");
  // The authorize URL opened in the Browser for this flow start —
  // opening is once per start, never on every re-render.
  const openedUrlRef = React.useRef<string>("");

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
            // The sign-in happened in the Browser app: bring
            // Messages back to the front (guarded — a failure to
            // focus must never fail the sign-in itself).
            try {
              if (typeof Sevyn.focusApp === "function") Sevyn.focusApp("messages");
            } catch {
              /* focus is best-effort */
            }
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

  // No WebView under Fabric (see the file header): when the flow
  // reaches "loading" the authorize URL opens in the Browser app
  // instead, and the driver's own tabs poll captures the redirect
  // — the backup the driver was written with. `browser open`
  // launches Chromium when needed; the exchange still runs in
  // the daemon, and the app still never sees the password.
  React.useEffect(() => {
    if (flowState !== "loading" || !authorizeUrl) return;
    if (openedUrlRef.current === authorizeUrl) return;
    openedUrlRef.current = authorizeUrl;
    void (async () => {
      const { code } = await runCliAsync("sevyn browser open " + q(authorizeUrl));
      if (code !== 0) {
        props.setError(
          "Could not open the sign-in page — try again, or log in with Matrix below.",
        );
        getFlow().stop();
        setFlowState("idle");
        setAuthorizeUrl("");
        openedUrlRef.current = "";
      }
    })();
    // The flow object is stable for the component lifetime; the
    // effect re-runs only when the loading URL changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flowState, authorizeUrl]);

  function start(): void {
    props.setError("");
    openedUrlRef.current = "";
    getFlow().start(false);
  }

  function cancel(): void {
    getFlow().stop();
    setFlowState("idle");
    setAuthorizeUrl("");
    openedUrlRef.current = "";
  }

  if (flowState === "loading" && authorizeUrl) {
    return (
      <View>
        <Text style={S.section}>SIGN IN WITH SEVYN ID</Text>
        <View style={[S.card, S.authCard]}>
          <Text style={S.body}>
            Signing in with your Sevyn ID — the sign-in page opened in the Browser. Use
            your Sevyn ID email and password there; the app never sees them. When sign-in
            completes you will return here.
          </Text>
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
          Your Sevyn ID is your account for Messages — the same one you use in Element X.
          No Matrix password needed.
        </Text>
      </View>
    </View>
  );
}

function LoginForm(props: {
  onLoggedIn: (userId: string) => void;
  setError: (s: string) => void;
}): React.ReactElement {
  const S = useMessagesStyles();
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
  notice: string;
  narrow: boolean;
  onOpenRoom: (id: string) => void;
  onRefresh: () => void;
  onSend: () => void;
  onStartDm: () => void;
  onStartCall: (roomId: string, video: boolean) => void;
  onAttach: () => void;
  onLogout: () => void;
  setDraft: (s: string) => void;
  setDmTarget: (s: string) => void;
  setQuery: (s: string) => void;
};

/** Messages in the redesign (REPORT §3 + rendered mockup): the
 * room list on the left, the open thread on the right — both
 * visible at once, so opening a room never leaves the list. The
 * sidebar is dense edge-to-edge 64px rows (avatar, name, preview,
 * timestamp) with hairline separators instead of padded cards;
 * "New message" lives behind the plus button as a popover; the
 * thread groups bubbles into clusters (sender name + meta once
 * per cluster) under day separators and pins the composer to the
 * thread bottom. The header keeps the one Refresh (the mount +
 * Refresh reads stay the fallback when the host push feed is
 * absent). No Matrix branding here: the signed-in line shows the
 * Sevyn ID handle only, never the homeserver URL.
 *
 * Read state, honestly: `sevyn comms messages` carries no read
 * receipts, so an own message shows "Sent" (it is on the server
 * timeline — confirmed, not guessed) rather than a fabricated
 * "Read". True read receipts need a receipt verb — follow-up.
 *
 * Hover tint is not implemented: the host delivers no
 * pointer-hover events to Pressable, so a row cannot tint on
 * hover; the accent-tint selection is the live state. */
function MessagesTwoPane(props: MessagesTwoPaneProps): React.ReactElement {
  const S = useMessagesStyles();
  const { mode } = useTheme();
  // Search glyph: dark on light surfaces, white on dark ones (the
  // existing symbolDarkPath pattern, mode-aware — the same helper
  // Music uses). The plus glyph is white on the violet circle in
  // both modes (only symbols/plus.png is staged — there is no
  // symbols-dark/plus.png). Fabric Image takes a file:// URI.
  const searchGlyph = mode === "light" ? symbolDarkPath("search") : symbolPath("search");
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
  // Mobile (≤680px, the mockup's stacked panes): the sidebar is
  // full-width and shows the first 3 rows only; the thread stacks
  // below it.
  const shownRooms = props.narrow ? visibleRooms.slice(0, 3) : visibleRooms;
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
  // Group the open thread by day, then by consecutive sender
  // into a cluster: the day separator + sender name + meta render
  // once per group, not per bubble.
  type Cluster = { sender: string; mine: boolean; items: Msg[] };
  type DayGroup = { label: string; clusters: Cluster[] };
  const dayGroups: DayGroup[] = [];
  for (const m of props.messages) {
    const label = dayLabel(m.ts);
    let day = dayGroups[dayGroups.length - 1];
    if (!day || day.label !== label) {
      day = { label, clusters: [] };
      dayGroups.push(day);
    }
    const mine = m.sender === props.status.userId;
    const last = day.clusters[day.clusters.length - 1];
    if (last && last.sender === m.sender && last.mine === mine) {
      last.items.push(m);
    } else {
      day.clusters.push({ sender: m.sender, mine, items: [m] });
    }
  }

  return (
    <View style={props.narrow ? [S.messagesRoot, S.messagesRootNarrow] : S.messagesRoot}>
      <View style={props.narrow ? [S.listPane, S.listPaneNarrow] : S.listPane}>
        <View style={S.listHeader}>
          <View style={S.listHeaderRow}>
            <Text style={S.title}>Messages</Text>
            <Pressable style={S.headerRefreshButton} onPress={props.onRefresh}>
              <Text style={S.headerRefreshText}>Refresh</Text>
            </Pressable>
          </View>
          <Text style={S.loginLine} numberOfLines={1}>
            Logged in as {props.status.sevynIdHandle || props.status.userId}
          </Text>
        </View>
        <View style={S.searchWrap}>
          <View style={S.searchRow}>
            <Image
              source={{ uri: "file://" + searchGlyph }}
              style={{ width: 16, height: 16 }}
            />
            <TextInput
              style={S.searchInput}
              placeholder="Search conversations"
              value={props.query}
              onChangeText={props.setQuery}
            />
          </View>
          <Pressable style={S.plusButton} onPress={() => setNewMsgOpen((o) => !o)}>
            <Image
              source={{ uri: "file://" + symbolPath("plus") }}
              style={{ width: 16, height: 16 }}
            />
          </Pressable>
        </View>
        {newMsgOpen ? (
          <View style={S.newMsgPopoverWrap}>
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
          </View>
        ) : null}
        <ScrollView style={props.narrow ? S.listScrollNarrow : S.listScroll}>
          {shownRooms.length === 0 ? (
            <View style={S.listEmpty}>
              <Text style={S.note}>
                {needle
                  ? "No conversations match that search."
                  : "No conversations yet — they appear here after your first sync. Tap Refresh if you just logged in."}
              </Text>
            </View>
          ) : (
            shownRooms.map((r) => {
              const selected = r.roomId === props.roomId;
              const initial = (r.name || "?").charAt(0).toUpperCase();
              const unread = typeof r.unreadCount === "number" && r.unreadCount > 0;
              return (
                <View key={r.roomId}>
                  <Pressable
                    style={selected ? [S.roomRow, S.roomSelected] : S.roomRow}
                    onPress={() => props.onOpenRoom(r.roomId)}
                  >
                    <View
                      style={[S.avatar, { backgroundColor: avatarColorFor(r.roomId) }]}
                    >
                      <Text style={S.avatarText}>{initial}</Text>
                    </View>
                    <View style={S.roomTextCol}>
                      <View style={S.roomNameRow}>
                        <View style={{ flex: 1 }}>
                          <Text style={S.roomName} numberOfLines={1}>
                            {r.name}
                            {r.encrypted ? " · encrypted" : ""}
                          </Text>
                        </View>
                        {unread ? (
                          <View style={S.unreadBadge}>
                            <Text style={S.unreadBadgeText}>{r.unreadCount}</Text>
                          </View>
                        ) : null}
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
        </ScrollView>
        <View style={S.listFooter}>
          {props.error ? <Text style={S.error}>{props.error}</Text> : null}
          {props.notice ? <Text style={S.notice}>{props.notice}</Text> : null}
          <Pressable style={S.ghost} onPress={props.onLogout}>
            <Text style={S.ghostText}>Log out</Text>
          </Pressable>
        </View>
      </View>
      <View style={S.threadPane}>
        {selectedRoom ? (
          <React.Fragment>
            <View style={S.threadHeader}>
              <View style={S.threadHeaderTitle}>
                <Text style={S.name} numberOfLines={1}>
                  {selectedRoom.name}
                </Text>
                <Text style={S.threadHeaderSub}>
                  {selectedRoom.encrypted ? "End-to-end encrypted" : "Not encrypted"}
                  {" · "}
                  {selectedRoom.members.length}{" "}
                  {selectedRoom.members.length === 1 ? "member" : "members"}
                </Text>
              </View>
              <Pressable
                style={S.callButton}
                onPress={() => props.onStartCall(selectedRoom.roomId, false)}
              >
                <Text style={S.callButtonText}>Voice</Text>
              </Pressable>
              <Pressable
                style={S.callButton}
                onPress={() => props.onStartCall(selectedRoom.roomId, true)}
              >
                <Text style={S.callButtonText}>Video</Text>
              </Pressable>
            </View>
            <View style={S.hairline} />
            <ScrollView style={S.threadScroll}>
              <View style={S.threadContent}>
                {dayGroups.length === 0 ? (
                  <Text style={S.note}>No messages yet.</Text>
                ) : (
                  dayGroups.map((d, di) => (
                    <View key={d.label + "-" + di}>
                      <Text style={S.daySeparator}>{d.label}</Text>
                      {d.clusters.map((c) => {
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
                                (c.mine ? " · Sent" : "") +
                                (m.encrypted ? " · Encrypted" : "");
                              return (
                                <View
                                  key={m.eventId}
                                  style={c.mine ? S.bubbleMe : S.bubbleThem}
                                >
                                  <Text
                                    selectable
                                    style={c.mine ? S.bubbleTextMe : S.bubbleTextThem}
                                  >
                                    {decryptionBody(m)}
                                  </Text>
                                  {lastInCluster ? (
                                    <Text
                                      style={c.mine ? S.bubbleMetaMe : S.bubbleMetaThem}
                                    >
                                      {meta}
                                    </Text>
                                  ) : null}
                                </View>
                              );
                            })}
                          </View>
                        );
                      })}
                    </View>
                  ))
                )}
              </View>
            </ScrollView>
            <View style={S.hairline} />
            <View style={S.composerBar}>
              <Pressable style={S.attachButton} onPress={props.onAttach}>
                <Text style={S.attachButtonText}>+</Text>
              </Pressable>
              <TextInput
                style={S.composerInput}
                placeholder={"Message " + selectedRoom.name + "…"}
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

/** The notification open-room key (notification system): the
 * overlay sets `messages.openRoom` when the user taps a banner /
 * Center entry / the Messages dock tile with unread mail. The
 * Fabric port reads it through the host's own status store
 * (Sevyn.getStatus + Sevyn.onStatus) — the reconciler's
 * useSyncExternalStore(subscribeStatus) lives in sevyn-renderer,
 * which a Fabric bundle must not import. */
function useOpenRoomId(): string | null {
  const [snapshot, setSnapshot] = React.useState<{ [key: string]: string }>(() => {
    try {
      return typeof Sevyn.getStatus === "function" ? Sevyn.getStatus() : {};
    } catch {
      return {};
    }
  });
  React.useEffect(() => {
    if (typeof Sevyn.onStatus !== "function") return undefined;
    Sevyn.onStatus(() => {
      try {
        setSnapshot(Sevyn.getStatus());
      } catch {
        /* keep the last snapshot */
      }
    });
    return undefined;
  }, []);
  const v = snapshot["messages.openRoom"];
  return typeof v === "string" && v ? v : null;
}

export function Messages(): React.ReactElement {
  const S = useMessagesStyles();
  // Mobile (≤680px, the mockup's stacked panes): the window size
  // comes from the vendored Dimensions module, which the host
  // updates on resize — the root re-lays out when it changes.
  const { width } = useWindowDimensions();
  const narrow = width <= 680;
  const [status, setStatus] = React.useState<Status | null>(() => {
    const st = readStatus();
    Sevyn.log("COMMS app=messages loggedIn=" + (st && st.loggedIn ? "yes" : "no"));
    return st;
  });
  const [rooms, setRooms] = React.useState<Room[]>(() => readRooms());
  const [roomId, setRoomId] = React.useState<string | null>(null);
  const [messages, setMessages] = React.useState<Msg[]>([]);
  const [draft, setDraft] = React.useState<string>("");
  const [dmTarget, setDmTarget] = React.useState<string>("");
  const [query, setQuery] = React.useState<string>("");
  const [error, setError] = React.useState<string>("");
  const [notice, setNotice] = React.useState<string>("");

  // P4 push: subscribe to the host's comms timeline feed on mount
  // (the socket piece owns the host API) and re-read only the
  // changed room on each event — the room list entry via
  // `sevyn comms rooms` (there is no per-room list read) and the
  // open thread via `sevyn comms messages <room>` when the event's
  // room is the open one. The ref carries the open room into the
  // once-mounted callback; the cleanup unsubscribes on unmount.
  // No polling loop: when the host API is absent the typeof guard
  // leaves the mount + Refresh reads as the fallback. subscribeComms
  // THROWS when the daemon is unreachable, so the call is guarded —
  // a dead daemon must never blank the conversations list.
  const roomIdRef = React.useRef<string | null>(roomId);
  roomIdRef.current = roomId;
  React.useEffect(() => {
    const host = Sevyn as unknown as CommsHost;
    if (typeof host.subscribeComms !== "function") return undefined;
    let unsub: (() => void) | undefined;
    try {
      unsub = host.subscribeComms((ev) => {
        if (!ev || typeof ev.roomId !== "string" || !ev.roomId) return;
        Sevyn.log("COMMS event room=" + ev.roomId + " type=" + (ev.type || "?"));
        setRooms(readRooms());
        if (roomIdRef.current === ev.roomId) {
          setMessages(readMessages(ev.roomId));
        }
      });
    } catch (e) {
      Sevyn.log(
        "COMMS subscribe failed (push unavailable, mount + Refresh reads stand): " +
          (e instanceof Error ? e.message : String(e)),
      );
      return undefined;
    }
    return () => {
      if (unsub) unsub();
    };
  }, []);

  // Notification open-room (see useOpenRoomId): select the room
  // via the existing openRoom() and clear the key so it fires
  // once. If the room is not in the loaded list yet (login still
  // loading), leave the key — the effect re-runs when rooms load.
  const openRoomId = useOpenRoomId();
  React.useEffect(() => {
    if (!openRoomId) return;
    if (!rooms.some((r) => r.roomId === openRoomId)) return;
    openRoom(openRoomId);
    try {
      if (typeof Sevyn.setStatus === "function") Sevyn.setStatus("messages.openRoom", "");
    } catch {
      /* the key clears on the next mount if the set fails */
    }
    // openRoom is stable for this component (defined below).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRoomId, rooms]);

  function refresh(): void {
    const st = readStatus();
    setStatus(st);
    if (st && st.loggedIn) {
      const rs = readRooms();
      setRooms(rs);
      Sevyn.log("COMMS rooms=" + rs.length);
      if (roomId) setMessages(readMessages(roomId));
    }
  }

  function onLoggedIn(userId: string): void {
    setStatus(readStatus());
    const rs = readRooms();
    setRooms(rs);
    Sevyn.log("COMMS rooms=" + rs.length);
  }

  async function logout(): Promise<void> {
    await runCliAsync("sevyn comms logout");
    setStatus(readStatus());
    setRooms([]);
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
  // is empty.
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

  // Voice/Video from the thread header: the call itself is the
  // Calls app's verb (`sevyn comms call <roomId> --audio/--video`;
  // the daemon owns routing, MatrixRTC first, legacy fallback) —
  // Messages only launches it. A verb that lands while the
  // Chromium bridge is still warming fails fast with "media engine
  // still starting" — the boot warmup keeps running in the
  // background, so retry once after a short wait instead of showing
  // a dead button (the Calls startCallWith pattern). The in-call
  // UI lives in Calls: the notice says so on success.
  async function startCall(roomIdValue: string, video: boolean): Promise<void> {
    setError("");
    setNotice("");
    const flag = video ? "--video" : "--audio";
    const cmd = "sevyn comms call " + q(roomIdValue) + " " + flag;
    let data: { callId: string } | null;
    let callError: string | null;
    try {
      ({ data, error: callError } = await cliJsonResult<{ callId: string }>(cmd));
      if (!data && callError === "media engine still starting") {
        await new Promise((r) => setTimeout(r, 3000));
        ({ data, error: callError } = await cliJsonResult<{ callId: string }>(cmd));
      }
    } catch (e) {
      const msg = (e as { message?: unknown } | null)?.message;
      setError(typeof msg === "string" && msg ? msg : "Could not start the call.");
      return;
    }
    if (!data || !data.callId) {
      setError(callError || "Could not start the call.");
      return;
    }
    Sevyn.log("COMMS call=" + data.callId);
    setNotice("Calling — manage the call in the Calls app.");
  }

  function attach(): void {
    // No file-send verb exists yet: say so honestly instead of a
    // dead button (the Calls controlUnavailable pattern).
    setNotice("Attachments aren't available yet.");
  }

  // Logged-in Messages is the two-pane app; the scroll view below
  // serves the login form only.
  if (status && status.loggedIn) {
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
        notice={notice}
        narrow={narrow}
        onOpenRoom={openRoom}
        onRefresh={refresh}
        onSend={send}
        onStartDm={startDm}
        onStartCall={(id, v) => void startCall(id, v)}
        onAttach={attach}
        onLogout={logout}
        setDraft={setDraft}
        setDmTarget={setDmTarget}
        setQuery={setQuery}
      />
    );
  }

  return (
    <ScrollView style={S.page}>
      <Text style={S.title}>Messages</Text>
      <Text style={S.sub}>Messages — end-to-end encrypted.</Text>

      <LoginForm onLoggedIn={onLoggedIn} setError={setError} />
      {error ? <Text style={S.error}>{error}</Text> : null}
      <Text style={S.note}>Working titles — Kevon picks the final app names.</Text>
    </ScrollView>
  );
}
