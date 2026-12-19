"use strict";
// Real Reanimated + bottom-sheet slice test.
// Run: node v2/tokrah/shim/test-reanimated-real.js
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

let currentInstance = null;
const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat() };
  },
  Fragment: Symbol("Fragment"),
  forwardRef(render) {
    return (props) => render(props, props && props.ref);
  },
  createContext(def) {
    const ctx = { _current: def };
    ctx.Provider = function Provider() {};
    return ctx;
  },
  useContext(ctx) {
    return ctx._current;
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
      const slot = { value: initial };
      slot.setter = (next) => {
        slot.value = typeof next === "function" ? next(slot.value) : next;
        if (inst.onUpdate) inst.onUpdate();
      };
      inst.slots[index] = slot;
    }
    return [inst.slots[index].value, inst.slots[index].setter];
  },
  useCallback(fn) {
    currentInstance.index++;
    return fn;
  },
  useEffect() {
    currentInstance.index++;
  },
  useMemo(fn) {
    currentInstance.index++;
    return fn();
  },
  useImperativeHandle(ref, create) {
    currentInstance.index++;
    if (ref && typeof ref === "object") ref.current = create();
  },
};
function makeInstance() {
  return { slots: [], index: 0, onUpdate: null, renders: 0 };
}
function render(inst, fn) {
  currentInstance = inst;
  inst.index = 0;
  inst.renders++;
  const out = fn();
  currentInstance = null;
  return out;
}
const RNStub = {
  View: function View() {},
  Text: function Text() {},
  Image: function Image() {},
  Pressable: function Pressable() {},
  ScrollView: function ScrollView() {},
  FlatList: function FlatList() {},
  TextInput: function TextInput() {},
  Dimensions: { get: () => ({ width: 400, height: 800 }) },
};
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "react") return ReactStub;
  if (request === "react-native") return RNStub;
  return originalLoad.call(this, request, ...args);
};
const R = require("./stub-reanimated");
const Sheet = require("./stub-bottom-sheet");
Module._load = originalLoad;

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log("ok - " + name);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // Byte parity Tokrah <-> app-build.
  for (const f of ["stub-reanimated.js", "stub-bottom-sheet.js"]) {
    const a = fs.readFileSync(path.join(__dirname, f));
    const b = fs.readFileSync(path.join(__dirname, "../../app-build/stubs", f));
    check("parity " + f, a.equals(b));
  }

  const sv = R.makeMutable(0);
  sv.value = R.withSpring(100, { stiffness: 300, damping: 30 });
  await sleep(900);
  check("spring settles at target", Math.abs(sv.value - 100) < 0.01);

  const clamped = R.makeMutable(0);
  clamped.value = R.withClamp({ min: 0, max: 10 }, R.withTiming(100, { duration: 50 }));
  await sleep(150);
  check("withClamp bounds value", clamped.value === 10);

  const seq = R.makeMutable(0);
  seq.value = R.withSequence(
    R.withTiming(10, { duration: 30 }),
    R.withDelay(20, R.withTiming(20, { duration: 30 })),
  );
  await sleep(250);
  check("sequence+delay completes", seq.value === 20);

  const rep = R.makeMutable(0);
  rep.value = R.withRepeat(R.withTiming(10, { duration: 30 }), 2, true);
  await sleep(250);
  check("repeat reverse returns to start", Math.abs(rep.value) < 0.01);

  let cancelFinished = null;
  const canc = R.makeMutable(0);
  canc.value = R.withTiming(100, { duration: 500 }, (fin) => {
    cancelFinished = fin;
  });
  await sleep(50);
  R.cancelAnimation(canc);
  await sleep(30);
  check("cancelAnimation callback finished=false", cancelFinished === false);

  const decay = R.makeMutable(0);
  decay.value = R.withDecay({ velocity: 1000, clamp: [0, 50] });
  await sleep(400);
  check("decay respects clamp", decay.value <= 50 && decay.value > 0);

  check(
    "interpolateColor midpoint",
    R.interpolateColor(0.5, [0, 1], ["#000000", "#ffffff"]) === "rgba(128, 128, 128, 1)",
  );
  check("Easing bezier endpoints", R.Easing.bezier(0.42, 0, 1, 1)(0) === 0);

  // Derived + reaction via hooks.
  const base = R.makeMutable(2);
  const inst1 = makeInstance();
  const derived = render(inst1, () => R.useDerivedValue(() => base.value * 10));
  check("derived initial", derived.value === 20);
  base.value = 3;
  check("derived tracks", derived.value === 30);

  // Animated component: shared change applies natively, no re-render.
  const opacity = R.makeMutable(0);
  const inst2 = makeInstance();
  let element = null;
  const renderAnimated = () => {
    element = render(inst2, () => {
      const style = R.useAnimatedStyle(() => ({ opacity: opacity.value }));
      return R.default.View({ style });
    });
    return element;
  };
  renderAnimated();
  const nativeCalls = [];
  element.props.ref({
    setNativeProps: (p) => nativeCalls.push(p),
  });
  const rendersBefore = inst2.renders;
  opacity.value = 0.7; // gesture-style direct shared write
  check(
    "gesture shared value applies via setNativeProps",
    nativeCalls.length > 0 &&
      JSON.stringify(nativeCalls[nativeCalls.length - 1].style).includes("0.7"),
  );
  check("no React re-render on shared change", inst2.renders === rendersBefore);

  // Entering animation completes with callback.
  let enteringDone = false;
  const inst3 = makeInstance();
  const el3 = render(inst3, () =>
    R.default.View({
      entering: R.FadeIn.duration(60).withCallback(() => {
        enteringDone = true;
      }),
    }),
  );
  el3.props.ref({ setNativeProps: () => {} });
  await sleep(250);
  check("entering completes", enteringDone === true);

  // Bottom sheet: expand springs to snap height, animatedPosition live.
  const animatedPosition = R.makeMutable(800);
  const ref = { current: null };
  let closed = 0;
  const inst4 = makeInstance();
  let tree = null;
  const renderSheet = () => {
    tree = render(inst4, () =>
      Sheet.BottomSheet({
        ref,
        index: -1,
        snapPoints: [200, 400],
        enablePanDownToClose: true,
        animatedPosition,
        onClose: () => closed++,
        children: "content",
      }),
    );
    return tree;
  };
  inst4.onUpdate = () => renderSheet();
  renderSheet();
  check("sheet closed renders null", tree === null);
  ref.current.expand();
  await sleep(900);
  renderSheet();
  const findSheet = (node) => {
    if (!node || typeof node !== "object") return null;
    const st = node.props && node.props.style;
    if (
      Array.isArray(st) &&
      st.some((s) => s && typeof s.height === "number" && s.width === "100%")
    )
      return node;
    for (const c of node.children || []) {
      const f = findSheet(c);
      if (f) return f;
    }
    return null;
  };
  const sheetNode = findSheet(tree);
  check("sheet mounted after expand", !!sheetNode);
  const heightStyle = sheetNode.props.style.find(
    (s) => s && typeof s.height === "number",
  );
  check("sheet springs to 400 snap", Math.abs(heightStyle.height - 400) < 2);
  check("animatedPosition tracks (800-400)", Math.abs(animatedPosition.value - 400) < 2);

  // Pan down fast on handle -> close + onClose after animation.
  const findHandle = (node) => {
    if (!node || typeof node !== "object") return null;
    if (node.props && node.props.onResponderGrant) return node;
    for (const c of node.children || []) {
      const f = findHandle(c);
      if (f) return f;
    }
    return null;
  };
  const handleNode = findHandle(tree);
  check("handle pan handlers present", !!handleNode);
  handleNode.props.onResponderGrant({ nativeEvent: { pageY: 400 } });
  handleNode.props.onResponderMove({ nativeEvent: { pageY: 750 } });
  handleNode.props.onResponderRelease({ nativeEvent: { pageY: 750 } });
  await sleep(1000);
  check("pan-down closes, onClose once", closed === 1);
  renderSheet();
  check("sheet unmounted after close", tree === null);

  console.log(`REANIMATED REAL TEST PASSED (${passed} checks)`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
