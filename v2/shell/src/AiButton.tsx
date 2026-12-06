// SevynOS v2 — the AI button (DESIGN.md §2.8, phase 1).
//
// Floating button, bottom-right corner of the desktop. Tap opens the
// AI sidebar (AiSidebar.tsx); press-and-hold is the quick ask, which
// lands in phase 2. The button is shell-owned, not an app window, and
// always reachable from any desktop state. It hides while the sidebar
// is open — the sidebar has its own close button.
//
// Visual: a disc in the user's accent (the manifest's accent
// appliesTo lists the AI button) with the onFill "AI" monogram (the
// dock tiles use text monograms too, so no new icon asset is
// needed). The fill + label come from theme.resolveAccent, so the
// disc follows the accent and the mode. Size + corner offset come
// from the manifest's `chat` section (P9e).

import * as React from "react";
import { Text, Pressable } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { resolveAccent, type ThemeMode } from "./theme";

export interface AiButtonProps {
  mode: ThemeMode;
  /** The user's accent name — the disc takes its fill. */
  accent: string;
  onPress(): void;
}

// tokens.chat.buttonSize (56px): distinct from the dock tiles (61px
// at 1024px, see shell-e2e-test.js — the tile filter excludes this
// size).
export const AI_BUTTON_SIZE = tokens.chat.buttonSize;

export function AiButton(props: AiButtonProps): React.ReactElement {
  const accent = resolveAccent(props.accent, props.mode);
  return (
    <Pressable
      testID="ai-button"
      onPress={props.onPress}
      style={{
        position: "absolute",
        right: tokens.chat.buttonOffset,
        bottom: tokens.chat.buttonOffset,
        width: AI_BUTTON_SIZE,
        height: AI_BUTTON_SIZE,
        borderRadius: AI_BUTTON_SIZE / 2,
        backgroundColor: accent.fill,
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <Text
        style={{
          fontSize: 20,
          fontWeight: "bold",
          color: accent.onFill,
          textAlign: "center",
        }}
      >
        AI
      </Text>
    </Pressable>
  );
}
