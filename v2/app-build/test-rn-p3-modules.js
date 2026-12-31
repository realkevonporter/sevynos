"use strict";
// Node test: RN P3 modules in BOTH react-native shim copies —
// v2/app-build/react-native.js and v2/tokrah/shim/react-native.js
// run the same suite (semantic parity), against a fake Sevyn host
// and off-host. Covers AccessibilityInfo, LayoutAnimation,
// Vibration, ToastAndroid, PermissionsAndroid, BackHandler,
// I18nManager, codegen descriptors, Animated, PanResponder,
// Clipboard, and the real-or-loud components.
// Run: node v2/app-build/test-rn-p3-modules.js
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

// Renderer stub recording P3 wiring.
function makeRendererStub() {
  return {
    render() {},
    scrollTo() {},
    backHandler: null,
    setBackPressHandler(fn) {
      this.backHandler = fn;
    },
    setFocusChangeHandler() {},
    a11yFocusTag: null,
    a11yActivated: [],
    getAccessibilityTree() {
      const node = (tag, role, label, extra) =>
        Object.assign(
          { tag, role, label, focusable: true, children: [], state: {} },
          extra || {},
          { focused: this.a11yFocusTag === tag },
        );
      return [
        node(7, "button", "Go"),
        node(8, "switch", "Wi-Fi", { state: { checked: true } }),
        node(9, "button", "Delete", { state: { disabled: true } }),
      ];
    },
    setAccessibilityFocus(tag) {
      if (![7, 8, 9].includes(tag)) return false;
      this.a11yFocusTag = tag;
      return true;
    },
    getAccessibilityFocus() {
      return this.getAccessibilityTree().find((n) => n.tag === this.a11yFocusTag) || null;
    },
    moveAccessibilityFocus(dir) {
      const tags = [7, 8, 9];
      let i = tags.indexOf(this.a11yFocusTag);
      if (i < 0) i = dir < 0 ? 0 : -1;
      const next = tags[(i + dir + tags.length) % tags.length];
      this.setAccessibilityFocus(next);
      return this.getAccessibilityFocus();
    },
    activateAccessibilityFocus() {
      if (this.a11yFocusTag == null || this.a11yFocusTag === 9) return false;
      this.a11yActivated.push(this.a11yFocusTag);
      return true;
    },
    animateNextLayout(config, onEnd) {
      this.lastLayoutConfig = config;
      setTimeout(onEnd, 5);
      return true;
    },
    dispatchCommand(ref, command) {
      return !!(ref && ref.yogaId === 7 && command === "focus");
    },
    measureInstance(node, cb) {
      if (!node || node.yogaId !== 7) return false;
      cb(1, 2, 30, 40, 101, 202);
      return true;
    },
  };
}
const rendererStub = makeRendererStub();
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

async function runSuite(label, RN) {
  const at = (name) => `${label}: ${name}`;

  // ---- Host fixture
  const statusCalls = [];
  const speakCalls = [];
  const notifyCalls = [];
  const rumbleCalls = [];
  let clipboard = "host-clip";
  let closed = false;
  const settings = {
    accessibilityScreenReader: "1",
    accessibilityHighContrast: "0",
    language: "ar",
  };
  global.Sevyn = {
    width: 1000,
    height: 700,
    keyboardVisible: false,
    keyboardHeight: 0,
    hasPermission: (name) =>
      name === "camera" || name === "gamepad" || name === "notifications",
    exec(cmd) {
      const key = cmd.replace("sevyn settings get ", "");
      return settings[key] !== undefined
        ? `0\n${key}=${settings[key]}\n`
        : "1\nunknown\n";
    },
    setStatus(key, value) {
      statusCalls.push([key, value]);
      return true;
    },
    notify(payload) {
      notifyCalls.push(payload);
      return true;
    },
    gamepadRumble(index, strong, weak, ms) {
      rumbleCalls.push([index, strong, weak, ms]);
      return { ok: true };
    },
    clipboardRead: () => clipboard,
    clipboardWrite(text) {
      clipboard = text;
      return true;
    },
    closeApp() {
      closed = true;
      return true;
    },
    speak(text) {
      speakCalls.push(text);
    },
    log() {},
  };

  // ---- AccessibilityInfo
  check(
    at("a11y screenReader from settings"),
    (await RN.AccessibilityInfo.isScreenReaderEnabled()) === true,
  );
  check(
    at("a11y highContrast from settings"),
    (await RN.AccessibilityInfo.isHighTextContrastEnabled()) === false,
  );
  check(
    at("a11y reduceMotion honest false"),
    (await RN.AccessibilityInfo.isReduceMotionEnabled()) === false,
  );
  RN.AccessibilityInfo.announceForAccessibility("hello");
  check(
    at("a11y announce publishes status"),
    statusCalls.some(([k, v]) => k === "accessibility.announcement" && v === "hello"),
  );
  check(
    at("a11y tree from renderer"),
    RN.AccessibilityInfo.__sevynTree()[0].label === "Go",
  );
  RN.AccessibilityInfo.setAccessibilityFocus(7); // must not throw
  check(
    at("a11y recommended timeout scales with reader"),
    (await RN.AccessibilityInfo.getRecommendedTimeoutMillis(1000)) === 2000,
  );
  const a11ySub = RN.AccessibilityInfo.addEventListener("screenReaderChanged", () => {});
  check(at("a11y subscription shape"), typeof a11ySub.remove === "function");
  a11ySub.remove();
  const reader = RN.AccessibilityInfo.__sevynScreenReader;
  check(
    at("reader describes role/state"),
    reader.describe(reader.nodes()[1]) === "Wi-Fi, switch, checked",
  );
  check(
    at("reader first focuses + announces"),
    reader.first().label === "Go" && speakCalls.includes("Go, button"),
  );
  check(at("reader next traverses"), reader.next().label === "Wi-Fi");
  check(at("reader previous traverses back"), reader.previous().label === "Go");
  check(
    at("reader activate focused"),
    reader.activate() === true && rendererStub.a11yActivated.includes(7),
  );
  check(
    at("reader last + disabled cannot activate"),
    reader.last().label === "Delete" && reader.activate() === false,
  );
  check(
    at("reader readAll in order"),
    reader.readAll().join("|") ===
      "Go, button|Wi-Fi, switch, checked|Delete, button, disabled",
  );
  RN.AccessibilityInfo.sendAccessibilityEvent(8, "activate");
  check(at("sendAccessibilityEvent activate"), rendererStub.a11yActivated.includes(8));

  // ---- Vibration via gamepad rumble
  RN.Vibration.vibrate(120);
  check(
    at("vibration rumbles gamepad"),
    rumbleCalls.length === 1 && rumbleCalls[0][3] === 120,
  );
  RN.Vibration.vibrate([0, 50, 30, 50]);
  await sleep(120);
  check(at("vibration pattern schedules"), rumbleCalls.length >= 3);
  RN.Vibration.cancel();
  assert.throws(() => RN.Vibration.vibrate("nope"), /pattern/);
  passed++;

  // ---- ToastAndroid via shell toast pill (status keys, no inbox)
  check(
    at("toast constants"),
    RN.ToastAndroid.SHORT === 0 &&
      RN.ToastAndroid.LONG === 1 &&
      RN.ToastAndroid.BOTTOM === 80,
  );
  RN.ToastAndroid.show("Saved", RN.ToastAndroid.SHORT);
  check(
    at("toast publishes pill status, no notification"),
    notifyCalls.length === 0 &&
      statusCalls.some(([k, v]) => k === "toast.message" && v === "Saved") &&
      statusCalls.some(([k, v]) => k === "toast.gravity" && v === "80"),
  );
  RN.ToastAndroid.showWithGravityAndOffset("Hi", 1, RN.ToastAndroid.CENTER, 5, 6);
  check(
    at("toast gravity/offset/duration published"),
    RN.ToastAndroid.__sevynLast().gravity === 17 &&
      statusCalls.some(([k, v]) => k === "toast.gravity" && v === "17") &&
      statusCalls.some(([k, v]) => k === "toast.xOffset" && v === "5") &&
      statusCalls.some(([k, v]) => k === "toast.yOffset" && v === "6") &&
      statusCalls.some(([k, v]) => k === "toast.duration" && v === "1"),
  );

  // ---- PermissionsAndroid manifest mapping
  check(
    at("permission camera granted"),
    (await RN.PermissionsAndroid.check("android.permission.CAMERA")) === true,
  );
  check(
    at("permission mic denied"),
    (await RN.PermissionsAndroid.check(
      RN.PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
    )) === false,
  );
  check(
    at("permission request result"),
    (await RN.PermissionsAndroid.request("android.permission.CAMERA")) ===
      RN.PermissionsAndroid.RESULTS.GRANTED,
  );
  check(
    at("permission unmapped never_ask_again"),
    (await RN.PermissionsAndroid.request("android.permission.SEND_SMS")) ===
      "never_ask_again",
  );
  const multi = await RN.PermissionsAndroid.requestMultiple([
    "android.permission.CAMERA",
    "android.permission.SEND_SMS",
  ]);
  check(
    at("permission requestMultiple"),
    multi["android.permission.CAMERA"] === "granted" &&
      multi["android.permission.SEND_SMS"] === "never_ask_again",
  );
  check(
    at("permission rationale false"),
    (await RN.PermissionsAndroid.shouldShowRequestPermissionRationale(
      "android.permission.CAMERA",
    )) === false,
  );

  // ---- BackHandler stack + exit
  const order = [];
  const sub1 = RN.BackHandler.addEventListener("hardwareBackPress", () => {
    order.push("first");
    return false;
  });
  const sub2 = RN.BackHandler.addEventListener("hardwareBackPress", () => {
    order.push("second");
    return true;
  });
  check(
    at("back dispatch consumed reverse-order"),
    RN.BackHandler.__sevynDispatchBackPress() === true && order.join() === "second",
  );
  check(
    at("renderer back handler wired"),
    typeof rendererStub.backHandler === "function",
  );
  sub2.remove();
  order.length = 0;
  check(
    at("back unconsumed exits"),
    RN.BackHandler.__sevynDispatchBackPress() === false &&
      order.join() === "first" &&
      closed === true,
  );
  sub1.remove();
  check(at("renderer back handler unwired"), rendererStub.backHandler === null);

  // ---- I18nManager RTL from OS language
  check(at("i18n isRTL for ar"), RN.I18nManager.isRTL === true);
  check(at("i18n constants"), RN.I18nManager.getConstants().localeIdentifier === "ar");
  RN.I18nManager.allowRTL(false);
  check(at("i18n allowRTL(false)"), RN.I18nManager.isRTL === false);
  RN.I18nManager.forceRTL(true);
  check(at("i18n forceRTL"), RN.I18nManager.isRTL === true);
  RN.I18nManager.forceRTL(false);
  RN.I18nManager.allowRTL(true);
  RN.I18nManager.swapLeftAndRightInRTL(false);
  check(at("i18n swap flag"), RN.I18nManager.doLeftAndRightSwapInRTL === false);
  RN.I18nManager.swapLeftAndRightInRTL(true);
  check(
    at("i18n publishes rtl/swap status for Yoga+Fabric"),
    statusCalls.some(([k, v]) => k === "i18n.rtl" && v === "1") &&
      statusCalls.some(([k, v]) => k === "i18n.swap" && v === "1"),
  );
  check(
    at("unstable native exports"),
    RN.unstable_NativeView === "View" &&
      RN.unstable_NativeText === "Text" &&
      RN.unstable_TextAncestorContext.displayName === "TextAncestorContext" &&
      typeof RN.unstable_VirtualView === "function",
  );

  // ---- Clipboard host round-trip
  check(at("clipboard getString host"), (await RN.Clipboard.getString()) === "host-clip");
  RN.Clipboard.setString("new-clip");
  check(at("clipboard setString host"), clipboard === "new-clip");
  check(at("clipboard hasString"), (await RN.Clipboard.hasString()) === true);
  await assert.rejects(
    () => RN.Clipboard.getImagePNG(),
    (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED",
  );
  passed++;

  // ---- Animated engine
  const value = new RN.Animated.Value(0);
  const seen = [];
  const listenerId = value.addListener(({ value: v }) => seen.push(v));
  value.setValue(5);
  check(at("animated listener fires"), seen.join() === "5");
  value.removeListener(listenerId);
  value.setValue(0);
  const interp = value.interpolate({
    inputRange: [0, 10],
    outputRange: [0, 100],
    extrapolate: "clamp",
  });
  value.setValue(2.5);
  check(at("animated interpolate"), interp.__getValue() === 25);
  value.setValue(50);
  check(at("animated interpolate clamp"), interp.__getValue() === 100);
  const color = value.interpolate({
    inputRange: [0, 50],
    outputRange: ["rgba(0,0,0,0)", "rgba(10,20,30,1)"],
  });
  check(at("animated colour interpolate"), color.__getValue() === "rgba(10,20,30,1)");
  const sum = RN.Animated.add(value, 10);
  check(at("animated add live"), sum.__getValue() === 60);
  value.setValue(0);
  check(at("animated add follows"), sum.__getValue() === 10);
  let timingResult = null;
  RN.Animated.timing(value, {
    toValue: 10,
    duration: 60,
    easing: RN.Easing.linear,
  }).start((r) => {
    timingResult = r;
  });
  await sleep(30);
  check(
    at("animated timing mid-flight"),
    value.__getValue() > 0 && value.__getValue() < 10,
  );
  await sleep(80);
  check(
    at("animated timing completes"),
    value.__getValue() === 10 && timingResult && timingResult.finished === true,
  );
  let springResult = null;
  RN.Animated.spring(value, { toValue: 20, stiffness: 200, damping: 20 }).start((r) => {
    springResult = r;
  });
  await sleep(1000);
  check(
    at("animated spring settles"),
    value.__getValue() === 20 && springResult && springResult.finished === true,
  );
  const stopped = new RN.Animated.Value(0);
  let stopResult = null;
  const anim = RN.Animated.timing(stopped, { toValue: 100, duration: 5000 });
  anim.start((r) => {
    stopResult = r;
  });
  anim.stop();
  check(
    at("animated stop reports unfinished"),
    stopResult && stopResult.finished === false,
  );
  const xy = new RN.Animated.ValueXY({ x: 1, y: 2 });
  check(at("animated ValueXY layout"), xy.getLayout().left.__getValue() === 1);
  xy.setValue({ x: 3, y: 4 });
  check(at("animated ValueXY set"), xy.__getValue().x === 3 && xy.__getValue().y === 4);
  let seqResult = null;
  const seqValue = new RN.Animated.Value(0);
  RN.Animated.sequence([
    RN.Animated.timing(seqValue, { toValue: 1, duration: 20 }),
    RN.Animated.timing(seqValue, { toValue: 2, duration: 20 }),
  ]).start((r) => {
    seqResult = r;
  });
  await sleep(120);
  check(
    at("animated sequence"),
    seqValue.__getValue() === 2 && seqResult && seqResult.finished === true,
  );
  check(
    at("easing bezier"),
    Math.abs(RN.Easing.bezier(0.42, 0, 1, 1)(0.5) - 0.315) < 0.02,
  );
  check(at("easing out"), RN.Easing.out(RN.Easing.quad)(0.5) === 0.75);
  check(at("easing bounce ends at 1"), Math.abs(RN.Easing.bounce(1) - 1) < 0.001);
  // Animated.View resolves style values
  const avInst = makeInstance();
  const avOut = render(avInst, () =>
    RN.Animated.View({
      style: { opacity: value, transform: [{ translateX: xy.x }] },
      children: null,
    }),
  );
  check(
    at("Animated.View resolves style"),
    avOut.props.style.opacity === 20 && avOut.props.style.transform[0].translateX === 3,
  );
  avInst.dispose();

  // ---- PanResponder gesture machine
  const gestures = [];
  const pan = RN.PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onPanResponderGrant: (e, g) => gestures.push(["grant", g.x0, g.y0]),
    onPanResponderMove: (e, g) => gestures.push(["move", g.dx, g.dy]),
    onPanResponderRelease: (e, g) => gestures.push(["release", g.dx, g.dy]),
  });
  const evt = (x, y, ts) => ({
    nativeEvent: { pageX: x, pageY: y, timestamp: ts, touches: [{ pageX: x, pageY: y }] },
  });
  check(
    at("pan should-set"),
    pan.panHandlers.onStartShouldSetResponder(evt(10, 10, 0)) === true,
  );
  pan.panHandlers.onResponderGrant(evt(10, 10, 0));
  pan.panHandlers.onResponderMove(evt(30, 25, 50));
  pan.panHandlers.onResponderRelease(evt(40, 25, 100));
  check(
    at("pan gesture state"),
    gestures[0][0] === "grant" &&
      gestures[1][1] === 20 &&
      gestures[1][2] === 15 &&
      gestures[2][1] === 30,
  );

  // ---- LayoutAnimation
  check(at("layout presets"), RN.LayoutAnimation.Presets.easeInEaseOut.duration === 300);
  check(
    at("layout create"),
    RN.LayoutAnimation.create(200, "linear", "opacity").update.type === "linear",
  );
  let layoutEnded = false;
  RN.LayoutAnimation.configureNext(RN.LayoutAnimation.Presets.linear, () => {
    layoutEnded = true;
  });
  check(
    at("layout scheduled on renderer"),
    rendererStub.lastLayoutConfig.duration === 500,
  );
  await sleep(40);
  check(at("layout onEnd fires"), layoutEnded === true);
  let layoutFailed = false;
  RN.LayoutAnimation.configureNext({}, null, () => {
    layoutFailed = true;
  });
  check(at("layout bad config fails loud"), layoutFailed === true);

  // ---- Codegen descriptors
  const HostedView = RN.codegenNativeComponent("RCTView");
  const hostedOut = HostedView({ style: { flex: 1 }, children: null });
  check(at("codegen hosted renders View"), hostedOut.type === "View");
  const Unknown = RN.codegenNativeComponent("TotallyNativeThing");
  assert.throws(
    () => Unknown({}),
    (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED" && /TotallyNativeThing/.test(e.message),
  );
  passed++;
  const Commands = RN.codegenNativeCommands({ supportedCommands: ["focus", "blur"] });
  Commands.focus({ yogaId: 7 }); // renderer dispatch succeeds
  assert.throws(
    () => Commands.blur({ yogaId: 99 }),
    (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED",
  );
  passed++;
  const RegistryComp = RN.NativeComponentRegistry.get("RCTView", () => ({}));
  check(at("registry hosted"), RegistryComp({ children: null }).type === "View");

  // Hosted codegen names map to the real SevynOS components with
  // spec prop spellings translated.
  const hostedCases = [
    ["Switch", "Switch"],
    ["AndroidSwitch", "Switch"],
    ["ActivityIndicatorView", "ActivityIndicator"],
    ["PullToRefreshView", "RefreshControl"],
    ["AndroidSwipeRefreshLayout", "RefreshControl"],
    ["AndroidDrawerLayout", "DrawerLayoutAndroid"],
    ["AndroidProgressBar", "ProgressBarAndroid"],
    ["InputAccessory", "InputAccessoryView"],
    ["SafeAreaView", "SafeAreaView"],
    ["ModalHostView", "Modal"],
    ["RCTImageView", "SevynImage"],
    ["RCTMultilineTextInputView", "TextInput"],
    ["AndroidHorizontalScrollView", "ScrollView"],
    ["RCTScrollContentView", "View"],
    ["RCTText", "Text"],
  ];
  for (const [name, canonical] of hostedCases) {
    const Comp = RN.codegenNativeComponent(name);
    const out = Comp({ children: null });
    const typeName = typeof out.type === "string" ? out.type : out.type && out.type.name;
    check(at("codegen hosted " + name + " -> " + canonical), typeName === canonical);
    check(at("UIManager config " + name), RN.UIManager.hasViewManagerConfig(name));
  }
  check(
    at("codegen horizontal scroll prop"),
    RN.codegenNativeComponent("AndroidHorizontalScrollView")({ children: null }).props
      .horizontal === true,
  );
  check(
    at("codegen multiline prop"),
    RN.codegenNativeComponent("RCTMultilineTextInputView")({ children: null }).props
      .multiline === true,
  );
  check(
    at("codegen android switch on -> value"),
    RN.codegenNativeComponent("AndroidSwitch")({ on: true }).props.value === true,
  );
  // paperComponentNameDeprecated resolution (vendored semantics).
  check(
    at("codegen deprecated paper name resolves"),
    RN.codegenNativeComponent("NewSwitch", {
      paperComponentNameDeprecated: "Switch",
    })({}).type.name === "Switch",
  );
  assert.throws(
    () =>
      RN.codegenNativeComponent("NopeOne", {
        paperComponentNameDeprecated: "NopeTwo",
      }),
    /Failed to find native component for either NopeOne or NopeTwo/,
  );
  passed++;
  // UnimplementedNativeView is loud by design; getWithFallback
  // renders null for unavailable components (feature detection).
  assert.throws(
    () => RN.codegenNativeComponent("UnimplementedNativeView")({}),
    (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED",
  );
  passed++;
  check(
    at("registry fallback renders null"),
    RN.NativeComponentRegistry.getWithFallback("TotallyNativeThing", () => ({}))({}) ===
      null,
  );
  check(
    at("registry fallback hosted renders"),
    RN.NativeComponentRegistry.getWithFallback("RCTView", () => ({}))({
      children: null,
    }).type === "View",
  );
  // DebuggingOverlay: commands paint highlight rectangles.
  const overlayInst = makeInstance();
  const overlayRef = { current: null };
  const Overlay = RN.codegenNativeComponent("DebuggingOverlay");
  const renderOverlay = () => {
    const el = Overlay({ ref: overlayRef });
    return render(overlayInst, () => el.type(el.props));
  };
  let overlayOut = renderOverlay();
  check(at("overlay empty"), overlayOut.children.length === 0);
  const OverlayCommands = RN.codegenNativeCommands({
    supportedCommands: [
      "highlightElements",
      "highlightTraceUpdates",
      "clearElementsHighlights",
    ],
  });
  OverlayCommands.highlightElements(overlayRef.current, [
    { x: 1, y: 2, width: 30, height: 40 },
  ]);
  overlayOut = renderOverlay();
  check(
    at("overlay highlight paints rect"),
    overlayOut.children.length === 1 && overlayOut.children[0].props.style.width === 30,
  );
  OverlayCommands.clearElementsHighlights(overlayRef.current);
  overlayOut = renderOverlay();
  check(at("overlay clear"), overlayOut.children.length === 0);
  overlayInst.dispose();
  // Track 4 codegen semantics: stable identity across the three
  // registration surfaces, ref-object unwrapping, method-handle
  // command dispatch, vendored fallback alias, loud validation.
  check(
    at("codegen stable identity"),
    RN.codegenNativeComponent("RCTView") === HostedView &&
      RN.requireNativeComponent("RCTView") === HostedView &&
      RN.NativeComponentRegistry.get("RCTView", () => ({})) === HostedView,
  );
  const DrawerCommands = RN.codegenNativeCommands({
    supportedCommands: ["openDrawer", "closeDrawer"],
  });
  let drawerMethodCalls = [];
  const drawerHandleRef = {
    current: {
      openDrawer: () => drawerMethodCalls.push("open"),
      closeDrawer: () => drawerMethodCalls.push("close"),
    },
  };
  DrawerCommands.openDrawer(drawerHandleRef); // ref object unwrapped
  DrawerCommands.closeDrawer(drawerHandleRef.current); // method handle
  check(
    at("codegen commands ref unwrap + method dispatch"),
    drawerMethodCalls.join() === "open,close",
  );
  check(
    at("registry fallback deprecated alias"),
    RN.NativeComponentRegistry.getWithFallback_DEPRECATED(
      "TotallyNativeThing",
      () => ({}),
    )({}) === null,
  );
  assert.throws(() => RN.codegenNativeComponent(""), TypeError);
  assert.throws(() => RN.requireNativeComponent(null), TypeError);
  assert.throws(
    () => RN.codegenNativeCommands({ supportedCommands: "focus" }),
    TypeError,
  );
  assert.throws(() => RN.codegenNativeCommands({ supportedCommands: [42] }), TypeError);
  passed += 4;
  check(
    at("codegen interfaceOnly/excludedPlatforms hosted"),
    RN.codegenNativeComponent("AndroidProgressBar", {
      interfaceOnly: true,
      excludedPlatforms: ["iOS"],
    })({ children: null }).type.name === "ProgressBarAndroid",
  );
  // VirtualView reports Visible with its layout rect.
  let modeEvent = null;
  const Virtual = RN.codegenNativeComponent("VirtualView");
  const virtualEl = Virtual({
    onModeChange: (e) => {
      modeEvent = e;
    },
    children: "x",
  });
  const virtualInst = makeInstance();
  const virtualOut = render(virtualInst, () => virtualEl.type(virtualEl.props));
  virtualOut.props.onLayout({
    nativeEvent: { layout: { x: 0, y: 5, width: 100, height: 50 } },
  });
  check(
    at("virtualview visible mode"),
    modeEvent.nativeEvent.mode === 0 && modeEvent.nativeEvent.targetRect.height === 50,
  );
  // VirtualView offscreen -> Hidden (children unmount), near -> Prerender.
  virtualOut.props.onLayout({
    nativeEvent: { layout: { x: 0, y: 5000, width: 100, height: 50 } },
  });
  check(at("virtualview hidden mode"), modeEvent.nativeEvent.mode === 2);
  const virtualHidden = render(virtualInst, () => virtualEl.type(virtualEl.props));
  check(at("virtualview hidden children unmounted"), virtualHidden.children[0] === null);
  virtualHidden.props.onLayout({
    nativeEvent: { layout: { x: 0, y: 700, width: 100, height: 50 } },
  });
  check(at("virtualview prerender mode"), modeEvent.nativeEvent.mode === 1);
  virtualInst.dispose();
  // LayoutConformance strict vs compatibility + loud unknown mode.
  const LC = RN.codegenNativeComponent("LayoutConformance");
  const lcStrictEl = LC({ mode: "strict", children: "x" });
  const lcStrict = lcStrictEl.type(lcStrictEl.props);
  check(
    at("layoutconformance strict display contents"),
    JSON.stringify(lcStrict.props.style).indexOf("contents") !== -1,
  );
  const lcCompatEl = LC({ mode: "compatibility", children: "x" });
  const lcCompat = lcCompatEl.type(lcCompatEl.props);
  check(
    at("layoutconformance compatibility real box"),
    JSON.stringify(lcCompat.props.style).indexOf("contents") === -1,
  );
  assert.throws(
    () => LC({ mode: "bogus" }).type(LC({ mode: "bogus" }).props),
    (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED",
  );
  passed++;
  // TextEffect: no effect renders Text, a named effect is loud.
  check(
    at("texteffect plain renders Text"),
    (() => {
      const el = RN.codegenNativeComponent("RCTTextEffect")({ children: "x" });
      return el.type(el.props).type;
    })() === "Text",
  );
  assert.throws(
    () => {
      const el = RN.codegenNativeComponent("RCTTextEffect")({ effectName: "sparkle" });
      return el.type(el.props);
    },
    (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED" && /sparkle/.test(e.message),
  );
  passed++;

  // ---- Components
  const kavInst = makeInstance();
  let kavOut = render(kavInst, () =>
    RN.KeyboardAvoidingView({ behavior: "padding", style: { flex: 1 }, children: "x" }),
  );
  check(
    at("KAV no keyboard no padding"),
    JSON.stringify(kavOut.props.style).indexOf("paddingBottom") === -1,
  );
  global.Sevyn.keyboardVisible = true;
  global.Sevyn.keyboardHeight = 300;
  await sleep(400); // Keyboard poll
  kavOut = render(kavInst, () =>
    RN.KeyboardAvoidingView({ behavior: "padding", style: { flex: 1 }, children: "x" }),
  );
  check(
    at("KAV pads by keyboard height"),
    JSON.stringify(kavOut.props.style).indexOf("300") !== -1,
  );
  kavInst.dispose();
  global.Sevyn.keyboardVisible = false;
  global.Sevyn.keyboardHeight = 0;
  await sleep(400);

  const drawerInst = makeInstance();
  const drawerRef = { current: null };
  let drawerEvents = [];
  let drawerOut = render(drawerInst, () =>
    RN.DrawerLayoutAndroid({
      ref: drawerRef,
      drawerWidth: 260,
      renderNavigationView: () => "nav",
      onDrawerOpen: () => drawerEvents.push("open"),
      onDrawerClose: () => drawerEvents.push("close"),
      children: "main",
    }),
  );
  check(
    at("drawer closed renders main only"),
    drawerOut.children.filter(Boolean).length === 1,
  );
  drawerRef.current.openDrawer();
  drawerOut = render(drawerInst, () =>
    RN.DrawerLayoutAndroid({
      ref: drawerRef,
      drawerWidth: 260,
      renderNavigationView: () => "nav",
      onDrawerOpen: () => drawerEvents.push("open"),
      onDrawerClose: () => drawerEvents.push("close"),
      children: "main",
    }),
  );
  check(
    at("drawer opens with scrim+nav"),
    drawerOut.children.filter(Boolean).length === 3 && drawerEvents.join() === "open",
  );
  drawerRef.current.closeDrawer();
  check(at("drawer close callback"), drawerEvents.join() === "open,close");
  drawerInst.dispose();

  // Drawer edge-swipe gesture + lock mode + slide/state callbacks.
  {
    const gInst = makeInstance();
    const gRef = { current: null };
    const gEvents = [];
    const gProps = {
      ref: gRef,
      drawerWidth: 200,
      renderNavigationView: () => "nav",
      onDrawerOpen: () => gEvents.push("open"),
      onDrawerClose: () => gEvents.push("close"),
      onDrawerSlide: (e) => gEvents.push("slide:" + e.nativeEvent.offset),
      onDrawerStateChanged: (st) => gEvents.push("state:" + st),
      children: "main",
    };
    let gOut = render(gInst, () => RN.DrawerLayoutAndroid(gProps));
    check(
      at("drawer edge responder claims"),
      gOut.props.onStartShouldSetResponder({ nativeEvent: { pageX: 4 } }) === true,
    );
    check(
      at("drawer non-edge no claim"),
      gOut.props.onStartShouldSetResponder({ nativeEvent: { pageX: 400 } }) === false,
    );
    gOut.props.onResponderGrant({ nativeEvent: { pageX: 4 } });
    gOut.props.onResponderMove({ nativeEvent: { pageX: 164 } });
    gOut = render(gInst, () => RN.DrawerLayoutAndroid(gProps));
    check(at("drawer drag shows partial"), gOut.children.filter(Boolean).length === 3);
    gOut.props.onResponderRelease({ nativeEvent: { pageX: 164 } });
    check(
      at("drawer drag past half opens"),
      gEvents.indexOf("open") !== -1 && gEvents.some((e) => e.indexOf("slide:") === 0),
    );
    gInst.dispose();
    const lockInst = makeInstance();
    const lockRef = { current: null };
    render(lockInst, () =>
      RN.DrawerLayoutAndroid({
        ref: lockRef,
        drawerLockMode: "locked-closed",
        renderNavigationView: () => "nav",
        children: "main",
      }),
    );
    // Android lock semantics: the lock blocks the gesture, not
    // the app — openDrawer() still opens a locked-closed drawer,
    // and locked-open starts open.
    const lockClosedOut = render(lockInst, () =>
      RN.DrawerLayoutAndroid({
        ref: lockRef,
        drawerLockMode: "locked-closed",
        renderNavigationView: () => "nav",
        children: "main",
      }),
    );
    check(
      at("drawer locked-closed no gesture claim"),
      lockClosedOut.props.onStartShouldSetResponder === undefined,
    );
    lockRef.current.openDrawer();
    const lockOut = render(lockInst, () =>
      RN.DrawerLayoutAndroid({
        ref: lockRef,
        drawerLockMode: "locked-closed",
        renderNavigationView: () => "nav",
        children: "main",
      }),
    );
    check(
      at("drawer locked-closed command still opens"),
      lockOut.children.filter(Boolean).length === 3,
    );
    lockInst.dispose();
    const lockOpenInst = makeInstance();
    const lockOpenOut = render(lockOpenInst, () =>
      RN.DrawerLayoutAndroid({
        drawerLockMode: "locked-open",
        renderNavigationView: () => "nav",
        children: "main",
      }),
    );
    check(
      at("drawer locked-open starts open"),
      lockOpenOut.children.filter(Boolean).length === 3,
    );
    lockOpenInst.dispose();
  }

  const progressInst = makeInstance();
  const progressOut = render(progressInst, () =>
    RN.ProgressBarAndroid({ progress: 0.5, indeterminate: false }),
  );
  check(
    at("progress determinate fill"),
    progressOut.children[0].props.style.width === 100,
  );
  progressInst.dispose();
  const circularOut = render(makeInstance(), () =>
    RN.ProgressBarAndroid({ styleAttr: "Large", progress: 0.5, indeterminate: false }),
  );
  check(
    at("progress circular Large styleAttr"),
    circularOut.props.style[0].width === 48 && circularOut.children.length === 8,
  );

  const accessoryInst = makeInstance();
  let accessoryOut = render(accessoryInst, () =>
    RN.InputAccessoryView({ children: "toolbar" }),
  );
  check(at("accessory hidden without keyboard"), accessoryOut === null);
  accessoryInst.dispose();

  // ---- Turbo registry + NativeModules loud gate
  check(
    at("turbo get unclassified null"),
    RN.TurboModuleRegistry.get("NopeModule") === null,
  );
  assert.throws(
    () => RN.TurboModuleRegistry.getEnforcing("NopeModule"),
    (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED",
  );
  passed++;
  check(
    at("turbo Vibration real"),
    typeof RN.TurboModuleRegistry.getEnforcing("Vibration").vibrate === "function",
  );
  // Wave D: unknown NativeModules undefined (feature detection).
  check(at("NativeModules unknown undefined"), RN.NativeModules.SomeModule === undefined);
  check(at("findNodeHandle"), RN.findNodeHandle({ yogaId: 42 }) === 42);
  let measured = null;
  RN.UIManager.measure({ yogaId: 7 }, (x, y, w, h, pageX, pageY) => {
    measured = [x, y, w, h, pageX, pageY];
  });
  check(at("UIManager.measure real"), measured && measured[4] === 101);
  // Unknown export loud on render
  assert.throws(
    () => RN.TotallyUnknownExport({}),
    (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED",
  );
  passed++;

  delete global.Sevyn;
}

async function main() {
  await runSuite("app-build", appBuildRN);
  await runSuite("tokrah", tokrahRN);
  console.log(`\n${passed} passed — RN P3 modules, both shim copies`);
}
main().catch((e) => {
  console.error("FAIL - " + (e && e.stack ? e.stack : e));
  process.exit(1);
});
