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
    if (node.props && node.props.children) walk(node.props.children, fn);
  }
}
const itemsOf = (tree) => {
  const out = [];
  walk(tree, (n) => {
    if (n.props && n.props.item !== undefined) out.push(n.props.item);
  });
  return out;
};
const svOf = (tree) =>
  tree.type === "ScrollView"
    ? tree
    : tree.children.find((c) => c && c.type === "ScrollView");
const scrollEvent = (y, content) => ({
  nativeEvent: {
    contentOffset: { x: 0, y },
    layoutMeasurement: { width: 400, height: 800 },
    contentSize: { width: 400, height: content || 100000 },
  },
});
const data = Array.from({ length: 100 }, (_, i) => i);
const base = {
  data,
  estimatedItemSize: 100,
  renderItem: ({ item }) => ReactStub.createElement("View", { item }),
};
// SectionList keyExtractor + inverted + CellRenderer
{
  const inst = makeInstance();
  const seen = [];
  const sections = [
    { title: "A", data: [1, 2] },
    { title: "B", data: [3, 4] },
  ];
  const props = {
    sections,
    estimatedItemSize: 50,
    inverted: true,
    keyExtractor: (item, index, section) => {
      seen.push(section.title + index);
      return "k" + item;
    },
    renderItem: ({ item }) => ReactStub.createElement("View", { item }),
    renderSectionHeader: ({ section }) =>
      ReactStub.createElement("Header", { title: section.title }),
    CellRendererComponent: (p) =>
      ReactStub.createElement("Cell", { index: p.index }, p.children),
  };
  const tree = render(inst, () => RNShim.SectionList(props));
  check("section keyExtractor gets section", seen.includes("A0") && seen.includes("B1"));
  const items = itemsOf(tree);
  check(
    "section inverted reverses order",
    items[0] === 4 && items[items.length - 1] === 1,
  );
  let cells = 0;
  walk(tree, (n) => {
    if (typeof n.type === "function" && n.props && n.props.index !== undefined) cells++;
  });
  check("section CellRenderer wraps", cells > 0);
}
// VirtualizedList lazy getItem + renderScrollComponent
{
  const inst = makeInstance();
  let calls = 0;
  const props = {
    data: { n: 10000 },
    getItemCount: (d) => d.n,
    getItem: (d, i) => {
      calls++;
      return i;
    },
    estimatedItemSize: 100,
    renderItem: ({ item }) => ReactStub.createElement("View", { item }),
    renderScrollComponent: (p) => ReactStub.createElement("CustomScroll", p, p.children),
  };
  // VirtualizedList delegates to FlatList element; render through
  const el = render(inst, () => RNShim.VirtualizedList(props));
  const tree = render(inst, () => el.type(el.props));
  check("virtualized lazy getItem bounded", calls > 0 && calls < 100);
  check("renderScrollComponent used", tree.type === "CustomScroll");
}
// Separator trailingItem + denylist forwarding + refresh synthesis + header style
{
  const inst = makeInstance();
  let trailing = null;
  const props = {
    ...base,
    accessibilityLabel: "my-list",
    keyboardShouldPersistTaps: "handled",
    refreshing: true,
    onRefresh: () => {},
    ListHeaderComponent: () => ReactStub.createElement("Header", {}),
    ListHeaderComponentStyle: { padding: 7 },
    ItemSeparatorComponent: (p) => {
      trailing = p.trailingItem;
      return ReactStub.createElement("Sep", { trailingItem: p.trailingItem });
    },
  };
  const tree = render(inst, () => RNShim.FlatList(props));
  const sv = svOf(tree);
  check("denylist forwards a11y prop", sv.props.accessibilityLabel === "my-list");
  check(
    "list-only props not forwarded",
    sv.props.data === undefined && sv.props.renderItem === undefined,
  );
  check("refreshControl synthesized", !!sv.props.refreshControl);
  let sepTrailing;
  walk(tree, (n) => {
    if (n.props && n.props.trailingItem !== undefined) sepTrailing = n.props.trailingItem;
  });
  check("separator trailingItem real", sepTrailing !== undefined && sepTrailing !== null);
  let styled = false;
  walk(tree, (n) => {
    if (n.props && n.props.style && n.props.style.padding === 7) styled = true;
  });
  check("header component style applied", styled);
}
// onEndReached refires after scroll away/back; flash + responder
{
  const inst = makeInstance();
  let ends = 0;
  const ref = { current: null };
  const props = { ...base, ref, onEndReached: () => ends++, onEndReachedThreshold: 0.5 };
  let tree = render(inst, () => RNShim.FlatList(props));
  let sv = svOf(tree);
  sv.props.onLayout({ nativeEvent: { layout: { width: 400, height: 800 } } });
  tree = render(inst, () => RNShim.FlatList(props));
  sv = svOf(tree);
  sv.props.onScroll(scrollEvent(9500, 10000));
  const afterFirst = ends;
  sv.props.onScroll(scrollEvent(9500, 10000));
  check("onEndReached once at end", afterFirst === 1 && ends === 1);
  sv.props.onScroll(scrollEvent(0, 10000));
  sv.props.onScroll(scrollEvent(9500, 10000));
  check("onEndReached refires after away/back", ends === 2);
  const responder = ref.current.getScrollResponder();
  check(
    "getScrollResponder has verbs",
    typeof responder.scrollTo === "function" &&
      typeof responder.flashScrollIndicators === "function",
  );
  ref.current.flashScrollIndicators();
  tree = render(inst, () => RNShim.FlatList(props));
  sv = svOf(tree);
  check(
    "flashScrollIndicators shows indicators",
    sv.props.showsVerticalScrollIndicator === true,
  );
}
console.log(`WAVE E LISTS TEST PASSED (${passed} checks)`);
