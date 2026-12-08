// SevynOS v2 — P2 facelift foundation: the shared dialog shell.
//
// One dialog system for every shell popup (About, Force Quit, the
// WiFi password prompt, and whatever follows): the manifest's
// alert — 360 wide, radius 12, Apple button order (Cancel leading
// / default trailing), dialogTitle / dialogMessage type. The panel
// is mode-aware (the shell's dark-mode proof: Shell passes its
// mode down, so the dialog flips with the rest of the shell when
// the mode changes in Settings → Appearance or the Control
// Center). The scrim stays #00000066 in both modes.
//
// Button kinds: "default" is the accent fill (accent is signal —
// the default action is the signal); "cancel" is the neutral
// hover fill; "destructive" is the danger fill. A disabled button
// keeps its fill and drops to opacity 0.5 (theme.stateStyle).
// Callers pass the buttons in display order — Cancel first —
// and the row right-aligns the group, the macOS alert shape.

import * as React from "react";
import { View, Text, Pressable } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { resolveAccent, stateStyle, typeStyle, type ThemeMode } from "./theme";

export interface DialogShellProps {
  mode: ThemeMode;
  children: React.ReactNode;
  /**
   * A real toplevel window (the dialog client, `sevyn dialog`):
   * no scrim — the compositor's frame is the chrome, and the
   * caller centers the panel. False (the default) is the overlay
   * scrim + centred panel the shell's in-surface popups use.
   */
  bare?: boolean;
}

/** The overlay scrim + centred alert panel (or the bare panel, when `bare`). */
export function DialogShell(props: DialogShellProps): React.ReactElement {
  const palette = tokens.color[props.mode];
  const panel = (
    <View
      style={{
        width: tokens.dialog.alertWidth,
        borderRadius: tokens.dialog.alertRadius,
        backgroundColor: palette.elevated,
        padding: tokens.dialog.alertPadding,
      }}
    >
      {props.children}
    </View>
  );
  if (props.bare) return panel;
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
      {panel}
    </View>
  );
}

export interface DialogTitleProps {
  mode: ThemeMode;
  children: React.ReactNode;
  centered?: boolean;
}

/** The dialog title (type.dialogTitle: 13 bold). */
export function DialogTitle(props: DialogTitleProps): React.ReactElement {
  const palette = tokens.color[props.mode];
  return (
    <Text
      style={{
        ...typeStyle("dialogTitle"),
        color: palette.textPrimary,
        textAlign: props.centered ? "center" : "left",
      }}
    >
      {props.children}
    </Text>
  );
}

export interface DialogMessageProps {
  mode: ThemeMode;
  children: React.ReactNode;
  centered?: boolean;
}

/** The dialog message (type.dialogMessage: 13 regular). */
export function DialogMessage(props: DialogMessageProps): React.ReactElement {
  const palette = tokens.color[props.mode];
  return (
    <Text
      style={{
        ...typeStyle("dialogMessage"),
        color: palette.textSecondary,
        textAlign: props.centered ? "center" : "left",
      }}
    >
      {props.children}
    </Text>
  );
}

export type DialogButtonKind = "default" | "cancel" | "destructive";

export interface DialogButtonSpec {
  label: string;
  testID?: string;
  onPress(): void;
  kind?: DialogButtonKind;
  disabled?: boolean;
}

export interface DialogButtonsProps {
  mode: ThemeMode;
  /** The user's accent name — the default button takes its fill. */
  accent: string;
  /** In display order: Cancel first, the default last. */
  buttons: DialogButtonSpec[];
}

/** One dialog button (36 high, min-width 96, radius 6). */
export function DialogButton(
  props: DialogButtonSpec & { mode: ThemeMode; accent: string },
): React.ReactElement {
  const palette = tokens.color[props.mode];
  const kind = props.kind ?? "default";
  const accent = resolveAccent(props.accent, props.mode);
  const fill =
    kind === "default"
      ? accent.fill
      : kind === "destructive"
        ? tokens.color.danger[props.mode]
        : palette.hover;
  const labelColor = kind === "cancel" ? palette.textPrimary : accent.onFill;
  // The destructive label is white in both modes (the danger fill
  // is a saturated red either way); the default label is the
  // accent's onFill. Cancel labels are the primary text.
  const textColor = kind === "destructive" ? "#ffffff" : labelColor;
  return (
    <Pressable
      testID={props.testID}
      onPress={() => {
        if (!props.disabled) props.onPress();
      }}
      style={{
        minWidth: tokens.dialog.buttonMinWidth,
        height: tokens.dialog.buttonHeight,
        borderRadius: tokens.dialog.buttonRadius,
        backgroundColor: fill,
        justifyContent: "center",
        alignItems: "center",
        paddingLeft: tokens.spacing.controlGap,
        paddingRight: tokens.spacing.controlGap,
        ...(props.disabled ? stateStyle(props.mode, "disabled") : null),
      }}
    >
      <Text
        style={{
          ...typeStyle("body"),
          color: textColor,
          textAlign: "center",
        }}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

/**
 * The button row: Cancel leading / default trailing, right-
 * aligned as a group (the macOS alert shape), 12px between
 * buttons, 16px below the content.
 */
export function DialogButtons(props: DialogButtonsProps): React.ReactElement {
  return (
    <View
      style={{
        flexDirection: "row",
        justifyContent: "flex-end",
        // 16px below the content (on the 4pt scale).
        marginTop: 16,
      }}
    >
      {props.buttons.map((b, i) => (
        <View key={b.label} style={{ marginLeft: i === 0 ? 0 : tokens.dialog.buttonGap }}>
          <DialogButton mode={props.mode} accent={props.accent} {...b} />
        </View>
      ))}
    </View>
  );
}
