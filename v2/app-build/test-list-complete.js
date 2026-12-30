"use strict";
// Conformance: FlatList (VirtualizedList model) and LegendList
// (recycling model) as separate components — sticky headers,
// recycling pool, viewability pairs, separators, CellRenderer.
// Run: node v2/app-build/test-list-complete.js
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
const makeInstance = () => ({ slots: [], index: 0 });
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
Module._load = function (request, ...args) {
  if (request === "react") return ReactStub;
  if (request === "react-native") return RNShim;
  return originalLoad.call(this, request, ...args);
};
const { LegendList } = require("./stubs/legend-list.js");
Module._load = originalLoad;

let passed = 0;
const check = (name, cond) => {
  assert.ok(cond, name);
  passed++;
  console.log("ok - " + name);
};
function walk(node, fn) {
  if (Array.isArray(node)) return node.forEach((n) => walk(n, fn));
  if (node && typeof node === "object") {
    fn(node);
    (node.children || []).forEach((c) => walk(c, fn));
  }
}
const itemsOf = (tree) => {
  const out = [];
  walk(tree, (n) => {
    if (n.props && n.props.item !== undefined) out.push(n.props.item);
  });
  return out;
};
const scrollEvent = (y) => ({
  nativeEvent: {
    contentOffset: { x: 0, y },
    layoutMeasurement: { width: 400, height: 800 },
    contentSize: { width: 400, height: 100000 },
  },
});
const data = Array.from({ length: 1000 }, (_, i) => i);
const baseProps = {
  data,
  keyExtractor: (item) => "k" + item,
  estimatedItemSize: 100,
  renderItem: ({ item }) => ReactStub.createElement("View", { item }),
};

// FlatList stickyHeaderIndices: overlay appears after scrolling past
{
  const inst = makeInstance();
  const props = { ...baseProps, stickyHeaderIndices: [0, 50] };
  let tree = render(inst, () => RNShim.FlatList(props));
  tree.props.onLayout({ nativeEvent: { layout: { width: 400, height: 800 } } });
  tree = render(inst, () => RNShim.FlatList(props));
  const sv =
    tree.type === "ScrollView"
      ? tree
      : tree.children.find((c) => c && c.type === "ScrollView");
  sv.props.onScroll(scrollEvent(6000));
  tree = render(inst, () => RNShim.FlatList(props));
  let overlay = null;
  walk(tree, (n) => {
    if (n.props && n.props.style && n.props.style.position === "absolute") overlay = n;
  });
  check("flatlist sticky overlay pinned", !!overlay);
  check("flatlist sticky shows item 50", itemsOf(overlay).includes(50));
}
// SectionList sticky headers default on
{
  const inst = makeInstance();
  const sections = [0, 1].map((s) => ({
    title: "S" + s,
    data: Array.from({ length: 100 }, (_, i) => s * 100 + i),
  }));
  const props = {
    sections,
    estimatedItemSize: 100,
    renderItem: ({ item }) => ReactStub.createElement("View", { item }),
    renderSectionHeader: ({ section }) =>
      ReactStub.createElement("Header", { title: section.title }),
  };
  let tree = render(inst, () => RNShim.SectionList(props));
  const sv0 =
    tree.type === "ScrollView"
      ? tree
      : tree.children.find((c) => c && c.type === "ScrollView");
  sv0.props.onLayout({ nativeEvent: { layout: { width: 400, height: 800 } } });
  tree = render(inst, () => RNShim.SectionList(props));
  const sv =
    tree.type === "ScrollView"
      ? tree
      : tree.children.find((c) => c && c.type === "ScrollView");
  sv.props.onScroll(scrollEvent(5000));
  tree = render(inst, () => RNShim.SectionList(props));
  let overlay = null;
  walk(tree, (n) => {
    if (n.props && n.props.style && n.props.style.position === "absolute") overlay = n;
  });
  check("sectionlist sticky header overlay", !!overlay);
}
// Viewability pairs: both fire
{
  const inst = makeInstance();
  let a = 0,
    b = 0;
  const props = {
    ...baseProps,
    viewabilityConfigCallbackPairs: [
      {
        viewabilityConfig: { itemVisiblePercentThreshold: 50 },
        onViewableItemsChanged: () => a++,
      },
      {
        viewabilityConfig: { itemVisiblePercentThreshold: 10 },
        onViewableItemsChanged: () => b++,
      },
    ],
  };
  let tree = render(inst, () => RNShim.FlatList(props));
  tree.props.onLayout({ nativeEvent: { layout: { width: 400, height: 800 } } });
  tree = render(inst, () => RNShim.FlatList(props));
  tree.props.onScroll(scrollEvent(0));
  check("viewability pair 1 fires", a > 0);
  check("viewability pair 2 fires", b > 0);
}
// Separators highlight + CellRendererComponent
{
  const inst = makeInstance();
  let seps = null;
  const props = {
    ...baseProps,
    renderItem: ({ item, separators }) => {
      seps = separators;
      return ReactStub.createElement("View", { item });
    },
    ItemSeparatorComponent: (p) =>
      ReactStub.createElement("Sep", { highlighted: p.highlighted }),
    CellRendererComponent: (p) =>
      ReactStub.createElement("Cell", { index: p.index }, p.children),
  };
  let tree = render(inst, () => RNShim.FlatList(props));
  check(
    "separators verbs present",
    seps &&
      typeof seps.highlight === "function" &&
      typeof seps.updateProps === "function",
  );
  let cells = 0;
  walk(tree, (n) => {
    if (typeof n.type === "function" && n.props && n.props.index !== undefined) cells++;
  });
  check("CellRendererComponent wraps cells", cells > 0);
}
// LegendList recycling: slot keys reused after window moves
{
  const inst = makeInstance();
  const props = { ...baseProps, recycleItems: true };
  let tree = render(inst, () => LegendList(props));
  const sv0 = tree;
  sv0.props.onLayout({ nativeEvent: { layout: { width: 400, height: 800 } } });
  tree = render(inst, () => LegendList(props));
  const keysBefore = new Set();
  walk(tree, (n) => {
    if (n.props && n.props.key && String(n.props.key).startsWith("recycle-"))
      keysBefore.add(n.props.key);
  });
  // Fragment keys live on element props in stub? createElement puts key in props.
  tree.props.onScroll(scrollEvent(50000));
  tree = render(inst, () => LegendList(props));
  const keysAfter = new Set();
  walk(tree, (n) => {
    if (n.props && n.props.key && String(n.props.key).startsWith("recycle-"))
      keysAfter.add(n.props.key);
  });
  check("legendlist recycle slots assigned", keysBefore.size > 0);
  check(
    "legendlist slots reused after jump",
    [...keysAfter].some((k) => keysBefore.has(k)),
  );
  check("legendlist window bounded", itemsOf(tree).length < 60);
}
// FlatList does NOT recycle (separate model): keys are item keys
{
  const inst = makeInstance();
  const tree = render(inst, () => RNShim.FlatList(baseProps));
  let recycleKeys = 0;
  walk(tree, (n) => {
    if (n.props && n.props.key && String(n.props.key).startsWith("recycle-"))
      recycleKeys++;
  });
  check("flatlist no recycling (separate model)", recycleKeys === 0);
}
console.log(`LIST COMPLETE TEST PASSED (${passed} checks)`);
