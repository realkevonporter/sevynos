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
// still works, it just renders when it finishes.
async function runChatTurn(
  cmd: string,
  onPart: (text: string) => void,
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
  // Strip the PART lines: the final counts + TEXT parse must see
  // the final line only — a PART's prose could contain "allowed="
  // or "text=" and steal the match.
  const out = raw
    .slice(nl + 1)
    .split("\n")
    .filter((l) => !l.startsWith("PART "))
    .join("\n");
  return { code: Number.isNaN(code) ? -1 : code, out };
}

function parseCounts(out: string): {
  allowed: number;
  denied: number;
  failed: number;
  error: string | null;
} {
  const num = (key: string): number => {
    const m = out.match(new RegExp(key + "=(\\d+)"));
    return m ? parseInt(m[1], 10) : 0;
  };
  // [^\n]*, not (.*)$: the CLI output ends with a newline, and $ does
  // not match before it — the phase-1 (.*)$ never matched, so the
  // error never displayed. Same shape as parseText below.
  const em = out.match(/error=([^\n]*)/);
  return {
    allowed: num("allowed"),
    denied: num("denied"),
    failed: num("failed"),
    error: em ? em[1].trim() : null,
  };
}

// The daemon's reply carries the TEXT escaped on one line (\n for a
// newline, \\ for a backslash, \t for a tab — the WRITE escaping);
// the sidebar shows the real characters. A lone trailing backslash
// (which the backend never emits — it never splits an escape) stays.
function unescapeText(s: string): string {
  return s.replace(/\\(\\|n|t)/g, (_m, e: string) =>
    e === "n" ? "\n" : e === "t" ? "\t" : "\\",
  );
}

function parseText(out: string): string | null {
  const m = out.match(/text=([^\n]*)/);
  if (!m) return null;
  const text = unescapeText(m[1].trim());
  return text === "" ? null : text;
}

// The AI turn for a finished chat turn: the model's prose (null when
// it acted without answering) plus the receipt line (only when an
// action ran — the mockup's third turn has prose and no receipt).
// Code 124 is the host exec timeout (the carve-out makes it
// unreachable for `ai chat` in practice — the daemon times out
// first — but a hung CLI still reports it honestly).
function aiTurnFor(
  code: number,
  out: string,
): {
  text: string | null;
  receipt: string | null;
  allowed: number;
  denied: number;
  failed: number;
} {
  if (code === 124)
    return {
      text: "The AI took too long — try a shorter task.",
      receipt: null,
      allowed: 0,
      denied: 0,
      failed: 0,
    };
  if (code !== 0) {
    const first = out
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l !== "");
    return {
      text: first ? "Error: " + first : "The AI could not be reached.",
      receipt: null,
      allowed: 0,
      denied: 0,
      failed: 0,
    };
  }
  const p = parseCounts(out);
  if (p.error) return { text: "Error: " + p.error, receipt: null, ...p };
  const prose = parseText(out);
  const acted = p.allowed + p.denied + p.failed > 0;
  if (!prose && !acted) return { text: "The AI took no actions.", receipt: null, ...p };
  return {
    text: prose,
    receipt: acted
      ? `Done — ${p.allowed} allowed, ${p.denied} denied, ${p.failed} failed.`
      : null,
    ...p,
  };
}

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
  const size = React.useSyncExternalStore(subscribeSurfaceSize, getSurfaceSizeSnapshot);
  const status = React.useSyncExternalStore(
    subscribeStatus,
    getStatusSnapshot,
  ) as AiStatusSnapshot;
  const scrollRef = React.useRef<any>(null);

  const width = fullScreen ? size.width : AI_SIDEBAR_WIDTH;
  const godMode = status["ai.god_mode"] === "on";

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

  const submit = (): void => {
    const text = input.trim();
    if (!text || busy) return;
    setInput("");
    setBusy(true);
    const userMsg: ChatMessage = { role: "user", text };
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
      void runChatTurn("sevyn ai chat " + id + " " + text, (part) => {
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
  // on close, so awaiting would never resolve) — the daemon drops
  // the history. Then close.
  const close = (): void => {
    if (chatId !== null) {
      void runCli("sevyn ai chat end " + chatId);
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
      }}
    >
      <View
        style={{
          flexDirection: "row",
          height: tokens.chat.headerHeight,
          backgroundColor: C.surface,
          alignItems: "center",
          paddingLeft: tokens.topbar.padX,
          paddingRight: tokens.topbar.padX,
        }}
      >
        <Text
          style={{
            fontSize: tokens.type.windowTitle.size,
            fontWeight: "bold",
            color: C.textPrimary,
            flex: 1,
          }}
        >
          AI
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
          onPress={() => {
            const next = !fullScreen;
            setFullScreen(next);
            if (props.onFullscreenChange) props.onFullscreenChange(next);
          }}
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
      <ScrollView
        ref={scrollRef}
        style={{
          flex: 1,
          paddingLeft: tokens.topbar.padX,
          paddingRight: tokens.topbar.padX,
          paddingTop: tokens.topbar.padX,
          paddingBottom: tokens.topbar.padX,
        }}
      >
        {messages.length === 0 ? (
          <Text style={{ fontSize: tokens.type.body.size, color: C.textMuted }}>
            Ask the AI to do something — launch an app, change a setting, find a file.
          </Text>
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
                    maxWidth: tokens.chat.bubbleMaxWidth,
                    backgroundColor: BUBBLE_TINT,
                    borderRadius: tokens.radii.card,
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
          onSubmitEditing={submit}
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
          onPress={submit}
          style={{
            marginLeft: tokens.spacing.controlGap,
            height: tokens.chat.sendHeight,
            paddingLeft: tokens.chat.sendPadX,
            paddingRight: tokens.chat.sendPadX,
            borderRadius: tokens.radii.menu,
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
  );
}
