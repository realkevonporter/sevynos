// Ambient declarations for the RN ecosystem modules Sevyn Radio
// uses (Reanimated / Gesture Handler / bottom-sheet / SVG / Skia /
// expo-blur). The host bundles the SevynOS-side implementations in
// v2/app-build/stubs/ (byte-identical to the Tokrah shim copies);
// the v2/apps tsconfig has no node_modules for these packages, so
// `tsc --noEmit` needs the used surface declared here — real
// signatures for what this app touches, never `any` for a whole
// component.

declare module "react-native-reanimated" {
  import type * as React from "react";
  import type { ViewProps, ViewStyle } from "react-native";

  export interface SharedValue<T> {
    value: T;
  }
  export function useSharedValue<T>(initial: T): SharedValue<T>;
  export function useAnimatedStyle(factory: () => ViewStyle): ViewStyle;
  export function withTiming(toValue: number, config?: { duration?: number }): number;
  export function withSpring(
    toValue: number,
    config?: {
      damping?: number;
      stiffness?: number;
      mass?: number;
      overshootClamping?: boolean;
    },
  ): number;
  export function cancelAnimation<T>(value: SharedValue<T>): void;

  export interface EnteringAnimation {
    duration(ms: number): EnteringAnimation;
    delay(ms: number): EnteringAnimation;
  }
  export const FadeIn: EnteringAnimation;
  export const FadeInUp: EnteringAnimation;

  export interface AnimatedViewProps extends ViewProps {
    entering?: EnteringAnimation;
  }
  const Animated: {
    View: React.ComponentType<AnimatedViewProps>;
    Text: React.ComponentType<AnimatedViewProps>;
  };
  export default Animated;
}

declare module "react-native-gesture-handler" {
  import type * as React from "react";
  import type { ViewProps } from "react-native";

  export interface GestureEvent {
    x: number;
    y: number;
    absoluteX: number;
    absoluteY: number;
    translationX: number;
    translationY: number;
    velocityX: number;
    velocityY: number;
  }
  export interface GestureChain {
    onBegin(cb: (e: GestureEvent) => void): GestureChain;
    onStart(cb: (e: GestureEvent) => void): GestureChain;
    onUpdate(cb: (e: GestureEvent) => void): GestureChain;
    onChange(cb: (e: GestureEvent) => void): GestureChain;
    onEnd(cb: (e: GestureEvent, success: boolean) => void): GestureChain;
    onFinalize(cb: (e: GestureEvent, success: boolean) => void): GestureChain;
    minDistance(distance: number): GestureChain;
    activeOffsetX(offset: number | [number, number]): GestureChain;
    activeOffsetY(offset: number | [number, number]): GestureChain;
    failOffsetX(offset: number | [number, number]): GestureChain;
    failOffsetY(offset: number | [number, number]): GestureChain;
    maxDuration(ms: number): GestureChain;
    enabled(enabled: boolean): GestureChain;
    runOnJS(runOnJS: boolean): GestureChain;
  }
  export const Gesture: {
    Pan(): GestureChain;
    Tap(): GestureChain;
    LongPress(): GestureChain;
    Simultaneous(...gestures: GestureChain[]): GestureChain;
    Race(...gestures: GestureChain[]): GestureChain;
    Exclusive(...gestures: GestureChain[]): GestureChain;
  };
  export const GestureDetector: React.ComponentType<{
    gesture: GestureChain;
    children?: React.ReactNode;
  }>;
  export const GestureHandlerRootView: React.ComponentType<ViewProps>;
}

declare module "@gorhom/bottom-sheet" {
  import type * as React from "react";
  import type { ViewProps, ViewStyle } from "react-native";

  export interface BottomSheetHandle {
    expand(): void;
    collapse(): void;
    close(): void;
    snapToIndex(index: number): void;
    snapToPosition(position: number | string): void;
    forceClose(): void;
  }
  export interface BottomSheetProps {
    index?: number;
    snapPoints?: Array<number | string>;
    enablePanDownToClose?: boolean;
    backgroundStyle?: ViewStyle;
    handleIndicatorStyle?: ViewStyle;
    onChange?: (index: number) => void;
    onClose?: () => void;
    backdropComponent?: React.ComponentType<Record<string, unknown>>;
    children?: React.ReactNode;
  }
  const BottomSheet: React.ForwardRefExoticComponent<
    BottomSheetProps & React.RefAttributes<BottomSheetHandle>
  >;
  export default BottomSheet;
  export const BottomSheetView: React.ComponentType<ViewProps>;
  export const BottomSheetScrollView: React.ComponentType<ViewProps>;
  export const BottomSheetBackdrop: React.ComponentType<Record<string, unknown>>;
}

declare module "react-native-svg" {
  import type * as React from "react";

  export interface SvgProps {
    width?: number | string;
    height?: number | string;
    viewBox?: string;
    children?: React.ReactNode;
  }
  export interface ShapeProps {
    cx?: number;
    cy?: number;
    r?: number;
    x?: number;
    y?: number;
    x1?: number;
    y1?: number;
    x2?: number;
    y2?: number;
    width?: number;
    height?: number;
    rx?: number;
    d?: string;
    fill?: string;
    stroke?: string;
    strokeWidth?: number;
    strokeDasharray?: string;
    opacity?: number;
    children?: React.ReactNode;
  }
  const Svg: React.ComponentType<SvgProps>;
  export default Svg;
  export const Circle: React.ComponentType<ShapeProps>;
  export const Rect: React.ComponentType<ShapeProps>;
  export const Line: React.ComponentType<ShapeProps>;
  export const Path: React.ComponentType<ShapeProps>;
  export const G: React.ComponentType<ShapeProps>;
  export const Defs: React.ComponentType<{ children?: React.ReactNode }>;
  export const LinearGradient: React.ComponentType<{
    id: string;
    x1?: string | number;
    y1?: string | number;
    x2?: string | number;
    y2?: string | number;
    children?: React.ReactNode;
  }>;
  export const Stop: React.ComponentType<{
    offset: string | number;
    stopColor: string;
    stopOpacity?: number;
  }>;
}

declare module "@shopify/react-native-skia" {
  import type * as React from "react";
  import type { ViewStyle } from "react-native";

  export interface SkiaShapeProps {
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    r?: number;
    cx?: number;
    cy?: number;
    c?: { x: number; y: number };
    color?: string;
    opacity?: number;
    style?: string;
    strokeWidth?: number;
    children?: React.ReactNode;
  }
  export const Canvas: React.ComponentType<{
    style?: ViewStyle;
    children?: React.ReactNode;
  }>;
  export const Group: React.ComponentType<SkiaShapeProps>;
  export const Rect: React.ComponentType<SkiaShapeProps>;
  export const RoundedRect: React.ComponentType<SkiaShapeProps>;
  export const Circle: React.ComponentType<SkiaShapeProps>;
  export const LinearGradient: React.ComponentType<{
    start: { x: number; y: number };
    end: { x: number; y: number };
    colors: string[];
  }>;
  export function vec(x: number, y: number): { x: number; y: number };
}

declare module "expo-blur" {
  import type * as React from "react";
  import type { ViewStyle } from "react-native";

  export const BlurView: React.ComponentType<{
    intensity?: number;
    tint?: string;
    style?: ViewStyle;
    pointerEvents?: string;
    children?: React.ReactNode;
  }>;
}

declare module "@ptomasroos/react-native-multi-slider" {
  import type * as React from "react";
  import type { ViewStyle } from "react-native";

  export interface MarkerProps {
    pressed: boolean;
    pressedMarkerStyle?: ViewStyle;
    markerStyle?: ViewStyle;
    enabled: boolean;
    currentValue: number;
    valuePrefix: string;
    valueSuffix: string;
  }
  export interface MultiSliderProps {
    values?: number[];
    min?: number;
    max?: number;
    step?: number;
    sliderLength?: number;
    vertical?: boolean;
    snapped?: boolean;
    allowOverlap?: boolean;
    enabled?: boolean;
    accessibilityLabel?: string;
    containerStyle?: ViewStyle;
    trackStyle?: ViewStyle;
    selectedStyle?: ViewStyle;
    unselectedStyle?: ViewStyle;
    markerStyle?: ViewStyle;
    pressedMarkerStyle?: ViewStyle;
    markerContainerStyle?: ViewStyle;
    customMarker?: React.ComponentType<MarkerProps>;
    onValuesChange?: (values: number[]) => void;
    onValuesChangeStart?: () => void;
    onValuesChangeFinish?: (values: number[]) => void;
  }
  const MultiSlider: React.ComponentType<MultiSliderProps>;
  export default MultiSlider;
}
