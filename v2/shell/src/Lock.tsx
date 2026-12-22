// SevynOS v2 — the lock screen (lock screen P4).
//
// The Apple-inspired lock UI: full-screen over the wallpaper, large
// clock + date, the notification stack, and a clean digit pad — the
// macOS/iOS feel, not a bare password prompt (SCOPE.md §2, Kevon's
// direction 2026-11-30). Replaces LockMinimal (the P3 proof bundle:
// plain dark background, no clock scale, no reveal) as the lock
// bundle — lock-main.tsx renders this.
//
// Blur (D-L5, Kevon: WAIT for the real thing — no fake in v1): there
// is NO blur here, fake or otherwise. The wallpaper is painted by
// this client (the compositor shows only lock surfaces while
// locked, so the desktop wallpaper is not behind us) under a dark
// translucent scrim (rgba(0,0,0,0.35)) — a legibility scrim, not a
// blur claim. The real compositor blur element is the parallel P1-B
// Genesis piece; until its PR defines a client-side opt-in, this
// renders normally over its own wallpaper.
//
// Layout (1920x1080): a centered column — date line, ~96 px clock
// (type/lockClock, scaled by output height), the notification stack
// (LockNotifications, read-only), then the pad. The pad starts
// hidden: any press on the screen — or the Space bar — reveals it
// ("Tap, press Space, or type your passcode"). Typing a digit
// reveals it too and counts as the first digit; the full keyboard
// works on the pad (top-row + numpad digits, Backspace/Delete,
// Enter, Escape). The
// pad is Pressables (0–9 + DEL). Dots above
// the pad fill as digits land; a wrong code shakes the dots and
// disables the pad for the D-L3 escalating delay (1 s, 5 s, 15 s,
// 1 min, 5 min — enforced host-side in Sevyn.verifyPasscode; the
// disable here is UX), shown as "Try again in N seconds". No erase,
// no Cancel, no emergency-call row. Dark-first.
//
// Forgotten passcode (D-L4: recover via the Sevyn ID): the "Forgot
// passcode?" row opens the recovery view. It is honest about what
// exists: resetting needs a FRESH Sevyn ID sign-in, and sign-in
// opens in the browser — a WebView is an adopted Chromium surface
// the session lock suppresses by design, and no `sevyn id` screen
// mounts a WebView in main yet (the driver exists, the UI does
// not), so the reset cannot finish here. The view shows the ID +
// network state (offline fails closed, with the reason) and names
// the way back that exists today: the recovery console
// (sevyn.recovery=1) + `sevyn lock clear-passcode`. The ID never
// unlocks the device directly — it would only ever prove ownership
// for a reset, once sign-in can run here.
//
// Layout constants (exported): the genesis-check pad finder locates
// the pad by the digit-button colour (LOCK_BUTTON_BG) in the
// screendump — the grid is 3 columns x 4 rows, found as the bounding
// box of that colour, divided into cells. Keep the buttons a solid
// fill of exactly this colour, and keep the grid regular. The dots
// band the check reads (20 px directly above the pad, 48 px margin)
// is load-bearing too: the dots row sits 48 px above the first pad
// row (the renderer measures 12 px less than the style value here,
// so the style gap is 48 — see LOCK_DOTS_PAD_GAP), which lands the
// dots exactly in the band (padBox.top - 68 .. padBox.top - 48),
// and the label above them never reaches it. Do not change these
// spacings without updating genesis-check §1k.
import * as React from "react";
import { Pressable, Text, View } from "./host";
import { setAppKeyHandler } from "../../rn/renderer/sevyn-renderer";
import { LockNotifications, formatLockTime } from "./LockNotifications";
import { Wallpaper } from "./Wallpaper";
import { normalizeWallpaperStyle, normalizeWallpaperColor } from "./wallpaper-variants";
import { tokens } from "../../rn/renderer/tokens";
import { VectorIcon } from "./vector-icon";

// Plain dark fill behind the wallpaper (the shell's background) —
// what shows if the wallpaper asset cannot load.
export const LOCK_BG = "#0b0b0f";
// The digit buttons' solid fill — the genesis-check pad finder keys
// on exactly this colour. Do not change it without updating the check.
export const LOCK_BUTTON_BG = "#1c2333";
export const LOCK_DOT_EMPTY = "#3a3f4a";
export const LOCK_DOT_FILLED = "#ffffff";
export const LOCK_TEXT = "#ffffff";
// The legibility scrim over the wallpaper. A dim, not a blur (D-L5).
export const LOCK_SCRIM = "rgba(0,0,0,0.35)";

export const LOCK_BUTTON_SIZE = 96;
export const LOCK_BUTTON_GAP = 24;
export const LOCK_DOT_SIZE = 20;
export const LOCK_DOT_GAP = 28;
// Dots-to-pad gap: 48 px from the dots row to the first pad row's
// top edge — the renderer measures 12 px less than the style value
// here (the first row's button margin is absorbed into the row's
// position), so 48 lands the dots exactly in the band the
// genesis-check reads (padBox.top - 68 .. padBox.top - 48), with
// the label clear above it. Verified by the local geometry probe
// (see lock-test.js): do not change this spacing without updating
// genesis-check §1k.
export const LOCK_DOTS_PAD_GAP = 48;
export const LOCK_TEXT_MUTED = "#9aa0ae";
export const LOCK_HOME_BAR_WIDTH = 134;
export const LOCK_HOME_BAR_HEIGHT = 5;

// The shake: a small x-translation stepped through on a wrong code
// (the host has no transform style prop, so the dots row shifts by
// marginLeft — a layout prop the renderer already moves).
const SHAKE_STEPS = [0, -10, 10, -8, 8, -4, 4, 0];
const SHAKE_STEP_MS = 50;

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

// One `sevyn settings get` field, mirroring Shell.tsx's readSetting:
// Sevyn.exec answers "0\n<key>=<value>\n" (the leading line is the
// exit code), so the first line is skipped before the match.
function readSetting(key: string): string | null {
  const raw = Sevyn.exec("sevyn settings get " + key);
  const nl = raw.indexOf("\n");
  if (nl < 0) return null;
  const m = raw.slice(nl + 1).match(new RegExp(key + "=([^\\s]+)"));
  return m ? m[1] : null;
}

/** The `sevyn id status` line, or null when it cannot be read. */
function readIdStatus(): { signedIn: boolean; handle: string } | null {
  const raw = Sevyn.exec("sevyn id status");
  const nl = raw.indexOf("\n");
  const body = nl < 0 ? raw : raw.slice(nl + 1);
  const m = body.match(/signed_in=(\d)\s+handle=(\S*)/);
  if (!m) return null;
  return { signedIn: m[1] === "1", handle: m[2] ?? "" };
}

/** True when an interface is up (`sevyn net status`); null when the read fails. */
function readNetUp(): boolean | null {
  const raw = Sevyn.exec("sevyn net status");
  const nl = raw.indexOf("\n");
  const body = nl < 0 ? raw : raw.slice(nl + 1);
  const m = body.match(/interface:\s*(\S+)/);
  if (!m) return null;
  return m[1] !== "none";
}

// Numpad digit keys (evdev KEY_KP7..KEY_KP0) -> digit.
const NUMPAD_DIGITS: Record<number, string> = {
  71: "7",
  72: "8",
  73: "9",
  75: "4",
  76: "5",
  77: "6",
  79: "1",
  80: "2",
  81: "3",
  82: "0",
};

const PAD_ROWS: string[][] = [
  ["1", "2", "3"],
  ["4", "5", "6"],
  ["7", "8", "9"],
  ["", "0", "DEL"],
];

/** "Try again in N seconds" / "Try again in 1 minute" / "Try again in 5 minutes". */
function formatDelay(seconds: number): string {
  if (seconds >= 60) {
    const minutes = Math.round(seconds / 60);
    return "Try again in " + minutes + " minute" + (minutes === 1 ? "" : "s");
  }
  return "Try again in " + seconds + " second" + (seconds === 1 ? "" : "s");
}

export function Lock(): React.ReactElement {
  // Output size: the lock surface is the output's native mode
  // (1920x1080 in QEMU, the panel native on hardware). The clock
  // scales with it — 96 px at 1080p (type/lockClock), smaller on
  // shorter surfaces, never below 0.6x.
  const height =
    typeof Sevyn.height === "number" && Sevyn.height > 0 ? Sevyn.height : 768;
  const scale = Math.max(0.6, Math.min(1.25, height / 1080));
  const clockSize = Math.round(tokens.type.lockClock.size * scale);
  const dateSize = Math.round(18 * scale);
  // Wallpaper: the desktop's variant, read once at mount (the shell
  // re-reads on render; the lock client lives one lock session, so
  // mount is enough — a wallpaper picked mid-lock applies next
  // time the lock engages).
  const [wallpaperStyle] = React.useState(() =>
    normalizeWallpaperStyle(readSetting("wallpaperStyle")),
  );
  const [wallpaperColor] = React.useState(() =>
    normalizeWallpaperColor(readSetting("wallpaperColor")),
  );
  // The pad starts hidden (tap anywhere to reveal); the recovery
  // view replaces the pad area once the pad is shown.
  const [padShown, setPadShown] = React.useState(false);
  const [view, setView] = React.useState<"pad" | "recovery">("pad");
  const [digits, setDigits] = React.useState("");
  const [lockedUntil, setLockedUntil] = React.useState(0);
  const [recordError, setRecordError] = React.useState(false);
  const [shake, setShake] = React.useState(0);
  const lockedOut = lockedUntil > Date.now();
  // Clock: re-reads the time on a self-rescheduling 30 s tick (the
  // tray clock's pattern) — the date only changes at midnight, the
  // minute hand is what the tick keeps fresh. While locked out the
  // same tick drives the countdown display (1 s steps).
  const [now, setNow] = React.useState(() => new Date());
  React.useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      if (!alive) return;
      setNow(new Date());
      timer = setTimeout(tick, lockedOut ? 1000 : 30000);
    };
    timer = setTimeout(tick, lockedOut ? 1000 : 30000);
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [lockedOut]);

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
    let res: { ok: boolean; retryAfter: number; error?: string } = {
      ok: false,
      retryAfter: 0,
    };
    try {
      if (typeof Sevyn.verifyPasscode === "function") res = Sevyn.verifyPasscode(next);
    } catch {
      res = { ok: false, retryAfter: 0, error: "verify" };
    }
    if (res.ok) {
      // Clear the dots before the client exits (the host destroys
      // the surface on unlock; a stale full row must never flash
      // if the bundle is ever re-shown in the same process).
      setDigits("");
      if (typeof Sevyn.unlock === "function") Sevyn.unlock();
      return;
    }
    setDigits("");
    if (res.error) {
      // No/corrupt record (or the verify fork failed): not a wrong
      // code — no delay, no shake — but the lock cannot open, so
      // say so instead of silently clearing the dots.
      setRecordError(true);
      return;
    }
    setRecordError(false);
    // Wrong code: shake the dots, then disable the pad for the
    // host's retryAfter (the D-L3 escalating delay).
    let step = 0;
    const shakeTick = () => {
      step++;
      if (step >= SHAKE_STEPS.length) {
        setShake(0);
        return;
      }
      setShake(SHAKE_STEPS[step]);
      setTimeout(shakeTick, SHAKE_STEP_MS);
    };
    setShake(SHAKE_STEPS[0]);
    setTimeout(shakeTick, SHAKE_STEP_MS);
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

  // Keyboard entry (Kevon, 2026-12-17): one always-on app key
  // handler for the whole lock session. The app key slot runs
  // before the focus keys; plain keys only (Ctrl/Alt/Super/Meta
  // chords and key releases fall through untouched). Digits —
  // top row and numpad — take the exact pressDigit path pad taps
  // take (dots, lockout, verify, shake/delay unchanged); typing
  // while the pad is hidden reveals it AND counts as the first
  // digit. Space still reveals without entering anything, and
  // once shown falls through to focused-pressable activation, so
  // Tab+Space on a digit still works. Enter never verifies a
  // partial code (the 6th digit auto-verifies, so a complete code
  // is already submitted) — it is consumed on the pad so it can
  // neither burn a wrong attempt nor activate a focused button.
  // Escape clears the entered digits, or leaves the recovery
  // view; digits are ignored in the recovery view.
  React.useEffect(() => {
    setAppKeyHandler((ev) => {
      if (!ev.pressed || ev.ctrl || ev.alt || ev.super || ev.meta) return false;
      const digit =
        ev.key >= 2 && ev.key <= 11
          ? "1234567890"[ev.key - 2] // top row 1..0 (evdev)
          : NUMPAD_DIGITS[ev.key];
      if (digit !== undefined) {
        if (view !== "pad") return false;
        if (!padShown) setPadShown(true);
        pressDigit(digit);
        return true;
      }
      if (ev.key === 57) {
        // Space (evdev): reveal only.
        if (padShown) return false;
        setPadShown(true);
        return true;
      }
      if (!padShown) return false;
      if (ev.key === 1) {
        // Escape
        if (view === "recovery") {
          setView("pad");
          return true;
        }
        if (digits.length === 0) return false;
        setDigits("");
        return true;
      }
      if (view !== "pad") return false;
      if (ev.key === 14 || ev.key === 111) {
        // Backspace / Delete
        pressDelete();
        return true;
      }
      if (ev.key === 28 || ev.key === 96) {
        // Enter / numpad Enter: complete codes auto-verify on the
        // 6th digit; a partial code is a no-op, never an attempt.
        return true;
      }
      return false;
    });
    return () => setAppKeyHandler(null);
    // pressDigit/pressDelete close over digits + lockedOut; the
    // handler re-registers whenever the state it reads changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [padShown, view, digits, lockedOut]);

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
            {isDelete ? (
              <VectorIcon name="backspace-outline" size={32} color={LOCK_TEXT} />
            ) : (
              <Text
                style={{
                  fontSize: 28,
                  color: LOCK_TEXT,
                  textAlign: "center",
                }}
              >
                {label}
              </Text>
            )}
          </Pressable>
        );
      })}
    </View>
  ));

  // The delay countdown, in whole seconds (ceil, so the pad never
  // claims "0 seconds" while still disabled).
  const delaySeconds = lockedOut
    ? Math.max(1, Math.ceil((lockedUntil - Date.now()) / 1000))
    : 0;

  // Recovery view state: read when the view opens (the ID +
  // network state cannot change while locked — no sign-in can run
  // here — so a read on open is enough).
  const [recoveryState, setRecoveryState] = React.useState<{
    id: { signedIn: boolean; handle: string } | null;
    netUp: boolean | null;
  } | null>(null);
  const openRecovery = () => {
    setRecoveryState({ id: readIdStatus(), netUp: readNetUp() });
    setView("recovery");
  };

  // Recovery view lines, derived before the return so the null
  // narrowing holds (the reads land in openRecovery, above).
  const recoveryIdLine =
    recoveryState === null
      ? "Could not read the Sevyn ID state."
      : recoveryState.id === null
        ? "Could not read the Sevyn ID state."
        : recoveryState.id.signedIn
          ? "Signed in to Sevyn ID as " + recoveryState.id.handle + "."
          : "Not signed in to a Sevyn ID.";
  const recoveryNetLine =
    recoveryState === null || recoveryState.netUp === null
      ? "Could not read the network state."
      : recoveryState.netUp
        ? "Network is up — but sign-in still needs the browser, so this stays closed."
        : "No network connection — sign-in needs the network, so this stays closed.";

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: LOCK_BG,
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <Wallpaper style={wallpaperStyle} color={wallpaperColor} />
      {/* Legibility scrim over the wallpaper — a dim, not a blur (D-L5). */}
      <View
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          backgroundColor: LOCK_SCRIM,
        }}
      />
      {/* Tap-to-reveal: while the pad is hidden the whole screen is
          one Pressable — any press reveals the pad. It unmounts on
          reveal, so it never swallows a pad press. */}
      {!padShown ? (
        <Pressable
          testID="lock-reveal"
          onPress={() => setPadShown(true)}
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
          }}
        />
      ) : null}
      <Text
        style={{
          fontSize: dateSize,
          color: LOCK_TEXT_MUTED,
          textAlign: "center",
          marginBottom: 2,
        }}
      >
        {formatLockDate(now)}
      </Text>
      <Text
        style={{
          fontSize: clockSize,
          fontWeight: "light",
          color: LOCK_TEXT,
          textAlign: "center",
          marginBottom: 12,
        }}
      >
        {formatLockTime(now.getTime())}
      </Text>
      <LockNotifications />
      {padShown && view === "pad" ? (
        <React.Fragment>
          <Text
            style={{
              fontSize: 20,
              color: LOCK_TEXT,
              textAlign: "center",
              marginBottom: 12,
            }}
          >
            {recordError
              ? "Passcode unavailable"
              : lockedOut
                ? formatDelay(delaySeconds)
                : "Enter passcode"}
          </Text>
          <View
            style={{
              flexDirection: "row",
              justifyContent: "center",
              alignItems: "center",
              marginBottom: LOCK_DOTS_PAD_GAP,
              marginLeft: shake,
            }}
          >
            {dots}
          </View>
          {rows}
          <Pressable
            testID="lock-forgot-passcode"
            onPress={openRecovery}
            style={{ marginTop: 16 }}
          >
            <Text style={{ fontSize: 14, color: LOCK_TEXT_MUTED }}>Forgot passcode?</Text>
          </Pressable>
        </React.Fragment>
      ) : null}
      {padShown && view === "recovery" ? (
        <View testID="lock-recovery" style={{ width: 480, alignItems: "center" }}>
          <Text
            style={{
              fontSize: 20,
              color: LOCK_TEXT,
              textAlign: "center",
              marginBottom: 12,
            }}
          >
            Forgot passcode?
          </Text>
          <Text
            style={{
              fontSize: 14,
              color: LOCK_TEXT,
              textAlign: "center",
              marginBottom: 8,
            }}
          >
            Resetting the passcode needs a fresh Sevyn ID sign-in — and sign-in opens in
            the browser, which can&apos;t open while the device is locked. The reset
            can&apos;t finish here.
          </Text>
          <Text
            style={{
              fontSize: 14,
              color: LOCK_TEXT_MUTED,
              textAlign: "center",
              marginBottom: 8,
            }}
          >
            {recoveryIdLine}
          </Text>
          <Text
            style={{
              fontSize: 14,
              color: LOCK_TEXT_MUTED,
              textAlign: "center",
              marginBottom: 8,
            }}
          >
            {recoveryNetLine}
          </Text>
          <Text
            style={{
              fontSize: 14,
              color: LOCK_TEXT,
              textAlign: "center",
              marginBottom: 16,
            }}
          >
            The way back today: reboot with the recovery flag (sevyn.recovery=1) and run
            `sevyn lock clear-passcode`, then set a new passcode in Settings.
          </Text>
          <Pressable
            testID="lock-recovery-back"
            onPress={() => setView("pad")}
            style={{
              backgroundColor: LOCK_BUTTON_BG,
              borderRadius: 22,
              paddingHorizontal: 24,
              paddingVertical: 10,
            }}
          >
            <Text style={{ fontSize: 15, color: LOCK_TEXT }}>Back to passcode</Text>
          </Pressable>
        </View>
      ) : null}
      {/* Bottom hint + home bar: absolutely positioned, out of flow,
          so they never push the pad. The hint shows only while the
          pad is hidden. */}
      {!padShown ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 28,
            alignItems: "center",
          }}
        >
          <Text style={{ fontSize: 14, color: LOCK_TEXT_MUTED }}>
            Tap, press Space, or type your passcode
          </Text>
        </View>
      ) : null}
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
