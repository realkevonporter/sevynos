"use strict";
// Node test for stub-multi-slider.js (2026-12-20): the real
// @ptomasroos/react-native-multi-slider implementation. Before this,
// Tokrah's Metro config routed the package to stub-generic.js (inert,
// never fired onValuesChange) and Studio/Radio Gesture sliders lost
// drags to the surrounding ScrollView (no responder claim, no
// termination refusal). Run: node v2/tokrah/shim/test-stub-multi-slider.js
//
// react / react-native are stubbed through Module._load with a
// minimal hooks dispatcher, mirroring test-stub-shims.js.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");

let currentInstance = null;
const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat() };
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
      };
      inst.slots[index] = slot;
    }
    return [inst.slots[index].value, inst.slots[index].setter];
  },
};
const RNStub = {
  View: function View() {},
  Text: function Text() {},
  Image: function Image() {},
};
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "react") return ReactStub;
  if (request === "react-native") return RNStub;
  return originalLoad.call(this, request, ...rest);
};
const MultiSlider = require("./stub-multi-slider.js");
Module._load = originalLoad;

// A tiny controlled-parent harness: render, fire a handler off the
// rendered container, feed onValuesChange back into props, re-render.
function mount(initialProps) {
  const inst = { slots: [], index: 0 };
  const calls = { start: 0, change: [], finish: [] };
  const props = Object.assign({}, initialProps, {
    onValuesChangeStart: () => {
      calls.start++;
      if (initialProps.onValuesChangeStart) initialProps.onValuesChangeStart();
    },
    onValuesChange: (values) => {
      calls.change.push(values.slice());
      props.values = values.slice();
      if (initialProps.onValuesChange) initialProps.onValuesChange(values);
    },
    onValuesChangeFinish: (values) => {
      calls.finish.push(values.slice());
      if (initialProps.onValuesChangeFinish) initialProps.onValuesChangeFinish(values);
    },
  });
  let tree = null;
  const render = () => {
    currentInstance = inst;
    inst.index = 0;
    tree = MultiSlider(props);
    currentInstance = null;
    return tree;
  };
  render();
  return {
    calls,
    props,
    tree: () => tree,
    fire(name, nativeEvent) {
      const handler = tree.props[name];
      assert.equal(typeof handler, "function", name + " handler exists");
      const out = handler({ nativeEvent: nativeEvent || {} });
      render();
      return out;
    },
  };
}
const ev = (locationX, locationY) => ({ locationX, locationY });

// --- responder contract: claim + refuse termination ----------------
{
  const m = mount({ values: [50], min: 0, max: 100, sliderLength: 200 });
  assert.equal(m.tree().type, RNStub.View);
  assert.equal(m.fire("onStartShouldSetResponder"), true);
  assert.equal(m.fire("onMoveShouldSetResponder"), true);
  assert.equal(m.fire("onResponderTerminationRequest"), false);
  const disabled = mount({ values: [50], enabled: false });
  assert.equal(disabled.fire("onStartShouldSetResponder"), false);
  disabled.fire("onTouchStart", ev(10, 10));
  assert.deepEqual(disabled.calls.change, []);
  console.log("ok responder claim + termination refusal + disabled");
}

// --- horizontal drag, touch+responder dedupe -----------------------
{
  const m = mount({ values: [50], min: 0, max: 100, step: 1, sliderLength: 200 });
  m.fire("onTouchStart", ev(20, 25)); // tap jumps to 10
  m.fire("onResponderGrant", ev(20, 25)); // same press, no dup
  assert.equal(m.calls.start, 1);
  assert.deepEqual(m.calls.change, [[10]]);
  m.fire("onResponderMove", ev(150, 25));
  m.fire("onTouchMove", ev(150, 25)); // same move, no dup emit
  assert.deepEqual(m.calls.change, [[10], [75]]);
  m.fire("onTouchEnd", ev(150, 25));
  m.fire("onResponderRelease", ev(150, 25)); // no second finish
  assert.deepEqual(m.calls.finish, [[75]]);
  console.log("ok horizontal drag + dedupe + start/finish once");
}

// --- step quantise + clamp -----------------------------------------
{
  const m = mount({ values: [0], min: 0, max: 100, step: 5, sliderLength: 200 });
  m.fire("onResponderGrant", ev(83, 0)); // 41.5 -> 40
  // Overshoot within the sanity slop still clamps to the ends. (A
  // location far beyond the track is treated as absolute/bogus —
  // see the next block — not as a clamp.)
  m.fire("onResponderMove", ev(230, 0)); // past the end -> clamp 100
  m.fire("onResponderMove", ev(-30, 0)); // before the start -> clamp 0
  m.fire("onResponderRelease", ev(-30, 0));
  assert.deepEqual(m.calls.change, [[40], [100], [0]]);
  assert.deepEqual(m.calls.finish, [[0]]);
  console.log("ok step quantise + clamp");
}

// --- absolute locationX/Y (host sent page coords as location) -----
{
  // No measured origin: begin must not jump, drag runs by page delta.
  const m = mount({ values: [50], min: 0, max: 100, step: 1, sliderLength: 200 });
  m.fire("onTouchStart", { locationX: 450, pageX: 450, locationY: 25, pageY: 325 });
  assert.equal(m.calls.start, 1);
  assert.deepEqual(m.calls.change, []); // no jump to max
  m.fire("onTouchMove", { locationX: 500, pageX: 500, locationY: 25, pageY: 325 });
  m.fire("onTouchMove", { locationX: 430, pageX: 430, locationY: 25, pageY: 325 });
  m.fire("onTouchEnd", { locationX: 430, pageX: 430, locationY: 25, pageY: 325 });
  assert.deepEqual(m.calls.change, [[75], [40]]); // +50px, then -20px of 200
  assert.deepEqual(m.calls.finish, [[40]]);

  // Measured origin: page-minus-origin recovers the true coord.
  const o = mount({ values: [50], min: 0, max: 100, step: 1, sliderLength: 200 });
  o.tree().props.ref({
    measure: (cb) => cb(0, 0, 200, 50, 400, 300),
  });
  o.fire("onLayout", {});
  o.fire("onTouchStart", { locationX: 450, pageX: 450, locationY: 25, pageY: 325 });
  o.fire("onTouchMove", { locationX: 550, pageX: 550, locationY: 25, pageY: 325 });
  o.fire("onTouchEnd", { locationX: 550, pageX: 550, locationY: 25, pageY: 325 });
  assert.deepEqual(o.calls.change, [[25], [75]]);
  assert.deepEqual(o.calls.finish, [[75]]);

  // In-range location wins over a stale measured origin (scroll).
  const stale = mount({ values: [50], min: 0, max: 100, step: 1, sliderLength: 200 });
  stale.tree().props.ref({
    measure: (cb) => cb(0, 0, 200, 50, 400, 300),
  });
  stale.fire("onLayout", {});
  stale.fire("onTouchStart", { locationX: 50, pageX: 900, locationY: 25, pageY: 325 });
  stale.fire("onTouchEnd", { locationX: 50, pageX: 900, locationY: 25, pageY: 325 });
  assert.deepEqual(stale.calls.finish, [[25]]);

  // Vertical mirror: absolute locationY, delta drag upward.
  const v = mount({
    values: [50],
    min: 0,
    max: 100,
    step: 1,
    sliderLength: 112,
    vertical: true,
  });
  v.fire("onTouchStart", { locationX: 17, pageX: 417, locationY: 556, pageY: 556 });
  assert.deepEqual(v.calls.change, []); // no jump
  v.fire("onTouchMove", { locationX: 17, pageX: 417, locationY: 528, pageY: 528 });
  v.fire("onTouchEnd", { locationX: 17, pageX: 417, locationY: 528, pageY: 528 });
  assert.deepEqual(v.calls.finish, [[75]]); // up 28px of 112 -> +25
  console.log("ok absolute location sanity (delta / origin / stale / vertical)");
}

// --- two markers: nearest wins, no overlap by default --------------
{
  const m = mount({ values: [20, 80], min: 0, max: 100, step: 1, sliderLength: 200 });
  m.fire("onTouchStart", ev(170, 0)); // near right marker -> 85
  m.fire("onTouchMove", ev(10, 0)); // cannot cross left marker
  m.fire("onTouchEnd", ev(10, 0));
  assert.deepEqual(m.calls.finish, [[20, 20]]);
  const overlap = mount({
    values: [20, 80],
    min: 0,
    max: 100,
    step: 1,
    sliderLength: 200,
    allowOverlap: true,
  });
  overlap.fire("onTouchStart", ev(170, 0));
  overlap.fire("onTouchMove", ev(10, 0));
  overlap.fire("onTouchEnd", ev(10, 0));
  assert.deepEqual(overlap.calls.finish, [[20, 5]]);
  console.log("ok two markers nearest + overlap rules");
}

// --- vertical fader: top is max ------------------------------------
{
  const m = mount({
    values: [50],
    min: 0,
    max: 100,
    step: 1,
    sliderLength: 112,
    vertical: true,
  });
  m.fire("onTouchStart", ev(17, 28)); // quarter from top -> 75
  m.fire("onTouchMove", ev(17, 112)); // bottom -> 0
  m.fire("onTouchEnd", ev(17, 112));
  assert.deepEqual(m.calls.change, [[75], [0]]);
  assert.equal(m.tree().props.style[0].height, 112);
  console.log("ok vertical");
}

// --- optionsArray + page-only delta fallback -----------------------
{
  const m = mount({ values: [10], optionsArray: [0, 10, 25, 60], sliderLength: 300 });
  m.fire("onTouchStart", ev(200, 0)); // 2/3 along -> nearest option 60? frac .667*60=40 -> 25|60 tie-ish, 40 nearer 25? |40-25|=15 <20
  m.fire("onTouchEnd", ev(200, 0));
  assert.deepEqual(m.calls.finish, [[25]]);

  const d = mount({ values: [50], min: 0, max: 100, step: 1, sliderLength: 200 });
  d.fire("onTouchStart", { pageX: 500, pageY: 300 }); // no location, no origin
  d.fire("onTouchMove", { pageX: 550, pageY: 300 }); // +50px of 200 -> +25
  d.fire("onTouchEnd", { pageX: 550, pageY: 300 });
  assert.deepEqual(d.calls.finish, [[75]]);
  console.log("ok optionsArray + delta fallback");
}

// --- rendering: marker position, custom marker, styles -------------
{
  const seen = [];
  function CustomMarker(markerProps) {
    seen.push(markerProps);
    return { type: RNStub.View, props: {}, children: [] };
  }
  const m = mount({
    values: [25],
    min: 0,
    max: 100,
    sliderLength: 200,
    customMarker: CustomMarker,
    markerStyle: { width: 24, height: 24 },
    selectedStyle: { backgroundColor: "red" },
    valueSuffix: "%",
  });
  const kids = m.tree().children;
  const markerWrap = kids[kids.length - 1];
  assert.equal(markerWrap.props.style[0].left, 50 - 12);
  assert.equal(markerWrap.children[0].type, CustomMarker);
  assert.equal(markerWrap.children[0].props.currentValue, 25);
  assert.equal(markerWrap.children[0].props.valueSuffix, "%");
  const selected = kids[1];
  assert.equal(selected.props.style[0].width, 50);
  assert.equal(selected.props.style[2].backgroundColor, "red");
  // children never swallow the drag
  for (const kid of kids) {
    const flat = Object.assign({}, ...[].concat(kid.props.style));
    assert.equal(flat.pointerEvents, "none");
  }
  console.log("ok rendering marker/selected/custom");
}

// --- parity + wiring ------------------------------------------------
{
  const here = __dirname;
  const tokrahCopy = fs.readFileSync(path.join(here, "stub-multi-slider.js"));
  const appBuildCopy = fs.readFileSync(
    path.join(here, "..", "..", "app-build", "stubs", "stub-multi-slider.js"),
  );
  assert.ok(tokrahCopy.equals(appBuildCopy), "stub copies byte-identical");
  const tokrahMetro = fs.readFileSync(path.join(here, "..", "metro.config.js"), "utf8");
  assert.ok(
    tokrahMetro.includes(
      '"@ptomasroos/react-native-multi-slider": "stub-multi-slider.js"',
    ),
    "tokrah metro dedicated",
  );
  const genericSection = tokrahMetro.slice(tokrahMetro.indexOf("GENERIC_PKGS"));
  assert.ok(
    !genericSection.slice(0, genericSection.indexOf("];")).includes("multi-slider"),
    "multi-slider out of GENERIC_PKGS",
  );
  const appMetro = fs.readFileSync(
    path.join(here, "..", "..", "app-build", "metro.config.js"),
    "utf8",
  );
  assert.ok(appMetro.includes('"stub-multi-slider.js"'), "app-build metro wired");
  const buildUserApp = fs.readFileSync(
    path.join(here, "..", "..", "app-build", "build-user-app.mjs"),
    "utf8",
  );
  assert.ok(
    buildUserApp.includes('"@ptomasroos/react-native-multi-slider"'),
    "esbuild alias wired",
  );
  const imageScript = fs.readFileSync(
    path.join(here, "..", "..", "image", "build-genesis-image.sh"),
    "utf8",
  );
  assert.ok(
    imageScript.includes("stubs/stub-multi-slider.js"),
    "image toolchain staging includes stub",
  );
  console.log("ok parity + wiring");
}

console.log("test-stub-multi-slider: all passed");
