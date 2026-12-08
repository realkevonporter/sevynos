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
// The dialog shell is the shared P2 Dialog.tsx (alert 360 wide,
// radius 12; Apple button order — Cancel leading). The panel
// follows the shell's mode (the P2 dark-mode proof).

import * as React from "react";
import { View, Text, Pressable, ScrollView } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { typeStyle, type ThemeMode } from "./theme";
import { DialogShell, DialogTitle, DialogMessage, DialogButtons } from "./Dialog";

export interface ForceQuitApp {
  id: string;
  name: string;
}

export interface ForceQuitDialogProps {
  mode: ThemeMode;
  accent: string;
  apps: ForceQuitApp[];
  onQuit(appId: string): void;
  onClose(): void;
  /**
   * A real toplevel window (the dialog client): no scrim — see
   * DialogShell's `bare`.
   */
  bare?: boolean;
}

export function ForceQuitDialog(props: ForceQuitDialogProps): React.ReactElement {
  const { mode } = props;
  const palette = tokens.color[mode];
  return (
    <DialogShell mode={mode} bare={props.bare}>
      <DialogTitle mode={mode}>Force Quit</DialogTitle>
      {props.apps.length === 0 ? (
        <View style={{ marginTop: 8 }}>
          <DialogMessage mode={mode}>No apps are running.</DialogMessage>
        </View>
      ) : (
        <React.Fragment>
          <View style={{ marginTop: 8 }}>
            <DialogMessage mode={mode}>Choose an app to force quit.</DialogMessage>
          </View>
          {/* The window is a fixed height: a long running list
              scrolls instead of pushing Cancel off the panel. */}
          <ScrollView style={{ maxHeight: 320 }}>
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
                <Text style={{ ...typeStyle("body"), color: palette.textPrimary }}>
                  {app.name}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
        </React.Fragment>
      )}
      <DialogButtons
        mode={mode}
        accent={props.accent}
        buttons={[
          {
            label: "Cancel",
            testID: "force-quit-cancel",
            onPress: props.onClose,
            kind: "cancel",
          },
        ]}
      />
    </DialogShell>
  );
}
