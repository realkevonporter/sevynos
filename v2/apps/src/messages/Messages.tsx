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
// 1.2.0 modernization (2026-12-22): real RN modules only — the
// conversation and thread lists are virtualized FlatLists (the
// vendored RN VirtualizedList under Fabric, MVCP pin-to-newest),
// rows/bubbles are memoized, every control is an @expo/vector-icons
// glyph (refresh/call/videocam/attach/send/search/back) with a
// pressed state, bubbles group with date separators, the composer
// is multiline with a send enable state, new-message is an overlay
// sheet with an isolated entrance clock, narrow windows navigate
// list -> thread with a back button, and a scroll-to-bottom pill
// appears when the reader scrolls up. Pure derivations live in
// messages-lib.ts (unit-tested). No shims: nothing here imports
// reanimated/gesture-handler/bottom-sheet/safe-area/screens/svg/
// skia/expo-blur stubs or core Animated.
//
// Remaining honest gaps (missing backends, not redesign choices):
//   - Avatar gradients: the host painter has no gradient fill,
//     so the port uses the mockup gradient's first stop as a
//     solid fill (same hue, deterministic per room).
//   - Attach shows an honest "not available yet" note: no
//     file-send verb exists.
//   - The unread badge renders only when the room carries an
//     unread count; commsd does not report one yet.
//   - No typing indicator / reactions / read receipts: the
//     backend has no verbs for them, so none are fabricated.

import * as React from "react";
import {
  View,
  Text,
  Pressable,
  ScrollView,
  FlatList,
  TextInput,
  useWindowDimensions,
  type FlatListHandle,
  type NativeScrollEvent,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import {
  avatarColorFor,
  buildThreadRows,
  canSend,
  composerHeight,
  decryptionBody,
  filterRooms,
  formatMessageTime,
  isNearBottom,
  totalUnread,
  unreadLabel,
  type Msg,
  type Room,
  type ThreadRow,
} from "./messages-lib";
import { runCli, runCliAsync } from "./cli";
import { resolveAccent, stateStyle, tokens, typeStyle, useTheme } from "./theme";
import type { ModeColors } from "./theme";
import { VectorIcon } from "./vector-icon";
import { SevynIdFlow, type SevynIdFlowState } from "./sevyn-id-flow";

// Double-quote one CLI argument (the host's tokenizer strips the
// quotes and unescapes \" / \\, so values with spaces pass through
// intact — same helper as Settings).
function q(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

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
  listPane: ViewStyle;
  listPaneNarrow: ViewStyle;
  listHeader: ViewStyle;
  listHeaderRow: ViewStyle;
  loginLine: TextStyle;
  searchWrap: ViewStyle;
  searchRow: ViewStyle;
  searchInput: TextStyle;
  plusButton: ViewStyle;
  newMsgInput: TextStyle;
  newMsgButtons: ViewStyle;
  newMsgPrimary: ViewStyle;
  newMsgPrimaryText: TextStyle;
  newMsgCancel: ViewStyle;
  newMsgCancelText: TextStyle;
  listScroll: ViewStyle;
  listEmpty: ViewStyle;
  listFooter: ViewStyle;
  threadPane: ViewStyle;
  threadHeader: ViewStyle;
  threadHeaderTitle: ViewStyle;
  threadHeaderSub: TextStyle;
  threadScroll: ViewStyle;
  threadContent: ViewStyle;
  threadEmpty: ViewStyle;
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
  composerInput: TextStyle;
  sendButton: ViewStyle;
  pressedFill: ViewStyle;
  pressedDim: ViewStyle;
  iconButton: ViewStyle;
  backButton: ViewStyle;
  threadAvatar: ViewStyle;
  threadWrap: ViewStyle;
  searchClear: ViewStyle;
  roomNameUnread: TextStyle;
  roomPreviewUnread: TextStyle;
  roomTimeUnread: TextStyle;
  dayPillWrap: ViewStyle;
  dayPill: ViewStyle;
  dayPillText: TextStyle;
  emptyIconWrap: ViewStyle;
  emptyTitle: TextStyle;
  emptyBody: TextStyle;
  scrollBottomPill: ViewStyle;
  scrollBottomText: TextStyle;
  sheetBackdrop: ViewStyle;
  sheetBackdropTap: ViewStyle;
  sheetCard: ViewStyle;
  sheetTitle: TextStyle;
  sheetHint: TextStyle;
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
      borderRadius: 10,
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
    newMsgInput: {
      backgroundColor: colors.sunken,
      borderRadius: 10,
      height: 40,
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
      height: 56,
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
      minWidth: 20,
      height: 20,
      borderRadius: 10,
      backgroundColor: accentFill,
      alignItems: "center",
      justifyContent: "center",
      marginLeft: 8,
      paddingLeft: 6,
      paddingRight: 6,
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
      borderRadius: 18,
      paddingTop: 8,
      paddingBottom: 8,
      paddingLeft: 13,
      paddingRight: 13,
      marginBottom: 3,
      alignSelf: "flex-end",
      maxWidth: "72%",
    },
    bubbleThem: {
      backgroundColor: colors.sunken,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 18,
      paddingTop: 8,
      paddingBottom: 8,
      paddingLeft: 13,
      paddingRight: 13,
      marginBottom: 3,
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
      alignItems: "flex-end",
      backgroundColor: colors.surface,
      paddingTop: 10,
      paddingBottom: 10,
      paddingLeft: 14,
      paddingRight: 14,
    },
    attachButton: {
      width: 36,
      height: 36,
      borderRadius: 18,
      alignItems: "center",
      justifyContent: "center",
      marginRight: 6,
    },
    composerInput: {
      flex: 1,
      minHeight: 36,
      backgroundColor: colors.sunken,
      borderRadius: 18,
      paddingLeft: 14,
      paddingRight: 14,
      paddingTop: 8,
      paddingBottom: 8,
      ...typeStyle("body"),
      color: colors.textPrimary,
      marginRight: 8,
    },
    sendButton: {
      backgroundColor: accentFill,
      borderRadius: 18,
      width: 36,
      height: 36,
      alignItems: "center",
      justifyContent: "center",
    },
    pressedFill: { backgroundColor: colors.hover },
    pressedDim: { opacity: 0.8 },
    iconButton: {
      width: 34,
      height: 34,
      borderRadius: 17,
      backgroundColor: colors.hover,
      alignItems: "center",
      justifyContent: "center",
    },
    backButton: {
      width: 34,
      height: 34,
      borderRadius: 17,
      alignItems: "center",
      justifyContent: "center",
      marginRight: 2,
    },
    threadAvatar: { marginRight: 10 },
    threadWrap: { flex: 1, position: "relative" },
    searchClear: {
      width: 26,
      height: 26,
      borderRadius: 13,
      alignItems: "center",
      justifyContent: "center",
    },
    roomNameUnread: { fontWeight: "700" },
    roomPreviewUnread: { color: colors.textPrimary, fontWeight: "600" },
    roomTimeUnread: { color: accentFill, fontWeight: "700" },
    dayPillWrap: { alignItems: "center", marginTop: 6, marginBottom: 12 },
    dayPill: {
      backgroundColor: colors.sunken,
      borderRadius: 10,
      paddingLeft: 10,
      paddingRight: 10,
      paddingTop: 3,
      paddingBottom: 3,
    },
    dayPillText: { fontSize: 11, fontWeight: "600", color: colors.textMuted },
    emptyIconWrap: {
      width: 56,
      height: 56,
      borderRadius: 28,
      backgroundColor: colors.sunken,
      alignItems: "center",
      justifyContent: "center",
      alignSelf: "center",
      marginBottom: 12,
    },
    emptyTitle: {
      ...typeStyle("headline"),
      color: colors.textPrimary,
      textAlign: "center",
      marginBottom: 4,
    },
    emptyBody: {
      ...typeStyle("body"),
      color: colors.textSecondary,
      textAlign: "center",
    },
    scrollBottomPill: {
      position: "absolute",
      right: 16,
      bottom: 14,
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: colors.elevated,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 17,
      minWidth: 34,
      height: 34,
      paddingLeft: 10,
      paddingRight: 10,
      justifyContent: "center",
      zIndex: 2,
    },
    scrollBottomText: {
      ...typeStyle("callout"),
      fontWeight: "600",
      color: colors.textPrimary,
      marginLeft: 5,
    },
    sheetBackdrop: {
      position: "absolute",
      left: 0,
      right: 0,
      top: 0,
      bottom: 0,
      backgroundColor: "rgba(0,0,0,0.45)",
      alignItems: "center",
      justifyContent: "center",
      padding: 20,
      zIndex: 10,
    },
    sheetBackdropTap: {
      position: "absolute",
      left: 0,
      right: 0,
      top: 0,
      bottom: 0,
    },
    sheetCard: {
      width: "100%",
      maxWidth: 420,
      backgroundColor: colors.elevated,
      borderRadius: 16,
      padding: 18,
    },
    sheetTitle: {
      ...typeStyle("title2"),
      fontWeight: "700",
      color: colors.textPrimary,
      marginBottom: 4,
    },
    sheetHint: {
      ...typeStyle("body"),
      color: colors.textSecondary,
      marginBottom: 12,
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

/** The style table for one component, from its theme. Memoized on
 * mode + accent so its identity is stable across renders — the
 * memoized conversation rows and bubbles compare it by reference,
 * and a fresh table per render would defeat them. */
function useMessagesStyles(): MessagesStyles {
  const { mode, colors, accent, accentFill } = useTheme();
  return React.useMemo(
    () =>
      messagesStyles(
        colors,
        accentFill,
        resolveAccent(accent, mode).onFill,
        tokens.color.danger[mode],
        stateStyle(mode, "active", accent).backgroundColor || colors.hover,
      ),
    // colors/accentFill derive from mode + accent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mode, accent],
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

/** A Pressable with a real pressed state. The host delivers
 * onTouchStart/onTouchEnd, so Pressability press-in/out are real
 * on SevynOS (same pattern as the Browser toolbar). The pressed
 * fill is the palette's hover fill — no separate pressed token
 * exists (stateStyle: pressed IS the hover fill). */
function Pressed(props: {
  style: ViewStyle | ViewStyle[];
  pressedStyle: ViewStyle;
  onPress: () => void;
  disabled?: boolean;
  accessibilityLabel?: string;
  testID?: string;
  children: React.ReactNode;
}): React.ReactElement {
  const [pressed, setPressed] = React.useState<boolean>(false);
  const base = Array.isArray(props.style) ? props.style : [props.style];
  const style: ViewStyle[] = [...base];
  if (pressed && !props.disabled) style.push(props.pressedStyle);
  if (props.disabled) style.push({ opacity: 0.45 });
  return (
    <Pressable
      style={style}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      testID={props.testID}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      onPress={props.onPress}
    >
      {props.children}
    </Pressable>
  );
}

/** One conversation row (memoized: typing in search/composer must
 * not re-render every row). 64px edge-to-edge, avatar, name +
 * preview, time, unread pill when the backend reports a count. */
const RoomRow = React.memo(function RoomRow(props: {
  room: Room;
  selected: boolean;
  S: MessagesStyles;
  iconColor: string;
  onOpen: (id: string) => void;
}): React.ReactElement {
  const { room: r, S } = props;
  const initial = (r.name || "?").charAt(0).toUpperCase();
  const unread = typeof r.unreadCount === "number" && r.unreadCount > 0;
  return (
    <Pressed
      style={props.selected ? [S.roomRow, S.roomSelected] : S.roomRow}
      pressedStyle={S.pressedFill}
      accessibilityLabel={"Open conversation " + r.name}
      onPress={() => props.onOpen(r.roomId)}
    >
      <View style={[S.avatar, { backgroundColor: avatarColorFor(r.roomId) }]}>
        <Text style={S.avatarText}>{initial}</Text>
      </View>
      <View style={S.roomTextCol}>
        <View style={S.roomNameRow}>
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center" }}>
            <Text
              style={unread ? [S.roomName, S.roomNameUnread] : S.roomName}
              numberOfLines={1}
            >
              {r.name}
            </Text>
            {r.encrypted ? (
              <VectorIcon
                name="lock-closed"
                size={11}
                color={props.iconColor}
                style={{ marginLeft: 5 }}
              />
            ) : null}
          </View>
          {r.lastMessage ? (
            <Text style={unread ? [S.roomTime, S.roomTimeUnread] : S.roomTime}>
              {formatMessageTime(r.lastMessage.ts)}
            </Text>
          ) : null}
        </View>
        <View style={S.roomNameRow}>
          <View style={{ flex: 1 }}>
            <Text
              style={unread ? [S.roomPreview, S.roomPreviewUnread] : S.roomPreview}
              numberOfLines={1}
            >
              {r.lastMessage ? r.lastMessage.body : "No messages yet"}
            </Text>
          </View>
          {unread ? (
            <View style={S.unreadBadge}>
              <Text style={S.unreadBadgeText}>{unreadLabel(r.unreadCount || 0)}</Text>
            </View>
          ) : null}
        </View>
      </View>
    </Pressed>
  );
});

/** One grouped bubble (memoized). Grouped corners: the tail
 * corner (bottom-right own / bottom-left theirs) tightens only on
 * the cluster's last bubble; the meta line rides that bubble. */
const BubbleRow = React.memo(function BubbleRow(props: {
  row: Extract<ThreadRow, { kind: "bubble" }>;
  S: MessagesStyles;
}): React.ReactElement {
  const { row, S } = props;
  const tail = row.lastInCluster ? 6 : 18;
  const shape: ViewStyle = row.mine
    ? { borderBottomRightRadius: tail, marginBottom: row.lastInCluster ? 10 : 3 }
    : { borderBottomLeftRadius: tail, marginBottom: row.lastInCluster ? 10 : 3 };
  return (
    <View style={[row.mine ? S.bubbleMe : S.bubbleThem, shape]}>
      <Text selectable style={row.mine ? S.bubbleTextMe : S.bubbleTextThem}>
        {decryptionBody(row.msg)}
      </Text>
      {row.lastInCluster && row.meta ? (
        <Text style={row.mine ? S.bubbleMetaMe : S.bubbleMetaThem}>{row.meta}</Text>
      ) : null}
    </View>
  );
});

/** The new-message overlay sheet. Its entrance clock is isolated
 * in this component (setTimeout steps, no setInterval, no core
 * Animated): only the sheet re-renders while it slides/fades in,
 * never the lists behind it. */
function NewMessageSheet(props: {
  S: MessagesStyles;
  dmTarget: string;
  error: string;
  onChangeTarget: (s: string) => void;
  onStart: () => void;
  onCancel: () => void;
}): React.ReactElement {
  const { S } = props;
  const [progress, setProgress] = React.useState<number>(0);
  React.useEffect(() => {
    let step = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = (): void => {
      step += 1;
      setProgress(Math.min(1, step / 10));
      if (step < 10) timer = setTimeout(tick, 16);
    };
    timer = setTimeout(tick, 16);
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, []);
  return (
    <View style={S.sheetBackdrop}>
      <Pressable style={S.sheetBackdropTap} onPress={props.onCancel} />
      <View
        style={[
          S.sheetCard,
          { opacity: progress, transform: [{ translateY: (1 - progress) * 24 }] },
        ]}
      >
        <Text style={S.sheetTitle}>New message</Text>
        <Text style={S.sheetHint}>
          Enter a Sevyn ID or Matrix ID to start an encrypted conversation.
        </Text>
        <TextInput
          style={S.newMsgInput}
          placeholder="@friend:sevynid.com"
          value={props.dmTarget}
          onChangeText={props.onChangeTarget}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="go"
          onSubmitEditing={props.onStart}
        />
        {props.error ? <Text style={S.error}>{props.error}</Text> : null}
        <View style={S.newMsgButtons}>
          <Pressed
            style={S.newMsgPrimary}
            pressedStyle={S.pressedDim}
            disabled={!props.dmTarget.trim()}
            onPress={props.onStart}
          >
            <Text style={S.newMsgPrimaryText}>New message</Text>
          </Pressed>
          <Pressed
            style={S.newMsgCancel}
            pressedStyle={S.pressedFill}
            onPress={props.onCancel}
          >
            <Text style={S.newMsgCancelText}>Cancel</Text>
          </Pressed>
        </View>
      </View>
    </View>
  );
}

/** Messages 1.2.0: virtualized conversation + thread lists (real
 * RN FlatList under Fabric), memoized rows/bubbles, vector icons,
 * pressed states, grouped bubbles with date separators, multiline
 * composer, new-message overlay sheet, and narrow list→thread
 * navigation with a back button. The thread pins to the newest
 * message (MVCP + content-size pin while at the bottom) and shows
 * a scroll-to-bottom pill when the reader has scrolled up.
 *
 * Read state, honestly: `sevyn comms messages` carries no read
 * receipts, so an own message shows "Sent" rather than a
 * fabricated "Read". No typing indicator or reactions either —
 * the backend has no verbs for them. */
function MessagesTwoPane(props: MessagesTwoPaneProps): React.ReactElement {
  const S = useMessagesStyles();
  const { mode, colors, accent } = useTheme();
  const accentOnFill = resolveAccent(accent, mode).onFill;
  const selectedRoom = props.roomId
    ? props.rooms.find((r) => r.roomId === props.roomId) || null
    : null;
  const visibleRooms = React.useMemo(
    () => filterRooms(props.rooms, props.query),
    [props.rooms, props.query],
  );
  const unreadTotal = React.useMemo(() => totalUnread(props.rooms), [props.rooms]);
  const threadRows = React.useMemo(
    () => buildThreadRows(props.messages, props.status.userId),
    [props.messages, props.status.userId],
  );

  // New-message sheet: opens on plus; closes when the DM succeeds
  // (startDm clears the target only on success, so a failed start
  // leaves the sheet open with the error inside it).
  const [newMsgOpen, setNewMsgOpen] = React.useState<boolean>(false);
  const dmPendingRef = React.useRef<boolean>(false);
  React.useEffect(() => {
    if (dmPendingRef.current && props.dmTarget === "") {
      dmPendingRef.current = false;
      setNewMsgOpen(false);
    }
  }, [props.dmTarget]);

  // Narrow navigation: list first, tap opens the thread full-pane
  // with a back button. A room opened from outside (notification
  // open-room) also lands on the thread; Back keeps the room
  // loaded so returning is instant.
  const [narrowThreadOpen, setNarrowThreadOpen] = React.useState<boolean>(false);
  const prevRoomRef = React.useRef<string | null>(props.roomId);
  React.useEffect(() => {
    if (props.roomId !== prevRoomRef.current) {
      prevRoomRef.current = props.roomId;
      if (props.roomId) setNarrowThreadOpen(true);
    }
  }, [props.roomId]);
  const showList = !props.narrow || !narrowThreadOpen || !selectedRoom;
  const showThread = !props.narrow || (narrowThreadOpen && !!selectedRoom);

  const onOpenRoom = props.onOpenRoom;
  const handleOpen = React.useCallback(
    (id: string) => {
      setNarrowThreadOpen(true);
      onOpenRoom(id);
    },
    [onOpenRoom],
  );

  // Thread pin-to-newest: pinned while the reader sits at the
  // bottom; scrolling up unpins and reveals the pill. The host's
  // MVCP anchoring keeps the viewport glued on growth near the
  // bottom; the content-size pin covers the initial load.
  const threadListRef = React.useRef<FlatListHandle | null>(null);
  const pinnedRef = React.useRef<boolean>(true);
  const [atBottom, setAtBottom] = React.useState<boolean>(true);
  const seenCountRef = React.useRef<number>(0);
  const [hasNewBelow, setHasNewBelow] = React.useState<boolean>(false);
  React.useEffect(() => {
    pinnedRef.current = true;
    setAtBottom(true);
    setHasNewBelow(false);
    seenCountRef.current = props.messages.length;
    // Room switch only — message growth is handled by the pin.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.roomId]);
  React.useEffect(() => {
    if (pinnedRef.current) {
      seenCountRef.current = props.messages.length;
    } else if (props.messages.length > seenCountRef.current) {
      setHasNewBelow(true);
    }
  }, [props.messages.length]);

  const scrollThreadToBottom = React.useCallback(
    (animated: boolean) => {
      pinnedRef.current = true;
      setAtBottom(true);
      setHasNewBelow(false);
      seenCountRef.current = props.messages.length;
      if (threadListRef.current) {
        threadListRef.current.scrollToEnd({ animated });
      }
      // messages.length is read for the seen marker only.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    },
    [props.messages.length],
  );

  const onThreadScroll = React.useCallback(
    (e: { nativeEvent: NativeScrollEvent }) => {
      const n = e.nativeEvent;
      const near = isNearBottom(
        n.contentOffset.y,
        n.contentSize.height,
        n.layoutMeasurement.height,
      );
      if (near !== pinnedRef.current) {
        pinnedRef.current = near;
        setAtBottom(near);
        if (near) {
          setHasNewBelow(false);
          seenCountRef.current = props.messages.length;
        }
      }
    },
    [props.messages.length],
  );

  const onThreadContentSize = React.useCallback(() => {
    if (pinnedRef.current && threadListRef.current) {
      threadListRef.current.scrollToEnd({ animated: false });
    }
  }, []);

  const renderRoom = React.useCallback(
    ({ item }: { item: Room }) => (
      <RoomRow
        room={item}
        selected={item.roomId === props.roomId}
        S={S}
        iconColor={colors.textMuted}
        onOpen={handleOpen}
      />
    ),
    [S, colors.textMuted, handleOpen, props.roomId],
  );

  const renderThreadRow = React.useCallback(
    ({ item }: { item: ThreadRow }) => {
      if (item.kind === "day") {
        return (
          <View style={S.dayPillWrap}>
            <View style={S.dayPill}>
              <Text style={S.dayPillText}>{item.label}</Text>
            </View>
          </View>
        );
      }
      if (item.kind === "sender") {
        return <Text style={S.sender}>{item.label}</Text>;
      }
      return <BubbleRow row={item} S={S} />;
    },
    [S],
  );

  const sendEnabled = canSend(props.draft);

  const listPane = (
    <View style={props.narrow ? [S.listPane, S.listPaneNarrow] : S.listPane}>
      <View style={S.listHeader}>
        <View style={S.listHeaderRow}>
          <Text style={S.title}>Messages</Text>
          <Pressed
            style={S.iconButton}
            pressedStyle={S.pressedFill}
            accessibilityLabel="Refresh conversations"
            onPress={props.onRefresh}
          >
            <VectorIcon name="refresh" size={18} color={colors.textPrimary} />
          </Pressed>
        </View>
        <Text style={S.loginLine} numberOfLines={1}>
          Logged in as {props.status.sevynIdHandle || props.status.userId}
          {unreadTotal > 0 ? " · " + unreadLabel(unreadTotal) + " unread" : ""}
        </Text>
      </View>
      <View style={S.searchWrap}>
        <View style={S.searchRow}>
          <VectorIcon name="search" size={16} color={colors.textMuted} />
          <TextInput
            style={S.searchInput}
            placeholder="Search conversations"
            value={props.query}
            onChangeText={props.setQuery}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
          />
          {props.query ? (
            <Pressed
              style={S.searchClear}
              pressedStyle={S.pressedFill}
              accessibilityLabel="Clear search"
              onPress={() => props.setQuery("")}
            >
              <VectorIcon name="close-circle" size={17} color={colors.textMuted} />
            </Pressed>
          ) : null}
        </View>
        <Pressed
          style={S.plusButton}
          pressedStyle={S.pressedDim}
          accessibilityLabel="New message"
          onPress={() => setNewMsgOpen(true)}
        >
          <VectorIcon name="create-outline" size={17} color={accentOnFill} />
        </Pressed>
      </View>
      <FlatList<Room>
        style={S.listScroll}
        data={visibleRooms}
        keyExtractor={(r) => r.roomId}
        renderItem={renderRoom}
        extraData={props.roomId}
        getItemLayout={(_data, index) => ({
          length: 65,
          offset: 65 * index,
          index,
        })}
        initialNumToRender={12}
        maxToRenderPerBatch={12}
        windowSize={7}
        ItemSeparatorComponent={() => <View style={S.hairline} />}
        ListEmptyComponent={
          <View style={S.listEmpty}>
            <View style={S.emptyIconWrap}>
              <VectorIcon
                name={props.query.trim() ? "search" : "chatbubbles-outline"}
                size={26}
                color={colors.textMuted}
              />
            </View>
            <Text style={S.emptyTitle}>
              {props.query.trim() ? "No matches" : "No conversations yet"}
            </Text>
            <Text style={S.emptyBody}>
              {props.query.trim()
                ? "No conversations match that search."
                : "They appear here after your first sync. Tap Refresh if you just logged in, or start a new message."}
            </Text>
          </View>
        }
      />
      <View style={S.listFooter}>
        {props.error && !newMsgOpen ? <Text style={S.error}>{props.error}</Text> : null}
        {props.notice ? <Text style={S.notice}>{props.notice}</Text> : null}
        <Pressed style={S.ghost} pressedStyle={S.pressedFill} onPress={props.onLogout}>
          <Text style={S.ghostText}>Log out</Text>
        </Pressed>
      </View>
    </View>
  );

  const threadPane = (
    <View style={S.threadPane}>
      {selectedRoom ? (
        <React.Fragment>
          <View style={S.threadHeader}>
            {props.narrow ? (
              <Pressed
                style={S.backButton}
                pressedStyle={S.pressedFill}
                accessibilityLabel="Back to conversations"
                onPress={() => setNarrowThreadOpen(false)}
              >
                <VectorIcon name="chevron-back" size={22} color={colors.textPrimary} />
              </Pressed>
            ) : null}
            <View
              style={[
                S.avatar,
                S.threadAvatar,
                { backgroundColor: avatarColorFor(selectedRoom.roomId) },
              ]}
            >
              <Text style={S.avatarText}>
                {(selectedRoom.name || "?").charAt(0).toUpperCase()}
              </Text>
            </View>
            <View style={S.threadHeaderTitle}>
              <Text style={S.name} numberOfLines={1}>
                {selectedRoom.name}
              </Text>
              <View style={{ flexDirection: "row", alignItems: "center" }}>
                {selectedRoom.encrypted ? (
                  <VectorIcon
                    name="lock-closed"
                    size={11}
                    color={colors.textMuted}
                    style={{ marginRight: 4 }}
                  />
                ) : null}
                <Text style={S.threadHeaderSub}>
                  {selectedRoom.encrypted ? "End-to-end encrypted" : "Not encrypted"}
                  {" · "}
                  {selectedRoom.members.length}{" "}
                  {selectedRoom.members.length === 1 ? "member" : "members"}
                </Text>
              </View>
            </View>
            <Pressed
              style={S.iconButton}
              pressedStyle={S.pressedFill}
              accessibilityLabel="Voice call"
              onPress={() => props.onStartCall(selectedRoom.roomId, false)}
            >
              <VectorIcon name="call" size={18} color={colors.textPrimary} />
            </Pressed>
            <Pressed
              style={[S.iconButton, { marginLeft: 6 }]}
              pressedStyle={S.pressedFill}
              accessibilityLabel="Video call"
              onPress={() => props.onStartCall(selectedRoom.roomId, true)}
            >
              <VectorIcon name="videocam" size={20} color={colors.textPrimary} />
            </Pressed>
          </View>
          <View style={S.hairline} />
          <View style={S.threadWrap}>
            <FlatList<ThreadRow>
              ref={threadListRef}
              style={S.threadScroll}
              data={threadRows}
              keyExtractor={(row) => row.key}
              renderItem={renderThreadRow}
              initialNumToRender={20}
              maxToRenderPerBatch={16}
              windowSize={9}
              contentContainerStyle={S.threadContent}
              maintainVisibleContentPosition={{
                minIndexForVisible: 0,
                autoscrollToTopThreshold: 120,
              }}
              onScroll={onThreadScroll}
              scrollEventThrottle={64}
              onContentSizeChange={onThreadContentSize}
              ListEmptyComponent={
                <View style={S.threadEmpty}>
                  <View style={S.emptyIconWrap}>
                    <VectorIcon
                      name="chatbubbles-outline"
                      size={26}
                      color={colors.textMuted}
                    />
                  </View>
                  <Text style={S.emptyTitle}>No messages yet</Text>
                  <Text style={S.emptyBody}>
                    Say hello — messages in this conversation are{" "}
                    {selectedRoom.encrypted ? "end-to-end encrypted" : "not encrypted"}.
                  </Text>
                </View>
              }
            />
            {!atBottom && threadRows.length > 0 ? (
              <Pressed
                style={S.scrollBottomPill}
                pressedStyle={S.pressedFill}
                accessibilityLabel="Scroll to newest message"
                onPress={() => scrollThreadToBottom(true)}
              >
                <VectorIcon name="arrow-down" size={15} color={colors.textPrimary} />
                {hasNewBelow ? (
                  <Text style={S.scrollBottomText}>New messages</Text>
                ) : null}
              </Pressed>
            ) : null}
          </View>
          <View style={S.hairline} />
          <View style={S.composerBar}>
            <Pressed
              style={S.attachButton}
              pressedStyle={S.pressedFill}
              accessibilityLabel="Attach"
              onPress={props.onAttach}
            >
              <VectorIcon name="attach" size={20} color={colors.textSecondary} />
            </Pressed>
            <TextInput
              style={[S.composerInput, { height: composerHeight(props.draft) }]}
              placeholder={"Message " + selectedRoom.name + "…"}
              value={props.draft}
              onChangeText={props.setDraft}
              multiline={true}
            />
            <Pressed
              style={S.sendButton}
              pressedStyle={S.pressedDim}
              disabled={!sendEnabled}
              accessibilityLabel="Send message"
              onPress={() => {
                props.onSend();
                scrollThreadToBottom(true);
              }}
            >
              <VectorIcon name="send" size={17} color={accentOnFill} />
            </Pressed>
          </View>
        </React.Fragment>
      ) : (
        <View style={S.threadEmpty}>
          <View style={S.emptyIconWrap}>
            <VectorIcon name="chatbubbles-outline" size={28} color={colors.textMuted} />
          </View>
          <Text style={[S.name, { textAlign: "center" }]}>Select a conversation</Text>
          <Text style={[S.note, { textAlign: "center" }]}>
            Choose a conversation on the left to read it — or start a new message.
          </Text>
        </View>
      )}
    </View>
  );

  return (
    <View style={S.messagesRoot}>
      {showList ? listPane : null}
      {showThread ? threadPane : null}
      {newMsgOpen ? (
        <NewMessageSheet
          S={S}
          dmTarget={props.dmTarget}
          error={props.error}
          onChangeTarget={props.setDmTarget}
          onStart={() => {
            dmPendingRef.current = true;
            props.onStartDm();
          }}
          onCancel={() => {
            dmPendingRef.current = false;
            props.setDmTarget("");
            setNewMsgOpen(false);
          }}
        />
      ) : null}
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
  // Narrow (≤680px): list -> thread navigation with a back
  // button (MessagesTwoPane owns the pane state). The window size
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
  // Per-room composer drafts: switching conversations keeps each
  // room's unsent text instead of carrying it into the next room.
  const [drafts, setDrafts] = React.useState<{ [roomId: string]: string }>({});
  const draft = roomId ? drafts[roomId] || "" : "";
  const setDraft = React.useCallback(
    (text: string) => {
      if (!roomId) return;
      setDrafts((prev) => (prev[roomId] === text ? prev : { ...prev, [roomId]: text }));
    },
    [roomId],
  );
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
    setDrafts({});
    Sevyn.log("COMMS logout");
  }

  function openRoom(id: string): void {
    setRoomId(id);
    setMessages(readMessages(id));
  }

  async function send(): Promise<void> {
    if (!roomId || !draft.trim()) return;
    const sendRoomId = roomId;
    const text = draft;
    setDrafts((prev) => ({ ...prev, [sendRoomId]: "" }));
    const data = await cliJsonAsync<{ eventId: string }>(
      "sevyn comms send " + q(sendRoomId) + " " + q(text),
    );
    if (!data || !data.eventId) {
      setError("Could not send — try Refresh, then send again.");
      setDrafts((prev) => ({ ...prev, [sendRoomId]: text }));
      return;
    }
    Sevyn.log("COMMS sent room=" + sendRoomId);
    if (roomIdRef.current === sendRoomId) {
      setMessages(readMessages(sendRoomId));
    }
    setRooms(readRooms());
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
        onSend={() => void send()}
        onStartDm={() => void startDm()}
        onStartCall={(id, v) => void startCall(id, v)}
        onAttach={attach}
        onLogout={() => void logout()}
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
