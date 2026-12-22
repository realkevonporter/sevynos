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
    borderBottomLeftRadius?: number;
    borderBottomRightRadius?: number;
    borderBottomWidth?: number;
    borderTopLeftRadius?: number;
    borderTopRightRadius?: number;
    borderColor?: string;
    borderLeftWidth?: number;
    borderRadius?: number;
    borderRightWidth?: number;
    borderTopWidth?: number;
    borderWidth?: number;
    bottom?: number | string;
    flex?: number;
    flexDirection?: FlexDirection;
    flexWrap?: "wrap" | "nowrap" | "wrap-reverse";
    height?: number | string;
    justifyContent?: FlexJustify;
    left?: number | string;
    margin?: number;
    marginBottom?: number;
    marginLeft?: number;
    marginRight?: number;
    marginTop?: number;
    maxHeight?: number | string;
    maxWidth?: number | string;
    minHeight?: number | string;
    minWidth?: number | string;
    opacity?: number;
    overflow?: "visible" | "hidden" | "scroll";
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
    transform?: (
      | { translateX: number }
      | { translateY: number }
      | { scale: number }
      | { rotate: string }
    )[];
    width?: number | string;
    zIndex?: number;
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
    accessibilityLabel?: string;
    resizeMode?: ResizeMode;
    // Fabric apps pass local files as { uri: "file://" + path }
    // (music/Music.tsx artwork) — the reconciler apps' bare-string
    // source (Photos.tsx) is a different renderer and does not
    // apply here.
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

  export interface NativeScrollEvent {
    contentOffset: { x: number; y: number };
    contentSize: { width: number; height: number };
    layoutMeasurement: { width: number; height: number };
  }

  export interface ScrollViewProps {
    children?: React.ReactNode;
    contentContainerStyle?: StyleProp<ViewStyle>;
    maintainVisibleContentPosition?: {
      minIndexForVisible: number;
      autoscrollToTopThreshold?: number;
    };
    onContentSizeChange?: (width: number, height: number) => void;
    onScroll?: (event: { nativeEvent: NativeScrollEvent }) => void;
    scrollEventThrottle?: number;
    showsVerticalScrollIndicator?: boolean;
    style?: StyleProp<ViewStyle>;
    testID?: string;
  }

  /** The real RN FlatList surface this app uses (vendored RN 0.88
   * VirtualizedList under Fabric — virtualization, MVCP pinning,
   * and the imperative scroll methods are the real module's). */
  export interface FlatListProps<ItemT> {
    data: ItemT[];
    renderItem: (info: { item: ItemT; index: number }) => React.ReactElement | null;
    keyExtractor: (item: ItemT, index: number) => string;
    extraData?: unknown;
    getItemLayout?: (
      data: ItemT[] | null | undefined,
      index: number,
    ) => { length: number; offset: number; index: number };
    initialNumToRender?: number;
    maxToRenderPerBatch?: number;
    windowSize?: number;
    ItemSeparatorComponent?: React.ComponentType<Record<string, never>>;
    ListEmptyComponent?: React.ReactElement | null;
    ListFooterComponent?: React.ReactElement | null;
    ListHeaderComponent?: React.ReactElement | null;
    contentContainerStyle?: StyleProp<ViewStyle>;
    maintainVisibleContentPosition?: {
      minIndexForVisible: number;
      autoscrollToTopThreshold?: number;
    };
    onContentSizeChange?: (width: number, height: number) => void;
    // Real RN: VirtualizedList forwards onLayout to its ScrollView
    // (a View prop) — the thread uses it to re-pin to the newest
    // message when the viewport resizes while pinned.
    onLayout?: (event: {
      nativeEvent: { layout: { x: number; y: number; width: number; height: number } };
    }) => void;
    onScroll?: (event: { nativeEvent: NativeScrollEvent }) => void;
    scrollEventThrottle?: number;
    showsVerticalScrollIndicator?: boolean;
    style?: StyleProp<ViewStyle>;
    testID?: string;
  }

  export interface FlatListHandle {
    scrollToEnd: (params?: { animated?: boolean }) => void;
    scrollToOffset: (params: { offset: number; animated?: boolean }) => void;
  }

  export interface TextInputProps {
    autoCapitalize?: "none" | "sentences" | "words" | "characters";
    autoCorrect?: boolean;
    multiline?: boolean;
    onChangeText?: (text: string) => void;
    onSubmitEditing?: () => void;
    placeholder?: string;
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
  export const FlatList: <ItemT>(
    props: FlatListProps<ItemT> & { ref?: React.Ref<FlatListHandle> },
  ) => React.ReactElement;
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
}

/** @legendapp/list — the SevynOS implementation is
 * v2/app-build/stubs/legend-list.js over list-scroll.js (the
 * Tokrah chat list: windowed virtualization, MVCP +
 * alignItemsAtEnd pin-to-newest, imperative scrollToEnd through
 * the real vendored ScrollView). Declared here with the used
 * surface only, like react-native above. */
declare module "@legendapp/list" {
  import type * as React from "react";
  import type {
    FlatListHandle,
    NativeScrollEvent,
    StyleProp,
    ViewStyle,
  } from "react-native";

  export interface LegendListProps<ItemT> {
    data: ItemT[];
    renderItem: (info: { item: ItemT; index: number }) => React.ReactElement | null;
    keyExtractor: (item: ItemT, index: number) => string;
    estimatedItemSize?: number;
    alignItemsAtEnd?: boolean;
    maintainVisibleContentPosition?:
      boolean | { minIndexForVisible: number; autoscrollToTopThreshold?: number };
    ListEmptyComponent?: React.ReactElement | null;
    contentContainerStyle?: StyleProp<ViewStyle>;
    onContentSizeChange?: (width: number, height: number) => void;
    onLayout?: (event: {
      nativeEvent: { layout: { x: number; y: number; width: number; height: number } };
    }) => void;
    onScroll?: (event: { nativeEvent: NativeScrollEvent }) => void;
    scrollEventThrottle?: number;
    style?: StyleProp<ViewStyle>;
    testID?: string;
  }

  export const LegendList: <ItemT>(
    props: LegendListProps<ItemT> & { ref?: React.Ref<FlatListHandle> },
  ) => React.ReactElement;
}
