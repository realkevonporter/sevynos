// SevynOS v2 — onboarding (OB-1 frame: the data-driven step machine).
//
// First-run setup as a step machine: STEPS is the ordered list of
// step entries (id + component); each step writes one field of the
// shared OnboardingState, and Ready reads them all. At this head
// the machine holds Hello -> Language -> Region & Keyboard ->
// Accessibility -> Wi-Fi -> Passcode -> Ready (7 dots); the
// remaining steps slot in as one array entry each, in the LOCKED
// order (SPEC.md): Terms, Sevyn ID, Appearance, Privacy.
// The gate in Shell.tsx mounts this instead of the desktop until
// onboardingCompleted is "1".
//
// The passcode step is carried VERBATIM from PR #443 (branch
// lock/onboarding-passcode, head ebcc432a): same pad (#1c2333
// buttons, 3x4 grid — the m-onboarding-check pad finder depends
// on the exact colour and geometry, do not change it), same
// auto-submit at six confirm digits, same `sevyn lock
// set-passcode` call, same mismatch restart, same "Set up later"
// skip, same already-set path. #443 merged 2026-12-12 (its
// passcode hunk was already carried here verbatim, so the merge
// was this comment). Only the frame around it is new: the step header uses
// the machine's 32px title / 15.5px sub, and the skip button is a
// full pill like every other button (radius 22, was 6).
//
// Mockup divergences, stated plainly (do not silently substitute):
// - TRUE FROSTED GLASS is not possible in the RN shell: the host
//   painter sees only its own opaque XRGB surface (Dock.tsx), and
//   Genesis #70 blur is lock-surface-only. The panel is a
//   translucent tint (rgba(15,20,34,.68)) over the frost
//   wallpaper, NOT backdrop blur. Shell.tsx forces the frost
//   variant behind onboarding so the tint has the mockup's
//   forest scene under it.
// - NO SLIDE TRANSITION: the host has no transform style prop
//   (Wallpaper.tsx) and no opacity style (the renderer/host
//   ignore the opacity prop — NotificationBanner sets it, nothing
//   reads it), so steps swap instantly. The 0.38s +26px slide and
//   the desktop-reveal fade/scale are not implementable in the
//   shell; the reveal is the existing plain Shell gate swap.
// - NO GRADIENT TEXT: the host paints text in one solid colour,
//   so the giant "Hello" is solid white (the mockup gradient's
//   top) instead of white-to-#bed8ff.
// - ACCENT is the OS violet, not the mockup's #8b5cf6: the dark
//   fill is #8B8BFF, the light fill #5B5BD6 (tokens.js). The
//   button fill and the progress pill come from accentFill() for
//   the live mode + accent, and the label colour is the token's
//   onFill (dark text on the lifted dark fill).
// - PASSCODE COPY + FLOW are #443's, not the mockup's: the sub
//   reads "Choose a 6-digit code…" (mockup: "A 6-digit passcode
//   locks your computer…"), and a match advances immediately —
//   there is no "Passcode Set" screen and no 1.5s pause.
// - The review rail and amber Decision annotations are
//   review-only and are not built.
//
// Strings are keyed (scope D3: English v1, i18n-ready) — no
// hardcoded literals scattered through the layout.

import * as React from "react";
import { View, Text, Pressable } from "./host";
import { RegionStep, validKeyboardId } from "./OnboardingRegion";
import { accentFill, normalizeThemeMode, resolveAccent, type ThemeMode } from "./theme";
import { LanguageStep } from "./OnboardingLanguage";
import {
  AccessibilityStep,
  A11Y_SETTINGS_KEYS,
  type AccessibilityState,
} from "./OnboardingAccessibility";
import { WifiStep } from "./OnboardingWifiStep";
import { TermsStep } from "./TermsStep";
import { SevynIdStep } from "./SevynIdStep";
import { AppearanceStep } from "./AppearanceStep";
import { PrivacyStep } from "./OnboardingPrivacy";

// The LOCKED 11-step order (SPEC.md). STEPS below is the
// implemented prefix at this head; each step PR appends its entry
// in this order (one import + one array line).
export const ALL_STEP_IDS: readonly string[] = [
  "hello",
  "language",
  "region",
  "accessibility",
  "wifi",
  "terms",
  "sevynid",
  "passcode",
  "appearance",
  "privacy",
  "ready",
];

// The step IDs the validator accepts (sevyn.c
// valid_onboarding_step) — the eleven above, plus the legacy
// single digits 0-9, which read_settings would otherwise repair
// to the default and restart a mid-flow device.
export type StepId =
  | "hello"
  | "language"
  | "region"
  | "accessibility"
  | "wifi"
  | "terms"
  | "sevynid"
  | "passcode"
  | "appearance"
  | "privacy"
  | "ready";

export const STEP_IDS: readonly StepId[] = [
  "hello",
  "language",
  "region",
  "accessibility",
  "wifi",
  "terms",
  "sevynid",
  "passcode",
  "appearance",
  "privacy",
  "ready",
];

// One object: language, region, keyboard, wifi, sevynId,
// passcode, appearance, accent (SPEC.md data model). Each step
// writes one field; Ready reads them all. Session-only at this
// head: the steps that own settings keys (language, region, mode,
// accent) read their stored values at init, and the step PRs add
// their own persistence. The passcode itself is never stored
// here — only "set" / "later" (the record lives in the P2 lock
// backend, and the digits are wiped from state once the set call
// returns).
export interface OnboardingState {
  /** BCP 47, default "en-US". */
  language: string;
  /** ISO country, default "US". */
  region: string;
  /** Keyboard layout id, default "us" (QWERTY US). Persisted as
   * the `keyboard` setting; NOT applied yet — the mechanism is
   * half-proven (see OnboardingRegion.tsx: Genesis C18 ships
   * `xkb-layout`, but the host has no sender for it and closes
   * the keymap fd unread, so typing stays US QWERTY). */
  keyboard: string;
  /** "" = not chosen yet (Ready shows the offline default);
   * a network name when connected; "Offline" on the Wi-Fi skip. */
  wifi: string;
  /** "" / "later" = not set up; "created:<email>" /
   * "signedin:<email>" once the ID step lands (OB-7). */
  sevynId: string;
  /** "" = not chosen yet; "set" once the code is saved, "later"
   * on "Set up later". Never the code itself. */
  passcode: string;
  termsAccepted: boolean;
  /** "dark" | "light", default dark. */
  appearance: string;
  /** OS accent name, default "violet". */
  accent: string;
  privacyCrashReports: string;
  privacyUsageAnalytics: string;
  privacyLocationServices: string;
  privacyPersonalizedSuggestions: string;
  /** The six Accessibility toggles (OB-4), all off by default. */
  accessibility: AccessibilityState;
}

export const STRINGS = {
  helloWordmark: "SevynOS",
  helloTitle: "Hello",
  helloBody: "Welcome to SevynOS. Let's get you set up.",
  helloStart: "Get Started",
  back: "Back",
  continue: "Continue",
  passcodeTitle: "Create a passcode",
  passcodeBody:
    "Choose a 6-digit code to unlock this device. You'll enter it on the lock screen.",
  passcodeConfirmTitle: "Confirm your passcode",
  passcodeConfirmBody: "Enter the same 6-digit code again to confirm it.",
  passcodeMismatch: "Passcodes don't match. Try again.",
  passcodeFailed: "Couldn't save your passcode. Try again.",
  passcodeAlreadySet:
    "A passcode is already set on this device. You can change it later in Settings.",
  passcodeSkip: "Set up later",
  passcodeContinue: "Continue",
  appearanceTitle: "Appearance",
  appearanceBody: "Choose how SevynOS looks. Try it — this screen changes with you.",
  appearanceLight: "Light",
  appearanceDark: "Dark",
  appearanceAccent: "Accent",
  readyTitle: "You are Ready",
  readyBody:
    "Here is how your SevynOS is set up. Everything can be changed later in Settings.",
  readyStart: "Get Started",
  readyLanguage: "Language",
  readyRegionKeyboard: "Region and Keyboard",
  readyWifi: "Wi-Fi",
  readySevynId: "Sevyn ID",
  readyPasscode: "Passcode",
  readyAppearance: "Appearance",
};

// Panel tokens (SPEC.md visual spec, as the host can build it):
// max 660px, 26px radius, 1px white-16% edge ring (the dock's
// nested-View ring — the host has no borderWidth), translucent
// tint (true backdrop blur is NOT possible — see the header),
// 32px/700 centred titles, 15.5px subs, pill buttons 44px
// (Hello 52px).
const PANEL_WIDTH = 660;
const PANEL_RADIUS = 26;
const PANEL_EDGE = "#ffffff29";
const PANEL_PADDING = 32;
export const TITLE_SIZE = 32;
export const SUB_SIZE = 15.5;
const BUTTON_HEIGHT = 44;
const HELLO_BUTTON_HEIGHT = 52;
const SKIP_BUTTON_BG = "#374151";
const DISABLED_BUTTON_BG = "#4b5563";

// Mode-aware panel colours: the dark tint over frost, the light
// panel rgba(246,248,253,.9) from the mockup.
const PANEL_BG: Record<ThemeMode, string> = {
  dark: "rgba(15,20,34,0.68)",
  light: "rgba(246,248,253,0.9)",
};
export const TITLE_COLOR: Record<ThemeMode, string> = {
  dark: "#ffffff",
  light: "#111827",
};
export const SUB_COLOR: Record<ThemeMode, string> = {
  dark: "#9ca3af",
  light: "#4b5563",
};
const DOT_OFF: Record<ThemeMode, string> = {
  dark: "#6b7280",
  light: "#9ca3af",
};
const ROW_DIVIDER: Record<ThemeMode, string> = {
  dark: "#ffffff14",
  light: "#00000014",
};
const BACK_COLOR: Record<ThemeMode, string> = {
  dark: "#9ca3af",
  light: "#4b5563",
};
const CHECK_BG = "#34c759";

// Pad tokens — MUST match LockMinimal.tsx exactly (LOCK_BUTTON_BG /
// LOCK_BUTTON_SIZE / LOCK_BUTTON_GAP / LOCK_DOT_SIZE /
// LOCK_DOT_FILLED / LOCK_DOT_EMPTY / LOCK_DOT_GAP): the
// m-onboarding-check pad finder locates the pad by the digit-button
// colour (#1c2333) in the screendump — the grid is 3 columns x 4
// rows, found as the bounding box of that colour, divided into
// cells. Keep the buttons a solid fill of exactly this colour, and
// keep the grid regular. The node test pins all of it.
const PAD_BUTTON_BG = "#1c2333";
const PAD_BUTTON_SIZE = 96;
const PAD_BUTTON_GAP = 24;
const PAD_DOT_SIZE = 20;
const PAD_DOT_FILLED = "#ffffff";
const PAD_DOT_EMPTY = "#3a3f4a";
const PAD_DOT_GAP = 28;
const ERROR_TEXT = "#f87171";

// The pad rows, as the lock screen's (LockMinimal.tsx PAD_ROWS):
// 1-9 in reading order, then an empty cell, 0, DEL.
const PAD_ROWS: string[][] = [
  ["1", "2", "3"],
  ["4", "5", "6"],
  ["7", "8", "9"],
  ["", "0", "DEL"],
];

export interface OnboardingProps {
  onComplete: () => void;
  /** Live mode + accent from Shell (which owns the settings
   * reads). The panel chrome follows the props; state.appearance
   * / state.accent are the Ready-summary record, initialised
   * from the same props — the Appearance step (OB-9) writes both
   * together, so they cannot diverge. */
  mode?: ThemeMode;
  accent?: string | null;
  /** Surface width (phone shell passes 384); panel caps at
   * PANEL_WIDTH and shrinks to fit narrow surfaces instead of
   * clipping off both edges. */
  width?: number;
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

// Run `sevyn lock set-passcode <new> <confirm>` (the argv form —
// the exec bridge gives the child stdin /dev/null, so no prompt can
// be read there; the same form the Settings pane and the Terminal
// app call, one backend). Sevyn.exec answers "0\npasscode set\n" on
// success, "1\nerror: ...\n" on failure. The codes are exactly six
// digits (validated before the call), so no quoting is needed; the
// host redacts `lock set-passcode` from its EXEC log, and the caller
// wipes the codes from state once the call returns.
function runSetPasscode(
  entry: string,
  confirm: string,
): { ok: boolean; alreadySet: boolean; message: string } {
  const raw = Sevyn.exec("sevyn lock set-passcode " + entry + " " + confirm);
  const nl = raw.indexOf("\n");
  const code = nl < 0 ? raw : raw.slice(0, nl);
  const out = nl < 0 ? "" : raw.slice(nl + 1);
  if (code === "0") return { ok: true, alreadySet: false, message: "" };
  if (out.indexOf("already set") >= 0)
    return { ok: false, alreadySet: true, message: "" };
  return { ok: false, alreadySet: false, message: out.trim() || STRINGS.passcodeFailed };
}

// --- Ready summary display -------------------------------------
// The rows show their default/skip value honestly for steps not
// yet built (no Wi-Fi step yet: Offline; no ID step yet: Set up
// later) — Ready is a receipt of the state object, not a form.

function displayLanguage(language: string): string {
  switch (language) {
    case "en-US":
    case "en":
      return "English (US)";
    case "en-GB":
      return "English (UK)";
    case "en-CA":
      return "English (Canada)";
    case "en-AU":
      return "English (Australia)";
    default:
      return language;
  }
}

function displayRegion(region: string): string {
  switch (region) {
    case "US":
      return "United States";
    case "CA":
      return "Canada";
    case "GB":
      return "United Kingdom";
    case "JM":
      return "Jamaica";
    default:
      return region;
  }
}

function displayKeyboard(keyboard: string): string {
  switch (keyboard) {
    case "us":
      return "QWERTY (US)";
    case "uk":
      return "QWERTY (UK)";
    case "dvorak":
      return "Dvorak";
    case "colemak":
      return "Colemak";
    default:
      return keyboard;
  }
}

function displayWifi(wifi: string): string {
  if (wifi === "" || wifi === "Offline") return "Offline - set up later";
  return wifi;
}

function displaySevynId(sevynId: string): string {
  if (sevynId === "" || sevynId === "later") return "Set up later";
  if (sevynId.indexOf("created:") === 0)
    return "Created — " + sevynId.slice("created:".length);
  if (sevynId.indexOf("signedin:") === 0)
    return "Signed in — " + sevynId.slice("signedin:".length);
  return sevynId;
}

function displayPasscode(passcode: string): string {
  return passcode === "set" ? "Set" : "Set up later";
}

function displayAppearance(appearance: string, accent: string): string {
  const mode = appearance === "light" ? "Light" : "Dark";
  const name = accent.charAt(0).toUpperCase() + accent.slice(1);
  return mode + " - " + name + " accent";
}

// --- Step plumbing ---------------------------------------------

export interface StepProps {
  state: OnboardingState;
  setState: (patch: Partial<OnboardingState>) => void;
  /** Advance to the next step (writes the step flag). */
  next: () => void;
  /** Back to the previous step (writes the step flag). */
  back: () => void;
  /** The live mode + accent, for step chrome. */
  mode: ThemeMode;
  accent: string | null;
  /** Panel inner width, for steps with fixed-width cards. */
  width?: number;
}

export interface StepDef {
  id: StepId;
  component: (props: StepProps) => React.ReactElement;
  /** False for steps with no Continue (passcode auto-submits). */
  hasContinue: boolean;
  /** Footer Continue label (Ready relabels it "Get Started"). */
  continueLabel: string;
  canContinue?: (state: OnboardingState) => boolean;
}

// --- Steps ------------------------------------------------------

function HelloStep(props: StepProps): React.ReactElement {
  const accent = resolveAccent(props.accent, props.mode);
  return (
    <React.Fragment>
      {/* Wordmark: 15px, 0.34em tracking (letterSpacing is
          supported — the renderer carries font tracking). */}
      <Text
        style={{
          fontSize: 15,
          fontWeight: "bold",
          letterSpacing: 5,
          color: TITLE_COLOR[props.mode],
          textAlign: "center",
        }}
      >
        {STRINGS.helloWordmark.toUpperCase()}
      </Text>
      {/* Giant "Hello": solid white — the mockup gradient
          (white-to-#bed8ff) is not paintable, the host has no
          gradient text. */}
      <Text
        style={{
          fontSize: 110,
          lineHeight: 116,
          fontWeight: "bold",
          color: "#ffffff",
          textAlign: "center",
          marginTop: 8,
        }}
      >
        {STRINGS.helloTitle}
      </Text>
      <Text
        style={{
          fontSize: SUB_SIZE,
          color: SUB_COLOR[props.mode],
          textAlign: "center",
          marginTop: 12,
        }}
      >
        {STRINGS.helloBody}
      </Text>
      <Pressable
        testID="onboarding-get-started"
        onPress={props.next}
        style={{
          width: "100%",
          height: HELLO_BUTTON_HEIGHT,
          marginTop: 24,
          backgroundColor: accent.fill,
          borderRadius: HELLO_BUTTON_HEIGHT / 2,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ fontSize: 15, fontWeight: "bold", color: accent.onFill }}>
          {STRINGS.helloStart}
        </Text>
      </Pressable>
    </React.Fragment>
  );
}

// The passcode step, carried VERBATIM from PR #443 (see the header
// — same pad, same auto-submit, same set call, same mismatch
// restart, same skip, same already-set path). Only the frame
// around it changed: the machine's 32px title / 15.5px sub, and
// the skip button is a full pill.
function PasscodeStep(props: StepProps): React.ReactElement {
  // Passcode entry: the code being typed (entry phase) and the
  // confirmation (confirm phase). Only one is ever non-empty, and
  // both are wiped the moment the set call returns — the code is
  // never left sitting in state.
  const [entry, setEntry] = React.useState("");
  const [confirm, setConfirm] = React.useState("");
  const [phase, setPhase] = React.useState<"entry" | "confirm">("entry");
  const [error, setError] = React.useState("");
  // A passcode set out of band (Settings/Terminal before setup
  // finished) makes this step moot: the backend refuses a fresh set
  // without the current code, so the step is satisfied instead of
  // dead-ending — the user continues to Ready.
  const [passcodeExists, setPasscodeExists] = React.useState(false);

  // The digits shown in the dots: the code of the active phase.
  const active = phase === "entry" ? entry : confirm;

  const completePasscodeStep = (): void => {
    props.setState({ passcode: "set" });
    setEntry("");
    setConfirm("");
    props.next();
  };

  const skipPasscode = (): void => {
    // D1: encourage, don't require — no passcode means the lock
    // stays inert (P2 contract: `sevyn lock` exits 1 with no
    // record), and the user can set one later in Settings.
    props.setState({ passcode: "later" });
    setEntry("");
    setConfirm("");
    props.next();
  };

  const submitPasscode = (code: string): void => {
    const res = runSetPasscode(code, code);
    // Wipe first: the code never lingers in state past the call.
    setEntry("");
    setConfirm("");
    setPhase("entry");
    if (res.ok) {
      completePasscodeStep();
      return;
    }
    if (res.alreadySet) {
      setPasscodeExists(true);
      return;
    }
    setError(res.message || STRINGS.passcodeFailed);
  };

  const pressDigit = (d: string): void => {
    if (passcodeExists) return;
    if (error !== "") setError("");
    const current = phase === "entry" ? entry : confirm;
    const next = current + d;
    if (next.length < 6) {
      if (phase === "entry") setEntry(next);
      else setConfirm(next);
      return;
    }
    // Six digits: entry completes -> confirm phase (dots clear, a
    // fresh code starts); confirm completes -> the codes must
    // match, then the set call runs (the lock screen's auto-verify
    // shape — no extra tap).
    if (phase === "entry") {
      setEntry(next);
      setConfirm("");
      setPhase("confirm");
      return;
    }
    if (next !== entry) {
      setEntry("");
      setConfirm("");
      setPhase("entry");
      setError(STRINGS.passcodeMismatch);
      return;
    }
    submitPasscode(next);
  };

  const pressDelete = (): void => {
    if (passcodeExists) return;
    if (phase === "entry") setEntry(entry.slice(0, -1));
    else setConfirm(confirm.slice(0, -1));
  };

  const dots = [];
  for (let i = 0; i < 6; i++) {
    dots.push(
      <View
        key={i}
        style={{
          width: PAD_DOT_SIZE,
          height: PAD_DOT_SIZE,
          borderRadius: PAD_DOT_SIZE / 2,
          backgroundColor: i < active.length ? PAD_DOT_FILLED : PAD_DOT_EMPTY,
          marginHorizontal: PAD_DOT_GAP / 2,
        }}
      />,
    );
  }

  const padRows = PAD_ROWS.map((row, ri) => (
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
                width: PAD_BUTTON_SIZE,
                height: PAD_BUTTON_SIZE,
                margin: PAD_BUTTON_GAP / 2,
              }}
            />
          );
        }
        const isDelete = label === "DEL";
        return (
          <Pressable
            key={ci}
            testID={isDelete ? "onboarding-delete" : `onboarding-digit-${label}`}
            onPress={() => {
              if (isDelete) pressDelete();
              else pressDigit(label);
            }}
            style={{
              width: PAD_BUTTON_SIZE,
              height: PAD_BUTTON_SIZE,
              borderRadius: PAD_BUTTON_SIZE / 2,
              backgroundColor: PAD_BUTTON_BG,
              justifyContent: "center",
              alignItems: "center",
              margin: PAD_BUTTON_GAP / 2,
            }}
          >
            <Text
              style={{
                fontSize: isDelete ? 18 : 28,
                color: "#ffffff",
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
    <React.Fragment>
      <Text
        style={{
          fontSize: TITLE_SIZE,
          fontWeight: "bold",
          color: TITLE_COLOR[props.mode],
          textAlign: "center",
        }}
      >
        {phase === "confirm" ? STRINGS.passcodeConfirmTitle : STRINGS.passcodeTitle}
      </Text>
      <Text
        style={{
          fontSize: SUB_SIZE,
          color: SUB_COLOR[props.mode],
          textAlign: "center",
          marginTop: 12,
        }}
      >
        {phase === "confirm" ? STRINGS.passcodeConfirmBody : STRINGS.passcodeBody}
      </Text>
      {passcodeExists ? (
        <React.Fragment>
          <Text
            style={{
              fontSize: SUB_SIZE,
              color: SUB_COLOR[props.mode],
              textAlign: "center",
              marginTop: 20,
            }}
          >
            {STRINGS.passcodeAlreadySet}
          </Text>
          <Pressable
            testID="onboarding-continue-passcode"
            onPress={completePasscodeStep}
            style={{
              width: "100%",
              height: BUTTON_HEIGHT,
              marginTop: 24,
              backgroundColor: accentFill(props.accent, props.mode),
              borderRadius: BUTTON_HEIGHT / 2,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text
              style={{
                fontSize: 15,
                fontWeight: "bold",
                color: resolveAccent(props.accent, props.mode).onFill,
              }}
            >
              {STRINGS.passcodeContinue}
            </Text>
          </Pressable>
        </React.Fragment>
      ) : (
        <React.Fragment>
          <View
            style={{
              flexDirection: "row",
              justifyContent: "center",
              alignItems: "center",
              marginTop: 20,
              marginBottom: 20,
            }}
          >
            {dots}
          </View>
          {padRows}
          {error !== "" ? (
            <Text
              style={{
                fontSize: 13,
                color: ERROR_TEXT,
                textAlign: "center",
                marginTop: 12,
              }}
            >
              {error}
            </Text>
          ) : null}
          <Pressable
            testID="onboarding-skip-passcode"
            onPress={skipPasscode}
            style={{
              width: "100%",
              height: BUTTON_HEIGHT,
              marginTop: 20,
              backgroundColor: SKIP_BUTTON_BG,
              borderRadius: BUTTON_HEIGHT / 2,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ fontSize: 15, fontWeight: "bold", color: "#ffffff" }}>
              {STRINGS.passcodeSkip}
            </Text>
          </Pressable>
        </React.Fragment>
      )}
    </React.Fragment>
  );
}

function ReadyStep(props: StepProps): React.ReactElement {
  const s = props.state;
  const rows: [string, string][] = [
    [STRINGS.readyLanguage, displayLanguage(s.language)],
    [
      STRINGS.readyRegionKeyboard,
      displayRegion(s.region) + " - " + displayKeyboard(s.keyboard),
    ],
    [STRINGS.readyWifi, displayWifi(s.wifi)],
    [STRINGS.readySevynId, displaySevynId(s.sevynId)],
    [STRINGS.readyPasscode, displayPasscode(s.passcode)],
    [STRINGS.readyAppearance, displayAppearance(s.appearance, s.accent)],
  ];
  return (
    <React.Fragment>
      {/* Check circle: the mockup's success green (also the
          switches-on green); ✓ U+2713 is in the font (wifi-menu.ts). */}
      <View
        style={{
          width: 64,
          height: 64,
          borderRadius: 32,
          backgroundColor: CHECK_BG,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ fontSize: 28, fontWeight: "bold", color: "#ffffff" }}>✓</Text>
      </View>
      <Text
        style={{
          fontSize: TITLE_SIZE,
          fontWeight: "bold",
          color: TITLE_COLOR[props.mode],
          textAlign: "center",
          marginTop: 16,
        }}
      >
        {STRINGS.readyTitle}
      </Text>
      <Text
        style={{
          fontSize: SUB_SIZE,
          color: SUB_COLOR[props.mode],
          textAlign: "center",
          marginTop: 12,
        }}
      >
        {STRINGS.readyBody}
      </Text>
      <View style={{ width: "100%", marginTop: 20 }}>
        {rows.map(([label, value], i) => (
          <React.Fragment key={label}>
            {i > 0 ? (
              <View style={{ height: 1, backgroundColor: ROW_DIVIDER[props.mode] }} />
            ) : null}
            <View
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
                paddingVertical: 8,
              }}
            >
              <Text style={{ fontSize: 14, color: SUB_COLOR[props.mode] }}>{label}</Text>
              <Text
                style={{
                  fontSize: 14,
                  fontWeight: "bold",
                  color: TITLE_COLOR[props.mode],
                  textAlign: "right",
                }}
              >
                {value}
              </Text>
            </View>
          </React.Fragment>
        ))}
      </View>
    </React.Fragment>
  );
}

function SevynIdOnboardingStep(props: StepProps): React.ReactElement {
  return (
    <SevynIdStep
      onAdvance={() => {
        const handle = readSetting("sevynIdHandle");
        if (handle) props.setState({ sevynId: "signedin:" + handle });
        props.next();
      }}
      onBackToHello={props.back}
      width={props.width}
    />
  );
}

const STEPS: readonly StepDef[] = [
  {
    id: "hello",
    component: HelloStep,
    hasContinue: false,
    continueLabel: STRINGS.helloStart,
  },
  {
    id: "language",
    component: LanguageStep,
    hasContinue: true,
    continueLabel: STRINGS.continue,
  },
  {
    id: "region",
    component: RegionStep,
    hasContinue: true,
    continueLabel: STRINGS.continue,
  },
  {
    id: "accessibility",
    component: AccessibilityStep,
    hasContinue: true,
    continueLabel: STRINGS.continue,
  },
  {
    id: "wifi",
    component: WifiStep,
    hasContinue: true,
    continueLabel: STRINGS.continue,
    canContinue: (s) => s.wifi !== "" && s.wifi !== "Offline",
  },
  {
    id: "terms",
    component: TermsStep,
    hasContinue: true,
    continueLabel: STRINGS.continue,
    canContinue: (s) => s.termsAccepted,
  },
  {
    id: "sevynid",
    component: SevynIdOnboardingStep,
    hasContinue: false,
    continueLabel: STRINGS.continue,
  },
  {
    id: "passcode",
    component: PasscodeStep,
    hasContinue: false,
    continueLabel: STRINGS.continue,
  },
  {
    id: "appearance",
    component: AppearanceStep,
    hasContinue: true,
    continueLabel: STRINGS.continue,
  },
  {
    id: "privacy",
    component: PrivacyStep,
    hasContinue: true,
    continueLabel: STRINGS.continue,
  },
  {
    id: "ready",
    component: ReadyStep,
    hasContinue: true,
    continueLabel: STRINGS.readyStart,
  },
];

// The stored step value -> machine index. Legacy single digits
// ("0"/"1"/"2", the pre-OB-1 values) map to their step so a device
// mid-flow does not restart setup; an unknown value (or absent)
// re-opens at Hello.
function stepIndexFor(stored: string | null): number {
  if (stored === null) return 0;
  const legacy: Record<string, StepId> = {
    "0": "hello",
    "1": "passcode",
    "2": "ready",
  };
  const id = legacy[stored] ?? stored;
  const i = STEPS.findIndex((s) => s.id === id);
  return i >= 0 ? i : 0;
}

export function Onboarding(props: OnboardingProps): React.ReactElement {
  const initialMode: ThemeMode = normalizeThemeMode(props.mode ?? null);
  const initialAccent = props.accent ?? "violet";
  // Furthest step, from the store: the step ID string
  // ("hello" / "passcode" / "ready"), or a legacy digit mapped
  // above. A mid-flow power-off re-opens the step the user was on.
  const [stepIndex, setStepIndex] = React.useState<number>(() =>
    stepIndexFor(readSetting("onboardingStep")),
  );
  // The shared state object (SPEC.md data model). Language,
  // region and keyboard read their stored values (bare "en" is v1
  // US English; an unknown stored keyboard falls back to "us");
  // appearance and accent start from the live Shell props.
  const [state, setState] = React.useState<OnboardingState>(() => {
    const language = readSetting("language");
    const keyboard = readSetting("keyboard");
    const readA11y = (key: keyof AccessibilityState): boolean =>
      readSetting(A11Y_SETTINGS_KEYS[key]) === "1";
    return {
      language: language === null || language === "en" ? "en-US" : language,
      region: readSetting("region") ?? "US",
      keyboard: keyboard !== null && validKeyboardId(keyboard) ? keyboard : "us",
      wifi: "",
      sevynId: "",
      passcode: "",
      termsAccepted: readSetting("termsAccepted") === "1",
      appearance: initialMode,
      accent: initialAccent,
      privacyCrashReports: readSetting("privacyCrashReports") ?? "0",
      privacyUsageAnalytics: readSetting("privacyUsageAnalytics") ?? "0",
      privacyLocationServices: readSetting("privacyLocationServices") ?? "0",
      privacyPersonalizedSuggestions:
        readSetting("privacyPersonalizedSuggestions") ?? "0",
      accessibility: {
        screenReader: readA11y("screenReader"),
        magnifier: readA11y("magnifier"),
        highContrast: readA11y("highContrast"),
        stickyKeys: readA11y("stickyKeys"),
        slowKeys: readA11y("slowKeys"),
        bounceKeys: readA11y("bounceKeys"),
      },
    };
  });
  const mode: ThemeMode = normalizeThemeMode(state.appearance);
  const accent = state.accent;
  const patchState = (patch: Partial<OnboardingState>): void => {
    setState((prev) => ({ ...prev, ...patch }));
  };

  // Navigation writes the step flag first (atomic temp+rename
  // write) — a torn write re-opens onboarding, so the flag must
  // land before the screen does. Back writes too: resume re-opens
  // the step the user was on, not the furthest ever reached.
  const goTo = (index: number): void => {
    const id = STEPS[index].id;
    Sevyn.exec("sevyn settings set onboardingStep " + id);
    setStepIndex(index);
  };
  const next = (): void => {
    if (stepIndex < STEPS.length - 1) goTo(stepIndex + 1);
  };
  const back = (): void => {
    if (stepIndex > 0) goTo(stepIndex - 1);
  };

  const finish = (): void => {
    Sevyn.exec("sevyn settings set onboardingCompleted 1");
    props.onComplete();
  };

  const panelWidth =
    props.width && props.width > 0
      ? Math.min(PANEL_WIDTH, Math.max(280, props.width - 32))
      : PANEL_WIDTH;
  const panelPadding = panelWidth < PANEL_WIDTH ? 20 : PANEL_PADDING;
  const step = STEPS[stepIndex];
  const StepComponent = step.component;
  const canContinue = step.canContinue ? step.canContinue(state) : true;
  const accentResolved = resolveAccent(accent, mode);
  const stepProps: StepProps = {
    state,
    setState: patchState,
    next,
    back,
    mode,
    accent,
    width: panelWidth - panelPadding * 2,
  };

  // Dots: one per step in the array — 4 at this head, 11 when the
  // machine is full. The current dot is a 20px violet pill.
  const dots = STEPS.map((s, i) => (
    <View
      key={s.id}
      style={{
        width: i === stepIndex ? 20 : 8,
        height: 8,
        borderRadius: 4,
        backgroundColor: i === stepIndex ? accentResolved.fill : DOT_OFF[mode],
        marginHorizontal: 3,
      }}
    />
  ));

  return (
    <View
      testID={"onboarding-" + step.id}
      style={{
        flex: 1,
        flexDirection: "column",
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      {/* Glass edge: a 1px ring behind the card (Dock.tsx). */}
      <View
        style={{
          backgroundColor: PANEL_EDGE,
          borderRadius: PANEL_RADIUS + 1,
          padding: 1,
        }}
      >
        <View
          style={{
            width: panelWidth,
            backgroundColor: PANEL_BG[mode],
            borderRadius: PANEL_RADIUS,
            padding: panelPadding,
            flexDirection: "column",
            alignItems: "center",
          }}
        >
          <StepComponent {...stepProps} />
          {/* Footer: Back + dots + Continue on every step except
              Hello (no footer there — Get Started is the sole
              action). No slide transition is possible in the host
              (no transform/opacity styles — see the header), so
              steps swap instantly. */}
          {step.id !== "hello" ? (
            <View
              style={{
                width: "100%",
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
                marginTop: 24,
              }}
            >
              <View style={{ flex: 1, alignItems: "flex-start" }}>
                <Pressable testID="onboarding-back" onPress={back}>
                  <Text style={{ fontSize: 15, color: BACK_COLOR[mode] }}>
                    {STRINGS.back}
                  </Text>
                </Pressable>
              </View>
              <View
                testID="onboarding-progress"
                style={{
                  flexDirection: "row",
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                {dots}
              </View>
              <View style={{ flex: 1, alignItems: "flex-end" }}>
                {step.hasContinue ? (
                  <Pressable
                    testID={
                      step.id === "ready" ? "onboarding-start" : "onboarding-continue"
                    }
                    onPress={() => {
                      if (!canContinue) return;
                      if (step.id === "ready") finish();
                      else next();
                    }}
                    style={{
                      height: BUTTON_HEIGHT,
                      paddingHorizontal: 20,
                      backgroundColor: canContinue
                        ? accentResolved.fill
                        : DISABLED_BUTTON_BG,
                      borderRadius: BUTTON_HEIGHT / 2,
                      justifyContent: "center",
                      alignItems: "center",
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 15,
                        fontWeight: "bold",
                        color: accentResolved.onFill,
                      }}
                    >
                      {step.continueLabel}
                    </Text>
                  </Pressable>
                ) : (
                  <View style={{ width: 90, height: BUTTON_HEIGHT }} />
                )}
              </View>
            </View>
          ) : null}
        </View>
      </View>
    </View>
  );
}
