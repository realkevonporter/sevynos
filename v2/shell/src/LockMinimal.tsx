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
// Notifications addition (notifications program, SCOPE.md "Lock
// screen"): a clock (date + large time) sits above the pad, with the
// <LockNotifications /> stack under it — up to 4 most recent items,
// read-only, rows are not pressable (tap = unlock first). A "Tap to
// unlock" hint and a home bar sit at the bottom, absolutely positioned
// so they never push the pad. This is the Kevon-ordered notifications
// work, not the P4 redesign: P4 still owns the real lock UI, the
// triggers, and the Settings section.
//
// Layout constants (exported): the genesis-check pad finder locates
// the pad by the digit-button colour (LOCK_BUTTON_BG) in the
// screendump — the grid is 3 columns x 4 rows, found as the bounding
// box of that colour, divided into cells. Keep the buttons a solid
// fill of exactly this colour, and keep the grid regular.
import * as React from "react";
import { Pressable, Text, View } from "./host";
import { LockNotifications, formatLockTime } from "./LockNotifications";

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
export const LOCK_TEXT_MUTED = "#9aa0ae";
export const LOCK_HOME_BAR_WIDTH = 134;
export const LOCK_HOME_BAR_HEIGHT = 5;

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** "Tuesday, December 8" — hand-rolled (no toLocale* — Hermes-safe). */
function formatLockDate(d: Date): string {
  return WEEKDAYS[d.getDay()] + ", " + MONTHS[d.getMonth()] + " " + d.getDate();
}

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
  // Clock: re-reads the time on a self-rescheduling 30 s tick (the
  // tray clock's pattern) — the date only changes at midnight, the
  // minute hand is what the tick keeps fresh.
  const [now, setNow] = React.useState(() => new Date());
  React.useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      if (!alive) return;
      setNow(new Date());
      timer = setTimeout(tick, 30000);
    };
    timer = setTimeout(tick, 30000);
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, []);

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
          fontSize: 18,
          color: LOCK_TEXT_MUTED,
          textAlign: "center",
          marginBottom: 2,
        }}
      >
        {formatLockDate(now)}
      </Text>
      <Text
        style={{
          fontSize: 56,
          fontWeight: "bold",
          color: LOCK_TEXT,
          textAlign: "center",
          marginBottom: 12,
        }}
      >
        {formatLockTime(now.getTime())}
      </Text>
      <LockNotifications />
      <Text
        style={{
          fontSize: 20,
          color: LOCK_TEXT,
          textAlign: "center",
          marginBottom: 12,
        }}
      >
        Enter passcode
      </Text>
      <View
        style={{
          flexDirection: "row",
          justifyContent: "center",
          alignItems: "center",
          marginBottom: 20,
        }}
      >
        {dots}
      </View>
      {rows}
      {/* Bottom hint + home bar (mockup): absolutely positioned, out of
          flow, so they never push the pad — and neither is a Pressable,
          so tapping them does nothing here. P4 owns the real
          tap-to-reveal-pad interaction. */}
      <View
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 28,
          alignItems: "center",
        }}
      >
        <Text style={{ fontSize: 14, color: LOCK_TEXT_MUTED }}>Tap to unlock</Text>
      </View>
      <View
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 8,
          alignItems: "center",
        }}
      >
        <View
          style={{
            width: LOCK_HOME_BAR_WIDTH,
            height: LOCK_HOME_BAR_HEIGHT,
            borderRadius: LOCK_HOME_BAR_HEIGHT / 2,
            backgroundColor: LOCK_TEXT,
          }}
        />
      </View>
    </View>
  );
}
