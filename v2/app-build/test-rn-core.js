"use strict";
// Node test: RN core JS/runtime completion (Track 3) in BOTH
// react-native shim copies — Animated, AssetRegistry, DeviceInfo,
// Dimensions, DynamicColorIOS, InteractionManager,
// NativeAppEventEmitter, NativeEventEmitter, NativeModules,
// Networking, PanResponder, PixelRatio, Platform, PlatformColor,
// Touchable, TouchableNativeFeedback, TurboModuleRegistry,
// UIManager, registerCallableModule, useAnimatedColor,
// useAnimatedValue, useAnimatedValueXY, usePressability — plus
// the matching turbo specs and the env transport progress /
// final-URL / stream-body behaviour.
// Run: node v2/app-build/test-rn-core.js
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const vm = require("node:vm");

let currentInstance = null;
const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat() };
  },
  forwardRef(render) {
    const fn = (props) => render(props, props && props.ref);
    fn.__forwardRef = true;
    return fn;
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

// Renderer stub: node 7 at page (101,202) 30x40, node 8 (parent of
// 7 in the fixture objects) at page (100,200) 200x100.
const rendererStub = {
  render() {},
  scrollTo() {},
  setBackPressHandler() {},
  setFocusChangeHandler() {},
  getAccessibilityTree() {
    return [];
  },
  setAccessibilityFocus() {
    return false;
  },
  animateNextLayout(config, onEnd) {
    setTimeout(onEnd, 1);
    return true;
  },
  dispatchCommand(ref, command) {
    const tag = ref && typeof ref === "object" ? ref.yogaId : ref;
    return tag === 7 && (command === "focus" || command === "blur");
  },
  measureInstance(node, cb) {
    const tag = node && typeof node === "object" ? node.yogaId : node;
    if (tag === 7) {
      cb(1, 2, 30, 40, 101, 202);
      return true;
    }
    if (tag === 8) {
      cb(0, 0, 200, 100, 100, 200);
      return true;
    }
    return false;
  },
  findSubviewIn(node, point, cb) {
    cb(7, 101, 202, 30, 40);
    return true;
  },
  paperCalls: [],
  paperCreateView(tag, name) {
    this.paperCalls.push(["create", tag, name]);
    return true;
  },
  paperUpdateView(tag, name) {
    this.paperCalls.push(["update", tag, name]);
    return true;
  },
  paperSetChildren(tag, tags) {
    this.paperCalls.push(["setChildren", tag, tags]);
    return true;
  },
  paperManageChildren(tag) {
    this.paperCalls.push(["manage", tag]);
    return true;
  },
  paperSendAccessibilityEvent(tag, type) {
    this.paperCalls.push(["a11y", tag, type]);
    return true;
  },
  setJSResponder(tag) {
    this.paperCalls.push(["responder", tag]);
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
const stubRegistry = require("./stubs/stub-turbo-module-registry.js");
const tokrahStubRegistry = require("../tokrah/shim/stub-turbo-module-registry.js");
Module._load = originalLoad;

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed++;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Fake XHR transport for Networking: records requests, fires
// upload/download progress, completes with a final URL.
function installFakeXHR() {
  const requests = [];
  class FakeXHR {
    constructor() {
      this.upload = {};
      this._headers = {};
      requests.push(this);
    }
    open(method, url) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(name, value) {
      this._headers[name] = value;
    }
    getAllResponseHeaders() {
      return "content-type: text/plain\r\nx-test: yes\r\nset-cookie: sid=abc; Path=/; HttpOnly\r\nset-cookie: theme=dark; Path=/\r\n";
    }
    getSetCookie() {
      return [
        "sid=abc; Path=/; HttpOnly",
        "theme=dark; Path=/",
        "gone=1; Path=/; Max-Age=0",
      ];
    }
    send(body) {
      this.body = body;
      const self = this;
      setTimeout(() => {
        if (self.upload.onprogress) self.upload.onprogress({ loaded: 5, total: 5 });
        if (self.onprogress) self.onprogress({ loaded: 3, total: 5 });
        self.status = 200;
        self.responseURL = "https://example.com/final";
        self.response = new TextEncoder().encode("hello").buffer;
        if (self.onprogress) self.onprogress({ loaded: 5, total: 5 });
        if (self.onload) self.onload();
      }, 1);
    }
    abort() {
      if (this.onabort) this.onabort();
    }
  }
  global.XMLHttpRequest = FakeXHR;
  return requests;
}

async function runSuite(label, RN) {
  const at = (name) => `${label}: ${name}`;
  global.Sevyn = {
    width: 1000,
    height: 700,
    screenWidth: 1920,
    screenHeight: 1080,
    scale: 2,
    fontScale: 1.25,
    version: "1.2.3",
    log() {},
    exec() {
      return "1\nunknown\n";
    },
  };

  // ---- AssetRegistry
  const assetId = RN.AssetRegistry.registerAsset({
    __packager_asset: true,
    name: "logo",
    type: "png",
    scales: [1, 2],
    hash: "abc",
    width: 10,
    height: 10,
    fileSystemLocation: "/x",
    httpServerLocation: "/assets",
  });
  check(at("AssetRegistry ids are 1-based truthy"), assetId >= 1);
  check(
    at("AssetRegistry getAssetByID round-trips"),
    RN.AssetRegistry.getAssetByID(assetId).name === "logo",
  );
  check(
    at("AssetRegistry getByID alias"),
    RN.AssetRegistry.getByID(assetId).hash === "abc",
  );
  check(
    at("AssetRegistry unknown id undefined"),
    RN.AssetRegistry.getAssetByID(99999) === undefined,
  );

  // ---- DeviceInfo / Dimensions / PixelRatio / Platform
  const constants = RN.DeviceInfo.getConstants();
  check(at("DeviceInfo window dims"), constants.Dimensions.window.width === 1000);
  check(
    at("DeviceInfo screen dims distinct"),
    constants.Dimensions.screen.width === 1920,
  );
  check(
    at("Dimensions window scale/fontScale"),
    RN.Dimensions.get("window").scale === 2 &&
      RN.Dimensions.get("window").fontScale === 1.25,
  );
  assert.throws(() => RN.Dimensions.get("nope"), /No dimension set for key/);
  passed++;
  assert.throws(() => RN.Dimensions.addEventListener("nope", () => {}), /unknown event/);
  passed++;
  let dimEvent = null;
  const dimSub = RN.Dimensions.addEventListener("change", (e) => {
    dimEvent = e;
  });
  RN.Dimensions.set({
    windowPhysicalPixels: { width: 1600, height: 1200, scale: 2, fontScale: 1 },
  });
  // Vendored: the first set initializes without firing change.
  check(at("Dimensions first set does not fire"), dimEvent === null);
  RN.Dimensions.set({
    windowPhysicalPixels: { width: 1600, height: 1200, scale: 2, fontScale: 1 },
  });
  check(
    at("Dimensions.set physical pixels convert"),
    RN.Dimensions.get("window").width === 800,
  );
  check(
    at("Dimensions.set screen defaults to window"),
    RN.Dimensions.get("screen").width === 800,
  );
  check(at("Dimensions change event fired"), dimEvent && dimEvent.window.width === 800);
  dimSub.remove();
  // Host change clears the override.
  global.Sevyn.width = 1001;
  check(
    at("Dimensions override yields to host change"),
    RN.Dimensions.get("window").width === 1001,
  );
  global.Sevyn.width = 1000;
  check(at("PixelRatio get"), RN.PixelRatio.get() === 2);
  check(at("PixelRatio getFontScale"), RN.PixelRatio.getFontScale() === 1.25);
  check(
    at("PixelRatio getPixelSizeForLayoutSize"),
    RN.PixelRatio.getPixelSizeForLayoutSize(10) === 20,
  );
  check(
    at("PixelRatio roundToNearestPixel"),
    RN.PixelRatio.roundToNearestPixel(10.3) === 10.5,
  );
  check(at("Platform OS sevyn"), RN.Platform.OS === "sevyn");
  check(
    at("Platform select sevyn wins"),
    RN.Platform.select({ sevyn: 1, ios: 2, default: 3 }) === 1,
  );
  check(
    at("Platform select native fallback"),
    RN.Platform.select({ native: 4, default: 3 }) === 4,
  );
  check(
    at("Platform select default fallback"),
    RN.Platform.select({ default: 3, android: 5 }) === 3,
  );
  check(
    at("Platform constants shape"),
    RN.Platform.constants.systemName === "SevynOS" &&
      RN.Platform.constants.reactNativeVersion.major === 0 &&
      RN.Platform.constants.forceTouchAvailable === false,
  );
  check(at("Platform isTesting false"), RN.Platform.isTesting === false);
  check(at("Platform Version from host"), RN.Platform.Version === "1.2.3");
  check(
    at("Platform select ios fallback"),
    RN.Platform.select({ ios: 2, android: 5 }) === 2,
  );
  check(
    at("Platform select android last resort"),
    RN.Platform.select({ android: 5 }) === 5,
  );
  check(
    at("Platform isVision/isMacCatalyst false"),
    RN.Platform.isVision === false && RN.Platform.isMacCatalyst === false,
  );

  // ---- DynamicColorIOS / PlatformColor
  check(
    at("DynamicColorIOS marker"),
    RN.DynamicColorIOS({ light: "#fff", dark: "#000" }).dynamic.light === "#fff",
  );
  check(
    at("DynamicColorIOS one-sided marker"),
    RN.DynamicColorIOS({ dark: "#000" }).dynamic.dark === "#000",
  );
  assert.throws(() => RN.DynamicColorIOS({}), /light, dark/);
  passed++;
  check(at("PlatformColor label"), RN.PlatformColor("label").semantic[0] === "label");
  check(
    at("PlatformColor fallback list"),
    RN.PlatformColor("nope", "systemBlue").semantic.length === 2,
  );
  check(
    at("PlatformColor android name"),
    RN.PlatformColor("@android:color/white").semantic[0] === "@android:color/white",
  );
  assert.throws(() => RN.PlatformColor("nope"), /unknown SevynOS system color/);
  passed++;

  // ---- InteractionManager
  const order = [];
  const handle = RN.InteractionManager.createInteractionHandle();
  const taskPromise = RN.InteractionManager.runAfterInteractions(() => {
    order.push("task");
    return 42;
  });
  await sleep(10);
  check(at("InteractionManager waits for handle"), order.length === 0);
  RN.InteractionManager.clearInteractionHandle(handle);
  check(at("InteractionManager resolves task value"), (await taskPromise) === 42);
  let genSteps = 0;
  const genResult = await RN.InteractionManager.runAfterInteractions({
    gen: function* () {
      genSteps++;
      yield;
      genSteps++;
      return "gen-done";
    },
  });
  check(
    at("InteractionManager generator task"),
    genResult === "gen-done" && genSteps === 2,
  );
  const cancellable = RN.InteractionManager.runAfterInteractions(() => {
    order.push("cancelled");
  });
  cancellable.cancel();
  await sleep(10);
  check(at("InteractionManager cancel prevents run"), !order.includes("cancelled"));
  const events = [];
  const startSub = RN.InteractionManager.addListener("interactionStart", () =>
    events.push("start"),
  );
  const completeSub = RN.InteractionManager.addListener("interactionComplete", () =>
    events.push("complete"),
  );
  const h2 = RN.InteractionManager.createInteractionHandle();
  RN.InteractionManager.clearInteractionHandle(h2);
  check(
    at("InteractionManager start/complete events"),
    events.join(",") === "start,complete",
  );
  startSub.remove();
  completeSub.remove();

  // ---- NativeEventEmitter / NativeAppEventEmitter
  const counts = { add: 0, remove: 0 };
  const nativeModule = {
    addListener() {
      counts.add++;
    },
    removeListeners(n) {
      counts.remove += n;
    },
  };
  const emitter = new RN.NativeEventEmitter(nativeModule);
  const received = [];
  const sub = emitter.addListener("coreTestEvent", (v) => received.push(v));
  check(at("NativeEventEmitter forwards addListener"), counts.add === 1);
  RN.NativeAppEventEmitter.emit("coreTestEvent", "hello");
  check(at("NativeAppEventEmitter shares bus"), received.join() === "hello");
  check(
    at("NativeEventEmitter listenerCount"),
    emitter.listenerCount("coreTestEvent") === 1,
  );
  sub.remove();
  sub.remove();
  check(at("NativeEventEmitter remove forwards once"), counts.remove === 1);
  RN.NativeAppEventEmitter.emit("coreTestEvent", "again");
  check(at("NativeEventEmitter removed listener silent"), received.length === 1);
  let onceCount = 0;
  emitter.once("coreOnce", () => onceCount++);
  emitter.emit("coreOnce");
  emitter.emit("coreOnce");
  check(at("NativeEventEmitter once"), onceCount === 1);
  assert.throws(() => new RN.NativeEventEmitter({}), /addListener/);
  passed++;
  const bare = new RN.NativeEventEmitter();
  const bareSub = bare.addListener("coreBare", () => received.push("bare"));
  bare.emit("coreBare");
  check(at("NativeEventEmitter without module works"), received.includes("bare"));
  bareSub.remove();

  // ---- NativeModules / TurboModuleRegistry
  check(
    at("NativeModules DeviceInfo real"),
    RN.NativeModules.DeviceInfo.getConstants().Dimensions.window.width === 1000,
  );
  check(at("NativeModules has real module"), "DeviceInfo" in RN.NativeModules);
  check(at("NativeModules has unknown false"), !("NoSuchModuleXYZ" in RN.NativeModules));
  check(
    at("NativeModules ownKeys lists specials"),
    Object.keys(RN.NativeModules).includes("Networking"),
  );
  // Wave D: unknown NativeModules are undefined (RN feature
  // detection); calling through them throws, never fake success.
  check(
    at("NativeModules unknown undefined"),
    RN.NativeModules.NoSuchModuleXYZ === undefined,
  );
  check(
    at("Turbo get DeviceInfo"),
    RN.TurboModuleRegistry.get("DeviceInfo").getConstants().Dimensions.screen.height ===
      1080,
  );
  check(
    at("Turbo getEnforcing PlatformConstants"),
    RN.TurboModuleRegistry.getEnforcing("PlatformConstants").getConstants().systemName ===
      "SevynOS",
  );
  check(
    at("Turbo get Networking"),
    typeof RN.TurboModuleRegistry.get("Networking").sendRequest === "function",
  );
  check(
    at("Turbo get UIManager"),
    typeof RN.TurboModuleRegistry.get("UIManager").measure === "function",
  );
  check(
    at("Turbo get unclassified null"),
    RN.TurboModuleRegistry.get("TotallyUnclassifiedXYZ") === null,
  );
  assert.throws(
    () => RN.TurboModuleRegistry.getEnforcing("TotallyUnclassifiedXYZ"),
    /unclassified turbo module/,
  );
  passed++;
  check(
    at("Turbo BlobModule real store"),
    typeof RN.TurboModuleRegistry.getEnforcing("BlobModule").createFromParts ===
      "function",
  );
  check(
    at("Turbo optional absent null"),
    RN.TurboModuleRegistry.get("NativeDOMCxx") === null,
  );
  // Wave D throw semantics: get() returns null for an absent
  // module (classified or not); getEnforcing() throws naming the
  // inventory classification. Never a fake maps module.
  check(
    at("Turbo SevynMaps get null off-host"),
    RN.TurboModuleRegistry.get("SevynMaps") === null,
  );
  assert.throws(() => RN.TurboModuleRegistry.getEnforcing("SevynMaps"), /host-only/);
  passed++;
  const idle = RN.TurboModuleRegistry.get("NativeIdleCallbacksCxx");
  const deadline = await new Promise((resolve) => idle.requestIdleCallback(resolve));
  check(
    at("IdleCallbacks deadline shape"),
    typeof deadline.timeRemaining === "function" &&
      deadline.didTimeout === false &&
      deadline.timeRemaining() > 0,
  );
  let idleFired = false;
  const idleId = idle.requestIdleCallback(() => {
    idleFired = true;
  });
  idle.cancelIdleCallback(idleId);
  await sleep(10);
  check(at("IdleCallbacks cancel"), idleFired === false);
  const micro = RN.TurboModuleRegistry.get("NativeMicrotasksCxx");
  let microFired = false;
  micro.queueMicrotask(() => {
    microFired = true;
  });
  await sleep(10);
  check(at("Microtasks queueMicrotask fires"), microFired === true);
  const flags = RN.TurboModuleRegistry.get("NativeReactNativeFeatureFlagsCxx");
  check(
    at("FeatureFlags two flags answer"),
    typeof flags.cxxNativeAnimatedEnabled() === "boolean",
  );

  // ---- Networking over fake XHR
  installFakeXHR();
  const netEvents = [];
  const netSubs = [
    "didSendNetworkData",
    "didReceiveNetworkResponse",
    "didReceiveNetworkData",
    "didReceiveNetworkDataProgress",
    "didCompleteNetworkResponse",
  ].map((name) =>
    RN.Networking.addListener(name, (args) => netEvents.push([name, args])),
  );
  await new Promise((resolve) => {
    RN.Networking.sendRequest(
      "POST",
      undefined,
      "https://example.com/start",
      { "x-a": "1" },
      { string: "payload" },
      "text",
      false,
      0,
      (requestId) => {
        netEvents.push(["created", requestId]);
        const wait = setInterval(() => {
          if (netEvents.some(([n]) => n === "didCompleteNetworkResponse")) {
            clearInterval(wait);
            resolve();
          }
        }, 1);
      },
      true,
    );
  });
  const responseEvent = netEvents.find(([n]) => n === "didReceiveNetworkResponse");
  check(
    at("Networking response final URL"),
    responseEvent && responseEvent[1][3] === "https://example.com/final",
  );
  check(
    at("Networking response status/headers"),
    responseEvent[1][1] === 200 && responseEvent[1][2]["x-test"] === "yes",
  );
  const dataEvent = netEvents.find(([n]) => n === "didReceiveNetworkData");
  check(at("Networking data text"), dataEvent && dataEvent[1][1] === "hello");
  check(
    at("Networking upload progress"),
    netEvents.some(([n]) => n === "didSendNetworkData"),
  );
  check(
    at("Networking download progress"),
    netEvents.some(([n]) => n === "didReceiveNetworkDataProgress"),
  );
  netSubs.forEach((s) => s.remove());
  check(at("Networking cookie jar stored"), RN.Networking._cookieJar.size() === 2);
  const cookieRequests = installFakeXHR();
  await new Promise((resolve) => {
    RN.Networking.sendRequest(
      "GET",
      undefined,
      "https://example.com/next",
      {},
      null,
      "text",
      false,
      0,
      () => {
        const wait = setInterval(() => {
          if (cookieRequests[0] && cookieRequests[0].status === 200) {
            clearInterval(wait);
            resolve();
          }
        }, 1);
      },
      true,
    );
  });
  check(
    at("Networking sends stored cookies"),
    /sid=abc/.test(cookieRequests[0]._headers.Cookie || "") &&
      /theme=dark/.test(cookieRequests[0]._headers.Cookie || ""),
  );
  let cookiesCleared = null;
  RN.Networking.clearCookies((result) => {
    cookiesCleared = result;
  });
  check(
    at("Networking clearCookies truthful"),
    cookiesCleared === true && RN.Networking._cookieJar.size() === 0,
  );

  // ---- Animated
  const A = RN.Animated;
  const v = new A.Value(0);
  const seen = [];
  const listenerId = v.addListener(({ value }) => seen.push(value));
  check(at("Animated hasListeners"), v.hasListeners() === true);
  v.setValue(5);
  check(at("Animated listener fires"), seen.join() === "5");
  v.removeListener(listenerId);
  v.setValue(6);
  check(at("Animated listener removed"), seen.length === 1 && v.hasListeners() === false);
  const sum = A.add(v, 4);
  const product = A.multiply(v, 2);
  const mod = A.modulo(v, 4);
  check(
    at("Animated add/multiply/modulo"),
    sum.__getValue() === 10 && product.__getValue() === 12 && mod.__getValue() === 2,
  );
  const clamped = A.diffClamp(v, 0, 10);
  v.setValue(20);
  check(at("Animated diffClamp clamps"), clamped.__getValue() === 10);
  v.setValue(15);
  check(at("Animated diffClamp tracks delta"), clamped.__getValue() === 5);
  clamped.__detach();
  v.setValue(100);
  check(at("Animated __detach stops updates"), clamped.__getValue() === 5);
  assert.throws(
    () => v.interpolate({ inputRange: [0, 0], outputRange: [0, 1] }),
    /strictly increasing/,
  );
  passed++;
  const colorInterp = new A.Value(0.5).interpolate({
    inputRange: [0, 1],
    outputRange: ["rgba(0,0,0,0)", "rgba(255,255,255,1)"],
  });
  check(
    at("Animated color interpolation"),
    String(colorInterp.__getValue()).includes("127.5"),
  );
  const xy = new A.ValueXY({ x: 1, y: 2 });
  const xySeen = [];
  const xyId = xy.addListener((value) => xySeen.push(value));
  xy.setValue({ x: 3, y: 4 });
  check(at("ValueXY listener"), xySeen.length >= 1 && xySeen[xySeen.length - 1].x === 3);
  xy.removeAllListeners();
  const derived = A.add(xy.x, 1);
  xy.setValue({ x: 10, y: 10 });
  check(at("ValueXY removeAllListeners keeps derived"), derived.__getValue() === 11);
  void xyId;
  const animatedColor = new A.Color("#ff0000");
  check(at("Animated.Color hex"), animatedColor.__getValue() === "rgba(255,0,0,1)");
  animatedColor.setValue({ r: 0, g: 255, b: 0, a: 0.5 });
  check(
    at("Animated.Color setValue object"),
    animatedColor.__getValue() === "rgba(0,255,0,0.5)",
  );
  // forkEvent
  const forkValue = new A.Value(0);
  const handler = A.event([{ nativeEvent: { x: forkValue } }]);
  const forked = [];
  const forkListener = (e) => forked.push(e.nativeEvent.x);
  A.forkEvent(handler, forkListener);
  handler({ nativeEvent: { x: 7 } });
  check(at("Animated forkEvent"), forkValue.__getValue() === 7 && forked.join() === "7");
  A.unforkEvent(handler, forkListener);
  handler({ nativeEvent: { x: 8 } });
  check(at("Animated unforkEvent"), forked.length === 1 && forkValue.__getValue() === 8);
  // ValueXY event mapping
  const xyEvent = new A.ValueXY({ x: 0, y: 0 });
  A.event([{ nativeEvent: { translation: xyEvent } }])({
    nativeEvent: { translation: { x: 9, y: 11 } },
  });
  check(
    at("Animated.event ValueXY"),
    xyEvent.__getValue().x === 9 && xyEvent.__getValue().y === 11,
  );
  // timing ValueXY + tracking
  const xyAnim = new A.ValueXY({ x: 0, y: 0 });
  await new Promise((resolve) =>
    A.timing(xyAnim, { toValue: { x: 10, y: 20 }, duration: 30 }).start(resolve),
  );
  check(
    at("Animated timing ValueXY"),
    xyAnim.__getValue().x === 10 && xyAnim.__getValue().y === 20,
  );
  const trackTarget = new A.Value(50);
  const follower = new A.Value(0);
  const tracking = A.timing(follower, { toValue: trackTarget, duration: 60 });
  const trackingDone = new Promise((resolve) => tracking.start(resolve));
  await sleep(20);
  trackTarget.setValue(100);
  await trackingDone;
  check(at("Animated timing tracks toValue node"), follower.__getValue() === 100);
  // spring bounciness + decay velocity units
  const springValue = new A.Value(0);
  await new Promise((resolve) =>
    A.spring(springValue, { toValue: 10, bounciness: 8, speed: 12 }).start(resolve),
  );
  check(
    at("Animated spring bounciness settles"),
    Math.abs(springValue.__getValue() - 10) < 0.01,
  );
  const decayValue = new A.Value(0);
  await new Promise((resolve) =>
    A.decay(decayValue, { velocity: 1, deceleration: 0.997 }).start(resolve),
  );
  // Vendored: distance = velocity/(1-deceleration) = 333.3 max,
  // stops when velocity < 0.1 (distance ~300).
  check(
    at("Animated decay vendored distance"),
    decayValue.__getValue() > 250 && decayValue.__getValue() < 340,
  );
  // parallel stopTogether:false
  const p1 = new A.Value(0);
  const p2 = new A.Value(0);
  const slow = A.timing(p2, { toValue: 10, duration: 80 });
  const parallelResult = await new Promise((resolve) => {
    A.parallel([A.timing(p1, { toValue: 10, duration: 10 }), slow], {
      stopTogether: false,
    }).start(resolve);
    setTimeout(() => slow.stop(), 30);
  });
  check(
    at("Animated parallel stopTogether false finishes"),
    parallelResult.finished === false && p1.__getValue() === 10,
  );
  // loop resetBeforeIteration
  const loopValue = new A.Value(0);
  await new Promise((resolve) =>
    A.loop(A.timing(loopValue, { toValue: 10, duration: 15 }), {
      iterations: 2,
    }).start(resolve),
  );
  check(at("Animated loop iterations"), loopValue.__getValue() === 10);

  // ---- Hooks
  const hookInst = makeInstance();
  const hookValue1 = render(hookInst, () => RN.useAnimatedValue(3));
  const hookValue2 = render(hookInst, () => RN.useAnimatedValue(99));
  check(
    at("useAnimatedValue stable"),
    hookValue1 === hookValue2 && hookValue1.__getValue() === 3,
  );
  hookInst.dispose();
  const xyInst = makeInstance();
  const hookXY = render(xyInst, () => RN.useAnimatedValueXY({ x: 1, y: 2 }));
  check(at("useAnimatedValueXY"), hookXY.__getValue().y === 2);
  xyInst.dispose();
  const colorInst = makeInstance();
  const hookColor = render(colorInst, () => RN.useAnimatedColor("rgb(1,2,3)"));
  check(at("useAnimatedColor"), hookColor.__getValue() === "rgba(1,2,3,1)");
  colorInst.dispose();

  // ---- usePressability
  const pressCalls = [];
  const pressInst = makeInstance();
  const handlers = render(pressInst, () =>
    RN.usePressability({
      onPressIn: () => pressCalls.push("in"),
      onPressOut: () => pressCalls.push("out"),
      onPress: () => pressCalls.push("press"),
      onLongPress: () => pressCalls.push("long"),
      delayLongPress: 30,
    }),
  );
  check(
    at("usePressability handlers shape"),
    typeof handlers.onResponderGrant === "function" &&
      typeof handlers.onStartShouldSetResponder === "function",
  );
  handlers.onResponderGrant({ nativeEvent: {} });
  handlers.onResponderRelease({ nativeEvent: {} });
  check(at("usePressability press sequence"), pressCalls.join(",") === "in,out,press");
  pressCalls.length = 0;
  handlers.onResponderGrant({ nativeEvent: {} });
  await sleep(50);
  handlers.onResponderRelease({ nativeEvent: {} });
  check(at("usePressability long press"), pressCalls.includes("long"));
  pressCalls.length = 0;
  handlers.onResponderGrant({ nativeEvent: {} });
  handlers.onResponderTerminate({ nativeEvent: {} });
  check(at("usePressability terminate no press"), pressCalls.join(",") === "in,out");
  check(
    at("usePressability termination request"),
    handlers.onResponderTerminationRequest() === true,
  );
  pressInst.dispose();
  const nullInst = makeInstance();
  check(
    at("usePressability null config"),
    render(nullInst, () => RN.usePressability(null)) === null,
  );
  nullInst.dispose();

  // ---- PanResponder multi-touch + termination
  const panCalls = [];
  const pan = RN.PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onPanResponderGrant: (e, g) => panCalls.push(["grant", g.numberActiveTouches]),
    onPanResponderMove: (e, g) =>
      panCalls.push(["move", g.dx, g.dy, g.numberActiveTouches]),
    onPanResponderRelease: (e, g) => panCalls.push(["release", g.vx]),
    onPanResponderTerminationRequest: () => false,
    onPanResponderTerminate: () => panCalls.push(["terminate"]),
    onPanResponderStart: () => panCalls.push(["start"]),
    onPanResponderEnd: () => panCalls.push(["end"]),
  });
  const touchEvent = (touches, timestamp) => ({
    nativeEvent: {
      pageX: touches[0].pageX,
      pageY: touches[0].pageY,
      touches,
      timestamp,
    },
  });
  pan.panHandlers.onResponderGrant(
    touchEvent(
      [
        { pageX: 100, pageY: 100 },
        { pageX: 200, pageY: 100 },
      ],
      1000,
    ),
  );
  pan.panHandlers.onResponderMove(
    touchEvent(
      [
        { pageX: 120, pageY: 110 },
        { pageX: 220, pageY: 110 },
      ],
      1100,
    ),
  );
  const moveCall = panCalls.find(([n]) => n === "move");
  check(at("PanResponder centroid dx/dy"), moveCall[1] === 20 && moveCall[2] === 10);
  check(at("PanResponder numberActiveTouches"), moveCall[3] === 2);
  check(
    at("PanResponder termination request honoured"),
    pan.panHandlers.onResponderTerminationRequest(
      touchEvent([{ pageX: 0, pageY: 0 }], 1200),
    ) === false,
  );
  pan.panHandlers.onResponderStart(touchEvent([{ pageX: 170, pageY: 110 }], 1150));
  pan.panHandlers.onResponderRelease(touchEvent([{ pageX: 190, pageY: 110 }], 1200));
  check(
    at("PanResponder start/release"),
    panCalls.some(([n]) => n === "start") && panCalls.some(([n]) => n === "release"),
  );
  check(at("PanResponder vx px/ms"), Math.abs(pan.gestureState.vx - 0.2) < 0.05);

  // ---- Touchable / TouchableNativeFeedback
  check(
    at("Touchable Mixin + constants"),
    typeof RN.Touchable.Mixin.touchableGetInitialState === "function" &&
      RN.Touchable.LONG_PRESS_DELAY_MS === 500,
  );
  check(
    at("TNF Ripple shape"),
    RN.TouchableNativeFeedback.Ripple("#f00", true, 40).type === "RippleAndroid",
  );
  check(
    at("TNF canUseNativeForeground"),
    RN.TouchableNativeFeedback.canUseNativeForeground() === true,
  );
  const tnfInst = makeInstance();
  let tnfPressed = 0;
  const tnfTree = render(tnfInst, () =>
    RN.TouchableNativeFeedback({
      background: RN.TouchableNativeFeedback.Ripple("rgba(255,0,0,0.3)", false),
      onPress: () => tnfPressed++,
      children: "label",
    }),
  );
  check(at("TNF renders Pressable"), tnfTree.type === "Pressable");
  tnfTree.props.onPressIn({ nativeEvent: { locationX: 10, locationY: 12 } });
  const tnfTree2 = render(tnfInst, () =>
    RN.TouchableNativeFeedback({
      background: RN.TouchableNativeFeedback.Ripple("rgba(255,0,0,0.3)", false),
      onPress: () => tnfPressed++,
      children: "label",
    }),
  );
  const rippleChild = tnfTree2.children
    .flat()
    .find((c) => c && c.props && c.props.key === "ripple");
  check(
    at("TNF ripple overlay at press point"),
    !!rippleChild && rippleChild.props.style.backgroundColor === "rgba(255,0,0,0.3)",
  );
  tnfTree2.props.onPress();
  check(at("TNF onPress fires"), tnfPressed === 1);
  tnfInst.dispose();

  // ---- UIManager
  const parent = { yogaId: 8 };
  const child = { yogaId: 7, parent };
  let measured = null;
  RN.UIManager.measure(child, (x, y, w, h, pageX, pageY) => {
    measured = [x, y, w, h, pageX, pageY];
  });
  check(at("UIManager measure"), measured.join() === "1,2,30,40,101,202");
  let inWindow = null;
  RN.UIManager.measureInWindow(child, (x, y, w, h) => {
    inWindow = [x, y, w, h];
  });
  check(at("UIManager measureInWindow"), inWindow.join() === "101,202,30,40");
  let layout = null;
  RN.UIManager.measureLayout(child, parent, null, (x, y, w, h) => {
    layout = [x, y, w, h];
  });
  check(at("UIManager measureLayout relative"), layout.join() === "1,2,30,40");
  let relative = null;
  RN.UIManager.measureLayoutRelativeToParent(child, null, (x, y, w, h) => {
    relative = [x, y, w, h];
  });
  check(at("UIManager measureLayoutRelativeToParent"), relative.join() === "1,2,30,40");
  let descendant = null;
  RN.UIManager.viewIsDescendantOf(child, parent, (v) => {
    descendant = v;
  });
  check(at("UIManager viewIsDescendantOf"), descendant === true);
  let subview = null;
  RN.UIManager.findSubviewIn(parent, [5, 5], (tag) => {
    subview = tag;
  });
  check(at("UIManager findSubviewIn"), subview === 7);
  check(
    at("UIManager hasViewManagerConfig"),
    RN.UIManager.hasViewManagerConfig("View") === true,
  );
  check(
    at("UIManager getViewManagerConfig unknown"),
    RN.UIManager.getViewManagerConfig("NopeViewXYZ") === undefined,
  );
  RN.UIManager.setLayoutAnimationEnabledExperimental(false);
  RN.UIManager.setLayoutAnimationEnabledExperimental(true);
  check(at("UIManager setLayoutAnimationEnabledExperimental"), true);
  const baseTag = label === "app-build" ? 9001 : 9101;
  RN.UIManager.createView(baseTag, "RCTView", 1, {
    style: { width: 100, height: 80, left: 0, top: 0 },
  });
  RN.UIManager.createView(baseTag + 1, "RCTView", 1, {
    style: { width: 30, height: 40, left: 1, top: 2 },
  });
  RN.UIManager.createView(baseTag + 2, "RCTText", 1, {
    text: "hi",
    style: { width: 20, height: 10 },
  });
  RN.UIManager.setChildren(baseTag, [baseTag + 1, baseTag + 2]);
  check(
    at("UIManager paper setChildren tree"),
    RN.UIManager._paperViews.get(baseTag).children.length === 2 &&
      RN.UIManager._paperViews.get(baseTag + 1).parent._nativeTag === baseTag,
  );
  RN.UIManager.updateView(baseTag + 1, "RCTView", {
    style: { width: 31, height: 40, left: 1, top: 2 },
  });
  check(
    at("UIManager paper updateView props"),
    RN.UIManager._paperViews.get(baseTag + 1).props.style.width === 31,
  );
  RN.UIManager.manageChildren(baseTag, [0], [1], [], [], []);
  check(
    at("UIManager paper manageChildren move"),
    RN.UIManager._paperViews.get(baseTag).children[1]._nativeTag === baseTag + 1,
  );
  RN.UIManager.manageChildren(baseTag, [], [], [], [], [0]);
  check(
    at("UIManager paper manageChildren remove frees"),
    !RN.UIManager._paperViews.has(baseTag + 2),
  );
  let paperMeasured = null;
  RN.UIManager.measure(baseTag + 1, (x, y, w, h, px, py) => {
    paperMeasured = [x, y, w, h, px, py];
  });
  check(at("UIManager paper measure"), paperMeasured.join() === "1,2,31,40,1,2");
  let paperDesc = null;
  RN.UIManager.viewIsDescendantOf(baseTag + 1, baseTag, (v) => {
    paperDesc = v;
  });
  check(at("UIManager paper descendant"), paperDesc === true);
  RN.UIManager.sendAccessibilityEvent(baseTag + 1, 8);
  check(
    at("UIManager sendAccessibilityEvent sink"),
    RN.UIManager._accessibilityEvents.some(
      (e) => e.tag === baseTag + 1 && e.eventType === 8,
    ),
  );
  check(at("UIManager lazilyLoadView hosted"), !!RN.UIManager.lazilyLoadView("View"));
  assert.throws(() => RN.UIManager.lazilyLoadView("NopeViewXYZ"), /no such view manager/);
  passed++;
  check(
    at("UIManager getConstants view managers"),
    RN.UIManager.getConstants().ViewManagerNames.includes("View"),
  );
  RN.UIManager.setJSResponder(7, true);
  RN.UIManager.clearJSResponder();
  check(at("UIManager JS responder set/clear"), true);

  // ---- registerCallableModule
  let factoryCalls = 0;
  RN.registerCallableModule("CoreTestModule" + label, () => {
    factoryCalls++;
    return { hello: () => "world" };
  });
  check(at("registerCallableModule registered"), factoryCalls === 0);
}

async function envSuite(label, file) {
  const at = (name) => `${label}: ${name}`;
  // CLI staged transport mock with redirect final URL + chunks.
  const staged = new Map();
  const responseBody = new Uint8Array(60000).fill(65);
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    Sevyn: {
      exec() {
        return "1\nunknown\n";
      },
      log() {},
      execAsync(cmd) {
        const parts = cmd.split(" ");
        // sevyn net stage-append <id> <b64>
        if (parts[2] === "stage-append") {
          const id = parts[3];
          const bytes = Buffer.from(parts[4], "base64");
          staged.set(id, Buffer.concat([staged.get(id) || Buffer.alloc(0), bytes]));
          return Promise.resolve("0\nok\n");
        }
        if (parts[2] === "stage-read") {
          const id = parts[3];
          const off = Number(parts[4]);
          const len = Number(parts[5]);
          const all = staged.get(id) || Buffer.alloc(0);
          const chunk = all.subarray(off, off + len);
          return Promise.resolve(
            "0\nbytes=" + all.length + "\n" + chunk.toString("base64") + "\n",
          );
        }
        if (parts[2] === "stage-clear") {
          staged.delete(parts[3]);
          return Promise.resolve("0\nok\n");
        }
        if (parts[2] === "fetch") {
          const outIndex = parts.indexOf("--out-stage");
          const respId = parts[outIndex + 1];
          staged.set(respId, Buffer.from(responseBody));
          return Promise.resolve(
            '0\n200\n{"content-type":"text/plain"}\nbytes=' +
              responseBody.length +
              " path=/tmp/x url=https%3A%2F%2Fexample.com%2Ffinal%3Fa%3D1 redirected=1\n",
          );
        }
        return Promise.resolve("1\nunknown\n");
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(file, "utf8"), sandbox, { filename: file });
  const response = await sandbox.fetch("https://example.com/start", {
    method: "POST",
    body: new Uint8Array(60000).fill(66),
  });
  check(at("env fetch final URL"), response.url === "https://example.com/final?a=1");
  check(at("env fetch redirected"), response.redirected === true);
  check(
    at("env Response.body stream present"),
    !!response.body && typeof response.body.getReader === "function",
  );
  const reader = response.body.getReader();
  let streamed = 0;
  let chunks = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    streamed += value.length;
    chunks++;
  }
  check(at("env Response.body streams chunks"), streamed === 60000 && chunks > 1);
  check(at("env bodyUsed after stream read"), response.bodyUsed === true);
  // XHR progress + responseURL
  const progress = [];
  const uploadProgress = [];
  await new Promise((resolve, reject) => {
    const xhr = new sandbox.XMLHttpRequest();
    xhr.open("POST", "https://example.com/start");
    xhr.onprogress = (e) => progress.push([e.loaded, e.total]);
    xhr.upload.onprogress = (e) => uploadProgress.push([e.loaded, e.total]);
    xhr.onload = () => {
      try {
        check(
          at("env XHR responseURL final"),
          xhr.responseURL === "https://example.com/final?a=1",
        );
        resolve();
      } catch (e) {
        reject(e);
      }
    };
    xhr.onerror = reject;
    xhr.send(new Uint8Array(60000).fill(67));
  });
  check(
    at("env XHR download progress chunks"),
    progress.length > 1 && progress[progress.length - 1][0] === 60000,
  );
  check(
    at("env XHR upload progress chunks"),
    uploadProgress.length > 1 && uploadProgress[uploadProgress.length - 1][0] === 60000,
  );
  // Stream request body
  const streamResponse = await sandbox.fetch("https://example.com/start", {
    method: "POST",
    body: new sandbox.ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("streamed-body"));
        controller.close();
      },
    }),
  });
  check(at("env fetch stream request body"), streamResponse.status === 200);
  // Blob.stream via installed ReadableStream
  const blob = new sandbox.Blob(["hello"]);
  const blobReader = blob.stream().getReader();
  const first = await blobReader.read();
  check(at("env Blob.stream"), !first.done && first.value.length === 5);
}

// ---- Track 3 turbo partials conformance: feature flags, idle,
// microtasks, NativeDOM/SevynMaps validators, both rn-core copies.
async function track3Suite() {
  const vendor = path.join(__dirname, "..", "rn", "vendor", "react-native-0.88");
  // Vendored flag defaults, parsed from the generated JS getters.
  const flagsSrc = fs.readFileSync(
    path.join(vendor, "src/private/featureflags/ReactNativeFeatureFlags.js"),
    "utf8",
  );
  const vendoredDefaults = {};
  for (const m of flagsSrc.matchAll(
    /createNativeFlagGetter\('(\w+)', (true|false|[\d.]+)\)/g,
  ))
    vendoredDefaults[m[1]] =
      m[2] === "true" ? true : m[2] === "false" ? false : Number(m[2]);
  const specSrc = fs.readFileSync(
    path.join(vendor, "src/private/featureflags/specs/NativeReactNativeFeatureFlags.js"),
    "utf8",
  );
  const specFlags = [...specSrc.matchAll(/readonly (\w+)\?: \(\) => (boolean|number);/g)];
  // Host C++ getter list must cover every spec flag except the one
  // with no native implementation by design.
  const fabricSrc = fs.readFileSync(
    path.join(__dirname, "..", "rn", "host", "fabric", "sevyn-fabric.cc"),
    "utf8",
  );
  const cppFlags = new Set(
    [...fabricSrc.matchAll(/set(?:Bool|Double)Flag\("(\w+)"/g)].map((m) => m[1]),
  );
  check(
    "track3: host C++ exposes 87 flag getters",
    cppFlags.size === 87 &&
      specFlags.every(
        ([, name]) =>
          cppFlags.has(name) || name === "commonTestFlagWithoutNativeImplementation",
      ),
  );
  // Vendored NativeDOM Spec method list vs rn-core validator list.
  const domSrc = fs.readFileSync(
    path.join(vendor, "src/private/webapis/dom/nodes/specs/NativeDOM.js"),
    "utf8",
  );
  const domSpec = domSrc.slice(
    domSrc.indexOf("export interface Spec"),
    domSrc.indexOf("export interface RefinedSpec"),
  );
  const domRequired = [...domSpec.matchAll(/readonly (\w+):/g)].map((m) => m[1]);
  const domOptional = [...domSpec.matchAll(/readonly (\w+)\?:/g)].map((m) => m[1]);

  for (const rel of ["stubs/rn-core.js", "../tokrah/shim/rn-core.js"]) {
    const core = require(path.join(__dirname, rel));
    const label = "track3 " + rel + ": ";
    check(
      label + "flag defaults table == vendored (88)",
      Object.keys(core.FEATURE_FLAG_DEFAULTS).length === 88 &&
        Object.entries(vendoredDefaults).every(
          ([k, v]) => core.FEATURE_FLAG_DEFAULTS[k] === v,
        ),
    );
    const flags = core.featureFlagsModule(null);
    check(
      label + "all 88 flag getters answer vendored defaults off-host",
      specFlags.every(([, name, type]) => {
        const expected =
          name === "cxxNativeAnimatedEnabled" || name === "useSharedAnimatedBackend"
            ? false
            : vendoredDefaults[name];
        return typeof flags[name]() === type && flags[name]() === expected;
      }),
    );
    let liveAnimated = true;
    const hostFlags = core.featureFlagsModule({
      cxxNativeAnimatedEnabled: () => liveAnimated,
      enableFabricLogs: () => true,
      preparedTextCacheSize: () => "not-a-number",
    });
    liveAnimated = false;
    check(
      label + "host flag values win live, wrong type falls back",
      hostFlags.cxxNativeAnimatedEnabled() === false &&
        hostFlags.enableFabricLogs() === true &&
        hostFlags.preparedTextCacheSize() === 200 &&
        hostFlags.useSharedAnimatedBackend() === false,
    );
    check(
      label + "DOM validator list == vendored Spec",
      JSON.stringify([...core.NATIVE_DOM_METHODS].sort()) ===
        JSON.stringify([...domRequired].sort()) &&
        domOptional.sort().join() === "getElementById,linkRootNode",
    );
    const fullDom = {};
    for (const m of core.NATIVE_DOM_METHODS) fullDom[m] = () => null;
    check(
      label + "DOM validator full/half/optional shapes",
      core.validateNativeDOMModule(fullDom) === fullDom &&
        core.validateNativeDOMModule({ getParentNode: () => null }) === null &&
        core.validateNativeDOMModule({ ...fullDom, getElementById: 7 }) === null &&
        core.validateNativeDOMModule(null) === null,
    );
    const fullMaps = {};
    for (const m of core.SEVYN_MAPS_METHODS) fullMaps[m] = () => true;
    check(
      label + "Maps validator full/half shapes",
      core.validateSevynMapsModule(fullMaps) === fullMaps &&
        core.validateSevynMapsModule({ setCamera: () => true }) === null,
    );
    // Microtask ordering: before timers, FIFO, nested in same drain.
    const micro = core.microtasksModule();
    const order = [];
    setTimeout(() => order.push("timer"), 0);
    micro.queueMicrotask(() => {
      order.push("micro1");
      micro.queueMicrotask(() => order.push("micro3"));
    });
    micro.queueMicrotask(() => order.push("micro2"));
    order.push("sync");
    await sleep(20);
    check(
      label + "microtasks FIFO before timers, nested same drain",
      JSON.stringify(order) ===
        JSON.stringify(["sync", "micro1", "micro2", "micro3", "timer"]),
    );
    // Idle semantics: FIFO, cancel, timeout 0 never times out,
    // elapsed timeout didTimeout + timeRemaining 0.
    const idle = core.idleCallbacksModule();
    const idleOrder = [];
    idle.requestIdleCallback(() => idleOrder.push("a"));
    const cancelled = idle.requestIdleCallback(() => idleOrder.push("b"));
    idle.requestIdleCallback(
      (d) => {
        idleOrder.push("c");
        check(
          label + "idle timeout 0 didTimeout false, budget > 0",
          d.didTimeout === false && d.timeRemaining() > 0 && d.timeRemaining() <= 50,
        );
      },
      { timeout: 0 },
    );
    idle.cancelIdleCallback(cancelled);
    idle.cancelIdleCallback(999999);
    await sleep(20);
    check(
      label + "idle FIFO + cancel + unknown cancel no-op",
      JSON.stringify(idleOrder) === JSON.stringify(["a", "c"]),
    );
    const timedOut = await new Promise((resolve) => {
      // Block the macrotask queue past the 1ms timeout so execution
      // starts after it elapsed (vendored C++ didTimeout rule).
      idle.requestIdleCallback(resolve, { timeout: 1 });
      const until = Date.now() + 15;
      while (Date.now() < until) {}
    });
    check(
      label + "idle elapsed timeout didTimeout, timeRemaining 0",
      timedOut.didTimeout === true && timedOut.timeRemaining() === 0,
    );
    assert.throws(() => idle.requestIdleCallback(null), TypeError);
    assert.throws(() => micro.queueMicrotask(null), TypeError);
    passed += 2;
  }
}

async function main() {
  await track3Suite();
  await runSuite("app-build", appBuildRN);
  await runSuite("tokrah", tokrahRN);
  // Stub turbo registry (Metro surface) both copies.
  for (const [label, registry] of [
    ["stub-registry", stubRegistry],
    ["tokrah-stub-registry", tokrahStubRegistry],
  ]) {
    check(
      label + ": DeviceInfo constants",
      registry.getEnforcing("DeviceInfo").getConstants().Dimensions.window.width > 0,
    );
    check(
      label + ": PlatformConstants",
      registry.getEnforcing("PlatformConstants").getConstants().systemName === "SevynOS",
    );
    check(
      label + ": Networking spec shape",
      typeof registry.getEnforcing("Networking").sendRequest === "function" &&
        typeof registry.getEnforcing("Networking").addListener === "function",
    );
    check(
      label + ": UIManager spec shape",
      typeof registry.getEnforcing("UIManager").measure === "function",
    );
    check(
      label + ": NativeDOMCxx optional null off-host",
      registry.get("NativeDOMCxx") === null,
    );
    check(
      label + ": feature flags",
      typeof registry
        .get("NativeReactNativeFeatureFlagsCxx")
        .cxxNativeAnimatedEnabled() === "boolean",
    );
  }
  await envSuite("env app-build", path.join(__dirname, "env.js"));
  await envSuite("env tokrah", path.join(__dirname, "..", "tokrah", "shim", "env.js"));
  console.log(`\n${passed} passed — RN core Track 3, both shim copies`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
