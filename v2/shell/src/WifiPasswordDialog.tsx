// SevynOS v2 — the WiFi password dialog (the top-bar dropdown's
// prompt for a secured network with no stored password).
//
// Same dialog system as About / Force Quit (alert 360 wide, radius
// 12, light-only; Apple button order — Cancel leading, the default
// trailing). The password is a secure TextInput; Connect is disabled
// until a password is typed (an empty password must never reach the
// CLI — a password-less connect to a secured network used to save
// an OPEN entry for the SSID and trap every later attempt). The
// shell connects via execAsync and shows the CLI's error (first
// line) in the dialog when it fails, so the user can retry.

import * as React from "react";
import { View, Text, TextInput, Pressable } from "./host";
import { tokens } from "../../rn/renderer/tokens";

export interface WifiPasswordDialogProps {
  ssid: string;
  connecting: boolean;
  message: string;
  onConnect(password: string): void;
  onClose(): void;
}

export function WifiPasswordDialog(props: WifiPasswordDialogProps): React.ReactElement {
  const [password, setPassword] = React.useState("");
  const canConnect = password.length > 0 && !props.connecting;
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
        <Text style={{ fontSize: 16, fontWeight: "bold", color: "#111827" }}>
          Join {props.ssid}
        </Text>
        <Text style={{ fontSize: 14, color: "#374151", marginTop: 8 }}>
          Enter the password for this network.
        </Text>
        <TextInput
          value={password}
          onChangeText={setPassword}
          placeholder="Password"
          secureTextEntry={true}
          autoFocus
          style={{
            height: 36,
            backgroundColor: "#f3f4f6",
            borderRadius: 8,
            paddingLeft: 12,
            paddingRight: 12,
            marginTop: 12,
            fontSize: 15,
            color: "#111827",
          }}
        />
        {props.message ? (
          <Text style={{ fontSize: 14, color: "#b91c1c", marginTop: 8 }}>
            {props.message}
          </Text>
        ) : null}
        <View
          style={{
            flexDirection: "row",
            justifyContent: "flex-end",
            marginTop: 16,
          }}
        >
          <Pressable
            onPress={props.onClose}
            style={{
              height: 36,
              paddingLeft: 16,
              paddingRight: 16,
              borderRadius: 8,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ fontSize: 15, color: "#111827" }}>Cancel</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              if (canConnect) props.onConnect(password);
            }}
            style={{
              height: 36,
              paddingLeft: 16,
              paddingRight: 16,
              borderRadius: 8,
              backgroundColor: canConnect ? "#111827" : "#9ca3af",
              justifyContent: "center",
              alignItems: "center",
              marginLeft: 8,
            }}
          >
            <Text style={{ fontSize: 15, fontWeight: "bold", color: "#ffffff" }}>
              {props.connecting ? "Connecting…" : "Connect"}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
