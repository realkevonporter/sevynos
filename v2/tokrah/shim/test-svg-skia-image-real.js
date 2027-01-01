"use strict";
// S3 real-not-shims: SVG gradients/clip/use/dash/SvgXml, Skia
// path paint + snapshot parity (gradient/text/image), expo-image
// contentPosition/transition/cachePolicy, AVIF-first candidates.
// Run: node v2/tokrah/shim/test-svg-skia-image-real.js
const assert = require("node:assert/strict");
const Module = require("node:module");

let currentInstance = null;
const ReactStub = {
  createElement(type, props, ...children) {
    const flat = children
      .flat(Infinity)
      .filter((c) => c !== null && c !== undefined && c !== false);
    return {
      type,
      props: { ...(props || {}), children: flat.length === 1 ? flat[0] : flat },
      children: flat,
    };
  },
  createContext(defaultValue) {
    const ctx = { _currentValue: defaultValue };
    ctx.Provider = function Provider(props) {
      const prev = ctx._currentValue;
      ctx._currentValue = props.value;
      const out = renderTree(props.children, currentInstance || makeInstance());
      ctx._currentValue = prev;
      return out;
    };
    return ctx;
  },
  useContext(ctx) {
    return ctx._currentValue;
  },
  cloneElement(el, props) {
    return { ...el, props: { ...el.props, ...props } };
  },
  Fragment: "Fragment",
  useRef(initial) {
    const inst = currentInstance;
    const index = inst.index++;
    if (!inst.slots[index]) inst.slots[index] = { current: initial };
    return inst.slots[index];
  },
  useState(initial) {
    const inst = currentInstance;
    const index = inst.index++;
    if (!inst.slots[index]) {
      const slot = { value: initial };
      slot.setter = (next) => {
        slot.value = typeof next === "function" ? next(slot.value) : next;
      };
      inst.slots[index] = slot;
    }
    return [inst.slots[index].value, inst.slots[index].setter];
  },
  useEffect(fn) {
    const inst = currentInstance;
    const index = inst.index++;
    if (!inst.effects[index]) inst.effects[index] = fn;
  },
};
function makeInstance() {
  return { slots: [], effects: [], index: 0 };
}
// Render an element tree: call function components recursively,
// honouring context providers.
function renderTree(el, inst) {
  if (!el || typeof el !== "object") return el;
  if (Array.isArray(el)) return el.map((c) => renderTree(c, inst));
  if (typeof el.type === "function" && !HOST_TYPES.has(el.type)) {
    currentInstance = inst;
    inst.index = 0;
    const out = el.type(el.props);
    currentInstance = null;
    return renderTree(out, inst);
  }
  return {
    ...el,
    children: (el.children || []).map((c) => renderTree(c, inst)),
  };
}
function collect(el, pred, out = []) {
  if (!el || typeof el !== "object") return out;
  if (Array.isArray(el)) {
    el.forEach((c) => collect(c, pred, out));
    return out;
  }
  if (pred(el)) out.push(el);
  (el.children || []).forEach((c) => collect(c, pred, out));
  if (el.props && el.props.children && el.children === undefined)
    collect(el.props.children, pred, out);
  return out;
}
const HOST_TYPES = new Set();
const RNStub = {
  View: function View() {},
  Text: function Text() {},
  Image: Object.assign(function Image() {}, {
    prefetch: () => Promise.resolve(true),
    getSize: (uri, ok) => ok(200, 100),
  }),
};
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "react") return ReactStub;
  if (request === "react-native") return RNStub;
  return originalLoad.call(this, request, ...args);
};
HOST_TYPES.add(RNStub.View).add(RNStub.Text).add(RNStub.Image);
const Svg = require("./stub-svg");
const SkiaMod = require("./stub-skia");
const ExpoImage = require("./stub-expo-image-fabric");
const imageSource = require("./image-source");
Module._load = originalLoad;

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log("ok - " + name);
}
const el = ReactStub.createElement;

(async () => {
  // ---- SVG gradients ----
  const gradTree = renderTree(
    el(
      Svg.Svg,
      { width: 100, height: 100, viewBox: "0 0 100 100" },
      el(
        Svg.Defs,
        null,
        el(
          Svg.LinearGradient,
          { id: "g1", x1: "0", y1: "0", x2: "1", y2: "0" },
          el(Svg.Stop, { offset: "0", stopColor: "#ff0000" }),
          el(Svg.Stop, { offset: "1", stopColor: "#0000ff" }),
        ),
        el(
          Svg.RadialGradient,
          { id: "g2", cx: "0.5", cy: "0.5", r: "0.5" },
          el(Svg.Stop, { offset: "0%", stopColor: "#ffffff" }),
          el(Svg.Stop, { offset: "100%", stopColor: "#000000", stopOpacity: 0.5 }),
        ),
        el(Svg.ClipPath, { id: "clip1" }, el(Svg.Circle, { cx: 50, cy: 50, r: 40 })),
      ),
      el(Svg.Rect, { x: 0, y: 0, width: 100, height: 50, fill: "url(#g1)" }),
      el(Svg.Circle, { cx: 50, cy: 75, r: 20, fill: "url(#g2)" }),
      el(
        Svg.G,
        { clipPath: "url(#clip1)" },
        el(Svg.Rect, { x: 0, y: 0, width: 100, height: 100, fill: "#00ff00" }),
      ),
    ),
    makeInstance(),
  );
  const views = collect(gradTree, (e) => e.type === RNStub.View);
  const lin = views.find(
    (v) =>
      v.props.style &&
      String(v.props.style.backgroundImage || "").includes("linear-gradient"),
  );
  check("SVG linear gradient paints backgroundImage", !!lin);
  check(
    "SVG linear gradient angle/stops",
    /linear-gradient\(90deg, rgba\(255,0,0,1\) 0%, rgba\(0,0,255,1\) 100%\)/.test(
      lin.props.style.backgroundImage,
    ),
  );
  const rad = views.find(
    (v) =>
      v.props.style &&
      String(v.props.style.backgroundImage || "").includes("radial-gradient"),
  );
  check("SVG radial gradient paints backgroundImage", !!rad);
  check(
    "SVG radial stop-opacity honoured",
    rad.props.style.backgroundImage.includes("rgba(0,0,0,0.5)"),
  );
  const clip = views.find(
    (v) =>
      v.props.style &&
      v.props.style.overflow === "hidden" &&
      v.props.style.width === 80 &&
      v.props.style.borderRadius === 40,
  );
  check("SVG ClipPath circle clips exact (80px, radius 40)", !!clip);

  // Arc endpoint-to-center (SVG F.6.5): Tokrah tabbar pill — left
  // semicircle + concave right scoop around the create circle. The
  // scoop center is (320,29), deepest point x=286; the old
  // chord-midpoint center cut it to x=266.
  const pill = Svg.__test
    .parsePath("M 29 0 L 300 1.51 A 34 34 0 0 0 300 56.49 L 29 58 A 29 29 0 0 1 29 0 Z")
    .flat();
  const pillXs = pill.map((p) => p[0]);
  check(
    "SVG arc scoop deepest point x≈286 (Tokrah pill)",
    Math.abs(Math.min(...pillXs.filter((x) => x > 200)) - 286) < 1,
  );
  check("SVG arc left semicircle reaches x≈0", Math.abs(Math.min(...pillXs)) < 1);
  // Large-arc + sweep pick the long way around; rotation tilts ellipse.
  const largeArc = Svg.__test.parsePath("M0 0 A50 50 0 1 1 60 0").flat();
  check(
    "SVG large-arc sweep goes the long way (y beyond chord)",
    Math.max(...largeArc.map((p) => Math.abs(p[1]))) > 60,
  );
  const smallArc = Svg.__test.parsePath("M0 0 A50 50 0 0 1 60 0").flat();
  check(
    "SVG small-arc stays shallow",
    Math.max(...smallArc.map((p) => Math.abs(p[1]))) < 15,
  );
  const rotated = Svg.__test.parsePath("M0 0 A60 20 90 0 1 0 80").flat();
  check(
    "SVG rotated ellipse arc bulges sideways",
    Math.max(...rotated.map((p) => Math.abs(p[0]))) > 5,
  );
  const shrunk = Svg.__test.parsePath("M0 0 A10 10 0 0 1 100 0").flat();
  check(
    "SVG undersized radii scale up to reach endpoint",
    Math.abs(shrunk[shrunk.length - 1][0] - 100) < 0.001 &&
      Math.max(...shrunk.map((p) => Math.abs(p[1]))) > 40,
  );

  // Path gradient fill bars + dash stroke.
  const pathTree = renderTree(
    el(
      Svg.Svg,
      { width: 100, height: 100, viewBox: "0 0 100 100" },
      el(
        Svg.Defs,
        null,
        el(
          Svg.LinearGradient,
          { id: "gp", x1: 0, y1: 0, x2: 0, y2: 1 },
          el(Svg.Stop, { offset: 0, stopColor: "#ff0000" }),
          el(Svg.Stop, { offset: 1, stopColor: "#0000ff" }),
        ),
      ),
      el(Svg.Path, { d: "M0 0 H100 V100 H0 Z", fill: "url(#gp)" }),
      el(Svg.Path, {
        d: "M0 50 H100",
        stroke: "#000",
        strokeWidth: 2,
        strokeDasharray: "10 10",
        fill: "none",
      }),
    ),
    makeInstance(),
  );
  const bars = collect(pathTree, (e) => e.type === RNStub.View).filter(
    (v) => v.props.style && v.props.style.backgroundColor,
  );
  const topBar = bars.find((v) => v.props.style.top < 5);
  const bottomBar = bars.find((v) => v.props.style.top > 90);
  check(
    "SVG path gradient fill: top bar reddish",
    topBar && /rgba\(2[0-9]{2},0,/.test(topBar.props.style.backgroundColor),
  );
  check(
    "SVG path gradient fill: bottom bar bluish",
    bottomBar && /rgba\([0-9]+,0,2[0-9]{2},/.test(bottomBar.props.style.backgroundColor),
  );
  const dashes = bars.filter((v) => v.props.style.height === 2);
  check(
    "SVG strokeDasharray splits into dashes",
    dashes.length >= 4 && dashes.length <= 6,
  );

  // Use + SvgXml nested.
  const xmlTree = renderTree(
    el(Svg.SvgXml, {
      width: 48,
      height: 48,
      xml: `<svg viewBox="0 0 24 24"><defs><linearGradient id="a" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient><clipPath id="c"><rect x="2" y="2" width="20" height="20" rx="4"/></clipPath></defs><g clip-path="url(#c)"><rect x="0" y="0" width="24" height="24" fill="url(#a)"/></g><text x="12" y="14" font-size="6" text-anchor="middle" fill="#fff">Hi</text></svg>`,
    }),
    makeInstance(),
  );
  const xmlViews = collect(xmlTree, (e) => e.type === RNStub.View);
  check(
    "SvgXml nested gradient paints",
    xmlViews.some((v) =>
      String((v.props.style || {}).backgroundImage || "").includes(
        "linear-gradient(180deg",
      ),
    ),
  );
  check(
    "SvgXml clipPath clips",
    xmlViews.some(
      (v) => (v.props.style || {}).overflow === "hidden" && v.props.style.width === 40,
    ),
  );
  const xmlText = collect(xmlTree, (e) => e.type === RNStub.Text);
  check("SvgXml text paints", xmlText.length === 1);

  // ---- Skia path paint + snapshot parity ----
  const { Skia } = SkiaMod;
  const tri = Skia.Path.Make();
  tri.moveTo(0, 0);
  tri.lineTo(100, 0);
  tri.lineTo(0, 100);
  tri.close();
  const pathEls = renderTree(
    el(SkiaMod.Path, { path: tri, color: "#ff0000" }),
    makeInstance(),
  );
  const pathBars = collect(pathEls, (e) => e.type === RNStub.View);
  check("Skia Path paints real geometry (not bounds)", pathBars.length > 10);
  const wideBar = pathBars.find((v) => v.props.style.width > 90);
  const narrowBar = pathBars.find(
    (v) => v.props.style.top > 90 && v.props.style.width < 20,
  );
  check("Skia Path triangle narrows toward bottom", !!wideBar && !!narrowBar);

  // Snapshot: gradient + text + image pixels.
  const scene = [
    el(
      SkiaMod.Rect,
      { x: 0, y: 0, width: 100, height: 100 },
      el(SkiaMod.LinearGradient, {
        start: { x: 0, y: 0 },
        end: { x: 100, y: 0 },
        colors: ["#ff0000", "#0000ff"],
      }),
    ),
    el(SkiaMod.Text, {
      x: 10,
      y: 90,
      text: "HI",
      font: SkiaMod.matchFont({ fontSize: 20 }),
      color: "#ffffff",
    }),
  ];
  const ops = SkiaMod.__test.recordScene(scene, 0, 0, []);
  const px = SkiaMod.__test.rasterize(ops, 100, 100);
  const at = (x, y) => [px[(y * 100 + x) * 4], px[(y * 100 + x) * 4 + 2]];
  check("Skia snapshot gradient left red", at(2, 50)[0] > 230 && at(2, 50)[1] < 30);
  check("Skia snapshot gradient right blue", at(97, 50)[1] > 230 && at(97, 50)[0] < 30);
  check(
    "Skia snapshot gradient midpoint purple",
    Math.abs(at(50, 50)[0] - 128) < 12 && Math.abs(at(50, 50)[1] - 128) < 12,
  );
  // Text "HI" at y baseline 90, scale 4: glyph pixels near x=10..30, y=70..90 white-ish over gradient.
  let whiteish = 0;
  for (let y = 68; y < 92; y++)
    for (let x = 8; x < 40; x++) {
      const i = (y * 100 + x) * 4;
      if (px[i] > 200 && px[i + 1] > 200 && px[i + 2] > 200) whiteish++;
    }
  check("Skia snapshot text rasterizes", whiteish > 20);

  // PNG roundtrip: snapshot encode -> MakeImageFromEncoded decode.
  const png = SkiaMod.__test.pngEncode(px, 100, 100);
  const img = Skia.Image.MakeImageFromEncoded({ _bytes: png });
  check("Skia MakeImageFromEncoded decodes PNG", !!img && img.width === 100);
  check(
    "Skia decoded pixels match",
    img && Math.abs(img._pixels[(50 * 100 + 2) * 4] - px[(50 * 100 + 2) * 4]) <= 1,
  );
  const imgScene = [el(SkiaMod.Image, { image: img, x: 0, y: 0, width: 50, height: 50 })];
  const imgPx = SkiaMod.__test.rasterize(
    SkiaMod.__test.recordScene(imgScene, 0, 0, []),
    100,
    100,
  );
  check("Skia snapshot image pixels paint", imgPx[(25 * 100 + 2) * 4] > 200);

  // Path stroke snapshot.
  const line = Skia.Path.Make();
  line.moveTo(0, 50);
  line.lineTo(100, 50);
  const strokePx = SkiaMod.__test.rasterize(
    SkiaMod.__test.recordScene(
      [
        el(SkiaMod.Path, {
          path: line,
          color: "#00ff00",
          style: "stroke",
          strokeWidth: 4,
        }),
      ],
      0,
      0,
      [],
    ),
    100,
    100,
  );
  check(
    "Skia snapshot path stroke paints",
    strokePx[(50 * 100 + 50) * 4 + 1] > 200 && strokePx[(10 * 100 + 50) * 4 + 1] === 0,
  );

  // ---- expo-image ----
  check(
    "expo-image positionOf top left",
    JSON.stringify(ExpoImage.Image.__test.positionOf("top left")) === '{"x":0,"y":0}',
  );
  check(
    "expo-image positionOf percent",
    JSON.stringify(ExpoImage.Image.__test.positionOf("25% 75%")) ===
      '{"x":0.25,"y":0.75}',
  );
  const rect = ExpoImage.Image.__test.fitRect(100, 100, 200, 100, "cover", {
    x: 0,
    y: 0.5,
  });
  check("expo-image cover fitRect posX=0", rect.left === 0 && rect.width === 200);
  const sd = ExpoImage.Image.__test.fitRect(100, 100, 40, 20, "scale-down", {
    x: 0.5,
    y: 0.5,
  });
  check("expo-image scale-down no upscale", sd.width === 40 && sd.left === 30);
  check(
    "expo-image cachePolicy none -> reload",
    ExpoImage.Image.__test.cacheFor("none") === "reload",
  );
  check(
    "expo-image cachePolicy memory-disk -> force-cache",
    ExpoImage.Image.__test.cacheFor("memory-disk") === "force-cache",
  );
  check(
    "expo-image clearMemoryCache honest false",
    (await ExpoImage.Image.clearMemoryCache()) === false,
  );
  check(
    "expo-image blurhash DC colour",
    /^rgb\(/.test(
      ExpoImage.Image.__test.blurhashDcColor("LEHV6nWB2yk8pyo0adR*.7kCMdnj") || "",
    ),
  );

  const expoTree = renderTree(
    el(ExpoImage.Image, {
      source: { uri: "https://x.test/users/u/post/2026/1/abc.avif" },
      contentFit: "cover",
      contentPosition: "top",
      cachePolicy: "none",
      transition: 200,
      placeholder: { blurhash: "LEHV6nWB2yk8pyo0adR*.7kCMdnj" },
      style: { width: 100, height: 100 },
    }),
    makeInstance(),
  );
  const expoImgs = collect(expoTree, (e) => e.type === RNStub.Image);
  check("expo-image wrapper renders inner image", expoImgs.length === 1);
  check(
    "expo-image AVIF original first + cache reload",
    expoImgs[0].props.source.uri.endsWith(".avif") &&
      expoImgs[0].props.source.cache === "reload",
  );
  const phViews = collect(expoTree, (e) => e.type === RNStub.View).filter(
    (v) => (v.props.style || {}).backgroundColor,
  );
  check("expo-image blurhash placeholder paints DC colour", phViews.length >= 1);

  // image-source candidates: AVIF first, WebP fallback.
  const cands = imageSource.candidatesFor(
    "https://cdn.test/users/u1/post/2026/12/id1.avif",
  );
  check(
    "image-source AVIF original first",
    cands[0].endsWith("id1.avif") && cands[1].includes("/thumbnails/id1.webp"),
  );

  console.log(`SVG/SKIA/IMAGE TEST PASSED (${passed} checks)`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
