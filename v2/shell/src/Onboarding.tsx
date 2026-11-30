// SevynOS v2 — onboarding walking skeleton (piece 2).
//
// First-run setup, two screens only: Hello + "You're ready". The gate
// in Shell.tsx mounts this instead of the desktop until
// onboardingCompleted is "1" (or the check skip flag is on the
// cmdline). This is the check-harness path, not the shippable flow:
// there is no Terms step yet (mandatory per scope D4) — it lands
// with the middle screens. No passcode step here either (that is the
// lock-screen program, scope D5).
//
// Strings are keyed (scope D3: English v1, i18n-ready) — no
// hardcoded literals scattered through the layout.

import * as React from "react";
import { View, Text, Pressable } from "./host";

const STRINGS = {
  helloTitle: "SevynOS",
  helloBody: "Welcome to SevynOS. Let's get you set up.",
  helloContinue: "Continue",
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

export function Onboarding(props: OnboardingProps): React.ReactElement {
  // Furthest completed step, from the piece-1 store: "0" is Hello,
  // "1" is "You're ready". Anything else (or absent) re-opens at
  // Hello — a mid-flow power-off before Continue never wrote "1".
  const [step, setStep] = React.useState<"0" | "1">(() =>
    readSetting("onboardingStep") === "1" ? "1" : "0",
  );

  const advance = (): void => {
    // Atomic temp+rename write (piece 1) — a torn write re-opens
    // onboarding, so the step flag must land before the screen does.
    Sevyn.exec("sevyn settings set onboardingStep 1");
    setStep("1");
  };

  const finish = (): void => {
    Sevyn.exec("sevyn settings set onboardingCompleted 1");
    props.onComplete();
  };

  const isReady = step === "1";
  return (
    <View
      testID={isReady ? "onboarding-ready" : "onboarding-hello"}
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
            {isReady ? STRINGS.readyTitle : STRINGS.helloTitle}
          </Text>
          <Text
            style={{
              fontSize: 14,
              color: "#9ca3af",
              textAlign: "center",
              marginTop: 12,
            }}
          >
            {isReady ? STRINGS.readyBody : STRINGS.helloBody}
          </Text>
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
        </View>
      </View>
    </View>
  );
}
