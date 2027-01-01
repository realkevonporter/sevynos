// SevynOS — react-native-svg, SevynOS-side (S3 real-not-shims).
// Byte-identical copy in v2/app-build/stubs/ (user apps import
// the same implementation Tokrah does).
//
// There is no native SVG renderer module on the host, so this
// renders SVG through the host painter's real primitives:
// absolutely-positioned Fabric Views (rects with corner radius,
// rotated segment bars, scanline fill bars), host-painted
// linear/radial gradients via backgroundImage (CPU painter + GPU
// presenter both sample the stops), and overflow-hidden clip
// containers (the host clip stack, rounded corners included).
//
// Real now (was fallback/ignored before S3):
//   * Defs + LinearGradient/RadialGradient/Stop: fill/stroke
//     url(#id) paints the actual gradient — backgroundImage on
//     box shapes (Rect/Circle/Ellipse), per-bar/per-segment stop
//     sampling on Path/Polygon/Polyline/Line. objectBoundingBox
//     and userSpaceOnUse units, stop-opacity, xlink:href gradient
//     inheritance.
//   * ClipPath: clipPath="url(#id)" clips to the clip shape's
//     box with its corner radius (rect/circle/ellipse exact;
//     path/polygon clips use their bounding box — named limit,
//     the host clip stack is rounded-rects only).
//   * Use/Symbol: href="#id" instantiates registered shapes and
//     symbols (viewBox scaling for symbols).
//   * fillOpacity/strokeOpacity, strokeDasharray (real dash
//     splitting along the path), textAnchor, inherited fill /
//     stroke / opacity from G, SvgXml with nested g/defs/
//     gradients/clipPath/use/text.
// Named limits: radial focal point (fx/fy) paints centred on
// cx/cy; gradientTransform is honoured only for translate/scale;
// Mask/Pattern/Marker render nothing (no host mask surface);
// path-shaped clips are bounding-box clips (above).
const React = require("react");
const { View, Text: RNText, Image: RNImage } = require("react-native");

const SvgCtx = React.createContext({
  scale: 1,
  tx: 0,
  ty: 0,
  opacity: 1,
  defs: null,
  inherited: {},
});

function num(v, fallback) {
  const n = typeof v === "string" ? parseFloat(v) : v;
  return typeof n === "number" && !Number.isNaN(n) ? n : fallback || 0;
}
// SVG length: number, "12", "50%" (of ref), "12px".
function len(v, ref, fallback) {
  if (v === undefined || v === null) return fallback;
  if (typeof v === "string" && v.trim().endsWith("%"))
    return (parseFloat(v) / 100) * (ref || 1);
  const n = parseFloat(v);
  return Number.isNaN(n) ? fallback : n;
}
function color(v) {
  if (!v || v === "none") return null;
  if (typeof v === "string" && v.indexOf("url(") === 0) return null;
  return v;
}
function urlId(v) {
  if (typeof v !== "string") return null;
  const m = /url\(\s*['"]?#([^)'"]+)['"]?\s*\)/.exec(v);
  return m ? m[1] : null;
}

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
  cyan: [0, 1, 1, 1],
  magenta: [1, 0, 1, 1],
  lime: [0, 1, 0, 1],
  navy: [0, 0, 0.5, 1],
  teal: [0, 0.5, 0.5, 1],
};
function parseColor(input) {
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
    const parts = rgb[1]
      .split(/[,\s/]+/)
      .filter(Boolean)
      .map(parseFloat);
    return [
      parts[0] / 255,
      parts[1] / 255,
      parts[2] / 255,
      parts[3] === undefined ? 1 : parts[3],
    ];
  }
  return [0, 0, 0, 1];
}
function rgbaCss(c, opacity) {
  const a = c[3] * (opacity === undefined ? 1 : opacity);
  return `rgba(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)},${a})`;
}
// Sample gradient stops at t (premultiplied interpolation, CSS).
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

function parseTransform(t) {
  const out = { tx: 0, ty: 0, scale: 1, scaleY: null, rotate: 0 };
  if (!t) return out;
  if (Array.isArray(t)) {
    for (const item of t) {
      if (item.translateX) out.tx += item.translateX;
      if (item.translateY) out.ty += item.translateY;
      if (item.scale) out.scale *= item.scale;
      if (item.rotate) out.rotate += parseFloat(item.rotate) || 0;
    }
    return out;
  }
  const s = String(t);
  const tr = /translate\(\s*([-\d.]+)(?:[ ,]+([-\d.]+))?\s*\)/.exec(s);
  if (tr) {
    out.tx = num(tr[1]);
    out.ty = num(tr[2]);
  }
  const sc = /scale\(\s*([-\d.]+)(?:[ ,]+([-\d.]+))?\s*\)/.exec(s);
  if (sc) {
    out.scale = num(sc[1], 1);
    if (sc[2] !== undefined) out.scaleY = num(sc[2], 1);
  }
  const ro = /rotate\(\s*([-\d.]+)/.exec(s);
  if (ro) out.rotate = num(ro[1]);
  const mx = /matrix\(\s*([-\d.,\s]+)\)/.exec(s);
  if (mx) {
    const v = mx[1]
      .split(/[,\s]+/)
      .filter(Boolean)
      .map(Number);
    if (v.length === 6) {
      out.scale = v[0];
      out.scaleY = v[3];
      out.tx = v[4];
      out.ty = v[5];
      out.rotate = (Math.atan2(v[1], v[0]) * 180) / Math.PI;
    }
  }
  return out;
}

// ---- defs registry -------------------------------------------------
function emptyDefs() {
  return { gradients: {}, clips: {}, shapes: {} };
}
function stopsOf(children) {
  const stops = [];
  const walk = (child) => {
    if (!child || typeof child !== "object") return;
    if (Array.isArray(child)) return child.forEach(walk);
    const p = child.props || {};
    if (child.type && child.type._svgKind === "stop") {
      const offset = len(p.offset, 1, 0);
      const rgba = parseColor(p.stopColor || p.color || "#000");
      rgba[3] *= num(p.stopOpacity, 1);
      stops.push({ offset: Math.max(0, Math.min(1, offset)), rgba });
    }
  };
  walk(children);
  stops.sort((a, b) => a.offset - b.offset);
  return stops;
}
function registerDefs(defs, children) {
  const walk = (child) => {
    if (!child || typeof child !== "object") return;
    if (Array.isArray(child)) return child.forEach(walk);
    const p = child.props || {};
    const kind = child.type && child.type._svgKind;
    if ((kind === "linearGradient" || kind === "radialGradient") && p.id) {
      defs.gradients[p.id] = {
        kind,
        props: p,
        stops: stopsOf(p.children),
      };
    } else if (kind === "clipPath" && p.id) {
      defs.clips[p.id] = p.children;
    } else if (p.id && kind) {
      defs.shapes[p.id] = child;
    }
    if (p.children) walk(p.children);
  };
  walk(children);
  return defs;
}
function resolveGradient(defs, id, seen) {
  if (!defs || !id || (seen && seen[id])) return null;
  const g = defs.gradients[id];
  if (!g) return null;
  const href = g.props.href || g.props.xlinkHref;
  const refId = href && String(href).replace(/^#/, "");
  if (refId && refId !== id) {
    const base = resolveGradient(defs, refId, { ...(seen || {}), [id]: 1 });
    if (base)
      return {
        kind: g.kind,
        props: { ...base.props, ...g.props },
        stops: g.stops.length ? g.stops : base.stops,
      };
  }
  return g;
}

// Gradient geometry in shape-local coords. bbox = {x,y,w,h} of the
// shape being filled. Returns {kind, stops, x1,y1,x2,y2} for
// linear or {kind, stops, cx,cy,rx,ry} for radial, all local.
function gradientGeometry(g, bbox) {
  const p = g.props;
  const user = p.gradientUnits === "userSpaceOnUse";
  const gt = parseTransform(p.gradientTransform);
  if (g.kind === "linearGradient") {
    let x1, y1, x2, y2;
    if (user) {
      x1 = len(p.x1, 1, bbox.x);
      y1 = len(p.y1, 1, bbox.y);
      x2 = len(p.x2, 1, bbox.x + bbox.w);
      y2 = len(p.y2, 1, bbox.y);
    } else {
      x1 = bbox.x + len(p.x1, 1, 0) * bbox.w;
      y1 = bbox.y + len(p.y1, 1, 0) * bbox.h;
      x2 = bbox.x + len(p.x2, 1, 1) * bbox.w;
      y2 = bbox.y + len(p.y2, 1, 0) * bbox.h;
    }
    return {
      kind: "linear",
      stops: g.stops,
      x1: x1 * gt.scale + gt.tx,
      y1: y1 * (gt.scaleY ?? gt.scale) + gt.ty,
      x2: x2 * gt.scale + gt.tx,
      y2: y2 * (gt.scaleY ?? gt.scale) + gt.ty,
    };
  }
  let cx, cy, rx, ry;
  if (user) {
    cx = len(p.cx, 1, bbox.x + bbox.w / 2);
    cy = len(p.cy, 1, bbox.y + bbox.h / 2);
    rx = len(p.r, 1, Math.max(bbox.w, bbox.h) / 2);
    ry = rx;
  } else {
    cx = bbox.x + len(p.cx, 1, 0.5) * bbox.w;
    cy = bbox.y + len(p.cy, 1, 0.5) * bbox.h;
    rx = len(p.r, 1, 0.5) * bbox.w;
    ry = len(p.r, 1, 0.5) * bbox.h;
  }
  return {
    kind: "radial",
    stops: g.stops,
    cx: cx * gt.scale + gt.tx,
    cy: cy * (gt.scaleY ?? gt.scale) + gt.ty,
    rx: rx * gt.scale,
    ry: ry * (gt.scaleY ?? gt.scale),
  };
}
function gradientT(geo, x, y) {
  if (geo.kind === "linear") {
    const dx = geo.x2 - geo.x1,
      dy = geo.y2 - geo.y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq <= 0) return 1;
    return ((x - geo.x1) * dx + (y - geo.y1) * dy) / lenSq;
  }
  const nx = geo.rx > 0 ? (x - geo.cx) / geo.rx : 0;
  const ny = geo.ry > 0 ? (y - geo.cy) / geo.ry : 0;
  return Math.hypot(nx, ny);
}
// CSS backgroundImage for a box shape (host-painted gradient).
function gradientCss(geo, bbox, opacity) {
  const stops = geo.stops
    .map((s) => `${rgbaCss(s.rgba, opacity)} ${Math.round(s.offset * 1000) / 10}%`)
    .join(", ");
  if (geo.kind === "linear") {
    const dx = geo.x2 - geo.x1,
      dy = geo.y2 - geo.y1;
    const angle = (Math.atan2(dx, -dy) * 180) / Math.PI;
    // Stop positions are along the gradient vector, which may not
    // span the whole box: remap through the CSS gradient line.
    const t0 = gradientT(geo, bbox.x + bbox.w / 2, bbox.y + bbox.h / 2);
    const rad = (angle * Math.PI) / 180;
    const lineLen = Math.abs(bbox.w * Math.sin(rad)) + Math.abs(bbox.h * Math.cos(rad));
    const vecLen = Math.hypot(dx, dy) || 1;
    const scale = lineLen / vecLen;
    const remapped = geo.stops
      .map((s) => {
        const pos = 0.5 + (s.offset - t0) / scale;
        return `${rgbaCss(s.rgba, opacity)} ${Math.round(pos * 1000) / 10}%`;
      })
      .join(", ");
    return `linear-gradient(${Math.round(angle * 10) / 10}deg, ${remapped})`;
  }
  const cxp = bbox.w > 0 ? ((geo.cx - bbox.x) / bbox.w) * 100 : 50;
  const cyp = bbox.h > 0 ? ((geo.cy - bbox.y) / bbox.h) * 100 : 50;
  const rxp = bbox.w > 0 ? (geo.rx / bbox.w) * 100 : 50;
  const ryp = bbox.h > 0 ? (geo.ry / bbox.h) * 100 : 50;
  return `radial-gradient(ellipse ${rxp}% ${ryp}% at ${cxp}% ${cyp}%, ${stops})`;
}

// Paint resolution: props.fill/stroke may be a colour, "none", or
// url(#gradient). Returns {css} | {gradient: geo} | null.
function paintOf(ctx, value, bbox) {
  if (!value || value === "none") return null;
  const id = urlId(value);
  if (id) {
    const g = resolveGradient(ctx.defs, id);
    if (!g || !g.stops.length) return null;
    return { gradient: gradientGeometry(g, bbox) };
  }
  return { css: value };
}

function Svg(props) {
  const width = num(props.width, 24);
  const height = num(props.height, width);
  let scale = 1,
    tx = 0,
    ty = 0;
  if (props.viewBox) {
    const parts = String(props.viewBox)
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
      const par = String(props.preserveAspectRatio || "xMidYMid meet");
      if (par.includes("none")) {
        scale = width / parts[2];
        tx = -parts[0] * scale;
        ty = -parts[1] * scale;
      } else {
        scale = par.includes("slice")
          ? Math.max(width / parts[2], height / parts[3])
          : Math.min(width / parts[2], height / parts[3]);
        const alignX = par.includes("xMin") ? 0 : par.includes("xMax") ? 1 : 0.5;
        const alignY = par.includes("YMin") ? 0 : par.includes("YMax") ? 1 : 0.5;
        tx = -parts[0] * scale + (width - parts[2] * scale) * alignX;
        ty = -parts[1] * scale + (height - parts[3] * scale) * alignY;
      }
    }
  }
  const defs = registerDefs(emptyDefs(), props.children);
  return React.createElement(
    View,
    {
      style: [{ width, height, overflow: "hidden", position: "relative" }, props.style],
      onLayout: props.onLayout,
    },
    React.createElement(
      SvgCtx.Provider,
      {
        value: {
          scale,
          tx,
          ty,
          opacity: num(props.opacity, 1),
          defs,
          inherited: {},
        },
      },
      props.children,
    ),
  );
}

function useCtx(props) {
  const ctx = React.useContext(SvgCtx);
  const t = parseTransform(props && props.transform);
  const x = num(props && props.x) + t.tx;
  const y = num(props && props.y) + t.ty;
  const inh = ctx.inherited || {};
  const pick = (name) => (props && props[name] !== undefined ? props[name] : inh[name]);
  return {
    ctx,
    px: (lx) => ctx.tx + (lx * t.scale + x) * ctx.scale,
    py: (ly) => ctx.ty + (ly * (t.scaleY ?? t.scale) + y) * ctx.scale,
    s: ctx.scale * t.scale,
    sy: ctx.scale * (t.scaleY ?? t.scale),
    opacity: ctx.opacity * num(props && props.opacity, 1),
    rotate: t.rotate,
    fill: pick("fill"),
    stroke: pick("stroke"),
    fillOpacity: num(pick("fillOpacity"), 1),
    strokeOpacity: num(pick("strokeOpacity"), 1),
    strokeWidth: pick("strokeWidth"),
    strokeDasharray: pick("strokeDasharray"),
  };
}

// Clip wrapper: clipPath="url(#id)" around rendered children.
// Exact for rect/circle/ellipse clip shapes; path/polygon clips
// use the bounding box (host clip stack is rounded-rects).
function clipGeometry(ctx, children) {
  let geo = null;
  const walk = (child) => {
    if (geo || !child || typeof child !== "object") return;
    if (Array.isArray(child)) return child.forEach(walk);
    const p = child.props || {};
    const kind = child.type && child.type._svgKind;
    if (kind === "rect") {
      geo = {
        x: num(p.x),
        y: num(p.y),
        w: num(p.width),
        h: num(p.height),
        radius: num(p.rx),
      };
    } else if (kind === "circle") {
      const r = num(p.r);
      geo = { x: num(p.cx) - r, y: num(p.cy) - r, w: r * 2, h: r * 2, radius: r };
    } else if (kind === "ellipse") {
      const rx = num(p.rx),
        ry = num(p.ry);
      geo = {
        x: num(p.cx) - rx,
        y: num(p.cy) - ry,
        w: rx * 2,
        h: ry * 2,
        radius: Math.min(rx, ry),
      };
    } else if (kind === "path" || kind === "polygon" || kind === "polyline") {
      const pts = kind === "path" ? parsePath(p.d).flat() : pointsOf(p.points);
      if (pts.length) {
        const xs = pts.map((q) => q[0]),
          ys = pts.map((q) => q[1]);
        geo = {
          x: Math.min(...xs),
          y: Math.min(...ys),
          w: Math.max(...xs) - Math.min(...xs),
          h: Math.max(...ys) - Math.min(...ys),
          radius: 0,
        };
      }
    } else if (kind === "use") {
      const href = String(p.href || p.xlinkHref || "").replace(/^#/, "");
      const target = ctx.defs && ctx.defs.shapes[href];
      if (target) walk(target);
    }
    if (!geo && p.children) walk(p.children);
  };
  walk(children);
  return geo;
}
function maybeClip(props, element) {
  const id = urlId(props && (props.clipPath || props["clip-path"]));
  if (!id) return element;
  return React.createElement(ClipWrap, { clipId: id }, element);
}
function ClipWrap(props) {
  const ctx = React.useContext(SvgCtx);
  const clipChildren = ctx.defs && ctx.defs.clips[props.clipId];
  const geo = clipChildren ? clipGeometry(ctx, clipChildren) : null;
  if (!geo) return props.children;
  const left = ctx.tx + geo.x * ctx.scale;
  const top = ctx.ty + geo.y * ctx.scale;
  return React.createElement(
    View,
    {
      style: {
        position: "absolute",
        left,
        top,
        width: geo.w * ctx.scale,
        height: geo.h * ctx.scale,
        borderRadius: geo.radius * ctx.scale,
        overflow: "hidden",
      },
    },
    React.createElement(
      View,
      {
        style: {
          position: "absolute",
          left: -left,
          top: -top,
          width: 10000,
          height: 10000,
        },
      },
      props.children,
    ),
  );
}

function box(props, left, top, width, height, radius) {
  const m = useCtx(props);
  const bbox = { x: left + num(props.x), y: top + num(props.y), w: width, h: height };
  const fillPaint = paintOf(m.ctx, m.fill, bbox);
  const strokePaint = paintOf(m.ctx, m.stroke, bbox);
  const sw = num(m.strokeWidth, 1);
  const style = {
    position: "absolute",
    left: m.px(left),
    top: m.py(top),
    width: Math.max(0, width * m.s),
    height: Math.max(0, height * m.sy),
    borderRadius: radius != null ? radius * m.s : num(props.rx) * m.s,
    opacity: m.opacity,
    transform: m.rotate ? [{ rotate: m.rotate + "deg" }] : undefined,
  };
  if (fillPaint && fillPaint.gradient) {
    style.backgroundImage = gradientCss(fillPaint.gradient, bbox, m.fillOpacity);
    style.backgroundColor = "transparent";
  } else if (fillPaint) {
    style.backgroundColor =
      m.fillOpacity < 1
        ? rgbaCss(parseColor(fillPaint.css), m.fillOpacity)
        : fillPaint.css;
  } else {
    style.backgroundColor = "transparent";
  }
  if (strokePaint) {
    style.borderWidth = Math.max(1, sw * m.s);
    // Border gradient has no host surface: sample at the box
    // centre (exact for uniform stops, approximate otherwise).
    style.borderColor = strokePaint.gradient
      ? rgbaCss(
          sampleStops(
            strokePaint.gradient.stops,
            gradientT(strokePaint.gradient, left + width / 2, top + height / 2),
          ),
          m.strokeOpacity,
        )
      : m.strokeOpacity < 1
        ? rgbaCss(parseColor(strokePaint.css), m.strokeOpacity)
        : strokePaint.css;
  }
  return maybeClip(props, React.createElement(View, { style }));
}

function Rect(props) {
  return box(props, 0, 0, num(props.width), num(props.height));
}
function Circle(props) {
  const r = num(props.r);
  return box(
    Object.assign({}, props, { x: num(props.cx) - r, y: num(props.cy) - r }),
    0,
    0,
    r * 2,
    r * 2,
    r,
  );
}
function Ellipse(props) {
  const rx = num(props.rx),
    ry = num(props.ry);
  return box(
    Object.assign({}, props, { x: num(props.cx) - rx, y: num(props.cy) - ry }),
    0,
    0,
    rx * 2,
    ry * 2,
    Math.min(rx, ry),
  );
}

function segment(m, x1, y1, x2, y2, paint, sw, key, opacity) {
  const dx = (x2 - x1) * m.s,
    dy = (y2 - y1) * m.sy;
  const lenPx = Math.hypot(dx, dy);
  if (lenPx < 0.01) return null;
  const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
  const thick = Math.max(1, sw * m.s);
  const bg = paint.gradient
    ? rgbaCss(
        sampleStops(
          paint.gradient.stops,
          gradientT(paint.gradient, (x1 + x2) / 2, (y1 + y2) / 2),
        ),
        opacity,
      )
    : opacity < 1
      ? rgbaCss(parseColor(paint.css), opacity)
      : paint.css;
  return React.createElement(View, {
    key,
    style: {
      position: "absolute",
      left: m.px(x1),
      top: m.py(y1) - thick / 2,
      width: lenPx,
      height: thick,
      borderRadius: thick / 2,
      backgroundColor: bg,
      opacity: m.opacity,
      transform: [{ rotate: angle + "deg" }],
      transformOrigin: "0 50%",
    },
  });
}

function pointsOf(str) {
  const nums = String(str || "")
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number);
  const pts = [];
  for (let i = 0; i + 1 < nums.length; i += 2) pts.push([nums[i], nums[i + 1]]);
  return pts;
}

function dashPattern(v) {
  if (!v || v === "none") return null;
  const parts = (Array.isArray(v) ? v : String(v).split(/[\s,]+/))
    .map(Number)
    .filter((n) => !Number.isNaN(n) && n >= 0);
  if (!parts.length || parts.every((n) => n === 0)) return null;
  return parts.length % 2 ? parts.concat(parts) : parts;
}
// Stroke a polyline (array of subpaths) honouring dasharray.
function strokeSubpaths(m, subs, paint, sw, opacity, keyPrefix) {
  const els = [];
  const dash = dashPattern(m.strokeDasharray);
  subs.forEach((pts, si) => {
    if (!dash) {
      for (let i = 0; i + 1 < pts.length; i++)
        els.push(
          segment(
            m,
            pts[i][0],
            pts[i][1],
            pts[i + 1][0],
            pts[i + 1][1],
            paint,
            sw,
            `${keyPrefix}${si}-${i}`,
            opacity,
          ),
        );
      return;
    }
    let dashIdx = 0,
      dashLeft = dash[0],
      drawing = true,
      k = 0;
    for (let i = 0; i + 1 < pts.length; i++) {
      let [ax, ay] = pts[i];
      const [bx, by] = pts[i + 1];
      let segLeft = Math.hypot(bx - ax, by - ay);
      while (segLeft > 0.0001) {
        const step = Math.min(segLeft, dashLeft);
        const f = step / Math.hypot(bx - ax, by - ay);
        const nx = ax + (bx - ax) * f,
          ny = ay + (by - ay) * f;
        if (drawing && step > 0)
          els.push(
            segment(m, ax, ay, nx, ny, paint, sw, `${keyPrefix}${si}-d${k++}`, opacity),
          );
        ax = nx;
        ay = ny;
        segLeft -= step;
        dashLeft -= step;
        if (dashLeft <= 0.0001) {
          dashIdx = (dashIdx + 1) % dash.length;
          dashLeft = dash[dashIdx];
          drawing = !drawing;
        }
      }
    }
  });
  return els;
}

function bboxOf(subs) {
  const pts = subs.flat();
  if (!pts.length) return { x: 0, y: 0, w: 0, h: 0 };
  const xs = pts.map((p) => p[0]),
    ys = pts.map((p) => p[1]);
  const x = Math.min(...xs),
    y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

function poly(props, closed) {
  const m = useCtx(props);
  const pts = pointsOf(props.points);
  const subs = [closed && pts.length ? pts.concat([pts[0]]) : pts];
  const bbox = bboxOf(subs);
  const fillPaint = paintOf(m.ctx, m.fill, bbox);
  const strokePaint = paintOf(m.ctx, m.stroke, bbox) ||
    (closed ? null : fillPaint) || { css: "#000" };
  const els = [];
  if (closed && fillPaint) els.push(...fillBars(m, pts, fillPaint, m.fillOpacity));
  if (strokePaint)
    els.push(
      ...strokeSubpaths(
        m,
        subs,
        strokePaint,
        num(m.strokeWidth, 1),
        m.strokeOpacity,
        "s",
      ),
    );
  return maybeClip(props, React.createElement(React.Fragment, null, els));
}
function Polyline(props) {
  return poly(props, false);
}
function Polygon(props) {
  return poly(props, true);
}
function Line(props) {
  const m = useCtx(props);
  const bbox = {
    x: Math.min(num(props.x1), num(props.x2)),
    y: Math.min(num(props.y1), num(props.y2)),
    w: Math.abs(num(props.x2) - num(props.x1)),
    h: Math.abs(num(props.y2) - num(props.y1)),
  };
  const paint = paintOf(m.ctx, m.stroke, bbox) || { css: "#000" };
  return maybeClip(
    props,
    React.createElement(
      React.Fragment,
      null,
      strokeSubpaths(
        m,
        [
          [
            [num(props.x1), num(props.y1)],
            [num(props.x2), num(props.y2)],
          ],
        ],
        paint,
        num(m.strokeWidth, 1),
        m.strokeOpacity,
        "line",
      ),
    ),
  );
}

// Scanline fill: horizontal bars every ~2 local units, coloured
// per-bar when the fill is a gradient.
function fillBars(m, pts, paint, opacity) {
  if (pts.length < 3) return [];
  const ys = pts.map((p) => p[1]);
  const minY = Math.min(...ys),
    maxY = Math.max(...ys);
  const step = Math.max(0.5, 2 / Math.max(m.s, 0.01) / 2);
  const els = [];
  let k = 0;
  for (let y = minY + step / 2; y < maxY; y += step) {
    const xs = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i],
        b = pts[(i + 1) % pts.length];
      if ((a[1] <= y && b[1] > y) || (b[1] <= y && a[1] > y)) {
        xs.push(a[0] + ((y - a[1]) / (b[1] - a[1])) * (b[0] - a[0]));
      }
    }
    xs.sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      const cx = (xs[i] + xs[i + 1]) / 2;
      const bg = paint.gradient
        ? rgbaCss(
            sampleStops(paint.gradient.stops, gradientT(paint.gradient, cx, y)),
            opacity,
          )
        : opacity < 1
          ? rgbaCss(parseColor(paint.css), opacity)
          : paint.css;
      els.push(
        React.createElement(View, {
          key: "f" + k++,
          style: {
            position: "absolute",
            left: m.px(xs[i]),
            top: m.py(y - step / 2),
            width: Math.max(0, (xs[i + 1] - xs[i]) * m.s),
            height: step * m.sy + 0.5,
            backgroundColor: bg,
            opacity: m.opacity,
          },
        }),
      );
    }
  }
  return els;
}

// Path parser: M/L/H/V/C/S/Q/T/A/Z, absolute + relative.
function parsePath(d) {
  const tokens =
    String(d || "").match(/[MLHVCSTQAZmlhvcstqaz]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) || [];
  const subpaths = [];
  let pts = null,
    cmd = null,
    i = 0,
    cx = 0,
    cy = 0,
    sx = 0,
    sy = 0;
  let prevCtrl = null;
  const next = () => num(tokens[i++]);
  const start = (x, y) => {
    pts = [[x, y]];
    subpaths.push(pts);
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
  const cubic = (x1, y1, x2, y2, x, y) => {
    const x0 = cx,
      y0 = cy;
    for (let t = 1; t <= 12; t++) {
      const u = t / 12,
        v = 1 - u;
      line(
        v * v * v * x0 + 3 * v * v * u * x1 + 3 * v * u * u * x2 + u * u * u * x,
        v * v * v * y0 + 3 * v * v * u * y1 + 3 * v * u * u * y2 + u * u * u * y,
      );
    }
    prevCtrl = [x2, y2];
  };
  const quad = (x1, y1, x, y) => {
    const x0 = cx,
      y0 = cy;
    for (let t = 1; t <= 10; t++) {
      const u = t / 10,
        v = 1 - u;
      line(
        v * v * x0 + 2 * v * u * x1 + u * u * x,
        v * v * y0 + 2 * v * u * y1 + u * u * y,
      );
    }
    prevCtrl = [x1, y1];
  };
  while (i < tokens.length) {
    if (/[A-Za-z]/.test(tokens[i])) {
      cmd = tokens[i++];
    }
    if (!cmd) break;
    const rel = cmd === cmd.toLowerCase();
    const C = cmd.toUpperCase();
    const rx = (v) => (rel ? cx + v : v);
    const ry = (v) => (rel ? cy + v : v);
    if (C === "Z") {
      if (pts) {
        pts.push([sx, sy]);
        pts.closed = true;
      }
      cx = sx;
      cy = sy;
      cmd = null;
    } else if (C === "M") {
      const x = rx(next()),
        y = ry(next());
      start(x, y);
      cmd = rel ? "l" : "L";
    } else if (C === "L") {
      line(rx(next()), ry(next()));
    } else if (C === "H") {
      line(rx(next()), cy);
    } else if (C === "V") {
      line(cx, ry(next()));
    } else if (C === "C") {
      const a = [rx(next()), ry(next())],
        b = [rx(next()), ry(next())],
        e = [rx(next()), ry(next())];
      cubic(a[0], a[1], b[0], b[1], e[0], e[1]);
    } else if (C === "S") {
      const a = prevCtrl ? [2 * cx - prevCtrl[0], 2 * cy - prevCtrl[1]] : [cx, cy];
      const b = [rx(next()), ry(next())],
        e = [rx(next()), ry(next())];
      cubic(a[0], a[1], b[0], b[1], e[0], e[1]);
    } else if (C === "Q") {
      const a = [rx(next()), ry(next())],
        e = [rx(next()), ry(next())];
      quad(a[0], a[1], e[0], e[1]);
    } else if (C === "T") {
      const a = prevCtrl ? [2 * cx - prevCtrl[0], 2 * cy - prevCtrl[1]] : [cx, cy];
      const e = [rx(next()), ry(next())];
      quad(a[0], a[1], e[0], e[1]);
    } else if (C === "A") {
      // SVG 1.1 F.6.5 endpoint-to-center conversion. The center is NOT
      // generally the chord midpoint (that broke Tokrah's tabbar scoop:
      // center (300,29) instead of (320,29), curve 20pt too deep).
      let radiusX = Math.abs(next()),
        radiusY = Math.abs(next());
      const phi = ((next() % 360) * Math.PI) / 180;
      const large = next() ? 1 : 0,
        sweep = next() ? 1 : 0;
      const x = rx(next()),
        y = ry(next());
      if (radiusX === 0 || radiusY === 0) {
        line(x, y);
      } else if (cx !== x || cy !== y) {
        const cosPhi = Math.cos(phi),
          sinPhi = Math.sin(phi);
        const dx = (cx - x) / 2,
          dy = (cy - y) / 2;
        const x1p = cosPhi * dx + sinPhi * dy;
        const y1p = -sinPhi * dx + cosPhi * dy;
        // F.6.6: scale radii up when too small to reach both endpoints.
        const lambda =
          (x1p * x1p) / (radiusX * radiusX) + (y1p * y1p) / (radiusY * radiusY);
        if (lambda > 1) {
          const s = Math.sqrt(lambda);
          radiusX *= s;
          radiusY *= s;
        }
        const rx2 = radiusX * radiusX,
          ry2 = radiusY * radiusY;
        const num = rx2 * ry2 - rx2 * y1p * y1p - ry2 * x1p * x1p;
        const den = rx2 * y1p * y1p + ry2 * x1p * x1p;
        const co = Math.sqrt(Math.max(0, num / den));
        const sign = large !== sweep ? 1 : -1;
        const cxp = (sign * co * radiusX * y1p) / radiusY;
        const cyp = (sign * co * -radiusY * x1p) / radiusX;
        const centerX = cosPhi * cxp - sinPhi * cyp + (cx + x) / 2;
        const centerY = sinPhi * cxp + cosPhi * cyp + (cy + y) / 2;
        const angle = (ux, uy, vx, vy) => {
          const dot = ux * vx + uy * vy;
          const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
          let a = Math.acos(Math.max(-1, Math.min(1, dot / len)));
          if (ux * vy - uy * vx < 0) a = -a;
          return a;
        };
        const ux = (x1p - cxp) / radiusX,
          uy = (y1p - cyp) / radiusY;
        const vx = (-x1p - cxp) / radiusX,
          vy = (-y1p - cyp) / radiusY;
        const theta1 = angle(1, 0, ux, uy);
        let dTheta = angle(ux, uy, vx, vy);
        if (!sweep && dTheta > 0) dTheta -= Math.PI * 2;
        if (sweep && dTheta < 0) dTheta += Math.PI * 2;
        const steps = Math.max(4, Math.round(Math.abs(dTheta) / (Math.PI / 24)));
        for (let t = 1; t <= steps; t++) {
          if (t === steps) {
            line(x, y);
            break;
          }
          const theta = theta1 + (dTheta * t) / steps;
          const cosT = Math.cos(theta),
            sinT = Math.sin(theta);
          line(
            centerX + cosPhi * radiusX * cosT - sinPhi * radiusY * sinT,
            centerY + sinPhi * radiusX * cosT + cosPhi * radiusY * sinT,
          );
        }
      }
      cx = x;
      cy = y;
    } else break;
    if (C !== "C" && C !== "S" && C !== "Q" && C !== "T") prevCtrl = null;
  }
  return subpaths;
}

function Path(props) {
  const m = useCtx(props);
  const subs = parsePath(props.d);
  const bbox = bboxOf(subs);
  const fillPaint = paintOf(m.ctx, m.fill, bbox);
  const strokePaint = paintOf(m.ctx, m.stroke, bbox);
  const els = [];
  subs.forEach((pts) => {
    if (fillPaint) els.push(...fillBars(m, pts, fillPaint, m.fillOpacity));
  });
  if (strokePaint)
    els.push(
      ...strokeSubpaths(
        m,
        subs,
        strokePaint,
        num(m.strokeWidth, 1),
        m.strokeOpacity,
        "p",
      ),
    );
  return maybeClip(props, React.createElement(React.Fragment, null, els));
}

function G(props) {
  const parent = React.useContext(SvgCtx);
  const t = parseTransform(props.transform);
  const inherited = { ...(parent.inherited || {}) };
  for (const name of [
    "fill",
    "stroke",
    "fillOpacity",
    "strokeOpacity",
    "strokeWidth",
    "strokeDasharray",
  ])
    if (props[name] !== undefined) inherited[name] = props[name];
  const value = {
    scale: parent.scale * t.scale,
    tx: parent.tx + (num(props.x) + t.tx) * parent.scale,
    ty: parent.ty + (num(props.y) + t.ty) * parent.scale,
    opacity: parent.opacity * num(props.opacity, 1),
    defs: parent.defs,
    inherited,
  };
  const inner = React.createElement(SvgCtx.Provider, { value }, props.children);
  const id = urlId(props.clipPath || props["clip-path"]);
  return id ? React.createElement(ClipWrap, { clipId: id }, inner) : inner;
}

function SvgText(props) {
  const m = useCtx(props);
  const fontSize = num(props.fontSize, 12);
  const text = Array.isArray(props.children)
    ? props.children.join("")
    : String(props.children ?? "");
  const estWidth = text.length * fontSize * 0.6;
  const anchor = props.textAnchor || "start";
  const dx = anchor === "middle" ? -estWidth / 2 : anchor === "end" ? -estWidth : 0;
  const paint = paintOf(m.ctx, m.fill, { x: 0, y: 0, w: estWidth, h: fontSize });
  return maybeClip(
    props,
    React.createElement(
      RNText,
      {
        style: {
          position: "absolute",
          left: m.px(dx),
          top: m.py(0) - fontSize * m.sy,
          fontSize: fontSize * m.s,
          fontWeight: props.fontWeight,
          fontFamily: props.fontFamily,
          color: paint && paint.css ? paint.css : "#000",
          opacity: m.opacity,
        },
      },
      text,
    ),
  );
}
function SvgImage(props) {
  const m = useCtx(props);
  const href = props.href || props.xlinkHref;
  const source = typeof href === "string" ? { uri: href } : href;
  return maybeClip(
    props,
    React.createElement(RNImage, {
      source,
      resizeMode: props.preserveAspectRatio === "none" ? "stretch" : "cover",
      style: {
        position: "absolute",
        left: m.px(0),
        top: m.py(0),
        width: num(props.width) * m.s,
        height: num(props.height) * m.sy,
        opacity: m.opacity,
      },
    }),
  );
}
function Use(props) {
  const ctx = React.useContext(SvgCtx);
  const href = String(props.href || props.xlinkHref || "").replace(/^#/, "");
  const target = ctx.defs && ctx.defs.shapes[href];
  if (!target) return null;
  const tp = target.props || {};
  if (target.type && target.type._svgKind === "symbol") {
    const w = num(props.width, 24),
      h = num(props.height, w);
    return React.createElement(
      G,
      { transform: `translate(${num(props.x)} ${num(props.y)})` },
      React.createElement(Svg, { width: w, height: h, viewBox: tp.viewBox }, tp.children),
    );
  }
  const clone = React.cloneElement(target, {
    ...tp,
    fill: props.fill !== undefined ? props.fill : tp.fill,
    stroke: props.stroke !== undefined ? props.stroke : tp.stroke,
    opacity: props.opacity !== undefined ? props.opacity : tp.opacity,
  });
  return React.createElement(
    G,
    { transform: `translate(${num(props.x)} ${num(props.y)})` },
    clone,
  );
}
function Passthrough(props) {
  return React.createElement(React.Fragment, null, props.children);
}
function Empty() {
  return null;
}
function tagged(kind) {
  const fn = function () {
    return null;
  };
  fn._svgKind = kind;
  return fn;
}

// SvgXml: nested XML parse into the components above (g, defs,
// gradients, clipPath, use, text included).
const XML_COMPS = () => ({
  svg: Svg,
  g: G,
  path: Path,
  rect: Rect,
  circle: Circle,
  ellipse: Ellipse,
  line: Line,
  polyline: Polyline,
  polygon: Polygon,
  text: SvgText,
  image: SvgImage,
  defs: Defs,
  lineargradient: LinearGradient,
  radialgradient: RadialGradient,
  stop: Stop,
  clippath: ClipPath,
  use: Use,
  symbol: SymbolEl,
  tspan: Passthrough,
});
function parseXml(xml) {
  const comps = XML_COMPS();
  const root = { children: [] };
  const stack = [root];
  const re = /<(\/?)([A-Za-z][\w:.-]*)((?:\s+[\w:.-]+="[^"]*")*)\s*(\/?)>|([^<]+)/g;
  let match;
  while ((match = re.exec(xml))) {
    if (match[5] !== undefined) {
      const text = match[5].trim();
      if (text) stack[stack.length - 1].children.push(text);
      continue;
    }
    const closing = match[1] === "/";
    const tag = match[2].toLowerCase().replace(/^.*:/, "");
    if (closing) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const attrs = {};
    const attrRe = /([\w:.-]+)="([^"]*)"/g;
    let a;
    while ((a = attrRe.exec(match[3] || ""))) {
      let name = a[1].replace(/^.*:/, "");
      name = name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      if (name === "xlinkHref") name = "href";
      attrs[name] = a[2] !== "" && !Number.isNaN(Number(a[2])) ? Number(a[2]) : a[2];
    }
    if (typeof attrs.style === "string") {
      for (const decl of attrs.style.split(";")) {
        const [k, v] = decl.split(":").map((s) => s && s.trim());
        if (k && v) {
          const name = k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          if (attrs[name] === undefined) attrs[name] = v;
        }
      }
      delete attrs.style;
    }
    const node = { tag, attrs, children: [] };
    stack[stack.length - 1].children.push(node);
    if (match[4] !== "/") stack.push(node);
  }
  const build = (node, key) => {
    if (typeof node === "string") return node;
    const comp = comps[node.tag];
    if (!comp) return null;
    return React.createElement(
      comp,
      { ...node.attrs, key },
      node.children.map((c, i) => build(c, i)),
    );
  };
  return root.children.map((c, i) => build(c, i));
}
function SvgXml(props) {
  const xml = String(props.xml || "");
  const vb = /viewBox="([^"]+)"/.exec(xml);
  const els = parseXml(xml);
  // If the XML root is <svg>, render it directly with size props.
  const first = els.find((e) => e && e.type === Svg);
  if (first) {
    return React.cloneElement(first, {
      width: props.width || first.props.width || 24,
      height: props.height || props.width || first.props.height || 24,
      style: props.style,
    });
  }
  return React.createElement(
    Svg,
    {
      width: props.width || 24,
      height: props.height || props.width || 24,
      viewBox: vb ? vb[1] : undefined,
      style: props.style,
    },
    els,
  );
}
function SvgUri(props) {
  const [xml, setXml] = React.useState(null);
  React.useEffect(() => {
    let live = true;
    if (props.uri && typeof fetch === "function") {
      fetch(props.uri)
        .then((r) => r.text())
        .then((t) => {
          if (live) setXml(t);
        })
        .catch(() => {});
    }
    return () => {
      live = false;
    };
  }, [props.uri]);
  if (!xml) return null;
  return React.createElement(SvgXml, Object.assign({}, props, { xml }));
}

const Defs = tagged("defs");
const LinearGradient = tagged("linearGradient");
const RadialGradient = tagged("radialGradient");
const Stop = tagged("stop");
const ClipPath = tagged("clipPath");
const SymbolEl = tagged("symbol");
Rect._svgKind = "rect";
Circle._svgKind = "circle";
Ellipse._svgKind = "ellipse";
Line._svgKind = "line";
Polyline._svgKind = "polyline";
Polygon._svgKind = "polygon";
Path._svgKind = "path";
G._svgKind = "g";
Use._svgKind = "use";
SvgText._svgKind = "text";
SvgImage._svgKind = "image";

module.exports = {
  default: Svg,
  Svg,
  G,
  Rect,
  Circle,
  Ellipse,
  Line,
  Polyline,
  Polygon,
  Path,
  Text: SvgText,
  TSpan: Passthrough,
  Image: SvgImage,
  Defs,
  LinearGradient,
  RadialGradient,
  Stop,
  ClipPath,
  Mask: Empty,
  Pattern: Empty,
  Use,
  Symbol: SymbolEl,
  Marker: Empty,
  ForeignObject: Passthrough,
  SvgXml,
  SvgUri,
  SvgCss: Empty,
  SvgWithCss: Empty,
  SvgCssUri: Empty,
  __test: {
    parsePath,
    pointsOf,
    sampleStops,
    gradientCss,
    gradientGeometry,
    registerDefs,
    emptyDefs,
    dashPattern,
  },
};
Object.defineProperty(module.exports, "__esModule", { value: true });
