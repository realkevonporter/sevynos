// SevynOS v2 — Quick Ask (redesign §8, fix #1).
//
// The transient popover above the AI disc: press-and-hold the disc
// (AiButton.tsx) and a 320×160 popover opens with an auto-focus
// input. Enter / Ask fires a one-shot `sevyn ai ask` (the transient
// query — no conversation is opened, so a micro-question leaves no
// saved chat behind) and the answer renders inline; "Open in
// Sidebar" hands off to the full sidebar (Shell SETs ai.overlay
// open). Dismisses on tap-outside (a full-surface underlay) or ESC.
//
// The waiting state is an "Asking…" line: the host renderer has no
// animated values, so there is no shimmer. The popover is fixed
// height and cannot scroll, so the inline answer is capped at 240
// chars — the full answer continues in the sidebar.
//
// The question is NOT carried into the sidebar: statusd owns a
// fixed key table with 64-char values (v2/services/statusd.c), so
// it cannot carry a question, and the one-shot ask keeps no thread
// to continue. The handoff opens the sidebar; the user continues
// by typing there.

import * as React from "react";
import { View, Text, Pressable, TextInput } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { colorsFor, resolveAccent, type ThemeMode } from "./theme";
import { aiTurnFor } from "./ai-reply";

// The host tokenizer caps a command at 64 tokens, so the input
// caps first — the same cap the sidebar's composer uses, for the
// same reason (a longer question's tail would be dropped silently).
const MAX_INPUT_CHARS = 300;
// The fixed-height popover cannot scroll: the inline answer is
// capped, and the rest continues in the sidebar.
const MAX_ANSWER_CHARS = 240;

export interface AiQuickAskProps {
  mode: ThemeMode;
  /** The user's accent name — the Ask / Open buttons take its fill. */
  accent: string;
  onClose(): void;
  onOpenSidebar(): void;
}

// One `sevyn ...` round trip, off the JS thread — the sidebar's
// runCli shape, without the streaming (a one-shot answer is short;
// it renders when it finishes).
async function runCli(cmd: string): Promise<{ code: number; out: string }> {
  const raw = await Sevyn.execAsync(cmd);
  const nl = raw.indexOf("\n");
  if (nl < 0) return { code: -1, out: raw };
  const code = parseInt(raw.slice(0, nl), 10);
  return { code: Number.isNaN(code) ? -1 : code, out: raw.slice(nl + 1) };
}

export function AiQuickAsk(props: AiQuickAskProps): React.ReactElement {
  const C = colorsFor(props.mode);
  const accent = resolveAccent(props.accent, props.mode);
  const [question, setQuestion] = React.useState("");
  const [answer, setAnswer] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const ask = (): void => {
    const text = question.trim();
    if (!text || busy) return;
    setBusy(true);
    setAnswer(null);
    Sevyn.log("AI-QUICKASK asked");
    void runCli("sevyn ai ask " + text).then(({ code, out }) => {
      const r = aiTurnFor(code, out);
      const shown = [r.text, r.receipt].filter((s) => s !== null).join(" ");
      setAnswer(
        shown === ""
          ? "The AI took no actions."
          : shown.length > MAX_ANSWER_CHARS
            ? shown.slice(0, MAX_ANSWER_CHARS) + "…"
            : shown,
      );
      if (code === 0) {
        Sevyn.log(
          "AI-QUICKASK answered allowed=" +
            r.allowed +
            " denied=" +
            r.denied +
            " failed=" +
            r.failed,
        );
      } else {
        Sevyn.log("AI-QUICKASK failed code=" + code);
      }
      setBusy(false);
    });
  };

  return (
    <React.Fragment>
      {/* Tap-outside: a full-surface underlay below the popover.
          It has no fill — it only eats the press — and it paints
          above the desktop, dock, and disc (last child order), so
          any press outside the popover dismisses it. */}
      <View
        testID="ai-quickask-underlay"
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
        }}
        onPress={props.onClose}
      />
      {/* The popover: the edge-ring idiom (a 1px-larger View behind
          the fill), so it reads as a raised card over the desktop. */}
      <View
        testID="ai-quickask"
        style={{
          position: "absolute",
          right: tokens.chat.quickAskRight,
          bottom: tokens.chat.quickAskBottom,
          width: tokens.chat.quickAskWidth,
          height: tokens.chat.quickAskHeight,
          backgroundColor: C.border,
          borderRadius: tokens.radii.card,
          padding: 1,
        }}
      >
        <View
          style={{
            flex: 1,
            backgroundColor: C.elevated,
            borderRadius: tokens.radii.card - 1,
            paddingTop: tokens.spacing.buttonGap,
            paddingBottom: tokens.spacing.buttonGap,
            paddingLeft: tokens.spacing.buttonGap,
            paddingRight: tokens.spacing.buttonGap,
            flexDirection: "column",
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
            }}
          >
            <TextInput
              testID="ai-quickask-input"
              value={question}
              onChangeText={(t: string) => setQuestion(t.slice(0, MAX_INPUT_CHARS))}
              onSubmitEditing={ask}
              onEscape={props.onClose}
              placeholder="Ask anything quick…"
              autoFocus
              style={{
                flex: 1,
                height: tokens.chat.buttonHeight,
                backgroundColor: C.sunken,
                borderRadius: tokens.radii.input,
                fontSize: tokens.type.body.size,
                color: C.textPrimary,
                paddingLeft: tokens.spacing.buttonGap,
                paddingRight: tokens.spacing.buttonGap,
              }}
            />
            <Pressable
              testID="ai-quickask-ask"
              onPress={ask}
              style={{
                marginLeft: tokens.spacing.controlGap,
                height: tokens.chat.buttonHeight,
                paddingLeft: tokens.chat.sendPadX,
                paddingRight: tokens.chat.sendPadX,
                borderRadius: tokens.radii.button,
                backgroundColor: accent.fill,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text
                style={{
                  fontSize: tokens.type.secondary.size,
                  color: accent.onFill,
                  fontWeight: "bold",
                }}
              >
                Ask
              </Text>
            </Pressable>
          </View>
          <View style={{ flex: 1, marginTop: tokens.spacing.buttonGap }}>
            {busy ? (
              <Text style={{ fontSize: tokens.type.body.size, color: C.textMuted }}>
                Asking…
              </Text>
            ) : answer !== null ? (
              <Text style={{ fontSize: tokens.type.body.size, color: C.textPrimary }}>
                {answer}
              </Text>
            ) : null}
          </View>
          {answer !== null ? (
            <View
              style={{
                flexDirection: "row",
                justifyContent: "flex-end",
              }}
            >
              <Pressable
                testID="ai-quickask-open"
                onPress={props.onOpenSidebar}
                style={{
                  height: tokens.chat.buttonHeight - 4,
                  paddingLeft: tokens.chat.sendPadX,
                  paddingRight: tokens.chat.sendPadX,
                  borderRadius: tokens.radii.button,
                  backgroundColor: accent.fill,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: tokens.type.secondary.size,
                    color: accent.onFill,
                    fontWeight: "bold",
                  }}
                >
                  Open in Sidebar
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      </View>
    </React.Fragment>
  );
}
