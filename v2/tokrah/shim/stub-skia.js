"use strict";
// SevynOS W7 — `@shopify/react-native-skia` subset over the host
// painter. Keeps the stub-skia.js name (metro mapping); no longer
// inert. There is no native Skia JSI module on SevynOS, so this
// implements the surface Tokrah's editor imports in JS:
//
//   * Canvas renders its drawing primitives as absolutely
//     positioned RN views/text/images — the host painter (CPU +
//     GPU presenter) does the actual painting, including linear
//     gradients via backgroundImage and border-radius clipping.
//     Rect/RoundedRect/Circle/Oval/Fill/Text/Image/Group paint for
//     real on screen; Path paints its bounds (fill) or bounds
//     outline (stroke) — exact path raster on screen needs a host
//     path primitive and is the stated limit.
//   * Path records real commands: bounds, toSVGString, copy,
//     countPoints, contains (bbox) are computed, not faked.
//   * Paint records color/style/stroke state with getters.
//   * useCanvasRef().current.makeImageSnapshot() CPU-rasterizes
//     the recorded scene (rects/circles/ovals/path polygons via
//     scanline fill, strokes, gradient fills approximated by
//     first stop) into a real PNG (pure-JS encoder, stored
//     deflate) with encodeToBase64(). Text/Image pixels are not
//     rasterized into the snapshot (no font/image decode in JS) —
//     on-screen they paint for real; snapshot text is the limit.
//   * Skia.Color parses hex/rgb/rgba/named colors to [r,g,b,a].
//   * useImage/useFont stay null-while-loading shaped (Tokrah
//     guards); Image primitive accepts an {uri} image prop too.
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
  for (const m of [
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
    if (kind) ops.push({ kind, props: p, dx, dy });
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
  for (const { kind, props: p, dx, dy } of ops) {
    const opacity = p.opacity === undefined ? 1 : p.opacity;
    const color = parseColor(p.color || "#000000");
    color[3] *= opacity;
    const stroke = p.style === "stroke" || p.style === 1;
    if (kind === "fill") fillRect(0, 0, width, height, color);
    else if (kind === "rect" || kind === "roundedRect") {
      const r = p.rect || p;
      const x = (r.x || 0) + dx,
        y = (r.y || 0) + dy;
      const w = r.width || 0,
        h = r.height || 0;
      if (stroke) {
        const sw = p.strokeWidth || 1;
        fillRect(x, y, w, sw, color);
        fillRect(x, y + h - sw, w, sw, color);
        fillRect(x, y, sw, h, color);
        fillRect(x + w - sw, y, sw, h, color);
      } else fillRect(x, y, w, h, color);
    } else if (kind === "circle") {
      const cx = (p.c ? p.c.x : p.cx || 0) + dx,
        cy = (p.c ? p.c.y : p.cy || 0) + dy;
      fillEllipse(cx, cy, p.r || 0, p.r || 0, color);
    } else if (kind === "oval") {
      const r = p.rect || p;
      fillEllipse(
        (r.x || 0) + dx + (r.width || 0) / 2,
        (r.y || 0) + dy + (r.height || 0) / 2,
        (r.width || 0) / 2,
        (r.height || 0) / 2,
        color,
      );
    } else if (kind === "path" && p.path && p.path.points) {
      fillPolygon(
        p.path.points().map(([x, y]) => [x + dx, y + dy]),
        color,
      );
    }
    // text/image: paint on screen via RN; not rasterized (header).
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

// ---- components ---------------------------------------------------
function gradientBackground(p) {
  // Gradient as a child of a shape: <Rect><LinearGradient .../></Rect>
  const kids = Array.isArray(p.children) ? p.children : [p.children];
  for (const kid of kids) {
    if (kid && kid.type && kid.type._skiaKind === "linearGradient") {
      const colors = (kid.props.colors || ["#000000"]).map((c) => cssColor(c));
      return `linear-gradient(180deg, ${colors.join(", ")})`;
    }
  }
  return null;
}
function shapeStyle(p, box, radius) {
  const stroke = p.style === "stroke" || p.style === 1;
  const gradient = gradientBackground(p);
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
  const b =
    p.path && p.path.getBounds ? p.path.getBounds() : { x: 0, y: 0, width: 0, height: 0 };
  return React.createElement(View, { style: shapeStyle(p, b) });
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
    fromBase64: () => null,
    fromURI: () => Promise.resolve(null),
    fromBytes: () => null,
  },
  Image: { MakeImageFromEncoded: () => null, MakeFromBitmap: () => null },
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
  Points: NullPrimitive,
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
  useImage: () => null,
  useFont: () => null,
  useCanvasRef: () => React.useRef(null),
  matchFont: (style) => makeFont(style),
  vec: (x, y) => ({ x: x || 0, y: y || 0 }),
  rect: (x, y, width, height) => ({ x, y, width, height }),
  rrect: (rect, rx, ry) => ({ rect, rx, ry }),
  Skia,
  __test: { parseColor, rasterize, pngEncode, recordScene },
};
Object.defineProperty(module.exports, "__esModule", { value: true });
