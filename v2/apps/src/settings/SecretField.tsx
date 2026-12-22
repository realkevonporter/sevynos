// SevynOS Settings (Fabric) — the secret field.
//
// Every API-key / password field in Settings is this component
// (Kevon, 2026-12-11: "All those api/password field should have an
// option to see plain text"): masked by default, an eye toggle at
// the trailing edge shows/hides the plain text, and the shown
// state is per-field — one field's eye never reveals another.
// Leaving the pane re-masks: the pane switch unmounts the field,
// callers key it by pane, and `resetKey` forces the mask back on
// whenever it changes. No secret is ever rendered plain by
// default, and the value is never logged here or by callers.
//
// Geometry/colour follow the approved mockup
// (sevynos-settings-rn-mockup): .secret is a field-filled box,
// radius 10, padding 2px 4px 2px 12px, the input 36px mono 13px,
// the eye a 38x38 target whose glyph turns accent while shown.
// The eye is the Ionicons eye-outline / eye-off-outline vector
// glyph; while shown it turns accent (the mockup's eye-off).

import * as React from "react";
import { Pressable, TextInput, View } from "react-native";
import { VectorIcon } from "./vector-icon";

/** The slice of the Settings palette a secret field paints with. */
export interface SecretFieldPalette {
  field: string;
  fieldBorder: string;
  text: string;
  text2: string;
  text3: string;
}

export interface SecretFieldProps {
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
  /** Names the field for the eye's label: "Show <label>". */
  label: string;
  palette: SecretFieldPalette;
  accent: string;
  /** Changing this re-masks the field (callers pass the pane id). */
  resetKey?: string;
  /** Mockup .secret-wide: cap at 380px (passcode fields). */
  wide?: boolean;
  marginTop?: number;
}

function EyeGlyph(props: { shown: boolean; color: string }): React.ReactElement {
  return (
    <VectorIcon
      name={props.shown ? "eye-off-outline" : "eye-outline"}
      size={20}
      color={props.color}
    />
  );
}

export function SecretField(props: SecretFieldProps): React.ReactElement {
  const { palette, accent } = props;
  const [shown, setShown] = React.useState<boolean>(false);

  // Re-mask when the caller moves to another pane (resetKey) —
  // the unmount on pane switch already resets this state, and
  // this covers a field that stays mounted across the switch.
  const resetKey = props.resetKey;
  React.useEffect(() => {
    setShown(false);
  }, [resetKey]);

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        backgroundColor: palette.field,
        borderWidth: 1,
        borderColor: shown ? accent : palette.fieldBorder,
        borderRadius: 10,
        paddingTop: 2,
        paddingBottom: 2,
        paddingLeft: 12,
        paddingRight: 4,
        marginTop: props.marginTop ?? 0,
        maxWidth: props.wide ? 380 : undefined,
        width: props.wide ? "100%" : undefined,
      }}
    >
      <TextInput
        value={props.value}
        onChangeText={props.onChangeText}
        placeholder={props.placeholder}
        placeholderTextColor={palette.text3}
        accessibilityLabel={props.label}
        secureTextEntry={!shown}
        autoCapitalize="none"
        autoCorrect={false}
        style={{
          flex: 1,
          height: 36,
          fontSize: 13,
          letterSpacing: 0.3,
          color: palette.text,
        }}
      />
      <Pressable
        accessibilityLabel={(shown ? "Hide " : "Show ") + props.label}
        onPress={() => setShown(!shown)}
        style={{
          width: 38,
          height: 38,
          borderRadius: 8,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <EyeGlyph shown={shown} color={shown ? accent : palette.text2} />
      </Pressable>
    </View>
  );
}
