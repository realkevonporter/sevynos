"use strict";
// Wave A shim prop-parity tests (GAP-AUDIT §2/§3/§9.4): Pressable
// children/style-as-function, Modal onRequestClose, Button
// testID/a11y/pressed feedback, TouchableOpacity activeOpacity
// feedback, Switch double-fire guard — in BOTH react-native shim
// copies. Renderer-side behavior lives in
// v2/rn/renderer/test/renderer-props-test.js.
// Run: node v2/app-build/test-rn-wave-a-props.js
const assert = require("node:assert/strict");
const Module = require("node:module");

let currentInstance = null;
const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat() };
  },
  forwardRef(render) {
    return (props) => render(props, props && props.ref);
  },
  createContext(defaultValue) {
    return { Provider: "Provider", Consumer: "Consumer", _currentValue: defaultValue };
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
      const slot = { value: typeof initial === "function" ? initial() : initial };
      slot.setter = (next) => {
        slot.value = typeof next === "function" ? next(slot.value) : next;
      };
      inst.slots[index] = slot;
    }
    return [inst.slots[index].value, inst.slots[index].setter];
  },
  useEffect(fn, deps) {
    const inst = currentInstance;
    const index = inst.index++;
    const prev = inst.slots[index];
    const changed =
      !prev ||
      !deps ||
      !prev.deps ||
      deps.length !== prev.deps.length ||
      deps.some((dep, i) => dep !== prev.deps[i]);
    if (changed) {
      if (prev && prev.cleanup) prev.cleanup();
      inst.slots[index] = { deps, cleanup: fn() };
    }
  },
  useImperativeHandle(ref, create) {
    currentInstance.index++;
    if (ref) ref.current = create();
  },
};
function makeInstance() {
  return {
    slots: [],
    index: 0,
    dispose() {
      for (const slot of this.slots) {
        if (slot && slot.cleanup) slot.cleanup();
      }
      this.slots = [];
    },
  };
}
function render(inst, fn) {
  currentInstance = inst;
  inst.index = 0;
  const out = fn();
  currentInstance = null;
  return out;
}
const rendererStub = { render() {}, scrollTo() {} };
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "react") return ReactStub;
  if (request.endsWith("sevyn-renderer.js")) return rendererStub;
  return originalLoad.call(this, request, ...args);
};
const appBuildRN = require("./react-native.js");
const tokrahRN = require("../tokrah/shim/react-native.js");
Module._load = originalLoad;

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed++;
}
const flat = (style) =>
  Array.isArray(style) ? Object.assign({}, ...style.map(flat)) : style || {};

function runSuite(label, RN) {
  const at = (name) => `${label}: ${name}`;

  // ---- Pressable children/style as function
  {
    const inst = makeInstance();
    const props = {
      onPress: () => {},
      style: ({ pressed, hovered }) => ({
        backgroundColor: pressed ? "#f00" : hovered ? "#0f0" : "#00f",
      }),
      children: ({ pressed }) =>
        ReactStub.createElement("Text", null, pressed ? "down" : "up"),
    };
    let el = render(inst, () => RN.Pressable(props));
    check(at("Pressable function style/children render host"), el.type === "Pressable");
    check(
      at("Pressable resting style+children"),
      flat(el.props.style).backgroundColor === "#00f" &&
        el.children[0].children[0] === "up",
    );
    el.props.onHoverIn({});
    el = render(inst, () => RN.Pressable(props));
    check(at("Pressable hovered style"), flat(el.props.style).backgroundColor === "#0f0");
    el.props.onPressIn({});
    el = render(inst, () => RN.Pressable(props));
    check(
      at("Pressable pressed style+children"),
      flat(el.props.style).backgroundColor === "#f00" &&
        el.children[0].children[0] === "down",
    );
    el.props.onPressOut({});
    el.props.onHoverOut({});
    el = render(inst, () => RN.Pressable(props));
    check(at("Pressable state resets"), flat(el.props.style).backgroundColor === "#00f");
    // Static Pressable passes through untouched.
    const staticEl = render(makeInstance(), () =>
      RN.Pressable({ testID: "p", style: { opacity: 1 }, children: "x" }),
    );
    check(
      at("Pressable static passthrough"),
      staticEl.type === "Pressable" && staticEl.props.testID === "p",
    );
  }

  // ---- Modal onRequestClose via BackHandler
  {
    const inst = makeInstance();
    let closes = 0;
    const props = {
      visible: true,
      onRequestClose: () => closes++,
      children: ReactStub.createElement("View", null),
    };
    render(inst, () => RN.Modal(props));
    const before = RN.BackHandler.__sevynHandlerCount
      ? RN.BackHandler.__sevynHandlerCount()
      : null;
    const consumed = RN.BackHandler.__sevynDispatchBackPress();
    check(
      at("Modal onRequestClose fires on back press, consumed"),
      closes === 1 && consumed === true,
    );
    // Hide: handler unregisters, back no longer reaches the Modal.
    render(inst, () => RN.Modal(Object.assign({}, props, { visible: false })));
    inst.dispose();
    check(
      at("Modal back handler unregisters when hidden/unmounted"),
      before === null || RN.BackHandler.__sevynHandlerCount() === before - 1,
    );
  }

  // ---- Button testID/a11y/pressed
  {
    const el = render(makeInstance(), () =>
      RN.Button({
        title: "Go",
        testID: "go-btn",
        accessibilityLabel: "Go now",
        accessibilityHint: "Starts",
        accessibilityState: { busy: true },
        onPress: () => {},
      }),
    );
    check(at("Button forwards testID"), el.props.testID === "go-btn");
    check(
      at("Button a11y role/label/hint/state"),
      el.props.accessibilityRole === "button" &&
        el.props.accessibilityLabel === "Go now" &&
        el.props.accessibilityHint === "Starts" &&
        el.props.accessibilityState.busy === true &&
        el.props.accessibilityState.disabled === false,
    );
    check(
      at("Button pressed feedback style"),
      flat(el.props.style({ pressed: true })).opacity === 0.7 &&
        flat(el.props.style({ pressed: false })).opacity === 1,
    );
    const disabledEl = render(makeInstance(), () =>
      RN.Button({ title: "No", disabled: true, onPress: () => {} }),
    );
    check(
      at("Button disabled gates onPress + state"),
      disabledEl.props.onPress === undefined &&
        disabledEl.props.disabled === true &&
        disabledEl.props.accessibilityState.disabled === true,
    );
  }

  // ---- TouchableOpacity feedback
  {
    const inst = makeInstance();
    const props = { activeOpacity: 0.4, onPress: () => {}, children: "x" };
    let el = render(inst, () => RN.TouchableOpacity(props));
    check(
      at("TouchableOpacity strips activeOpacity from host props"),
      el.props.activeOpacity === undefined,
    );
    el.props.onPressIn({});
    el = render(inst, () => RN.TouchableOpacity(props));
    check(
      at("TouchableOpacity pressed opacity = activeOpacity"),
      flat(el.props.style).opacity === 0.4,
    );
    el.props.onPressOut({});
    el = render(inst, () => RN.TouchableOpacity(props));
    check(
      at("TouchableOpacity opacity clears on press out"),
      flat(el.props.style).opacity === undefined,
    );
  }

  // ---- Switch double-fire guard
  {
    const inst = makeInstance();
    const events = [];
    const props = {
      value: false,
      testID: "sw",
      onValueChange: (v) => events.push(v),
      onChange: (e) => events.push(["change", e.nativeEvent.value, e.nativeEvent.target]),
    };
    const el = render(inst, () => RN.Switch(props));
    check(at("Switch forwards testID"), el.props.testID === "sw");
    const ev = (x) => ({
      nativeEvent: { locationX: x, timestamp: Date.now(), target: 42 },
    });
    // One gesture reaching both responder release and onPress.
    el.props.onResponderGrant(ev(15));
    el.props.onResponderRelease(ev(15));
    el.props.onPress({ nativeEvent: { target: 42 } });
    check(
      at("Switch responder+onPress double dispatch toggles once"),
      JSON.stringify(events) === JSON.stringify([["change", true, 42], true]),
    );
    // A fresh tap (new grant) toggles again even though the
    // parent has not updated value yet.
    el.props.onResponderGrant(ev(15));
    el.props.onResponderRelease(ev(15));
    check(
      at("Switch fresh tap toggles again"),
      events.filter((e) => e === true).length === 2,
    );
    // Keyboard-style onPress alone still toggles.
    const inst2 = makeInstance();
    const events2 = [];
    const el2 = render(inst2, () =>
      RN.Switch({ value: true, onValueChange: (v) => events2.push(v) }),
    );
    el2.props.onPress({ nativeEvent: { target: 7 } });
    check(at("Switch onPress alone toggles"), JSON.stringify(events2) === "[false]");
  }
}

runSuite("app-build", appBuildRN);
runSuite("tokrah", tokrahRN);
console.log("\n" + passed + " Wave A shim prop checks passed (both shim copies)");
