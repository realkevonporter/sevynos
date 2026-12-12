// SevynOS v2 — onboarding Terms step (OB-6, SPEC §6).
//
// Title "Terms & Conditions", sub "Please read and agree to
// continue." A scrollable box headed "SevynOS Software License
// Agreement" with five sections, then the agree switch; the
// machine's Continue stays disabled until the switch is on
// (StepDef.isContinueDisabled), and there is no skip — acceptance
// is mandatory (D4).
//
// PLACEHOLDER COPY: the terms text below is the mockup's layout
// copy, NOT final legal text. The UI says so ("Draft terms —
// final text pending.") and the real text is owed from Kevon.
// Do not mistake this file for a license.
//
// The switch is the mockup's 51x31 pill, green #34c759 when on
// (the switches-on green, also the Ready check). The toggle
// persists termsAccepted immediately (not at Continue): a
// power-off after agreeing re-opens this step with the switch
// already on, and the machine's resume reads the stored value
// at init.
//
// Tokens mirror Onboarding.tsx's panel tokens (TITLE_COLOR /
// SUB_COLOR / title + sub sizes) — this file keeps its own copy
// so the step imports no values from Onboarding.tsx (type-only
// import: no runtime cycle with the machine that renders it).

import * as React from "react";
import { View, Text, Pressable, ScrollView } from "./host";
import type { StepProps } from "./Onboarding";
import type { ThemeMode } from "./theme";

const TERMS_STRINGS = {
  title: "Terms & Conditions",
  body: "Please read and agree to continue.",
  draft: "Draft terms — final text pending.",
  boxHeading: "SevynOS Software License Agreement",
  agree: "I have read and agree to the SevynOS Terms",
};

// The mockup's placeholder sections (SPEC §6) — layout copy
// only, not legal text. Each body carries the point the spec
// names: §1 installing from the Store and other sources, system
// apps removable except shell and Terminal; §5 "provided as is
// without warranty".
const SECTIONS: readonly { heading: string; body: string }[] = [
  {
    heading: "1. Your computer, your rules",
    body: "SevynOS is yours. Install apps from the Sevyn Store and from other sources. You can remove system apps, except the shell and Terminal, which keep your computer running.",
  },
  {
    heading: "2. Sevyn ID",
    body: "A Sevyn ID is optional. It connects the Sevyn Store, sync, and recovery if you forget your passcode.",
  },
  {
    heading: "3. Privacy",
    body: "SevynOS collects nothing by default. Anything shared is your choice, and you can change it later in Settings.",
  },
  {
    heading: "4. Updates",
    body: "SevynOS downloads updates to keep your computer secure and working well.",
  },
  {
    heading: "5. Warranty",
    body: "SevynOS is provided as is without warranty.",
  },
];

// Panel tokens (Onboarding.tsx — mirrored here, see the header).
const TITLE_SIZE = 32;
const SUB_SIZE = 15.5;
const TITLE_COLOR: Record<ThemeMode, string> = {
  dark: "#ffffff",
  light: "#111827",
};
const SUB_COLOR: Record<ThemeMode, string> = {
  dark: "#9ca3af",
  light: "#4b5563",
};

// Terms box: a solid box (its opaque fill is the colour the
// m-onboarding-check box finder keys on — #111827, tol 0), 300px
// tall so the five sections scroll.
const TERMS_BOX_MAX_HEIGHT = 300;
const BOX_BG: Record<ThemeMode, string> = {
  dark: "#111827",
  light: "#ffffff",
};
const BOX_RADIUS = 12;

// The agree switch: 51x31 (SPEC visual spec), green when on,
// grey when off. The knob is absolutely positioned (left 2 off,
// 22 on) so it lands right in the mock host too (its layout
// only implements justifyContent center, not flex-end).
const SWITCH_WIDTH = 51;
const SWITCH_HEIGHT = 31;
const SWITCH_ON = "#34c759";
const SWITCH_OFF: Record<ThemeMode, string> = {
  dark: "#6b7280",
  light: "#d1d5db",
};
const KNOB_SIZE = 27;
const DRAFT_COLOR = "#f59e0b";

export function TermsStep(props: StepProps): React.ReactElement {
  const accepted = props.state.termsAccepted;

  const toggleAgree = (): void => {
    const nextValue = !accepted;
    Sevyn.exec("sevyn settings set termsAccepted " + (nextValue ? "1" : "0"));
    props.setState({ termsAccepted: nextValue });
  };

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
        {TERMS_STRINGS.title}
      </Text>
      <Text
        style={{
          fontSize: SUB_SIZE,
          color: SUB_COLOR[props.mode],
          textAlign: "center",
          marginTop: 12,
        }}
      >
        {TERMS_STRINGS.body}
      </Text>
      <Text
        style={{
          fontSize: 13,
          color: DRAFT_COLOR,
          textAlign: "center",
          marginTop: 8,
        }}
      >
        {TERMS_STRINGS.draft}
      </Text>
      <ScrollView
        style={{
          width: "100%",
          maxHeight: TERMS_BOX_MAX_HEIGHT,
          marginTop: 16,
          backgroundColor: BOX_BG[props.mode],
          borderRadius: BOX_RADIUS,
        }}
      >
        <View style={{ padding: 16 }}>
          <Text
            style={{
              fontSize: 16,
              fontWeight: "bold",
              color: TITLE_COLOR[props.mode],
            }}
          >
            {TERMS_STRINGS.boxHeading}
          </Text>
          {SECTIONS.map((section) => (
            <React.Fragment key={section.heading}>
              <Text
                style={{
                  fontSize: 14,
                  fontWeight: "bold",
                  color: TITLE_COLOR[props.mode],
                  marginTop: 12,
                }}
              >
                {section.heading}
              </Text>
              <Text
                style={{
                  fontSize: 13.5,
                  lineHeight: 19,
                  color: SUB_COLOR[props.mode],
                  marginTop: 4,
                }}
              >
                {section.body}
              </Text>
            </React.Fragment>
          ))}
        </View>
      </ScrollView>
      <View
        style={{
          width: "100%",
          flexDirection: "row",
          alignItems: "center",
          marginTop: 20,
        }}
      >
        <Text
          style={{
            flex: 1,
            fontSize: 14.5,
            color: TITLE_COLOR[props.mode],
          }}
        >
          {TERMS_STRINGS.agree}
        </Text>
        <Pressable
          testID="onboarding-terms-agree"
          onPress={toggleAgree}
          style={{
            width: SWITCH_WIDTH,
            height: SWITCH_HEIGHT,
            borderRadius: SWITCH_HEIGHT / 2,
            backgroundColor: accepted ? SWITCH_ON : SWITCH_OFF[props.mode],
          }}
        >
          <View
            style={{
              position: "absolute",
              top: 2,
              left: accepted ? SWITCH_WIDTH - KNOB_SIZE - 2 : 2,
              width: KNOB_SIZE,
              height: KNOB_SIZE,
              borderRadius: KNOB_SIZE / 2,
              backgroundColor: "#ffffff",
            }}
          />
        </Pressable>
      </View>
    </React.Fragment>
  );
}
