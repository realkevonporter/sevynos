"use strict";
// Nav slice tests: real SafeArea host metrics, Screens freeze +
// detents, GestureHandler pinch/rotation/composition/mouseButton,
// and Tokrah/app-build byte parity for all three modules.
// Run: node v2/tokrah/shim/test-nav-real.js
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

let currentInstance = null;
let effects = [];
const ReactStub = {
  createElement(type, props, ...children) {
    const flat = children.flat();
    const finalProps = Object.assign({}, props || {});
    if (flat.length === 1) finalProps.children = flat[0];
    else if (flat.length > 1) finalProps.children = flat;
    return { type, props: finalProps, children: flat };
  },
  forwardRef(render) {
    return (props) => render(props, props && props.ref);
  },
  createContext(def) {
    return { _def: def, Provider: function Provider() {} };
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
    only(children) {
      const arr = ReactStub.Children.toArray(children);
      if (arr.length !== 1) throw new Error("only");
      return arr[0];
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
function runEffects() {
  const fns = effects.slice();
  effects = [];
  return fns.map((fn) => fn());
}

const RNStub = {
  View: function View() {},
  Text: function Text() {},
  Pressable: function Pressable() {},
  ScrollView: function ScrollView() {},
  Dimensions: { get: () => ({ width: 480, height: 800 }) },
  useWindowDimensions: () => ({ width: 480, height: 800 }),
};

// Host metrics present before the safe-area module loads: shell
// surface (top inset 32), 1280x800.
let metricsHandler = null;
globalThis.Sevyn = {
  width: 1280,
  height: 800,
  topBarHeight: 32,
  safeAreaInsets: { top: 32, bottom: 0, left: 0, right: 0 },
  windowState: "normal",
  onWindowMetrics(cb) {
    metricsHandler = cb;
    cb({
      width: 1280,
      height: 800,
      state: "normal",
      fullscreen: false,
      active: true,
      topEdge: false,
      topBarHeight: 32,
      insets: { top: 32, bottom: 0, left: 0, right: 0 },
      frame: { x: 0, y: 0, width: 1280, height: 800 },
    });
  },
};

const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "react") return ReactStub;
  if (request === "react-native") return RNStub;
  return originalLoad.call(this, request, ...args);
};
const SafeArea = require("./stub-safe-area");
const Screens = require("./stub-screens");
const GH = require("./stub-gesture-handler");
Module._load = originalLoad;

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log("ok - " + name);
}

// -- Parity: user apps get the identical modules Tokrah gets.
for (const file of ["stub-safe-area.js", "stub-screens.js", "stub-gesture-handler.js"]) {
  const tokrah = fs.readFileSync(path.join(__dirname, file), "utf8");
  const appBuild = fs.readFileSync(
    path.join(__dirname, "..", "..", "app-build", "stubs", file),
    "utf8",
  );
  check("parity " + file, tokrah === appBuild);
}

// -- SafeArea: host-backed initial metrics + live updates.
check(
  "initial metrics host-backed",
  SafeArea.initialWindowMetrics.hostBacked === true &&
    SafeArea.initialWindowMetrics.insets.top === 32 &&
    SafeArea.initialWindowMetrics.frame.width === 1280,
);
{
  const inst = makeInstance();
  const renderProvider = () =>
    render(inst, () => SafeArea.SafeAreaProvider({ children: "x" }));
  let tree = renderProvider();
  const cleanups = runEffects();
  check("provider subscribed to host metrics", typeof metricsHandler === "function");
  // Fullscreen + top-edge reveal: top inset stays 32; then reveal
  // hides: inset drops to 0 and the provider must follow.
  metricsHandler({
    width: 1920,
    height: 1080,
    state: "normal",
    fullscreen: true,
    active: true,
    topEdge: false,
    topBarHeight: 32,
    insets: { top: 0, bottom: 0, left: 0, right: 0 },
    frame: { x: 0, y: 0, width: 1920, height: 1080 },
  });
  tree = renderProvider();
  const frameProvider = tree.children[0];
  const insetsProvider = frameProvider.children[0];
  check(
    "provider follows host metric change",
    insetsProvider.props.value.top === 0 && frameProvider.props.value.width === 1920,
  );
  cleanups.forEach((fn) => typeof fn === "function" && fn());
}
{
  // edges object form: maximum vs additive, margin mode.
  const inst = makeInstance();
  SafeArea.SafeAreaInsetsContext._value = { top: 32, bottom: 10, left: 0, right: 0 };
  const tree = render(inst, () =>
    SafeArea.SafeAreaView({
      edges: { top: "maximum", bottom: "additive" },
      mode: "margin",
      style: { marginTop: 50 },
      children: "x",
    }),
  );
  const flat = Object.assign({}, ...tree.props.style.filter(Boolean));
  check(
    "SafeAreaView maximum keeps larger user margin",
    flat.marginTop === 50 && flat.marginBottom === 10,
  );
  delete SafeArea.SafeAreaInsetsContext._value;
}

// -- Screens: freeze holds the identical tree; detents drag/snap.
{
  Screens.enableFreeze(true);
  const inst = makeInstance();
  const childA = ReactStub.createElement("Child", { v: 1 });
  const renderScreen = (hidden, child) =>
    render(inst, () => Screens.Screen({ __sevynHidden: hidden, children: child }));
  let tree = renderScreen(false, childA);
  let overlay = render(makeInstance(), () => tree.type(tree.props));
  const frozenEl = overlay.children[1];
  const frozenInst = makeInstance();
  let frozenTree = render(frozenInst, () => frozenEl.type(frozenEl.props));
  check("visible screen renders children", frozenTree.children[0] === childA);
  const childB = ReactStub.createElement("Child", { v: 2 });
  tree = renderScreen(true, childB);
  overlay = render(makeInstance(), () => tree.type(tree.props));
  const frozenEl2 = overlay.children[1];
  frozenTree = render(frozenInst, () => frozenEl2.type(frozenEl2.props));
  check(
    "frozen hidden screen holds identical tree (no re-render)",
    frozenTree.children[0] === childA && frozenEl2.props.frozen === true,
  );
  tree = renderScreen(false, childB);
  overlay = render(makeInstance(), () => tree.type(tree.props));
  const frozenEl3 = overlay.children[1];
  frozenTree = render(frozenInst, () => frozenEl3.type(frozenEl3.props));
  check("unfrozen screen renders fresh children", frozenTree.children[0] === childB);
  Screens.enableFreeze(false);
}
{
  const events = [];
  const inst = makeInstance();
  const renderSheet = () =>
    render(inst, () =>
      Screens.Screen({
        stackPresentation: "formSheet",
        sheetAllowedDetents: [0.5, 1],
        sheetInitialDetentIndex: 0,
        sheetGrabberVisible: true,
        onSheetDetentChanged: (e) => events.push(e.nativeEvent),
        children: "x",
      }),
    );
  let tree = renderSheet();
  let overlay = render(inst, () => tree.type(tree.props));
  check("sheet starts at initial detent", overlay.props.style[0].height === "50%");
  overlay.props.onLayout({
    nativeEvent: { layout: { x: 0, y: 400, width: 480, height: 400 } },
  });
  overlay.props.onTouchStart({
    nativeEvent: { touches: [{ pageY: 410, locationY: 10 }] },
  });
  overlay.props.onTouchMove({
    nativeEvent: { touches: [{ pageY: 210, locationY: 10 }] },
  });
  tree = renderSheet();
  overlay = render(inst, () => tree.type(tree.props));
  check("grabber drag moves sheet", overlay.props.style[0].height === "75%");
  overlay.props.onTouchEnd({ nativeEvent: { touches: [] } });
  tree = renderSheet();
  overlay = render(inst, () => tree.type(tree.props));
  check(
    "release snaps to nearest detent + event",
    overlay.props.style[0].top === 0 &&
      events.length === 1 &&
      events[0].index === 1 &&
      events[0].detent === 1,
  );
  check("fullWindowOverlay exported", typeof Screens.FullWindowOverlay === "function");
}

// -- Gestures: pinch/rotation two-finger, composition, mouseButton.
function detector(gesture) {
  return GH.GestureDetector({
    gesture,
    children: ReactStub.createElement(RNStub.View, {}),
  });
}
function touchEvent(points, extra) {
  const touches = points.map((p, i) => ({
    pageX: p[0],
    pageY: p[1],
    locationX: p[0],
    locationY: p[1],
    identifier: i,
  }));
  return {
    nativeEvent: Object.assign(
      { touches, changedTouches: touches, timestamp: Date.now() },
      extra || {},
    ),
  };
}
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  {
    const seen = [];
    const pinch = GH.Gesture.Pinch()
      .onStart((e) => seen.push("start:" + e.numberOfPointers))
      .onUpdate((e) => seen.push("scale:" + e.scale.toFixed(2)))
      .onEnd((e) => seen.push("end:" + e.scale.toFixed(2)));
    const tree = detector(pinch);
    tree.props.onTouchStart(touchEvent([[100, 100]]));
    tree.props.onTouchStart(
      touchEvent([
        [100, 100],
        [200, 100],
      ]),
    );
    tree.props.onTouchMove(
      touchEvent([
        [50, 100],
        [250, 100],
      ]),
    );
    tree.props.onTouchEnd(touchEvent([[50, 100]]));
    tree.props.onTouchEnd(touchEvent([]));
    check(
      "pinch two-finger scale",
      seen.includes("start:2") && seen.some((s) => s === "scale:2.00"),
    );
  }
  {
    const seen = [];
    const rotation = GH.Gesture.Rotation().onUpdate((e) => seen.push(e.rotation));
    const tree = detector(rotation);
    tree.props.onTouchStart(
      touchEvent([
        [100, 100],
        [200, 100],
      ]),
    );
    tree.props.onTouchMove(
      touchEvent([
        [100, 100],
        [100, 200],
      ]),
    );
    tree.props.onTouchEnd(touchEvent([]));
    check(
      "rotation quarter turn",
      seen.length > 0 && Math.abs(Math.abs(seen[seen.length - 1]) - Math.PI / 2) < 0.01,
    );
  }
  {
    // Exclusive: double-tap wins over single-tap when both match.
    const seen = [];
    const single = GH.Gesture.Tap().onEnd(() => seen.push("single"));
    const double = GH.Gesture.Tap()
      .numberOfTaps(2)
      .onEnd(() => seen.push("double"));
    const tree = detector(GH.Gesture.Exclusive(double, single));
    tree.props.onTouchStart(touchEvent([[10, 10]]));
    tree.props.onTouchEnd(touchEvent([[10, 10]]));
    tree.props.onTouchStart(touchEvent([[10, 10]]));
    tree.props.onTouchEnd(touchEvent([[10, 10]]));
    await sleep(400);
    check("exclusive double-tap wins", seen.join() === "double");
  }
  {
    // mouseButton: right-button pointer must not start a left pan.
    const seen = [];
    const pan = GH.Gesture.Pan()
      .mouseButton(GH.MouseButton.LEFT)
      .onBegin(() => seen.push("begin"))
      .onUpdate(() => seen.push("update"));
    const tree = detector(pan);
    tree.props.onTouchStart(touchEvent([[0, 0]], { button: 2 }));
    tree.props.onTouchMove(touchEvent([[50, 0]], { button: 2 }));
    tree.props.onTouchEnd(touchEvent([[50, 0]], { button: 2 }));
    check("mouseButton filters right click", seen.length === 0);
    tree.props.onTouchStart(touchEvent([[0, 0]], { button: 0 }));
    tree.props.onTouchMove(touchEvent([[50, 0]], { button: 0 }));
    tree.props.onTouchEnd(touchEvent([[50, 0]], { button: 0 }));
    check("mouseButton allows left click", seen.includes("update"));
  }
  {
    // LongPress activates after minDuration, ends on lift.
    const seen = [];
    const lp = GH.Gesture.LongPress()
      .minDuration(30)
      .onStart(() => seen.push("start"))
      .onEnd(() => seen.push("end"));
    const tree = detector(lp);
    tree.props.onTouchStart(touchEvent([[10, 10]]));
    await sleep(70);
    tree.props.onTouchEnd(touchEvent([[10, 10]]));
    check("long press lifecycle", seen.join() === "start,end");
  }
  check(
    "DrawerLayout + createNativeWrapper exported",
    typeof GH.DrawerLayout === "function" && typeof GH.createNativeWrapper === "function",
  );
  console.log("NAV REAL TEST PASSED (" + passed + " checks)");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
