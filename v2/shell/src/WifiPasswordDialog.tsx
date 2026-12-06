// SevynOS v2 — the WiFi password dialog (the top-bar dropdown's
// prompt for a secured network with no stored password).
//
// The dialog shell is the shared P2 Dialog.tsx (alert 360 wide,
// radius 12; Apple button order — Cancel leading, Connect
// trailing as the default). The panel follows the shell's mode
// (the P2 dark-mode proof). The password is a secure TextInput;
// Connect is disabled until a password is typed (an empty
// password must never reach the CLI — a password-less connect to
// a secured network used to save an OPEN entry for the SSID and
// trap every later attempt). The shell connects via execAsync and
// shows the CLI's error (first line) in the dialog when it fails,
// so the user can retry.

import * as React from "react";
import { View, Text, TextInput } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { typeStyle, type ThemeMode } from "./theme";
import { DialogShell, DialogTitle, DialogMessage, DialogButtons } from "./Dialog";

export interface WifiPasswordDialogProps {
  mode: ThemeMode;
  accent: string;
  ssid: string;
  connecting: boolean;
  message: string;
  onConnect(password: string): void;
  onClose(): void;
}

export function WifiPasswordDialog(props: WifiPasswordDialogProps): React.ReactElement {
  const { mode } = props;
  const palette = tokens.color[mode];
  const [password, setPassword] = React.useState("");
  const canConnect = password.length > 0 && !props.connecting;
  return (
    <DialogShell mode={mode}>
      <DialogTitle mode={mode}>Join {props.ssid}</DialogTitle>
      <View style={{ marginTop: 8 }}>
        <DialogMessage mode={mode}>Enter the password for this network.</DialogMessage>
      </View>
      <TextInput
        value={password}
        onChangeText={setPassword}
        placeholder="Password"
        secureTextEntry={true}
        autoFocus
        style={{
          height: 36,
          backgroundColor: palette.sunken,
          borderRadius: tokens.radii.input,
          paddingLeft: 12,
          paddingRight: 12,
          marginTop: 12,
          ...typeStyle("body"),
          color: palette.textPrimary,
        }}
      />
      {props.message ? (
        <Text
          style={{
            ...typeStyle("body"),
            color: tokens.color.danger[mode === "light" ? "textLight" : "textDark"],
            marginTop: 8,
          }}
        >
          {props.message}
        </Text>
      ) : null}
      <DialogButtons
        mode={mode}
        accent={props.accent}
        buttons={[
          {
            label: "Cancel",
            onPress: props.onClose,
            kind: "cancel",
          },
          {
            label: props.connecting ? "Connecting…" : "Connect",
            onPress: () => {
              if (canConnect) props.onConnect(password);
            },
            kind: "default",
            disabled: !canConnect,
          },
        ]}
      />
    </DialogShell>
  );
}
