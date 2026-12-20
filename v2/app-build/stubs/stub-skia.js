"use strict";
// SevynOS W7 — `@shopify/react-native-skia` subset over the host
// Byte-identical copy in v2/app-build/stubs/ (user apps import
// the same implementation Tokrah does).
// painter. Keeps the stub-skia.js name (metro mapping); no longer
// inert. There is no native Skia JSI module on SevynOS, so this
// implements the surface Tokrah's editor imports in JS:
//
//   * Canvas renders its drawing primitives as absolutely
//     positioned RN views/text/images — the host painter (CPU +
//     GPU presenter) does the actual painting, including linear
//     and radial gradients via backgroundImage and border-radius
//     clipping. Rect/RoundedRect/Circle/Oval/Fill/Text/Image/
//     Group paint for real on screen; Path paints its real
//     geometry (scanline fill bars + rotated stroke segments,
//     gradient-sampled per bar/segment — S3, was bounds-only).
//   * Path records real commands: bounds, toSVGString, copy,
//     countPoints, contains (bbox) are computed, not faked.
//   * Paint records color/style/stroke state with getters.
//   * useCanvasRef().current.makeImageSnapshot() CPU-rasterizes
//     the recorded scene into a real PNG (pure-JS encoder, stored
//     deflate) with encodeToBase64(): rects/circles/ovals/path
//     fill+stroke, linear/radial gradient fills sampled per
//     pixel, text via a built-in 3x5 stroke-pixel font (snapshot
//     text is legible but not host-font-identical — named limit),
//     and images that carry decoded pixels (Skia.Image.
//     MakeImageFromEncoded PNG-decodes in JS; useImage images
//     paint on screen via the host but their pixels are not in
//     the snapshot — named limit).
//   * Skia.Color parses hex/rgb/rgba/named colors to [r,g,b,a].
//   * useImage resolves an {uri,width,height} image (host
//     Image.getSize when available); useFont returns a real font
//     handle the Text primitive paints with. Image primitive
//     accepts an {uri} image prop too.
const React = require("react");
const { View, Text: RNText, Image: RNImage } = require("react-native");

// ---- color ------------------------------------------------------
const NAMED = {
  black: [0, 0, 0, 1],
  white: [1, 1, 1, 1],
  red: [1, 0, 0, 1],
  green: [0, 0.5, 0, 1],
  blue: [0, 0, 1, 1],
  yellow: [1, 1, 0, 1],
  transparent: [0, 0, 0, 0],
  gray: [0.5, 0.5, 0.5, 1],
  grey: [0.5, 0.5, 0.5, 1],
  orange: [1, 0.65, 0, 1],
  purple: [0.5, 0, 0.5, 1],
  pink: [1, 0.75, 0.8, 1],
};
function parseColor(input) {
  if (Array.isArray(input) || input instanceof Float32Array)
    return [
      input[0] || 0,
      input[1] || 0,
      input[2] || 0,
      input[3] === undefined ? 1 : input[3],
    ];
  if (typeof input === "number") {
    return [
      ((input >> 16) & 255) / 255,
      ((input >> 8) & 255) / 255,
      (input & 255) / 255,
      ((input >>> 24) & 255) / 255 || 1,
    ];
  }
  if (typeof input !== "string") return [0, 0, 0, 1];
  const s = input.trim().toLowerCase();
  if (NAMED[s]) return NAMED[s].slice();
  const hex = s.match(/^#([0-9a-f]{3,8})$/);
  if (hex) {
    let h = hex[1];
    if (h.length === 3 || h.length === 4)
      h = h
        .split("")
        .map((c) => c + c)
        .join("");
    if (h.length === 6) h += "ff";
    if (h.length === 8)
      return [
        parseInt(h.slice(0, 2), 16) / 255,
        parseInt(h.slice(2, 4), 16) / 255,
        parseInt(h.slice(4, 6), 16) / 255,
        parseInt(h.slice(6, 8), 16) / 255,
      ];
  }
  const rgb = s.match(/^rgba?\(([^)]+)\)$/);
  if (rgb) {
    const parts = rgb[1].split(",").map((p) => parseFloat(p));
    return [
      parts[0] / 255,
      parts[1] / 255,
      parts[2] / 255,
      parts[3] === undefined ? 1 : parts[3],
    ];
  }
  return [0, 0, 0, 1];
}
function cssColor(input, opacity) {
  const [r, g, b, a] = parseColor(input);
  const alpha = a * (opacity === undefined ? 1 : opacity);
  return `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},${alpha})`;
}

// ---- Path -------------------------------------------------------
function makePath(commands) {
  const cmds = commands ? commands.slice() : [];
  const path = { _cmds: cmds };
  const rec =
    (op) =>
    (...args) => {
      cmds.push([op, ...args]);
      return path;
    };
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
    "close",
    "offset",
    "transform",
    "setFillType",
    "setIsVolatile",
    "simplify",
    "op",
    "stroke",
  ])
    path[m] = rec(m);
  path.addPath = (other) => {
    if (other && other._cmds) cmds.push(...other._cmds);
    return path;
  };
  path.reset = () => {
    cmds.length = 0;
    return path;
  };
  path.rewind = path.reset;
  path.points = () => {
    const pts = [];
    for (const [op, ...a] of cmds) {
      if (op === "moveTo" || op === "lineTo") pts.push([a[0], a[1]]);
      else if (op === "quadTo" || op === "conicTo") pts.push([a[2], a[3]]);
      else if (op === "cubicTo") pts.push([a[4], a[5]]);
      else if (op === "addRect" || op === "addOval") {
        const r = a[0] || {};
        pts.push(
          [r.x || 0, r.y || 0],
          [(r.x || 0) + (r.width || 0), (r.y || 0) + (r.height || 0)],
        );
      } else if (op === "addCircle")
        pts.push([a[0] - a[2], a[1] - a[2]], [a[0] + a[2], a[1] + a[2]]);
    }
    return pts;
  };
  path.getBounds = () => {
    const pts = path.points();
    if (!pts.length) return { x: 0, y: 0, width: 0, height: 0 };
    const xs = pts.map((p) => p[0]),
      ys = pts.map((p) => p[1]);
    const x = Math.min(...xs),
      y = Math.min(...ys);
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
  };
  path.countPoints = () => path.points().length;
  path.isEmpty = () => cmds.length === 0;
  path.contains = (x, y) => {
    const b = path.getBounds();
    return x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height;
  };
  path.getPoint = (i) => {
    const pts = path.points();
    const p = pts[Math.max(0, Math.min(i || 0, pts.length - 1))] || [0, 0];
    return { x: p[0], y: p[1] };
  };
  path.toSVGString = () =>
    cmds
      .map(([op, ...a]) => {
        if (op === "moveTo") return `M${a[0]} ${a[1]}`;
        if (op === "lineTo") return `L${a[0]} ${a[1]}`;
        if (op === "quadTo") return `Q${a[0]} ${a[1]} ${a[2]} ${a[3]}`;
        if (op === "cubicTo") return `C${a.join(" ")}`;
        if (op === "close") return "Z";
        return "";
      })
      .filter(Boolean)
      .join(" ");
  path.copy = () => makePath(cmds);
  path.equals = (other) => !!other && path.toSVGString() === other.toSVGString();
  return path;
}

// ---- Paint ------------------------------------------------------
function makePaint() {
  const state = { color: [0, 0, 0, 1], alpha: 1, style: 0, strokeWidth: 1 };
  const paint = { _state: state };
  paint.setColor = (c) => {
    state.color = parseColor(c);
    return paint;
  };
  paint.setAlphaf = (a) => {
    state.alpha = a;
    return paint;
  };
  paint.setStyle = (s) => {
    state.style = s;
    return paint;
  };
  paint.setStrokeWidth = (w) => {
    state.strokeWidth = w;
    return paint;
  };
  paint.setShader = (shader) => {
    state.shader = shader && shader._gradient ? shader._gradient : null;
    return paint;
  };
  for (const m of [
    "setStrokeCap",
    "setStrokeJoin",
    "setStrokeMiter",
    "setAntiAlias",
    "setBlendMode",
    "setColorFilter",
    "setImageFilter",
    "setMaskFilter",
    "setPathEffect",
  ])
    paint[m] = () => paint;
  paint.getColor = () => state.color.slice();
  paint.getAlphaf = () => state.alpha;
  paint.getStyle = () => state.style;
  paint.getStrokeWidth = () => state.strokeWidth;
  paint.reset = () => {
    Object.assign(state, { color: [0, 0, 0, 1], alpha: 1, style: 0, strokeWidth: 1 });
    return paint;
  };
  paint.copy = () => {
    const p = makePaint();
    Object.assign(p._state, state);
    return p;
  };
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

// Flatten recorded path commands to subpaths of points (curves
// sampled, rects/ovals/circles/arcs expanded). Shared by the
// on-screen Path paint and the snapshot rasterizer so both draw
// the same geometry.
function flattenPath(path) {
  const subs = [];
  let pts = null;
  let cx = 0,
    cy = 0,
    sx = 0,
    sy = 0;
  const start = (x, y) => {
    pts = [[x, y]];
    subs.push(pts);
    sx = x;
    sy = y;
    cx = x;
    cy = y;
  };
  const line = (x, y) => {
    if (!pts) start(cx, cy);
    pts.push([x, y]);
    cx = x;
    cy = y;
  };
  for (const [op, ...a] of (path && path._cmds) || []) {
    if (op === "moveTo") start(a[0], a[1]);
    else if (op === "lineTo") line(a[0], a[1]);
    else if (op === "quadTo" || op === "conicTo") {
      const x0 = cx,
        y0 = cy;
      for (let t = 1; t <= 10; t++) {
        const u = t / 10,
          v = 1 - u;
        line(
          v * v * x0 + 2 * v * u * a[0] + u * u * a[2],
          v * v * y0 + 2 * v * u * a[1] + u * u * a[3],
        );
      }
    } else if (op === "cubicTo") {
      const x0 = cx,
        y0 = cy;
      for (let t = 1; t <= 12; t++) {
        const u = t / 12,
          v = 1 - u;
        line(
          v * v * v * x0 + 3 * v * v * u * a[0] + 3 * v * u * u * a[2] + u * u * u * a[4],
          v * v * v * y0 + 3 * v * v * u * a[1] + 3 * v * u * u * a[3] + u * u * u * a[5],
        );
      }
    } else if (op === "arcTo") {
      // arcTo(rx, ry, xAxisRotate, largeArc, sweep, x, y) — or
      // the oval form arcTo(oval, startAngle, sweepAngle, force).
      if (a[0] && typeof a[0] === "object") {
        const o = a[0];
        const ccx = (o.x || 0) + (o.width || 0) / 2;
        const ccy = (o.y || 0) + (o.height || 0) / 2;
        const startA = ((a[1] || 0) * Math.PI) / 180;
        const sweepA = ((a[2] || 0) * Math.PI) / 180;
        const steps = Math.max(4, Math.round(Math.abs(sweepA) / (Math.PI / 16)));
        for (let t = 0; t <= steps; t++) {
          const ang = startA + (sweepA * t) / steps;
          const x = ccx + (Math.cos(ang) * (o.width || 0)) / 2;
          const y = ccy + (Math.sin(ang) * (o.height || 0)) / 2;
          if (t === 0 && a[3]) start(x, y);
          else line(x, y);
        }
      } else {
        line(a[5], a[6]);
      }
    } else if (op === "addRect" || op === "addRRect") {
      const r = (a[0] && a[0].rect) || a[0] || {};
      const x = r.x || 0,
        y = r.y || 0,
        w = r.width || 0,
        h = r.height || 0;
      start(x, y);
      line(x + w, y);
      line(x + w, y + h);
      line(x, y + h);
      line(x, y);
    } else if (op === "addOval" || op === "addCircle" || op === "addArc") {
      let ccx,
        ccy,
        rx,
        ry,
        a0 = 0,
        a1 = Math.PI * 2;
      if (op === "addCircle") {
        ccx = a[0];
        ccy = a[1];
        rx = ry = a[2];
      } else {
        const o = a[0] || {};
        ccx = (o.x || 0) + (o.width || 0) / 2;
        ccy = (o.y || 0) + (o.height || 0) / 2;
        rx = (o.width || 0) / 2;
        ry = (o.height || 0) / 2;
        if (op === "addArc") {
          a0 = ((a[1] || 0) * Math.PI) / 180;
          a1 = a0 + ((a[2] || 0) * Math.PI) / 180;
        }
      }
      const steps = 32;
      for (let t = 0; t <= steps; t++) {
        const ang = a0 + ((a1 - a0) * t) / steps;
        const x = ccx + Math.cos(ang) * rx;
        const y = ccy + Math.sin(ang) * ry;
        if (t === 0) start(x, y);
        else line(x, y);
      }
    } else if (op === "close") {
      if (pts) line(sx, sy);
    } else if (op === "offset") {
      for (const sub of subs)
        for (const pt of sub) {
          pt[0] += a[0] || 0;
          pt[1] += a[1] || 0;
        }
      cx += a[0] || 0;
      cy += a[1] || 0;
    }
    // transform/setFillType/simplify/op/stroke: recorded state
    // with no geometry effect here (named limit for transform
    // matrices and boolean ops).
  }
  return subs;
}

// Gradient descriptor from a declarative gradient child or a
// Paint shader: {kind, stops:[{offset,rgba}], x1,y1,x2,y2 |
// cx,cy,r}. Colours may be CSS strings or Skia Color arrays.
function gradientStops(colors, positions) {
  const cols = (colors || ["#000000"]).map((c) => parseColor(c));
  return cols.map((rgba, i) => ({
    offset:
      positions && positions[i] !== undefined
        ? positions[i]
        : cols.length > 1
          ? i / (cols.length - 1)
          : 0,
    rgba,
  }));
}
function sampleStops(stops, t) {
  if (!stops.length) return [0, 0, 0, 0];
  if (t <= stops[0].offset) return stops[0].rgba;
  const last = stops[stops.length - 1];
  if (t >= last.offset) return last.rgba;
  for (let i = 1; i < stops.length; i++) {
    if (t < stops[i].offset) {
      const a = stops[i - 1],
        b = stops[i];
      const span = b.offset - a.offset;
      const f = span > 0 ? (t - a.offset) / span : 1;
      const alpha = a.rgba[3] + (b.rgba[3] - a.rgba[3]) * f;
      if (alpha <= 0) return [0, 0, 0, 0];
      return [0, 1, 2]
        .map(
          (c) =>
            (a.rgba[c] * a.rgba[3] +
              (b.rgba[c] * b.rgba[3] - a.rgba[c] * a.rgba[3]) * f) /
            alpha,
        )
        .concat([alpha]);
    }
  }
  return last.rgba;
}
function gradientOf(props) {
  const kids = Array.isArray(props.children) ? props.children : [props.children];
  for (const kid of kids) {
    if (!kid || !kid.type) continue;
    const kind = kid.type._skiaKind;
    const p = kid.props || {};
    if (kind === "linearGradient") {
      const start = p.start || { x: 0, y: 0 };
      const end = p.end || { x: 0, y: 100 };
      return {
        kind: "linear",
        stops: gradientStops(p.colors, p.positions),
        x1: start.x || 0,
        y1: start.y || 0,
        x2: end.x || 0,
        y2: end.y || 0,
      };
    }
    if (kind === "radialGradient") {
      const c = p.c || { x: 0, y: 0 };
      return {
        kind: "radial",
        stops: gradientStops(p.colors, p.positions),
        cx: c.x || 0,
        cy: c.y || 0,
        r: p.r || 0,
      };
    }
  }
  if (props.paint && props.paint._state && props.paint._state.shader)
    return props.paint._state.shader;
  return null;
}
function gradientT(geo, x, y) {
  if (geo.kind === "linear") {
    const dx = geo.x2 - geo.x1,
      dy = geo.y2 - geo.y1;
    const lenSq = dx * dx + dy * dy;
    return lenSq > 0 ? ((x - geo.x1) * dx + (y - geo.y1) * dy) / lenSq : 1;
  }
  return geo.r > 0 ? Math.hypot(x - geo.cx, y - geo.cy) / geo.r : 1;
}
function gradientColorAt(geo, x, y, opacity) {
  const c = sampleStops(geo.stops, gradientT(geo, x, y)).slice();
  c[3] *= opacity === undefined ? 1 : opacity;
  return c;
}
function gradientCss(geo, box, opacity) {
  const stops = geo.stops
    .map((s) => `${cssColor(s.rgba, opacity)} ${Math.round(s.offset * 1000) / 10}%`)
    .join(", ");
  if (geo.kind === "linear") {
    const dx = geo.x2 - geo.x1,
      dy = geo.y2 - geo.y1;
    const angle = (Math.atan2(dx, -dy) * 180) / Math.PI;
    return `linear-gradient(${Math.round(angle * 10) / 10}deg, ${stops})`;
  }
  const cxp = box.width > 0 ? ((geo.cx - box.x) / box.width) * 100 : 50;
  const cyp = box.height > 0 ? ((geo.cy - box.y) / box.height) * 100 : 50;
  const rxp = box.width > 0 ? (geo.r / box.width) * 100 : 50;
  const ryp = box.height > 0 ? (geo.r / box.height) * 100 : 50;
  return `radial-gradient(ellipse ${rxp}% ${ryp}% at ${cxp}% ${cyp}%, ${stops})`;
}

// ---- scene recording for snapshots ------------------------------
// Canvas walks its element tree each render and records draw ops
// in canvas coordinates; makeImageSnapshot rasterizes them.
function recordScene(children, ox, oy, ops) {
  const walk = (child, dx, dy) => {
    if (!child || typeof child !== "object") return;
    if (Array.isArray(child)) {
      child.forEach((c) => walk(c, dx, dy));
      return;
    }
    const p = child.props || {};
    const kind = child.type && child.type._skiaKind;
    if (kind === "group") {
      const t = transformOf(p);
      (Array.isArray(p.children) ? p.children : [p.children]).forEach((c) =>
        walk(c, dx + t.x, dy + t.y),
      );
      return;
    }
    if (kind && kind !== "linearGradient" && kind !== "radialGradient")
      ops.push({ kind, props: p, dx, dy, gradient: gradientOf(p) });
    if (p.children && kind !== "group")
      (Array.isArray(p.children) ? p.children : [p.children]).forEach((c) =>
        walk(c, dx, dy),
      );
  };
  walk(children, ox, oy);
  return ops;
}
function transformOf(p) {
  let x = 0,
    y = 0;
  const t = p && p.transform;
  if (Array.isArray(t))
    for (const item of t) {
      if (item.translateX) x += item.translateX;
      if (item.translateY) y += item.translateY;
      if (item.translate) {
        x += item.translate[0] || 0;
        y += item.translate[1] || 0;
      }
    }
  return { x, y };
}

// 3x5 pixel font for snapshot text (uppercase/digits/punct;
// lowercase renders as small caps). Snapshot text is legible but
// not host-font-identical — the named limit in the header.
const FONT3x5 = {
  A: "010101111101101",
  B: "110101110101110",
  C: "011100100100011",
  D: "110101101101110",
  E: "111100110100111",
  F: "111100110100100",
  G: "011100101101011",
  H: "101101111101101",
  I: "111010010010111",
  J: "001001001101010",
  K: "101101110101101",
  L: "100100100100111",
  M: "101111111101101",
  N: "101111111111101",
  O: "010101101101010",
  P: "110101110100100",
  Q: "010101101010001",
  R: "110101110101101",
  S: "011100010001110",
  T: "111010010010010",
  U: "101101101101111",
  V: "101101101101010",
  W: "101101111111101",
  X: "101101010101101",
  Y: "101101010010010",
  Z: "111001010100111",
  0: "111101101101111",
  1: "010110010010111",
  2: "110001010100111",
  3: "110001010001110",
  4: "101101111001001",
  5: "111100110001110",
  6: "011100110101010",
  7: "111001010010010",
  8: "010101010101010",
  9: "010101011001110",
  " ": "000000000000000",
  ".": "000000000000010",
  ",": "000000000010100",
  "!": "010010010000010",
  "?": "110001010000010",
  "-": "000000111000000",
  _: "000000000000111",
  ":": "000010000010000",
  "/": "001001010100100",
  "(": "001010010010001",
  ")": "100010010010100",
  "+": "000010111010000",
  "=": "000111000111000",
  "%": "101001010100101",
  "@": "010101111100011",
  "#": "101111101111101",
  "'": "010010000000000",
  '"': "101101000000000",
  "&": "010101010101011",
  "*": "101010101000000",
};

// ---- CPU raster + PNG -------------------------------------------
function rasterize(ops, width, height) {
  const px = new Uint8Array(width * height * 4);
  const blend = (x, y, [r, g, b, a]) => {
    if (x < 0 || y < 0 || x >= width || y >= height || a <= 0) return;
    const i = (y * width + x) * 4;
    const da = px[i + 3] / 255;
    const outA = a + da * (1 - a);
    if (outA <= 0) return;
    for (let c = 0; c < 3; c++) {
      const src = [r, g, b][c] * 255;
      px[i + c] = Math.round((src * a + px[i + c] * da * (1 - a)) / outA);
    }
    px[i + 3] = Math.round(outA * 255);
  };
  const fillRect = (x, y, w, h, color) => {
    for (let yy = Math.floor(y); yy < y + h; yy++)
      for (let xx = Math.floor(x); xx < x + w; xx++) blend(xx, yy, color);
  };
  const fillEllipse = (cx, cy, rx, ry, color) => {
    for (let yy = Math.floor(cy - ry); yy <= cy + ry; yy++)
      for (let xx = Math.floor(cx - rx); xx <= cx + rx; xx++) {
        const nx = (xx - cx) / (rx || 1),
          ny = (yy - cy) / (ry || 1);
        if (nx * nx + ny * ny <= 1) blend(xx, yy, color);
      }
  };
  const fillPolygon = (pts, color) => {
    if (pts.length < 3) return;
    const ys = pts.map((p) => p[1]);
    for (let y = Math.floor(Math.min(...ys)); y <= Math.max(...ys); y++) {
      const nodes = [];
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const [xi, yi] = pts[i],
          [xj, yj] = pts[j];
        if (yi > y !== yj > y) nodes.push(xi + ((y - yi) / (yj - yi)) * (xj - xi));
      }
      nodes.sort((a, b) => a - b);
      for (let n = 0; n + 1 < nodes.length; n += 2)
        for (let x = Math.ceil(nodes[n]); x <= nodes[n + 1]; x++) blend(x, y, color);
    }
  };
  const strokeSegment = (x1, y1, x2, y2, sw, colorAt) => {
    const minX = Math.floor(Math.min(x1, x2) - sw);
    const maxX = Math.ceil(Math.max(x1, x2) + sw);
    const minY = Math.floor(Math.min(y1, y2) - sw);
    const maxY = Math.ceil(Math.max(y1, y2) + sw);
    const dxs = x2 - x1,
      dys = y2 - y1;
    const lenSq = dxs * dxs + dys * dys;
    for (let y = minY; y <= maxY; y++)
      for (let x = minX; x <= maxX; x++) {
        let t = lenSq > 0 ? ((x - x1) * dxs + (y - y1) * dys) / lenSq : 0;
        t = Math.max(0, Math.min(1, t));
        const dist = Math.hypot(x - (x1 + dxs * t), y - (y1 + dys * t));
        if (dist <= sw / 2) blend(x, y, colorAt(x, y));
      }
  };
  for (const { kind, props: p, dx, dy, gradient } of ops) {
    const opacity = p.opacity === undefined ? 1 : p.opacity;
    const baseColor = parseColor(p.color || "#000000");
    baseColor[3] *= opacity;
    const colorAt = gradient
      ? (x, y) => gradientColorAt(gradient, x - dx, y - dy, opacity)
      : () => baseColor;
    const color = baseColor;
    const stroke = p.style === "stroke" || p.style === 1;
    const fillRectC = (x, y, w, h) => {
      for (let yy = Math.floor(y); yy < y + h; yy++)
        for (let xx = Math.floor(x); xx < x + w; xx++) blend(xx, yy, colorAt(xx, yy));
    };
    if (kind === "fill") fillRectC(0, 0, width, height);
    else if (kind === "rect" || kind === "roundedRect") {
      const r = p.rect || p;
      const x = (r.x || 0) + dx,
        y = (r.y || 0) + dy;
      const w = r.width || 0,
        h = r.height || 0;
      const radius =
        kind === "roundedRect"
          ? typeof p.r === "number"
            ? p.r
            : (p.r && p.r.x) || 0
          : 0;
      if (stroke) {
        const sw = p.strokeWidth || 1;
        fillRectC(x, y, w, sw);
        fillRectC(x, y + h - sw, w, sw);
        fillRectC(x, y, sw, h);
        fillRectC(x + w - sw, y, sw, h);
      } else if (radius > 0) {
        for (let yy = Math.floor(y); yy < y + h; yy++)
          for (let xx = Math.floor(x); xx < x + w; xx++) {
            const qx = Math.max(x + radius - xx, 0, xx - (x + w - radius));
            const qy = Math.max(y + radius - yy, 0, yy - (y + h - radius));
            if (Math.hypot(qx, qy) <= radius) blend(xx, yy, colorAt(xx, yy));
          }
      } else fillRectC(x, y, w, h);
    } else if (kind === "circle") {
      const cx = (p.c ? p.c.x : p.cx || 0) + dx,
        cy = (p.c ? p.c.y : p.cy || 0) + dy;
      const r = p.r || 0;
      if (stroke) {
        const sw = p.strokeWidth || 1;
        for (let yy = Math.floor(cy - r - sw); yy <= cy + r + sw; yy++)
          for (let xx = Math.floor(cx - r - sw); xx <= cx + r + sw; xx++)
            if (Math.abs(Math.hypot(xx - cx, yy - cy) - r) <= sw / 2)
              blend(xx, yy, colorAt(xx, yy));
      } else {
        for (let yy = Math.floor(cy - r); yy <= cy + r; yy++)
          for (let xx = Math.floor(cx - r); xx <= cx + r; xx++) {
            const nx = (xx - cx) / (r || 1),
              ny = (yy - cy) / (r || 1);
            if (nx * nx + ny * ny <= 1) blend(xx, yy, colorAt(xx, yy));
          }
      }
    } else if (kind === "oval") {
      const r = p.rect || p;
      const cx = (r.x || 0) + dx + (r.width || 0) / 2;
      const cy = (r.y || 0) + dy + (r.height || 0) / 2;
      const rx = (r.width || 0) / 2,
        ry = (r.height || 0) / 2;
      for (let yy = Math.floor(cy - ry); yy <= cy + ry; yy++)
        for (let xx = Math.floor(cx - rx); xx <= cx + rx; xx++) {
          const nx = (xx - cx) / (rx || 1),
            ny = (yy - cy) / (ry || 1);
          const d = nx * nx + ny * ny;
          if (
            stroke
              ? Math.abs(Math.sqrt(d) - 1) * Math.min(rx, ry) <= (p.strokeWidth || 1) / 2
              : d <= 1
          )
            blend(xx, yy, colorAt(xx, yy));
        }
    } else if (kind === "path" && p.path) {
      const subs = flattenPath(p.path).map((sub) =>
        sub.map(([x, y]) => [x + dx, y + dy]),
      );
      if (stroke) {
        const sw = p.strokeWidth || 1;
        for (const sub of subs)
          for (let i = 0; i + 1 < sub.length; i++)
            strokeSegment(
              sub[i][0],
              sub[i][1],
              sub[i + 1][0],
              sub[i + 1][1],
              sw,
              colorAt,
            );
      } else {
        for (const sub of subs) {
          if (sub.length < 3) continue;
          const ys = sub.map((q) => q[1]);
          for (let y = Math.floor(Math.min(...ys)); y <= Math.max(...ys); y++) {
            const nodes = [];
            for (let i = 0, j = sub.length - 1; i < sub.length; j = i++) {
              const [xi, yi] = sub[i],
                [xj, yj] = sub[j];
              if (yi > y !== yj > y) nodes.push(xi + ((y - yi) / (yj - yi)) * (xj - xi));
            }
            nodes.sort((a, b) => a - b);
            for (let n = 0; n + 1 < nodes.length; n += 2)
              for (let x = Math.ceil(nodes[n]); x <= nodes[n + 1]; x++)
                blend(x, y, colorAt(x, y));
          }
        }
      }
    } else if (kind === "points") {
      const sw = p.strokeWidth || 2;
      for (const pt of p.points || [])
        fillRectC((pt.x || 0) + dx - sw / 2, (pt.y || 0) + dy - sw / 2, sw, sw);
    } else if (kind === "text") {
      const size = p.font && p.font.getSize ? p.font.getSize() : p.fontSize || 14;
      const scale = Math.max(1, Math.round(size / 5));
      const text = String(p.text || "").toUpperCase();
      let penX = (p.x || 0) + dx;
      const baseY = (p.y || 0) + dy;
      for (const ch of text) {
        const glyph = FONT3x5[ch] || FONT3x5["?"];
        for (let row = 0; row < 5; row++)
          for (let col = 0; col < 3; col++)
            if (glyph[row * 3 + col] === "1")
              fillRectC(
                penX + col * scale,
                baseY - 5 * scale + row * scale,
                scale,
                scale,
              );
        penX += 4 * scale;
      }
    } else if (kind === "image") {
      const img = p.image;
      const pixels = img && img._pixels;
      if (pixels && img.width && img.height) {
        const dw = p.width || img.width,
          dh = p.height || img.height;
        const ox = (p.x || 0) + dx,
          oy = (p.y || 0) + dy;
        for (let yy = 0; yy < dh; yy++)
          for (let xx = 0; xx < dw; xx++) {
            const sx = Math.min(img.width - 1, Math.floor((xx / dw) * img.width));
            const sy = Math.min(img.height - 1, Math.floor((yy / dh) * img.height));
            const i = (sy * img.width + sx) * 4;
            blend(Math.round(ox + xx), Math.round(oy + yy), [
              pixels[i] / 255,
              pixels[i + 1] / 255,
              pixels[i + 2] / 255,
              (pixels[i + 3] / 255) * opacity,
            ]);
          }
      }
      // URI images paint on screen via the host; their pixels
      // are not decoded in JS (named limit).
    }
  }
  return px;
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function adler32(bytes) {
  let a = 1,
    b = 0;
  for (const byte of bytes) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}
function pngEncode(px, width, height) {
  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width * 4)] = 0;
    raw.set(px.subarray(y * width * 4, (y + 1) * width * 4), y * (1 + width * 4) + 1);
  }
  // zlib stream of stored (uncompressed) deflate blocks.
  const blocks = [];
  for (let off = 0; off < raw.length; off += 65535) {
    const chunk = raw.subarray(off, Math.min(off + 65535, raw.length));
    const last = off + chunk.length >= raw.length ? 1 : 0;
    blocks.push(
      Uint8Array.from([
        last,
        chunk.length & 255,
        chunk.length >> 8,
        ~chunk.length & 255,
        (~chunk.length >> 8) & 255,
      ]),
      chunk,
    );
  }
  const adler = adler32(raw);
  const idat = concat([
    Uint8Array.from([0x78, 0x01]),
    ...blocks,
    Uint8Array.from([adler >>> 24, adler >> 16, adler >> 8, adler]),
  ]);
  const chunk = (type, data) => {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 6; // 8-bit RGBA
  return concat([
    Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", new Uint8Array(0)),
  ]);
}
function concat(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
function base64(bytes) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i],
      b = bytes[i + 1] || 0,
      c = bytes[i + 2] || 0;
    out +=
      chars[a >> 2] +
      chars[((a & 3) << 4) | (b >> 4)] +
      (i + 1 < bytes.length ? chars[((b & 15) << 2) | (c >> 6)] : "=") +
      (i + 2 < bytes.length ? chars[c & 63] : "=");
  }
  return out;
}

function base64Decode(b64) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const clean = String(b64 || "").replace(/[^A-Za-z0-9+/=]/g, "");
  const out = [];
  for (let i = 0; i < clean.length; i += 4) {
    const a = chars.indexOf(clean[i]);
    const b = chars.indexOf(clean[i + 1]);
    const c = clean[i + 2] === "=" ? -1 : chars.indexOf(clean[i + 2]);
    const d = clean[i + 3] === "=" ? -1 : chars.indexOf(clean[i + 3]);
    out.push((a << 2) | (b >> 4));
    if (c >= 0) out.push(((b & 15) << 4) | (c >> 2));
    if (d >= 0) out.push(((c & 3) << 6) | d);
  }
  return Uint8Array.from(out);
}
// DEFLATE inflate (RFC 1951) — enough for PNG IDAT (zlib wrapper
// skipped by caller). Real decoder, no fake pixels.
function inflate(data) {
  let bitPos = 0;
  const bit = () => {
    const v = (data[bitPos >> 3] >> (bitPos & 7)) & 1;
    bitPos++;
    return v;
  };
  const bits = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++) v |= bit() << i;
    return v;
  };
  const huffman = (lengths) => {
    const maxBits = Math.max(...lengths);
    const blCount = new Array(maxBits + 1).fill(0);
    for (const l of lengths) if (l) blCount[l]++;
    const nextCode = new Array(maxBits + 1).fill(0);
    let code = 0;
    for (let b = 1; b <= maxBits; b++) {
      code = (code + blCount[b - 1]) << 1;
      nextCode[b] = code;
    }
    const table = new Map();
    lengths.forEach((l, sym) => {
      if (l) table.set(l + ":" + nextCode[l]++, sym);
    });
    return () => {
      let cur = 0;
      for (let l = 1; l <= maxBits; l++) {
        cur = (cur << 1) | bit();
        const sym = table.get(l + ":" + cur);
        if (sym !== undefined) return sym;
      }
      throw new Error("bad huffman code");
    };
  };
  const LEN_BASE = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99,
    115, 131, 163, 195, 227, 258,
  ];
  const LEN_EXTRA = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
  ];
  const DIST_BASE = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025,
    1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
  ];
  const DIST_EXTRA = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12,
    12, 13, 13,
  ];
  const out = [];
  let final = 0;
  while (!final) {
    final = bit();
    const type = bits(2);
    if (type === 0) {
      bitPos = Math.ceil(bitPos / 8) * 8;
      const len = data[bitPos / 8] | (data[bitPos / 8 + 1] << 8);
      bitPos += 32;
      for (let i = 0; i < len; i++) out.push(data[bitPos / 8 + i]);
      bitPos += len * 8;
    } else {
      let litDecode, distDecode;
      if (type === 1) {
        const litLen = [];
        for (let i = 0; i < 288; i++)
          litLen.push(i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8);
        litDecode = huffman(litLen);
        distDecode = huffman(new Array(32).fill(5));
      } else if (type === 2) {
        const hlit = bits(5) + 257;
        const hdist = bits(5) + 1;
        const hclen = bits(4) + 4;
        const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
        const codeLen = new Array(19).fill(0);
        for (let i = 0; i < hclen; i++) codeLen[order[i]] = bits(3);
        const codeDecode = huffman(codeLen);
        const lengths = [];
        while (lengths.length < hlit + hdist) {
          const sym = codeDecode();
          if (sym < 16) lengths.push(sym);
          else if (sym === 16) {
            const prev = lengths[lengths.length - 1];
            const rep = 3 + bits(2);
            for (let i = 0; i < rep; i++) lengths.push(prev);
          } else if (sym === 17) {
            const rep = 3 + bits(3);
            for (let i = 0; i < rep; i++) lengths.push(0);
          } else {
            const rep = 11 + bits(7);
            for (let i = 0; i < rep; i++) lengths.push(0);
          }
        }
        litDecode = huffman(lengths.slice(0, hlit));
        distDecode = huffman(lengths.slice(hlit));
      } else {
        throw new Error("bad deflate block type");
      }
      for (;;) {
        const sym = litDecode();
        if (sym < 256) out.push(sym);
        else if (sym === 256) break;
        else {
          const li = sym - 257;
          const len = LEN_BASE[li] + bits(LEN_EXTRA[li]);
          const di = distDecode();
          const dist = DIST_BASE[di] + bits(DIST_EXTRA[di]);
          for (let i = 0; i < len; i++) out.push(out[out.length - dist]);
        }
      }
    }
  }
  return Uint8Array.from(out);
}
// PNG decode: 8-bit RGBA/RGB/gray/palette, non-interlaced (the
// shapes snapshots and Tokrah assets use). Interlaced/16-bit
// return null honestly.
function decodePng(bytes) {
  try {
    if (!bytes || bytes.length < 8) return null;
    const sig = [137, 80, 78, 71, 13, 10, 26, 10];
    for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) return null;
    let off = 8;
    let width = 0,
      height = 0,
      bitDepth = 0,
      colorType = 0,
      interlace = 0;
    let palette = null,
      trns = null;
    const idat = [];
    while (off + 8 <= bytes.length) {
      const len =
        (bytes[off] << 24) |
        (bytes[off + 1] << 16) |
        (bytes[off + 2] << 8) |
        bytes[off + 3];
      const type = String.fromCharCode(
        bytes[off + 4],
        bytes[off + 5],
        bytes[off + 6],
        bytes[off + 7],
      );
      const data = bytes.subarray(off + 8, off + 8 + len);
      if (type === "IHDR") {
        width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
        height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
        bitDepth = data[8];
        colorType = data[9];
        interlace = data[12];
      } else if (type === "PLTE") palette = data;
      else if (type === "tRNS") trns = data;
      else if (type === "IDAT") idat.push(data);
      else if (type === "IEND") break;
      off += 12 + len;
    }
    if (!width || !height || bitDepth !== 8 || interlace !== 0) return null;
    const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
    if (!channels) return null;
    const zlib = concat(idat);
    const raw = inflate(zlib.subarray(2)); // skip zlib header
    const stride = width * channels;
    const rows = new Uint8Array(height * stride);
    for (let y = 0; y < height; y++) {
      const filter = raw[y * (stride + 1)];
      const rowIn = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
      const rowOut = rows.subarray(y * stride, (y + 1) * stride);
      const prev = y > 0 ? rows.subarray((y - 1) * stride, y * stride) : null;
      for (let x = 0; x < stride; x++) {
        const a = x >= channels ? rowOut[x - channels] : 0;
        const b = prev ? prev[x] : 0;
        const c = prev && x >= channels ? prev[x - channels] : 0;
        let v = rowIn[x];
        if (filter === 1) v = (v + a) & 255;
        else if (filter === 2) v = (v + b) & 255;
        else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
        else if (filter === 4) {
          const pa = Math.abs(b - c),
            pb = Math.abs(a - c),
            pc = Math.abs(a + b - 2 * c);
          v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
        }
        rowOut[x] = v;
      }
    }
    const pixels = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const src = i * channels;
      const dst = i * 4;
      if (colorType === 6) pixels.set(rows.subarray(src, src + 4), dst);
      else if (colorType === 2) {
        pixels.set(rows.subarray(src, src + 3), dst);
        pixels[dst + 3] = 255;
      } else if (colorType === 0) {
        pixels[dst] = pixels[dst + 1] = pixels[dst + 2] = rows[src];
        pixels[dst + 3] = 255;
      } else if (colorType === 4) {
        pixels[dst] = pixels[dst + 1] = pixels[dst + 2] = rows[src];
        pixels[dst + 3] = rows[src + 1];
      } else if (colorType === 3 && palette) {
        const idx = rows[src] * 3;
        pixels[dst] = palette[idx] || 0;
        pixels[dst + 1] = palette[idx + 1] || 0;
        pixels[dst + 2] = palette[idx + 2] || 0;
        pixels[dst + 3] = trns && trns[rows[src]] !== undefined ? trns[rows[src]] : 255;
      }
    }
    return { width, height, pixels };
  } catch (e) {
    return null;
  }
}

// ---- components ---------------------------------------------------
function shapeStyle(p, box, radius) {
  const stroke = p.style === "stroke" || p.style === 1;
  const geo = gradientOf(p);
  const gradient = geo && !stroke ? gradientCss(geo, box, p.opacity) : null;
  const style = {
    position: "absolute",
    left: box.x,
    top: box.y,
    width: box.width,
    height: box.height,
    borderRadius: radius || 0,
    opacity: p.opacity,
  };
  if (stroke) {
    style.borderWidth = p.strokeWidth || 1;
    style.borderColor = cssColor(p.color || "#000000");
    style.backgroundColor = "transparent";
  } else if (gradient) style.backgroundImage = gradient;
  else style.backgroundColor = cssColor(p.color || "#000000");
  return style;
}
function primitive(kind, render) {
  const fn = (p) => render(p || {});
  fn._skiaKind = kind;
  return fn;
}
const Fill = primitive("fill", (p) =>
  React.createElement(View, {
    style: {
      position: "absolute",
      left: 0,
      top: 0,
      right: 0,
      bottom: 0,
      backgroundColor: cssColor(p.color || "#000000"),
      opacity: p.opacity,
    },
  }),
);
const Rect = primitive("rect", (p) => {
  const r = p.rect || p;
  return React.createElement(View, {
    style: shapeStyle(p, {
      x: r.x || 0,
      y: r.y || 0,
      width: r.width || 0,
      height: r.height || 0,
    }),
  });
});
const RoundedRect = primitive("roundedRect", (p) => {
  const r = p.rect || p;
  const radius = typeof p.r === "number" ? p.r : (p.r && p.r.x) || 0;
  return React.createElement(View, {
    style: shapeStyle(
      p,
      { x: r.x || 0, y: r.y || 0, width: r.width || 0, height: r.height || 0 },
      radius,
    ),
  });
});
const Circle = primitive("circle", (p) => {
  const cx = p.c ? p.c.x : p.cx || 0,
    cy = p.c ? p.c.y : p.cy || 0,
    r = p.r || 0;
  return React.createElement(View, {
    style: shapeStyle(p, { x: cx - r, y: cy - r, width: r * 2, height: r * 2 }, r),
  });
});
const Oval = primitive("oval", (p) => {
  const r = p.rect || p;
  return React.createElement(View, {
    style: shapeStyle(
      p,
      { x: r.x || 0, y: r.y || 0, width: r.width || 0, height: r.height || 0 },
      Math.min(r.width || 0, r.height || 0) / 2,
    ),
  });
});
const Path = primitive("path", (p) => {
  // Real geometry: scanline fill bars + rotated stroke segments
  // (the same flattening the snapshot rasterizer uses), gradient
  // sampled per bar/segment.
  const subs = flattenPath(p.path);
  const geo = gradientOf(p);
  const opacity = p.opacity === undefined ? 1 : p.opacity;
  const stroke = p.style === "stroke" || p.style === 1;
  const colorFor = (x, y) =>
    geo
      ? cssColor(gradientColorAt(geo, x, y, 1), opacity)
      : cssColor(p.color || "#000000", opacity);
  const els = [];
  let k = 0;
  if (!stroke) {
    for (const sub of subs) {
      if (sub.length < 3) continue;
      const ys = sub.map((q) => q[1]);
      const minY = Math.min(...ys),
        maxY = Math.max(...ys);
      const step = 2;
      for (let y = minY + step / 2; y < maxY; y += step) {
        const xs = [];
        for (let i = 0; i < sub.length; i++) {
          const a = sub[i],
            b = sub[(i + 1) % sub.length];
          if ((a[1] <= y && b[1] > y) || (b[1] <= y && a[1] > y))
            xs.push(a[0] + ((y - a[1]) / (b[1] - a[1])) * (b[0] - a[0]));
        }
        xs.sort((a, b) => a - b);
        for (let i = 0; i + 1 < xs.length; i += 2) {
          els.push(
            React.createElement(View, {
              key: "f" + k++,
              style: {
                position: "absolute",
                left: xs[i],
                top: y - step / 2,
                width: Math.max(0, xs[i + 1] - xs[i]),
                height: step + 0.5,
                backgroundColor: colorFor((xs[i] + xs[i + 1]) / 2, y),
              },
            }),
          );
        }
      }
    }
  } else {
    const sw = p.strokeWidth || 1;
    for (const sub of subs) {
      for (let i = 0; i + 1 < sub.length; i++) {
        const [x1, y1] = sub[i],
          [x2, y2] = sub[i + 1];
        const len = Math.hypot(x2 - x1, y2 - y1);
        if (len < 0.01) continue;
        const angle = (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
        els.push(
          React.createElement(View, {
            key: "s" + k++,
            style: {
              position: "absolute",
              left: x1,
              top: y1 - sw / 2,
              width: len,
              height: Math.max(1, sw),
              borderRadius: sw / 2,
              backgroundColor: colorFor((x1 + x2) / 2, (y1 + y2) / 2),
              transform: [{ rotate: angle + "deg" }],
              transformOrigin: "0 50%",
            },
          }),
        );
      }
    }
  }
  return React.createElement(React.Fragment, null, els);
});
const Points = primitive("points", (p) => {
  const sw = p.strokeWidth || 2;
  return React.createElement(
    React.Fragment,
    null,
    (p.points || []).map((pt, i) =>
      React.createElement(View, {
        key: i,
        style: {
          position: "absolute",
          left: (pt.x || 0) - sw / 2,
          top: (pt.y || 0) - sw / 2,
          width: sw,
          height: sw,
          borderRadius: sw / 2,
          backgroundColor: cssColor(p.color || "#000000", p.opacity),
        },
      }),
    ),
  );
});
const Text = primitive("text", (p) => {
  const size = p.font && p.font.getSize ? p.font.getSize() : p.fontSize || 14;
  return React.createElement(
    RNText,
    {
      style: {
        position: "absolute",
        left: p.x || 0,
        top: (p.y || 0) - size,
        fontSize: size,
        color: cssColor(p.color || "#000000"),
        opacity: p.opacity,
      },
    },
    p.text || "",
  );
});
const Image = primitive("image", (p) => {
  const uri =
    p.image && p.image.uri ? p.image.uri : typeof p.image === "string" ? p.image : null;
  if (!uri) return null;
  return React.createElement(RNImage, {
    source: { uri },
    resizeMode: p.fit === "contain" ? "contain" : "cover",
    style: {
      position: "absolute",
      left: p.x || 0,
      top: p.y || 0,
      width: p.width || 0,
      height: p.height || 0,
      opacity: p.opacity,
    },
  });
});
const Group = primitive("group", (p) => {
  const t = transformOf(p);
  return React.createElement(
    View,
    {
      style: {
        position: "absolute",
        left: t.x,
        top: t.y,
        opacity: p.opacity,
      },
    },
    p.children,
  );
});
const LinearGradient = primitive("linearGradient", () => null);
const RadialGradient = primitive("radialGradient", () => null);
function NullPrimitive() {
  return null;
}

function Canvas(props) {
  const p = props || {};
  const sizeRef = React.useRef({ width: 0, height: 0 });
  const opsRef = React.useRef([]);
  opsRef.current = recordScene(p.children, 0, 0, []);
  const ref = p.ref;
  React.useEffect(() => {
    if (ref)
      ref.current = {
        makeImageSnapshot: (rect) => {
          const width = Math.max(
            1,
            Math.round((rect && rect.width) || sizeRef.current.width || 1),
          );
          const height = Math.max(
            1,
            Math.round((rect && rect.height) || sizeRef.current.height || 1),
          );
          const px = rasterize(opsRef.current, width, height);
          const png = pngEncode(px, width, height);
          return {
            width: () => width,
            height: () => height,
            encodeToBase64: () => base64(png),
            encodeToBytes: () => png,
          };
        },
      };
  });
  const onLayout = (event) => {
    const layout = event && event.nativeEvent && event.nativeEvent.layout;
    if (layout) sizeRef.current = { width: layout.width, height: layout.height };
    if (p.onLayout) p.onLayout(event);
  };
  return React.createElement(
    View,
    { style: [{ overflow: "hidden" }, p.style], onLayout, testID: p.testID },
    p.children,
  );
}

const Skia = {
  Path: {
    Make: () => makePath(),
    MakeFromSVGString: (svg) => {
      const path = makePath();
      const tokens = String(svg || "").match(/[MLQCZ]|-?\d*\.?\d+/gi) || [];
      let i = 0,
        cmd = null;
      while (i < tokens.length) {
        if (/[MLQCZ]/i.test(tokens[i])) {
          cmd = tokens[i].toUpperCase();
          i++;
        }
        if (cmd === "M" || cmd === "L") {
          path[cmd === "M" ? "moveTo" : "lineTo"](+tokens[i], +tokens[i + 1]);
          i += 2;
          if (cmd === "M") cmd = "L";
        } else if (cmd === "Q") {
          path.quadTo(+tokens[i], +tokens[i + 1], +tokens[i + 2], +tokens[i + 3]);
          i += 4;
        } else if (cmd === "C") {
          path.cubicTo(...tokens.slice(i, i + 6).map(Number));
          i += 6;
        } else if (cmd === "Z") {
          path.close();
          cmd = null;
        } else i++;
      }
      return path;
    },
  },
  Paint: () => makePaint(),
  Color: (input) => Float32Array.from(parseColor(input)),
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
    ])
      matrix[m] = chain;
    matrix.get = () => [1, 0, 0, 0, 1, 0, 0, 0, 1];
    return matrix;
  },
  RRectXY: (rect, rx, ry) => ({ rect, rx, ry }),
  Data: {
    fromBase64: (b64) => ({ _bytes: base64Decode(b64) }),
    fromURI: (uri) =>
      fetch(uri)
        .then((r) => r.arrayBuffer())
        .then((buf) => ({ _bytes: new Uint8Array(buf) }))
        .catch(() => null),
    fromBytes: (bytes) => ({ _bytes: Uint8Array.from(bytes || []) }),
  },
  Image: {
    MakeImageFromEncoded: (data) => {
      const bytes = data && data._bytes ? data._bytes : data;
      const decoded = bytes ? decodePng(bytes) : null;
      if (!decoded) return null;
      return {
        width: decoded.width,
        height: decoded.height,
        _pixels: decoded.pixels,
        encodeToBase64: () =>
          base64(pngEncode(decoded.pixels, decoded.width, decoded.height)),
      };
    },
    MakeFromBitmap: () => null,
  },
  Surface: { MakeOffscreen: () => null },
  RuntimeEffect: { Make: () => null },
  ColorFilter: { MakeMatrix: () => ({}), MakeBlend: () => ({}) },
  ImageFilter: { MakeBlur: () => ({}), MakeColorFilter: () => ({}) },
  MaskFilter: { MakeBlur: () => ({}) },
  Shader: {
    MakeRadialGradient: (c, r, colors, positions) => ({
      _gradient: {
        kind: "radial",
        stops: gradientStops(colors, positions),
        cx: (c && c.x) || 0,
        cy: (c && c.y) || 0,
        r: r || 0,
      },
    }),
    MakeLinearGradient: (start, end, colors, positions) => ({
      _gradient: {
        kind: "linear",
        stops: gradientStops(colors, positions),
        x1: (start && start.x) || 0,
        y1: (start && start.y) || 0,
        x2: (end && end.x) || 0,
        y2: (end && end.y) || 0,
      },
    }),
    MakeColor: (color) => ({
      _gradient: {
        kind: "linear",
        stops: gradientStops([color, color], [0, 1]),
        x1: 0,
        y1: 0,
        x2: 0,
        y2: 1,
      },
    }),
  },
  TextBlob: { MakeFromText: () => ({}) },
  Font: (typeface, size) => makeFont({ fontSize: size }),
  Typeface: { MakeDefault: () => null, MakeFreeTypeFaceFromData: () => null },
};

module.exports = {
  Canvas,
  Group,
  Fill,
  Rect,
  RoundedRect,
  Circle,
  Oval,
  Path,
  Text,
  Image,
  LinearGradient,
  RadialGradient,
  Blur: NullPrimitive,
  ColorMatrix: NullPrimitive,
  ImageShader: NullPrimitive,
  Points,
  Shader: NullPrimitive,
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
  useImage: (source) => {
    const uri =
      typeof source === "string" ? source : source && source.uri ? source.uri : null;
    const [image, setImage] = React.useState(null);
    React.useEffect(() => {
      let live = true;
      if (!uri) return undefined;
      if (typeof RNImage.getSize === "function") {
        RNImage.getSize(
          uri,
          (width, height) => {
            if (live) setImage({ uri, width, height });
          },
          () => {
            if (live) setImage({ uri, width: 0, height: 0 });
          },
        );
      } else {
        setImage({ uri, width: 0, height: 0 });
      }
      return () => {
        live = false;
      };
    }, [uri]);
    return image;
  },
  useFont: (source, size) =>
    makeFont({
      fontSize: size || 14,
      fontFamily: source && typeof source === "object" ? source.fontFamily : undefined,
    }),
  useCanvasRef: () => React.useRef(null),
  matchFont: (style) => makeFont(style),
  vec: (x, y) => ({ x: x || 0, y: y || 0 }),
  rect: (x, y, width, height) => ({ x, y, width, height }),
  rrect: (rect, rx, ry) => ({ rect, rx, ry }),
  Skia,
  __test: {
    parseColor,
    rasterize,
    pngEncode,
    recordScene,
    flattenPath,
    decodePng,
    inflate,
    gradientOf,
  },
};
Object.defineProperty(module.exports, "__esModule", { value: true });
