// SevynOS v2 — the MINIMAL lock bundle (lock screen P3, proof only).
//
// A plain dark background + six dots + a digit pad — enough to prove
// lock/unlock in QEMU. This is NOT the Apple-inspired Lock.tsx
// (clock/date, blurred wallpaper, pad, shake) — that is P4, and it
// REPLACES this file. Do NOT extend this bundle into the real lock
// UI: P4 owns the design, the triggers, and the Settings section.
//
// No blur here, and no blur claim (D-L5, Kevon: WAIT for the real
// compositor blur element — no fake). The background is a plain
// #0b0b0f fill, the same as the shell's.
//
// Entry: lock-main.tsx renders <LockMinimal /> through the unchanged
// single-root renderer. The pad is Pressables (0–9 + DEL) — no
// keyboard involved. At six digits the bundle calls
// Sevyn.verifyPasscode (synchronous, ~100 ms); ok → Sevyn.unlock(),
// wrong → the dots clear and the pad disables for the retryAfter the
// host returns (the D-L3 escalating delay, enforced host-side — the
// disable here is UX, the enforcement is in the host). The "Try
// again in N seconds" display is P4's UI, not this bundle's.
//
// Layout constants (exported): the genesis-check pad finder locates
// the pad by the digit-button colour (LOCK_BUTTON_BG) in the
// screendump — the grid is 3 columns x 4 rows, found as the bounding
// box of that colour, divided into cells. Keep the buttons a solid
// fill of exactly this colour, and keep the grid regular.
import * as React from "react";
import { Pressable, Text, View } from "./host";

// Plain dark fill (the shell's background). No wallpaper, no blur.
export const LOCK_BG = "#0b0b0f";
// The digit buttons' solid fill — the genesis-check pad finder keys
// on exactly this colour. Do not change it without updating the check.
export const LOCK_BUTTON_BG = "#1c2333";
export const LOCK_DOT_EMPTY = "#3a3f4a";
export const LOCK_DOT_FILLED = "#ffffff";
export const LOCK_TEXT = "#ffffff";

export const LOCK_BUTTON_SIZE = 96;
export const LOCK_BUTTON_GAP = 24;
export const LOCK_DOT_SIZE = 20;
export const LOCK_DOT_GAP = 28;

const PAD_ROWS: string[][] = [
  ["1", "2", "3"],
  ["4", "5", "6"],
  ["7", "8", "9"],
  ["", "0", "DEL"],
];

export function LockMinimal(): React.ReactElement {
  const [digits, setDigits] = React.useState("");
  const [lockedUntil, setLockedUntil] = React.useState(0);
  const lockedOut = lockedUntil > Date.now();

  const pressDigit = (d: string) => {
    if (lockedOut) return;
    const next = digits + d;
    if (next.length < 6) {
      setDigits(next);
      return;
    }
    setDigits(next);
    // Six digits: verify synchronously. The host enforces the
    // escalating delay — a call inside the window returns
    // {ok: false, retryAfter} without ever running the check.
    let res: { ok: boolean; retryAfter: number } = {
      ok: false,
      retryAfter: 0,
    };
    try {
      if (typeof Sevyn.verifyPasscode === "function") res = Sevyn.verifyPasscode(next);
    } catch {
      res = { ok: false, retryAfter: 0 };
    }
    if (res.ok) {
      if (typeof Sevyn.unlock === "function") Sevyn.unlock();
      return;
    }
    setDigits("");
    if (res.retryAfter > 0) {
      const ms = res.retryAfter * 1000;
      setLockedUntil(Date.now() + ms);
      setTimeout(() => setLockedUntil(0), ms);
    }
  };

  const pressDelete = () => {
    if (lockedOut || digits.length === 0) return;
    setDigits(digits.slice(0, -1));
  };

  const dots = [];
  for (let i = 0; i < 6; i++) {
    dots.push(
      <View
        key={i}
        style={{
          width: LOCK_DOT_SIZE,
          height: LOCK_DOT_SIZE,
          borderRadius: LOCK_DOT_SIZE / 2,
          backgroundColor: i < digits.length ? LOCK_DOT_FILLED : LOCK_DOT_EMPTY,
          marginHorizontal: LOCK_DOT_GAP / 2,
        }}
      />,
    );
  }

  const rows = PAD_ROWS.map((row, ri) => (
    <View
      key={ri}
      style={{
        flexDirection: "row",
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      {row.map((label, ci) => {
        if (label === "") {
          return (
            <View
              key={ci}
              style={{
                width: LOCK_BUTTON_SIZE,
                height: LOCK_BUTTON_SIZE,
                margin: LOCK_BUTTON_GAP / 2,
              }}
            />
          );
        }
        const isDelete = label === "DEL";
        return (
          <Pressable
            key={ci}
            testID={isDelete ? "lock-delete" : `lock-digit-${label}`}
            onPress={() => {
              if (isDelete) pressDelete();
              else pressDigit(label);
            }}
            style={{
              width: LOCK_BUTTON_SIZE,
              height: LOCK_BUTTON_SIZE,
              borderRadius: LOCK_BUTTON_SIZE / 2,
              backgroundColor: LOCK_BUTTON_BG,
              justifyContent: "center",
              alignItems: "center",
              margin: LOCK_BUTTON_GAP / 2,
            }}
          >
            <Text
              style={{
                fontSize: isDelete ? 18 : 28,
                color: LOCK_TEXT,
                textAlign: "center",
              }}
            >
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  ));

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: LOCK_BG,
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <Text
        style={{
          fontSize: 20,
          color: LOCK_TEXT,
          textAlign: "center",
          marginBottom: 32,
        }}
      >
        Enter passcode
      </Text>
      <View
        style={{
          flexDirection: "row",
          justifyContent: "center",
          alignItems: "center",
          marginBottom: 48,
        }}
      >
        {dots}
      </View>
      {rows}
    </View>
  );
}
