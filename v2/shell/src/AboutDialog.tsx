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
// The dialog system is the manifest's alert (360 wide, radius
// 12, Apple button order — here More Info… leading, Done
// trailing as the default). The shell's existing dialogs (the
// .sevyn install confirm) are light-only, and this one follows
// that precedent; a dark dialog is a follow-up, not M5.
// "More Info..." opens Settings (the fuller System Settings >
// About view does not exist yet — a follow-up, not a blocker).

import * as React from "react";
import { View, Text, Pressable } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import type { AboutInfo } from "./about";

export interface AboutDialogProps {
  info: AboutInfo;
  onClose(): void;
  onMoreInfo(): void;
}

// One row: label above value (stacked — the processor string is
// long, and a right-aligned value would wrap inside 360px).
function AboutRow(props: { label: string; value: string }): React.ReactElement {
  return (
    <View style={{ marginTop: 10 }}>
      <Text style={{ fontSize: 13, color: "#6b7280" }}>{props.label}</Text>
      <Text style={{ fontSize: 14, color: "#111827", marginTop: 2 }}>{props.value}</Text>
    </View>
  );
}

export function AboutDialog(props: AboutDialogProps): React.ReactElement {
  const { info } = props;
  return (
    <View
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        backgroundColor: "#00000066",
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <View
        style={{
          width: tokens.dialog.alertWidth,
          borderRadius: tokens.dialog.alertRadius,
          backgroundColor: "#ffffff",
          padding: tokens.dialog.alertPadding,
        }}
      >
        {/* Device image: a drawn laptop (screen + base) — no staged
            asset exists for the device, and the dialog must not
            depend on one. */}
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
        <Text
          style={{
            fontSize: 16,
            fontWeight: "bold",
            color: "#111827",
            textAlign: "center",
            marginTop: 12,
          }}
        >
          {info.deviceName}
        </Text>
        {info.deviceDescription !== null ? (
          <Text
            style={{ fontSize: 14, color: "#374151", textAlign: "center", marginTop: 4 }}
          >
            {info.deviceDescription}
          </Text>
        ) : null}
        <AboutRow label="Processor" value={info.processor} />
        <AboutRow label="Graphics" value={info.graphics} />
        <AboutRow label="Memory" value={info.memory} />
        <AboutRow label="Startup disk" value={info.startupDisk} />
        <AboutRow label="Serial number" value={info.serial} />
        <AboutRow label="SevynOS" value={info.osVersion} />
        <View style={{ flexDirection: "row", marginTop: 16 }}>
          <Pressable
            testID="about-more-info"
            onPress={props.onMoreInfo}
            style={{
              // Wider than buttonMinWidth: "More Info…" at 15px
              // does not fit in 96px.
              width: 120,
              height: tokens.dialog.buttonHeight,
              borderRadius: tokens.dialog.buttonRadius,
              backgroundColor: "#e5e7eb",
              justifyContent: "center",
              alignItems: "center",
              marginRight: tokens.dialog.buttonGap,
            }}
          >
            <Text style={{ fontSize: 15, color: "#111827", textAlign: "center" }}>
              More Info…
            </Text>
          </Pressable>
          <Pressable
            testID="about-done"
            onPress={props.onClose}
            style={{
              width: tokens.dialog.buttonMinWidth,
              height: tokens.dialog.buttonHeight,
              borderRadius: tokens.dialog.buttonRadius,
              backgroundColor: "#5B5BD6",
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ fontSize: 15, color: "#ffffff", textAlign: "center" }}>
              Done
            </Text>
          </Pressable>
        </View>
        <Text
          style={{
            fontSize: 12,
            color: "#9ca3af",
            textAlign: "center",
            marginTop: 12,
          }}
        >
          © 2026 SevynOS. All rights reserved.
        </Text>
      </View>
    </View>
  );
}
