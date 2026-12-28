"use strict";
// Node test: RN unstable virtual-collection exports in BOTH shim
// copies — rn-virtual.js direct and through both react-native.js
// surfaces. Covers VirtualArray, VirtualColumn/VirtualRow initial
// batch + spacer + threshold pagination, createVirtualCollectionView
// layout/generator contract, VirtualColumnGenerator estimates, and
// getScrollParent over reconciler + DOM-shaped nodes.
// Run: node v2/app-build/test-rn-virtual.js
const assert = require("node:assert/strict");
const Module = require("node:module");

let currentInstance = null;
const ReactStub = {
  Fragment: "Fragment",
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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed++;
}

// Load both react-native.js surfaces with stubbed react/renderer.
const rendererStub = {
  render() {},
  scrollTo() {},
  setBackPressHandler() {},
  setFocusChangeHandler() {},
};
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "react") return ReactStub;
  if (request.endsWith("sevyn-renderer.js")) return rendererStub;
  return originalLoad.call(this, request, ...args);
};
global.Sevyn = { width: 700, height: 700 };
const appBuildRN = require("./react-native.js");
const tokrahRN = require("../tokrah/shim/react-native.js");
Module._load = originalLoad;

function items(count) {
  return Array.from({ length: count }, (_, i) => ({ key: "k" + i, label: "Item " + i }));
}

// Render a collection component one level: component -> layout ->
// fragment children [itemViews..., spacerElement|null].
function renderCollection(inst, Component, props) {
  const layoutEl = render(inst, () => Component(props));
  const frag = layoutEl.type(layoutEl.props);
  const spacerEl = frag.children[frag.children.length - 1];
  const itemViews = frag.children.slice(0, -1).filter(Boolean);
  return { layoutEl, frag, itemViews, spacerEl };
}
function renderSpacer(inst, spacerEl) {
  return render(inst, () => spacerEl.type(spacerEl.props));
}

async function runModuleSuite(label, v) {
  const at = (name) => `${label}: ${name}`;

  check(at("DEFAULT_INITIAL_NUM_TO_RENDER is 7"), v.DEFAULT_INITIAL_NUM_TO_RENDER === 7);

  // VirtualArray
  const source = items(3);
  const va = new v.VirtualArray(source);
  check(at("VirtualArray size/at"), va.size === 3 && va.at(1).label === "Item 1");
  source.push({ key: "k3" });
  source[0] = { key: "mutated" };
  check(at("VirtualArray copies input"), va.size === 3 && va.at(0).key === "k0");
  assert.throws(() => va.at(3), {
    name: "RangeError",
    message: "Cannot get index 3 from a collection of size 3",
  });
  passed++;
  assert.throws(() => va.at(-1), RangeError);
  passed++;
  check(
    at("VirtualArray array-like + iterable"),
    new v.VirtualArray({ 0: { key: "a" }, length: 1 }).at(0).key === "a" &&
      new v.VirtualArray(new Set([{ key: "b" }])).size === 1,
  );
  assert.throws(() => new v.VirtualArray(null), TypeError);
  passed++;

  // getScrollParent
  const scroll = { type: "ScrollView", parent: null };
  const leaf = { type: "View", parent: { type: "View", parent: scroll } };
  check(at("getScrollParent reconciler ancestor"), v.getScrollParent(leaf) === scroll);
  check(at("getScrollParent includes self"), v.getScrollParent(scroll) === scroll);
  check(
    at("getScrollParent null at root"),
    v.getScrollParent({ type: "View", parent: null }) === null &&
      v.getScrollParent(null) === null,
  );
  const domScroll = { nodeName: "RN:ScrollView", parentElement: null };
  const domLeaf = {
    nodeName: "RN:View",
    parentElement: { nodeName: "RN:View", parentElement: domScroll },
  };
  check(at("getScrollParent DOM shape"), v.getScrollParent(domLeaf) === domScroll);
  check(
    at("getScrollParent ref object"),
    v.getScrollParent({ current: leaf }) === scroll,
  );
  const cycle = { type: "View" };
  cycle.parent = cycle;
  check(at("getScrollParent cycle-safe"), v.getScrollParent(cycle) === null);

  // Generator estimates
  const gen = v.VirtualColumnGenerator;
  check(at("generator initial batch"), gen.initial.itemCount === 7);
  check(
    at("generator initial spacer window/7"),
    gen.initial.spacerStyle(13).height === 1300,
  );
  const nextFallback = gen.next({
    targetRect: { x: 0, y: 700, width: 700, height: 1300 },
    thresholdRect: { x: 0, y: 0, width: 700, height: 1400 },
  });
  check(at("generator next fill/fallback size"), nextFallback.itemCount === 7);
  check(at("generator next refined spacer"), nextFallback.spacerStyle(6).height === 600);
  const nextMeasured = gen.next({
    targetRect: { x: 0, y: 0, width: 700, height: 300 },
    thresholdRect: { x: 0, y: 0, width: 700, height: 300 },
    previousItemSizes: [{ height: 40 }, { height: 50 }, { height: 60 }, { height: 70 }],
  });
  check(
    at("generator next measured avg of last 3"),
    nextMeasured.itemCount === 5 && nextMeasured.spacerStyle(2).height === 120,
  );
  // Vendored DOM sibling walk: 3 previous VirtualViews, 50px apart.
  const domItem = (top, prev) => ({
    nodeName: "RN:VirtualView",
    previousElementSibling: prev,
    getBoundingClientRect: () => ({ top, left: 0 }),
  });
  const domTarget = domItem(150, domItem(100, domItem(50, domItem(0, null))));
  const nextDom = gen.next({
    target: domTarget,
    targetRect: { x: 0, y: 150, width: 700, height: 500 },
    thresholdRect: { x: 0, y: 0, width: 700, height: 650 },
  });
  check(at("generator next DOM sibling estimate"), nextDom.itemCount === 10);
  const nextRow = v._VirtualRowGenerator.next({
    targetRect: { x: 700, y: 0, width: 1300, height: 700 },
    thresholdRect: { x: 0, y: 0, width: 1400, height: 700 },
  });
  check(
    at("row generator next + spacer width"),
    nextRow.itemCount === 7 && nextRow.spacerStyle(3).width === 300,
  );

  // VirtualColumn: initial batch, spacer, pagination to the end.
  const colInst = makeInstance();
  const spacerInst = makeInstance();
  let childCalls = 0;
  const colProps = {
    items: new v.VirtualArray(items(20)),
    testID: "feed",
    children: (item, key) =>
      ReactStub.createElement("Text", { key }, (childCalls++, item.label)),
  };
  let col = renderCollection(colInst, v.VirtualColumn, colProps);
  check(at("column mounts initial 7"), col.itemViews.length === 7);
  check(
    at("column item wrapper nativeID/key"),
    col.itemViews[0].props.nativeID === "k0" && col.itemViews[0].props.key === "k0",
  );
  check(at("column spacer present"), !!col.spacerEl);
  let spacerOut = renderSpacer(spacerInst, col.spacerEl);
  check(
    at("column spacer nativeID + estimated height"),
    spacerOut.props.nativeID === "feed:Spacer" && spacerOut.props.style.height === 1300,
  );
  // Memoization: re-render does not re-invoke children for mounted items.
  const callsBefore = childCalls;
  col = renderCollection(colInst, v.VirtualColumn, colProps);
  check(at("column memoizes item elements"), childCalls === callsBefore);
  // Spacer enters threshold (layout fallback): fill one more batch.
  spacerOut.props.onLayout({
    nativeEvent: { layout: { x: 0, y: 700, width: 700, height: 1300 } },
  });
  col = renderCollection(colInst, v.VirtualColumn, colProps);
  check(at("column paginates on threshold"), col.itemViews.length === 14);
  spacerOut = renderSpacer(spacerInst, col.spacerEl);
  check(at("column spacer shrinks"), spacerOut.props.style.height === 600);
  // Spacer beyond threshold: no pagination.
  spacerOut.props.onLayout({
    nativeEvent: { layout: { x: 0, y: 1400, width: 700, height: 600 } },
  });
  col = renderCollection(colInst, v.VirtualColumn, colProps);
  check(at("column holds beyond threshold"), col.itemViews.length === 14);
  // Scrolled: spacer window rect inside scroll-parent threshold.
  spacerOut.props.ref({
    type: "View",
    parent: {
      type: "ScrollView",
      parent: null,
      measureInWindow: (cb) => cb(0, 0, 700, 700),
    },
    measureInWindow: (cb) => cb(0, 600, 700, 600),
  });
  spacerOut.props.onLayout({
    nativeEvent: { layout: { x: 0, y: 1400, width: 700, height: 600 } },
  });
  col = renderCollection(colInst, v.VirtualColumn, colProps);
  check(at("column paginates to end on scroll"), col.itemViews.length === 20);
  check(at("column spacer gone at end"), col.spacerEl === null);
  spacerInst.dispose();
  colInst.dispose();

  // VirtualRow: spacer width, horizontal pagination.
  const rowInst = makeInstance();
  const rowSpacerInst = makeInstance();
  const rowProps = {
    items: new v.VirtualArray(items(10)),
    children: (item) => ReactStub.createElement("Text", null, item.label),
  };
  let row = renderCollection(rowInst, v.VirtualRow, rowProps);
  check(at("row mounts initial 7"), row.itemViews.length === 7);
  const rowSpacerOut = renderSpacer(rowSpacerInst, row.spacerEl);
  check(at("row spacer estimated width"), rowSpacerOut.props.style.width === 300);
  rowSpacerOut.props.onLayout({
    nativeEvent: { layout: { x: 700, y: 0, width: 300, height: 700 } },
  });
  row = renderCollection(rowInst, v.VirtualRow, rowProps);
  check(at("row paginates to end"), row.itemViews.length === 10 && row.spacerEl === null);
  rowSpacerInst.dispose();
  rowInst.dispose();

  // Small collection: everything mounts, no spacer.
  const smallInst = makeInstance();
  const small = renderCollection(smallInst, v.VirtualColumn, {
    items: new v.VirtualArray(items(3)),
    children: (item) => ReactStub.createElement("Text", null, item.label),
  });
  check(
    at("small collection mounts all, no spacer"),
    small.itemViews.length === 3 && small.spacerEl === null,
  );
  smallInst.dispose();

  // createVirtualCollectionView: custom layout + generator contract.
  const seenLayoutProps = [];
  const CustomLayout = (props) => {
    seenLayoutProps.push(props);
    return ReactStub.createElement(
      "View",
      { style: props.style },
      props.children,
      props.spacer,
    );
  };
  const Custom = v.createVirtualCollectionView(CustomLayout, {
    initial: { itemCount: 2, spacerStyle: (n) => ({ height: n * 10 }) },
    next: () => ({ itemCount: 3, spacerStyle: (n) => ({ height: n * 10 }) }),
  });
  const customInst = makeInstance();
  const customSpacerInst = makeInstance();
  const customProps = {
    items: { size: 5, at: (i) => ({ id: "id" + i }) },
    itemToKey: (item) => item.id,
    style: { flex: 1 },
    children: (item, key) => ReactStub.createElement("Text", { key }, item.id),
  };
  let customEl = render(customInst, () => Custom(customProps));
  let customOut = customEl.type(customEl.props);
  check(
    at("custom layout props pass through"),
    seenLayoutProps[0].style.flex === 1 && customOut.children.length === 3,
  );
  const customSpacerOut = renderSpacer(customSpacerInst, customOut.children[2]);
  check(at("custom spacer style"), customSpacerOut.props.style.height === 30);
  customSpacerOut.props.onLayout({
    nativeEvent: { layout: { x: 0, y: 20, width: 700, height: 30 } },
  });
  customEl = render(customInst, () => Custom(customProps));
  customOut = customEl.type(customEl.props);
  check(
    at("custom generator paginates"),
    customOut.children.filter(Boolean).length === 5,
  );
  customSpacerInst.dispose();
  customInst.dispose();

  // Validation is loud, never a dead box.
  assert.throws(() => v.createVirtualCollectionView(null, gen), TypeError);
  passed++;
  assert.throws(() => v.createVirtualCollectionView(CustomLayout, {}), TypeError);
  passed++;
  const badInst = makeInstance();
  assert.throws(
    () =>
      render(badInst, () =>
        v.VirtualColumn({ items: new v.VirtualArray(items(1)), children: "nope" }),
      ),
    TypeError,
  );
  passed++;
  assert.throws(
    () => render(badInst, () => v.VirtualColumn({ items: [1, 2], children: () => null })),
    TypeError,
  );
  passed++;
  // Default itemToKey requires a string key (vendored semantics).
  assert.throws(
    () =>
      render(badInst, () =>
        v.VirtualColumn({
          items: new v.VirtualArray([{ id: "x" }]),
          children: () => null,
        }),
      ),
    /Expected 'id' of item to be a string/,
  );
  passed++;
  badInst.dispose();
}

async function main() {
  for (const [label, path] of [
    ["app-build", "./stubs/rn-virtual.js"],
    ["tokrah", "../tokrah/shim/rn-virtual.js"],
  ]) {
    const { createRnVirtual } = require(path);
    const v = createRnVirtual(ReactStub, {
      getWindowSize: () => ({ width: 700, height: 700 }),
    });
    await runModuleSuite(label, v);
  }

  // Both react-native.js surfaces expose the seven exports.
  for (const [label, RN] of [
    ["app-build RN", appBuildRN],
    ["tokrah RN", tokrahRN],
  ]) {
    check(
      `${label}: unstable exports present`,
      typeof RN.unstable_VirtualArray === "function" &&
        typeof RN.unstable_createVirtualCollectionView === "function" &&
        typeof RN.unstable_VirtualColumn === "function" &&
        typeof RN.unstable_VirtualColumnGenerator === "object" &&
        typeof RN.unstable_VirtualRow === "function" &&
        typeof RN.unstable_getScrollParent === "function" &&
        RN.unstable_DEFAULT_INITIAL_NUM_TO_RENDER === 7,
    );
    const inst = makeInstance();
    const col = renderCollection(inst, RN.unstable_VirtualColumn, {
      items: new RN.unstable_VirtualArray(items(20)),
      children: (item) => ReactStub.createElement("Text", null, item.label),
    });
    check(`${label}: VirtualColumn mounts initial 7`, col.itemViews.length === 7);
    inst.dispose();
  }

  await sleep(10);
  console.log(`\n${passed} passed — RN unstable virtual collection, both copies`);
}

main().catch((e) => {
  console.error("FAIL - " + (e && e.stack ? e.stack : e));
  process.exit(1);
});
