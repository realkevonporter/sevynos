// SevynOS v2 — the AI sidebar (DESIGN.md §2.8, phase 3).
//
// Tap the corner button and the conversation opens as a right
// sidebar: the desktop stays visible on the left, and the header
// offers full screen. The sidebar is a shell surface, not an app
// window — since P9a it renders into the AI overlay process
// (`sevyn-rn-host --overlay`), on its own Overlay layer surface
// (namespace "sevyn-ai-overlay"), so it floats ABOVE app windows
// instead of painting under them as it did when it lived in the
// shell's Background surface (the phase-4 follow-up is done).
//
// Phase 3 is a conversation: the first send opens one with
// `sevyn ai chat new`, later sends reuse its id (`sevyn ai chat
// <id> <message>`), and closing ends it (`sevyn ai chat end <id>`,
// fire-and-forget — the shell unmounts on close). The daemon holds
// the history and passes it to muse-ai each turn, and muse-ai's
// prose answer comes back as a TEXT line the daemon carries in the
// reply. The sidebar shows the model's text turns and keeps the
// action receipts (phase 1's one-shot `sevyn ai ask` is gone).
//
// P9c — history that survives: the daemon persists every
// conversation on disk (one file per conversation), and CHAT END
// frees the in-memory slot but keeps the file — closing the
// sidebar ends the active conversation without deleting it. The
// sidebar opens on the conversation list (`sevyn ai chat list`)
// when there is anything to reopen, and a tap reopens one
// (`sevyn ai chat open <id>` returns its turns, newest first, so
// the sidebar reverses them for display). A reopened turn shows
// its prose; the action receipt is a live-session summary and is
// not stored, so reopened AI turns have none. "New conversation"
// starts a fresh one, and the ‹ Chats header button ends the
// current conversation (same END, same kept file) and goes back
// to the list.
//
// P9d — the app-builder screen: the describe-it → AI-builds-it
// loop, given a surface. "Build an app" (in the conversation list,
// and in the empty chat view) opens the builder: the user describes
// the app, the screen shows the build progressing — files written,
// bundle built, installed — from the backend's PROGRESS lines
// (muse-ai reports each loop step as it happens; the daemon
// forwards them like PART lines, and runChatTurn below hands them
// to the builder), then a preview of the built app (the manifest's
// name + glyph tile + version, and the model's closing prose as the
// description — the user-app manifest has no description field),
// and an "Open it" state that launches it with Sevyn.launchApp,
// the same launch path the shell uses. The loop still needs god
// mode: the screen says so, and the Build button stays disabled,
// when god mode is off — the gate itself does not change. A build
// runs as its own conversation (CHAT NEW per build), so the chat
// view's conversation is untouched. If the build fails — a denied
// or failed loop step, or a turn that ends mid-build — the screen
// shows the failure, never a silent stall.
//
// Design: the layout-manifest AI chat mockup
// (sevynos-layout-manifest/mockups/build_ai_chat_mockup.py —
// "Perfect", Kevon 2026-11-28). 360px sidebar, top = top-bar
// height, surface fill; header 48px (AI title + Standard/GOD mark
// + Full screen + Close); user turns as right-aligned bubbles in
// the accent tint; AI turns as rows with the violet AI monogram,
// prose, and a receipt with a violet check when an action ran.
// Geometry lives in the manifest's `chat` section
// (layout-manifest/tokens.json, P9e): the mockup's 6/10/14 are
// snapped up to the next 4pt step there (6→8, 10→12, 14→16).
// Colours come from the mode pair (P9e): the sidebar reads the
// `mode` prop the overlay passes (the `mode` setting, read fresh
// on each render in AiOverlay.tsx — the shell owns the setting,
// the sidebar never re-reads it), so it works in light AND dark,
// full screen included (the full-screen view is this same
// component at the output width). The accent stays violet in both
// modes (the mockup's violet monogram; the manifest's accent list
// names the AI button, not the sidebar).
//
// The ask runs through Sevyn.execStream (P9b — never sync: a muse-ai call
// can take 300 s, and a sync exec would freeze the whole shell), and
// through the host's 300 s carve-out for `ai ask` / `ai session`
// / `ai chat` (sevyn-rn-host.cc — the 10 s default would SIGKILL
// slow turns). execStream delivers the CLI's stdout chunks as they
// arrive, so the daemon's PART lines render while the model is still
// answering; the promise still resolves with the full output, and
// the final TEXT there replaces the streamed text. A host without
// execStream (an older image) falls back to execAsync — the turn
// still works, it just renders when it finishes.

import * as React from "react";
import { View, Text, Pressable, ScrollView, TextInput } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { aiTurnFor, unescapeText } from "./ai-reply";
import {
  agentCommands,
  parsePending,
  parseReceipts,
  riskLabel,
  type AgentReceipt,
  type PendingConsent,
} from "./agent-cli";
import { colorsFor, resolveAccent, selectionTint, type ThemeMode } from "./theme";
import {
  scrollTo,
  subscribeStatus,
  getStatusSnapshot,
  subscribeSurfaceSize,
  getSurfaceSizeSnapshot,
} from "../../rn/renderer/sevyn-renderer";

// Sidebar width (the sketch's panel is ~a quarter of the screen).
export const AI_SIDEBAR_WIDTH = tokens.chat.width;
// The host tokenizer caps a command at 64 tokens (`sevyn ai chat`
// leaves ~60 words for the message), so the input caps first and
// says so — a longer question's tail would otherwise be dropped
// silently.
const MAX_INPUT_CHARS = 300;
// Render cap, mirroring Terminal's RENDERED_LINES: the buffer keeps
// 100 messages, only the last 100 render.
const MAX_MESSAGES = 100;

type ChatMessage =
  | { role: "user"; text: string }
  | {
      role: "ai";
      text: string | null;
      receipt: string | null;
      // True only while the turn is still streaming: the message is
      // the live one, filled in by PART lines until the final TEXT
      // replaces it.
      streaming?: boolean;
    };

interface AiStatusSnapshot {
  "ai.god_mode"?: string;
}

// One `sevyn ...` round trip, off the JS thread. Returns the CLI's
// "<exit-code>\n<output>" shape, parsed like the apps' runCli.
async function runCli(cmd: string): Promise<{ code: number; out: string }> {
  const raw = await Sevyn.execAsync(cmd);
  const nl = raw.indexOf("\n");
  if (nl < 0) return { code: -1, out: raw };
  const code = parseInt(raw.slice(0, nl), 10);
  return { code: Number.isNaN(code) ? -1 : code, out: raw.slice(nl + 1) };
}

// A chat turn, streamed: the CLI prints the daemon's PART lines as
// they arrive, and Sevyn.execStream delivers each stdout chunk to
// onPart while the turn is still running. The promise still resolves
// with the same "<code>\n<output>" shape as execAsync — the PART
// lines are stripped before the final parse, so the counts and the
// TEXT still come from the final line alone. A host without
// execStream (an older image) falls back to execAsync: the turn
// still works, it just renders when it finishes. P9d: the daemon's
// PROGRESS lines (a build-loop step, muse-ai) arrive the same way —
// onProgress gets each one, and they are stripped from the final
// output like PART lines, so a PROGRESS payload can never steal a
// counts or TEXT match. A host without execStream loses both live
// paths at once (the fallback turn still completes, and the final
// TEXT still carries the answer).
async function runChatTurn(
  cmd: string,
  onPart: (text: string) => void,
  onProgress?: (line: string) => void,
): Promise<{ code: number; out: string }> {
  if (typeof Sevyn.execStream !== "function") {
    return runCli(cmd);
  }
  // Chunks are raw pipe reads, not lines: reassemble them here, and
  // unescape each complete PART line the same way parseText does.
  let pending = "";
  let raw: string;
  try {
    raw = await Sevyn.execStream(cmd, (chunk: string) => {
      pending += chunk;
      let nl = pending.indexOf("\n");
      while (nl >= 0) {
        const line = pending.slice(0, nl);
        pending = pending.slice(nl + 1);
        if (line.startsWith("PART ")) {
          const part = unescapeText(line.slice(5));
          if (part !== "") onPart(part);
        } else if (line.startsWith("PROGRESS ") && onProgress) {
          onProgress(line);
        }
        nl = pending.indexOf("\n");
      }
    });
  } catch (_e) {
    return { code: -1, out: "" };
  }
  const nl = raw.indexOf("\n");
  if (nl < 0) return { code: -1, out: raw };
  const code = parseInt(raw.slice(0, nl), 10);
  // Strip the PART and PROGRESS lines: the final counts + TEXT parse
  // must see the final line only — a PART's prose, or a PROGRESS
  // payload, could contain "allowed=" or "text=" and steal the match.
  const out = raw
    .slice(nl + 1)
    .split("\n")
    .filter((l) => !l.startsWith("PART ") && !l.startsWith("PROGRESS "))
    .join("\n");
  return { code: Number.isNaN(code) ? -1 : code, out };
}

// A saved conversation from `sevyn ai chat list`: one `CHAT <id>
// <turns> <title>` line each, newest first, then the `chats=<n>`
// trailer (print_reply strips the "OK " prefix). The title is the
// first user message, truncated by the daemon and escaped to one
// line, so it is unescaped back for display. Returns null when
// the trailer is missing — the list is incomplete or the verb
// failed (an older daemon answers CHAT LIST with a usage error).
interface PastChat {
  id: string;
  turns: number;
  title: string;
}

function parseChatList(out: string): PastChat[] | null {
  const lines = out.split("\n");
  if (!lines.some((l) => l.startsWith("chats="))) return null;
  const chats: PastChat[] = [];
  for (const line of lines) {
    if (!line.startsWith("CHAT ")) continue;
    const rest = line.slice(5);
    const sp1 = rest.indexOf(" ");
    if (sp1 < 0) continue;
    const id = rest.slice(0, sp1);
    const rest2 = rest.slice(sp1 + 1);
    const sp2 = rest2.indexOf(" ");
    const turns = sp2 < 0 ? parseInt(rest2, 10) : parseInt(rest2.slice(0, sp2), 10);
    const title = sp2 < 0 ? "" : unescapeText(rest2.slice(sp2 + 1));
    chats.push({
      id,
      turns: Number.isNaN(turns) ? 0 : turns,
      title: title !== "" ? title : id,
    });
  }
  return chats;
}

// A reopened conversation from `sevyn ai chat open <id>`: one
// `HISTORY user|assistant <escaped>` line per turn, newest first
// (the daemon budgets the reply under the host's 64 KiB exec cap,
// so the oldest turns are the ones trimmed, never the newest),
// then the `chat=<id> turns=<total> shown=<sent>` trailer.
// Returns the turns oldest-first for display, or null when the
// trailer is missing (the open failed or the output was cut).
// Reopened AI turns carry prose only — the action receipts are
// per-turn summaries from the live session, not stored history.
function parseChatOpen(out: string): ChatMessage[] | null {
  const lines = out.split("\n");
  if (!lines.some((l) => l.startsWith("chat="))) return null;
  const msgs: ChatMessage[] = [];
  for (const line of lines) {
    if (line.startsWith("HISTORY user ")) {
      msgs.push({ role: "user", text: unescapeText(line.slice(13)) });
    } else if (line.startsWith("HISTORY assistant ")) {
      msgs.push({
        role: "ai",
        text: unescapeText(line.slice(18)),
        receipt: null,
      });
    }
  }
  // The daemon sends newest first; display is oldest first.
  return msgs.reverse();
}

// P9d — one `PROGRESS <stage> <detail>` line (muse-ai, via the
// daemon): the build loop's step as it happens. The stage is the
// first token; the detail is the rest of the line. The `writing`
// detail is "<id> <relpath>" (both hold no whitespace — the WRITE
// rule forbids it); the `appname` / `appversion` / `appcolor` /
// `appglyph` / `failed` details are one escaped value, unescaped
// back by the caller. Returns null for anything that is not a
// PROGRESS line.
function parseProgress(line: string): {
  stage: string;
  detail: string;
} | null {
  if (!line.startsWith("PROGRESS ")) return null;
  const rest = line.slice(9);
  const sp = rest.indexOf(" ");
  if (sp < 0) return { stage: rest, detail: "" };
  return { stage: rest.slice(0, sp), detail: rest.slice(sp + 1) };
}

// P9d — the builder screen's state. The stage follows the PROGRESS
// lines: writing → building → built → installing → ready, or failed
// at any point. `description` is the model's closing prose (the
// turn's TEXT) — the user-app manifest has no description field, so
// the preview describes the app in the model's own words.
// `launched` is set by "Open it"; `openError` is its failure note
// (a launch failure never re-stages the build as failed — the app
// is installed, only the opening failed).
type BuildStage =
  "idle" | "writing" | "building" | "built" | "installing" | "ready" | "failed";

interface BuildState {
  stage: BuildStage;
  appId: string | null;
  filesWritten: number;
  currentFile: string | null;
  name: string | null;
  version: string | null;
  color: string | null;
  glyph: string | null;
  error: string | null;
  description: string | null;
  launched: boolean;
  openError: string | null;
}

const IDLE_BUILD: BuildState = {
  stage: "idle",
  appId: null,
  filesWritten: 0,
  currentFile: null,
  name: null,
  version: null,
  color: null,
  glyph: null,
  error: null,
  description: null,
  launched: false,
  openError: null,
};

// The manifest's colour rule (build-user-app.mjs validColor): a
// 6-digit hex. Anything else is not a colour the loader would
// accept, so the preview falls back to the violet accent tile.
function isHexColor(s: string | null): s is string {
  return s !== null && /^#[0-9a-fA-F]{6}$/.test(s);
}

// Redesign §8 — the depth tier for cards (conversation rows, the
// builder's idle / preview / failure cards): the host has no
// borderWidth, so the outline is the top-bar edge-ring idiom — a
// 1px-larger View behind the fill (padding 1, the mode's border as
// the edge, inner radius one less than the outer). The flat sunken
// blocks this replaces all shared one fill with no edge at all.
function CardInner(props: {
  fill: string;
  children: React.ReactNode;
  minHeight?: number;
}): React.ReactElement {
  return (
    <View
      style={{
        backgroundColor: props.fill,
        borderRadius: tokens.radii.card - 1,
        paddingTop: tokens.chat.bubblePadY,
        paddingBottom: tokens.chat.bubblePadY,
        paddingLeft: tokens.chat.bubblePadX,
        paddingRight: tokens.chat.bubblePadX,
        minHeight: props.minHeight,
        justifyContent: "center",
      }}
    >
      {props.children}
    </View>
  );
}

function FramedCard(props: {
  fill: string;
  edge: string;
  children: React.ReactNode;
  marginBottom?: number;
  minHeight?: number;
}): React.ReactElement {
  return (
    <View
      style={{
        backgroundColor: props.edge,
        borderRadius: tokens.radii.card,
        padding: 1,
        marginBottom: props.marginBottom ?? 0,
      }}
    >
      <CardInner fill={props.fill} minHeight={props.minHeight}>
        {props.children}
      </CardInner>
    </View>
  );
}

// The pressable twin: the outer ring is the Pressable itself, so
// the row's hit rect is the whole framed card.
function FramedPressable(props: {
  fill: string;
  edge: string;
  testID: string;
  onPress(): void;
  children: React.ReactNode;
  marginBottom?: number;
  minHeight?: number;
}): React.ReactElement {
  return (
    <Pressable
      testID={props.testID}
      onPress={props.onPress}
      style={{
        backgroundColor: props.edge,
        borderRadius: tokens.radii.card,
        padding: 1,
        marginBottom: props.marginBottom ?? 0,
      }}
    >
      <CardInner fill={props.fill} minHeight={props.minHeight}>
        {props.children}
      </CardInner>
    </Pressable>
  );
}

// Redesign §8 — the empty-chat quick prompt pills: tapping one
// sends it as a chat turn at once.
const QUICK_PROMPTS: { label: string; testID: string }[] = [
  { label: "Launch Settings", testID: "ai-sidebar-pill-launch-settings" },
  { label: "Find system logs", testID: "ai-sidebar-pill-find-system-logs" },
  { label: "Build a timer app", testID: "ai-sidebar-pill-build-a-timer-app" },
];

export function AiSidebar(props: {
  onClose(): void;
  // The mode (light | dark), from the `mode` setting — the overlay
  // reads it and passes it down. Required: the sidebar has no other
  // caller, and a missing mode must not silently render dark.
  mode: ThemeMode;
  // Top offset of the sidebar in its surface (default: the top-bar
  // height — the sidebar sits below the top bar). The overlay
  // passes 0: its surface already starts below the top bar (32px
  // top margin), so the sidebar fills the surface exactly.
  top?: number;
  // Full-screen toggle hook (default: none — the width follows the
  // surface size). The overlay passes the host's
  // setOverlayFullscreen, which resizes the layer surface to the
  // whole output (and back to the 360px strip).
  onFullscreenChange?(fullscreen: boolean): void;
}): React.ReactElement {
  // Colours for the mode (P9e): the whole sidebar flips on these —
  // surface, text, the sunken input well, and the violet accent
  // (violet.dark #8B8BFF / violet.light #5B5BD6). The user bubble
  // is the accent tint at the mode's alpha (20% dark / 15% light,
  // tokens.chat.bubbleTintAlpha).
  const C = colorsFor(props.mode);
  const accent = resolveAccent("violet", props.mode);
  const ACCENT_FILL = accent.fill;
  const ACCENT_ON_FILL = accent.onFill;
  const BUBBLE_TINT = selectionTint(
    "violet",
    props.mode,
    tokens.chat.bubbleTintAlpha[props.mode],
  );
  const [fullScreen, setFullScreen] = React.useState(false);
  const [input, setInput] = React.useState("");
  const [messages, setMessages] = React.useState<ChatMessage[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [chatId, setChatId] = React.useState<string | null>(null);
  // P9c: the saved conversations (null until the list loads) and
  // which view is showing. The sidebar opens on the list when
  // there is anything to reopen, and on the composer when there
  // is not; picking a conversation reopens it, and "New
  // conversation" starts a fresh one. startedRef marks that the
  // user has begun something in this open, so a late list reply
  // never yanks the composer away mid-conversation.
  const [pastChats, setPastChats] = React.useState<PastChat[] | null>(null);
  const [view, setView] = React.useState<"list" | "chat" | "builder">("chat");
  const startedRef = React.useRef(false);
  // P9d: the builder screen — its own description input, its own
  // build state, and its own conversation id (a build runs as a
  // fresh CHAT NEW, so the chat view's conversation is untouched).
  // buildRef mirrors the state for the turn-end callback, which
  // reads the stage the PROGRESS lines left behind (a stale closure
  // would see the stage at submit time, not at turn end).
  const [buildDesc, setBuildDesc] = React.useState("");
  const [build, setBuildState] = React.useState<BuildState | null>(null);
  const buildRef = React.useRef<BuildState | null>(null);
  const [buildRunning, setBuildRunning] = React.useState(false);
  const buildChatIdRef = React.useRef<string | null>(null);
  const updateBuild = React.useCallback((fn: (b: BuildState) => BuildState): void => {
    const next = fn(buildRef.current ?? { ...IDLE_BUILD });
    buildRef.current = next;
    setBuildState(next);
  }, []);
  const size = React.useSyncExternalStore(subscribeSurfaceSize, getSurfaceSizeSnapshot);
  const status = React.useSyncExternalStore(
    subscribeStatus,
    getStatusSnapshot,
  ) as AiStatusSnapshot;
  const scrollRef = React.useRef<any>(null);

  const width = fullScreen ? size.width : AI_SIDEBAR_WIDTH;
  const godMode = status["ai.god_mode"] === "on";
  // Typed-actions consent (A4): while the sidebar is open, poll
  // the daemon for pending consent asks and recent receipts.
  // Consent is answered only by these shell-rendered buttons
  // (`sevyn agent consent <id> ...`) — never by conversation text.
  // Destructive asks under God Mode are two-step: Allow arms the
  // card, Confirm answers. Self-rescheduling setTimeout (the host
  // has no setInterval guarantee), stopped on unmount.
  const [pendingConsents, setPendingConsents] = React.useState<PendingConsent[]>([]);
  const [agentReceipts, setAgentReceipts] = React.useState<AgentReceipt[]>([]);
  const [confirmingConsent, setConfirmingConsent] = React.useState<string | null>(null);
  const refreshConsent = React.useCallback(async (): Promise<void> => {
    const [pending, receipts] = await Promise.all([
      runCli(agentCommands.pending),
      runCli(agentCommands.receipts(10)),
    ]);
    if (pending.code === 0) setPendingConsents(parsePending(pending.out));
    if (receipts.code === 0) setAgentReceipts(parseReceipts(receipts.out));
  }, []);
  React.useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = (): void => {
      if (stopped) return;
      void refreshConsent().then(() => {
        if (!stopped) timer = setTimeout(tick, 1500);
      });
    };
    tick();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [refreshConsent]);
  const answerConsent = (
    item: PendingConsent,
    answer: "allow" | "deny" | "always" | "confirm",
  ): void => {
    // Destructive + God Mode: the first Allow only arms the
    // two-step confirm; nothing is sent to the daemon yet.
    if (
      answer === "allow" &&
      item.risk === "destructive" &&
      (godMode || item.god) &&
      confirmingConsent !== item.id
    ) {
      setConfirmingConsent(item.id);
      return;
    }
    setConfirmingConsent(null);
    void runCli(agentCommands.consent(item.id, answer)).then(() => refreshConsent());
  };
  // Redesign §8 — full-screen is a centred column, not a stretch:
  // the header, message list, and composer all sit in a 680px
  // column (undefined in sidebar mode, so they stretch to 360px),
  // and user bubbles cap at 520px instead of 280px. The outer
  // panel stays the full surface width.
  const columnWidth = fullScreen ? tokens.chat.fullscreenColumnWidth : undefined;
  const bubbleMax = fullScreen
    ? tokens.chat.fullscreenBubbleMaxWidth
    : tokens.chat.bubbleMaxWidth;

  // Full-screen toggle + ESC exit share this: the overlay host
  // call resizes the layer surface, so both paths must make it.
  const setFullScreenMode = (next: boolean): void => {
    setFullScreen(next);
    if (props.onFullscreenChange) props.onFullscreenChange(next);
  };

  // "Thinking…" shows only until the first PART lands: once the
  // streaming message has text, the text itself is the indicator.
  const lastMsg = messages[messages.length - 1];
  const showThinking =
    busy &&
    lastMsg !== undefined &&
    lastMsg.role === "ai" &&
    lastMsg.streaming === true &&
    (lastMsg.text === null || lastMsg.text === "");

  // Keep the tail visible (Terminal's GF65 scroll fix: the timer
  // fires on the next host tick, after the state flush + present).
  const scrollToBottom = (): void => {
    setTimeout(() => {
      const inst = scrollRef.current;
      if (inst) scrollTo(inst, 0, 1000000);
    }, 0);
  };

  // P9c: load the saved conversations. A non-zero exit (an older
  // daemon with no CHAT LIST) or a missing trailer means history
  // is unavailable, and the sidebar keeps the always-new
  // conversation. The view flips to the list only before the user
  // has started anything — backToList sets it directly, so a
  // refresh there never flips it away.
  const loadList = React.useCallback((): void => {
    void runCli("sevyn ai chat list").then(({ code, out }) => {
      if (code !== 0) {
        setPastChats([]);
        return;
      }
      const chats = parseChatList(out);
      if (chats === null) {
        setPastChats([]);
        return;
      }
      setPastChats(chats);
      if (!startedRef.current && chats.length > 0) setView("list");
    });
  }, []);

  React.useEffect(() => {
    loadList();
  }, [loadList]);

  // P9c: reopen a saved conversation — the daemon loads it into
  // memory and returns its turns, and the composer continues it.
  // A failure (the file vanished between list and open) leaves
  // the list showing and logs, instead of opening an empty chat.
  const openPastChat = (id: string): void => {
    if (busy) return;
    startedRef.current = true;
    void runCli("sevyn ai chat open " + id).then(({ code, out }) => {
      if (code !== 0) {
        Sevyn.log("AI-SIDEBAR chat open failed id=" + id);
        return;
      }
      const msgs = parseChatOpen(out);
      if (msgs === null) {
        Sevyn.log("AI-SIDEBAR chat open failed id=" + id);
        return;
      }
      setChatId(id);
      setMessages(msgs.slice(-MAX_MESSAGES));
      setView("chat");
      scrollToBottom();
    });
  };

  // P9c: start a fresh conversation from the list. In list view
  // no conversation is open (backToList ended it), so there is
  // nothing to end first.
  const newConversation = (): void => {
    if (busy) return;
    startedRef.current = true;
    setChatId(null);
    setMessages([]);
    setView("chat");
  };

  // P9c: back to the list — end the active conversation first
  // (fire-and-forget, like close: the file keeps it for
  // reopening), then reload the list so the just-ended
  // conversation shows with its latest turn count. Disabled while
  // a turn is running: the streaming callbacks target the message
  // list they appended to.
  const backToList = (): void => {
    if (busy) return;
    if (chatId !== null) {
      void runCli("sevyn ai chat end " + chatId);
    }
    setChatId(null);
    setMessages([]);
    setView("list");
    loadList();
  };

  // P9d: open the builder — a fresh build state, from the list or
  // the empty chat view. Disabled while any turn is running: the
  // streaming callbacks target the state they appended to.
  const openBuilder = (): void => {
    if (busy || buildRunning) return;
    startedRef.current = true;
    buildRef.current = { ...IDLE_BUILD };
    setBuildState({ ...IDLE_BUILD });
    setBuildDesc("");
    setView("builder");
  };

  // P9d: back from the builder to the list — end the build's own
  // conversation first (fire-and-forget, like close: the file keeps
  // it for reopening), then reload the list. Disabled while a build
  // turn is running: the PROGRESS callbacks target this screen's
  // state. The chat view's conversation is untouched — the build
  // ran on its own id.
  const backFromBuilder = (): void => {
    if (buildRunning) return;
    if (buildChatIdRef.current !== null) {
      void runCli("sevyn ai chat end " + buildChatIdRef.current);
    }
    buildChatIdRef.current = null;
    buildRef.current = null;
    setBuildState(null);
    setView("list");
    loadList();
  };

  // P9d: one PROGRESS line from the running build turn, applied to
  // the builder state. `writing` counts the files and names the
  // latest; `building` / `built` / `installing` / `installed` move
  // the stage; the `app*` lines fill in the preview from the
  // manifest; `failed` stages the failure with the step's own
  // reason. An unknown stage is ignored — a newer backend must
  // never break an older screen.
  const applyProgress = (line: string): void => {
    const p = parseProgress(line);
    if (p === null) return;
    if (p.stage === "writing") {
      const sp = p.detail.indexOf(" ");
      const id = sp < 0 ? p.detail : p.detail.slice(0, sp);
      const rel = sp < 0 ? "" : p.detail.slice(sp + 1);
      updateBuild((b) => ({
        ...b,
        stage: "writing",
        appId: id !== "" ? id : b.appId,
        filesWritten: b.filesWritten + 1,
        currentFile: rel !== "" ? unescapeText(rel) : b.currentFile,
      }));
    } else if (p.stage === "building") {
      updateBuild((b) => ({
        ...b,
        stage: "building",
        appId: p.detail !== "" ? p.detail : b.appId,
      }));
    } else if (p.stage === "built") {
      updateBuild((b) => ({
        ...b,
        stage: "built",
        appId: p.detail !== "" ? p.detail : b.appId,
      }));
    } else if (p.stage === "installing") {
      updateBuild((b) => ({
        ...b,
        stage: "installing",
        appId: p.detail !== "" ? p.detail : b.appId,
      }));
    } else if (p.stage === "installed") {
      updateBuild((b) => ({
        ...b,
        stage: "ready",
        appId: p.detail !== "" ? p.detail : b.appId,
      }));
    } else if (p.stage === "appname") {
      updateBuild((b) => ({ ...b, name: unescapeText(p.detail) }));
    } else if (p.stage === "appversion") {
      updateBuild((b) => ({ ...b, version: unescapeText(p.detail) }));
    } else if (p.stage === "appcolor") {
      updateBuild((b) => ({ ...b, color: unescapeText(p.detail) }));
    } else if (p.stage === "appglyph") {
      updateBuild((b) => ({ ...b, glyph: unescapeText(p.detail) }));
    } else if (p.stage === "failed") {
      updateBuild((b) => ({
        ...b,
        stage: "failed",
        error: unescapeText(p.detail),
      }));
    }
    scrollToBottom();
  };

  // P9d: start the build — a fresh conversation, then the turn
  // "Build an app: <description>". The prose streams into the
  // description only at the end (the final TEXT); the screen shows
  // the PROGRESS lines live instead. The turn end settles the
  // state: ready keeps the model's prose as the preview's
  // description; a turn that ends mid-build, or errors, is a
  // failure with the turn's own error — never a silent stall. A
  // host without execStream still completes the turn (runChatTurn
  // falls back), but the PROGRESS lines arrive only with the final
  // output, so the screen jumps to the end state instead of
  // showing the steps live.
  const submitBuild = (): void => {
    const text = buildDesc.trim();
    if (!text || buildRunning || !godMode) return;
    // A retry ends the previous build's conversation first (its
    // file keeps it for reopening) — a build always runs on a
    // fresh conversation. The description stays in the input, so a
    // failed build can be retried as-is.
    if (buildChatIdRef.current !== null) {
      void runCli("sevyn ai chat end " + buildChatIdRef.current);
      buildChatIdRef.current = null;
    }
    setBuildRunning(true);
    updateBuild((b) => ({ ...b, stage: "idle", error: null }));
    scrollToBottom();
    void runCli("sevyn ai chat new").then(({ code, out }) => {
      if (code !== 0) {
        updateBuild((b) => ({
          ...b,
          stage: "failed",
          error: "The AI could not be reached.",
        }));
        Sevyn.log("AI-SIDEBAR build failed: chat open failed");
        setBuildRunning(false);
        scrollToBottom();
        return;
      }
      const m = out.match(/chat=([^\s\n]+)/);
      const id = m ? m[1] : null;
      if (id === null) {
        updateBuild((b) => ({
          ...b,
          stage: "failed",
          error: "The AI could not be reached.",
        }));
        Sevyn.log("AI-SIDEBAR build failed: chat open failed");
        setBuildRunning(false);
        scrollToBottom();
        return;
      }
      buildChatIdRef.current = id;
      void runChatTurn(
        "sevyn ai chat " + id + " Build an app: " + text,
        (_part: string) => {
          // The prose is the preview's description, taken from the
          // final TEXT at turn end — the live tokens have no
          // surface on this screen.
        },
        applyProgress,
      ).then(({ code: tcode, out: tout }) => {
        const r = aiTurnFor(tcode, tout);
        const cur = buildRef.current ?? { ...IDLE_BUILD };
        if (cur.stage === "ready") {
          updateBuild((b) => ({
            ...b,
            description: r.text,
          }));
          Sevyn.log("AI-SIDEBAR build ready id=" + (cur.appId ?? ""));
        } else {
          // The turn ended without an install: an error of its own
          // (aiTurnFor carries it as the text), or the model stopped
          // mid-build. Either way the screen says so — never a
          // silent stall.
          updateBuild((b) => ({
            ...b,
            stage: "failed",
            error:
              r.text ??
              "The build didn't finish — the AI stopped before installing the app.",
          }));
          Sevyn.log(
            "AI-SIDEBAR build failed id=" +
              (cur.appId ?? "") +
              (tcode !== 0 ? " error" : " incomplete"),
          );
        }
        setBuildRunning(false);
        scrollToBottom();
      });
    });
  };

  // P9d: "Open it" — the existing app-launch path (Sevyn.launchApp,
  // the same call the shell's dock uses). A missing launch function
  // (an older overlay host) or a false return is a note on the
  // preview, not a build failure — the app is installed either way.
  const openBuiltApp = (): void => {
    const b = buildRef.current;
    if (!b || !b.appId) return;
    // `app apply` already launched it, so a plain launchApp hits
    // appd's already-running refusal for a single-instance app and
    // read as "couldn't open it" (2026-12-30). Focus the running
    // window first; launch only when nothing is running.
    if (
      (typeof Sevyn.focusApp === "function" && Sevyn.focusApp(b.appId)) ||
      (typeof Sevyn.launchApp === "function" && Sevyn.launchApp(b.appId))
    ) {
      updateBuild((prev) => ({ ...prev, launched: true, openError: null }));
      Sevyn.log("AI-SIDEBAR build opened id=" + b.appId);
    } else {
      updateBuild((prev) => ({
        ...prev,
        openError: "Couldn't open it — launch it from the Launcher.",
      }));
      Sevyn.log("AI-SIDEBAR build open failed id=" + b.appId);
    }
  };

  // Redesign §8 — the active builder step's ellipsis animates. A
  // self-rescheduling setTimeout, not setInterval: the shell
  // runtime installs setTimeout / clearTimeout only (Shell.tsx).
  // The timer runs only while a build turn is live, and the
  // guarded unref keeps a pending tick from holding the e2e
  // harness process open (same shape as Shell.tsx's clock sync).
  const buildActive =
    build !== null &&
    buildRunning &&
    (build.stage === "writing" ||
      build.stage === "building" ||
      build.stage === "built" ||
      build.stage === "installing");
  const [ellipsisTick, setEllipsisTick] = React.useState(0);
  React.useEffect(() => {
    if (!buildActive) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unref = (t: ReturnType<typeof setTimeout> | undefined): void => {
      if (typeof t === "object" && t !== null && "unref" in t) {
        (t as { unref: () => void }).unref();
      }
    };
    const arm = (): void => {
      timer = setTimeout(tick, 450);
      unref(timer);
    };
    const tick = (): void => {
      if (stopped) return;
      setEllipsisTick((t) => t + 1);
      arm();
    };
    arm();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [buildActive]);
  const ellipsis = [".", "..", "..."][ellipsisTick % 3];

  const submit = (text?: string): void => {
    const trimmed = (text ?? input).trim();
    if (!trimmed || busy) return;
    startedRef.current = true;
    setInput("");
    setBusy(true);
    const userMsg: ChatMessage = { role: "user", text: trimmed };
    setMessages((prev) => [...prev, userMsg].slice(-MAX_MESSAGES));
    scrollToBottom();
    // The first send opens the conversation (CHAT NEW); later sends
    // reuse its id. The id is set before the turn runs, so a retry
    // after a failed NEW opens a fresh conversation instead of
    // reusing a dead id.
    const open: Promise<string | null> =
      chatId !== null
        ? Promise.resolve(chatId)
        : runCli("sevyn ai chat new").then(({ code, out }) => {
            if (code !== 0) return null;
            const m = out.match(/chat=([^\s\n]+)/);
            return m ? m[1] : null;
          });
    void open.then((id) => {
      if (id === null) {
        const aiMsg: ChatMessage = {
          role: "ai",
          text: "The AI could not be reached.",
          receipt: null,
        };
        setMessages((prev) => [...prev, aiMsg].slice(-MAX_MESSAGES));
        Sevyn.log("AI-SIDEBAR chat open failed");
        setBusy(false);
        scrollToBottom();
        return;
      }
      if (chatId === null) setChatId(id);
      // The AI message lands now, empty and streaming: the first
      // PART fills it in, and "Thinking…" shows only until then.
      // The turn's end replaces it with the final text + receipt.
      const streamingMsg: ChatMessage = {
        role: "ai",
        text: "",
        receipt: null,
        streaming: true,
      };
      setMessages((prev) => [...prev, streamingMsg].slice(-MAX_MESSAGES));
      scrollToBottom();
      void runChatTurn("sevyn ai chat " + id + " " + trimmed, (part) => {
        setMessages((prev) => {
          const next = [...prev];
          const last = next[next.length - 1];
          if (!last || last.role !== "ai" || !last.streaming) return prev;
          next[next.length - 1] = {
            ...last,
            text: (last.text ?? "") + part,
          };
          return next.slice(-MAX_MESSAGES);
        });
        scrollToBottom();
      }).then(({ code, out }) => {
        const r = aiTurnFor(code, out);
        const aiMsg: ChatMessage = {
          role: "ai",
          text: r.text,
          receipt: r.receipt,
        };
        setMessages((prev) => {
          const next = [...prev];
          const last = next[next.length - 1];
          if (last && last.role === "ai" && last.streaming) {
            next[next.length - 1] = aiMsg;
            return next.slice(-MAX_MESSAGES);
          }
          return [...prev, aiMsg].slice(-MAX_MESSAGES);
        });
        // Harness marker, mirroring Terminal's TERMINAL ai-ask line.
        if (code === 0) {
          Sevyn.log(
            "AI-SIDEBAR chat allowed=" +
              r.allowed +
              " denied=" +
              r.denied +
              " failed=" +
              r.failed,
          );
        } else {
          Sevyn.log("AI-SIDEBAR chat failed code=" + code);
        }
        setBusy(false);
        scrollToBottom();
      });
    });
  };

  // End the conversation first (fire-and-forget: the shell unmounts
  // on close, so awaiting would never resolve) — the daemon frees
  // the in-memory slot, but the persisted file keeps the
  // conversation for reopening (P9c). Then close. P9d: the build's
  // own conversation ends too — a build left running would keep
  // its slot, and its PROGRESS callbacks target this screen.
  const close = (): void => {
    if (chatId !== null) {
      void runCli("sevyn ai chat end " + chatId);
    }
    if (buildChatIdRef.current !== null) {
      void runCli("sevyn ai chat end " + buildChatIdRef.current);
    }
    props.onClose();
  };

  return (
    <View
      testID="ai-sidebar"
      style={{
        position: "absolute",
        top: props.top ?? tokens.topbar.height,
        right: 0,
        bottom: 0,
        width,
        backgroundColor: C.surface,
        flexDirection: "column",
        // Redesign §8: full-screen centres a 680px column — the
        // header, list, and composer below all take columnWidth
        // and this centres them. Sidebar mode stretches (default).
        alignItems: fullScreen ? "center" : "stretch",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          height: tokens.chat.headerHeight,
          width: columnWidth,
          backgroundColor: C.surface,
          alignItems: "center",
          paddingLeft: tokens.topbar.padX,
          paddingRight: tokens.topbar.padX,
        }}
      >
        {/* P9c: back to the conversation list — shown in a chat
            view when there is a list behind it, and hidden while
            a turn is running (the streaming callbacks target the
            message list they appended to). P9d: the builder has
            the same back button (it ends the build's own
            conversation, never the chat's), hidden while a build
            turn is running for the same reason. */}
        {view === "chat" && pastChats !== null && pastChats.length > 0 && !busy ? (
          <Pressable
            testID="ai-sidebar-back"
            onPress={backToList}
            style={{
              height: tokens.chat.buttonHeight,
              marginRight: tokens.spacing.buttonGap,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text
              style={{
                fontSize: tokens.type.secondary.size,
                color: C.textSecondary,
              }}
            >
              ‹ Chats
            </Text>
          </Pressable>
        ) : view === "builder" && !buildRunning ? (
          <Pressable
            testID="ai-builder-back"
            onPress={backFromBuilder}
            style={{
              height: tokens.chat.buttonHeight,
              marginRight: tokens.spacing.buttonGap,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text
              style={{
                fontSize: tokens.type.secondary.size,
                color: C.textSecondary,
              }}
            >
              ‹ Chats
            </Text>
          </Pressable>
        ) : null}
        <Text
          style={{
            fontSize: tokens.type.windowTitle.size,
            fontWeight: "bold",
            color: C.textPrimary,
            flex: 1,
          }}
        >
          {view === "builder" ? "Build an app" : "AI"}
        </Text>
        {/* Mode indicator (§2.8): the mode is always visible — the
            amber GOD mark when god mode is on, a plain Standard
            label when off. Same statusd key as the tray GOD pill. */}
        {godMode ? (
          <View
            style={{
              height: tokens.chat.godPillHeight,
              marginRight: tokens.spacing.buttonGap,
              paddingHorizontal: tokens.chat.godPillPadX,
              borderRadius: tokens.radii.button,
              backgroundColor: tokens.color.fixed.godBackground,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text
              style={{
                fontSize: tokens.type.caption.size,
                color: tokens.color.fixed.godText,
                fontWeight: "bold",
              }}
            >
              GOD
            </Text>
          </View>
        ) : (
          <Text
            style={{
              fontSize: tokens.type.secondary.size,
              color: C.textSecondary,
              marginLeft: tokens.spacing.buttonGap,
            }}
          >
            Standard
          </Text>
        )}
        <Pressable
          testID="ai-sidebar-fullscreen"
          onPress={() => setFullScreenMode(!fullScreen)}
          style={{
            height: tokens.chat.buttonHeight,
            marginRight: tokens.topbar.padX,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text
            style={{
              fontSize: tokens.type.secondary.size,
              color: C.textSecondary,
            }}
          >
            {fullScreen ? "Exit full screen" : "Full screen"}
          </Text>
        </Pressable>
        <Pressable
          testID="ai-sidebar-close"
          onPress={close}
          style={{
            height: tokens.chat.buttonHeight,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text
            style={{
              fontSize: tokens.type.secondary.size,
              color: C.textSecondary,
            }}
          >
            Close
          </Text>
        </Pressable>
      </View>
      {/* Depth tier: a 1px hairline under the header, so the chrome
          reads as a separate surface from the message list below. */}
      <View
        style={{
          width: columnWidth,
          height: 1,
          backgroundColor: C.borderHairline,
        }}
      />
      <ScrollView
        ref={scrollRef}
        style={{
          flex: 1,
          width: columnWidth,
          paddingLeft: tokens.topbar.padX,
          paddingRight: tokens.topbar.padX,
          paddingTop: tokens.topbar.padX,
          paddingBottom: tokens.topbar.padX,
        }}
      >
        {view === "builder" ? (
          // P9d: the builder screen — describe, then the build's
          // progress, then the preview with "Open it". The describe
          // card shows while idle; the steps show while the turn
          // runs; the preview shows when installed; the failure
          // card shows when the build did not finish.
          <View>
            {build !== null &&
            build.stage !== "idle" &&
            build.stage !== "ready" &&
            build.stage !== "failed" ? (
              <View>
                {(() => {
                  // Step order: writing < building < built <
                  // installing < ready. A step is done when the
                  // build has passed it, active when it is the
                  // current one.
                  const order: Record<BuildStage, number> = {
                    idle: 0,
                    writing: 1,
                    building: 2,
                    built: 3,
                    installing: 4,
                    ready: 5,
                    failed: -1,
                  };
                  const at = order[build.stage];
                  const step = (
                    label: string,
                    detail: string | null,
                    stepAt: number,
                  ): React.ReactElement => {
                    const state =
                      at > stepAt ? "done" : at === stepAt ? "active" : "pending";
                    return (
                      <View
                        style={{
                          flexDirection: "row",
                          marginBottom: tokens.topbar.padX,
                        }}
                      >
                        <View
                          style={{
                            width: tokens.chat.monogramSize,
                            alignItems: "center",
                            marginRight: tokens.chat.aiGap,
                          }}
                        >
                          <Text
                            style={{
                              fontSize: tokens.type.body.size,
                              color:
                                state === "done"
                                  ? ACCENT_FILL
                                  : state === "active"
                                    ? ACCENT_FILL
                                    : C.textMuted,
                              fontWeight: "bold",
                            }}
                          >
                            {state === "done" ? "✓" : state === "active" ? ellipsis : "·"}
                          </Text>
                        </View>
                        <View style={{ flex: 1 }}>
                          <Text
                            style={{
                              fontSize: tokens.type.body.size,
                              color: state === "pending" ? C.textMuted : C.textPrimary,
                            }}
                          >
                            {label}
                          </Text>
                          {detail !== null ? (
                            <Text
                              style={{
                                fontSize: tokens.type.caption.size,
                                color: C.textMuted,
                                marginTop: tokens.chat.receiptGap,
                              }}
                            >
                              {detail}
                            </Text>
                          ) : null}
                        </View>
                      </View>
                    );
                  };
                  return (
                    <View>
                      {step(
                        "Writing files",
                        build.filesWritten > 0
                          ? build.filesWritten === 1
                            ? "1 file" +
                              (build.currentFile !== null
                                ? " — " + build.currentFile
                                : "")
                            : build.filesWritten +
                              " files" +
                              (build.currentFile !== null
                                ? " — " + build.currentFile
                                : "")
                          : null,
                        1,
                      )}
                      {step("Building the bundle", null, 2)}
                      {step("Built", null, 3)}
                      {step("Installing", build.appId !== null ? build.appId : null, 4)}
                    </View>
                  );
                })()}
              </View>
            ) : null}
            {build !== null && build.stage === "idle" && buildRunning ? (
              <Text style={{ fontSize: tokens.type.body.size, color: C.textMuted }}>
                Asking the AI to build it…
              </Text>
            ) : null}
            {(build === null || build.stage === "idle") && !buildRunning ? (
              <View>
                <Text
                  style={{
                    fontSize: tokens.type.body.size,
                    color: C.textPrimary,
                    marginBottom: tokens.topbar.padX,
                  }}
                >
                  Describe the app you want — the AI writes it, builds the bundle, and
                  installs it.
                </Text>
                {!godMode ? (
                  <FramedCard
                    fill={C.sunken}
                    edge={C.border}
                    marginBottom={tokens.topbar.padX}
                  >
                    <Text
                      style={{
                        fontSize: tokens.type.body.size,
                        color: C.textPrimary,
                        fontWeight: "bold",
                      }}
                    >
                      Building apps needs god mode
                    </Text>
                    <Text
                      style={{
                        fontSize: tokens.type.caption.size,
                        color: C.textMuted,
                        marginTop: tokens.chat.receiptGap,
                      }}
                    >
                      Turn it on in Settings → AI, then come back — the AI can&apos;t
                      enable it itself.
                    </Text>
                  </FramedCard>
                ) : null}
                <TextInput
                  testID="ai-builder-input"
                  value={buildDesc}
                  onChangeText={(t: string) => setBuildDesc(t.slice(0, MAX_INPUT_CHARS))}
                  onSubmitEditing={submitBuild}
                  onEscape={fullScreen ? () => setFullScreenMode(false) : undefined}
                  placeholder="Describe the app to build…"
                  autoFocus
                  style={{
                    height: tokens.chat.wellHeight,
                    backgroundColor: C.sunken,
                    borderRadius: tokens.radii.window,
                    fontSize: tokens.type.body.size,
                    color: C.textPrimary,
                    paddingLeft: tokens.spacing.buttonGap,
                    paddingRight: tokens.spacing.buttonGap,
                    marginBottom: tokens.topbar.padX,
                  }}
                />
                <Pressable
                  testID="ai-builder-build"
                  onPress={submitBuild}
                  style={{
                    height: tokens.chat.sendHeight,
                    paddingLeft: tokens.chat.sendPadX,
                    paddingRight: tokens.chat.sendPadX,
                    borderRadius: tokens.radii.button,
                    backgroundColor: godMode ? ACCENT_FILL : C.sunken,
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <Text
                    style={{
                      fontSize: tokens.type.secondary.size,
                      color: godMode ? ACCENT_ON_FILL : C.textMuted,
                      fontWeight: "bold",
                    }}
                  >
                    Build it
                  </Text>
                </Pressable>
              </View>
            ) : null}
            {build !== null && build.stage === "ready" ? (
              // The preview: the manifest's glyph tile (the app's
              // colour + glyph, the same tile the dock draws) +
              // name + version, the model's closing prose as the
              // description, and "Open it". The preview is the
              // raised tier: the panel's own fill, defined by the
              // edge ring alone.
              <FramedCard fill={C.elevated} edge={C.border}>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    marginBottom: tokens.topbar.padX,
                  }}
                >
                  <View
                    style={{
                      width: tokens.chat.previewTileSize,
                      height: tokens.chat.previewTileSize,
                      borderRadius: tokens.radii.window,
                      backgroundColor: isHexColor(build.color)
                        ? build.color
                        : ACCENT_FILL,
                      justifyContent: "center",
                      alignItems: "center",
                      marginRight: tokens.chat.aiGap,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: tokens.type.title2.size,
                        color: "#FFFFFF",
                        fontWeight: "bold",
                      }}
                    >
                      {build.glyph !== null && build.glyph !== ""
                        ? build.glyph
                        : (build.name ?? build.appId ?? "?").slice(0, 1)}
                    </Text>
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text
                      style={{
                        fontSize: tokens.type.windowTitle.size,
                        color: C.textPrimary,
                        fontWeight: "bold",
                      }}
                    >
                      {build.name ?? build.appId ?? "Your app"}
                    </Text>
                    <Text
                      style={{
                        fontSize: tokens.type.caption.size,
                        color: C.textMuted,
                        marginTop: tokens.chat.receiptGap,
                      }}
                    >
                      {build.version !== null
                        ? "Version " + build.version
                        : (build.appId ?? "")}
                    </Text>
                  </View>
                </View>
                {build.description !== null ? (
                  <Text
                    style={{
                      fontSize: tokens.type.body.size,
                      color: C.textPrimary,
                      marginBottom: tokens.topbar.padX,
                    }}
                  >
                    {build.description}
                  </Text>
                ) : null}
                <Pressable
                  testID="ai-builder-open"
                  onPress={openBuiltApp}
                  style={{
                    height: tokens.chat.sendHeight,
                    paddingLeft: tokens.chat.sendPadX,
                    paddingRight: tokens.chat.sendPadX,
                    borderRadius: tokens.radii.button,
                    backgroundColor: ACCENT_FILL,
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <Text
                    style={{
                      fontSize: tokens.type.secondary.size,
                      color: ACCENT_ON_FILL,
                      fontWeight: "bold",
                    }}
                  >
                    {build.launched ? "Opened ✓" : "Open it"}
                  </Text>
                </Pressable>
                {build.openError !== null ? (
                  <Text
                    style={{
                      fontSize: tokens.type.caption.size,
                      color: C.textMuted,
                      marginTop: tokens.chat.receiptGap,
                    }}
                  >
                    {build.openError}
                  </Text>
                ) : null}
                <Pressable
                  testID="ai-builder-again"
                  onPress={() => {
                    if (buildChatIdRef.current !== null) {
                      void runCli("sevyn ai chat end " + buildChatIdRef.current);
                      buildChatIdRef.current = null;
                    }
                    buildRef.current = { ...IDLE_BUILD };
                    setBuildState({ ...IDLE_BUILD });
                    setBuildDesc("");
                  }}
                  style={{
                    height: tokens.chat.sendHeight,
                    marginTop: tokens.spacing.buttonGap,
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <Text
                    style={{
                      fontSize: tokens.type.secondary.size,
                      color: C.textSecondary,
                    }}
                  >
                    Build another
                  </Text>
                </Pressable>
              </FramedCard>
            ) : null}
            {build !== null && build.stage === "failed" ? (
              // The failure card: a danger edge ring, so a failed
              // build reads as a warning at a glance — never a
              // silent stall, and never the same quiet card as a
              // healthy state.
              <FramedCard fill={C.sunken} edge={tokens.color.danger[props.mode]}>
                <Text
                  style={{
                    fontSize: tokens.type.body.size,
                    color: C.textPrimary,
                    fontWeight: "bold",
                  }}
                >
                  The build didn&apos;t finish
                </Text>
                {build.error !== null ? (
                  <Text
                    style={{
                      fontSize: tokens.type.body.size,
                      color: C.textPrimary,
                      marginTop: tokens.chat.receiptGap,
                    }}
                  >
                    {build.error}
                  </Text>
                ) : null}
                <Pressable
                  testID="ai-builder-retry"
                  onPress={() => {
                    updateBuild(() => ({ ...IDLE_BUILD }));
                  }}
                  style={{
                    height: tokens.chat.sendHeight,
                    marginTop: tokens.topbar.padX,
                    paddingLeft: tokens.chat.sendPadX,
                    paddingRight: tokens.chat.sendPadX,
                    borderRadius: tokens.radii.button,
                    backgroundColor: ACCENT_FILL,
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <Text
                    style={{
                      fontSize: tokens.type.secondary.size,
                      color: ACCENT_ON_FILL,
                      fontWeight: "bold",
                    }}
                  >
                    Try again
                  </Text>
                </Pressable>
              </FramedCard>
            ) : null}
          </View>
        ) : view === "list" ? (
          // P9c: the conversation list — a "New conversation" row
          // plus one row per saved conversation (title + turn
          // count), newest first as the daemon lists them. The
          // list loads on open; a null list is still loading.
          pastChats === null ? (
            <Text style={{ fontSize: tokens.type.body.size, color: C.textMuted }}>
              Loading conversations…
            </Text>
          ) : (
            <View>
              <Pressable
                testID="ai-sidebar-new-chat"
                onPress={newConversation}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  marginBottom: tokens.topbar.padX,
                  paddingTop: tokens.chat.bubblePadY,
                  paddingBottom: tokens.chat.bubblePadY,
                  paddingLeft: tokens.chat.bubblePadX,
                  paddingRight: tokens.chat.bubblePadX,
                  borderRadius: tokens.radii.card,
                  backgroundColor: BUBBLE_TINT,
                }}
              >
                <Text
                  style={{
                    fontSize: tokens.type.body.size,
                    color: C.textPrimary,
                    fontWeight: "bold",
                  }}
                >
                  + New conversation
                </Text>
              </Pressable>
              {/* P9d: the app-builder screen — describe the app,
                  watch it build, open it when it is ready. God
                  mode only: the caption says so when it is off. */}
              <FramedPressable
                testID="ai-sidebar-build-app"
                onPress={openBuilder}
                fill={C.sunken}
                edge={C.border}
                marginBottom={tokens.topbar.padX}
                minHeight={44}
              >
                <Text
                  style={{
                    fontSize: tokens.type.body.size,
                    color: C.textPrimary,
                    fontWeight: "bold",
                  }}
                >
                  Build an app
                </Text>
                <Text
                  style={{
                    fontSize: tokens.type.caption.size,
                    color: C.textMuted,
                    marginTop: tokens.chat.receiptGap,
                  }}
                >
                  {godMode
                    ? "Describe it — the AI builds and installs it"
                    : "Needs god mode — turn it on in Settings → AI"}
                </Text>
              </FramedPressable>
              {/* Redesign §8: section header over the saved chats. */}
              {pastChats.length > 0 ? (
                <Text
                  style={{
                    fontSize: tokens.type.body.size,
                    fontWeight: "bold",
                    color: C.textSecondary,
                    marginBottom: tokens.spacing.buttonGap,
                  }}
                >
                  Conversations
                </Text>
              ) : null}
              {pastChats.map((c) => (
                <FramedPressable
                  key={c.id}
                  testID={"ai-sidebar-open-" + c.id}
                  onPress={() => openPastChat(c.id)}
                  fill={C.sunken}
                  edge={C.border}
                  marginBottom={tokens.topbar.padX}
                  minHeight={44}
                >
                  <Text
                    style={{
                      fontSize: tokens.type.body.size,
                      color: C.textPrimary,
                    }}
                  >
                    {c.title}
                  </Text>
                  <Text
                    style={{
                      fontSize: tokens.type.caption.size,
                      color: C.textMuted,
                      marginTop: tokens.chat.receiptGap,
                    }}
                  >
                    {c.turns === 1 ? "1 turn" : c.turns + " turns"}
                  </Text>
                </FramedPressable>
              ))}
            </View>
          )
        ) : messages.length === 0 ? (
          <View>
            {/* Redesign §8 — first-run greeting: the Sevyn AI
                monogram, the greeting, and quick prompt pills
                that send at once. */}
            <View
              style={{
                width: tokens.chat.previewTileSize,
                height: tokens.chat.previewTileSize,
                borderRadius: tokens.radii.window,
                backgroundColor: ACCENT_FILL,
                justifyContent: "center",
                alignItems: "center",
                marginBottom: tokens.topbar.padX,
              }}
            >
              <Text
                style={{
                  fontSize: tokens.type.windowTitle.size,
                  color: ACCENT_ON_FILL,
                  fontWeight: "bold",
                }}
              >
                AI
              </Text>
            </View>
            <Text
              style={{
                fontSize: tokens.type.body.size,
                color: C.textMuted,
                marginBottom: tokens.topbar.padX,
              }}
            >
              Ask the AI to do something — launch an app, change a setting, find a file.
            </Text>
            <View
              style={{
                flexDirection: "row",
                marginBottom: tokens.spacing.buttonGap,
              }}
            >
              {QUICK_PROMPTS.slice(0, 2).map((p, i) => (
                <Pressable
                  key={p.testID}
                  testID={p.testID}
                  onPress={() => submit(p.label)}
                  style={{
                    height: tokens.chat.buttonHeight,
                    paddingLeft: tokens.spacing.buttonGap,
                    paddingRight: tokens.spacing.buttonGap,
                    marginRight: i === 0 ? tokens.spacing.buttonGap : 0,
                    borderRadius: tokens.radii.pill,
                    backgroundColor: BUBBLE_TINT,
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <Text
                    style={{
                      fontSize: tokens.type.body.size,
                      color: C.textPrimary,
                    }}
                  >
                    {p.label}
                  </Text>
                </Pressable>
              ))}
            </View>
            <View
              style={{
                flexDirection: "row",
                marginBottom: tokens.topbar.padX,
              }}
            >
              {QUICK_PROMPTS.slice(2).map((p) => (
                <Pressable
                  key={p.testID}
                  testID={p.testID}
                  onPress={() => submit(p.label)}
                  style={{
                    height: tokens.chat.buttonHeight,
                    paddingLeft: tokens.spacing.buttonGap,
                    paddingRight: tokens.spacing.buttonGap,
                    borderRadius: tokens.radii.pill,
                    backgroundColor: BUBBLE_TINT,
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <Text
                    style={{
                      fontSize: tokens.type.body.size,
                      color: C.textPrimary,
                    }}
                  >
                    {p.label}
                  </Text>
                </Pressable>
              ))}
            </View>
            {/* P9d: the builder is reachable from a fresh chat too
                — the list only shows when there is something to
                reopen, so the empty chat carries its own entry. */}
            <FramedPressable
              testID="ai-sidebar-build-app"
              onPress={openBuilder}
              fill={C.sunken}
              edge={C.border}
              minHeight={44}
            >
              <Text
                style={{
                  fontSize: tokens.type.body.size,
                  color: C.textPrimary,
                  fontWeight: "bold",
                }}
              >
                Build an app
              </Text>
              <Text
                style={{
                  fontSize: tokens.type.caption.size,
                  color: C.textMuted,
                  marginTop: tokens.chat.receiptGap,
                }}
              >
                {godMode
                  ? "Describe it — the AI builds and installs it"
                  : "Needs god mode — turn it on in Settings → AI"}
              </Text>
            </FramedPressable>
          </View>
        ) : (
          messages.slice(-MAX_MESSAGES).map((m, i) =>
            m.role === "user" ? (
              <View
                key={i}
                style={{
                  flexDirection: "row",
                  justifyContent: "flex-end",
                  marginBottom: tokens.topbar.padX,
                }}
              >
                <View
                  style={{
                    maxWidth: bubbleMax,
                    backgroundColor: BUBBLE_TINT,
                    borderRadius: tokens.radii.window,
                    paddingTop: tokens.chat.bubblePadY,
                    paddingBottom: tokens.chat.bubblePadY,
                    paddingLeft: tokens.chat.bubblePadX,
                    paddingRight: tokens.chat.bubblePadX,
                  }}
                >
                  <Text
                    style={{
                      fontSize: tokens.type.body.size,
                      color: C.textPrimary,
                    }}
                  >
                    {m.text}
                  </Text>
                </View>
              </View>
            ) : (
              <View
                key={i}
                style={{
                  flexDirection: "row",
                  marginBottom: tokens.topbar.padX,
                }}
              >
                <View
                  style={{
                    width: tokens.chat.monogramSize,
                    height: tokens.chat.monogramSize,
                    borderRadius: tokens.radii.button,
                    backgroundColor: ACCENT_FILL,
                    justifyContent: "center",
                    alignItems: "center",
                    marginRight: tokens.chat.aiGap,
                  }}
                >
                  <Text
                    style={{
                      fontSize: tokens.type.minimum,
                      color: ACCENT_ON_FILL,
                      fontWeight: "bold",
                    }}
                  >
                    AI
                  </Text>
                </View>
                <View style={{ flex: 1 }}>
                  {m.text !== null ? (
                    <Text
                      style={{
                        fontSize: tokens.type.body.size,
                        color: C.textPrimary,
                      }}
                    >
                      {m.text}
                    </Text>
                  ) : null}
                  {m.receipt !== null ? (
                    // The receipt sits in the AI text column
                    // (monogram 24 + aiGap 12), aligned under the
                    // prose — the redesign's 32px indent reads as
                    // this column; see NOTES.md for the 4px variance.
                    <View
                      style={{
                        flexDirection: "row",
                        marginTop: tokens.chat.receiptGap,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: tokens.type.caption.size,
                          color: ACCENT_FILL,
                        }}
                      >
                        ✓
                      </Text>
                      <Text
                        style={{
                          fontSize: tokens.type.caption.size,
                          color: C.textMuted,
                          marginLeft: tokens.chat.receiptCheckGap,
                        }}
                      >
                        {m.receipt}
                      </Text>
                    </View>
                  ) : null}
                </View>
              </View>
            ),
          )
        )}
        {showThinking ? (
          <Text style={{ fontSize: tokens.type.body.size, color: C.textMuted }}>
            Thinking…
          </Text>
        ) : null}
      </ScrollView>
      {/* Typed-actions consent cards (A4): pending asks pin above
          the composer so they never scroll away; receipts from
          the daemon render under them. */}
      {pendingConsents.length > 0 || agentReceipts.length > 0 ? (
        <View
          style={{
            width: columnWidth,
            paddingLeft: tokens.topbar.padX,
            paddingRight: tokens.topbar.padX,
            paddingBottom: tokens.spacing.buttonGap,
          }}
        >
          {pendingConsents.map((item) => {
            const destructive = item.risk === "destructive";
            const confirming =
              confirmingConsent === item.id || item.stage === "awaiting_confirm";
            return (
              <View
                key={item.id}
                testID={"agent-consent-" + item.id}
                style={{
                  backgroundColor: C.sunken,
                  borderRadius: tokens.radii.window,
                  paddingTop: tokens.chat.bubblePadY,
                  paddingBottom: tokens.chat.bubblePadY,
                  paddingLeft: tokens.chat.bubblePadX,
                  paddingRight: tokens.chat.bubblePadX,
                  marginTop: tokens.spacing.buttonGap,
                }}
              >
                <Text
                  style={{
                    fontSize: tokens.type.caption.size,
                    fontWeight: "bold",
                    color: destructive ? (props.mode === "dark" ? tokens.color.danger.textDark : tokens.color.danger.textLight) : ACCENT_FILL,
                  }}
                >
                  {riskLabel(item.risk) +
                    (item.app !== "" ? " · " + item.app : "") +
                    (godMode || item.god ? " · GOD" : "")}
                </Text>
                <Text
                  style={{
                    fontSize: tokens.type.body.size,
                    color: C.textPrimary,
                    marginTop: tokens.chat.receiptGap,
                  }}
                >
                  {item.summary}
                </Text>
                {Object.entries(item.params).map(([k, v]) => (
                  <Text
                    key={k}
                    style={{
                      fontSize: tokens.type.caption.size,
                      color: C.textSecondary,
                      marginTop: tokens.chat.receiptGap,
                    }}
                  >
                    {k + ": " + (typeof v === "string" ? v : JSON.stringify(v))}
                  </Text>
                ))}
                {confirming ? (
                  <Text
                    style={{
                      fontSize: tokens.type.caption.size,
                      color: (props.mode === "dark" ? tokens.color.danger.textDark : tokens.color.danger.textLight),
                      marginTop: tokens.chat.receiptGap,
                    }}
                  >
                    God Mode is on — tap Confirm to go ahead. This cannot be undone
                    from here.
                  </Text>
                ) : null}
                <View
                  style={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    marginTop: tokens.spacing.buttonGap,
                  }}
                >
                  <Pressable
                    testID={"agent-consent-allow-" + item.id}
                    onPress={() =>
                      answerConsent(item, confirming ? "confirm" : "allow")
                    }
                    style={{
                      minHeight: 44,
                      paddingLeft: tokens.chat.sendPadX,
                      paddingRight: tokens.chat.sendPadX,
                      borderRadius: tokens.radii.button,
                      backgroundColor: destructive
                        ? tokens.color.danger[props.mode]
                        : ACCENT_FILL,
                      justifyContent: "center",
                      alignItems: "center",
                      marginRight: tokens.spacing.buttonGap,
                      marginBottom: tokens.spacing.buttonGap,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: tokens.type.secondary.size,
                        color: "#ffffff",
                        fontWeight: "bold",
                      }}
                    >
                      {confirming ? "Confirm" : "Allow once"}
                    </Text>
                  </Pressable>
                  {item.risk === "sensitive" ? (
                    <Pressable
                      testID={"agent-consent-always-" + item.id}
                      onPress={() => answerConsent(item, "always")}
                      style={{
                        minHeight: 44,
                        paddingLeft: tokens.chat.sendPadX,
                        paddingRight: tokens.chat.sendPadX,
                        borderRadius: tokens.radii.button,
                        backgroundColor: BUBBLE_TINT,
                        justifyContent: "center",
                        alignItems: "center",
                        marginRight: tokens.spacing.buttonGap,
                        marginBottom: tokens.spacing.buttonGap,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: tokens.type.secondary.size,
                          color: C.textPrimary,
                          fontWeight: "bold",
                        }}
                      >
                        Always allow this action
                      </Text>
                    </Pressable>
                  ) : null}
                  <Pressable
                    testID={"agent-consent-deny-" + item.id}
                    onPress={() => answerConsent(item, "deny")}
                    style={{
                      minHeight: 44,
                      paddingLeft: tokens.chat.sendPadX,
                      paddingRight: tokens.chat.sendPadX,
                      borderRadius: tokens.radii.button,
                      backgroundColor: BUBBLE_TINT,
                      justifyContent: "center",
                      alignItems: "center",
                      marginBottom: tokens.spacing.buttonGap,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: tokens.type.secondary.size,
                        color: C.textPrimary,
                        fontWeight: "bold",
                      }}
                    >
                      Don&apos;t allow
                    </Text>
                  </Pressable>
                </View>
              </View>
            );
          })}
          {agentReceipts.slice(-5).map((r, i) => (
            <View
              key={i}
              style={{ flexDirection: "row", marginTop: tokens.chat.receiptGap }}
            >
              <Text
                style={{
                  fontSize: tokens.type.caption.size,
                  color: r.ok === false ? (props.mode === "dark" ? tokens.color.danger.textDark : tokens.color.danger.textLight) : ACCENT_FILL,
                }}
              >
                {r.ok === false ? "✕" : "✓"}
              </Text>
              <Text
                style={{
                  fontSize: tokens.type.caption.size,
                  color: C.textMuted,
                  marginLeft: tokens.chat.receiptCheckGap,
                  flex: 1,
                }}
              >
                {r.summary}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {/* P9c: the composer belongs to the chat view — the list
          view has no input, only the "New conversation" row. */}
      {view === "chat" ? (
        <View
          style={{
            width: columnWidth,
            flexDirection: "column",
          }}
        >
          {/* Depth tier: a 1px hairline above the composer, so the
              input well reads as a separate surface from the list. */}
          <View
            style={{
              height: 1,
              backgroundColor: C.borderHairline,
            }}
          />
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              paddingLeft: tokens.topbar.padX,
              paddingRight: tokens.topbar.padX,
              paddingTop: tokens.spacing.buttonGap,
              paddingBottom: tokens.topbar.padX,
            }}
          >
            <TextInput
              testID="ai-sidebar-input"
              value={input}
              onChangeText={(t: string) => setInput(t.slice(0, MAX_INPUT_CHARS))}
              onSubmitEditing={() => submit()}
              // Redesign §8: ESC exits full-screen. The callback
              // replaces the blur, so it is only set while
              // full-screen — otherwise ESC keeps its default blur.
              onEscape={fullScreen ? () => setFullScreenMode(false) : undefined}
              placeholder="Ask the AI…"
              autoFocus
              style={{
                flex: 1,
                height: tokens.chat.wellHeight,
                backgroundColor: C.sunken,
                borderRadius: tokens.radii.window,
                fontSize: tokens.type.body.size,
                color: C.textPrimary,
                paddingLeft: tokens.spacing.buttonGap,
                paddingRight: tokens.spacing.buttonGap,
              }}
            />
            <Pressable
              testID="ai-sidebar-send"
              onPress={() => submit()}
              style={{
                marginLeft: tokens.spacing.controlGap,
                height: tokens.chat.sendHeight,
                paddingLeft: tokens.chat.sendPadX,
                paddingRight: tokens.chat.sendPadX,
                borderRadius: tokens.radii.button,
                backgroundColor: ACCENT_FILL,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text
                style={{
                  fontSize: tokens.type.secondary.size,
                  color: ACCENT_ON_FILL,
                  fontWeight: "bold",
                }}
              >
                Send
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}
