"use strict";
// Node test: RN P1 components (Switch, ActivityIndicator,
// RefreshControl, Image load events, SafeAreaView) in BOTH
// react-native shim copies — v2/app-build/react-native.js and
// v2/tokrah/shim/react-native.js run the same suite (parity),
// against a fake Sevyn host (imageInfo decode probe + safe-area
// insets). Renderer paint/pull semantics live in
// v2/rn/renderer/test/renderer-test.js.
// Run: node v2/app-build/test-rn-p1-components.js
const assert = require("node:assert/strict");
const Module = require("node:module");

// Minimal React with hooks (same shape as test-rn-p2-modules).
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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const flat = (style) =>
  Array.isArray(style) ? Object.assign({}, ...style.map(flat)) : style || {};

async function runSuite(label, RN) {
  const at = (name) => `${label}: ${name}`;

  // ---- Switch
  {
    const events = [];
    const switchInst = makeInstance();
    const switchProps = {
      value: false,
      trackColor: { false: "#111111", true: "#22cc44" },
      thumbColor: "#ffee00",
      onValueChange: (v) => events.push(["value", v]),
      onChange: (e) => events.push(["change", e.nativeEvent.value]),
    };
    const el = render(switchInst, () => RN.Switch(switchProps));
    check(
      at("Switch renders Pressable switch role"),
      el.type === "Pressable" && el.props.accessibilityRole === "switch",
    );
    check(
      at("Switch off track color"),
      flat(el.props.style).backgroundColor === "#111111",
    );
    check(
      at("Switch thumb color + left"),
      flat(el.children[0].props.style).backgroundColor === "#ffee00" &&
        flat(el.children[0].props.style).marginLeft === 2,
    );
    el.props.onPress();
    check(
      at("Switch fires onChange+onValueChange true"),
      JSON.stringify(events) ===
        JSON.stringify([
          ["change", true],
          ["value", true],
        ]),
    );
    const on = render(makeInstance(), () =>
      RN.Switch({
        value: true,
        trackColor: { false: "#111111", true: "#22cc44" },
      }),
    );
    check(
      at("Switch on track + thumb right"),
      flat(on.props.style).backgroundColor === "#22cc44" &&
        flat(on.children[0].props.style).marginLeft === 22,
    );
    check(
      at("Switch accessibilityState checked"),
      on.props.accessibilityState.checked === true,
    );
    let fired = 0;
    const dis = render(makeInstance(), () =>
      RN.Switch({ value: false, disabled: true, onValueChange: () => fired++ }),
    );
    check(
      at("Switch disabled has no onPress"),
      dis.props.onPress === undefined && fired === 0,
    );
    // Drag-to-toggle: thumb follows the pointer, release past the
    // midpoint fires once; a short drag back settles off, no fire.
    const dragEvents = [];
    const dragInst = makeInstance();
    const dragProps = {
      value: false,
      onValueChange: (v) => dragEvents.push(v),
    };
    let dragEl = render(dragInst, () => RN.Switch(dragProps));
    const ev = (locationX, timestamp) => ({ nativeEvent: { locationX, timestamp } });
    dragEl.props.onResponderGrant(ev(15, 0));
    dragEl.props.onResponderMove(ev(25, 100));
    dragEl = render(dragInst, () => RN.Switch(dragProps));
    check(
      at("Switch drag moves thumb continuously"),
      flat(dragEl.children[0].props.style).marginLeft > 2 &&
        flat(dragEl.children[0].props.style).marginLeft < 22,
    );
    dragEl.props.onResponderMove(ev(45, 200));
    dragEl.props.onResponderRelease(ev(45, 210));
    check(
      at("Switch drag past midpoint fires true once"),
      JSON.stringify(dragEvents) === "[true]",
    );
    dragEl = render(dragInst, () => RN.Switch(dragProps));
    check(
      at("Switch rejected drag returns thumb to prop"),
      flat(dragEl.children[0].props.style).marginLeft === 2,
    );
    dragEl.props.onResponderGrant(ev(15, 300));
    dragEl.props.onResponderMove(ev(22, 400));
    dragEl.props.onResponderRelease(ev(22, 410));
    check(
      at("Switch short drag settles off without firing"),
      JSON.stringify(dragEvents) === "[true]",
    );
    dragEl.props.onResponderGrant(ev(15, 500));
    dragEl.props.onResponderRelease(ev(15, 510));
    check(
      at("Switch tap via responder toggles"),
      JSON.stringify(dragEvents) === "[true,true]",
    );
  }

  // ---- ActivityIndicator
  {
    const inst = makeInstance();
    const el = render(inst, () =>
      RN.ActivityIndicator({ size: "large", color: "#ff0000" }),
    );
    check(
      at("ActivityIndicator large box"),
      flat(el.props.style).width === 36 && flat(el.props.style).height === 36,
    );
    check(at("ActivityIndicator 8 dots"), el.children.length === 8);
    check(
      at("ActivityIndicator dot color alpha"),
      /^#ff0000([0-9a-f]{2})?$/.test(flat(el.children[0].props.style).backgroundColor),
    );
    const phase0 = el.children.map((d) => flat(d.props.style).backgroundColor).join(",");
    await sleep(130);
    const el2 = render(inst, () =>
      RN.ActivityIndicator({ size: "large", color: "#ff0000" }),
    );
    const phase1 = el2.children.map((d) => flat(d.props.style).backgroundColor).join(",");
    check(at("ActivityIndicator animates (phase advances)"), phase0 !== phase1);
    inst.dispose();
    const stopped = render(makeInstance(), () =>
      RN.ActivityIndicator({ animating: false }),
    );
    check(
      at("ActivityIndicator hidesWhenStopped keeps box, no dots"),
      stopped.children.length === 0 && flat(stopped.props.style).width === 20,
    );
    const shown = render(makeInstance(), () =>
      RN.ActivityIndicator({ animating: false, hidesWhenStopped: false, size: 44 }),
    );
    check(
      at("ActivityIndicator numeric size + shown when stopped"),
      shown.children.length === 8 && flat(shown.props.style).width === 44,
    );
  }

  // ---- RefreshControl standalone
  {
    const idle = RN.RefreshControl({ refreshing: false, onRefresh: () => {} });
    check(at("RefreshControl idle height 0"), flat(idle.props.style).height === 0);
    const busy = RN.RefreshControl({
      refreshing: true,
      title: "Loading",
      tintColor: "#123456",
    });
    check(
      at("RefreshControl refreshing header 48"),
      flat(busy.props.style).height === 48,
    );
    check(
      at("RefreshControl spinner + title"),
      busy.children[0].type === RN.ActivityIndicator &&
        busy.children[1].children[0] === "Loading",
    );
  }

  // ---- SafeAreaView host insets
  {
    global.Sevyn = { safeAreaInsets: { top: 32, bottom: 10, left: 4, right: 6 } };
    const safeInst = makeInstance();
    const el = render(safeInst, () =>
      RN.SafeAreaView({ style: { flex: 1 }, children: "x" }),
    );
    const st = flat(el.props.style);
    check(
      at("SafeAreaView pads host insets"),
      el.type === "View" &&
        st.paddingTop === 32 &&
        st.paddingBottom === 10 &&
        st.paddingLeft === 4 &&
        st.paddingRight === 6 &&
        st.flex === 1,
    );
    const topOnly = render(makeInstance(), () =>
      RN.SafeAreaView({ edges: ["top"], mode: "margin" }),
    );
    const maximum = render(makeInstance(), () =>
      RN.SafeAreaView({
        edges: { top: "maximum", bottom: "off" },
        style: { paddingTop: 40 },
      }),
    );
    check(
      at("SafeAreaView edges maximum/off"),
      flat(maximum.props.style).paddingTop === 40 &&
        flat(maximum.props.style).paddingBottom === undefined,
    );
    // Live: host insets change, re-render after poll interval slot
    // update via effect re-run is not needed — state setter from
    // the 1s poll; assert a fresh mount reads new insets and the
    // mounted instance updates after the poll fires.
    global.Sevyn.safeAreaInsets = { top: 0, bottom: 0, left: 0, right: 0 };
    await sleep(1100);
    const liveEl = render(safeInst, () =>
      RN.SafeAreaView({ style: { flex: 1 }, children: "x" }),
    );
    check(at("SafeAreaView live insets poll"), flat(liveEl.props.style).paddingTop === 0);
    safeInst.dispose();
    const st2 = flat(topOnly.props.style);
    check(
      at("SafeAreaView edges+margin mode"),
      st2.marginTop === 32 && st2.paddingBottom === undefined,
    );
    delete global.Sevyn;
    const zero = flat(render(makeInstance(), () => RN.SafeAreaView({})).props.style);
    check(at("SafeAreaView off-host zero insets"), zero.paddingTop === 0);
  }

  // ---- Image load events via host probe
  {
    global.Sevyn = {
      imageInfo: (uri) =>
        uri.endsWith("ok.png")
          ? { ok: true, width: 640, height: 480 }
          : { ok: false, error: "decode failed" },
    };
    const events = [];
    const inst = makeInstance();
    const props = {
      source: { uri: "/tmp/ok.png" },
      style: { width: 10, height: 10 },
      onLoadStart: () => events.push("start"),
      onLoad: (e) => events.push(["load", e.nativeEvent.source.width]),
      onError: () => events.push("error"),
      onLoadEnd: () => events.push("end"),
    };
    let el = render(inst, () => RN.Image(props));
    check(
      at("Image paints host Image with uri source"),
      el.type === "Image" && el.props.source === "/tmp/ok.png",
    );
    await sleep(10);
    check(
      at("Image onLoadStart->onLoad->onLoadEnd"),
      JSON.stringify(events) === JSON.stringify(["start", ["load", 640], "end"]),
    );
    el = render(inst, () => RN.Image(props));
    check(at("Image loaded state keeps painting"), el.type === "Image");

    const errEvents = [];
    const inst2 = makeInstance();
    const errProps = {
      source: { uri: "/tmp/bad.png" },
      defaultSource: { uri: "/tmp/ok.png" },
      onLoadStart: () => errEvents.push("start"),
      onLoad: () => errEvents.push("load"),
      onError: (e) => errEvents.push(["error", e.nativeEvent.error]),
      onLoadEnd: () => errEvents.push("end"),
    };
    render(inst2, () => RN.Image(errProps));
    await sleep(10);
    check(
      at("Image onError + onLoadEnd, no onLoad"),
      JSON.stringify(errEvents) ===
        JSON.stringify(["start", ["error", "decode failed"], "end"]),
    );
    const fallback = render(inst2, () => RN.Image(errProps));
    check(
      at("Image defaultSource paints after error"),
      fallback.type === "Image" && fallback.props.source === "/tmp/ok.png",
    );

    // Remote/data/numeric sources resolve to the disk cache and paint.
    const cacheWrites = [];
    let fetchHeaders = null;
    const writtenCache = new Set();
    global.Sevyn = {
      scale: 2, // display scale: pickScale chooses the @2x asset
      imageInfo: (uri) =>
        writtenCache.has(uri) || uri.endsWith("ok.png")
          ? { ok: true, width: 320, height: 240, path: uri }
          : { ok: false, error: "decode failed" },
      execAsync: async (cmd) => {
        cacheWrites.push(cmd);
        const m = cmd.match(/write-base64 (\S+)/);
        if (m) writtenCache.add(m[1]);
        return "0\n";
      },
    };
    global.fetch = async (uri, opts) => {
      fetchHeaders = opts && opts.headers;
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer,
      };
    };
    const remoteEvents = [];
    const inst3 = makeInstance();
    const remoteProps = {
      source: {
        uri: "https://example.com/x.png",
        headers: { Authorization: "Bearer test" },
      },
      onError: (e) => remoteEvents.push(["error", e.nativeEvent.error]),
      onLoad: (e) => remoteEvents.push(["load", e.nativeEvent.source.width]),
      onLoadEnd: () => remoteEvents.push("end"),
    };
    render(inst3, () => RN.Image(remoteProps));
    await sleep(20);
    const remotePaint = render(inst3, () => RN.Image(remoteProps));
    check(
      at("Image remote fetches with headers, caches, paints"),
      remotePaint.type === "Image" &&
        String(remotePaint.props.source).includes(".sevyn-image-cache") &&
        fetchHeaders.Authorization === "Bearer test" &&
        cacheWrites.some((c) => c.includes("write-base64")) &&
        JSON.stringify(remoteEvents) === JSON.stringify([["load", 320], "end"]),
    );
    const dataSize = await new Promise((resolve) =>
      RN.Image.getSize(
        "data:image/png;base64,iVBORw==",
        (w, h) => resolve([w, h]),
        () => resolve(null),
      ),
    );
    check(at("Image data URI getSize"), JSON.stringify(dataSize) === "[320,240]");
    const assetId = RN.AssetRegistry.registerAsset({
      httpServerLocation: "/assets",
      name: "logo",
      type: "png",
      width: 64,
      height: 64,
      scales: [1, 2],
    });
    check(
      at("Image resolveAssetSource numeric"),
      RN.Image.resolveAssetSource(assetId).uri === "/assets/logo@2x.png",
    );
    const cacheState = await RN.Image.queryCache(["https://example.com/x.png"]);
    check(
      at("Image queryCache memory"),
      cacheState["https://example.com/x.png"] === "memory",
    );
    delete global.fetch;
    global.Sevyn = {
      imageInfo: (uri) =>
        uri.endsWith("ok.png")
          ? { ok: true, width: 640, height: 480 }
          : { ok: false, error: "decode failed" },
    };

    // getSize / prefetch share the probe
    const size = await new Promise((resolve) =>
      RN.Image.getSize(
        "/tmp/ok.png",
        (w, h) => resolve([w, h]),
        () => resolve(null),
      ),
    );
    check(at("Image.getSize success"), JSON.stringify(size) === "[640,480]");
    const sizeErr = await new Promise((resolve) =>
      RN.Image.getSize(
        "/tmp/bad.png",
        () => resolve(null),
        (e) => resolve(e.message),
      ),
    );
    check(at("Image.getSize failure"), sizeErr === "decode failed");
    check(
      at("Image.prefetch resolves true"),
      (await RN.Image.prefetch("/tmp/ok.png")) === true,
    );
    let prefetchErr = null;
    try {
      await RN.Image.prefetch("/tmp/bad.png");
    } catch (e) {
      prefetchErr = e.message;
    }
    check(at("Image.prefetch rejects on failure"), prefetchErr === "decode failed");
    delete global.Sevyn;
  }
}

(async () => {
  await runSuite("app-build", appBuildRN);
  await runSuite("tokrah", tokrahRN);
  console.log(`\n${passed} P1 component checks passed (both shim copies)`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
