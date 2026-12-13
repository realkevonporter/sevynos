"use strict";
// W7 Wave B tests: screens detents, safe-area frame/edges,
// pager drag, svg shapes/path/xml, webview over sevyn web CLI.
// Run: node v2/tokrah/shim/test-w7-wave-b.js
const assert = require("node:assert/strict");
const Module = require("node:module");

let currentInstance = null;
let effects = [];
const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat() };
  },
  forwardRef(render) {
    return (props) => render(props, props && props.ref);
  },
  createContext(def) {
    const ctx = { _def: def, Provider: function Provider() {} };
    return ctx;
  },
  useContext(ctx) {
    currentInstance.index++;
    return ctx._value !== undefined ? ctx._value : ctx._def;
  },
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
      const slot = { value: typeof initial === "function" ? initial() : initial };
      slot.setter = (next) => {
        slot.value = typeof next === "function" ? next(slot.value) : next;
      };
      inst.slots[index] = slot;
    }
    return [inst.slots[index].value, inst.slots[index].setter];
  },
  useEffect(fn) {
    currentInstance.index++;
    effects.push(fn);
  },
  useMemo(fn) {
    currentInstance.index++;
    return fn();
  },
  useCallback(fn) {
    currentInstance.index++;
    return fn;
  },
  useImperativeHandle(ref, create) {
    currentInstance.index++;
    if (ref) ref.current = create();
  },
  Children: {
    toArray(children) {
      if (children == null) return [];
      return (Array.isArray(children) ? children : [children]).filter(
        (c) => c != null && c !== false,
      );
    },
    forEach(children, fn) {
      ReactStub.Children.toArray(children).forEach(fn);
    },
  },
  isValidElement(el) {
    return !!el && typeof el === "object" && "type" in el;
  },
  cloneElement(el, props) {
    return {
      type: el.type,
      props: Object.assign({}, el.props, props),
      children: el.children,
    };
  },
  Fragment: "Fragment",
};
function makeInstance() {
  return { slots: [], index: 0 };
}
function render(inst, fn) {
  currentInstance = inst;
  inst.index = 0;
  effects = [];
  const out = fn();
  currentInstance = null;
  return out;
}
const RNStub = {
  View: function View() {},
  Text: function Text() {},
  Image: function Image() {},
  Pressable: function Pressable() {},
  Dimensions: { get: () => ({ width: 480, height: 800 }) },
  useWindowDimensions: () => ({ width: 480, height: 800 }),
};
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "react") return ReactStub;
  if (request === "react-native") return RNStub;
  if (request.startsWith("react-native/Libraries/")) throw new Error("no registry");
  return originalLoad.call(this, request, ...args);
};
const Screens = require("./stub-screens");
const SafeArea = require("./stub-safe-area");
const { PagerView } = require("./stub-pager-view");
const Svg = require("./stub-svg");
const { WebView } = require("./stub-webview");
Module._load = originalLoad;

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log("ok - " + name);
}

// -- Safe area: real portrait frame, edges padding.
check(
  "initial frame from Dimensions",
  SafeArea.initialWindowMetrics.frame.width === 480 &&
    SafeArea.initialWindowMetrics.frame.height === 800,
);
{
  const inst = makeInstance();
  const tree = render(inst, () =>
    SafeArea.SafeAreaView({ edges: ["top"], style: { flex: 1 }, children: "x" }),
  );
  check(
    "SafeAreaView pads only listed edges",
    tree.props.style[0].paddingTop === 0 && !("paddingBottom" in tree.props.style[0]),
  );
}

// -- Screens: sheet detent half-height + grabber; push full.
{
  const inst = makeInstance();
  let tree = render(inst, () =>
    Screens.Screen({
      stackPresentation: "formSheet",
      sheetAllowedDetents: [0.5, 1],
      children: "x",
    }),
  );
  // Screen -> ScreenOverlay element; render overlay
  const overlay = render(makeInstance(), () => tree.type(tree.props));
  check("detent max=1 full height", overlay.props.style[0].top === 0);
  tree = render(makeInstance(), () =>
    Screens.Screen({
      stackPresentation: "formSheet",
      sheetAllowedDetents: [0.5],
      sheetGrabberVisible: true,
      children: "x",
    }),
  );
  const sheet = render(makeInstance(), () => tree.type(tree.props));
  check(
    "detent 0.5 bottom sheet + grabber",
    sheet.props.style[0].height === "50%" &&
      sheet.props.style[0].bottom === 0 &&
      sheet.children[0] != null,
  );
  check("enableFreeze exported", typeof Screens.enableFreeze === "function");
}

// -- Pager: drag swipe, onPageScroll, scrollEnabled gate.
{
  const events = [];
  const ref = { current: null };
  const inst = makeInstance();
  const kids = [0, 1, 2].map((i) => ReactStub.createElement("Page", { key: i, page: i }));
  const renderPager = (extra) =>
    render(inst, () =>
      PagerView(
        Object.assign(
          {
            ref,
            children: kids,
            onPageSelected: (e) => events.push(["sel", e.nativeEvent.position]),
            onPageScroll: (e) => events.push(["scroll", e.nativeEvent.position]),
          },
          extra || {},
        ),
      ),
    );
  let tree = renderPager();
  check("pager renders page 0", tree.children[0].children[0].props.page === 0);
  tree.props.onTouchStart({ nativeEvent: { pageX: 400, pageY: 0 } });
  tree.props.onTouchMove({ nativeEvent: { pageX: 200, pageY: 0 } });
  tree = renderPager();
  check("drag mounts incoming page", tree.children.length === 2);
  tree.props.onTouchEnd();
  tree = renderPager();
  check(
    "drag left selects page 1",
    tree.children[0].children[0].props.page === 1 &&
      events.some((e) => e[0] === "sel" && e[1] === 1) &&
      events.some((e) => e[0] === "scroll"),
  );
  ref.current.setPageWithoutAnimation(2);
  tree = renderPager();
  check("setPageWithoutAnimation", tree.children[0].children[0].props.page === 2);
  // scrollEnabled false blocks drag
  tree = renderPager({ scrollEnabled: false });
  tree.props.onTouchStart({ nativeEvent: { pageX: 100, pageY: 0 } });
  tree.props.onTouchMove({ nativeEvent: { pageX: 400, pageY: 0 } });
  tree.props.onTouchEnd();
  tree = renderPager({ scrollEnabled: false });
  check(
    "scrollEnabled false blocks swipe",
    tree.children[0].children[0].props.page === 2,
  );
}

// -- SVG: path parse, shapes render, SvgXml.
{
  const subs = Svg.__test.parsePath("M0 0 L10 0 L10 10 Z");
  check("path M/L/Z closed", subs.length === 1 && subs[0].length === 4 && subs[0].closed);
  const curve = Svg.__test.parsePath("M0 0 C 5 0 5 10 10 10");
  check("path cubic sampled", curve[0].length === 13);
  const rel = Svg.__test.parsePath("m1 1 h8 v8 h-8 z");
  check("path relative", rel[0][2][0] === 9 && rel[0][2][1] === 9);
  const inst = makeInstance();
  const tree = render(inst, () =>
    Svg.default({
      width: 24,
      height: 24,
      viewBox: "0 0 24 24",
      children: ReactStub.createElement(Svg.Circle, {
        cx: 12,
        cy: 12,
        r: 10,
        fill: "red",
      }),
    }),
  );
  check("Svg container sized", tree.props.style[0].width === 24);
  const xml = render(makeInstance(), () =>
    Svg.SvgXml({
      xml: '<svg viewBox="0 0 24 24"><path d="M2 2h20v20H2z" fill="#fff"/></svg>',
      width: 24,
      height: 24,
    }),
  );
  check(
    "SvgXml parses path",
    xml.children.length === 1 && xml.props.viewBox === "0 0 24 24",
  );
  const pathTree = render(makeInstance(), () =>
    Svg.Path({ d: "M0 0 L10 10", stroke: "#000", strokeWidth: 2 }),
  );
  check(
    "Path stroke segment",
    pathTree.children.length === 1 &&
      pathTree.children[0].props.style.transform[0].rotate === "45deg",
  );
}

// -- WebView: open-tab via Sevyn.execAsync, ref verbs, events.
(async () => {
  const calls = [];
  globalThis.Sevyn = {
    execAsync: async (cmd) => {
      calls.push(cmd);
      if (cmd.includes('"open-tab"')) {
        return '0\n{"tab":{"id":"t1","url":"https://example.com","title":"Ex","loading":false,"canGoBack":true,"canGoForward":false}}';
      }
      if (cmd.includes('"tabs"')) {
        return '0\n{"tabs":[{"id":"t1","url":"https://example.com","title":"Ex","loading":false,"canGoBack":true}],"activeId":"t1"}';
      }
      return '0\n{"tab":{"id":"t1","url":"https://example.com","loading":false}}';
    },
  };
  const events = [];
  const ref = { current: null };
  const inst = makeInstance();
  const renderWv = () =>
    render(inst, () =>
      WebView({
        ref,
        source: { uri: "https://example.com" },
        onLoad: () => events.push("load"),
        onNavigationStateChange: (e) => events.push("nav:" + e.nativeEvent.url),
      }),
    );
  renderWv();
  const mountEffects = effects.slice();
  for (const fn of mountEffects) fn();
  await new Promise((r) => setTimeout(r, 10));
  check(
    "webview open-tab called",
    calls.some((c) => c.includes('"open-tab"') && c.includes("example.com")),
  );
  check(
    "webview nav event",
    events.some((e) => e === "nav:https://example.com"),
  );
  ref.current.goBack();
  await new Promise((r) => setTimeout(r, 10));
  check(
    "webview goBack verb",
    calls.some((c) => c.includes('"back"') && c.includes('"t1"')),
  );
  check("injectJavaScript honest false", ref.current.injectJavaScript("1") === false);
  delete globalThis.Sevyn;
  console.log("W7 WAVE B TEST PASSED (" + passed + " checks)");
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
