"use strict";
// Wave D RN parity tests (GAP-AUDIT §2 Image + §4 modules):
// Image scale/progress/partial/fade/loud props/prefetch/abort/
// resolveAssetSource/SHA-256 cache/timeout/defaultSource,
// AppRegistry full surface, StyleSheet registry, Platform
// real-or-null, Dimensions/Appearance event channels, Alert
// cancelable/button args, ActionSheet anchor/tint/disabled/
// dismiss, Share, Linking openSettings/canOpenURL/initial-URL,
// AppState/Keyboard honest phases, Animated SectionList/Image/
// attachNativeEvent/useNativeDriver warn, NativeModules unknown
// undefined, TurboModuleRegistry throw semantics, UIManager
// findSubviewIn/configureNextLayoutAnimation, LogBox surface.
// Both shim copies + both registry stubs.
// Run: node v2/app-build/test-rn-wave-d-modules.js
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
      for (const slot of this.slots) if (slot && slot.cleanup) slot.cleanup();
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Renderer stub with the event channels the shim subscribes to.
const rendererStub = {
  renders: [],
  unmounts: 0,
  surfaceListeners: new Set(),
  statusListeners: new Set(),
  windowStateListeners: new Set(),
  windowSnapshot: {
    maximized: false,
    state: "normal",
    minimized: false,
    fullscreen: false,
    active: true,
    topEdge: false,
  },
  render(el, opts) {
    this.renders.push([el, opts]);
  },
  unmount() {
    this.unmounts++;
  },
  scrollTo() {},
  subscribeSurfaceSize(fn) {
    this.surfaceListeners.add(fn);
    return () => this.surfaceListeners.delete(fn);
  },
  subscribeStatus(fn) {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  },
  subscribeWindowState(fn) {
    this.windowStateListeners.add(fn);
    return () => this.windowStateListeners.delete(fn);
  },
  getWindowStateSnapshot() {
    return this.windowSnapshot;
  },
};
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
const b64 = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
const flat = (style) =>
  Array.isArray(style) ? Object.assign({}, ...style.map(flat)) : style || {};

async function runSuite(label, RN) {
  const at = (name) => `${label}: ${name}`;
  delete global.Sevyn;
  delete global.fetch;

  // ---- Appearance null off-host, Platform real-or-null
  check(
    at("Appearance null off-host (no fabricated light)"),
    RN.Appearance.getColorScheme() === null,
  );
  check(at("Platform.Version null off-host"), RN.Platform.Version === null);
  check(
    at("Platform constants real-or-null"),
    RN.Platform.constants.Brand === null &&
      RN.Platform.constants.Model === null &&
      RN.Platform.constants.Serial === null &&
      RN.Platform.constants.osVersion === null &&
      RN.Platform.constants.systemName === "SevynOS",
  );
  check(
    at("Platform.select precedence sevyn>native>default>ios>android"),
    RN.Platform.select({ sevyn: 1, native: 2, default: 3, ios: 4, android: 5 }) === 1 &&
      RN.Platform.select({ native: 2, default: 3, ios: 4 }) === 2 &&
      RN.Platform.select({ default: 3, ios: 4, android: 5 }) === 3 &&
      RN.Platform.select({ ios: 4, android: 5 }) === 4 &&
      RN.Platform.select({ android: 5 }) === 5 &&
      RN.Platform.select({}) === undefined,
  );
  global.Sevyn = {
    width: 1000,
    height: 700,
    scale: 2,
    version: "1.2.3",
    brand: "Sevyn",
    model: "GF65",
    reduceMotion: true,
  };
  check(
    at("Platform.isDisableAnimations from reduce-motion"),
    RN.Platform.isDisableAnimations === true &&
      RN.Platform.constants.isDisableAnimations === true,
  );
  check(
    at("Platform constants from host"),
    RN.Platform.constants.Brand === "Sevyn" &&
      RN.Platform.constants.Model === "GF65" &&
      RN.Platform.constants.osVersion === "1.2.3",
  );

  // ---- StyleSheet
  {
    const styles = RN.StyleSheet.create({
      box: { flex: 1, opacity: 0.5 },
      label: { color: "red" },
    });
    check(
      at("StyleSheet.create freezes sheet + styles"),
      Object.isFrozen(styles) && Object.isFrozen(styles.box),
    );
    check(
      at("StyleSheet registered ids unique"),
      typeof styles.box.__sevynStyleId === "number" &&
        styles.box.__sevynStyleId !== styles.label.__sevynStyleId,
    );
    check(
      at("StyleSheet.flatten(id) resolves registry"),
      RN.StyleSheet.flatten(styles.box.__sevynStyleId).flex === 1,
    );
    check(
      at("StyleSheet.flatten array merge"),
      RN.StyleSheet.flatten([styles.box, { opacity: 1 }, null, false]).opacity === 1,
    );
    check(
      at("StyleSheet.flatten unknown id loud-empty"),
      JSON.stringify(RN.StyleSheet.flatten(999999)) === "{}",
    );
    const a = { flex: 1 };
    check(
      at("StyleSheet.compose identity"),
      RN.StyleSheet.compose(a, null) === a && RN.StyleSheet.compose(null, a) === a,
    );
    const composed = RN.StyleSheet.compose(a, styles.label);
    check(
      at("StyleSheet.compose pair by reference"),
      composed[0] === a && composed[1] === styles.label,
    );
    check(at("StyleSheet.hairlineWidth scale 2"), RN.StyleSheet.hairlineWidth === 0.5);
    global.Sevyn.scale = 1;
    check(at("StyleSheet.hairlineWidth scale 1"), RN.StyleSheet.hairlineWidth === 1);
    global.Sevyn.scale = 3;
    check(
      at("StyleSheet.hairlineWidth scale 3 = 1/3"),
      Math.abs(RN.StyleSheet.hairlineWidth - 1 / 3) < 1e-9,
    );
    global.Sevyn.scale = 2;
    assert.throws(() => RN.StyleSheet.create({ bad: 42 }), /plain object/);
    passed++;
    const errors = [];
    const origError = console.error;
    console.error = (...args) => errors.push(args.join(" "));
    RN.StyleSheet.create({ odd: { notARealAttribute: 1 } });
    RN.StyleSheet.setStyleAttributePreprocessor("notARealAttribute", (v) => v);
    RN.StyleSheet.setStyleAttributePreprocessor("opacity", (v) => v / 2);
    const processed = RN.StyleSheet.create({ half: { opacity: 1 } });
    console.error = origError;
    check(
      at("StyleSheet validation loud on unknown attribute"),
      errors.some((e) => e.includes("unknown style attribute")),
    );
    check(
      at("StyleSheet preprocessor applied in create"),
      processed.half.opacity === 0.5,
    );
    check(
      at("StyleSheet preprocessor applied in flatten"),
      RN.StyleSheet.flatten({ opacity: 1 }).opacity === 0.5,
    );
    RN.StyleSheet.setStyleAttributePreprocessor("opacity", (v) => v);
  }

  // ---- AppRegistry
  {
    const key = label + "App";
    RN.AppRegistry.registerComponent(
      key,
      () => (props) => ReactStub.createElement("View", props),
    );
    check(
      at("AppRegistry getAppKeys/getRunnable"),
      RN.AppRegistry.getAppKeys().includes(key) &&
        typeof RN.AppRegistry.getRunnable(key) === "function",
    );
    const result = RN.AppRegistry.runApplication(key, {
      initialProps: { a: 1 },
      rootTag: 4242,
    });
    check(at("runApplication honours + returns rootTag"), result.rootTag === 4242);
    check(
      at("runApplication rendered initialProps"),
      rendererStub.renders[rendererStub.renders.length - 1][0].props.a === 1,
    );
    const unmountsBefore = rendererStub.unmounts;
    RN.AppRegistry.unmountApplicationComponentAtRootTag(4242);
    check(
      at("unmountApplicationComponentAtRootTag unmounts live root"),
      rendererStub.unmounts === unmountsBefore + 1,
    );
    assert.throws(
      () => RN.AppRegistry.unmountApplicationComponentAtRootTag(4242),
      /no live root/,
    );
    passed++;
    let runnableParams = null;
    RN.AppRegistry.registerRunnable(label + "Run", (params) => {
      runnableParams = params;
    });
    RN.AppRegistry.runApplication(label + "Run", { initialProps: { b: 2 }, rootTag: 7 });
    check(
      at("registerRunnable runs with appParameters"),
      runnableParams.rootTag === 7 && runnableParams.initialProps.b === 2,
    );
    RN.AppRegistry.registerSection(label + "Section", () => () => null);
    check(
      at("registerSection/getSectionKeys/getRegistry"),
      RN.AppRegistry.getSectionKeys().includes(label + "Section") &&
        !!RN.AppRegistry.getRegistry().runnables[label + "Section"],
    );
    RN.AppRegistry.registerConfig([
      { appKey: label + "CfgRun", run: () => {} },
      { appKey: label + "CfgComp", component: () => () => null },
    ]);
    check(
      at("registerConfig both shapes"),
      RN.AppRegistry.getAppKeys().includes(label + "CfgRun") &&
        RN.AppRegistry.getAppKeys().includes(label + "CfgComp"),
    );
    assert.throws(
      () => RN.AppRegistry.registerConfig([{ appKey: "nope" }]),
      /either `run` or `component`/,
    );
    passed++;
    assert.throws(
      () => RN.AppRegistry.runApplication(label + "Missing", {}),
      /has not been registered/,
    );
    passed++;
    RN.AppRegistry.registerHeadlessTask(label + "Task", () => async (data) => data * 2);
    check(
      at("headless task runs in-process"),
      (await RN.AppRegistry.startHeadlessTask(1, label + "Task", 21)) === 42,
    );
    await assert.rejects(
      () => RN.AppRegistry.startHeadlessTask(2, label + "NoTask", null),
      /no headless task/,
    );
    passed++;
    let wrapped = false;
    RN.AppRegistry.setWrapperComponentProvider(({ appKey }) => {
      wrapped = appKey === key;
      return (props) => ReactStub.createElement("View", props, props.children);
    });
    RN.AppRegistry.runApplication(key, { rootTag: 99 });
    check(at("wrapper provider receives appKey"), wrapped === true);
    RN.AppRegistry.setWrapperComponentProvider(null);
    RN.AppRegistry.setComponentProviderInstrumentationHook((get) => get());
    RN.AppRegistry.runApplication(key, { rootTag: 100 });
    RN.AppRegistry.setComponentProviderInstrumentationHook((get) => get());
  }

  // ---- Dimensions event-driven
  {
    const events = [];
    const sub = RN.Dimensions.addEventListener("change", (e) =>
      events.push(e.window.width),
    );
    check(
      at("Dimensions subscribes surface-size channel, no poll"),
      rendererStub.surfaceListeners.size >= 1,
    );
    global.Sevyn.width = 1200;
    rendererStub.surfaceListeners.forEach((fn) => fn({ width: 1200, height: 700 }));
    check(at("Dimensions change event from surface channel"), events.join() === "1200");
    sub.remove();
    global.Sevyn.width = 1000;
  }

  // ---- Appearance setColorScheme forwards
  {
    let hostScheme = null;
    global.Sevyn.setColorScheme = (s) => {
      hostScheme = s;
    };
    const seen = [];
    const sub = RN.Appearance.addChangeListener((p) => seen.push(p.colorScheme));
    RN.Appearance.setColorScheme("dark");
    check(
      at("Appearance override + host forward"),
      RN.Appearance.getColorScheme() === "dark" &&
        hostScheme === "dark" &&
        seen.includes("dark"),
    );
    RN.Appearance.setColorScheme("auto");
    sub.remove();
    delete global.Sevyn.setColorScheme;
  }

  // ---- Image: scale selection, placeholder identity, loud props
  {
    const inst = makeInstance();
    const el = render(inst, () =>
      RN.Image({
        source: [
          { uri: "/tmp/a@1x.png", scale: 1 },
          { uri: "/tmp/a@2x.png", scale: 2 },
          { uri: "/tmp/a@3x.png", scale: 3 },
        ],
        testID: "hero",
        accessibilityLabel: "Hero",
      }),
    );
    // Local source paints immediately while probing; scale 2 chosen.
    check(
      at("Image array source picks display scale"),
      el.type === "Image" && el.props.source === "/tmp/a@2x.png",
    );
    global.Sevyn.scale = 1;
    const inst1 = makeInstance();
    const el1 = render(inst1, () =>
      RN.Image({
        source: [
          { uri: "/tmp/a@1x.png", scale: 1 },
          { uri: "/tmp/a@2x.png", scale: 2 },
        ],
      }),
    );
    check(at("Image array source scale 1"), el1.props.source === "/tmp/a@1x.png");
    global.Sevyn.scale = 4;
    const inst4 = makeInstance();
    const el4 = render(inst4, () =>
      RN.Image({
        source: [
          { uri: "/tmp/a@1x.png", scale: 1 },
          { uri: "/tmp/a@2x.png", scale: 2 },
        ],
      }),
    );
    check(
      at("Image array source largest when display exceeds"),
      el4.props.source === "/tmp/a@2x.png",
    );
    global.Sevyn.scale = 2;
    inst.dispose();
    inst1.dispose();
    inst4.dispose();

    // Placeholder keeps testID/a11y while remote loads; defaultSource paints.
    let resolveFetch;
    global.fetch = () =>
      new Promise((r) => {
        resolveFetch = r;
      });
    const instP = makeInstance();
    const placeholder = render(instP, () =>
      RN.Image({
        source: { uri: "https://example.com/slow.png" },
        testID: "slow-img",
        accessibilityLabel: "Slow",
        accessibilityRole: "image",
      }),
    );
    check(
      at("Image placeholder preserves testID/a11y"),
      placeholder.type === "View" &&
        placeholder.props.testID === "slow-img" &&
        placeholder.props.accessibilityLabel === "Slow",
    );
    const instD = makeInstance();
    const withDefault = render(instD, () =>
      RN.Image({
        source: { uri: "https://example.com/slow2.png" },
        defaultSource: { uri: "/tmp/default.png" },
      }),
    );
    check(
      at("Image defaultSource paints during load"),
      withDefault.type === "Image" && withDefault.props.source === "/tmp/default.png",
    );
    instP.dispose();
    instD.dispose();
    await sleep(10); // let placeholder fetches start on the pending fake
    delete global.fetch;

    const errors = [];
    const origError = console.error;
    console.error = (...args) => errors.push(args.join(" "));
    const instL = makeInstance();
    render(instL, () =>
      RN.Image({
        source: { uri: "/tmp/x.png" },
        resizeMethod: "resize",
        capInsets: { top: 4, left: 4, bottom: 4, right: 4 },
      }),
    );
    console.error = origError;
    check(
      at("Image resizeMethod/capInsets loud"),
      errors.some((e) => e.includes("resizeMethod")) &&
        errors.some((e) => e.includes("capInsets")),
    );
    instL.dispose();
  }

  // ---- Image: streaming progress/partial, cache hash, resolveAssetSource
  {
    const writtenCache = new Set();
    global.Sevyn.imageInfo = (uri) =>
      writtenCache.has(uri) || uri.endsWith("ok.png")
        ? { ok: true, width: 320, height: 240 }
        : { ok: false, error: "decode failed" };
    global.Sevyn.execAsync = async (command) => {
      const m = /sevyn files (?:write|append)-base64 (\S+)/.exec(command);
      if (m) writtenCache.add(m[1]);
      return "0\n";
    };
    const chunks = [new Uint8Array([1, 2]), new Uint8Array([3, 4, 5])];
    global.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: (n) => (n === "content-length" ? "5" : null) },
      body: {
        getReader: () => ({
          read: async () =>
            chunks.length ? { done: false, value: chunks.shift() } : { done: true },
          cancel: async () => {},
        }),
      },
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4, 5]).buffer,
    });
    const progress = [];
    let partials = 0;
    let loaded = false;
    const inst = makeInstance();
    const props = {
      source: { uri: "https://example.com/stream-" + label + ".png" },
      onProgress: (e) => progress.push([e.nativeEvent.loaded, e.nativeEvent.total]),
      onPartialLoad: () => partials++,
      onLoad: () => {
        loaded = true;
      },
    };
    render(inst, () => RN.Image(props));
    await sleep(30);
    check(
      at("Image onProgress incremental"),
      JSON.stringify(progress.slice(0, 2)) ===
        JSON.stringify([
          [2, 5],
          [5, 5],
        ]),
    );
    check(at("Image onPartialLoad first chunk"), partials === 1 && loaded === true);
    inst.dispose();
    delete global.fetch;

    check(
      at("Image SHA-256 cache hash vector"),
      RN.Image.__sevynSha256Hex("abc") ===
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    check(
      at("Image cache path strong + header-sensitive"),
      RN.Image.__sevynCachePath("https://x/a.png").includes(
        RN.Image.__sevynSha256Hex("https://x/a.png\n{}"),
      ) &&
        RN.Image.__sevynCachePath("https://x/a.png", { A: "1" }) !==
          RN.Image.__sevynCachePath("https://x/a.png"),
    );
    const assetId = RN.AssetRegistry.registerAsset({
      httpServerLocation: "/assets",
      name: "logo-" + label,
      type: "png",
      width: 64,
      height: 64,
      scales: [1, 2, 3],
    });
    const resolved = RN.Image.resolveAssetSource(assetId);
    check(
      at("resolveAssetSource packager + pickScale"),
      resolved.__packager_asset === true &&
        resolved.uri === "/assets/logo-" + label + "@2x.png" &&
        resolved.scale === 2 &&
        resolved.width === 64,
    );
    check(
      at("resolveAssetSource null/object"),
      RN.Image.resolveAssetSource(null) === null &&
        RN.Image.resolveAssetSource({ uri: "https://x/y.png", width: 10 }).uri ===
          "https://x/y.png",
    );

    // prefetch real + metadata + abort
    check(
      at("Image.prefetch resolves true"),
      (await RN.Image.prefetch("/tmp/ok.png")) === true,
    );
    let metaId = null;
    check(
      at("Image.prefetchWithMetadata real + request id"),
      (await RN.Image.prefetchWithMetadata("/tmp/ok.png", "root", 1, (id) => {
        metaId = id;
      })) === true && typeof metaId === "number",
    );
    let abortId = null;
    global.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => "100" },
      body: {
        getReader: () => ({
          read: () => sleep(20).then(() => ({ done: false, value: new Uint8Array([1]) })),
          cancel: async () => {},
        }),
      },
    });
    const abortPromise = RN.Image.prefetch(
      "https://example.com/abort-" + label + ".png",
      (id) => {
        abortId = id;
      },
    );
    await sleep(5);
    RN.Image.abortPrefetch(abortId);
    await assert.rejects(() => abortPromise, /aborted/);
    passed++;
    delete global.fetch;
    // fetch timeout
    global.fetch = () => new Promise(() => {});
    await assert.rejects(
      () =>
        RN.Image.__sevynFetchBytes(
          "https://example.com/never.png",
          {},
          { timeoutMs: 20 },
        ),
      /timed out/,
    );
    passed++;
    delete global.fetch;
  }

  // ---- Image fadeDuration
  {
    global.Sevyn.imageInfo = () => ({ ok: true, width: 10, height: 10 });
    const inst = makeInstance();
    const props = { source: { uri: "/tmp/fade-" + label + ".png" }, fadeDuration: 60 };
    render(inst, () => RN.Image(props));
    await sleep(20);
    let el = render(inst, () => RN.Image(props));
    const earlyOpacity = flat(el.props.style).opacity;
    await sleep(90);
    el = render(inst, () => RN.Image(props));
    check(
      at("Image fadeDuration animates opacity"),
      el.type === "Image" && earlyOpacity < 1 && flat(el.props.style).opacity === 1,
    );
    check(
      at("Image fadeDuration stripped from host props"),
      el.props.fadeDuration === undefined,
    );
    inst.dispose();
  }

  // ---- Alert / ActionSheet / Share via dialog fake
  {
    const dialogAnswers = [];
    const dialogRequests = [];
    global.Sevyn.execAsync = async (command) => {
      if (command.startsWith("sevyn dialog request")) {
        dialogRequests.push(command);
        return "0\n";
      }
      if (command.startsWith("sevyn dialog poll")) {
        const answer = dialogAnswers.shift();
        return "0\n" + (answer === null ? "dismissed" : b64(answer));
      }
      if (command.startsWith("sevyn dialog dismiss")) return "0\ndismissed";
      return "0\n";
    };
    // plain button arg undefined
    dialogAnswers.push({ index: 0, value: "" });
    let plainArg = "unset";
    RN.Alert.alert("T", "M", [
      {
        text: "OK",
        onPress: (v) => {
          plainArg = v;
        },
      },
    ]);
    await sleep(20);
    check(at("Alert plain button receives no argument"), plainArg === undefined);
    // prompt value + login-password object
    dialogAnswers.push({ index: 0, value: "hello" });
    let promptArg = null;
    RN.Alert.prompt(
      "T",
      "M",
      (v) => {
        promptArg = v;
      },
      "plain-text",
    );
    await sleep(20);
    check(at("Alert prompt receives string"), promptArg === "hello");
    dialogAnswers.push({ index: 0, value: "pw", login: "user" });
    let loginArg = null;
    RN.Alert.prompt(
      "T",
      "M",
      (v) => {
        loginArg = v;
      },
      "login-password",
    );
    await sleep(20);
    check(
      at("Alert login-password receives object"),
      loginArg && loginArg.login === "user" && loginArg.password === "pw",
    );
    // cancelable false re-presents after dismissal
    dialogAnswers.push(null, { index: 0, value: "" });
    let cancelablePressed = false;
    const requestsBefore = dialogRequests.length;
    RN.Alert.alert(
      "T",
      "M",
      [
        {
          text: "OK",
          onPress: () => {
            cancelablePressed = true;
          },
        },
      ],
      { cancelable: false },
    );
    await sleep(30);
    check(
      at("Alert cancelable:false re-presents"),
      cancelablePressed === true && dialogRequests.length === requestsBefore + 2,
    );
    // ActionSheet tint/disabled payload + anchor loud + dismiss
    const errors = [];
    const origError = console.error;
    console.error = (...args) => errors.push(args.join(" "));
    dialogAnswers.push({ index: 1 });
    let sheetIndex = null;
    RN.ActionSheetIOS.showActionSheetWithOptions(
      {
        options: ["A", "B", "Cancel"],
        cancelButtonIndex: 2,
        disabledButtonIndices: [0],
        tintColor: "#ff0000",
        anchor: 5,
      },
      (i) => {
        sheetIndex = i;
      },
    );
    await sleep(20);
    console.error = origError;
    const payload = JSON.parse(
      Buffer.from(
        dialogRequests[dialogRequests.length - 1].split(" ").pop(),
        "base64",
      ).toString(),
    );
    check(
      at("ActionSheet tint + disabled in payload"),
      payload.tintColor === "#ff0000" &&
        payload.buttons[0].disabled === true &&
        sheetIndex === 1,
    );
    check(
      at("ActionSheet anchor loud"),
      errors.some((e) => e.includes("anchor")),
    );
    let dismissCommand = null;
    const prevExec = global.Sevyn.execAsync;
    global.Sevyn.execAsync = async (command) => {
      dismissCommand = command;
      return prevExec(command);
    };
    RN.ActionSheetIOS.dismissActionSheet();
    await sleep(10);
    check(
      at("dismissActionSheet real dialog dismiss"),
      dismissCommand === "sevyn dialog dismiss alert",
    );
    global.Sevyn.execAsync = prevExec;
    // Share honest dismissed/shared
    dialogAnswers.push(null);
    const dismissed = await RN.Share.share({ message: "hi" });
    check(at("Share dismissed honest"), dismissed.action === "dismissedAction");
    dialogAnswers.push({ action: "sharedAction", activityType: "copy" });
    const shared = await RN.Share.share(
      { message: "hi" },
      { excludedActivityTypes: ["browser"] },
    );
    check(
      at("Share shared + activity"),
      shared.action === "sharedAction" && shared.activityType === "copy",
    );
  }

  // ---- Linking
  {
    global.Sevyn.appId = "test-app";
    const pollBatches = [["sevyntest://initial", "sevyntest://event1"]];
    let settingsOk = false;
    global.Sevyn.execAsync = async (command) => {
      if (command.startsWith("sevyn open poll"))
        return "0\n" + JSON.stringify({ urls: pollBatches.shift() || [] });
      if (command.startsWith("sevyn open can"))
        return (
          "0\n" +
          JSON.stringify({
            canOpen: command.includes("https") || command.includes("sevyntest"),
          })
        );
      if (command.startsWith("sevyn app launch settings"))
        return settingsOk ? "0\n" : "1\nlaunch refused";
      return "0\n{}";
    };
    check(
      at("Linking canOpenURL real host check"),
      (await RN.Linking.canOpenURL("https://example.com")) === true &&
        (await RN.Linking.canOpenURL("nope://x")) === false,
    );
    const initial = await RN.Linking.getInitialURL();
    check(at("Linking getInitialURL first url"), initial === "sevyntest://initial");
    const urlEvents = [];
    const sub = RN.Linking.addEventListener("url", (e) => urlEvents.push(e.url));
    await sleep(20);
    check(
      at("Linking initial not emitted, buffered event delivered"),
      JSON.stringify(urlEvents) === JSON.stringify(["sevyntest://event1"]),
    );
    check(
      at("Linking getInitialURL non-draining repeat"),
      (await RN.Linking.getInitialURL()) === "sevyntest://initial",
    );
    sub.remove();
    await assert.rejects(() => RN.Linking.openSettings(), /launch refused/);
    passed++;
    settingsOk = true;
    await RN.Linking.openSettings();
    check(at("Linking openSettings resolves on success"), true);
    await assert.rejects(
      () => RN.Linking.sendIntent("android.intent.action.VIEW"),
      /unsupported/i,
    );
    passed++;
  }

  // ---- AppState / Keyboard honest phases
  {
    delete global.Sevyn;
    check(
      at("AppState unknown off-host + unavailable"),
      RN.AppState.currentState === "unknown" && RN.AppState.isAvailable === false,
    );
    global.Sevyn = {
      width: 1000,
      height: 700,
      windowState: "normal",
      keyboardVisible: false,
      keyboardHeight: 0,
    };
    rendererStub.windowSnapshot = {
      maximized: false,
      state: "normal",
      minimized: false,
      fullscreen: false,
      active: true,
      topEdge: false,
    };
    const states = [];
    const sub = RN.AppState.addEventListener("change", (s) => states.push(s));
    global.Sevyn.windowState = "minimized";
    rendererStub.windowSnapshot = {
      ...rendererStub.windowSnapshot,
      state: "minimized",
      minimized: true,
      active: false,
    };
    rendererStub.windowStateListeners.forEach((fn) => fn());
    check(
      at("AppState background via window-state event"),
      states.join() === "background" && RN.AppState.currentState === "background",
    );
    sub.remove();
    global.Sevyn.windowState = "normal";
    rendererStub.windowSnapshot = {
      maximized: false,
      state: "normal",
      minimized: false,
      fullscreen: false,
      active: true,
      topEdge: false,
    };

    const kbEvents = [];
    for (const type of [
      "keyboardWillShow",
      "keyboardDidShow",
      "keyboardWillHide",
      "keyboardDidHide",
      "keyboardDidChangeFrame",
    ])
      RN.Keyboard.addListener(type, (e) =>
        kbEvents.push([type, e.endCoordinates.height]),
      );
    global.Sevyn.keyboardVisible = true;
    global.Sevyn.keyboardHeight = 300;
    await sleep(350);
    check(
      at("Keyboard Did-only show (no fabricated Will)"),
      JSON.stringify(kbEvents) ===
        JSON.stringify([
          ["keyboardDidShow", 300],
          ["keyboardDidChangeFrame", 300],
        ]),
    );
    global.Sevyn.keyboardHeight = 320;
    await sleep(350);
    check(
      at("Keyboard frame change DidChangeFrame only"),
      kbEvents.length === 3 && kbEvents[2][0] === "keyboardDidChangeFrame",
    );
    let blurCalls = 0;
    global.Sevyn.blur = () => {
      blurCalls++;
    };
    RN.Keyboard.dismiss();
    check(
      at("Keyboard.dismiss host request, no local transition"),
      blurCalls === 1 && kbEvents.length === 3 && RN.Keyboard.isVisible() === true,
    );
    global.Sevyn.keyboardVisible = false;
    global.Sevyn.keyboardHeight = 0;
    await sleep(350);
    check(
      at("Keyboard DidHide on host confirm"),
      kbEvents.some(([t]) => t === "keyboardDidHide") &&
        !kbEvents.some(([t]) => t.startsWith("keyboardWill")),
    );
    RN.Keyboard.removeAllListeners();
  }

  // ---- Animated
  {
    check(
      at("Animated.SectionList wired"),
      typeof RN.Animated.SectionList === "function",
    );
    const inst = makeInstance();
    const el = render(inst, () =>
      RN.Animated.Image({
        source: { uri: "/tmp/anim.png" },
        style: { opacity: new RN.Animated.Value(0.5) },
      }),
    );
    check(
      at("Animated.Image wraps SevynImage"),
      el.type === RN.Image && flat(el.props.style).opacity === 0.5,
    );
    inst.dispose();
    const value = new RN.Animated.Value(0);
    let originalCalls = 0;
    const fakeInst = {
      props: {
        onScroll: () => {
          originalCalls++;
        },
      },
    };
    const attached = RN.Animated.attachNativeEvent(fakeInst, "onScroll", [
      { nativeEvent: { contentOffset: { y: value } } },
    ]);
    fakeInst.props.onScroll({ nativeEvent: { contentOffset: { y: 42 } } });
    check(
      at("attachNativeEvent drives value + original"),
      value.__getValue() === 42 && originalCalls === 1,
    );
    attached.detach();
    fakeInst.props.onScroll({ nativeEvent: { contentOffset: { y: 7 } } });
    check(
      at("attachNativeEvent detach restores"),
      value.__getValue() === 42 && originalCalls === 2,
    );
    assert.throws(
      () => RN.Animated.attachNativeEvent(null, "onScroll", [{ nativeEvent: {} }]),
      /unsupported/i,
    );
    passed++;
    const errors = [];
    const origError = console.error;
    console.error = (...args) => errors.push(args.join(" "));
    const v2 = new RN.Animated.Value(0);
    RN.Animated.timing(v2, { toValue: 1, duration: 10, useNativeDriver: true }).start();
    RN.Animated.spring(v2, { toValue: 1, useNativeDriver: true }).start();
    RN.Animated.event([{ nativeEvent: { contentOffset: { y: v2 } } }], {
      useNativeDriver: true,
    });
    console.error = origError;
    check(
      at("useNativeDriver loud-warned, never silent"),
      errors.filter((e) => e.includes("useNativeDriver")).length >= 3,
    );
    await sleep(30);
  }

  // ---- NativeModules / Turbo semantics
  {
    check(
      at("NativeModules unknown undefined (feature detection)"),
      RN.NativeModules.NoSuchModuleXYZ === undefined &&
        !("NoSuchModuleXYZ" in RN.NativeModules),
    );
    check(
      at("NativeModules special real"),
      typeof RN.NativeModules.Networking.sendRequest === "function",
    );
    check(
      at("Turbo get absent null"),
      RN.TurboModuleRegistry.get("SevynMaps") === null &&
        RN.TurboModuleRegistry.get("UnclassifiedXYZ") === null,
    );
    assert.throws(() => RN.TurboModuleRegistry.getEnforcing("SevynMaps"), /host-only/);
    passed++;
    assert.throws(
      () => RN.TurboModuleRegistry.getEnforcing("CPUTimeCxx"),
      /loud-unsupported/,
    );
    passed++;
    assert.throws(
      () => RN.TurboModuleRegistry.getEnforcing("UnclassifiedXYZ"),
      /unclassified/,
    );
    passed++;
    check(
      at("Turbo BlobModule real store"),
      typeof RN.TurboModuleRegistry.getEnforcing("BlobModule").createFromParts ===
        "function",
    );
  }

  // ---- UIManager findSubviewIn + configureNextLayoutAnimation
  {
    const ui = RN.UIManager;
    ui.createView(9101, "View", 1, {
      style: { left: 0, top: 0, width: 200, height: 200 },
    });
    ui.createView(9102, "View", 1, {
      style: { left: 10, top: 10, width: 50, height: 50 },
    });
    ui.createView(9103, "View", 1, {
      style: { left: 10, top: 10, width: 50, height: 50 },
      pointerEvents: "none",
    });
    ui.setChildren(9101, [9102, 9103]);
    let found = null;
    ui.findSubviewIn(9101, [20, 20], (tag, x, y, w, h) => {
      found = [tag, x, y, w, h];
    });
    check(
      at("UIManager.findSubviewIn hit-test skips pointerEvents none"),
      found && found[0] === 9102,
    );
    let missed = "unset";
    ui.findSubviewIn(9101, [500, 500], (tag) => {
      missed = tag;
    });
    check(at("UIManager.findSubviewIn miss null"), missed === null);
    let failErr = null;
    ui.configureNextLayoutAnimation(null, null, (e) => {
      failErr = e;
    });
    check(at("configureNextLayoutAnimation onFail on bad config"), !!failErr);
    let ended = false;
    ui.configureNextLayoutAnimation({ duration: 10 }, () => {
      ended = true;
    });
    await sleep(30);
    check(at("configureNextLayoutAnimation forwards + onEnd"), ended === true);
  }

  // ---- LogBox surface + capture
  {
    RN.LogBox.install();
    console.warn("wave-d logbox capture " + label);
    const logs = RN.LogBox.getLogs();
    check(
      at("LogBox captures console into store"),
      logs.some((l) => String(l.message.content).includes("wave-d logbox capture")),
    );
    const inst = makeInstance();
    const surface = render(inst, () => RN.LogBox.Surface({}));
    check(
      at("LogBox.Surface renders on-screen"),
      surface &&
        surface.type === "View" &&
        surface.props.testID === "sevyn-logbox-surface",
    );
    RN.LogBox.clearAllLogs();
    const empty = render(inst, () => RN.LogBox.Surface({}));
    check(at("LogBox.Surface empty renders null"), empty === null);
    inst.dispose();
    RN.LogBox.uninstall();
  }
  delete global.Sevyn;
  delete global.fetch;
}

async function registrySuite() {
  for (const base of ["./stubs/", "../tokrah/shim/"]) {
    const registry = require(base + "stub-turbo-module-registry.js");
    const NativeModules = require(base + "stub-native-module.js").default;
    check(
      base + "NativeModules unknown undefined",
      NativeModules.NoSuchXYZ === undefined,
    );
    check(
      base + "Turbo get absent null",
      registry.get("SevynMaps") === null && registry.get("UnclassifiedXYZ") === null,
    );
    assert.throws(() => registry.getEnforcing("SevynMaps"), /host-only/);
    passed++;
    assert.throws(() => registry.getEnforcing("CPUTimeCxx"), /loud-unsupported/);
    passed++;
    check(
      base + "Turbo eager specs still resolve",
      !!registry.getEnforcing("KeyboardObserver") &&
        !!registry.getEnforcing("BlobModule"),
    );
  }
}

(async () => {
  const keepalive = setInterval(() => {}, 500);
  await runSuite("app-build", appBuildRN);
  await runSuite("tokrah", tokrahRN);
  await registrySuite();
  clearInterval(keepalive);
  console.log(`\n${passed} Wave D checks passed (both shim copies + registries)`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
