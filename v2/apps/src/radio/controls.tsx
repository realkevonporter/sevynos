// Sevyn Radio — DJ controls (1.4.0): real draggable sliders,
// Skia waveform, SVG platter.
//
// The 1.1/1.2 mixer used tap-segment sliders because a Fabric
// Pressable carries no drag location. 1.3.0 used Gesture Handler
// Pan/Tap, but GestureDetector only injects onTouchStart/Move — it
// never claims the responder and never refuses termination, so the
// page ScrollView / BottomSheetScrollView wins the drag (same
// failure Kevon hit in Sevyn Studio). 1.3.1 sliders are
// @ptomasroos/react-native-multi-slider (Tokrah's slider package;
// SevynOS-side implementation in v2/app-build/stubs): it claims the
// responder on start/move and refuses termination, so drags win
// inside a ScrollView. Drag anywhere on the track, tap to jump,
// center detents snap. The waveform seek keeps its Gesture pan/tap
// but now also claims the responder + refuses termination for the
// same reason. Waveform bars are Skia
// primitives over audiod's analysed peaks; the platter is SVG
// (gradient + groove rings + orbit dot). No fake data: an empty
// peaks array renders a flat baseline, never invented bars.

import * as React from "react";
import { Pressable, Text, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import MultiSlider from "@ptomasroos/react-native-multi-slider";
import {
  Canvas,
  LinearGradient as SkiaLinearGradient,
  Rect as SkiaRect,
  RoundedRect,
  vec,
} from "@shopify/react-native-skia";
import Svg, { Circle, Defs, Line, LinearGradient, Path, Stop } from "react-native-svg";
import { clamp, sliderFraction, snapSliderValue } from "./radio-lib";
import { VectorIcon } from "./vector-icon";

export type SliderPhase = "drag" | "end";

export interface SmoothSliderProps {
  label: string;
  valueText: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  detent?: number;
  color: string;
  /** Fill runs out from the detent instead of from the left. */
  bipolar?: boolean;
  /** Kept for call-site compatibility; MultiSlider follows the
   * controlled value directly (no spring). */
  animate?: boolean;
  labelActive?: boolean;
  onLabelPress?: () => void;
  onChange: (value: number, phase: SliderPhase) => void;
}

export function SmoothSlider(props: SmoothSliderProps): React.ReactElement {
  const [width, setWidth] = React.useState(0);
  const propsRef = React.useRef(props);
  propsRef.current = props;

  const detentFrac =
    props.detent !== undefined ? sliderFraction(props.detent, props.min, props.max) : 0;
  const frac = sliderFraction(props.value, props.min, props.max);
  // Bipolar fill runs out from the detent; MultiSlider's own selected
  // segment always runs from min, so the fill is drawn here as a
  // pointerEvents="none" overlay and the slider's selected segment
  // is transparent. The parent feeds value back optimistically on
  // every drag frame, so the overlay tracks the thumb.
  const fillLeft = props.bipolar ? Math.min(detentFrac, frac) : 0;
  const fillWidth = props.bipolar ? Math.abs(frac - detentFrac) : frac;

  const emit = (values: number[], phase: SliderPhase): void => {
    const p = propsRef.current;
    if (values.length === 0) return;
    const next = snapSliderValue(values[0], p.min, p.max, p.step, p.detent);
    p.onChange(next, phase);
  };

  const stepBy = (dir: number): void => {
    const p = propsRef.current;
    const step = p.step && p.step > 0 ? p.step : (p.max - p.min) / 50;
    const next = snapSliderValue(p.value + dir * step, p.min, p.max, p.step, p.detent, 0);
    p.onChange(next, "end");
  };

  const label = (
    <Text
      style={{
        fontSize: 11,
        fontWeight: "bold",
        letterSpacing: 1,
        color: props.labelActive ? "#FF5D73" : "#A79FC0",
      }}
    >
      {props.label}
    </Text>
  );
  const stepButton = (icon: string, dir: number) => (
    <Pressable
      accessibilityLabel={props.label + (dir < 0 ? " decrease" : " increase")}
      onPress={() => stepBy(dir)}
      style={{
        width: 26,
        height: 28,
        borderRadius: 8,
        backgroundColor: "#221A3D",
        borderWidth: 1,
        borderColor: "#342A58",
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <VectorIcon name={icon} size={15} color="#F4F1FF" />
    </Pressable>
  );

  return (
    <View style={{ marginTop: 10 }}>
      <View
        style={{
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        {props.onLabelPress ? (
          <Pressable
            accessibilityLabel={props.label + " kill toggle"}
            onPress={props.onLabelPress}
            style={{ paddingTop: 2, paddingBottom: 2, paddingRight: 10 }}
          >
            {label}
          </Pressable>
        ) : (
          label
        )}
        <Text style={{ fontSize: 11, color: "#F4F1FF", fontWeight: "bold" }}>
          {props.valueText}
        </Text>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", marginTop: 2 }}>
        {stepButton("remove", -1)}
        <View
          style={{ flex: 1, height: 28, marginLeft: 8, marginRight: 8 }}
          onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
        >
          {width > 0 ? (
            <MultiSlider
              accessibilityLabel={props.label + " slider"}
              values={[props.value]}
              min={props.min}
              max={props.max}
              step={props.step && props.step > 0 ? props.step : undefined}
              sliderLength={width}
              onValuesChange={(values) => emit(values, "drag")}
              onValuesChangeFinish={(values) => emit(values, "end")}
              containerStyle={{ height: 28 }}
              trackStyle={{ height: 6, borderRadius: 3 }}
              unselectedStyle={{ backgroundColor: "#342A58" }}
              selectedStyle={{ backgroundColor: "transparent" }}
              markerStyle={{
                width: 22,
                height: 22,
                borderRadius: 11,
                backgroundColor: "#F4F1FF",
                borderWidth: 3,
                borderColor: props.color,
              }}
              pressedMarkerStyle={{ transform: [{ scale: 1.3 }] }}
            />
          ) : null}
          <View
            style={{
              position: "absolute",
              top: 11,
              left: fillLeft * 100 + "%",
              width: fillWidth * 100 + "%",
              height: 6,
              borderRadius: 3,
              backgroundColor: props.color,
              pointerEvents: "none",
            }}
          />
          {props.detent !== undefined ? (
            <View
              style={{
                position: "absolute",
                top: 7,
                left: detentFrac * 100 + "%",
                marginLeft: -1,
                width: 2,
                height: 14,
                borderRadius: 1,
                backgroundColor: "#716A8F",
                pointerEvents: "none",
              }}
            />
          ) : null}
        </View>
        {stepButton("add", 1)}
      </View>
    </View>
  );
}

export interface WaveformProps {
  peaks: number[];
  /** Playhead 0..1. */
  progress: number;
  color: string;
  cueFrac: number;
  hotCueFracs: number[];
  loopStartFrac: number;
  loopEndFrac: number;
  onSeek: (frac: number, phase: SliderPhase) => void;
}

/** Skia waveform over audiod peaks; tap/drag seeks. Played bars
 * take the deck colour, the loop region is washed amber, cue and
 * hot cues are markers. Empty peaks = flat baseline (honest). */
export function Waveform(props: WaveformProps): React.ReactElement {
  const [width, setWidth] = React.useState(0);
  const widthRef = React.useRef(0);
  const propsRef = React.useRef(props);
  propsRef.current = props;
  const height = 56;

  const emit = (x: number, phase: SliderPhase): void => {
    if (widthRef.current <= 0) return;
    propsRef.current.onSeek(clamp(x / widthRef.current, 0, 1), phase);
  };
  const gesture = React.useMemo(() => {
    const pan = Gesture.Pan()
      .minDistance(0)
      .onBegin((e) => emit(e.x, "drag"))
      .onUpdate((e) => emit(e.x, "drag"))
      .onEnd((e) => emit(e.x, "end"));
    const tap = Gesture.Tap().onEnd((e) => emit(e.x, "end"));
    return Gesture.Simultaneous(pan, tap);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const bars = 72;
  const barEls: React.ReactElement[] = [];
  if (width > 0) {
    const slot = width / bars;
    for (let i = 0; i < bars; i++) {
      let peak = 0;
      if (props.peaks.length > 0) {
        const from = Math.floor((i / bars) * props.peaks.length);
        const to = Math.max(from + 1, Math.floor(((i + 1) / bars) * props.peaks.length));
        for (let j = from; j < to && j < props.peaks.length; j++)
          peak = Math.max(peak, props.peaks[j]);
      }
      const h = Math.max(3, (peak / 100) * (height - 10));
      const played = (i + 0.5) / bars <= props.progress;
      barEls.push(
        <RoundedRect
          key={i}
          x={i * slot + 1}
          y={(height - h) / 2}
          width={Math.max(2, slot - 2)}
          height={h}
          r={1.5}
          color={played ? props.color : "#3D3170"}
          opacity={props.peaks.length > 0 ? 1 : 0.45}
        />,
      );
    }
  }

  return (
    <GestureDetector gesture={gesture}>
      <View
        accessibilityLabel="Waveform seek"
        onStartShouldSetResponder={() => true}
        onMoveShouldSetResponder={() => true}
        onResponderTerminationRequest={() => false}
        onLayout={(e) => {
          widthRef.current = e.nativeEvent.layout.width;
          setWidth(e.nativeEvent.layout.width);
        }}
        style={{
          height,
          marginTop: 10,
          borderRadius: 12,
          backgroundColor: "#0D0A18",
          borderWidth: 1,
          borderColor: "#2A2049",
          overflow: "hidden",
        }}
      >
        {width > 0 ? (
          <Canvas style={{ width, height }}>
            <SkiaRect x={0} y={0} width={width} height={height}>
              <SkiaLinearGradient
                start={vec(0, 0)}
                end={vec(0, height)}
                colors={["#171126", "#0D0A18"]}
              />
            </SkiaRect>
            {props.loopEndFrac > props.loopStartFrac ? (
              <SkiaRect
                x={props.loopStartFrac * width}
                y={0}
                width={(props.loopEndFrac - props.loopStartFrac) * width}
                height={height}
                color="#FFB648"
                opacity={0.18}
              />
            ) : null}
            {barEls}
            {props.cueFrac >= 0 ? (
              <SkiaRect
                x={props.cueFrac * width - 1}
                y={0}
                width={2}
                height={height}
                color="#34E39A"
              />
            ) : null}
            {props.hotCueFracs.map((f, i) =>
              f >= 0 ? (
                <SkiaRect
                  key={"hot" + i}
                  x={f * width - 1}
                  y={height - 10}
                  width={2}
                  height={10}
                  color="#FFB648"
                />
              ) : null,
            )}
            <SkiaRect
              x={clamp(props.progress, 0, 1) * width - 1}
              y={0}
              width={2}
              height={height}
              color="#FFFFFF"
            />
          </Canvas>
        ) : null}
      </View>
    </GestureDetector>
  );
}

/** SVG vinyl platter: gradient disc, groove rings, deck-colour
 * label, orbit dot at the playhead angle, tonearm. */
export function PlatterSvg(props: {
  color: string;
  loaded: boolean;
  playing: boolean;
  angleDeg: number;
  idSuffix: string;
}): React.ReactElement {
  const size = 188;
  const c = size / 2;
  const rad = (props.angleDeg * Math.PI) / 180;
  const dotX = c + 78 * Math.cos(rad);
  const dotY = c + 78 * Math.sin(rad);
  const gradId = "platter" + props.idSuffix;
  return (
    <Svg width={size} height={size} viewBox={"0 0 " + size + " " + size}>
      <Defs>
        <LinearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor="#1C1533" />
          <Stop offset="0.55" stopColor="#08060F" />
          <Stop offset="1" stopColor="#241647" />
        </LinearGradient>
      </Defs>
      <Circle
        cx={c}
        cy={c}
        r={92}
        fill={"url(#" + gradId + ")"}
        stroke={props.playing ? props.color : "#2A2049"}
        strokeWidth={2}
      />
      {[80, 66, 52].map((r) => (
        <Circle
          key={r}
          cx={c}
          cy={c}
          r={r}
          fill="none"
          stroke="#2A2049"
          strokeWidth={1}
        />
      ))}
      <Circle cx={c} cy={c} r={38} fill={props.loaded ? props.color : "#241647"} />
      <Circle cx={c} cy={c} r={6} fill="#F4F1FF" />
      {props.loaded ? <Circle cx={dotX} cy={dotY} r={6} fill="#FFFFFF" /> : null}
      <Line
        x1={size - 18}
        y1={10}
        x2={c + 44}
        y2={c - 52}
        stroke={props.playing ? "#A79FC0" : "#342A58"}
        strokeWidth={5}
      />
      <Circle cx={size - 18} cy={10} r={13} fill="#221A3D" stroke="#342A58" />
      <Path
        d={
          "M " + (c - 70) + " " + (c + 62) + " A 94 94 0 0 0 " + (c + 70) + " " + (c + 62)
        }
        fill="none"
        stroke={props.color}
        strokeWidth={2}
        opacity={props.playing ? 0.9 : 0.25}
      />
    </Svg>
  );
}

/** SVG 3-band EQ response sketch for the DJ settings sheet. */
export function EqCurveSvg(props: {
  low: number;
  mid: number;
  high: number;
  color: string;
}): React.ReactElement {
  const w = 260;
  const h = 64;
  const y = (db: number): number => h / 2 - (clamp(db, -24, 6) / 24) * (h / 2 - 6);
  const d =
    "M 4 " +
    y(props.low) +
    " C 60 " +
    y(props.low) +
    ", 90 " +
    y(props.mid) +
    ", 130 " +
    y(props.mid) +
    " C 170 " +
    y(props.mid) +
    ", 200 " +
    y(props.high) +
    ", 256 " +
    y(props.high);
  return (
    <Svg width={w} height={h} viewBox={"0 0 " + w + " " + h}>
      <Line x1={0} y1={h / 2} x2={w} y2={h / 2} stroke="#342A58" strokeWidth={1} />
      <Path d={d} fill="none" stroke={props.color} strokeWidth={3} />
      <Circle cx={30} cy={y(props.low)} r={4} fill={props.color} />
      <Circle cx={130} cy={y(props.mid)} r={4} fill={props.color} />
      <Circle cx={230} cy={y(props.high)} r={4} fill={props.color} />
    </Svg>
  );
}

/** Real level meter over engine-reported dBFS (peak bar + RMS
 * body). Null levels render an empty scale with an honest
 * readout — never an invented bouncing bar. */
export function LevelMeter(props: {
  label: string;
  peakDb: number | null;
  rmsDb: number | null;
  color: string;
}): React.ReactElement {
  const frac = (db: number | null): number =>
    db === null ? 0 : clamp((db + 60) / 60, 0, 1);
  const peak = frac(props.peakDb);
  const rms = frac(props.rmsDb);
  const clipping = props.peakDb !== null && props.peakDb > -1;
  const segments = 24;
  return (
    <View style={{ marginTop: 8 }}>
      <View
        style={{
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        <Text
          style={{
            fontSize: 11,
            fontWeight: "bold",
            letterSpacing: 1,
            color: clipping ? "#FF5D73" : "#A79FC0",
          }}
        >
          {props.label}
          {clipping ? "  CLIP" : ""}
        </Text>
        <Text style={{ fontSize: 11, color: "#F4F1FF", fontWeight: "bold" }}>
          {props.peakDb === null
            ? "— dB"
            : props.peakDb.toFixed(1) +
              " dB" +
              (props.rmsDb !== null ? " · RMS " + props.rmsDb.toFixed(1) : "")}
        </Text>
      </View>
      <View
        accessibilityLabel={
          props.label +
          " level " +
          (props.peakDb === null ? "not reported" : props.peakDb.toFixed(1) + " dB")
        }
        style={{ flexDirection: "row", marginTop: 4 }}
      >
        {Array.from({ length: segments }, (_, i) => {
          const at = (i + 1) / segments;
          const lit = at <= peak;
          const body = at <= rms;
          const segColor = at > 0.98 ? "#FF5D73" : at > 0.85 ? "#FFB648" : props.color;
          return (
            <View
              key={i}
              style={{
                flex: 1,
                height: 10,
                borderRadius: 2,
                marginRight: i === segments - 1 ? 0 : 2,
                backgroundColor: lit ? segColor : "#241647",
                opacity: lit ? (body ? 1 : 0.55) : 0.5,
              }}
            />
          );
        })}
      </View>
    </View>
  );
}

/** Jog/scratch surface: horizontal platter drag scrubs the deck
 * (180 px = 1 second of track). Claims the responder so the page
 * ScrollView can't steal the scratch. Deltas stream to the
 * engine as `dj jog` commands via onJog. */
export function JogWheel(props: {
  label: string;
  onJog: (deltaSec: number, phase: SliderPhase) => void;
  children: React.ReactNode;
}): React.ReactElement {
  const propsRef = React.useRef(props);
  propsRef.current = props;
  const lastXRef = React.useRef(0);
  const gesture = React.useMemo(() => {
    const pan = Gesture.Pan()
      .minDistance(2)
      .onBegin((e) => {
        lastXRef.current = e.x;
      })
      .onUpdate((e) => {
        const dx = e.x - lastXRef.current;
        lastXRef.current = e.x;
        if (dx !== 0) propsRef.current.onJog(dx / 180, "drag");
      })
      .onEnd(() => propsRef.current.onJog(0, "end"));
    return pan;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <GestureDetector gesture={gesture}>
      <View
        accessibilityLabel={props.label + " jog wheel — drag to scratch"}
        onStartShouldSetResponder={() => true}
        onMoveShouldSetResponder={() => true}
        onResponderTerminationRequest={() => false}
      >
        {props.children}
      </View>
    </GestureDetector>
  );
}
