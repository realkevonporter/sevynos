// SevynOS v2 M5 — Force Quit (the system-menu Force Quit…
// dialog, M5-ABOUT-DECISION.md).
//
// macOS lists the running apps; picking one force-quits it.
// Here a row IS the action: tapping an app runs `sevyn app
// close <id>` (the existing app-management verb) and closes the
// dialog. Cancel dismisses without quitting. The list comes
// from the shell (its running set), so an app that stops while
// the dialog is open simply disappears on the next render.
//
// Same dialog system as About (alert 360 wide, radius 12,
// light-only like the .sevyn install confirm; Apple button
// order — Cancel leading).

import * as React from "react";
import { View, Text, Pressable } from "./host";
import { tokens } from "../../rn/renderer/tokens";

export interface ForceQuitApp {
  id: string;
  name: string;
}

export interface ForceQuitDialogProps {
  apps: ForceQuitApp[];
  onQuit(appId: string): void;
  onClose(): void;
}

export function ForceQuitDialog(props: ForceQuitDialogProps): React.ReactElement {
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
          Force Quit
        </Text>
        {props.apps.length === 0 ? (
          <Text style={{ fontSize: 14, color: "#374151", marginTop: 8 }}>
            No apps are running.
          </Text>
        ) : (
          <React.Fragment>
            <Text style={{ fontSize: 14, color: "#374151", marginTop: 8 }}>
              Choose an app to force quit.
            </Text>
            {props.apps.map((app) => (
              <Pressable
                key={app.id}
                testID={"force-quit-" + app.id}
                onPress={() => props.onQuit(app.id)}
                style={{
                  height: 36,
                  justifyContent: "center",
                  marginTop: 4,
                }}
              >
                <Text style={{ fontSize: 15, color: "#111827" }}>{app.name}</Text>
              </Pressable>
            ))}
          </React.Fragment>
        )}
        <View style={{ flexDirection: "row", marginTop: 16 }}>
          <Pressable
            testID="force-quit-cancel"
            onPress={props.onClose}
            style={{
              width: tokens.dialog.buttonMinWidth,
              height: tokens.dialog.buttonHeight,
              borderRadius: tokens.dialog.buttonRadius,
              backgroundColor: "#e5e7eb",
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ fontSize: 15, color: "#111827", textAlign: "center" }}>
              Cancel
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
