// SevynOS ARM A1 — phone shell (lock / home / texts / calls core).
//
// Same shared core as the desktop shell: same renderer host
// components, same tokens (via phone-shell-model layout), same theme
// colours. Only the form factor differs — full-screen apps, a home
// grid + dock, no windows/top bar. Telephony is honest: on QEMU/Pi
// there is no modem, so Messages/Phone say so instead of faking a
// sent text or a connected call (createTelephony rejects no-modem).

import * as React from "react";
import { View, Text, Pressable } from "./host";
import { colorsFor, type ThemeMode } from "./theme";
import {
  PHONE_APPS,
  createPhoneShell,
  createTelephony,
  phoneLayout,
} from "./phone-shell-model";

export interface PhoneShellProps {
  width: number;
  height: number;
  mode?: ThemeMode;
}

export function PhoneShell(props: PhoneShellProps): React.ReactElement {
  const mode = props.mode ?? "dark";
  const colors = colorsFor(mode);
  const layout = phoneLayout(props.width, props.height);
  const shellRef = React.useRef(createPhoneShell());
  const telephonyRef = React.useRef(createTelephony(null));
  const [, setTick] = React.useState(0);
  const rerender = () => setTick((t) => t + 1);
  const shell = shellRef.current;

  const statusBar = (
    <View
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width: layout.width,
        height: layout.statusBarHeight,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingLeft: layout.margin,
        paddingRight: layout.margin,
      }}
    >
      <Text style={{ color: colors.textPrimary, fontSize: 15 }}>SevynOS</Text>
      <Text style={{ color: colors.textSecondary, fontSize: 13 }}>
        {telephonyRef.current.hasModem ? "Cellular" : "No modem"}
      </Text>
    </View>
  );

  let body: React.ReactElement;
  if (shell.screen === "lock") {
    body = (
      <Pressable
        onPress={() => {
          shell.unlock();
          rerender();
        }}
        style={{
          position: "absolute",
          left: 0,
          top: layout.statusBarHeight,
          width: layout.width,
          height: layout.height - layout.statusBarHeight,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text style={{ color: colors.textPrimary, fontSize: 56 }}>SevynOS</Text>
        <Text style={{ color: colors.textSecondary, fontSize: layout.bodySize }}>
          Tap to unlock
        </Text>
      </Pressable>
    );
  } else if (shell.screen === "app" && shell.app) {
    const app = PHONE_APPS.find((a) => a.id === shell.app);
    const isTelephony = shell.app === "messages" || shell.app === "phone";
    body = (
      <View
        style={{
          position: "absolute",
          left: 0,
          top: layout.statusBarHeight,
          width: layout.width,
          height: layout.height - layout.statusBarHeight - layout.homeIndicatorHeight,
          paddingLeft: layout.margin,
          paddingRight: layout.margin,
        }}
      >
        <Text style={{ color: colors.textPrimary, fontSize: layout.titleSize }}>
          {app ? app.label : shell.app}
        </Text>
        <Text style={{ color: colors.textSecondary, fontSize: layout.bodySize }}>
          {isTelephony && !telephonyRef.current.hasModem
            ? "No modem on this device — texts and calls need telephony hardware."
            : "Coming with the phone app bundle."}
        </Text>
        <Pressable
          onPress={() => {
            shell.goHome();
            rerender();
          }}
          style={{
            height: layout.touchTarget,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: colors.surface,
            borderRadius: layout.radius,
          }}
        >
          <Text style={{ color: colors.textPrimary, fontSize: layout.bodySize }}>Home</Text>
        </Pressable>
      </View>
    );
  } else {
    body = (
      <View
        style={{
          position: "absolute",
          left: 0,
          top: layout.statusBarHeight,
          width: layout.width,
          height: layout.height - layout.statusBarHeight - layout.homeIndicatorHeight,
          paddingLeft: layout.margin,
          paddingRight: layout.margin,
          flexDirection: "row",
          flexWrap: "wrap",
        }}
      >
        {PHONE_APPS.map((app) => (
          <Pressable
            key={app.id}
            onPress={() => {
              shell.openApp(app.id);
              rerender();
            }}
            style={{
              width: layout.iconSize,
              height: layout.iconSize + 20,
              marginRight: layout.gap,
              marginBottom: layout.gap,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: colors.surface,
              borderRadius: layout.radius,
            }}
          >
            <Text style={{ color: colors.textPrimary, fontSize: 13 }}>{app.label}</Text>
          </Pressable>
        ))}
      </View>
    );
  }

  return (
    <View
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width: layout.width,
        height: layout.height,
        backgroundColor: colors.background,
      }}
    >
      {statusBar}
      {body}
      <View
        style={{
          position: "absolute",
          left: layout.width / 2 - 60,
          top: layout.height - layout.homeIndicatorHeight + 8,
          width: 120,
          height: 5,
          borderRadius: 3,
          backgroundColor: colors.textSecondary,
        }}
      />
    </View>
  );
}
