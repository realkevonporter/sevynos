// SevynOS v2 — onboarding Appearance step (OB-9).
//
// SPEC.md §9: Light / Dark cards (Dark default), each a wallpaper
// preview with a mini panel; the choice applies LIVE to the setup
// panel and the final desktop. Accent picker below; the selected
// name is shown under it, the accent updated live.
//
// ACCENT DIVERGENCE (flagged to Kevon in the PR body — do not
// silently substitute): the mockup's six accents are Violet / Blue
// / Teal / Green / Orange / Pink. The OS has six accents too, but
// a DIFFERENT six (tokens.js accent.accents, sevyn.c valid_accent):
// neutral / violet / coral / teal / rose / sky. Blue, Green,
// Orange and Pink do not exist in the OS, so this step offers the
// OS set, violet first (the default, as in the mockup). The
// mockup's Violet and Teal are the OS violet and teal.
//
// Live apply: a tap writes the setting (`sevyn settings set mode
// <dark|light>` / `sevyn settings set accent <name>`) AND patches
// the shared state (appearance / accent). Onboarding derives the
// panel chrome from that state — Shell does not re-render on a
// tick during onboarding (its clock tick lives in StatusTray, a
// child), so the props alone would go stale the moment a choice
// is picked. The stored settings are the same values, so the two
// cannot diverge, and the desktop reads the stored settings when
// setup completes.
//
// The previews are solid colour fields with a mini panel (the host
// has no image primitive inside a card; the same solid-colour
// language as wallpaper-variants.ts). Both preview colours are
// unique in the panel at tol 0 — m-onboarding-check locates the
// cards by them.

import * as React from "react";
import { View, Text, Pressable } from "./host";
import { resolveAccent, tokens, type ThemeMode } from "./theme";
import {
  STRINGS,
  SUB_COLOR,
  SUB_SIZE,
  TITLE_COLOR,
  TITLE_SIZE,
  type StepProps,
} from "./Onboarding";

// The OS accent set, violet first (the default). Names come from
// tokens.js (accent.accents[*].name) via resolveAccent.
const ACCENTS: readonly string[] = ["violet", "coral", "teal", "rose", "sky", "neutral"];

// Wallpaper-preview colours. Dark: deep frost-forest blue; light:
// pale sky. Neither appears anywhere else in the panel at tol 0
// (the pad is #1c2333, the panel tints are blends, the accent
// fills are all far away), so the QEMU check can find each card
// by its preview colour.
const DARK_PREVIEW = "#16324a";
const LIGHT_PREVIEW = "#cfe0f4";
// The mini panel: the setup panel's colour for that mode, solid
// (the dark tint rgba(15,20,34,.68) and the light tint
// rgba(246,248,253,.9), without the alpha).
const DARK_MINI_PANEL = "#0f1422";
const LIGHT_MINI_PANEL = "#f6f8fd";

const PREVIEW_HEIGHT = 120;
const MINI_PANEL_WIDTH = 150;
const MINI_PANEL_HEIGHT = 48;
const MINI_PILL_WIDTH = 56;
const MINI_PILL_HEIGHT = 18;
const CARD_RADIUS = 14;
const CARD_LABEL_SIZE = 15;
// The unselected card ring: the panel edge in dark mode, the row
// divider in light mode (the same two values Onboarding.tsx uses
// for the panel edge / row divider).
const RING_IDLE: Record<ThemeMode, string> = {
  dark: "#ffffff29",
  light: "#00000014",
};
const SWATCH_SIZE = 44;
const SWATCH_INNER_SIZE = 38;
const SWATCH_GAP = 6;
const SWATCH_CHECK_SIZE = 18;

function ModeCard(props: {
  cardMode: ThemeMode;
  /** The live panel mode — the label and the idle ring sit on
   * the current panel, so they follow it, not the card's mode. */
  mode: ThemeMode;
  label: string;
  testID: string;
  selected: boolean;
  ringColor: string;
  accentName: string;
  onPress: () => void;
}): React.ReactElement {
  const preview = props.cardMode === "dark" ? DARK_PREVIEW : LIGHT_PREVIEW;
  const miniPanel = props.cardMode === "dark" ? DARK_MINI_PANEL : LIGHT_MINI_PANEL;
  // The mini panel's pill is the accent AS THAT MODE paints it
  // (the preview shows what the panel looks like in that mode).
  const miniFill = resolveAccent(props.accentName, props.cardMode).fill;
  return (
    <Pressable
      testID={props.testID}
      onPress={props.onPress}
      // width 100% of the flex wrapper, height intrinsic (ring +
      // label) — NOT flex: 1: a flex basis of 0 inside the
      // auto-height row collapses this Pressable to height 0
      // (the children overflow visibly, but the pressable rect
      // stays 0 tall and nothing inside it is tappable).
      style={{ width: "100%", flexDirection: "column", alignItems: "center" }}
    >
      {/* Selection ring: the accent fill when selected, the idle
          ring otherwise — a nested View, the host has no
          borderWidth (the same glass-edge trick as the panel). */}
      <View
        style={{
          width: "100%",
          backgroundColor: props.selected ? props.ringColor : RING_IDLE[props.mode],
          borderRadius: CARD_RADIUS,
          padding: 2,
        }}
      >
        <View
          style={{
            width: "100%",
            height: PREVIEW_HEIGHT,
            backgroundColor: preview,
            borderRadius: CARD_RADIUS - 2,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <View
            style={{
              width: MINI_PANEL_WIDTH,
              height: MINI_PANEL_HEIGHT,
              backgroundColor: miniPanel,
              borderRadius: 8,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <View
              style={{
                width: MINI_PILL_WIDTH,
                height: MINI_PILL_HEIGHT,
                backgroundColor: miniFill,
                borderRadius: MINI_PILL_HEIGHT / 2,
              }}
            />
          </View>
        </View>
      </View>
      <Text
        style={{
          fontSize: CARD_LABEL_SIZE,
          fontWeight: props.selected ? "bold" : "normal",
          color: TITLE_COLOR[props.mode],
          textAlign: "center",
          marginTop: 8,
        }}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

export function AppearanceStep(props: StepProps): React.ReactElement {
  const mode = props.mode;
  const resolvedAccent = resolveAccent(props.accent, mode);
  // resolveAccent().name is the key ("violet") — the display name
  // ("Violet") is the token's name field.
  const accentDisplayName = tokens.accent.accents[resolvedAccent.name].name;
  const selectedMode: ThemeMode = props.state.appearance === "light" ? "light" : "dark";

  const pickMode = (next: ThemeMode): void => {
    // The value is one of the two literals, so no quoting is
    // needed; the write lands before the state does, the same
    // order as the step-flag writes in Onboarding.tsx.
    Sevyn.exec("sevyn settings set mode " + next);
    props.setState({ appearance: next });
  };

  const pickAccent = (name: string): void => {
    // The name is one of the six ACCENTS literals.
    Sevyn.exec("sevyn settings set accent " + name);
    props.setState({ accent: name });
  };

  return (
    <React.Fragment>
      <Text
        style={{
          fontSize: TITLE_SIZE,
          fontWeight: "bold",
          color: TITLE_COLOR[mode],
          textAlign: "center",
        }}
      >
        {STRINGS.appearanceTitle}
      </Text>
      <Text
        style={{
          fontSize: SUB_SIZE,
          color: SUB_COLOR[mode],
          textAlign: "center",
          marginTop: 12,
        }}
      >
        {STRINGS.appearanceBody}
      </Text>
      <View
        style={{
          width: "100%",
          flexDirection: "row",
          marginTop: 24,
        }}
      >
        <View style={{ flex: 1, marginRight: 8 }}>
          <ModeCard
            cardMode="dark"
            mode={mode}
            label={STRINGS.appearanceDark}
            testID="onboarding-appearance-dark"
            selected={selectedMode === "dark"}
            ringColor={resolvedAccent.fill}
            accentName={props.accent ?? "violet"}
            onPress={() => pickMode("dark")}
          />
        </View>
        <View style={{ flex: 1, marginLeft: 8 }}>
          <ModeCard
            cardMode="light"
            mode={mode}
            label={STRINGS.appearanceLight}
            testID="onboarding-appearance-light"
            selected={selectedMode === "light"}
            ringColor={resolvedAccent.fill}
            accentName={props.accent ?? "violet"}
            onPress={() => pickMode("light")}
          />
        </View>
      </View>
      <Text
        style={{
          fontSize: CARD_LABEL_SIZE,
          fontWeight: "bold",
          color: TITLE_COLOR[mode],
          textAlign: "center",
          marginTop: 24,
        }}
      >
        {STRINGS.appearanceAccent}
      </Text>
      <View
        style={{
          flexDirection: "row",
          justifyContent: "center",
          alignItems: "center",
          marginTop: 12,
        }}
      >
        {ACCENTS.map((name) => {
          const resolved = resolveAccent(name, mode);
          const selected = props.state.accent === name;
          return (
            <Pressable
              key={name}
              testID={"onboarding-accent-" + name}
              onPress={() => pickAccent(name)}
              style={{
                width: SWATCH_SIZE,
                height: SWATCH_SIZE,
                borderRadius: SWATCH_SIZE / 2,
                backgroundColor: selected ? TITLE_COLOR[mode] : "transparent",
                justifyContent: "center",
                alignItems: "center",
                marginHorizontal: SWATCH_GAP,
              }}
            >
              <View
                style={{
                  width: SWATCH_INNER_SIZE,
                  height: SWATCH_INNER_SIZE,
                  borderRadius: SWATCH_INNER_SIZE / 2,
                  backgroundColor: resolved.fill,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                {/* ✓ U+2713 is in the font (ReadyStep uses it) —
                    the check marks the selection unambiguously in
                    both modes, including for the near-white
                    neutral swatch whose ring blends in. */}
                {selected ? (
                  <Text
                    style={{
                      fontSize: SWATCH_CHECK_SIZE,
                      fontWeight: "bold",
                      color: resolved.onFill,
                    }}
                  >
                    ✓
                  </Text>
                ) : null}
              </View>
            </Pressable>
          );
        })}
      </View>
      <Text
        style={{
          fontSize: CARD_LABEL_SIZE,
          color: SUB_COLOR[mode],
          textAlign: "center",
          marginTop: 10,
        }}
      >
        {accentDisplayName}
      </Text>
    </React.Fragment>
  );
}
