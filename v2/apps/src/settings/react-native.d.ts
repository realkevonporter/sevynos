// Ambient declarations for the vendored react-native 0.88.1 surface
// this app uses — the host provides the real package at run time
// (Metro bundles against v2/rn/vendor/react-native-0.88), but the
// v2/apps tsconfig has no react-native dependency, so `tsc --noEmit`
// needs these declarations to check the Fabric sources. The shape
// below is deliberately the USED surface only (the components,
// hooks, and style props this app touches) — it is not a copy of
// RN's own types. If the app grows a new RN import, declare it here
// with the real RN signature, never `any` for a whole component.

declare module "react-native" {
  import type * as React from "react";

  export type FlexDirection = "row" | "column" | "row-reverse" | "column-reverse";
  export type FlexAlign = "flex-start" | "flex-end" | "center" | "stretch" | "baseline";
  export type FlexJustify =
    | "flex-start"
    | "flex-end"
    | "center"
    | "space-between"
    | "space-around"
    | "space-evenly";
  export type Position = "absolute" | "relative";
  export type ResizeMode = "cover" | "contain" | "stretch" | "repeat" | "center";

  export interface ViewStyle {
    alignItems?: FlexAlign;
    alignSelf?: FlexAlign | "auto";
    backgroundColor?: string;
    borderBottomWidth?: number;
    borderTopColor?: string;
    borderTopLeftRadius?: number;
    borderTopRightRadius?: number;
    borderColor?: string;
    borderBottomColor?: string;
    borderLeftWidth?: number;
    borderRightColor?: string;
    borderRadius?: number;
    borderRightWidth?: number;
    borderTopWidth?: number;
    borderWidth?: number;
    bottom?: number | string;
    flex?: number;
    flexShrink?: number;
    flexDirection?: FlexDirection;
    flexWrap?: "wrap" | "nowrap" | "wrap-reverse";
    height?: number | string;
    justifyContent?: FlexJustify;
    left?: number | string;
    margin?: number;
    marginBottom?: number;
    marginHorizontal?: number;
    marginLeft?: number;
    marginRight?: number;
    marginTop?: number;
    maxHeight?: number | string;
    maxWidth?: number | string;
    minHeight?: number | string;
    minWidth?: number | string;
    backgroundImage?: string;
    opacity?: number;
    overflow?: "visible" | "hidden" | "scroll";
    zIndex?: number;
    padding?: number;
    paddingBottom?: number;
    paddingHorizontal?: number;
    paddingLeft?: number;
    paddingRight?: number;
    paddingTop?: number;
    paddingVertical?: number;
    position?: Position;
    right?: number | string;
    top?: number | string;
    width?: number | string;
  }

  export interface TextStyle extends ViewStyle {
    color?: string;
    fontSize?: number;
    fontWeight?:
      | "normal"
      | "bold"
      // "semibold" is not in stock RN's FontWeight, but the shared
      // theme's typeStyle() returns it (theme.ts: "normal" |
      // "semibold" | "bold") and the host painter renders it on the
      // bold face — so the ambient type must accept what the app
      // actually passes, or every Text using a token style fails
      // typecheck.
      | "semibold"
      | "100"
      | "200"
      | "300"
      | "400"
      | "500"
      | "600"
      | "700"
      | "800"
      | "900";
    fontFamily?: string;
    fontStyle?: "normal" | "italic";
    letterSpacing?: number;
    lineHeight?: number;
    textAlign?: "auto" | "left" | "right" | "center" | "justify";
  }

  export interface ImageStyle extends ViewStyle {
    resizeMode?: ResizeMode;
  }

  export type StyleProp<T> = T | T[] | false | null | undefined;

  export interface ViewProps {
    children?: React.ReactNode;
    style?: StyleProp<ViewStyle>;
    testID?: string;
  }

  export interface TextProps {
    children?: React.ReactNode;
    numberOfLines?: number;
    selectable?: boolean;
    style?: StyleProp<TextStyle>;
    testID?: string;
  }

  export interface ImageProps {
    resizeMode?: ResizeMode;
    source?: { uri?: string } | number;
    style?: StyleProp<ImageStyle>;
    testID?: string;
  }

  export interface PressableProps {
    accessibilityLabel?: string;
    children?: React.ReactNode;
    disabled?: boolean;
    onPress?: () => void;
    // Host emits onTouchStart (sevyn-fabric.cc), so Pressability
    // press-in/out are real on SevynOS, not just upstream RN.
    onPressIn?: () => void;
    onPressOut?: () => void;
    style?: StyleProp<ViewStyle>;
    testID?: string;
  }

  export interface ScrollViewProps {
    children?: React.ReactNode;
    contentContainerStyle?: StyleProp<ViewStyle>;
    style?: StyleProp<ViewStyle>;
    testID?: string;
  }

  export interface TextInputProps {
    autoCapitalize?: "none" | "sentences" | "words" | "characters";
    autoCorrect?: boolean;
    multiline?: boolean;
    onChangeText?: (text: string) => void;
    onSubmitEditing?: () => void;
    accessibilityLabel?: string;
    placeholder?: string;
    placeholderTextColor?: string;
    returnKeyType?: "done" | "go" | "next" | "search" | "send";
    secureTextEntry?: boolean;
    style?: StyleProp<TextStyle>;
    testID?: string;
    value?: string;
  }

  export const View: React.ComponentType<ViewProps>;
  export const Text: React.ComponentType<TextProps>;
  export const Image: React.ComponentType<ImageProps>;
  export const Pressable: React.ComponentType<PressableProps>;
  export const ScrollView: React.ComponentType<ScrollViewProps>;
  export const TextInput: React.ComponentType<TextInputProps>;

  export const AppRegistry: {
    registerComponent(
      appKey: string,
      componentProvider: () => React.ComponentType<Record<string, unknown>>,
    ): void;
  };

  export function useWindowDimensions(): {
    width: number;
    height: number;
    scale: number;
    fontScale: number;
  };

  // Device events (game controllers): the host emits
  // gamepadconnected / gamepaddisconnected / gamepadbutton.
  // addListener returns a subscription whose remove() unsubscribes
  // (the real RN signature, narrowed to the used surface).
  export const DeviceEventEmitter: {
    addListener(
      eventType: string,
      listener: (event: unknown) => void,
    ): { remove(): void };
  };
}
