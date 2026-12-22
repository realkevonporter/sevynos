// SevynOS v2 shell — shared vector icons (@expo/vector-icons).
//
// Kevon, 2026-12-22: "Use the expo vector icons for all our
// SevynOS icons (WiFi, battery, volume, godmode, search,
// notification, etc... use them for all apps, shell etc)".
// This is the shell's one wrapper: Ionicons by default
// (VectorIcon), MaterialCommunityIcons where Ionicons has no
// glyph for the job (VectorIconMCI — e.g. the god-mode crown).
// App icon tiles / monogram fallbacks are NOT vector icons and
// stay staged PNGs (icons.ts); this module is for system UI
// glyphs only.
//
// The build aliases @expo/vector-icons + the react-native
// adapter + expo-font (build-shell.mjs) and stages
// Ionicons.ttf / MaterialCommunityIcons.ttf into the shell
// assets; the ambient types live in vector-icons.d.ts because
// the shell package has no node_modules of its own.
//
// Colour rule (the old tray-symbol rule, now a prop): callers
// pass the mode's primary text colour — dark glyph on the light
// bar/panel, white glyph on dark — or a fixed colour where the
// surface is fixed (white on the amber GOD pill / accent disc).

import * as React from "react";
import Ionicons from "@expo/vector-icons/Ionicons";
import MaterialCommunityIcons from "@expo/vector-icons/MaterialCommunityIcons";

export interface VectorIconProps {
  /** Ionicons glyph name, e.g. "wifi", "search", "moon". */
  name: string;
  size?: number;
  color?: string;
  style?: unknown;
  testID?: string;
}

/** One Ionicons glyph. Defaults: 20px, inherited/default colour. */
export function VectorIcon(props: VectorIconProps): React.ReactElement {
  return (
    <Ionicons
      name={props.name}
      size={props.size ?? 20}
      color={props.color}
      style={props.style}
      testID={props.testID}
    />
  );
}

/** One MaterialCommunityIcons glyph (e.g. name="crown"). */
export function VectorIconMCI(props: VectorIconProps): React.ReactElement {
  return (
    <MaterialCommunityIcons
      name={props.name}
      size={props.size ?? 20}
      color={props.color}
      style={props.style}
      testID={props.testID}
    />
  );
}

/**
 * The Ionicons battery glyph for a charge level. Ionicons has
 * no "battery-low" (verified against the package glyphmap), so
 * the tiers are full / half / dead, with the charging glyph
 * whenever the battery is on charge and the dead-outline for
 * an unknown level (no battery reported — never a fake fill).
 */
export function batteryIconName(percent: number | null, charging?: boolean): string {
  if (charging) return "battery-charging";
  if (percent === null || !Number.isFinite(percent)) return "battery-dead-outline";
  if (percent >= 66) return "battery-full";
  if (percent >= 20) return "battery-half";
  return "battery-dead";
}

/**
 * The Ionicons volume glyph for a 0..100 level: mute at zero,
 * then low / medium / high. An unknown level reads volume-off
 * (no level reported), never a guessed loudness.
 */
export function volumeIconName(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "volume-off";
  if (value <= 0) return "volume-mute";
  if (value <= 33) return "volume-low";
  if (value <= 66) return "volume-medium";
  return "volume-high";
}
