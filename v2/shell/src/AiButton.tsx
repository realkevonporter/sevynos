// SevynOS v2 — the AI button (DESIGN.md §2.8, phase 1; redesign §8).
//
// Floating button, bottom-right corner of the desktop. Tap opens the
// AI sidebar (AiSidebar.tsx); press-and-hold opens Quick Ask
// (AiQuickAsk.tsx), the transient popover above the disc. The button
// is shell-owned, not an app window, and always reachable from any
// desktop state. It hides while the sidebar is open — the sidebar
// has its own close button.
//
// Visual: a disc in the user's accent (the manifest's accent
// appliesTo lists the AI button) with the onFill "AI" monogram (the
// dock tiles use text monograms too, so no new icon asset is
// needed). The fill + label come from theme.resolveAccent, so the
// disc follows the accent and the mode. Size + corner offset come
// from the manifest's `chat` section (P9e).
//
// Press-and-hold: the renderer has no onLongPress / onPressIn /
// onPressOut — onPress fires on pointer-down, and the release
// arrives through subscribePointerUp. So a pointer press arms a
// 500ms timer (tokens.chat.quickAskHoldMs): if it fires, the hold
// wins and onQuickAsk runs; if the pointer releases first (near
// the press point), it was a tap and onPress runs instead. A move
// away from the press point cancels both. Keyboard activation
// carries no press position, so it fires onPress at once — there
// is no pointer-up to wait for.

import * as React from "react";
import { Text, Pressable } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import {
  subscribePointerMove,
  subscribePointerUp,
  type PressEvent,
} from "../../rn/renderer/sevyn-renderer";
import { resolveAccent, type ThemeMode } from "./theme";

export interface AiButtonProps {
  mode: ThemeMode;
  /** The user's accent name — the disc takes its fill. */
  accent: string;
  /** A tap (press + release near the press point, or keyboard). */
  onPress(): void;
  /** A press held past tokens.chat.quickAskHoldMs. */
  onQuickAsk(): void;
}

// tokens.chat.buttonSize (56px): distinct from the dock tiles (61px
// at 1024px, see shell-e2e-test.js — the tile filter excludes this
// size).
export const AI_BUTTON_SIZE = tokens.chat.buttonSize;

// How far the pointer may wander from the press point before the
// gesture cancels (a hold is a still press; a drag is not a tap).
const HOLD_MOVE_TOLERANCE = 12;

export function AiButton(props: AiButtonProps): React.ReactElement {
  const accent = resolveAccent(props.accent, props.mode);
  // The press in progress: its point (for the move/release
  // tolerance), its timer, and whether the hold already fired.
  const pressPointRef = React.useRef<{ x: number; y: number } | null>(null);
  const holdTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const heldRef = React.useRef(false);
  // The props change identity on every Shell render; the
  // subscriptions below are installed once, so they call through
  // refs that always point at the latest callbacks.
  const callbacksRef = React.useRef(props);
  callbacksRef.current = props;

  // One subscription pair for the button's lifetime: the release
  // ends the press (a tap when the hold never fired and the
  // pointer stayed near the press point), and motion away from
  // the press point cancels the gesture outright.
  React.useEffect(() => {
    const cancelHold = (): void => {
      if (holdTimerRef.current !== null) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      pressPointRef.current = null;
    };
    const unsubUp = subscribePointerUp((ev) => {
      if (pressPointRef.current === null) return false;
      const { x, y } = pressPointRef.current;
      const near =
        Math.abs(ev.x - x) <= HOLD_MOVE_TOLERANCE &&
        Math.abs(ev.y - y) <= HOLD_MOVE_TOLERANCE;
      const wasTap = !heldRef.current && near;
      heldRef.current = false;
      cancelHold();
      if (wasTap) callbacksRef.current.onPress();
      return wasTap;
    });
    const unsubMove = subscribePointerMove((ev) => {
      const at = pressPointRef.current;
      if (at === null) return false;
      if (
        Math.abs(ev.x - at.x) > HOLD_MOVE_TOLERANCE ||
        Math.abs(ev.y - at.y) > HOLD_MOVE_TOLERANCE
      ) {
        heldRef.current = false;
        cancelHold();
        return true;
      }
      return false;
    });
    return () => {
      unsubUp();
      unsubMove();
      cancelHold();
    };
  }, []);

  return (
    <Pressable
      testID="ai-button"
      onPress={(ev: PressEvent) => {
        const x = ev?.nativeEvent?.x;
        const y = ev?.nativeEvent?.y;
        // Keyboard activation has no position: no pointer-up will
        // ever arrive, so the tap fires at once.
        if (typeof x !== "number" || typeof y !== "number") {
          callbacksRef.current.onPress();
          return;
        }
        // Pointer press: arm the hold. The tap, if this turns out
        // to be one, fires on release (see the subscription above).
        pressPointRef.current = { x, y };
        heldRef.current = false;
        holdTimerRef.current = setTimeout(() => {
          holdTimerRef.current = null;
          heldRef.current = true;
          callbacksRef.current.onQuickAsk();
        }, tokens.chat.quickAskHoldMs);
      }}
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
