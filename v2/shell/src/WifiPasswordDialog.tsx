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
// shows the CLI's final error line in the dialog when it fails,
// so the user can retry.
//
// Enterprise (802.1X) variant: a username field above the
// password and a PEAP/TTLS method toggle (PEAP default — the
// common school/work setup). Connect needs both fields. The
// certificate note is honest about the default: without a CA
// certificate (set in Wi-Fi Settings) the server certificate is
// not verified.

import * as React from "react";
import { View, Text, TextInput, Pressable } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { resolveAccent, typeStyle, type ThemeMode } from "./theme";
import { DialogShell, DialogTitle, DialogMessage, DialogButtons } from "./Dialog";

export interface WifiPasswordDialogProps {
  mode: ThemeMode;
  accent: string;
  ssid: string;
  connecting: boolean;
  message: string;
  enterprise?: boolean;
  onConnect(password: string, identity?: string, eap?: "peap" | "ttls"): void;
  onClose(): void;
}

export function WifiPasswordDialog(props: WifiPasswordDialogProps): React.ReactElement {
  const { mode } = props;
  const palette = tokens.color[mode];
  const accent = resolveAccent(props.accent, mode);
  const [username, setUsername] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [eap, setEap] = React.useState<"peap" | "ttls">("peap");
  const canConnect =
    password.length > 0 &&
    (!props.enterprise || username.trim().length > 0) &&
    !props.connecting;
  const fieldStyle = {
    height: 36,
    backgroundColor: palette.sunken,
    borderRadius: tokens.radii.input,
    paddingLeft: 12,
    paddingRight: 12,
    marginTop: 12,
    ...typeStyle("body"),
    color: palette.textPrimary,
  };
  return (
    <DialogShell mode={mode}>
      <DialogTitle mode={mode}>Join {props.ssid}</DialogTitle>
      <View style={{ marginTop: 8 }}>
        <DialogMessage mode={mode}>
          {props.enterprise
            ? "Enter your username and password for this network."
            : "Enter the password for this network."}
        </DialogMessage>
      </View>
      {props.enterprise ? (
        <TextInput
          value={username}
          onChangeText={setUsername}
          placeholder="Username"
          autoFocus
          style={fieldStyle}
        />
      ) : null}
      <TextInput
        value={password}
        onChangeText={setPassword}
        placeholder="Password"
        secureTextEntry={true}
        autoFocus={!props.enterprise}
        style={fieldStyle}
      />
      {props.enterprise ? (
        <React.Fragment>
          <View style={{ flexDirection: "row", marginTop: 12 }}>
            {(["peap", "ttls"] as const).map((method) => (
              <Pressable
                key={method}
                testID={"wifi-eap-" + method}
                onPress={() => setEap(method)}
                style={{
                  flex: 1,
                  height: 32,
                  borderRadius: tokens.radii.input,
                  backgroundColor: eap === method ? accent.fill : palette.sunken,
                  justifyContent: "center",
                  alignItems: "center",
                  marginRight: method === "peap" ? 8 : 0,
                }}
              >
                <Text
                  style={{
                    ...typeStyle("body"),
                    fontWeight: eap === method ? "bold" : "normal",
                    color: eap === method ? accent.onFill : palette.textPrimary,
                  }}
                >
                  {method.toUpperCase()}
                </Text>
              </Pressable>
            ))}
          </View>
          <Text
            style={{
              ...typeStyle("body"),
              color: palette.textSecondary,
              marginTop: 8,
            }}
          >
            The server certificate isn't verified unless a CA certificate is set in Wi-Fi
            Settings.
          </Text>
        </React.Fragment>
      ) : null}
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
              if (!canConnect) return;
              if (props.enterprise) props.onConnect(password, username.trim(), eap);
              else props.onConnect(password);
            },
            kind: "default",
            disabled: !canConnect,
          },
        ]}
      />
    </DialogShell>
  );
}
