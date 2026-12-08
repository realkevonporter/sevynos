// SevynOS v2 M5 — About This SevynOS (the system-menu About
// popup, M5-ABOUT-DECISION.md).
//
// The macOS "About This Mac" shape: a device image, the device
// name + description, then Processor / Graphics / Memory /
// Startup disk / Serial number / OS version, a "More Info..."
// button, and a copyright line. Every value comes from the
// machine (see about.ts) — the dialog only renders what it is
// given; it reads nothing itself.
//
// The dialog shell is the shared P2 Dialog.tsx (alert 360 wide,
// radius 12, Apple button order — here More Info… leading, Done
// trailing as the default). The panel follows the shell's mode
// (the P2 dark-mode proof); the drawn laptop pictogram keeps its
// fixed colours in both modes.

import * as React from "react";
import { View, Text } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { typeStyle, type ThemeMode } from "./theme";
import { DialogShell, DialogTitle, DialogMessage, DialogButtons } from "./Dialog";
import type { AboutInfo } from "./about";

export interface AboutDialogProps {
  mode: ThemeMode;
  accent: string;
  info: AboutInfo;
  onClose(): void;
  onMoreInfo(): void;
  /**
   * A real toplevel window (the dialog client): no scrim — see
   * DialogShell's `bare`.
   */
  bare?: boolean;
}

// One row: label above value (stacked — the processor string is
// long, and a right-aligned value would wrap inside 360px).
function AboutRow(props: {
  mode: ThemeMode;
  label: string;
  value: string;
}): React.ReactElement {
  const palette = tokens.color[props.mode];
  return (
    <View style={{ marginTop: 8 }}>
      <Text style={{ ...typeStyle("body"), color: palette.textSecondary }}>
        {props.label}
      </Text>
      <Text style={{ ...typeStyle("body"), color: palette.textPrimary, marginTop: 4 }}>
        {props.value}
      </Text>
    </View>
  );
}

export function AboutDialog(props: AboutDialogProps): React.ReactElement {
  const { info, mode } = props;
  const palette = tokens.color[mode];
  return (
    <DialogShell mode={mode} bare={props.bare}>
      {/* Device image: a drawn laptop (screen + base) — no staged
          asset exists for the device, and the dialog must not
          depend on one. Fixed colours in both modes. */}
      <View style={{ alignItems: "center" }}>
        <View
          style={{
            width: 56,
            height: 36,
            borderRadius: 6,
            backgroundColor: "#111827",
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <View
            style={{
              width: 48,
              height: 28,
              borderRadius: 2,
              backgroundColor: "#374151",
            }}
          />
        </View>
        <View
          style={{
            width: 64,
            height: 5,
            borderRadius: 2,
            backgroundColor: "#111827",
            marginTop: 2,
          }}
        />
      </View>
      <View style={{ marginTop: 12 }}>
        <DialogTitle mode={mode} centered>
          {info.deviceName}
        </DialogTitle>
      </View>
      {info.deviceDescription !== null ? (
        <View style={{ marginTop: 4 }}>
          <DialogMessage mode={mode} centered>
            {info.deviceDescription}
          </DialogMessage>
        </View>
      ) : null}
      <AboutRow mode={mode} label="Processor" value={info.processor} />
      <AboutRow mode={mode} label="Graphics" value={info.graphics} />
      <AboutRow mode={mode} label="Memory" value={info.memory} />
      <AboutRow mode={mode} label="Startup disk" value={info.startupDisk} />
      <AboutRow mode={mode} label="Serial number" value={info.serial} />
      <AboutRow mode={mode} label="SevynOS" value={info.osVersion} />
      <DialogButtons
        mode={mode}
        accent={props.accent}
        buttons={[
          {
            label: "More Info…",
            testID: "about-more-info",
            onPress: props.onMoreInfo,
            kind: "cancel",
          },
          {
            label: "Done",
            testID: "about-done",
            onPress: props.onClose,
            kind: "default",
          },
        ]}
      />
      <Text
        style={{
          ...typeStyle("callout"),
          color: palette.textMuted,
          textAlign: "center",
          marginTop: 12,
        }}
      >
        © 2026 SevynOS. All rights reserved.
      </Text>
    </DialogShell>
  );
}
