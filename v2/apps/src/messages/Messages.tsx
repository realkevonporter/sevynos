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
// 1.3.0 (2026-12-22): attachments + voice notes + emoji picker.
// Attach opens a file-browser sheet over `sevyn files list` and
// sends via `sevyn comms send-file`; media bubbles download via
// `sevyn comms download` (image preview, file/video saved-path,
// audio/voice playback via `sevyn music play/stop`); the mic
// records via `sevyn music record` with preview before send.
// Pin-to-newest was explicit scrollToEnd only in 1.3.0 and did
// not hold on device (Kevon 2026-12-22): the first pin landed
// short while cells measured, its onScroll unpinned, and the
// growth/content-size follow never fired again. 1.3.1 pins like
// Tokrah chat: the thread is LegendList declaring
// maintainVisibleContentPosition + alignItemsAtEnd (list-scroll
// initial pin + content-size follow + host MVCP near-bottom
// anchoring), explicit scrollToEnd stays, and only a real
// scroll-up (offset moving up) unpins.
// 1.3.2 (2026-12-23): attachment bubbles open. A tap downloads
// (cached) then Sevyn.launchApp opens the file in its app —
// file-associations by extension with a kind fallback (video ->
// Video, photo -> Photos), the same path Files uses. Before
// this, a video/file tap only downloaded and showed the saved
// path and a photo preview had no tap handler at all, so
// nothing could be opened from the thread (Kevon 2026-12-23).
//
// 1.2.0 modernization (2026-12-22): real RN modules only — the
// conversation and thread lists are virtualized FlatLists (the
// vendored RN VirtualizedList under Fabric),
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
//   - The unread badge renders only when the room carries an
//     unread count; commsd does not report one yet.
//   - No typing indicator / reactions / read receipts: the
//     backend has no verbs for them, so none are fabricated.

import * as React from "react";
import {
  View,
  Text,
  Image,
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
import { LegendList } from "@legendapp/list";
import {
  EMOJI_CATEGORIES,
  VOICE_MAX_MS,
  attachmentKind,
  attachmentKindFallbackApp,
  avatarColorFor,
  buildThreadRows,
  canSend,
  composerHeight,
  decryptionBody,
  filterRooms,
  formatBytes,
  formatDuration,
  formatMessageTime,
  isAttachment,
  isNearBottom,
  joinPath,
  messageDurationMs,
  parentPath,
  parseFilesList,
  pinDecision,
  totalUnread,
  unreadLabel,
  waveformBars,
  type FileEntry,
  type Msg,
  type Room,
  type ThreadRow,
} from "./messages-lib";
import { runCli, runCliAsync } from "./cli";
import { appForPath } from "./file-associations";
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

/** `sevyn comms download <room> <eventId>` reply: the daemon
 * fetches + decrypts the media into its local cache and reports
 * the path. The UI only ever touches that local path. */
type DownloadResult = {
  ok: boolean;
  path: string;
  msgtype: string | null;
  body: string | null;
  mimetype: string | null;
  size: number | null;
  voice: boolean;
  durationMs: number | null;
};

// Downloaded media paths by room+event, for the app's lifetime:
// the virtualized thread unmounts bubbles as they scroll away,
// and re-downloading on every remount would hammer the daemon.
// The daemon cache file is the durable copy; this is just the
// path memo.
const downloadCache = new Map<string, string>();

async function downloadAttachment(
  roomId: string,
  eventId: string,
): Promise<{ path: string | null; error: string | null }> {
  const key = roomId + "\n" + eventId;
  const cached = downloadCache.get(key);
  if (cached) return { path: cached, error: null };
  const { data, error } = await cliJsonResult<DownloadResult>(
    "sevyn comms download " + q(roomId) + " " + q(eventId),
  );
  if (!data || !data.path) {
    return { path: null, error: error || "Could not download the attachment." };
  }
  downloadCache.set(key, data.path);
  return { path: data.path, error: null };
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
  // 1.3.0: emoji panel, attach sheet, media bubbles, voice bar.
  emojiPanel: ViewStyle;
  emojiScroll: ViewStyle;
  emojiCategory: TextStyle;
  emojiGrid: ViewStyle;
  emojiCell: ViewStyle;
  emojiText: TextStyle;
  threadNoticeBar: ViewStyle;
  threadNoticeText: TextStyle;
  attachPlaces: ViewStyle;
  attachPlaceChip: ViewStyle;
  attachPlaceText: TextStyle;
  attachPath: TextStyle;
  attachList: ViewStyle;
  attachRow: ViewStyle;
  attachRowName: TextStyle;
  attachEmpty: TextStyle;
  mediaImage: ViewStyle;
  mediaPlaceholder: ViewStyle;
  mediaRow: ViewStyle;
  mediaName: TextStyle;
  mediaNameMe: TextStyle;
  mediaSub: TextStyle;
  mediaSubMe: TextStyle;
  mediaError: TextStyle;
  voiceRow: ViewStyle;
  voicePlayButton: ViewStyle;
  voiceBars: ViewStyle;
  voiceBar: ViewStyle;
  voiceDuration: TextStyle;
  voiceDurationMe: TextStyle;
  voiceBarWrap: ViewStyle;
  voiceBarLabel: TextStyle;
  voiceBarButton: ViewStyle;
  voiceBarButtonText: TextStyle;
  voiceSendButton: ViewStyle;
  recordDot: ViewStyle;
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
    // 1.3.0 additions. The emoji panel sits above the composer;
    // the attach sheet reuses the sheet card with a file list;
    // media bubbles keep the bubble shape and add an image / file
    // row / voice player inside it; the voice bar replaces the
    // composer while recording or previewing.
    emojiPanel: {
      backgroundColor: colors.surface,
      paddingLeft: 12,
      paddingRight: 12,
      paddingTop: 8,
      paddingBottom: 8,
    },
    emojiScroll: { maxHeight: 216 },
    emojiCategory: {
      ...typeStyle("footnote"),
      fontWeight: "700",
      color: colors.textMuted,
      marginTop: 8,
      marginBottom: 4,
    },
    emojiGrid: { flexDirection: "row", flexWrap: "wrap" },
    emojiCell: {
      width: 40,
      height: 40,
      alignItems: "center",
      justifyContent: "center",
      borderRadius: 8,
    },
    emojiText: { fontSize: 22 },
    threadNoticeBar: {
      backgroundColor: colors.sunken,
      paddingLeft: 14,
      paddingRight: 14,
      paddingTop: 7,
      paddingBottom: 7,
    },
    threadNoticeText: { ...typeStyle("callout"), color: colors.textSecondary },
    attachPlaces: { flexDirection: "row", flexWrap: "wrap" },
    attachPlaceChip: {
      backgroundColor: colors.sunken,
      borderRadius: 13,
      paddingLeft: 10,
      paddingRight: 10,
      paddingTop: 5,
      paddingBottom: 5,
      marginRight: 6,
      marginBottom: 8,
    },
    attachPlaceText: {
      ...typeStyle("callout"),
      fontWeight: "600",
      color: colors.textPrimary,
    },
    attachPath: {
      ...typeStyle("callout"),
      color: colors.textMuted,
      marginBottom: 8,
    },
    attachList: { maxHeight: 320 },
    attachRow: {
      flexDirection: "row",
      alignItems: "center",
      paddingTop: 9,
      paddingBottom: 9,
      paddingLeft: 6,
      paddingRight: 6,
      borderRadius: 8,
    },
    attachRowName: {
      ...typeStyle("body"),
      color: colors.textPrimary,
      marginLeft: 10,
      flex: 1,
    },
    attachEmpty: { ...typeStyle("body"), color: colors.textMuted, padding: 12 },
    mediaImage: {
      width: 240,
      height: 180,
      borderRadius: 12,
      marginBottom: 4,
    },
    mediaPlaceholder: {
      width: 240,
      height: 120,
      borderRadius: 12,
      alignItems: "center",
      justifyContent: "center",
      marginBottom: 4,
    },
    mediaRow: { flexDirection: "row", alignItems: "center", minWidth: 200 },
    mediaName: {
      ...typeStyle("body"),
      fontWeight: "600",
      color: colors.textPrimary,
    },
    mediaNameMe: { ...typeStyle("body"), fontWeight: "600", color: accentOnFill },
    mediaSub: { ...typeStyle("footnote"), color: colors.textMuted, marginTop: 2 },
    mediaSubMe: { ...typeStyle("footnote"), color: accentOnFill, marginTop: 2 },
    mediaError: { ...typeStyle("footnote"), color: danger, marginTop: 4 },
    voiceRow: { flexDirection: "row", alignItems: "center", minWidth: 220 },
    voicePlayButton: {
      width: 36,
      height: 36,
      borderRadius: 18,
      alignItems: "center",
      justifyContent: "center",
      marginRight: 8,
    },
    voiceBars: {
      flexDirection: "row",
      alignItems: "center",
      flex: 1,
      height: 24,
    },
    voiceBar: { width: 3, borderRadius: 2, marginRight: 2 },
    voiceDuration: {
      ...typeStyle("callout"),
      fontWeight: "600",
      color: colors.textSecondary,
      marginLeft: 8,
    },
    voiceDurationMe: {
      ...typeStyle("callout"),
      fontWeight: "600",
      color: accentOnFill,
      marginLeft: 8,
    },
    voiceBarWrap: {
      minHeight: 60,
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: colors.surface,
      paddingTop: 10,
      paddingBottom: 10,
      paddingLeft: 14,
      paddingRight: 14,
    },
    voiceBarLabel: {
      ...typeStyle("body"),
      fontWeight: "600",
      color: colors.textPrimary,
      marginLeft: 8,
      flex: 1,
    },
    voiceBarButton: {
      backgroundColor: colors.hover,
      borderRadius: 18,
      height: 36,
      paddingLeft: 14,
      paddingRight: 14,
      alignItems: "center",
      justifyContent: "center",
      marginLeft: 8,
    },
    voiceBarButtonText: {
      ...typeStyle("headline"),
      color: colors.textPrimary,
    },
    voiceSendButton: {
      backgroundColor: accentFill,
      borderRadius: 18,
      width: 36,
      height: 36,
      alignItems: "center",
      justifyContent: "center",
      marginLeft: 8,
    },
    recordDot: {
      width: 12,
      height: 12,
      borderRadius: 6,
      backgroundColor: danger,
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
  onMediaSent: (roomId: string) => void;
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

/** The inside of a media bubble (1.3.0): image preview, voice
 * player, audio row, or file/video row. Downloads go through
 * the daemon (`sevyn comms download` -> local cache path);
 * playback is `sevyn music play/stop` owned by the thread (one
 * playing event at a time). A tap on a photo preview or a
 * video/file row opens the downloaded file in its app
 * (1.3.2, Sevyn.launchApp — the Files path). An attachment
 * whose body has not decrypted yet never reaches here
 * (BubbleRow shows the honest decryption text). */
function AttachmentBubble(props: {
  msg: Msg;
  mine: boolean;
  roomId: string;
  S: MessagesStyles;
  fgColor: string;
  playing: boolean;
  onToggleAudio: (msg: Msg) => void;
}): React.ReactElement {
  const { msg, S } = props;
  const kind = attachmentKind(msg);
  const name = msg.body || "Attachment";
  const size = formatBytes(msg.info ? msg.info.size : null);
  const durationMs = messageDurationMs(msg);
  const [path, setPath] = React.useState<string | null>(
    () => downloadCache.get(props.roomId + "\n" + msg.eventId) || null,
  );
  const [busy, setBusy] = React.useState<boolean>(false);
  const [error, setError] = React.useState<string>("");
  const mountedRef = React.useRef<boolean>(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = React.useCallback(async (): Promise<string | null> => {
    if (path) return path;
    setBusy(true);
    setError("");
    const result = await downloadAttachment(props.roomId, msg.eventId);
    if (!mountedRef.current) return result.path;
    setBusy(false);
    if (result.path) setPath(result.path);
    else setError(result.error || "Could not download the attachment.");
    return result.path;
  }, [path, props.roomId, msg.eventId]);

  // Open the attachment in its app (1.3.2): download first when
  // needed (the cache makes repeat taps free), then launchApp
  // with the file — a running single-instance app gets it as an
  // open event, a fresh one starts on it. No app for the type,
  // or a launch the host refuses, says so with the saved path;
  // never a silent dead tap.
  const open = React.useCallback(async (): Promise<void> => {
    const localPath = await load();
    if (!localPath) return;
    const appId = appForPath(localPath) ?? attachmentKindFallbackApp(kind);
    if (appId === null) {
      if (mountedRef.current) {
        setError("No app can open this file. Saved to " + localPath);
      }
      return;
    }
    if (Sevyn.launchApp(appId, localPath)) {
      Sevyn.log("MESSAGES open " + localPath + " in " + appId);
      if (mountedRef.current) setError("");
      return;
    }
    if (mountedRef.current) {
      setError("Could not open " + name + " in " + appId + ". Saved to " + localPath);
    }
  }, [load, kind, name]);

  // Images preview as soon as the bubble mounts (the download is
  // cached, so virtualized remounts are free).
  React.useEffect(() => {
    if (kind === "image" && !path) void load();
    // load is stable enough for the mount fetch; a path landing
    // re-runs this as a no-op.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind]);

  const nameStyle = props.mine ? S.mediaNameMe : S.mediaName;
  const subStyle = props.mine ? S.mediaSubMe : S.mediaSub;
  const errorLine = error ? <Text style={S.mediaError}>{error}</Text> : null;

  if (kind === "image") {
    return (
      <View>
        {path ? (
          <Pressed
            style={{ width: 240, height: 180, borderRadius: 12, marginBottom: 4 }}
            pressedStyle={S.pressedDim}
            accessibilityLabel={"Open photo " + name}
            onPress={() => void open()}
          >
            <Image
              source={{ uri: "file://" + path }}
              resizeMode="cover"
              style={[S.mediaImage, { marginBottom: 0 }]}
              accessibilityLabel={name}
            />
          </Pressed>
        ) : (
          <Pressed
            style={S.mediaPlaceholder}
            pressedStyle={S.pressedFill}
            accessibilityLabel={"Load image " + name}
            onPress={() => void load()}
          >
            <VectorIcon name="image-outline" size={30} color={props.fgColor} />
            <Text style={subStyle}>{busy ? "Loading…" : "Tap to load"}</Text>
          </Pressed>
        )}
        <Text style={subStyle} numberOfLines={1}>
          {name}
          {size ? " · " + size : ""}
          {path ? " · Tap to open" : ""}
        </Text>
        {errorLine}
      </View>
    );
  }

  if (kind === "voice") {
    const bars = waveformBars(msg.eventId);
    return (
      <View>
        <View style={S.voiceRow}>
          <Pressed
            style={S.voicePlayButton}
            pressedStyle={S.pressedDim}
            accessibilityLabel={props.playing ? "Stop voice note" : "Play voice note"}
            onPress={() => props.onToggleAudio(msg)}
          >
            <VectorIcon
              name={props.playing ? "pause" : "play"}
              size={20}
              color={props.fgColor}
            />
          </Pressed>
          <View style={S.voiceBars}>
            {bars.map((h, i) => (
              <View
                key={i}
                style={[S.voiceBar, { height: h, backgroundColor: props.fgColor }]}
              />
            ))}
          </View>
          <Text style={props.mine ? S.voiceDurationMe : S.voiceDuration}>
            {durationMs !== null ? formatDuration(durationMs) : "Voice"}
          </Text>
        </View>
        {errorLine}
      </View>
    );
  }

  if (kind === "audio") {
    return (
      <View>
        <View style={S.mediaRow}>
          <Pressed
            style={S.voicePlayButton}
            pressedStyle={S.pressedDim}
            accessibilityLabel={props.playing ? "Stop " + name : "Play " + name}
            onPress={() => props.onToggleAudio(msg)}
          >
            <VectorIcon
              name={props.playing ? "pause" : "play"}
              size={20}
              color={props.fgColor}
            />
          </Pressed>
          <View style={{ flex: 1 }}>
            <Text style={nameStyle} numberOfLines={1}>
              {name}
            </Text>
            <Text style={subStyle}>
              {[durationMs !== null ? formatDuration(durationMs) : "", size]
                .filter(Boolean)
                .join(" · ") || "Audio"}
            </Text>
          </View>
        </View>
        {errorLine}
      </View>
    );
  }

  // Video / file: tap downloads (cached), then opens in its
  // app — Video for a video, the association for a file.
  return (
    <View>
      <Pressed
        style={S.mediaRow}
        pressedStyle={S.pressedDim}
        accessibilityLabel={"Open " + name}
        onPress={() => void open()}
      >
        <VectorIcon
          name={kind === "video" ? "videocam-outline" : "document-outline"}
          size={26}
          color={props.fgColor}
        />
        <View style={{ flex: 1, marginLeft: 10 }}>
          <Text style={nameStyle} numberOfLines={1}>
            {name}
          </Text>
          <Text style={subStyle}>
            {busy
              ? "Downloading…"
              : [
                  durationMs !== null ? formatDuration(durationMs) : "",
                  size,
                  "Tap to open",
                ]
                  .filter(Boolean)
                  .join(" · ")}
          </Text>
        </View>
        <VectorIcon
          name={kind === "video" ? "play" : "open-outline"}
          size={18}
          color={props.fgColor}
        />
      </Pressed>
      {errorLine}
    </View>
  );
}

/** One grouped bubble (memoized). Grouped corners: the tail
 * corner (bottom-right own / bottom-left theirs) tightens only on
 * the cluster's last bubble; the meta line rides that bubble.
 * Media messages render their attachment inside the same shape;
 * an undecrypted attachment shows the honest decryption text
 * instead (its filename has not arrived either). */
const BubbleRow = React.memo(function BubbleRow(props: {
  row: Extract<ThreadRow, { kind: "bubble" }>;
  S: MessagesStyles;
  roomId: string;
  fgColor: string;
  playing: boolean;
  onToggleAudio: (msg: Msg) => void;
}): React.ReactElement {
  const { row, S } = props;
  const tail = row.lastInCluster ? 6 : 18;
  const shape: ViewStyle = row.mine
    ? { borderBottomRightRadius: tail, marginBottom: row.lastInCluster ? 10 : 3 }
    : { borderBottomLeftRadius: tail, marginBottom: row.lastInCluster ? 10 : 3 };
  const showAttachment = isAttachment(row.msg) && row.msg.body !== null;
  return (
    <View style={[row.mine ? S.bubbleMe : S.bubbleThem, shape]}>
      {showAttachment ? (
        <AttachmentBubble
          msg={row.msg}
          mine={row.mine}
          roomId={props.roomId}
          S={S}
          fgColor={props.fgColor}
          playing={props.playing}
          onToggleAudio={props.onToggleAudio}
        />
      ) : (
        <Text selectable style={row.mine ? S.bubbleTextMe : S.bubbleTextThem}>
          {decryptionBody(row.msg)}
        </Text>
      )}
      {row.lastInCluster && row.meta ? (
        <Text style={row.mine ? S.bubbleMetaMe : S.bubbleMetaThem}>{row.meta}</Text>
      ) : null}
    </View>
  );
});

/** The emoji picker panel above the composer (1.3.0). Memoized
 * with only stable props (styles + a stable onPick), so typing
 * in the composer never re-renders the grid. Tap appends to the
 * draft — the host TextInput exposes no cursor position, so
 * append is the honest insertion point. */
const EmojiPanel = React.memo(function EmojiPanel(props: {
  S: MessagesStyles;
  onPick: (emoji: string) => void;
}): React.ReactElement {
  const { S } = props;
  return (
    <View style={S.emojiPanel}>
      <ScrollView style={S.emojiScroll} showsVerticalScrollIndicator={false}>
        {EMOJI_CATEGORIES.map((cat) => (
          <View key={cat.name}>
            <Text style={S.emojiCategory}>{cat.name}</Text>
            <View style={S.emojiGrid}>
              {cat.emojis.map((emoji) => (
                <Pressed
                  key={emoji}
                  style={S.emojiCell}
                  pressedStyle={S.pressedFill}
                  accessibilityLabel={"Insert " + emoji}
                  onPress={() => props.onPick(emoji)}
                >
                  <Text style={S.emojiText}>{emoji}</Text>
                </Pressed>
              ))}
            </View>
          </View>
        ))}
      </ScrollView>
    </View>
  );
});

const ATTACH_PLACES: { label: string; path: string }[] = [
  { label: "Home", path: "/data" },
  { label: "Pictures", path: "/data/Pictures" },
  { label: "Downloads", path: "/data/Downloads" },
  { label: "Documents", path: "/data/Documents" },
  { label: "Music", path: "/data/Music" },
];

/** The attach file-browser sheet (1.3.0), the NewMessageSheet
 * overlay pattern: quick places, `sevyn files list` rows,
 * directories navigate (with ".." up), a file tap sends it via
 * `sevyn comms send-file` and closes on success. Errors stay in
 * the sheet; the busy row names the file being sent. */
function AttachSheet(props: {
  S: MessagesStyles;
  iconColor: string;
  roomId: string;
  onClose: () => void;
  onSent: () => void;
}): React.ReactElement {
  const { S } = props;
  const [path, setPath] = React.useState<string>("/data");
  const [entries, setEntries] = React.useState<FileEntry[]>([]);
  const [loading, setLoading] = React.useState<boolean>(true);
  const [sending, setSending] = React.useState<string>("");
  const [error, setError] = React.useState<string>("");
  const mountedRef = React.useRef<boolean>(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  React.useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    void (async () => {
      const { code, out } = await runCliAsync("sevyn files list " + q(path));
      if (cancelled || !mountedRef.current) return;
      setLoading(false);
      if (code !== 0) {
        setEntries([]);
        setError(out.trim() || "Could not list " + path);
        return;
      }
      setEntries(parseFilesList(out));
    })();
    return () => {
      cancelled = true;
    };
  }, [path]);

  async function sendFile(entry: FileEntry): Promise<void> {
    if (sending) return;
    const full = joinPath(path, entry.name);
    setSending(entry.name);
    setError("");
    const { data, error: sendError } = await cliJsonResult<{ eventId: string }>(
      "sevyn comms send-file " + q(props.roomId) + " " + q(full),
    );
    if (!mountedRef.current) return;
    setSending("");
    if (!data || !data.eventId) {
      setError(sendError || "Could not send " + entry.name + ".");
      return;
    }
    Sevyn.log("COMMS sent-file room=" + props.roomId + " name=" + entry.name);
    props.onSent();
    props.onClose();
  }

  return (
    <View style={S.sheetBackdrop}>
      <Pressable style={S.sheetBackdropTap} onPress={props.onClose} />
      <View style={S.sheetCard}>
        <Text style={S.sheetTitle}>Attach a file</Text>
        <Text style={S.sheetHint}>Pick a file to send to this conversation.</Text>
        <View style={S.attachPlaces}>
          {ATTACH_PLACES.map((place) => (
            <Pressed
              key={place.path}
              style={S.attachPlaceChip}
              pressedStyle={S.pressedFill}
              accessibilityLabel={"Go to " + place.label}
              onPress={() => setPath(place.path)}
            >
              <Text style={S.attachPlaceText}>{place.label}</Text>
            </Pressed>
          ))}
        </View>
        <Text style={S.attachPath} numberOfLines={1}>
          {path}
        </Text>
        <ScrollView style={S.attachList} showsVerticalScrollIndicator={false}>
          {path !== "/" ? (
            <Pressed
              style={S.attachRow}
              pressedStyle={S.pressedFill}
              accessibilityLabel="Go up one folder"
              onPress={() => setPath(parentPath(path))}
            >
              <VectorIcon name="arrow-up-outline" size={20} color={props.iconColor} />
              <Text style={S.attachRowName}>..</Text>
            </Pressed>
          ) : null}
          {loading ? (
            <Text style={S.attachEmpty}>Loading…</Text>
          ) : entries.length === 0 ? (
            <Text style={S.attachEmpty}>No files here.</Text>
          ) : (
            entries.map((entry) => (
              <Pressed
                key={entry.type + ":" + entry.name}
                style={S.attachRow}
                pressedStyle={S.pressedFill}
                disabled={!!sending}
                accessibilityLabel={
                  entry.type === "d" ? "Open folder " + entry.name : "Send " + entry.name
                }
                onPress={() => {
                  if (entry.type === "d") setPath(joinPath(path, entry.name));
                  else void sendFile(entry);
                }}
              >
                <VectorIcon
                  name={
                    entry.type === "d"
                      ? "folder-outline"
                      : entry.type === "l"
                        ? "link-outline"
                        : "document-outline"
                  }
                  size={20}
                  color={props.iconColor}
                />
                <Text style={S.attachRowName} numberOfLines={1}>
                  {entry.name}
                </Text>
                {sending === entry.name ? (
                  <Text style={S.attachPath}>Sending…</Text>
                ) : null}
              </Pressed>
            ))
          )}
        </ScrollView>
        {error ? <Text style={S.error}>{error}</Text> : null}
        <View style={S.newMsgButtons}>
          <Pressed
            style={S.newMsgCancel}
            pressedStyle={S.pressedFill}
            onPress={props.onClose}
          >
            <Text style={S.newMsgCancelText}>Cancel</Text>
          </Pressed>
        </View>
      </View>
    </View>
  );
}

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
 * message with explicit scrollToEnd (pinDecision in
 * messages-lib: open/growth/content-size/layout while pinned,
 * unpin only on scroll-up) and shows a scroll-to-bottom pill
 * when the reader has scrolled up. 1.3.0 adds the emoji panel,
 * attach sheet, media bubbles, and voice-note recording.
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

  // Thread pin-to-newest, like Tokrah chat (1.3.1): LegendList
  // declares maintainVisibleContentPosition + alignItemsAtEnd
  // below, so list-scroll's initial pin / content-size follow
  // and the host's MVCP near-bottom anchoring do the pinning;
  // explicit scrollToEnd on room open, message growth, content
  // size, and layout while pinned stays as the app-level belt.
  // Unpin only on a real reader scroll-up (offset moving up) —
  // a programmatic pin landing short must not unpin.
  const threadListRef = React.useRef<FlatListHandle | null>(null);
  const pinnedRef = React.useRef<boolean>(true);
  const [atBottom, setAtBottom] = React.useState<boolean>(true);
  const seenCountRef = React.useRef<number>(0);
  const [hasNewBelow, setHasNewBelow] = React.useState<boolean>(false);
  const pinSeenRef = React.useRef<{ roomId: string | null; count: number }>({
    roomId: null,
    count: 0,
  });
  React.useEffect(() => {
    const prev = pinSeenRef.current;
    const count = props.messages.length;
    if (props.roomId !== prev.roomId) {
      const decision = pinDecision(pinnedRef.current, "open");
      pinnedRef.current = decision.pinned;
      setAtBottom(true);
      setHasNewBelow(false);
      seenCountRef.current = count;
      if (decision.scrollToEnd && threadListRef.current) {
        threadListRef.current.scrollToEnd({ animated: false });
      }
    } else if (count > prev.count) {
      const decision = pinDecision(pinnedRef.current, "growth");
      if (decision.scrollToEnd) {
        seenCountRef.current = count;
        if (threadListRef.current) {
          threadListRef.current.scrollToEnd({ animated: false });
        }
      } else {
        setHasNewBelow(true);
      }
    } else if (pinnedRef.current) {
      seenCountRef.current = count;
    }
    pinSeenRef.current = { roomId: props.roomId, count };
  }, [props.roomId, props.messages]);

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

  const prevThreadOffsetRef = React.useRef<number>(0);
  const onThreadScroll = React.useCallback(
    (e: { nativeEvent: NativeScrollEvent }) => {
      const n = e.nativeEvent;
      const near = isNearBottom(
        n.contentOffset.y,
        n.contentSize.height,
        n.layoutMeasurement.height,
      );
      const movedUp = n.contentOffset.y < prevThreadOffsetRef.current - 2;
      prevThreadOffsetRef.current = n.contentOffset.y;
      const decision = pinDecision(pinnedRef.current, "scroll", near, movedUp);
      if (decision.pinned !== pinnedRef.current) {
        pinnedRef.current = decision.pinned;
        setAtBottom(decision.pinned);
        if (decision.pinned) {
          setHasNewBelow(false);
          seenCountRef.current = props.messages.length;
        }
      }
    },
    [props.messages.length],
  );

  const onThreadContentSize = React.useCallback(() => {
    if (pinDecision(pinnedRef.current, "contentSize").scrollToEnd) {
      if (threadListRef.current) {
        threadListRef.current.scrollToEnd({ animated: false });
      }
    }
  }, []);

  const onThreadLayout = React.useCallback(() => {
    if (pinDecision(pinnedRef.current, "layout").scrollToEnd) {
      if (threadListRef.current) {
        threadListRef.current.scrollToEnd({ animated: false });
      }
    }
  }, []);

  // Thread-local notice/error (attach/voice/playback outcomes),
  // shown above the composer where the action happened.
  const [threadNotice, setThreadNotice] = React.useState<string>("");

  // Emoji panel + attach sheet. The sheet captures the room it
  // was opened for, so a room switch behind it cannot retarget
  // the send.
  const [emojiOpen, setEmojiOpen] = React.useState<boolean>(false);
  const [attachRoomId, setAttachRoomId] = React.useState<string | null>(null);
  const draftRef = React.useRef<string>(props.draft);
  draftRef.current = props.draft;
  const setDraftProp = props.setDraft;
  const onPickEmoji = React.useCallback(
    (emoji: string) => {
      setDraftProp(draftRef.current + emoji);
    },
    [setDraftProp],
  );

  // Audio playback (voice notes + audio attachments): one
  // playing event at a time, `sevyn music play/stop` after the
  // daemon download. A known duration auto-clears the playing
  // state; unknown durations stay until tapped again (honest —
  // audiod reports no playback position to poll).
  const [playingId, setPlayingId] = React.useState<string | null>(null);
  const playingIdRef = React.useRef<string | null>(null);
  const playTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopPlayback = React.useCallback((): void => {
    if (playTimerRef.current !== null) {
      clearTimeout(playTimerRef.current);
      playTimerRef.current = null;
    }
    if (playingIdRef.current !== null) {
      playingIdRef.current = null;
      setPlayingId(null);
      void runCliAsync("sevyn music stop");
    }
  }, []);
  // Stop on room switch and on unmount (best-effort: the stop
  // verb is fire-and-forget).
  const playRoomRef = React.useRef<string | null>(props.roomId);
  React.useEffect(() => {
    if (playRoomRef.current !== props.roomId) {
      playRoomRef.current = props.roomId;
      stopPlayback();
    }
  }, [props.roomId, stopPlayback]);
  React.useEffect(() => {
    return () => {
      if (playTimerRef.current !== null) clearTimeout(playTimerRef.current);
      if (playingIdRef.current !== null) void runCliAsync("sevyn music stop");
    };
  }, []);

  const roomIdForAudio = props.roomId;
  const onToggleAudio = React.useCallback(
    (msg: Msg): void => {
      if (!roomIdForAudio) return;
      if (playingIdRef.current === msg.eventId) {
        stopPlayback();
        return;
      }
      stopPlayback();
      void (async () => {
        const result = await downloadAttachment(roomIdForAudio, msg.eventId);
        if (!result.path) {
          setThreadNotice(result.error || "Could not download the audio.");
          return;
        }
        const { code, out } = await runCliAsync("sevyn music play " + q(result.path));
        if (code !== 0) {
          setThreadNotice(out.trim() || "Could not play the audio.");
          return;
        }
        playingIdRef.current = msg.eventId;
        setPlayingId(msg.eventId);
        const durationMs = messageDurationMs(msg);
        if (durationMs !== null && durationMs > 0) {
          playTimerRef.current = setTimeout(() => {
            playTimerRef.current = null;
            if (playingIdRef.current === msg.eventId) {
              playingIdRef.current = null;
              setPlayingId(null);
            }
          }, durationMs + 250);
        }
      })();
    },
    [roomIdForAudio, stopPlayback],
  );

  // Voice-note recording (1.3.0): mic -> `sevyn music record`
  // to /data/Messages/voice-<epoch>.wav, elapsed timer, Cancel
  // (record-stop + trash), Stop -> preview (play/delete/send).
  // The note captures its room at record start; the bar shows
  // only in that room, so switching rooms mid-note cannot
  // retarget the send. Cap VOICE_MAX_MS auto-stops to preview.
  type VoicePhase = "idle" | "recording" | "preview";
  const [voicePhase, setVoicePhase] = React.useState<VoicePhase>("idle");
  const [voiceRoomId, setVoiceRoomId] = React.useState<string | null>(null);
  const [voicePath, setVoicePath] = React.useState<string>("");
  const [voiceElapsedMs, setVoiceElapsedMs] = React.useState<number>(0);
  const [voiceBusy, setVoiceBusy] = React.useState<boolean>(false);
  const [previewPlaying, setPreviewPlaying] = React.useState<boolean>(false);
  const voiceStartedRef = React.useRef<number>(0);
  const voicePhaseRef = React.useRef<VoicePhase>("idle");
  voicePhaseRef.current = voicePhase;
  const previewTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const stopPreview = React.useCallback((): void => {
    if (previewTimerRef.current !== null) {
      clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    setPreviewPlaying(false);
    void runCliAsync("sevyn music stop");
  }, []);

  const finishRecording = React.useCallback(async (): Promise<void> => {
    const elapsed = Math.min(Date.now() - voiceStartedRef.current, VOICE_MAX_MS);
    await runCliAsync("sevyn music record-stop");
    setVoiceElapsedMs(elapsed);
    setVoicePhase("preview");
  }, []);

  // Elapsed timer: self-rescheduling setTimeout (no setInterval),
  // isolated to the voice bar's re-render.
  React.useEffect(() => {
    if (voicePhase !== "recording") return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = (): void => {
      const elapsed = Date.now() - voiceStartedRef.current;
      if (elapsed >= VOICE_MAX_MS) {
        setVoiceElapsedMs(VOICE_MAX_MS);
        void finishRecording();
        return;
      }
      setVoiceElapsedMs(elapsed);
      timer = setTimeout(tick, 250);
    };
    timer = setTimeout(tick, 250);
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, [voicePhase, finishRecording]);

  // Unmount mid-record/preview: stop the recorder/player
  // best-effort so audiod is not left capturing.
  React.useEffect(() => {
    return () => {
      if (previewTimerRef.current !== null) clearTimeout(previewTimerRef.current);
      if (voicePhaseRef.current === "recording") {
        void runCliAsync("sevyn music record-stop");
      } else if (voicePhaseRef.current === "preview") {
        void runCliAsync("sevyn music stop");
      }
    };
  }, []);

  async function startRecording(): Promise<void> {
    if (!props.roomId || voicePhase !== "idle" || voiceBusy) return;
    setVoiceBusy(true);
    setThreadNotice("");
    stopPlayback();
    await runCliAsync("sevyn files mkdir " + q("/data/Messages"));
    const path = "/data/Messages/voice-" + Date.now() + ".wav";
    const { code, out } = await runCliAsync("sevyn music record " + q(path));
    setVoiceBusy(false);
    if (code !== 0) {
      // Busy-honest: audiod refuses while a call owns the mic;
      // its message is the surface.
      setThreadNotice(out.trim() || "Could not start recording.");
      return;
    }
    setVoiceRoomId(props.roomId);
    setVoicePath(path);
    setVoiceElapsedMs(0);
    voiceStartedRef.current = Date.now();
    setVoicePhase("recording");
    setEmojiOpen(false);
  }

  async function discardVoice(): Promise<void> {
    if (voiceBusy) return;
    setVoiceBusy(true);
    if (voicePhase === "recording") {
      await runCliAsync("sevyn music record-stop");
    } else if (previewPlaying) {
      stopPreview();
    }
    const { code } = voicePath
      ? await runCliAsync("sevyn files trash " + q(voicePath))
      : { code: 0 };
    setVoiceBusy(false);
    setVoicePhase("idle");
    setVoiceRoomId(null);
    setVoicePath("");
    setVoiceElapsedMs(0);
    setPreviewPlaying(false);
    setThreadNotice(
      code === 0
        ? "Voice note discarded."
        : "Voice note discarded (the recording file could not be moved to Trash).",
    );
  }

  async function togglePreview(): Promise<void> {
    if (previewPlaying) {
      stopPreview();
      return;
    }
    stopPlayback();
    const { code, out } = await runCliAsync("sevyn music play " + q(voicePath));
    if (code !== 0) {
      setThreadNotice(out.trim() || "Could not play the preview.");
      return;
    }
    setPreviewPlaying(true);
    if (voiceElapsedMs > 0) {
      previewTimerRef.current = setTimeout(() => {
        previewTimerRef.current = null;
        setPreviewPlaying(false);
      }, voiceElapsedMs + 250);
    }
  }

  async function sendVoice(): Promise<void> {
    if (!voiceRoomId || !voicePath || voiceBusy) return;
    setVoiceBusy(true);
    if (previewPlaying) stopPreview();
    const { data, error } = await cliJsonResult<{ eventId: string }>(
      "sevyn comms send-file " +
        q(voiceRoomId) +
        " " +
        q(voicePath) +
        " --voice --duration-ms " +
        Math.round(voiceElapsedMs),
    );
    setVoiceBusy(false);
    if (!data || !data.eventId) {
      setThreadNotice(error || "Could not send the voice note.");
      return;
    }
    Sevyn.log("COMMS sent-voice room=" + voiceRoomId);
    const sentRoomId = voiceRoomId;
    setVoicePhase("idle");
    setVoiceRoomId(null);
    setVoicePath("");
    setVoiceElapsedMs(0);
    props.onMediaSent(sentRoomId);
    scrollThreadToBottom(true);
  }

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
      return (
        <BubbleRow
          row={item}
          S={S}
          roomId={props.roomId || ""}
          fgColor={item.mine ? accentOnFill : colors.textPrimary}
          playing={playingId === item.msg.eventId}
          onToggleAudio={onToggleAudio}
        />
      );
    },
    [S, props.roomId, accentOnFill, colors.textPrimary, playingId, onToggleAudio],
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
            <LegendList<ThreadRow>
              ref={threadListRef}
              style={S.threadScroll}
              data={threadRows}
              keyExtractor={(row) => row.key}
              renderItem={renderThreadRow}
              estimatedItemSize={64}
              maintainVisibleContentPosition={{
                minIndexForVisible: 0,
                autoscrollToTopThreshold: 120,
              }}
              alignItemsAtEnd
              contentContainerStyle={S.threadContent}
              onScroll={onThreadScroll}
              scrollEventThrottle={64}
              onContentSizeChange={onThreadContentSize}
              onLayout={onThreadLayout}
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
          {threadNotice ? (
            <View style={S.threadNoticeBar}>
              <Text style={S.threadNoticeText}>{threadNotice}</Text>
            </View>
          ) : null}
          {emojiOpen && voicePhase === "idle" ? (
            <EmojiPanel S={S} onPick={onPickEmoji} />
          ) : null}
          {voicePhase !== "idle" && voiceRoomId === selectedRoom.roomId ? (
            <View style={S.voiceBarWrap}>
              {voicePhase === "recording" ? (
                <React.Fragment>
                  <View style={S.recordDot} />
                  <Text style={S.voiceBarLabel}>
                    Recording {formatDuration(voiceElapsedMs)} /{" "}
                    {formatDuration(VOICE_MAX_MS)}
                  </Text>
                  <Pressed
                    style={S.voiceBarButton}
                    pressedStyle={S.pressedFill}
                    disabled={voiceBusy}
                    accessibilityLabel="Cancel voice note"
                    onPress={() => void discardVoice()}
                  >
                    <Text style={S.voiceBarButtonText}>Cancel</Text>
                  </Pressed>
                  <Pressed
                    style={S.voiceBarButton}
                    pressedStyle={S.pressedFill}
                    disabled={voiceBusy}
                    accessibilityLabel="Stop recording"
                    onPress={() => void finishRecording()}
                  >
                    <Text style={S.voiceBarButtonText}>Stop</Text>
                  </Pressed>
                </React.Fragment>
              ) : (
                <React.Fragment>
                  <Pressed
                    style={S.voicePlayButton}
                    pressedStyle={S.pressedFill}
                    accessibilityLabel={previewPlaying ? "Stop preview" : "Play preview"}
                    onPress={() => void togglePreview()}
                  >
                    <VectorIcon
                      name={previewPlaying ? "pause" : "play"}
                      size={20}
                      color={colors.textPrimary}
                    />
                  </Pressed>
                  <Text style={S.voiceBarLabel}>
                    Voice note · {formatDuration(voiceElapsedMs)}
                    {voiceBusy ? " · Sending…" : ""}
                  </Text>
                  <Pressed
                    style={S.voiceBarButton}
                    pressedStyle={S.pressedFill}
                    disabled={voiceBusy}
                    accessibilityLabel="Delete voice note"
                    onPress={() => void discardVoice()}
                  >
                    <Text style={S.voiceBarButtonText}>Delete</Text>
                  </Pressed>
                  <Pressed
                    style={S.voiceSendButton}
                    pressedStyle={S.pressedDim}
                    disabled={voiceBusy}
                    accessibilityLabel="Send voice note"
                    onPress={() => void sendVoice()}
                  >
                    <VectorIcon name="send" size={17} color={accentOnFill} />
                  </Pressed>
                </React.Fragment>
              )}
            </View>
          ) : (
            <View style={S.composerBar}>
              <Pressed
                style={S.attachButton}
                pressedStyle={S.pressedFill}
                accessibilityLabel="Attach a file"
                onPress={() => {
                  setThreadNotice("");
                  setAttachRoomId(selectedRoom.roomId);
                }}
              >
                <VectorIcon name="attach" size={20} color={colors.textSecondary} />
              </Pressed>
              <Pressed
                style={S.attachButton}
                pressedStyle={S.pressedFill}
                accessibilityLabel={
                  emojiOpen ? "Close emoji picker" : "Open emoji picker"
                }
                onPress={() => setEmojiOpen((open) => !open)}
              >
                <VectorIcon name="happy-outline" size={21} color={colors.textSecondary} />
              </Pressed>
              <TextInput
                style={[S.composerInput, { height: composerHeight(props.draft) }]}
                placeholder={"Message " + selectedRoom.name + "…"}
                value={props.draft}
                onChangeText={props.setDraft}
                multiline={true}
              />
              <Pressed
                style={S.attachButton}
                pressedStyle={S.pressedFill}
                disabled={voiceBusy || voicePhase !== "idle"}
                accessibilityLabel="Record a voice note"
                onPress={() => void startRecording()}
              >
                <VectorIcon name="mic" size={20} color={colors.textSecondary} />
              </Pressed>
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
          )}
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
      {attachRoomId ? (
        <AttachSheet
          S={S}
          iconColor={colors.textSecondary}
          roomId={attachRoomId}
          onClose={() => setAttachRoomId(null)}
          onSent={() => {
            props.onMediaSent(attachRoomId);
            scrollThreadToBottom(true);
          }}
        />
      ) : null}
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

  // An attachment / voice note landed: refresh the open thread
  // (when it is still the room it was sent to) and the room list
  // preview. The thread's pin-to-newest scrolls it into view.
  function mediaSent(sentRoomId: string): void {
    if (roomIdRef.current === sentRoomId) {
      setMessages(readMessages(sentRoomId));
    }
    setRooms(readRooms());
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
        onMediaSent={mediaSent}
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
