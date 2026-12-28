"use strict";
// S1 fake-success purge test (2026-12-18): every purged shim either
// visibly works (toast, local notification timer, bundled font,
// host clipboard) or fails honestly (reject / false / denied / loud
// log) — never resolves success for work that did not happen.
// Run: node v2/tokrah/shim/test-s1-fake-success.js
const assert = require("node:assert/strict");
const Module = require("node:module");

// Minimal React/RN stubs (same shape as test-stub-shims.js).
let currentInstance = null;
const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat() };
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
      const slot = { value: initial };
      slot.setter = (next) => {
        slot.value = typeof next === "function" ? next(slot.value) : next;
      };
      inst.slots[index] = slot;
    }
    return [inst.slots[index].value, inst.slots[index].setter];
  },
  useEffect(fn) {
    currentInstance.index++;
    // Run once so subscriptions (toast) are live in the probe.
    if (!currentInstance.effectsRun) {
      currentInstance.effectsRun = true;
      fn();
    }
  },
};
const RNStub = {
  View: function View() {},
  Text: function Text() {},
  Pressable: function Pressable() {},
  AppRegistry: { registerComponent() {} },
};
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "react") return ReactStub;
  if (request === "react-native") return RNStub;
  return originalLoad.call(this, request, ...args);
};

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log("ok - " + name);
}
async function rejectsUnsupported(name, fn) {
  let err = null;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  check(name, err && err.code === "ERR_SEVYNOS_UNSUPPORTED");
}
function renderToast(Toast, props) {
  currentInstance = { slots: [], index: 0, effectsRun: false };
  const tree = Toast(props || {});
  currentInstance = null;
  return tree;
}
function treeText(tree) {
  if (!tree || typeof tree !== "object") return "";
  const own = tree.children.filter((c) => typeof c === "string").join(" ");
  return own + " " + tree.children.map(treeText).join(" ");
}

(async () => {
  // Silence the loud logs in test output but count them.
  let loudLogs = 0;
  const origError = console.error;
  console.error = (...a) => {
    if (String(a[0]).includes("[SevynOS unsupported]")) loudLogs++;
    else origError(...a);
  };

  // --- Toast: real visible overlay, queue, auto-dismiss, onPress.
  const { default: Toast } = require("./stub-toast-message.js");
  check("toast renders null when empty", renderToast(Toast) === null);
  let pressed = 0;
  Toast.show({
    type: "success",
    text1: "Saved",
    text2: "Your post is live",
    position: "bottom",
    visibilityTime: 30,
    onPress: () => pressed++,
  });
  Toast.show({ type: "error", text1: "Queued second", visibilityTime: 5000 });
  let tree = renderToast(Toast);
  check(
    "toast visible with text1/text2",
    /Saved/.test(treeText(tree)) && /live/.test(treeText(tree)),
  );
  check(
    "toast bottom position + success colour",
    tree.props.style.bottom === 40 &&
      tree.children[0].props.style.backgroundColor === "#1a7f37",
  );
  tree.children[0].props.onPress();
  check("toast onPress fires", pressed === 1);
  await new Promise((r) => setTimeout(r, 60));
  tree = renderToast(Toast);
  check("toast queue advances after auto-dismiss", /Queued second/.test(treeText(tree)));
  Toast.hide();
  check("toast hide empties", renderToast(Toast) === null);
  Toast.show({ type: "info", text1: "Top one", autoHide: false });
  tree = renderToast(Toast);
  check(
    "toast top position + info colour",
    tree.props.style.top === 40 &&
      tree.children[0].props.style.backgroundColor === "#175cd3",
  );
  Toast.hide();

  // --- Location: no 0,0, denied, reject.
  const Location = require("./stub-expo-location.js");
  await rejectsUnsupported("location position rejects (no 0,0)", () =>
    Location.getCurrentPositionAsync(),
  );
  await rejectsUnsupported("location watch rejects", () => Location.watchPositionAsync());
  await rejectsUnsupported("location geocode rejects", () => Location.geocodeAsync("x"));
  check(
    "location permission denied truthful",
    (await Location.requestForegroundPermissionsAsync()).status === "denied" &&
      (await Location.getForegroundPermissionsAsync()).granted === false &&
      (await Location.hasServicesEnabledAsync()) === false &&
      (await Location.getLastKnownPositionAsync()) === null,
  );

  // --- Crypto: real CSPRNG in Node works; no Math.random fallback.
  const Crypto = require("./stub-expo-crypto.js");
  check("crypto randomUUID shape", /^[0-9a-f-]{36}$/.test(Crypto.randomUUID()));
  check("crypto random bytes length", Crypto.getRandomBytes(8).length === 8);
  const savedCrypto = globalThis.crypto;
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: {
      getRandomValues: () => {
        const e = new Error("no CSPRNG");
        e.code = "ERR_SEVYNOS_UNSUPPORTED";
        throw e;
      },
    },
  });
  let cryptoThrew = false;
  try {
    Crypto.getRandomBytes(4);
  } catch (e) {
    cryptoThrew = e.code === "ERR_SEVYNOS_UNSUPPORTED";
  }
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: savedCrypto,
  });
  check("crypto throws without CSPRNG (never Math.random)", cryptoThrew);

  // --- Screen capture / keep-awake / haptics reject.
  const SC = require("./stub-expo-screen-capture.js");
  await rejectsUnsupported("screen-capture prevent rejects", () =>
    SC.preventScreenCaptureAsync(),
  );
  check(
    "screen-capture unavailable + allow truthful",
    (await SC.isAvailableAsync()) === false,
  );
  await SC.allowScreenCaptureAsync();
  const KA = require("./stub-expo-keep-awake.js");
  await rejectsUnsupported("keep-awake activate rejects", () =>
    KA.activateKeepAwakeAsync(),
  );
  const Haptics = require("./stub-expo-haptics.js");
  await rejectsUnsupported("haptics impact rejects", () => Haptics.impactAsync());
  await rejectsUnsupported("haptics selection rejects", () => Haptics.selectionAsync());

  // --- Ads: show rejects no-fill, load emits error, initialize [].
  const Ads = require("./stub-google-mobile-ads.js");
  const rewarded = Ads.RewardedAd.createForAdRequest("unit");
  let adErr = null;
  await rewarded.show().catch((e) => {
    adErr = e;
  });
  check("rewarded show rejects no-fill", adErr && /no-fill/.test(adErr.message));
  let loadErr = null;
  const interstitial = Ads.InterstitialAd.createForAdRequest("unit");
  interstitial.addAdEventListener("error", (e) => {
    loadErr = e;
  });
  interstitial.load();
  await new Promise((r) => setTimeout(r, 10));
  check(
    "interstitial load emits error event",
    loadErr && /no-fill/.test(loadErr.message),
  );
  check(
    "ads initialize resolves empty adapter list",
    Array.isArray(await Ads.default().initialize()) &&
      (await Ads.default().initialize()).length === 0,
  );
  check("banner still empty view", Ads.BannerAd({}).type === RNStub.View);

  // --- Notifications: permissions/tokens/badge/channel honest,
  //     local timer still fires, repeating trigger rejects.
  const N = require("./stub-expo-notifications.js");
  check(
    "notifications permission not granted",
    (await N.getPermissionsAsync()).granted === false &&
      (await N.requestPermissionsAsync()).status === "denied",
  );
  await rejectsUnsupported(
    "notifications push token rejects off-device (no host to register with the relay)",
    () => N.getExpoPushTokenAsync(),
  );
  check(
    "notifications badge/channel honest",
    (await N.setBadgeCountAsync(3)) === false &&
      (await N.getBadgeCountAsync()) === 0 &&
      (await N.setNotificationChannelAsync("x")) === null,
  );
  let fired = null;
  N.addNotificationReceivedListener((n) => {
    fired = n;
  });
  await N.scheduleNotificationAsync({
    content: { title: "local" },
    trigger: { seconds: 0.01 },
  });
  await new Promise((r) => setTimeout(r, 50));
  check(
    "local notification timer still fires in-app",
    fired && fired.request.content.title === "local",
  );
  await rejectsUnsupported("repeating notification trigger rejects", () =>
    N.scheduleNotificationAsync({ content: {}, trigger: { seconds: 5, repeats: true } }),
  );

  // --- Unknown modules: generic/turbo/native/expo reject, money throws,
  //     known real modules still shaped through.
  const Generic = require("./stub-generic.js");
  await rejectsUnsupported("generic API call rejects", () =>
    Generic.default.someAsyncThing(),
  );
  let stripeThrew = false;
  try {
    Generic.initStripe({ publishableKey: "pk_test" });
  } catch (e) {
    stripeThrew = e.code === "ERR_SEVYNOS_UNSUPPORTED";
  }
  check("generic Stripe init hard-throws", stripeThrew);
  const providerTree = Generic.StripeProvider({ children: "kid" });
  check("generic provider still renders children", providerTree.children.includes("kid"));

  const Turbo = require("./stub-turbo-module-registry.js");
  // P3: Vibration is a real module now (host/gamepad/loud warn);
  // the classified-loud example is DevMenu.
  check(
    "turbo Vibration is real (P3)",
    typeof Turbo.get("Vibration").vibrate === "function",
  );
  await rejectsUnsupported("turbo unknown method rejects", () =>
    Turbo.get("DevMenu").show(),
  );
  let turboMoneyThrew = false;
  try {
    // Unclassified money module: getEnforcing throws before any call.
    Turbo.getEnforcing("StripeModule").confirmPayment();
  } catch (e) {
    turboMoneyThrew = e.code === "ERR_SEVYNOS_UNSUPPORTED";
  }
  check("turbo money module hard-throws", turboMoneyThrew);
  check(
    "turbo known modules shaped through (AppState/Appearance/microtasks)",
    Turbo.get("AppState").getConstants().initialAppState === "active" &&
      typeof Turbo.get("NativeMicrotasksCxx").queueMicrotask === "function" &&
      typeof Turbo.get("Appearance").getColorScheme === "function" &&
      Turbo.get("NativeDeviceInfo").getConstants().Dimensions.window.width > 0,
  );
  check(
    "turbo listener registration is a subscription, not a crash",
    typeof Turbo.get("Vibration").addListener().remove === "function",
  );

  const Native = require("./stub-native-module.js");
  await rejectsUnsupported("native unknown method rejects", () =>
    Native.default.SomeModule.someMethod(),
  );
  check(
    "native Appearance still real",
    typeof Native.default.Appearance.getColorScheme === "function",
  );

  const Expo = require("./stub-expo.js");
  await rejectsUnsupported("expo requireNativeModule method rejects", () =>
    Expo.requireNativeModule("ExpoFoo").bar(),
  );
  check(
    "expo requireOptionalNativeModule null",
    Expo.requireOptionalNativeModule("X") === null,
  );

  // --- Firebase / IAP / background / task-manager.
  const messaging = require("./stub-firebase-messaging.js").default;
  await rejectsUnsupported("firebase getToken rejects", () => messaging().getToken());
  await rejectsUnsupported("firebase subscribe rejects", () =>
    messaging().subscribeToTopic("t"),
  );
  await rejectsUnsupported("firebase deleteToken rejects", () =>
    messaging().deleteToken(),
  );
  check("firebase permission denied", (await messaging().hasPermission()) === 0);

  const IAP = require("./stub-expo-iap.js");
  await rejectsUnsupported("iap connect rejects", () => IAP.connectAsync());
  await rejectsUnsupported("iap finishTransaction rejects", () =>
    IAP.finishTransactionAsync(),
  );
  await rejectsUnsupported("iap purchase rejects", () => IAP.requestPurchaseAsync());

  const BG = require("./stub-expo-background-task.js");
  await BG.registerTaskAsync("t");
  check(
    "background status available + registered",
    (await BG.getStatusAsync()) === BG.BackgroundTaskStatus.AVAILABLE,
  );
  const TM = require("./stub-expo-task-manager.js");
  TM.defineTask("my-task");
  check(
    "task-manager define alone does not register (bg task does)",
    (await TM.isTaskRegisteredAsync("my-task")) === false &&
      (await TM.isTaskRegisteredAsync("t")) === true,
  );

  // --- Splash / widgets / font / clipboard.
  const Splash = require("./stub-expo-splash-screen.js");
  check(
    "splash never reports true",
    (await Splash.preventAutoHideAsync()) === false &&
      (await Splash.hideAsync()) === false,
  );
  const Widgets = require("./stub-expo-widgets.js");
  Widgets.createWidget("w").updateSnapshot({ a: 1 }); // void + loud log
  check("widgets snapshot persisted", Widgets.createWidget("w").getSnapshot().payload.a === 1);

  // Real expo-font (2026-12-21): host-registry backed. Fake host
  // mirrors Sevyn.fontLoad/fontIsLoaded: bundled families resolve,
  // a bundle-relative path registers a new family, anything else
  // truthfully fails.
  const fontRegistry = new Set(["ionicons", "materialcommunityicons", "materialicons"]);
  const fontAliases = {
    "material-community": "materialcommunityicons",
    material: "materialicons",
  };
  const fontKey = (n) => fontAliases[String(n).toLowerCase()] || String(n).toLowerCase();
  globalThis.Sevyn = {
    fontIsLoaded: (family) => fontRegistry.has(fontKey(family)),
    fontLoad: (family, path) => {
      if (fontRegistry.has(fontKey(family))) return true;
      if (path && /\.ttf$/i.test(path) && !path.includes("..")) {
        fontRegistry.add(fontKey(family));
        return true;
      }
      return false;
    },
  };
  const Font = require("./expo-font.js");
  check(
    "font bundled families loaded, unknown not (host-truthful)",
    Font.isLoaded("Ionicons") === true &&
      Font.isLoaded("MaterialCommunityIcons") === true &&
      Font.isLoaded("ComicSans") === false,
  );
  await Font.loadAsync({ Ionicons: 1 });
  // @expo/vector-icons createIconSet gates on the RN font names
  // ('ionicons' / 'material-community' / 'material'), not the file
  // stems — those must load + report loaded or every Tokrah icon
  // renders blank (GF65 2026-12-21).
  await Font.loadAsync({ "material-community": 1 });
  await Font.loadAsync({ ionicons: 1 });
  await Font.loadAsync("material", 1);
  const renderHook = (fn) => {
    currentInstance = { slots: [], index: 0, effectsRun: false };
    const out = fn();
    const inst = currentInstance;
    currentInstance = null;
    return {
      out,
      inst,
      rerender: () => {
        currentInstance = inst;
        inst.index = 0;
        const o = fn();
        currentInstance = null;
        return o;
      },
    };
  };
  check(
    "font vector-icon alias families loaded",
    Font.isLoaded("ionicons") === true &&
      Font.isLoaded("material-community") === true &&
      Font.isLoaded("material") === true &&
      renderHook(() => Font.useFonts({ "material-community": 1 })).out[0] === true,
  );
  // Runtime registration: a non-bundled family loads from a
  // bundle-relative path and then reports loaded.
  await Font.loadAsync({ MyFont: "assets/fonts/MyFont.ttf" });
  check("font runtime-registered family isLoaded", Font.isLoaded("MyFont") === true);
  let fontErr = null;
  try {
    await Font.loadAsync({ ComicSans: 1 });
  } catch (e) {
    fontErr = e;
  }
  check(
    "font loadAsync unknown rejects",
    !!fontErr && fontErr.code === "ERR_SEVYNOS_FONT",
  );
  const unknownHook = renderHook(() => Font.useFonts({ ComicSans: 1 }));
  check("font useFonts unknown starts unloaded", unknownHook.out[0] === false);
  await new Promise((r) => setTimeout(r, 10));
  check(
    "font useFonts unknown reports error after load attempt",
    unknownHook.rerender()[1] !== null,
  );

  delete globalThis.Sevyn;
  const Clipboard = require("./stub-expo-clipboard.js");
  await rejectsUnsupported('clipboard no-host get rejects (not "")', () =>
    Clipboard.getStringAsync(),
  );
  await rejectsUnsupported("clipboard no-host set rejects", () =>
    Clipboard.setStringAsync("x"),
  );
  let clip = "hello";
  globalThis.Sevyn = {
    getTurboModule: (name) =>
      name === "Clipboard"
        ? {
            getString: () => clip,
            setString: (v) => {
              clip = v;
            },
          }
        : null,
  };
  await Clipboard.setStringAsync("world");
  check("clipboard host round-trips", (await Clipboard.getStringAsync()) === "world");
  delete globalThis.Sevyn;

  console.error = origError;
  check("unsupported surfaces logged loudly", loudLogs >= 10);
  console.log("S1 FAKE-SUCCESS PURGE TEST PASSED (" + passed + " checks)");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
