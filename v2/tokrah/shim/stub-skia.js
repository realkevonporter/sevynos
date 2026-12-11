// SevynOS — `@shopify/react-native-skia` stub.
//
// There is no native Skia module on SevynOS yet (the real Skia port
// is W7), and the real package throws at module scope
// ("Native Skia Module failed to correctly install JSI Bindings!").
// Tokrah's CreateFlow always mounts SkiaEditorLoader, whose lazy
// import of the editor chunk pulled the real package in; Metro's
// guarded loader swallowed the throw, the loader's .catch never
// fired, and every /post open crashed into the create-flow
// ErrorBoundary (finish-line diagnosis, 2026-12-10).
//
// This stub makes the import resolve: the composer renders, the
// editor canvas is a plain View, drawing primitives render nothing,
// and the imperative Skia surface is inert-but-shaped (chainable
// Path/Paint, honest nulls where Tokrah already guards — offscreen
// surface, runtime effects, loaded images). The editor does not
// draw until the W7 Skia port; it must not take Create down with it.
"use strict";
const React = require("react");
// Bare "react-native" resolves per-mode (vendored 0.88.1 in Fabric,
// the shim in reconciler mode) — same pattern as stub-vision-camera.
const { View } = require("react-native");

function Canvas(props) {
  return React.createElement(View, props, props && props.children);
}
function Group(props) {
  return React.createElement(React.Fragment, null, props && props.children);
}
// Drawing primitives: nothing to paint without a Skia canvas.
function NullPrimitive() {
  return null;
}

function makePath() {
  const path = {};
  const chain = () => path;
  for (const m of [
    "moveTo",
    "lineTo",
    "quadTo",
    "conicTo",
    "cubicTo",
    "arcTo",
    "addRect",
    "addRRect",
    "addOval",
    "addCircle",
    "addArc",
    "addPath",
    "close",
    "reset",
    "rewind",
    "transform",
    "offset",
    "setFillType",
    "setIsVolatile",
    "simplify",
    "op",
    "stroke",
  ]) {
    path[m] = chain;
  }
  path.toSVGString = () => "";
  path.getBounds = () => ({ x: 0, y: 0, width: 0, height: 0 });
  path.getPoint = () => ({ x: 0, y: 0 });
  path.countPoints = () => 0;
  path.contains = () => false;
  path.copy = () => makePath();
  path.equals = () => false;
  path.isEmpty = () => true;
  return path;
}

function makePaint() {
  const paint = {};
  const chain = () => paint;
  for (const m of [
    "setColor",
    "setAlphaf",
    "setStyle",
    "setStrokeWidth",
    "setStrokeCap",
    "setStrokeJoin",
    "setStrokeMiter",
    "setAntiAlias",
    "setBlendMode",
    "setShader",
    "setColorFilter",
    "setImageFilter",
    "setMaskFilter",
    "setPathEffect",
    "reset",
  ]) {
    paint[m] = chain;
  }
  paint.copy = () => makePaint();
  return paint;
}

function makeFont(style) {
  const size = (style && style.fontSize) || 14;
  return {
    getSize: () => size,
    setSize: () => {},
    measureText: (text) => ({
      x: 0,
      y: 0,
      width: String(text == null ? "" : text).length * size * 0.6,
      height: size,
    }),
    getGlyphWidths: () => [],
    getMetrics: () => ({ ascent: -size, descent: size * 0.25, leading: 0 }),
  };
}

const Skia = {
  Path: { Make: () => makePath(), MakeFromSVGString: () => makePath() },
  Paint: () => makePaint(),
  // Skia.Color parses to an [r, g, b, a] float array in the real API.
  Color: () => new Float32Array([0, 0, 0, 1]),
  Matrix: () => {
    const matrix = {};
    const chain = () => matrix;
    for (const m of [
      "translate",
      "scale",
      "rotate",
      "skew",
      "concat",
      "identity",
      "invert",
    ]) {
      matrix[m] = chain;
    }
    matrix.get = () => [1, 0, 0, 0, 1, 0, 0, 0, 1];
    return matrix;
  },
  RRectXY: (rect, rx, ry) => ({ rect, rx, ry }),
  Data: {
    fromBase64: () => null,
    fromURI: () => Promise.resolve(null),
    fromBytes: () => null,
  },
  Image: { MakeImageFromEncoded: () => null, MakeFromBitmap: () => null },
  // Honest nulls: Tokrah guards both (export throws a plain-words
  // error / returns null) rather than dereferencing blindly.
  Surface: { MakeOffscreen: () => null },
  RuntimeEffect: { Make: () => null },
  ColorFilter: { MakeMatrix: () => ({}), MakeBlend: () => ({}) },
  ImageFilter: { MakeBlur: () => ({}), MakeColorFilter: () => ({}) },
  MaskFilter: { MakeBlur: () => ({}) },
  Shader: {
    MakeRadialGradient: () => ({}),
    MakeLinearGradient: () => ({}),
    MakeColor: () => ({}),
  },
  TextBlob: { MakeFromText: () => ({}) },
  Font: (typeface, size) => makeFont({ fontSize: size }),
  Typeface: { MakeDefault: () => null, MakeFreeTypeFaceFromData: () => null },
};

module.exports = {
  Canvas,
  Group,
  // Drawing primitives (render nothing without a canvas).
  Blur: NullPrimitive,
  Circle: NullPrimitive,
  ColorMatrix: NullPrimitive,
  Fill: NullPrimitive,
  Image: NullPrimitive,
  ImageShader: NullPrimitive,
  LinearGradient: NullPrimitive,
  Oval: NullPrimitive,
  Path: NullPrimitive,
  Points: NullPrimitive,
  RadialGradient: NullPrimitive,
  Rect: NullPrimitive,
  RoundedRect: NullPrimitive,
  Shader: NullPrimitive,
  Text: NullPrimitive,
  // Enums (real Skia values).
  BlurStyle: { Normal: 0, Solid: 1, Outer: 2, Inner: 3 },
  ClipOp: { Difference: 0, Intersect: 1 },
  FilterMode: { Nearest: 0, Linear: 1 },
  ImageFormat: { JPEG: 0, PNG: 1, WEBP: 2 },
  MipmapMode: { None: 0, Nearest: 1, Linear: 2 },
  PaintStyle: { Fill: 0, Stroke: 1 },
  StrokeCap: { Butt: 0, Round: 1, Square: 2 },
  StrokeJoin: { Miter: 0, Round: 1, Bevel: 2 },
  TileMode: { Clamp: 0, Repeat: 1, Mirror: 2, Decal: 3 },
  BlendMode: { SrcOver: 3, Multiply: 13, Screen: 14, Overlay: 15 },
  // Hooks / helpers. useImage/useFont return null while "loading" in
  // the real API, and Tokrah already handles that state.
  useImage: () => null,
  useFont: () => null,
  useCanvasRef: () => ({ current: null }),
  matchFont: (style) => makeFont(style),
  vec: (x, y) => ({ x: x || 0, y: y || 0 }),
  rect: (x, y, width, height) => ({ x, y, width, height }),
  rrect: (rect, rx, ry) => ({ rect, rx, ry }),
  Skia,
};
Object.defineProperty(module.exports, "__esModule", { value: true });
