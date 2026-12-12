// SevynOS v2 — onboarding, Accessibility step (OB-4, SPEC.md §4).
//
// Six switches, ALL OFF by default: Screen Reader, Magnifier, High
// Contrast, Sticky Keys, Slow Keys, Bounce Keys. Labels + descriptions
// are verbatim from the enter-flow mockup (index.html buildToggles
// "a11yRows"); the switch is the mockup's 51x31 pill, off
// rgba(128,140,165,.4), on #34c759, 27px white knob. The whole row
// is the press target (the mockup's switch is the control, but a
// full-row tap is the shell's usable shape — the row is one
// Pressable, the switch itself is paint only).
//
// Persistence, NOT enforcement (the gap, stated plainly): each
// toggle writes its settings key immediately (`sevyn settings set
// accessibility<Name> 1|0`, atomic temp+rename) and the step reads
// them back at init, so a mid-flow power-off keeps the choices —
// but nothing enforces them yet. The Genesis C14 backend exists
// (compositor/src/accessibility.rs: `accessibility-set` bridge op,
// keys sticky_keys / slow_keys / bounce_keys / high_contrast /
// magnifier / magnifier_mode / magnifier_zoom, plus the
// `accessibility-state` read op and `accessibility-focus` /
// `accessibility-window-*` events over pending_bridge_events).
// There is NO SevynOS-side caller for it: no
// CompositorBridge::accessibilitySet in v2/rn/host, no
// RuntimeControl method, no Sevyn.* JS host function, no `sevyn`
// CLI verb, and Settings → Accessibility is still the "not
// available yet" placeholder — so this step cannot reach the
// compositor. The missing SevynOS half (bridge method +
// RuntimeControl + JS function, following the display-mode
// precedent in sevyn-rn-host.cc) is a separate host piece; until
// it lands, these are persisted preferences awaiting enforcement.
// Screen Reader has no compositor toggle at all in C14 — the
// reader is a Shell feature that consumes the bridge events, also
// not built yet. High Contrast does NOT live-toggle the panel
// here (the mockup does); the panel follows the mode prop only.
// Accessibility choices are NOT shown in the Ready summary
// (SPEC.md §11) — this step writes no Ready row.

import * as React from "react";
import { View, Text, Pressable } from "./host";
import type { ThemeMode } from "./theme";
import type { StepProps } from "./Onboarding";

// The six toggles, as one field of the shared OnboardingState
// (Onboarding.tsx). All false at first boot.
export interface AccessibilityState {
  screenReader: boolean;
  magnifier: boolean;
  highContrast: boolean;
  stickyKeys: boolean;
  slowKeys: boolean;
  bounceKeys: boolean;
}

export type A11yKey = keyof AccessibilityState;

// The settings key per toggle (sevyn.c SETTINGS_KEYS, validator
// "0" | "1", default "0"). Onboarding.tsx reads these at init;
// the step writes them on every toggle.
export const A11Y_SETTINGS_KEYS: Record<A11yKey, string> = {
  screenReader: "accessibilityScreenReader",
  magnifier: "accessibilityMagnifier",
  highContrast: "accessibilityHighContrast",
  stickyKeys: "accessibilityStickyKeys",
  slowKeys: "accessibilitySlowKeys",
  bounceKeys: "accessibilityBounceKeys",
};

// The six rows, in the mockup's order, with the mockup's copy.
const A11Y_ITEMS: {
  key: A11yKey;
  label: string;
  desc: string;
}[] = [
  {
    key: "screenReader",
    label: "Screen Reader",
    desc: "Reads the screen aloud and describes what’s focused.",
  },
  {
    key: "magnifier",
    label: "Magnifier",
    desc: "Zoom into any part of the screen.",
  },
  {
    key: "highContrast",
    label: "High Contrast",
    desc: "Stronger contrast between text and background.",
  },
  {
    key: "stickyKeys",
    label: "Sticky Keys",
    desc: "Press modifier keys one at a time instead of holding them.",
  },
  {
    key: "slowKeys",
    label: "Slow Keys",
    desc: "Keys must be held briefly before they register.",
  },
  {
    key: "bounceKeys",
    label: "Bounce Keys",
    desc: "Ignores accidental repeated presses of the same key.",
  },
];

const TITLE = "Accessibility";
const SUB = "Turn on anything that helps. You can change all of this later in Settings.";

// Frame tokens (Onboarding.tsx), repeated here so this file stays
// self-contained — the frame's STRINGS / token consts are
// module-private. Keep the values in sync with Onboarding.tsx.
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
const ROW_DIVIDER: Record<ThemeMode, string> = {
  dark: "#ffffff14",
  light: "#00000014",
};

// The mockup switch: 51x31 pill, 27px white knob, on-green
// #34c759 (also the Ready check green).
const SWITCH_W = 51;
const SWITCH_H = 31;
const SWITCH_KNOB = 27;
const SWITCH_OFF = "rgba(128,140,165,0.4)";
const SWITCH_ON = "#34c759";

export function AccessibilityStep(props: StepProps): React.ReactElement {
  const a = props.state.accessibility;

  // Persist first, then patch state (the frame's write-first
  // habit — a torn write re-opens onboarding, so the choice must
  // land before the screen does).
  const toggle = (key: A11yKey): void => {
    const next = !a[key];
    Sevyn.exec(
      "sevyn settings set " + A11Y_SETTINGS_KEYS[key] + " " + (next ? "1" : "0"),
    );
    props.setState({ accessibility: { ...a, [key]: next } });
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
        {TITLE}
      </Text>
      <Text
        style={{
          fontSize: SUB_SIZE,
          color: SUB_COLOR[props.mode],
          textAlign: "center",
          marginTop: 12,
        }}
      >
        {SUB}
      </Text>
      <View style={{ width: "100%", marginTop: 20 }}>
        {A11Y_ITEMS.map((item, i) => {
          const on = a[item.key];
          return (
            <React.Fragment key={item.key}>
              {i > 0 ? (
                <View style={{ height: 1, backgroundColor: ROW_DIVIDER[props.mode] }} />
              ) : null}
              <Pressable
                testID={"onboarding-a11y-" + item.key}
                onPress={() => toggle(item.key)}
                style={{
                  width: "100%",
                  flexDirection: "row",
                  alignItems: "center",
                  paddingVertical: 12,
                }}
              >
                <View style={{ flex: 1, marginRight: 16 }}>
                  <Text
                    style={{
                      fontSize: 15,
                      fontWeight: "bold",
                      color: TITLE_COLOR[props.mode],
                    }}
                  >
                    {item.label}
                  </Text>
                  <Text
                    style={{
                      fontSize: 13,
                      color: SUB_COLOR[props.mode],
                      marginTop: 4,
                    }}
                  >
                    {item.desc}
                  </Text>
                </View>
                <View
                  style={{
                    width: SWITCH_W,
                    height: SWITCH_H,
                    borderRadius: SWITCH_H / 2,
                    backgroundColor: on ? SWITCH_ON : SWITCH_OFF,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: on ? "flex-end" : "flex-start",
                    paddingHorizontal: 2,
                  }}
                >
                  <View
                    style={{
                      width: SWITCH_KNOB,
                      height: SWITCH_KNOB,
                      borderRadius: SWITCH_KNOB / 2,
                      backgroundColor: "#ffffff",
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
