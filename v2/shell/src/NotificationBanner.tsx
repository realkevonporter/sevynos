// SevynOS v2 — notification banner (overlay strip, top-right).
//
// The glass card the mockup shows: sender avatar + name + app label +
// time, body preview, Reply + Open (messages), Accept + Decline
// (calls — persistent, no auto-dismiss), Open <App> (downloads /
// developer posts). The overlay owns the auto-dismiss countdown;
// this component only renders + reports interaction.
// - Hover-revealed X: the overlay tracks the pointer and passes
//   `pointerOver`; the X renders only then (the renderer has no
//   hover event — the overlay's subscribePointerMove feed drives it).
// - Reply: an inline TextInput + Send; sending runs
//   `sevyn comms send` in the overlay and dismisses the banner. Per
//   annotation note 2, replying does NOT mark the thread read — only
//   opening the thread does.
// - Pressing into the banner or focusing the reply input calls
//   onEngage: the shell's focus-restore must not steal keyboard
//   focus back to the app while the user is typing a reply. (The
//   renderer has no onPressIn — onPress fires on pointer-down, so
//   the engage runs on the same press that opens/replies.)

import * as React from "react";
import { View, Text, Pressable, TextInput } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { resolveAccent, type ThemeMode } from "./theme";
import { formatNotifTime, senderShortName, type NotificationItem } from "./notifications";

const REPLY_MAX_CHARS = 500;

export interface NotificationBannerProps {
  item: NotificationItem;
  mode: ThemeMode;
  accent: string | null;
  pointerOver: boolean;
  onOpen(): void;
  onDismiss(): void;
  // Messages only: when present the Reply button shows.
  onReply?(text: string): void;
  // Calls only: when present the Accept/Decline pair shows instead
  // of Reply/Open, and the banner never auto-dismisses.
  onAccept?(): void;
  onDecline?(): void;
  onEngage(): void;
}

function initialsFor(title: string): string {
  const parts = title.split(/\s+/).filter((p) => p.length > 0);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

export function NotificationBanner(props: NotificationBannerProps): React.ReactElement {
  const { item, mode } = props;
  const palette = tokens.color[mode];
  const accent = resolveAccent(props.accent, mode);
  const [replying, setReplying] = React.useState(false);
  const [draft, setDraft] = React.useState("");
  // Call pulse (mockup: pulsing ring on the avatar): a two-state
  // opacity loop on a self-rescheduling timeout — no setInterval
  // anywhere (the codebase pattern). Static ring when the loop
  // cannot run (headless tests present once).
  const [pulse, setPulse] = React.useState(true);
  const isCall = item.kind === "call" && props.onAccept && props.onDecline;
  React.useEffect(() => {
    if (!isCall) return undefined;
    const timer = setTimeout(() => setPulse((p) => !p), 600);
    return () => clearTimeout(timer);
  }, [isCall, pulse]);

  const actionLabel =
    item.kind === "system"
      ? "Open Software Update"
      : item.action.type === "open-app"
        ? "Open " + item.title
        : "Open";
  const appLabel =
    item.kind === "message"
      ? "Messages"
      : item.kind === "call"
        ? "Calls"
        : item.kind === "download"
          ? "Sevyn Store"
          : item.kind === "system"
            ? "SevynOS"
            : item.appId;

  const sendReply = () => {
    const text = draft.trim();
    if (!text || !props.onReply) return;
    props.onReply(text);
    setDraft("");
    setReplying(false);
  };

  return (
    <Pressable
      testID="notification-banner"
      onPress={() => {
        // Pointer-down (the renderer's onPress): engage first, so the
        // shell's deferred focus-restore sees the banner engaged and
        // leaves keyboard focus in the overlay while the tap's target
        // (reply input / thread) takes it.
        props.onEngage();
        props.onOpen();
      }}
      style={{
        width: 344,
        marginTop: 8,
        marginLeft: 8,
        marginRight: 8,
        backgroundColor: palette.surface,
        borderRadius: 16,
        borderColor: tokens.topbar.glass.edge[mode],
        borderWidth: 1,
        padding: 12,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        {/* Avatar: initials on the accent fill, with the call pulse
            ring (an outer circle whose opacity alternates). */}
        <View
          style={{
            width: 36,
            height: 36,
            borderRadius: 18,
            backgroundColor: accent.fill,
            justifyContent: "center",
            alignItems: "center",
            borderColor: isCall ? accent.fill : "#00000000",
            borderWidth: isCall ? 2 : 0,
            opacity: isCall && !pulse ? 0.55 : 1,
          }}
        >
          <Text style={{ fontSize: 14, fontWeight: "bold", color: accent.onFill }}>
            {item.sender
              ? initialsFor(senderShortName(item.sender))
              : initialsFor(item.title)}
          </Text>
        </View>
        <View style={{ flex: 1, marginLeft: 10 }}>
          <Text style={{ fontSize: 13, fontWeight: "bold", color: palette.textPrimary }}>
            {item.title}
          </Text>
          <Text style={{ fontSize: 11, color: palette.textSecondary }}>
            {appLabel + " · " + formatNotifTime(item.ts)}
          </Text>
        </View>
        {props.pointerOver ? (
          <Pressable
            testID="notification-banner-dismiss"
            onPress={props.onDismiss}
            style={{
              width: 22,
              height: 22,
              borderRadius: 11,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ fontSize: 13, color: palette.textSecondary }}>×</Text>
          </Pressable>
        ) : null}
      </View>
      <Text
        style={{
          fontSize: 13,
          color: palette.textPrimary,
          marginTop: 8,
        }}
      >
        {item.body}
      </Text>
      {isCall ? (
        <View style={{ flexDirection: "row", marginTop: 10 }}>
          <Pressable
            testID="notification-banner-decline"
            onPress={props.onDecline}
            style={{
              flex: 1,
              height: 32,
              borderRadius: 8,
              backgroundColor: tokens.color.danger[mode],
              justifyContent: "center",
              alignItems: "center",
              marginRight: 6,
            }}
          >
            <Text style={{ fontSize: 13, fontWeight: "bold", color: "#ffffff" }}>
              Decline
            </Text>
          </Pressable>
          <Pressable
            testID="notification-banner-accept"
            onPress={props.onAccept}
            style={{
              flex: 1,
              height: 32,
              borderRadius: 8,
              backgroundColor: "#22c55e",
              justifyContent: "center",
              alignItems: "center",
              marginLeft: 6,
            }}
          >
            <Text style={{ fontSize: 13, fontWeight: "bold", color: "#ffffff" }}>
              Accept
            </Text>
          </Pressable>
        </View>
      ) : replying ? (
        <View style={{ flexDirection: "row", marginTop: 10, alignItems: "center" }}>
          <TextInput
            testID="notification-banner-reply-input"
            value={draft}
            onChangeText={(t: string) => setDraft(t.slice(0, REPLY_MAX_CHARS))}
            onSubmitEditing={sendReply}
            onFocus={props.onEngage}
            placeholder="Reply…"
            autoFocus
            style={{
              flex: 1,
              height: 32,
              backgroundColor: palette.surface,
              borderRadius: 8,
              borderColor: tokens.topbar.glass.edge[mode],
              borderWidth: 1,
              fontSize: 13,
              color: palette.textPrimary,
              paddingLeft: 8,
              paddingRight: 8,
            }}
          />
          <Pressable
            testID="notification-banner-reply-send"
            onPress={sendReply}
            style={{
              marginLeft: 8,
              height: 32,
              paddingLeft: 12,
              paddingRight: 12,
              borderRadius: 8,
              backgroundColor: accent.fill,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ fontSize: 13, fontWeight: "bold", color: accent.onFill }}>
              Send
            </Text>
          </Pressable>
        </View>
      ) : (
        <View style={{ flexDirection: "row", marginTop: 10 }}>
          {props.onReply ? (
            <Pressable
              testID="notification-banner-reply"
              onPress={() => {
                props.onEngage();
                setReplying(true);
              }}
              style={{
                flex: 1,
                height: 32,
                borderRadius: 8,
                backgroundColor: tokens.topbar.glass.fill[mode],
                justifyContent: "center",
                alignItems: "center",
                marginRight: 6,
              }}
            >
              <Text
                style={{ fontSize: 13, fontWeight: "bold", color: palette.textPrimary }}
              >
                Reply
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            testID="notification-banner-open"
            onPress={props.onOpen}
            style={{
              flex: 1,
              height: 32,
              borderRadius: 8,
              backgroundColor: accent.fill,
              justifyContent: "center",
              alignItems: "center",
              marginLeft: props.onReply ? 6 : 0,
            }}
          >
            <Text style={{ fontSize: 13, fontWeight: "bold", color: accent.onFill }}>
              {actionLabel}
            </Text>
          </Pressable>
        </View>
      )}
    </Pressable>
  );
}
