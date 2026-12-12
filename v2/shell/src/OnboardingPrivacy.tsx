// SevynOS v2 — onboarding, Privacy step (OB-10, SPEC §10).
//
// Title "Privacy", sub "Everything here is off unless you turn it
// on. Nothing is shared without your say-so." Four switches, ALL
// OFF by default: Crash Reports, Usage Analytics, Location
// Services, Personalized Suggestions, each with a plain-language
// description. Opt-in, no dark patterns, no pre-ticked sharing.
// Privacy choices are NOT shown in the Ready summary (SPEC §11).
//
// CONSUMER GAP — stated plainly, do not pretend otherwise: no
// consumer exists for any of these four in SevynOS at this head.
// There is no crash reporter (only Chromium's --disable-
// crash-reporter flag and a crashpad mention in a bridge comment),
// no analytics pipeline (only vendored React Native internals),
// no location service, and no suggestion engine; Settings'
// Privacy & Security pane is passcode-only and says so ("no
// per-app permission store yet"). The switches therefore persist
// opt-in preferences (`sevyn settings set privacy* 0|1`) that
// future consumers must read and honour — toggling one changes
// nothing in the OS today. The toggles write their key the moment
// they flip (the goTo pattern: the flag lands before the screen
// does), so a mid-flow power-off keeps the choice.
//
// Switches are the mockup's 51x31px, on-green #34c759 (the
// SPEC visual spec); the whole row is the Pressable (iOS-style:
// tapping the label flips the switch), the knob is a plain View
// so the mock host sees one pressable per row.

import * as React from "react";
import { View, Text, Pressable } from "./host";
import type { OnboardingState, StepProps } from "./Onboarding";
import type { ThemeMode } from "./theme";

const STRINGS = {
  privacyTitle: "Privacy",
  privacyBody:
    "Everything here is off unless you turn it on. Nothing is shared without your say-so.",
  crashReports: "Crash Reports",
  crashReportsDesc: "Share anonymous reports when SevynOS crashes, so bugs can be fixed.",
  usageAnalytics: "Usage Analytics",
  usageAnalyticsDesc: "Share anonymous statistics about how you use SevynOS.",
  locationServices: "Location Services",
  locationServicesDesc: "Let apps ask to use your location.",
  personalizedSuggestions: "Personalized Suggestions",
  personalizedSuggestionsDesc:
    "Let SevynOS suggest apps and content based on what you do.",
};

const TITLE_SIZE = 32;
const SUB_SIZE = 15.5;
const LABEL_SIZE = 15;
const DESC_SIZE = 13.5;
const TITLE_COLOR: Record<ThemeMode, string> = {
  dark: "#ffffff",
  light: "#111827",
};
const SUB_COLOR: Record<ThemeMode, string> = {
  dark: "#9ca3af",
  light: "#4b5563",
};
const ROW_DIVIDER: Record<ThemeMode, string> = {
  dark: "#ffffff14",
  light: "#00000014",
};
const SWITCH_ON = "#34c759";
const SWITCH_OFF: Record<ThemeMode, string> = {
  dark: "#3a3f4a",
  light: "#d1d5db",
};
const SWITCH_WIDTH = 51;
const SWITCH_HEIGHT = 31;
const SWITCH_KNOB = 27;

// One toggle: the settings key, the state field, the label +
// description. The order is the SPEC §10 order.
const TOGGLES: {
  key: string;
  field:
    | "privacyCrashReports"
    | "privacyUsageAnalytics"
    | "privacyLocationServices"
    | "privacyPersonalizedSuggestions";
  label: string;
  desc: string;
  testID: string;
}[] = [
  {
    key: "privacyCrashReports",
    field: "privacyCrashReports",
    label: STRINGS.crashReports,
    desc: STRINGS.crashReportsDesc,
    testID: "onboarding-privacy-crash",
  },
  {
    key: "privacyUsageAnalytics",
    field: "privacyUsageAnalytics",
    label: STRINGS.usageAnalytics,
    desc: STRINGS.usageAnalyticsDesc,
    testID: "onboarding-privacy-analytics",
  },
  {
    key: "privacyLocationServices",
    field: "privacyLocationServices",
    label: STRINGS.locationServices,
    desc: STRINGS.locationServicesDesc,
    testID: "onboarding-privacy-location",
  },
  {
    key: "privacyPersonalizedSuggestions",
    field: "privacyPersonalizedSuggestions",
    label: STRINGS.personalizedSuggestions,
    desc: STRINGS.personalizedSuggestionsDesc,
    testID: "onboarding-privacy-suggestions",
  },
];

export function PrivacyStep(props: StepProps): React.ReactElement {
  const toggle = (t: (typeof TOGGLES)[number]): void => {
    const next = props.state[t.field] === "1" ? "0" : "1";
    Sevyn.exec("sevyn settings set " + t.key + " " + next);
    const patch = {} as Partial<OnboardingState>;
    patch[t.field] = next;
    props.setState(patch);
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
        {STRINGS.privacyTitle}
      </Text>
      <Text
        style={{
          fontSize: SUB_SIZE,
          color: SUB_COLOR[props.mode],
          textAlign: "center",
          marginTop: 12,
        }}
      >
        {STRINGS.privacyBody}
      </Text>
      <View style={{ width: "100%", marginTop: 20 }}>
        {TOGGLES.map((t, i) => {
          const on = props.state[t.field] === "1";
          return (
            <React.Fragment key={t.key}>
              {i > 0 ? (
                <View style={{ height: 1, backgroundColor: ROW_DIVIDER[props.mode] }} />
              ) : null}
              <Pressable
                testID={t.testID}
                onPress={() => toggle(t)}
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "center",
                  paddingVertical: 12,
                }}
              >
                <View style={{ flex: 1, paddingRight: 16 }}>
                  <Text
                    style={{
                      fontSize: LABEL_SIZE,
                      fontWeight: "bold",
                      color: TITLE_COLOR[props.mode],
                    }}
                  >
                    {t.label}
                  </Text>
                  <Text
                    style={{
                      fontSize: DESC_SIZE,
                      color: SUB_COLOR[props.mode],
                      marginTop: 4,
                    }}
                  >
                    {t.desc}
                  </Text>
                </View>
                <View
                  style={{
                    width: SWITCH_WIDTH,
                    height: SWITCH_HEIGHT,
                    borderRadius: SWITCH_HEIGHT / 2,
                    backgroundColor: on ? SWITCH_ON : SWITCH_OFF[props.mode],
                    justifyContent: "center",
                  }}
                >
                  <View
                    style={{
                      width: SWITCH_KNOB,
                      height: SWITCH_KNOB,
                      borderRadius: SWITCH_KNOB / 2,
                      backgroundColor: "#ffffff",
                      marginLeft: on ? SWITCH_WIDTH - SWITCH_KNOB - 2 : 2,
                    }}
                  />
                </View>
              </Pressable>
            </React.Fragment>
          );
        })}
      </View>
    </React.Fragment>
  );
}
