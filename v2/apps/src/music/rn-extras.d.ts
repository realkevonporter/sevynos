// Ambient declarations for the extra RN-ecosystem packages this
// app uses (same pattern as react-native.d.ts: the used surface
// only, real signatures). At bundle time Metro resolves both to
// the SevynOS-side implementations in v2/app-build/stubs
// (stub-svg.js, stub-multi-slider.js — real work, S3/S4
// real-not-shims), so the Store bundle carries them; no nightly
// dependency.

declare module "react-native-svg" {
  import type * as React from "react";

  export interface SvgProps {
    width?: number | string;
    height?: number | string;
    viewBox?: string;
    children?: React.ReactNode;
  }
  export interface ShapeProps {
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    rx?: number;
    d?: string;
    fill?: string;
    stroke?: string;
    strokeWidth?: number;
    opacity?: number;
    children?: React.ReactNode;
  }
  const Svg: React.ComponentType<SvgProps>;
  export default Svg;
  export const Rect: React.ComponentType<ShapeProps>;
  export const Path: React.ComponentType<ShapeProps>;
}

declare module "@ptomasroos/react-native-multi-slider" {
  import type * as React from "react";
  import type { ViewStyle } from "react-native";

  export interface MultiSliderProps {
    values?: number[];
    min?: number;
    max?: number;
    step?: number;
    sliderLength?: number;
    accessibilityLabel?: string;
    containerStyle?: ViewStyle;
    trackStyle?: ViewStyle;
    selectedStyle?: ViewStyle;
    unselectedStyle?: ViewStyle;
    markerStyle?: ViewStyle;
    pressedMarkerStyle?: ViewStyle;
    onValuesChange?: (values: number[]) => void;
    onValuesChangeStart?: () => void;
    onValuesChangeFinish?: (values: number[]) => void;
  }
  const MultiSlider: React.ComponentType<MultiSliderProps>;
  export default MultiSlider;
}
