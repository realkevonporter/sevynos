// SevynOS v2 — onboarding step 3: Region & Keyboard (OB-3).
//
// SPEC §3: "Region & Keyboard" — "Your region sets dates, times,
// and formats. Pick the keyboard layout that matches your keys."
// Region: United States (default), Canada, United Kingdom, Jamaica.
// Keyboard: QWERTY - US (default), QWERTY - UK, Dvorak, Colemak.
//
// Persistence: both choices write through immediately on tap
// (`sevyn settings set region <XX>` / `sevyn settings set keyboard
// <id>`), the same write-first discipline as the step flag — a
// mid-flow power-off keeps the pick. The `region` key already
// exists (2-letter, US/CA/GB/JM all valid); the `keyboard` key is
// new in this PR (us/uk/dvorak/colemak, default us).
//
// KEYBOARD MECHANISM VERDICT — half-proven, NOT enforceable yet:
// - PROVEN (compositor): Genesis C18 ships the mechanism, and it
//   IS in the pinned Genesis (758b717a — compositor/src/xkb.rs
//   verified present at that ref): the bridge ops `xkb-layout` /
//   `xkb-state` rebuild the keymap and re-broadcast it, plus the
//   SEVYN_XKB_LAYOUT / _VARIANT / _MODEL / _OPTIONS env vars for
//   startup selection.
// - BLOCKED (SevynOS side): there is no path from the shell to
//   invoke it — the host's CompositorBridge has no xkb method, no
//   `sevyn` CLI verb sends bridge ops, and no SevynOS code anywhere
//   sends `xkb-layout` (grep: zero hits in v2). And even if it
//   were invoked, the host would ignore the result: wayland.cc
//   onKeyboardKeymap closes the keymap fd unread, and key mapping
//   is hardcoded US-layout tables (charToKey in sevyn-rn-host.cc,
//   keyToChar in sevyn-browser.h — "the host reads no xkb keymap,
//   so this table is the layout").
// So the picker persists the preference and says so in the UI
// (the note under the keyboard group) — it does NOT pretend to
// apply. The follow-up is host-side: read the keymap fd (xkbcommon)
// or add a bridge `xkb-layout` sender AND a keymap reader; until
// then every key the shell types is US QWERTY whatever is picked.
//
// REGION CAVEAT (same class, smaller): the `region` key persists,
// but nothing in the shell or host reads it yet — no date/time/
// format consumer exists — so the sub's "sets dates, times, and
// formats" is a stored preference awaiting its consumer, flagged
// in the PR body rather than reworded here (the mockup copy is
// the spec).

import * as React from "react";
import { View, Text, Pressable } from "./host";
import type { StepProps } from "./Onboarding";
import { resolveAccent, type ThemeMode } from "./theme";

const STRINGS = {
  regionTitle: "Region & Keyboard",
  regionBody:
    "Your region sets dates, times, and formats. Pick the keyboard layout that matches your keys.",
  regionSection: "Region",
  keyboardSection: "Keyboard",
  keyboardNote:
    "Saved, not yet applied — typing still uses US QWERTY until the host reads the compositor keymap.",
};

export const REGION_OPTIONS: readonly { id: string; label: string }[] = [
  { id: "US", label: "United States" },
  { id: "CA", label: "Canada" },
  { id: "GB", label: "United Kingdom" },
  { id: "JM", label: "Jamaica" },
];

export const KEYBOARD_OPTIONS: readonly { id: string; label: string }[] = [
  { id: "us", label: "QWERTY - US" },
  { id: "uk", label: "QWERTY - UK" },
  { id: "dvorak", label: "Dvorak" },
  { id: "colemak", label: "Colemak" },
];

const KEYBOARD_IDS: readonly string[] = ["us", "uk", "dvorak", "colemak"];

export function validKeyboardId(id: string): boolean {
  return KEYBOARD_IDS.indexOf(id) >= 0;
}

// Mode-aware colours, mirroring Onboarding.tsx's TITLE_COLOR /
// SUB_COLOR (kept local: the frame does not export its tokens).
const TITLE_COLOR: Record<ThemeMode, string> = {
  dark: "#ffffff",
  light: "#111827",
};
const SUB_COLOR: Record<ThemeMode, string> = {
  dark: "#9ca3af",
  light: "#4b5563",
};
const ROW_SELECTED_BG: Record<ThemeMode, string> = {
  dark: "#ffffff14",
  light: "#0000000d",
};

function OptionRow(props: {
  label: string;
  testID: string;
  selected: boolean;
  onPress: () => void;
  mode: ThemeMode;
  checkColor: string;
}): React.ReactElement {
  return (
    <Pressable
      testID={props.testID}
      onPress={props.onPress}
      style={{
        width: "100%",
        flexDirection: "row",
        justifyContent: "space-between",
        alignItems: "center",
        paddingVertical: 10,
        paddingHorizontal: 12,
        borderRadius: 10,
        backgroundColor: props.selected ? ROW_SELECTED_BG[props.mode] : "transparent",
      }}
    >
      <Text
        style={{
          fontSize: 15,
          color: TITLE_COLOR[props.mode],
          fontWeight: props.selected ? "bold" : "normal",
        }}
      >
        {props.label}
      </Text>
      {props.selected ? (
        <Text style={{ fontSize: 15, fontWeight: "bold", color: props.checkColor }}>
          ✓
        </Text>
      ) : null}
    </Pressable>
  );
}

export function RegionStep(props: StepProps): React.ReactElement {
  const accent = resolveAccent(props.accent, props.mode);
  // Persist on tap, not on Continue: the pick survives a mid-flow
  // power-off, and Back never loses it. Values come from the fixed
  // option lists, so no quoting is needed.
  const selectRegion = (id: string): void => {
    props.setState({ region: id });
    Sevyn.exec("sevyn settings set region " + id);
  };
  const selectKeyboard = (id: string): void => {
    props.setState({ keyboard: id });
    Sevyn.exec("sevyn settings set keyboard " + id);
  };
  return (
    <React.Fragment>
      <Text
        style={{
          fontSize: 32,
          fontWeight: "bold",
          color: TITLE_COLOR[props.mode],
          textAlign: "center",
        }}
      >
        {STRINGS.regionTitle}
      </Text>
      <Text
        style={{
          fontSize: 15.5,
          color: SUB_COLOR[props.mode],
          textAlign: "center",
          marginTop: 12,
        }}
      >
        {STRINGS.regionBody}
      </Text>
      <Text
        style={{
          fontSize: 13,
          fontWeight: "bold",
          color: SUB_COLOR[props.mode],
          textAlign: "left",
          alignSelf: "flex-start",
          marginTop: 20,
        }}
      >
        {STRINGS.regionSection}
      </Text>
      <View style={{ width: "100%", marginTop: 4 }}>
        {REGION_OPTIONS.map((opt) => (
          <OptionRow
            key={opt.id}
            label={opt.label}
            testID={"onboarding-region-" + opt.id}
            selected={props.state.region === opt.id}
            onPress={() => selectRegion(opt.id)}
            mode={props.mode}
            checkColor={accent.fill}
          />
        ))}
      </View>
      <Text
        style={{
          fontSize: 13,
          fontWeight: "bold",
          color: SUB_COLOR[props.mode],
          textAlign: "left",
          alignSelf: "flex-start",
          marginTop: 16,
        }}
      >
        {STRINGS.keyboardSection}
      </Text>
      <View style={{ width: "100%", marginTop: 4 }}>
        {KEYBOARD_OPTIONS.map((opt) => (
          <OptionRow
            key={opt.id}
            label={opt.label}
            testID={"onboarding-keyboard-" + opt.id}
            selected={props.state.keyboard === opt.id}
            onPress={() => selectKeyboard(opt.id)}
            mode={props.mode}
            checkColor={accent.fill}
          />
        ))}
      </View>
      <Text
        style={{
          fontSize: 13,
          color: SUB_COLOR[props.mode],
          textAlign: "center",
          marginTop: 16,
        }}
      >
        {STRINGS.keyboardNote}
      </Text>
    </React.Fragment>
  );
}
