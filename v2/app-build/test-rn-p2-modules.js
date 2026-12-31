"use strict";
// Node test: RN P2 modules (StatusBar, Keyboard, Dimensions,
// Appearance, Platform) in BOTH react-native shim copies —
// v2/app-build/react-native.js and v2/tokrah/shim/react-native.js
// run the same suite (parity), against a fake Sevyn host global
// and off-host. The one documented divergence (Tokrah Appearance
// shares shim/appearance.js state; app-build cannot, it is staged
// without that file) is checked separately at the end.
// Run: node v2/app-build/test-rn-p2-modules.js
const assert = require("node:assert/strict");
const Module = require("node:module");

// Minimal React: hooks with real effect run/cleanup so
// useWindowDimensions / useColorScheme / StatusBar effects behave.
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

async function runSuite(label, RN) {
  const at = (name) => `${label}: ${name}`;

  // ---- Off-host honest defaults
  delete global.Sevyn;
  check(at("Platform.OS is sevyn"), RN.Platform.OS === "sevyn");
  check(
    at("Platform.Version null off-host (real-or-null)"),
    RN.Platform.Version === null,
  );
  check(at("isPad/isTV false off-host"), !RN.Platform.isPad && !RN.Platform.isTV);
  check(
    at("Platform.constants shape"),
    RN.Platform.constants.systemName === "SevynOS" &&
      RN.Platform.constants.reactNativeVersion.major === 0 &&
      RN.Platform.constants.interfaceIdiom === "desktop",
  );
  check(at("Platform.select sevyn wins"), RN.Platform.select({ sevyn: 1, ios: 2 }) === 1);
  check(at("Platform.select default"), RN.Platform.select({ default: 3, ios: 2 }) === 3);
  check(at("select ios fallback"), RN.Platform.select({ ios: 2, android: 4 }) === 2);
  const offDims = RN.Dimensions.get("window");
  check(
    at("Dimensions off-host 800x500 scale 1"),
    offDims.width === 800 &&
      offDims.height === 500 &&
      offDims.scale === 1 &&
      offDims.fontScale === 1,
  );
  check(
    at("Appearance null off-host (no fabricated light)"),
    RN.Appearance.getColorScheme() === null,
  );
  check(at("Keyboard not visible off-host"), RN.Keyboard.isVisible() === false);
  check(at("Keyboard.metrics undefined off-host"), RN.Keyboard.metrics() === undefined);
  RN.Keyboard.dismiss(); // must not throw
  const sbInst = makeInstance();
  const sbOut0 = render(sbInst, () => RN.StatusBar({ barStyle: "dark-content" }));
  check(at("StatusBar renders null"), sbOut0 === null);
  check(
    at("StatusBar records state off-host"),
    RN.StatusBar.__sevynState.barStyle === "dark-content",
  );
  sbInst.dispose();
  check(at("StatusBar.currentHeight 0 off-host"), RN.StatusBar.currentHeight === 0);

  // ---- Host-backed Platform / Dimensions / PixelRatio
  const statusCalls = [];
  let mode = "light";
  let execCalls = 0;
  global.Sevyn = {
    width: 1024,
    height: 768,
    screenWidth: 1920,
    screenHeight: 1080,
    scale: 2,
    fontScale: 1.25,
    version: "2026.12",
    isPad: true,
    statusBarHeight: 32,
    keyboardVisible: false,
    setStatus(key, value) {
      statusCalls.push([key, value]);
    },
    blur() {
      global.Sevyn.keyboardVisible = false;
    },
    exec(cmd) {
      execCalls++;
      assert.equal(cmd, "sevyn settings get mode");
      return `0\nmode=${mode}\n`;
    },
  };
  check(at("Platform.Version from host"), RN.Platform.Version === "2026.12");
  check(at("isPad from host"), RN.Platform.isPad === true && RN.Platform.isTV === false);
  check(at("constants idiom pad"), RN.Platform.constants.interfaceIdiom === "pad");
  const win = RN.Dimensions.get("window");
  const screen = RN.Dimensions.get("screen");
  check(
    at("Dimensions window scale/fontScale from host"),
    win.width === 1024 && win.height === 768 && win.scale === 2 && win.fontScale === 1.25,
  );
  check(at("Dimensions screen"), screen.width === 1920 && screen.height === 1080);
  check(
    at("PixelRatio from host scale"),
    RN.PixelRatio.get() === 2 && RN.PixelRatio.getFontScale() === 1.25,
  );
  check(at("PixelRatio pixel size"), RN.PixelRatio.getPixelSizeForLayoutSize(10) === 20);
  check(at("roundToNearestPixel"), RN.PixelRatio.roundToNearestPixel(10.3) === 10.5);

  // Dimensions change events (polled) + useWindowDimensions.
  const dimEvents = [];
  const dimSub = RN.Dimensions.addEventListener("change", (e) => dimEvents.push(e));
  const dimsInst = makeInstance();
  let hookDims = render(dimsInst, () => RN.useWindowDimensions());
  check(at("useWindowDims initial"), hookDims.width === 1024 && hookDims.scale === 2);
  global.Sevyn.width = 800;
  await sleep(400);
  check(
    at("Dimensions change fired"),
    dimEvents.length === 1 && dimEvents[0].window.width === 800,
  );
  hookDims = render(dimsInst, () => RN.useWindowDimensions());
  check(at("useWindowDimensions updated"), hookDims.width === 800);
  dimSub.remove();
  dimsInst.dispose();
  global.Sevyn.width = 1024;
  await sleep(400);
  check(at("Dimensions change stops after remove"), dimEvents.length === 1);

  // ---- Appearance: Sevyn.colorScheme, then mode setting via exec
  global.Sevyn.colorScheme = "dark";
  check(at("Appearance Sevyn.colorScheme"), RN.Appearance.getColorScheme() === "dark");
  delete global.Sevyn.colorScheme;
  check(at("Appearance from mode setting"), RN.Appearance.getColorScheme() === "light");
  check(at("Appearance exec ran once"), execCalls === 1);
  RN.Appearance.getColorScheme();
  check(at("Appearance exec cached"), execCalls === 1);
  const schemeEvents = [];
  const schemeSub = RN.Appearance.addChangeListener((p) =>
    schemeEvents.push(p.colorScheme),
  );
  mode = "dark";
  await sleep(2300); // 2s poll
  check(at("Appearance poll notified dark"), schemeEvents.join() === "dark");
  check(at("Appearance now dark"), RN.Appearance.getColorScheme() === "dark");
  schemeSub.remove();

  // useColorScheme subscribes; override pins, auto clears to system.
  const schemeInst = makeInstance();
  let hookScheme = render(schemeInst, () => RN.useColorScheme());
  check(at("useColorScheme initial dark"), hookScheme === "dark");
  RN.Appearance.setColorScheme("light");
  hookScheme = render(schemeInst, () => RN.useColorScheme());
  check(at("useColorScheme override light"), hookScheme === "light");
  RN.Appearance.setColorScheme("auto");
  hookScheme = render(schemeInst, () => RN.useColorScheme());
  check(at("useColorScheme auto back to system dark"), hookScheme === "dark");
  schemeInst.dispose();

  // ---- Keyboard events / dismiss / metrics
  const kbEvents = [];
  const kbTypes = [
    "keyboardWillShow",
    "keyboardDidShow",
    "keyboardWillHide",
    "keyboardDidHide",
  ];
  for (const type of kbTypes) {
    RN.Keyboard.addListener(type, (e) => kbEvents.push([type, e.endCoordinates.height]));
  }
  global.Sevyn.keyboardVisible = true;
  global.Sevyn.keyboardHeight = 300;
  await sleep(400);
  // Wave D: no fabricated Will phase — Did only.
  check(
    at("Keyboard did show with height (no Will)"),
    JSON.stringify(kbEvents) === JSON.stringify([["keyboardDidShow", 300]]),
  );
  check(at("Keyboard.isVisible host"), RN.Keyboard.isVisible() === true);
  check(at("Keyboard.metrics host"), RN.Keyboard.metrics().height === 300);
  global.Sevyn.keyboardHeight = 320;
  await sleep(400);
  check(at("Keyboard frame change does not re-fire didShow"), kbEvents.length === 1);
  let blurCalls = 0;
  const realBlur = global.Sevyn.blur;
  global.Sevyn.blur = () => {
    blurCalls++;
    realBlur();
  };
  RN.Keyboard.dismiss();
  check(at("Keyboard.dismiss calls host blur"), blurCalls === 1);
  // Wave D: dismiss transitions only on host confirmation — the
  // blur fake drops the host signal, the poll then fires DidHide.
  await sleep(400);
  check(
    at("Keyboard did hide on host confirm (no Will)"),
    kbEvents.length === 2 && kbEvents[1][0] === "keyboardDidHide",
  );
  check(at("Keyboard not visible after dismiss"), RN.Keyboard.isVisible() === false);
  RN.Keyboard.removeAllListeners();

  // ---- StatusBar component + statics forward to Sevyn.setStatus
  statusCalls.length = 0;
  const sb2 = makeInstance();
  const sbOut = render(sb2, () =>
    RN.StatusBar({
      barStyle: "light-content",
      backgroundColor: "#000000",
      hidden: true,
      translucent: true,
    }),
  );
  check(at("StatusBar component null on host"), sbOut === null);
  const statusMap = Object.fromEntries(statusCalls);
  sb2.dispose();
  check(
    at("StatusBar unmount restores defaults"),
    RN.StatusBar.__sevynState.barStyle === "default" &&
      RN.StatusBar.__sevynState.hidden === false,
  );
  const e1 = RN.StatusBar.pushStackEntry({ barStyle: "dark-content" });
  const e2 = RN.StatusBar.pushStackEntry({ hidden: true });
  check(
    at("StatusBar stack push"),
    RN.StatusBar.__sevynState.barStyle === "dark-content" &&
      RN.StatusBar.__sevynState.hidden === true,
  );
  RN.StatusBar.popStackEntry(e2);
  check(
    at("StatusBar stack pop restores"),
    RN.StatusBar.__sevynState.hidden === false &&
      RN.StatusBar.__sevynState.barStyle === "dark-content",
  );
  const e1b = RN.StatusBar.replaceStackEntry(e1, { barStyle: "light-content" });
  check(
    at("StatusBar stack replace"),
    RN.StatusBar.__sevynState.barStyle === "light-content",
  );
  RN.StatusBar.popStackEntry(e1b);
  check(
    at("StatusBar props forwarded"),
    statusMap["statusBar.barStyle"] === "light-content" &&
      statusMap["statusBar.backgroundColor"] === "#000000" &&
      statusMap["statusBar.hidden"] === "true" &&
      statusMap["statusBar.translucent"] === "true",
  );
  RN.StatusBar.setBarStyle("dark-content");
  RN.StatusBar.setBackgroundColor("#ffffff");
  RN.StatusBar.setHidden(false);
  RN.StatusBar.setTranslucent(false);
  const statusMap2 = Object.fromEntries(statusCalls);
  check(
    at("StatusBar statics forwarded"),
    statusMap2["statusBar.barStyle"] === "dark-content" &&
      statusMap2["statusBar.backgroundColor"] === "#ffffff" &&
      statusMap2["statusBar.hidden"] === "false" &&
      statusMap2["statusBar.translucent"] === "false",
  );
  check(at("StatusBar.currentHeight from host"), RN.StatusBar.currentHeight === 32);
  delete global.Sevyn.statusBarHeight;
  global.Sevyn.safeAreaInsets = { top: 44, bottom: 0, left: 0, right: 0 };
  check(at("currentHeight from safe area"), RN.StatusBar.currentHeight === 44);

  // Platform form factor: tv.
  global.Sevyn = { formFactor: "tv" };
  check(at("isTV formFactor"), RN.Platform.isTV === true && !RN.Platform.isPad);

  // Cleanup shared state for the next suite.
  RN.Appearance.setColorScheme("auto");
  RN.StatusBar.setBarStyle("default");
  RN.StatusBar.setHidden(false);
  delete global.Sevyn;
}

(async () => {
  await runSuite("app-build", appBuildRN);
  await runSuite("tokrah", tokrahRN);

  // Both copies forward into the shared appearance.js state the
  // Fabric registry stubs read (Wave D unified the copies).
  const appearanceState = require("../tokrah/shim/appearance.js");
  tokrahRN.Appearance.setColorScheme("dark");
  check(
    "appearance override forwarded to appearance.js",
    appearanceState.getColorScheme() === "dark",
  );
  tokrahRN.Appearance.setColorScheme("auto");
  check(
    "appearance auto agrees with shared state (system or null)",
    appearanceState.getColorScheme() === tokrahRN.Appearance.getColorScheme(),
  );

  console.log(`test-rn-p2-modules: ${passed} checks passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
