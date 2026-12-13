"use strict";
// W7 Wave A test: real Reanimated + gesture-handler SevynOS-side.
// Run: node v2/tokrah/shim/test-w7-reanimated-gesture.js
const assert = require("node:assert/strict");
const Module = require("node:module");

let currentInstance = null;
const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat() };
  },
  cloneElement(element, props, ...children) {
    return {
      type: element.type,
      props: Object.assign({}, element.props, props),
      children: children.length ? children.flat() : element.children,
    };
  },
  isValidElement: (e) => !!e && typeof e === "object" && "type" in e,
  Fragment: Symbol("Fragment"),
  forwardRef(render) {
    return (props) => render(props, props && props.ref);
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
  Children: {
    only: (c) => (Array.isArray(c) ? c[0] : c),
    forEach(children, fn) {
      (Array.isArray(children) ? children : [children]).forEach(fn);
    },
  },
};
function makeInstance() {
  return { slots: [], index: 0, onUpdate: null };
}
function render(inst, fn) {
  currentInstance = inst;
  inst.index = 0;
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
  Switch: function Switch() {},
};
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "react") return ReactStub;
  if (request === "react-native") return RNStub;
  return originalLoad.call(this, request, ...args);
};
const Reanimated = require("./stub-reanimated");
const GH = require("./stub-gesture-handler");
Module._load = originalLoad;

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log("ok - " + name);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const {
    useSharedValue,
    useDerivedValue,
    useAnimatedStyle,
    withTiming,
    withSpring,
    withSequence,
    withDelay,
    withRepeat,
    cancelAnimation,
    interpolate,
    interpolateColor,
    Easing,
    Extrapolation,
    makeMutable,
    isSharedValue,
  } = Reanimated;
  const Animated = Reanimated.default;

  // Shared value listeners + modify.
  const sv = makeMutable(0);
  check("isSharedValue", isSharedValue(sv));
  const seen = [];
  const id = sv.addListener((v) => seen.push(v));
  sv.value = 5;
  sv.modify((v) => v + 1);
  sv.removeListener(id);
  sv.value = 99;
  check("listeners fire + remove", seen.join() === "5,6");

  // withTiming actually animates through intermediate values.
  const t = makeMutable(0);
  const frames = [];
  t.addListener((v) => frames.push(v));
  let timingDone = null;
  t.value = withTiming(100, { duration: 90, easing: Easing.linear }, (fin) => {
    timingDone = fin;
  });
  await sleep(50);
  check("timing mid-flight", t.value > 10 && t.value < 95);
  await sleep(90);
  check(
    "timing completes at target",
    t.value === 100 && timingDone === true && frames.length >= 3,
  );

  // cancelAnimation stops mid-flight.
  const c = makeMutable(0);
  c.value = withTiming(100, { duration: 200, easing: Easing.linear });
  await sleep(40);
  cancelAnimation(c);
  const frozen = c.value;
  await sleep(60);
  check("cancelAnimation freezes", c.value === frozen && frozen < 100);

  // withSpring settles at target.
  const s = makeMutable(0);
  s.value = withSpring(50, { stiffness: 170, damping: 20 });
  await sleep(700);
  check("spring settles", Math.abs(s.value - 50) < 0.01);

  // Sequence + delay + repeat.
  const seq = makeMutable(0);
  seq.value = withSequence(
    withTiming(10, { duration: 30, easing: Easing.linear }),
    withDelay(30, withTiming(20, { duration: 30, easing: Easing.linear })),
  );
  await sleep(220);
  check("sequence+delay ends at 20", seq.value === 20);
  const rep = makeMutable(0);
  rep.value = withRepeat(
    withTiming(10, { duration: 30, easing: Easing.linear }),
    2,
    true,
  );
  await sleep(180);
  check("repeat reverse returns to 0", Math.abs(rep.value) < 0.01);

  // interpolate + color + easing.
  check(
    "interpolate clamp",
    interpolate(15, [0, 10], [0, 100], Extrapolation.CLAMP) === 100 &&
      interpolate(5, [0, 10], [0, 100]) === 50 &&
      interpolate(-5, [0, 10], [0, 100]) === -50,
  );
  check(
    "interpolateColor midpoint",
    interpolateColor(0.5, [0, 1], ["#000000", "#ffffff"]) === "rgba(128, 128, 128, 1)",
  );
  check(
    "bezier easing endpoints",
    Easing.bezier(0.42, 0, 0.58, 1)(0) === 0 &&
      Easing.bezier(0.42, 0, 0.58, 1)(1) === 1 &&
      Math.abs(Easing.bezier(0.42, 0, 0.58, 1)(0.5) - 0.5) < 0.01,
  );

  // Derived value tracks dependencies.
  const base = makeMutable(2);
  const inst = makeInstance();
  const derived = render(inst, () => useDerivedValue(() => base.value * 10));
  check("derived initial", derived.value === 20);
  base.value = 3;
  check("derived updates", derived.value === 30);

  // Animated style re-renders when its shared value changes.
  const opacity = makeMutable(0);
  const viewInst = makeInstance();
  let renders = 0;
  const renderView = () =>
    render(viewInst, () => {
      renders++;
      const style = useAnimatedStyle(() => ({ opacity: opacity.value }));
      return Animated.View({ style: [{ width: 10 }, style] });
    });
  viewInst.onUpdate = () => renderView();
  let tree = renderView();
  check(
    "animated style initial",
    tree.type === RNStub.View && tree.props.style[1].opacity === 0,
  );
  opacity.value = withTiming(1, { duration: 60, easing: Easing.linear });
  await sleep(140);
  tree = renderView();
  check(
    "animated style animates to 1 with re-renders",
    tree.props.style[1].opacity === 1 && renders > 3,
  );

  // Entering animation plays on mount.
  const enterInst = makeInstance();
  const renderEnter = () =>
    render(enterInst, () => Animated.View({ entering: Reanimated.FadeIn.duration(60) }));
  enterInst.onUpdate = () => renderEnter();
  tree = renderEnter();
  const enteringStyle = tree.props.style[tree.props.style.length - 1];
  check("entering starts transparent", enteringStyle.opacity < 0.5);
  await sleep(140);
  tree = renderEnter();
  check("entering completes (style dropped)", tree.props.style.length === 0);

  // Gesture: pan recognizer fires begin/start/update/end with payload.
  const { Gesture, GestureDetector } = GH;
  const events = [];
  const pan = Gesture.Pan()
    .onBegin(() => events.push("begin"))
    .onStart((e) => events.push("start:" + e.translationX))
    .onUpdate((e) => events.push("update:" + e.translationX))
    .onEnd((e) => events.push("end:" + e.translationX));
  const child = ReactStub.createElement(RNStub.View, { style: { flex: 1 } });
  const detectorTree = GestureDetector({ gesture: pan, children: child });
  const touch = (x, y) => ({
    nativeEvent: {
      pageX: x,
      pageY: y,
      locationX: x,
      locationY: y,
      touches: [{ pageX: x, pageY: y, locationX: x, locationY: y, identifier: 0 }],
      changedTouches: [{ pageX: x, pageY: y, identifier: 0 }],
      timestamp: Date.now(),
    },
  });
  detectorTree.props.onTouchStart(touch(100, 100));
  detectorTree.props.onTouchMove(touch(130, 100));
  detectorTree.props.onTouchMove(touch(160, 100));
  detectorTree.props.onTouchEnd(touch(160, 100));
  check(
    "pan gesture lifecycle",
    events[0] === "begin" &&
      events.some((e) => e.startsWith("update:")) &&
      events[events.length - 1] === "end:60",
  );

  // Tap recognizer.
  const taps = [];
  const tap = Gesture.Tap().onEnd(() => taps.push("tap"));
  const tapTree = GestureDetector({
    gesture: tap,
    children: ReactStub.createElement(RNStub.View, {}),
  });
  tapTree.props.onTouchStart(touch(10, 10));
  tapTree.props.onTouchEnd(touch(10, 10));
  check("tap fires", taps.join() === "tap");

  // Simultaneous composition runs both.
  const both = [];
  const composed = Gesture.Simultaneous(
    Gesture.Pan().onUpdate(() => both.push("pan")),
    Gesture.Tap().onEnd(() => both.push("tap")),
  );
  const compTree = GestureDetector({
    gesture: composed,
    children: ReactStub.createElement(RNStub.View, {}),
  });
  compTree.props.onTouchStart(touch(0, 0));
  compTree.props.onTouchMove(touch(40, 0));
  compTree.props.onTouchEnd(touch(40, 0));
  check("simultaneous pan updates", both.includes("pan"));

  console.log("W7 REANIMATED+GESTURE TEST PASSED (" + passed + " checks)");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
