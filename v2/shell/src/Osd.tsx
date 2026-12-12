// SevynOS v2 — volume/brightness OSD (gap unit 30).
//
// The pill the hardware keys show: label + 16-segment bar
// (macOS-style) + percent, auto-hidden by the overlay after
// ~1.5 s. Generic over kind so the brightness keys (unit 27)
// reuse it unchanged. Rendered by the overlay process (the only
// surface above app windows): its strip is 360px at the right
// edge, so the pill anchors bottom-center OF THE STRIP — true
// screen-center would need the overlay surface resized full-width
// (input-region work), flagged in the unit-30 PR as a follow-up
// rather than faked here. No emoji glyph: the painter font has
// no colour emoji (the tray's lesson), so the label is text.

import * as React from "react";
import { View, Text } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { resolveAccent, typeStyle, type ThemeMode } from "./theme";

export type OsdKind = "volume" | "brightness";

export interface OsdProps {
  kind: OsdKind;
  // 0..100. Volume 0 reads "Muted".
  value: number;
  mode: ThemeMode;
  accent: string | null;
}

const SEGMENTS = 16;

export function Osd(props: OsdProps): React.ReactElement {
  const palette = tokens.color[props.mode];
  const accentFill = resolveAccent(props.accent, props.mode).fill;
  const value = Math.max(0, Math.min(100, Math.round(props.value)));
  const filled = Math.round((value / 100) * SEGMENTS);
  const label = props.kind === "volume" ? "Volume" : "Brightness";
  const valueLabel = props.kind === "volume" && value === 0 ? "Muted" : value + "%";
  return (
    <View
      testID="osd-pill"
      style={{
        position: "absolute",
        left: 30,
        right: 30,
        bottom: 48,
        borderRadius: 16,
        backgroundColor: palette.surface,
        borderWidth: 1,
        borderColor: palette.border,
        padding: 16,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <Text
          style={{
            ...typeStyle("body"),
            color: palette.textPrimary,
            fontWeight: "bold",
          }}
        >
          {label}
        </Text>
        <Text style={{ ...typeStyle("body"), color: palette.textSecondary }}>
          {valueLabel}
        </Text>
      </View>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          marginTop: 12,
        }}
      >
        {Array.from({ length: SEGMENTS }, (_, i) => (
          <View
            key={i}
            style={{
              flex: 1,
              height: 6,
              borderRadius: 3,
              marginRight: i === SEGMENTS - 1 ? 0 : 3,
              backgroundColor: i < filled ? accentFill : palette.border,
            }}
          />
        ))}
      </View>
    </View>
  );
}
