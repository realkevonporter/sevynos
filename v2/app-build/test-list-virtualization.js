"use strict";
// Node test: user-app toolchain lists (FlatList from
// v2/app-build/react-native.js, LegendList from
// stubs/legend-list.js) window like the Tokrah shim copies —
// parity, not the old eager render-everything FlatList.
// Run: node v2/app-build/test-list-virtualization.js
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
  useImperativeHandle(ref, create) {
    currentInstance.index++;
    if (ref) ref.current = create();
  },
  useEffect() {
    currentInstance.index++;
  },
};
function makeInstance() {
  return { slots: [], index: 0 };
}
function render(inst, fn) {
  currentInstance = inst;
  inst.index = 0;
  const out = fn();
  currentInstance = null;
  return out;
}
const rendererStub = {
  render() {},
  scrollTo(inst, x, y) {
    inst.scrollX = x;
    inst.scrollY = y;
  },
};
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "react") return ReactStub;
  if (request.endsWith("sevyn-renderer.js")) return rendererStub;
  return originalLoad.call(this, request, ...args);
};
const RNShim = require("./react-native.js");
// LegendList stub requires bare "react-native": serve the shim.
Module._load = function (request, ...args) {
  if (request === "react") return ReactStub;
  if (request === "react-native") return RNShim;
  return originalLoad.call(this, request, ...args);
};
const { LegendList } = require("./stubs/legend-list.js");
Module._load = originalLoad;

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log("ok - " + name);
}
function mountedItems(tree) {
  const out = [];
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node && typeof node === "object") {
      if (node.props && node.props.item !== undefined) out.push(node.props.item);
      (node.children || []).forEach(walk);
    }
  };
  walk(tree);
  return out;
}

const data = Array.from({ length: 1000 }, (_, i) => i);

// FlatList: ref, pagination, header/footer, window.
{
  let endCalls = 0;
  const inst = makeInstance();
  const ref = { current: null };
  const renderFlat = () =>
    render(inst, () =>
      RNShim.FlatList({
        ref,
        data,
        keyExtractor: (item) => "k" + item,
        estimatedItemSize: 100,
        ListHeaderComponent: () => ReactStub.createElement("Header"),
        ListFooterComponent: () => ReactStub.createElement("Footer"),
        onEndReached: () => endCalls++,
        renderItem: ({ item }) => ReactStub.createElement("View", { item }),
      }),
    );
  let tree = renderFlat();
  check("app-build flatlist initial mount bounded", mountedItems(tree).length === 10);
  check(
    "app-build flatlist ref exposes scroll verbs",
    ref.current && typeof ref.current.scrollToEnd === "function",
  );
  tree.props.onLayout({ nativeEvent: { layout: { width: 400, height: 800 } } });
  tree.props.onScroll({
    nativeEvent: {
      contentOffset: { x: 0, y: 50000 },
      layoutMeasurement: { width: 400, height: 800 },
      contentSize: { width: 400, height: 100000 },
    },
  });
  tree = renderFlat();
  const mid = mountedItems(tree);
  check(
    "app-build flatlist window recycles",
    mid.length <= 40 && mid.indexOf(500) >= 0 && mid.indexOf(0) < 0,
  );
  tree.props.onScroll({
    nativeEvent: {
      contentOffset: { x: 0, y: 99200 },
      layoutMeasurement: { width: 400, height: 800 },
      contentSize: { width: 400, height: 100000 },
    },
  });
  check("app-build flatlist paginates at end", endCalls === 1);
}

// LegendList: same window engine via the stub alias target.
{
  const inst = makeInstance();
  const renderLegend = () =>
    render(inst, () =>
      LegendList({
        data,
        keyExtractor: (item) => "k" + item,
        estimatedItemSize: 100,
        renderItem: ({ item }) => ReactStub.createElement("View", { item }),
      }),
    );
  let tree = renderLegend();
  check("app-build legendlist initial mount bounded", mountedItems(tree).length === 10);
  tree.props.onLayout({ nativeEvent: { layout: { width: 400, height: 800 } } });
  tree.props.onScroll({
    nativeEvent: {
      contentOffset: { x: 0, y: 50000 },
      layoutMeasurement: { width: 400, height: 800 },
      contentSize: { width: 400, height: 100000 },
    },
  });
  tree = renderLegend();
  const mid = mountedItems(tree);
  check(
    "app-build legendlist window recycles",
    mid.length <= 40 && mid.indexOf(500) >= 0 && mid.indexOf(0) < 0,
  );
}

// SectionList windows in the toolchain copy too.
{
  const sections = Array.from({ length: 50 }, (_, si) => ({
    title: "S" + si,
    data: Array.from({ length: 20 }, (_, i) => si * 20 + i),
  }));
  const inst = makeInstance();
  const tree = render(inst, () =>
    RNShim.SectionList({
      sections,
      estimatedItemSize: 50,
      renderSectionHeader: ({ section }) =>
        ReactStub.createElement("Header", { item: "h-" + section.title }),
      renderItem: ({ item }) => ReactStub.createElement("View", { item }),
    }),
  );
  check("app-build sectionlist initial mount bounded", mountedItems(tree).length <= 12);
}

// Scroll smoothness (2026-12-30): batched mounting, bounded
// mounted window, no blank visible cells on a jump, cached
// layout (getItemLayout not re-called per scroll event).
{
  const big = Array.from({ length: 5000 }, (_, i) => i);
  let layoutCalls = 0;
  const inst = makeInstance();
  const renderBig = () =>
    render(inst, () =>
      RNShim.FlatList({
        data: big,
        keyExtractor: (item) => "k" + item,
        estimatedItemSize: 100,
        getItemLayout: (d, index) => {
          layoutCalls++;
          return { length: 100, offset: 100 * index, index };
        },
        renderItem: ({ item }) => ReactStub.createElement("View", { item }),
      }),
    );
  let tree = renderBig();
  tree.props.onLayout({ nativeEvent: { layout: { width: 400, height: 800 } } });
  const scrollTo = (y) =>
    tree.props.onScroll({
      nativeEvent: {
        contentOffset: { x: 0, y },
        layoutMeasurement: { width: 400, height: 800 },
        contentSize: { width: 400, height: 500000 },
      },
    });
  scrollTo(250000);
  tree = renderBig();
  const mounted = mountedItems(tree);
  const set = new Set(mounted);
  let blanks = 0;
  for (let i = 2500; i <= 2507; i++) if (!set.has(i)) blanks++;
  check("jump mounts visible cells, no blanks", blanks === 0);
  check("mounted window bounded after jump", mounted.length <= 32);
  const callsAfterJump = layoutCalls;
  for (let f = 1; f <= 20; f++) scrollTo(250000 + f * 40);
  tree = renderBig();
  check("layout cached across scroll events", layoutCalls - callsAfterJump <= 5000);
  const after = mountedItems(tree);
  check("window stays bounded while scrolling", after.length <= 40);
}

console.log(`APP-BUILD LIST VIRTUALIZATION TEST PASSED (${passed} checks)`);
