// SevynOS v2 — onboarding (piece 2 + P6 lock-screen passcode step).
//
// First-run setup, three screens: Hello -> Create a passcode ->
// "You're ready". The gate in Shell.tsx mounts this instead of the
// desktop until onboardingCompleted is "1" (or the check skip flag
// is on the cmdline). There is no Terms step yet (mandatory per
// scope D4) — it lands with the middle screens; the passcode step
// sits after Hello here and the later steps slot around it (lock
// SCOPE.md P6: after Terms, before/around the ID step).
//
// D5 (Kevon, 2026-11-30): the passcode created in setup is what the
// lock screen unlocks. 6-digit entry + confirm, Apple-inspired clean
// pad, consistent with the lock UI (LockMinimal.tsx / Lock.tsx from
// PR #441). The step calls `sevyn lock set-passcode` — the P2
// backend (salted hash, never the code itself) — and never stores
// the code: the digits live in React state only until the call
// returns, then they are wiped.
//
// Strings are keyed (scope D3: English v1, i18n-ready) — no
// hardcoded literals scattered through the layout.

import * as React from "react";
import { View, Text, Pressable } from "./host";

const STRINGS = {
  helloTitle: "SevynOS",
  helloBody: "Welcome to SevynOS. Let's get you set up.",
  helloContinue: "Continue",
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
  readyTitle: "You're ready",
  readyBody: "SevynOS is ready. You can change your setup anytime in Settings.",
  readyStart: "Start using SevynOS",
};

// Manifest tokens (layout-manifest/MANIFEST.md): dialog radius 12,
// title 16 bold / body 14 / secondary 13, 4pt spacing scale, violet
// accent #5B5BD6, button radius 6. Card surface #1f2937 (the power
// menu's surface); the 1px edge ring is the dock's nested-View ring
// (the host has no borderWidth — see Dock.tsx).
const CARD_BACKGROUND = "#1f2937";
const CARD_EDGE = "#ffffff14";
const ACCENT = "#5B5BD6";
const SKIP_BUTTON_BG = "#374151";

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

export function Onboarding(props: OnboardingProps): React.ReactElement {
  // Furthest completed step, from the piece-1 store: "0" is Hello,
  // "1" is the passcode step, "2" is "You're ready". Anything else
  // (or absent) re-opens at Hello — a mid-flow power-off before
  // Continue never wrote "1", and a power-off on the passcode
  // screen re-opens the passcode step (entry phase, empty).
  const [step, setStep] = React.useState<"0" | "1" | "2">(() => {
    const s = readSetting("onboardingStep");
    if (s === "2") return "2";
    if (s === "1") return "1";
    return "0";
  });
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

  const advance = (): void => {
    // Atomic temp+rename write (piece 1) — a torn write re-opens
    // onboarding, so the step flag must land before the screen does.
    Sevyn.exec("sevyn settings set onboardingStep 1");
    setStep("1");
  };

  const completePasscodeStep = (): void => {
    Sevyn.exec("sevyn settings set onboardingStep 2");
    setEntry("");
    setConfirm("");
    setStep("2");
  };

  const skipPasscode = (): void => {
    // D1: encourage, don't require — no passcode means the lock
    // stays inert (P2 contract: `sevyn lock` exits 1 with no
    // record), and the user can set one later in Settings.
    completePasscodeStep();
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

  const finish = (): void => {
    Sevyn.exec("sevyn settings set onboardingCompleted 1");
    props.onComplete();
  };

  const isReady = step === "2";
  const isPasscode = step === "1";
  const testID = isReady
    ? "onboarding-ready"
    : isPasscode
      ? "onboarding-passcode"
      : "onboarding-hello";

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
    <View
      testID={testID}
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
          backgroundColor: CARD_EDGE,
          borderRadius: 13,
          padding: 1,
        }}
      >
        <View
          style={{
            width: 480,
            backgroundColor: CARD_BACKGROUND,
            borderRadius: 12,
            padding: 32,
            flexDirection: "column",
            alignItems: "center",
          }}
        >
          <Text
            style={{
              fontSize: 16,
              fontWeight: "bold",
              color: "#ffffff",
              textAlign: "center",
            }}
          >
            {isReady
              ? STRINGS.readyTitle
              : isPasscode
                ? phase === "confirm"
                  ? STRINGS.passcodeConfirmTitle
                  : STRINGS.passcodeTitle
                : STRINGS.helloTitle}
          </Text>
          <Text
            style={{
              fontSize: 14,
              color: "#9ca3af",
              textAlign: "center",
              marginTop: 12,
            }}
          >
            {isReady
              ? STRINGS.readyBody
              : isPasscode
                ? phase === "confirm"
                  ? STRINGS.passcodeConfirmBody
                  : STRINGS.passcodeBody
                : STRINGS.helloBody}
          </Text>
          {isPasscode ? (
            passcodeExists ? (
              <React.Fragment>
                <Text
                  style={{
                    fontSize: 14,
                    color: "#9ca3af",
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
                    height: 44,
                    marginTop: 24,
                    backgroundColor: ACCENT,
                    borderRadius: 6,
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <Text style={{ fontSize: 15, fontWeight: "bold", color: "#ffffff" }}>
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
                    height: 44,
                    marginTop: 20,
                    backgroundColor: SKIP_BUTTON_BG,
                    borderRadius: 6,
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <Text style={{ fontSize: 15, fontWeight: "bold", color: "#ffffff" }}>
                    {STRINGS.passcodeSkip}
                  </Text>
                </Pressable>
              </React.Fragment>
            )
          ) : (
            <Pressable
              testID={isReady ? "onboarding-start" : "onboarding-continue"}
              onPress={isReady ? finish : advance}
              style={{
                width: "100%",
                height: 44,
                marginTop: 24,
                backgroundColor: ACCENT,
                borderRadius: 6,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text style={{ fontSize: 15, fontWeight: "bold", color: "#ffffff" }}>
                {isReady ? STRINGS.readyStart : STRINGS.helloContinue}
              </Text>
            </Pressable>
          )}
        </View>
      </View>
    </View>
  );
}
