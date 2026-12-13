// SevynOS W7 — react-native-svg, SevynOS-side.
// No native SVG renderer on the host; this renders the shape
// subset Tokrah/icons use as absolutely-positioned Fabric Views:
// Svg (viewBox scaling context), G (translate/scale/opacity),
// Rect, Circle, Ellipse, Line, Polyline, Polygon, Path
// (M/L/H/V/C/Q/A/Z sampled to segments; stroke = rotated bars,
// fill = scanline bars for closed paths), Text, Image, Defs /
// gradients (fill falls back to first stop color), ClipPath
// (ignored), SvgXml (basic tag/attr parse). Segment bars use
// transform rotate — supported by the Fabric host painter.
const React = require("react");
const { View, Text: RNText, Image: RNImage } = require("react-native");

const SvgCtx = React.createContext({ scale: 1, tx: 0, ty: 0, opacity: 1 });

function num(v, fallback) {
  const n = typeof v === "string" ? parseFloat(v) : v;
  return typeof n === "number" && !Number.isNaN(n) ? n : fallback || 0;
}
function color(v) {
  if (!v || v === "none") return null;
  if (typeof v === "string" && v.indexOf("url(") === 0) return "#888";
  return v;
}

function parseTransform(t) {
  const out = { tx: 0, ty: 0, scale: 1, rotate: 0 };
  if (!t) return out;
  if (Array.isArray(t)) return out;
  const s = String(t);
  const tr = /translate\(\s*([-\d.]+)[ ,]+([-\d.]+)\s*\)/.exec(s);
  if (tr) {
    out.tx = num(tr[1]);
    out.ty = num(tr[2]);
  }
  const sc = /scale\(\s*([-\d.]+)/.exec(s);
  if (sc) out.scale = num(sc[1], 1);
  const ro = /rotate\(\s*([-\d.]+)/.exec(s);
  if (ro) out.rotate = num(ro[1]);
  return out;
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
      scale = Math.min(width / parts[2], height / parts[3]);
      tx = -parts[0] * scale + (width - parts[2] * scale) / 2;
      ty = -parts[1] * scale + (height - parts[3] * scale) / 2;
    }
  }
  return React.createElement(
    View,
    {
      style: [{ width, height, overflow: "hidden", position: "relative" }, props.style],
      onLayout: props.onLayout,
    },
    React.createElement(
      SvgCtx.Provider,
      { value: { scale, tx, ty, opacity: num(props.opacity, 1) } },
      props.children,
    ),
  );
}

function useCtx(props) {
  const ctx = React.useContext(SvgCtx);
  const t = parseTransform(props && props.transform);
  const x = num(props && props.x) + t.tx;
  const y = num(props && props.y) + t.ty;
  return {
    ctx,
    // map a point in local coords to px
    px: (lx) => ctx.tx + (lx * t.scale + x) * ctx.scale,
    py: (ly) => ctx.ty + (ly * t.scale + y) * ctx.scale,
    s: ctx.scale * t.scale,
    opacity: ctx.opacity * num(props && props.opacity, 1),
    rotate: t.rotate,
  };
}

function box(props, left, top, width, height, radius) {
  const fill = color(props.fill);
  const stroke = color(props.stroke);
  const sw = num(props.strokeWidth, 1);
  const m = useCtx(props);
  return React.createElement(View, {
    style: {
      position: "absolute",
      left: m.px(left),
      top: m.py(top),
      width: Math.max(0, width * m.s),
      height: Math.max(0, height * m.s),
      borderRadius: radius != null ? radius * m.s : num(props.rx) * m.s,
      backgroundColor: fill || "transparent",
      borderWidth: stroke ? Math.max(1, sw * m.s) : 0,
      borderColor: stroke || "transparent",
      opacity: m.opacity,
      transform: m.rotate ? [{ rotate: m.rotate + "deg" }] : undefined,
    },
  });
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
    Math.max(rx, ry),
  );
}

function segment(m, x1, y1, x2, y2, stroke, sw, key) {
  const dx = (x2 - x1) * m.s,
    dy = (y2 - y1) * m.s;
  const len = Math.hypot(dx, dy);
  if (len < 0.01) return null;
  const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
  const thick = Math.max(1, sw * m.s);
  return React.createElement(View, {
    key,
    style: {
      position: "absolute",
      left: m.px(x1),
      top: m.py(y1) - thick / 2,
      width: len,
      height: thick,
      borderRadius: thick / 2,
      backgroundColor: stroke,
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

function poly(props, closed) {
  const m = useCtx(props);
  const pts = pointsOf(props.points);
  const stroke = color(props.stroke) || color(props.fill) || "#000";
  const els = [];
  const n = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < n; i++) {
    const a = pts[i],
      b = pts[(i + 1) % pts.length];
    els.push(
      segment(m, a[0], a[1], b[0], b[1], stroke, num(props.strokeWidth, 1), "s" + i),
    );
  }
  if (closed && color(props.fill)) els.push(...fillBars(m, pts, color(props.fill)));
  return React.createElement(React.Fragment, null, els);
}
function Polyline(props) {
  return poly(props, false);
}
function Polygon(props) {
  return poly(props, true);
}
function Line(props) {
  const m = useCtx(props);
  return segment(
    m,
    num(props.x1),
    num(props.y1),
    num(props.x2),
    num(props.y2),
    color(props.stroke) || "#000",
    num(props.strokeWidth, 1),
    "line",
  );
}

// Scanline fill: horizontal bars every ~2 local units.
function fillBars(m, pts, fill) {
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
      els.push(
        React.createElement(View, {
          key: "f" + k++,
          style: {
            position: "absolute",
            left: m.px(xs[i]),
            top: m.py(y - step / 2),
            width: Math.max(0, (xs[i + 1] - xs[i]) * m.s),
            height: step * m.s + 0.5,
            backgroundColor: fill,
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
      const rX = next(),
        rY = next();
      next();
      const large = next(),
        sweep = next();
      const x = rx(next()),
        y = ry(next());
      // Sample an ellipse arc approximation (endpoint param).
      const mx = (cx + x) / 2,
        my = (cy + y) / 2;
      const r = Math.max(rX, rY, Math.hypot(x - cx, y - cy) / 2);
      const a0 = Math.atan2(cy - my, cx - mx);
      let a1 = Math.atan2(y - my, x - mx);
      let da = a1 - a0;
      if (sweep && da < 0) da += Math.PI * 2;
      if (!sweep && da > 0) da -= Math.PI * 2;
      if (large && Math.abs(da) < Math.PI) da += da > 0 ? -Math.PI * 2 : Math.PI * 2;
      const steps = Math.max(4, Math.round(Math.abs(da) / (Math.PI / 12)));
      for (let t = 1; t <= steps; t++) {
        const a = a0 + (da * t) / steps;
        line(mx + r * Math.cos(a), my + r * Math.sin(a));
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
  const fill = color(props.fill);
  const stroke = color(props.stroke);
  const els = [];
  subs.forEach((pts, si) => {
    if (fill) els.push(...fillBars(m, pts, fill));
    if (stroke) {
      for (let i = 0; i + 1 < pts.length; i++) {
        els.push(
          segment(
            m,
            pts[i][0],
            pts[i][1],
            pts[i + 1][0],
            pts[i + 1][1],
            stroke,
            num(props.strokeWidth, 1),
            si + "-" + i,
          ),
        );
      }
    }
  });
  return React.createElement(React.Fragment, null, els);
}

function G(props) {
  const parent = React.useContext(SvgCtx);
  const t = parseTransform(props.transform);
  const value = {
    scale: parent.scale * t.scale,
    tx: parent.tx + (num(props.x) + t.tx) * parent.scale,
    ty: parent.ty + (num(props.y) + t.ty) * parent.scale,
    opacity: parent.opacity * num(props.opacity, 1),
  };
  return React.createElement(SvgCtx.Provider, { value }, props.children);
}

function SvgText(props) {
  const m = useCtx(props);
  return React.createElement(
    RNText,
    {
      style: {
        position: "absolute",
        left: m.px(0),
        top: m.py(0) - num(props.fontSize, 12) * m.s,
        fontSize: num(props.fontSize, 12) * m.s,
        color: color(props.fill) || "#000",
        opacity: m.opacity,
      },
    },
    props.children,
  );
}
function SvgImage(props) {
  const m = useCtx(props);
  const href = props.href || props.xlinkHref;
  const source = typeof href === "string" ? { uri: href } : href;
  return React.createElement(RNImage, {
    source,
    style: {
      position: "absolute",
      left: m.px(0),
      top: m.py(0),
      width: num(props.width) * m.s,
      height: num(props.height) * m.s,
      opacity: m.opacity,
    },
  });
}
function Passthrough(props) {
  return React.createElement(React.Fragment, null, props.children);
}
function Empty() {
  return null;
}

// SvgXml: parse the common tags/attrs into the components above.
function SvgXml(props) {
  const xml = String(props.xml || "");
  const vb = /viewBox="([^"]+)"/.exec(xml);
  const els = [];
  const tagRe = /<(path|rect|circle|ellipse|line|polyline|polygon)\b([^>]*)\/?>/g;
  let match,
    k = 0;
  const comps = {
    path: Path,
    rect: Rect,
    circle: Circle,
    ellipse: Ellipse,
    line: Line,
    polyline: Polyline,
    polygon: Polygon,
  };
  while ((match = tagRe.exec(xml))) {
    const attrs = {};
    const attrRe = /([\w-]+)="([^"]*)"/g;
    let a;
    while ((a = attrRe.exec(match[2]))) {
      const name = a[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      attrs[name] = isNaN(Number(a[2])) ? a[2] : Number(a[2]);
    }
    if (props.color) {
      if (attrs.fill && attrs.fill !== "none") attrs.fill = props.color;
      if (attrs.stroke) attrs.stroke = props.color;
    }
    els.push(React.createElement(comps[match[1]], Object.assign({ key: k++ }, attrs)));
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
  // Remote SVG fetch+parse is async; render nothing until loaded.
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
  Defs: Empty,
  LinearGradient: Empty,
  RadialGradient: Empty,
  Stop: Empty,
  ClipPath: Empty,
  Mask: Empty,
  Pattern: Empty,
  Use: Empty,
  Symbol: Passthrough,
  Marker: Empty,
  ForeignObject: Passthrough,
  SvgXml,
  SvgUri,
  SvgCss: Empty,
  SvgWithCss: Empty,
  SvgCssUri: Empty,
  __test: { parsePath, pointsOf },
};
Object.defineProperty(module.exports, "__esModule", { value: true });
