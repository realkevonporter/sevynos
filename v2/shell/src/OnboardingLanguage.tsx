// SevynOS v2 — onboarding step 2: Language (OB-2).
//
// SPEC §2: title "Language", sub "Choose the language SevynOS
// will use." Four English options (United States default-checked,
// United Kingdom, Canada, Australia); Español, Français, Deutsch
// and Japanese dimmed with a "Coming soon" meta — English-only v1,
// i18n-ready (D3). The choice persists at once through the
// `language` key (BCP-47 validator in sevyn.c accepts all four),
// and the shared state write is what Ready reads — the frame's
// displayLanguage helper already renders the value, so no Ready
// change is needed here.
//
// The rows are plain Views + Pressables in the frame's panel
// tokens (32px title, 15.5px sub, 44px footer Continue from the
// machine). The radio is two nested Views — the host has no
// borderWidth, so the unselected ring is a grey disc with a
// panel-coloured centre (PANEL_BG mirrors Onboarding.tsx).
// The Coming-soon rows are not Pressables: they cannot be tapped.

import * as React from "react";
import { View, Text, Pressable } from "./host";
import { resolveAccent, type ThemeMode } from "./theme";
import type { StepProps } from "./Onboarding";

// Strings are keyed (scope D3: English v1, i18n-ready) — no
// hardcoded literals scattered through the layout.
const STRINGS = {
  languageTitle: "Language",
  languageBody: "Choose the language SevynOS will use.",
  languageComingSoon: "Coming soon",
};

// Panel tokens, mirroring Onboarding.tsx (the radio's unselected
// centre must be the panel colour to read as a ring).
const PANEL_BG: Record<ThemeMode, string> = {
  dark: "rgba(15,20,34,0.68)",
  light: "rgba(246,248,253,0.9)",
};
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
const RADIO_OFF: Record<ThemeMode, string> = {
  dark: "#6b7280",
  light: "#9ca3af",
};

const TITLE_SIZE = 32;
const SUB_SIZE = 15.5;
const ROW_HEIGHT = 52;
const RADIO_OUTER = 20;
const RADIO_INNER = 10;

export const LANGUAGE_OPTIONS: readonly { value: string; label: string }[] = [
  { value: "en-US", label: "English - United States" },
  { value: "en-GB", label: "English - United Kingdom" },
  { value: "en-CA", label: "English - Canada" },
  { value: "en-AU", label: "English - Australia" },
];

// Dim rows (SPEC §2): present but not selectable in v1.
export const LANGUAGE_COMING_SOON: readonly string[] = [
  "Español",
  "Français",
  "Deutsch",
  "Japanese",
];

function isLanguageOption(value: string): boolean {
  return LANGUAGE_OPTIONS.some((o) => o.value === value);
}

// One `sevyn settings set` field, mirroring Onboarding.tsx's
// goTo: the choice lands on disk before the screen advances, so a
// torn write re-opens onboarding with the choice already stored.
function writeLanguage(value: string): void {
  Sevyn.exec("sevyn settings set language " + value);
}

export function LanguageStep(props: StepProps): React.ReactElement {
  const accent = resolveAccent(props.accent, props.mode);
  const [selected, setSelected] = React.useState<string>(() =>
    isLanguageOption(props.state.language) ? props.state.language : "en-US",
  );

  const choose = (value: string): void => {
    setSelected(value);
    props.setState({ language: value });
    writeLanguage(value);
  };

  const radio = (value: string): React.ReactElement => {
    const isSelected = value === selected;
    return (
      <View
        style={{
          width: RADIO_OUTER,
          height: RADIO_OUTER,
          borderRadius: RADIO_OUTER / 2,
          backgroundColor: isSelected ? accent.fill : RADIO_OFF[props.mode],
          justifyContent: "center",
          alignItems: "center",
          marginRight: 12,
        }}
      >
        <View
          style={{
            width: RADIO_INNER,
            height: RADIO_INNER,
            borderRadius: RADIO_INNER / 2,
            backgroundColor: isSelected ? "#ffffff" : PANEL_BG[props.mode],
          }}
        />
      </View>
    );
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
        {STRINGS.languageTitle}
      </Text>
      <Text
        style={{
          fontSize: SUB_SIZE,
          color: SUB_COLOR[props.mode],
          textAlign: "center",
          marginTop: 12,
        }}
      >
        {STRINGS.languageBody}
      </Text>
      <View style={{ width: "100%", marginTop: 20 }}>
        {LANGUAGE_OPTIONS.map((option, i) => (
          <React.Fragment key={option.value}>
            {i > 0 ? (
              <View style={{ height: 1, backgroundColor: ROW_DIVIDER[props.mode] }} />
            ) : null}
            <Pressable
              testID={`onboarding-language-${option.value}`}
              onPress={() => choose(option.value)}
              style={{
                width: "100%",
                height: ROW_HEIGHT,
                flexDirection: "row",
                alignItems: "center",
              }}
            >
              {radio(option.value)}
              <Text
                style={{
                  fontSize: 15,
                  fontWeight: option.value === selected ? "bold" : "normal",
                  color: TITLE_COLOR[props.mode],
                }}
              >
                {option.label}
              </Text>
            </Pressable>
          </React.Fragment>
        ))}
        {LANGUAGE_COMING_SOON.map((label) => (
          <React.Fragment key={label}>
            <View style={{ height: 1, backgroundColor: ROW_DIVIDER[props.mode] }} />
            <View
              style={{
                width: "100%",
                height: ROW_HEIGHT,
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <Text style={{ fontSize: 15, color: SUB_COLOR[props.mode] }}>{label}</Text>
              <Text style={{ fontSize: 13, color: SUB_COLOR[props.mode] }}>
                {STRINGS.languageComingSoon}
              </Text>
            </View>
          </React.Fragment>
        ))}
      </View>
    </React.Fragment>
  );
}
