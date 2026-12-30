// SevynOS — react-native compatibility shim (v1), user-app toolchain copy.
//
// Promoted from v2/tokrah/shim/react-native.js (Phase 1 bridge, Shape B):
// the same file, so `import {View, Text} from 'react-native'` builds
// for user apps (`sevyn app build`) the way it already does for Tokrah
// in the bring-up harness. The Tokrah original is the source of truth
// — keep the two in sync until the Shape B cutover deletes this copy
// along with the shim. It differs from the original in SIX places:
// (1) the require() below: on-device this file lives at
// /usr/share/sevyn/app-build/react-native.js, next to
// renderer/sevyn-renderer.js, so the renderer is required by the
// toolchain layout, not by the repo layout. (2) The three `class`
// declarations (NativeEventEmitter; Animated now lives in the
// shared rn-p3.js, also function constructors) are function
// constructors with prototype methods: Hermes 0.13 has
// no `class` syntax at all, and Metro's Babel downlevels it for
// Tokrah while esbuild at target es2019 preserves it — the classes
// were the three hermesc errors the app-build test caught in this PR.
// (3) Lists: FlatList/SectionList/VirtualizedList + @legendapp/list
// share list-scroll.js (windowed virtualization) with the Tokrah
// shim — identical copy staged next to this file. (4) P1-B:
// SafeAreaView and Button are real here (View + top-bar
// inset; Pressable + Text) while the Tokrah original still leaves
// them to the Proxy null stub — the user-app toolchain is P1-B's
// scope, and Tokrah adopts them when a Tokrah flow needs them.
// (5) P2 Appearance: the Tokrah copy shares shim/appearance.js
// state with its registry stubs; this copy is staged on-device
// without stubs/appearance.js beside it, so its Appearance
// fallback is plain "light" with no forwarding (see
// appearanceFallbackScheme). Platform/Dimensions/Keyboard/
// StatusBar are identical in both copies. (6) P3 core path: this
// copy requires ./stubs/rn-p3.js, the Tokrah copy ./rn-p3.js
// (byte-identical files; image staging copies rn-p3*.js).
//
// Implements the React Native API surface Tokrah's mount path uses,
// backed by the v2 renderer's host components (View/Text/Image/
// Pressable/ScrollView/TextInput — the same string tags the stock
// apps use; see v2/apps/src/host.ts). Anything the renderer does not
// implement is a functional stub: it renders as the closest host
// component (or nothing) and never throws at load or call time, so
// Tokrah's code can mount. Real behaviour for a surface lands when a
// flow needs it — the harness's next crash decides what that is.
//
// A Proxy fallback covers exports the shim forgot: any unknown named
// import resolves to a stub function (a component that renders null),
// so a missing export is a visible gap, never a load failure.
const renderer = require("./renderer/sevyn-renderer.js");
const React = require("react");
// RN P3 shared core (byte-identical copies in app-build/stubs +
// tokrah/shim): AccessibilityInfo, LayoutAnimation, Vibration,
// ToastAndroid, PermissionsAndroid, BackHandler, I18nManager,
// codegen, Animated, PanResponder, Clipboard, real-or-loud
// components. This file wires it to the reconciler renderer.
const p3 = require("./stubs/rn-p3.js");
const rnCoreLib = require("./stubs/rn-core.js");
const rnComplete = require("./stubs/rn-complete.js").createRnComplete({
  getColorScheme: () => Appearance.getColorScheme(),
  isHighContrast: () => p3.accessibilityState().highContrast,
  presentDialog: (kind, payload) => p1PresentDialog(kind, payload),
});
// RN unstable virtual-collection exports (Track 4): shared
// rn-virtual.js, byte-identical in both copies.
const rnVirtual = require("./stubs/rn-virtual.js").createRnVirtual(React, {
  getWindowSize: () => ({ width: windowWidth(), height: windowHeight() }),
});

// ---------------------------------------------------------------- AppRegistry
const registered = new Map();
let wrapperProvider = null;
const AppRegistry = {
  registerComponent(name, getComponent) {
    registered.set(name, getComponent);
    return name;
  },
  getComponent(name) {
    return registered.get(name);
  },
  setWrapperComponentProvider(provider) {
    wrapperProvider = provider;
  },
  runApplication(name, { initialProps = {} } = {}) {
    const getComponent = registered.get(name);
    if (!getComponent) throw new Error(`AppRegistry: no component '${name}'`);
    let Component = getComponent();
    if (wrapperProvider) {
      const Wrap = wrapperProvider({ appKey: name });
      const Inner = Component;
      Component = (props) =>
        React.createElement(Wrap, null, React.createElement(Inner, props));
    }
    renderer.render(React.createElement(Component, initialProps), {
      width: windowWidth(),
      height: windowHeight(),
      backgroundColor: "#f9fafb",
    });
    return { rootTag: 1 };
  },
};

// Window size: the host publishes its real window on Sevyn.width /
// Sevyn.height (the headless Tokrah runs use a taller window so the
// login screen fits without scrolling). The Node harness has no
// Sevyn global, so fall back to the default 800x500 window.
function windowWidth() {
  const s = typeof Sevyn !== "undefined" ? Sevyn : null;
  return s && typeof s.width === "number" ? s.width : 800;
}
function windowHeight() {
  const s = typeof Sevyn !== "undefined" ? Sevyn : null;
  return s && typeof s.height === "number" ? s.height : 500;
}

// ---------------------------------------------------------------- StyleSheet
function flattenStyle(style) {
  if (style == null) return {};
  if (Array.isArray(style)) {
    const out = {};
    for (const s of style) Object.assign(out, flattenStyle(s));
    return out;
  }
  return style;
}
const StyleSheet = {
  create(styles) {
    return styles;
  },
  flatten: flattenStyle,
  compose(a, b) {
    return [flattenStyle(a), flattenStyle(b)];
  },
  hairlineWidth: 1,
  absoluteFill: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0 },
  absoluteFillObject: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0 },
};

// ---------------------------------------------------------------- P2 modules
// Platform / Dimensions / PixelRatio / Appearance (RN P2, with
// StatusBar + Keyboard below): real host-backed behaviour where
// the host publishes a signal, honest defaults off-host. Host
// signals read: Sevyn.width/height (window), Sevyn.screenWidth/
// screenHeight, Sevyn.scale (or Sevyn.devicePixelRatio, or the JS
// devicePixelRatio global), Sevyn.fontScale, Sevyn.colorScheme,
// Sevyn.version/osVersion, Sevyn.isPad/isTV/formFactor,
// Sevyn.statusBarHeight, Sevyn.safeAreaInsets,
// Sevyn.keyboardVisible/keyboardHeight/keyboardMetrics, Sevyn.blur,
// Sevyn.setStatus, and the `mode` setting via
// `sevyn settings get mode` (the same setting the shell and the
// system apps read; dark is its on-device default, so a host that
// answers exec reports dark until the user picks light). Where the
// host publishes nothing (Node harness, older host) the defaults
// are the long-standing shim values: 800x500, scale 1, light, no
// keyboard, status bar height 0 — never a fabricated device.
// Change events are polled (the host has no JS event channel for
// these yet): dimensions/keyboard every 250ms while subscribed,
// appearance every 2s while subscribed. Timers are unref'd and
// stop with the last listener.
function p2Host() {
  return typeof Sevyn !== "undefined" ? Sevyn : null;
}
function p2Positive(value, fallback) {
  return typeof value === "number" && isFinite(value) && value > 0 ? value : fallback;
}
function p2PollTimer(fn, ms) {
  const timer = setInterval(fn, ms);
  if (timer && typeof timer.unref === "function") timer.unref();
  return timer;
}

// ---------------------------------------------------------------- Platform
const Platform = {
  OS: "sevyn",
  select(obj) {
    if (obj == null) return undefined;
    if ("sevyn" in obj) return obj.sevyn;
    if ("native" in obj) return obj.native;
    if ("default" in obj) return obj.default;
    if ("ios" in obj) return obj.ios;
    return obj.android;
  },
};
// Getters, not snapshots: the host may publish version/form factor
// after this module loads, and a window resize must not turn a
// desktop window into a tablet — isPad/isTV come only from host
// form-factor signals, never from window size. Off-host: Version 1,
// isPad/isTV false.
Object.defineProperties(Platform, {
  Version: {
    enumerable: true,
    get() {
      const h = p2Host();
      const v = h ? (h.version !== undefined ? h.version : h.osVersion) : undefined;
      return typeof v === "number" || typeof v === "string" ? v : 1;
    },
  },
  isPad: {
    enumerable: true,
    get() {
      const h = p2Host();
      return !!(h && (h.isPad === true || h.formFactor === "tablet"));
    },
  },
  isTV: {
    enumerable: true,
    get() {
      const h = p2Host();
      return !!(h && (h.isTV === true || h.formFactor === "tv"));
    },
  },
  isVision: {
    enumerable: true,
    get() {
      const h = p2Host();
      return !!(h && h.formFactor === "vision");
    },
  },
  isMacCatalyst: {
    enumerable: true,
    get() {
      return false;
    },
  },
  isTesting: {
    enumerable: true,
    get() {
      return false;
    },
  },
  isDisableAnimations: {
    enumerable: true,
    get() {
      return false;
    },
  },
  constants: {
    enumerable: true,
    get() {
      return {
        isTesting: false,
        isDisableAnimations: false,
        // The API level this shim targets (the vendored RN tree).
        reactNativeVersion: { major: 0, minor: 88, patch: 1, prerelease: null },
        forceTouchAvailable: false,
        osVersion: String(Platform.Version),
        systemName: "SevynOS",
        interfaceIdiom: Platform.isPad ? "pad" : Platform.isTV ? "tv" : "desktop",
        isMacCatalyst: false,
      };
    },
  },
});

// ---------------------------------------------------------------- Dimensions
function displayScale() {
  const h = p2Host();
  if (h) {
    const fromHost = p2Positive(h.scale, 0) || p2Positive(h.devicePixelRatio, 0);
    if (fromHost) return fromHost;
  }
  return p2Positive(typeof devicePixelRatio !== "undefined" ? devicePixelRatio : 0, 1);
}
function displayFontScale() {
  const h = p2Host();
  return h ? p2Positive(h.fontScale, 1) : 1;
}
function dimensionValue(dim) {
  const h = p2Host();
  const screen = dim === "screen";
  return {
    width: screen && h ? p2Positive(h.screenWidth, windowWidth()) : windowWidth(),
    height: screen && h ? p2Positive(h.screenHeight, windowHeight()) : windowHeight(),
    scale: displayScale(),
    fontScale: displayFontScale(),
  };
}
const dimensionListeners = new Set();
let dimensionTimer = null;
let dimensionSnapshot = null;
function dimensionKey(value) {
  return [value.width, value.height, value.scale, value.fontScale].join("x");
}
function pollDimensions() {
  const win = dimensionValue("window");
  const key = dimensionKey(win) + "|" + dimensionKey(dimensionValue("screen"));
  if (key === dimensionSnapshot) return;
  dimensionSnapshot = key;
  const event = { window: win, screen: dimensionValue("screen") };
  dimensionListeners.forEach((fn) => {
    try {
      fn(event);
    } catch {}
  });
}
// Dimensions.set (vendored): native didUpdateDimensions payload;
// physical-pixel payloads convert by scale, screen defaults to
// window, change fires except on the first set. An explicit set
// overrides host polling until the host value changes again.
let dimensionOverride = null;
let dimensionOverrideHostKey = null;
let dimensionsInitialized = false;
const Dimensions = {
  get(dim) {
    if (dim !== "window" && dim !== "screen")
      throw new Error("No dimension set for key " + dim);
    if (dimensionOverride) {
      const hostKey =
        dimensionKey(dimensionValue("window")) +
        "|" +
        dimensionKey(dimensionValue("screen"));
      if (hostKey === dimensionOverrideHostKey) return dimensionOverride[dim];
      dimensionOverride = null;
      dimensionOverrideHostKey = null;
    }
    return dimensionValue(dim);
  },
  set(dims) {
    const payload = dims || {};
    let win = payload.window;
    let screen = payload.screen;
    if (payload.windowPhysicalPixels) {
      const pp = payload.windowPhysicalPixels;
      win = {
        width: pp.width / pp.scale,
        height: pp.height / pp.scale,
        scale: pp.scale,
        fontScale: pp.fontScale,
      };
    }
    if (payload.screenPhysicalPixels) {
      const pp = payload.screenPhysicalPixels;
      screen = {
        width: pp.width / pp.scale,
        height: pp.height / pp.scale,
        scale: pp.scale,
        fontScale: pp.fontScale,
      };
    } else if (screen == null) {
      screen = win;
    }
    if (!win) throw new Error("Dimensions.set requires window dimensions");
    dimensionOverride = { window: win, screen };
    dimensionOverrideHostKey =
      dimensionKey(dimensionValue("window")) +
      "|" +
      dimensionKey(dimensionValue("screen"));
    if (dimensionsInitialized) {
      const event = { window: win, screen };
      dimensionListeners.forEach((fn) => {
        try {
          fn(event);
        } catch {}
      });
    } else {
      dimensionsInitialized = true;
    }
  },
  addEventListener(type, fn) {
    if (type !== "change")
      throw new Error('Trying to subscribe to unknown event: "' + type + '"');
    if (typeof fn === "function") {
      dimensionListeners.add(fn);
      if (dimensionTimer === null) {
        dimensionSnapshot =
          dimensionKey(dimensionValue("window")) +
          "|" +
          dimensionKey(dimensionValue("screen"));
        dimensionTimer = p2PollTimer(pollDimensions, 250);
      }
    }
    return {
      remove() {
        Dimensions.removeEventListener(type, fn);
      },
    };
  },
  removeEventListener(type, fn) {
    if (type !== "change") return;
    dimensionListeners.delete(fn);
    if (dimensionListeners.size === 0 && dimensionTimer !== null) {
      clearInterval(dimensionTimer);
      dimensionTimer = null;
      dimensionSnapshot = null;
    }
  },
};
const PixelRatio = {
  get: () => displayScale(),
  // Vendored: fontScale || PixelRatio.get().
  getFontScale: () => Dimensions.get("window").fontScale || displayScale(),
  getPixelSizeForLayoutSize: (n) => Math.round(n * displayScale()),
  roundToNearestPixel: (n) => Math.round(n * displayScale()) / displayScale(),
};
function useWindowDimensions() {
  const [dims, setDims] = React.useState(() => Dimensions.get("window"));
  React.useEffect(() => {
    setDims(Dimensions.get("window"));
    const sub = Dimensions.addEventListener("change", (event) => {
      setDims(event.window);
    });
    return () => sub.remove();
  }, []);
  return dims;
}

// ---------------------------------------------------------------- Appearance
// App-build divergence: this copy is staged on-device without
// stubs/appearance.js beside it (image staging copies a named
// stubs subset), so it cannot share the Tokrah registry state —
// the fallback is plain "light" and setColorScheme forwards
// nowhere. The Tokrah copy reads/forwards its shared
// appearance.js state instead.
function appearanceFallbackScheme() {
  return "light";
}
function appearanceForwardSetColorScheme() {}

// Effective scheme: app override (setColorScheme) > host system
// scheme (Sevyn.colorScheme, else the `mode` setting read via exec
// and cached 2s — getColorScheme is called on render paths, so it
// must not spawn the CLI every time; the system apps read the same
// setting the same synchronous way on mount) > fallback. The
// fallback/forward pair is the one documented divergence between
// ---------------------------------------------------------------- Appearance
// App-build divergence: this copy is staged on-device without
// stubs/appearance.js beside it (image staging copies a named
// stubs subset), so it cannot share the Tokrah registry state —
// the fallback is plain "light" and setColorScheme forwards
// nowhere. The Tokrah copy reads/forwards its shared
// appearance.js state instead.
function appearanceFallbackScheme() {
  return "light";
}
function appearanceForwardSetColorScheme() {}

// Effective scheme: app override (setColorScheme) > host system
// scheme (Sevyn.colorScheme, else the `mode` setting read via exec
// and cached 2s — getColorScheme is called on render paths, so it
// must not spawn the CLI every time; the system apps read the same
// setting the same synchronous way on mount) > fallback. The
// fallback/forward pair is the one documented divergence between
// the two copies of this file (see appearanceFallbackScheme below).
let appearanceOverride = null;
let appearanceSystem = null;
let appearanceExecAt = 0;
let appearanceExecPending = false;
const appearanceListeners = new Set();
let appearanceTimer = null;
let appearanceNotified = null;
function normalizeColorScheme(value) {
  if (typeof value !== "string") return null;
  const scheme = value.trim().toLowerCase();
  return scheme === "dark" || scheme === "light" ? scheme : null;
}
function effectiveColorScheme() {
  return appearanceOverride || appearanceSystem || appearanceFallbackScheme();
}
function appearanceNotifyIfChanged() {
  const scheme = effectiveColorScheme();
  if (scheme === appearanceNotified) return;
  appearanceNotified = scheme;
  const preferences = { colorScheme: scheme };
  appearanceListeners.forEach((fn) => {
    try {
      fn(preferences);
    } catch {}
  });
}
function parseModeExec(raw) {
  const text = String(raw == null ? "" : raw);
  const nl = text.indexOf("\n");
  const code = nl >= 0 ? parseInt(text.slice(0, nl), 10) : -1;
  const out = nl >= 0 ? text.slice(nl + 1) : "";
  const match = out.match(/(?:^|\s)mode[=:][ ]?([^\s]+)/);
  if (code !== 0 || !match) return null;
  // The mode setting's own rule (apps theme.ts): light stays light,
  // anything else is the dark default.
  return match[1] === "light" ? "light" : "dark";
}
function refreshAppearance(force) {
  const h = p2Host();
  if (!h) return;
  const direct = normalizeColorScheme(h.colorScheme);
  if (direct) {
    appearanceSystem = direct;
    appearanceNotifyIfChanged();
    return;
  }
  const now = Date.now();
  if (!force && now - appearanceExecAt < 2000) return;
  if (typeof h.exec === "function") {
    appearanceExecAt = now;
    try {
      const scheme = parseModeExec(h.exec("sevyn settings get mode"));
      if (scheme) appearanceSystem = scheme;
    } catch {}
    appearanceNotifyIfChanged();
    return;
  }
  if (typeof h.execAsync === "function" && !appearanceExecPending) {
    appearanceExecAt = now;
    appearanceExecPending = true;
    Promise.resolve(h.execAsync("sevyn settings get mode"))
      .then((raw) => {
        const scheme = parseModeExec(raw);
        if (scheme) appearanceSystem = scheme;
      })
      .catch(() => {})
      .then(() => {
        appearanceExecPending = false;
        appearanceNotifyIfChanged();
      });
  }
}
const Appearance = {
  getColorScheme() {
    refreshAppearance(false);
    return effectiveColorScheme();
  },
  setColorScheme(scheme) {
    // "dark"/"light" pin an app override; "auto"/"unspecified" (or
    // anything else) clears it back to the system scheme.
    appearanceOverride = normalizeColorScheme(scheme);
    appearanceForwardSetColorScheme(scheme);
    appearanceNotifyIfChanged();
  },
  addChangeListener(fn) {
    if (typeof fn === "function") {
      refreshAppearance(false);
      appearanceNotified = effectiveColorScheme();
      appearanceListeners.add(fn);
      if (appearanceTimer === null)
        appearanceTimer = p2PollTimer(() => refreshAppearance(true), 2000);
    }
    return {
      remove() {
        Appearance.removeChangeListener(fn);
      },
    };
  },
  removeChangeListener(fn) {
    appearanceListeners.delete(fn);
    if (appearanceListeners.size === 0 && appearanceTimer !== null) {
      clearInterval(appearanceTimer);
      appearanceTimer = null;
    }
  },
};
function useColorScheme() {
  const [scheme, setScheme] = React.useState(() => Appearance.getColorScheme());
  React.useEffect(() => {
    setScheme(Appearance.getColorScheme());
    const sub = Appearance.addChangeListener((preferences) => {
      setScheme(preferences.colorScheme);
    });
    return () => sub.remove();
  }, []);
  return scheme;
}

function stubFn(name) {
  const fn = () => undefined;
  // Non-enumerable: Object.keys() on a stub must be [] — expo-modules-
  // core enumerates NativeUnimoduleProxy.exportedMethods at load, and
  // an enumerable marker property made it iterate a phantom module
  // whose .forEach is not a function.
  Object.defineProperty(fn, "__sevynStub", { value: name, enumerable: false });
  return fn;
}

// One native module stand-in: property access returns a no-op
// function, so `NativeModules.Foo.bar()` never throws at load or
// call time.
function makeNativeModuleProxy(moduleName) {
  return new Proxy(
    {},
    {
      get(_t2, prop) {
        if (prop === "__esModule" || (typeof prop === "string" && prop.startsWith("$$")))
          return undefined;
        return stubFn(`NativeModules.${String(moduleName)}.${String(prop)}`);
      },
    },
  );
}

// NativeModules (RN P3): P3 special modules are real; anything
// else is the loud unknown-module proxy (S1) — property access is
// safe for load-time enumeration, calls reject with
// ERR_SEVYNOS_UNSUPPORTED, money/auth hard-throws. The old proxy
// resolved every call to undefined (silent fake success).
let rnCore = null;
function coreSpecialModule(name) {
  if (!rnCore) return null;
  switch (name) {
    case "DeviceInfo":
    case "NativeDeviceInfo":
      return rnCore.deviceInfoModule();
    case "PlatformConstants":
      return rnCore.platformConstantsModule();
    case "UIManager":
      return UIManager;
    default:
      return null;
  }
}
const NativeModules = new Proxy(
  {},
  {
    get(_t, moduleName) {
      if (moduleName === "__esModule") return undefined;
      if (typeof moduleName !== "string") return undefined;
      return (
        coreSpecialModule(moduleName) ||
        p3.specialTurboModule(moduleName) ||
        p3.unknownModule(moduleName)
      );
    },
    has(_t, moduleName) {
      // Feature detection must not claim every module exists:
      // only real special modules answer true.
      return !!(
        typeof moduleName === "string" &&
        (coreSpecialModule(moduleName) || p3.specialTurboModule(moduleName))
      );
    },
    ownKeys() {
      return [
        "DeviceInfo",
        "NativeDeviceInfo",
        "PlatformConstants",
        "UIManager",
        "Networking",
        "Clipboard",
        "Vibration",
        "ToastAndroid",
        "AccessibilityInfo",
        "I18nManager",
        "PermissionsAndroid",
        "DevMenu",
        "DevSettings",
        "SettingsManager",
        "PushNotificationManager",
        "AlertManager",
        "ActionSheetManager",
        "ShareModule",
        "LinkingManager",
        "AppState",
        "KeyboardObserver",
        "Appearance",
      ].filter((name) => coreSpecialModule(name) || p3.specialTurboModule(name));
    },
    getOwnPropertyDescriptor(_t, moduleName) {
      if (typeof moduleName !== "string") return undefined;
      const mod = coreSpecialModule(moduleName) || p3.specialTurboModule(moduleName);
      if (!mod) return undefined;
      return { enumerable: true, configurable: true, value: mod };
    },
  },
);

// NativeEventEmitter (Track 3): real emitter over the shared
// device bus with the native counting surface — the old stub
// accepted listeners and never fired them.
const NativeEventEmitter = rnCoreLib.NativeEventEmitter;

// UIManager (Track 3): shared factory — measure family with real
// relative layout, view-manager config, JS-responder tracking,
// layout-animation forwarding; paper mount APIs loud.
const UIManager = rnCoreLib.createUIManager({
  measureInstance: (node, cb) =>
    typeof renderer.measureInstance === "function"
      ? renderer.measureInstance(node, cb)
      : false,
  dispatchCommand: (tag, command, args) =>
    typeof renderer.dispatchCommand === "function"
      ? renderer.dispatchCommand(tag, command, args)
      : false,
  findSubviewIn:
    typeof renderer.findSubviewIn === "function"
      ? (node, point, cb) => renderer.findSubviewIn(node, point, cb)
      : null,
  hostComponents: p3.HOST_COMPONENTS,
  paperCreateView: (tag, name, root, props) =>
    typeof renderer.paperCreateView === "function"
      ? renderer.paperCreateView(tag, name, root, props)
      : false,
  paperUpdateView: (tag, name, props) =>
    typeof renderer.paperUpdateView === "function"
      ? renderer.paperUpdateView(tag, name, props)
      : false,
  paperSetChildren: (tag, tags) =>
    typeof renderer.paperSetChildren === "function"
      ? renderer.paperSetChildren(tag, tags)
      : false,
  paperManageChildren: (tag, mf, mt, add, at, rm) =>
    typeof renderer.paperManageChildren === "function"
      ? renderer.paperManageChildren(tag, mf, mt, add, at, rm)
      : false,
  sendAccessibilityEvent: (tag, type) =>
    typeof renderer.paperSendAccessibilityEvent === "function"
      ? renderer.paperSendAccessibilityEvent(tag, type)
      : false,
  setJSResponder: (tag) =>
    typeof renderer.setJSResponder === "function" ? renderer.setJSResponder(tag) : false,
  layoutAnimation: {
    configureNext: (config, onEnd, onFail) =>
      LayoutAnimation.configureNext(config, onEnd, onFail),
    setEnabled: (enabled) => LayoutAnimation.setEnabled(enabled),
  },
});
const findNodeHandle = (node) => {
  if (typeof node === "number") return node;
  if (!node || typeof node !== "object") return null;
  if (typeof node.yogaId === "number") return node.yogaId;
  if (typeof node._nativeTag === "number") return node._nativeTag;
  if (typeof node.nativeTag === "number") return node.nativeTag;
  if (typeof node.tag === "number") return node.tag;
  if (node.current && node.current !== node) return findNodeHandle(node.current);
  return null;
};

// ---------------------------------------------------------------- P1 modules
// Alert / Share / Linking / AppState (RN P1 modules, 2026-12-27).
// Alert and Share present in the system dialog window
// (`sevyn dialog request alert|share`, AlertShareDialog in the
// dialog bundle): the request crosses as base64 JSON through the
// CLI file exchange in sevyn.c and the user's choice is polled
// back — the exec bridge caps one call at 10 s, so no call blocks
// on the user. Closing the dialog window unanswered is a
// dismissal (cancel/dismissedAction), never a fabricated press.
// Off-host (no Sevyn exec) Alert/Share fail loudly instead of the
// old log-only Alert and fake-dismissed Share. Named limits: the
// dialog exchange needs the cli.exec permission (the same gate
// Linking/fetch already live under); one alert and one share
// sheet at a time system-wide (busy requests queue and retry);
// Share targets are Copy and Open-in-Browser only.
const p1B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function p1EncodePayload(value) {
  const json = JSON.stringify(value);
  const bytes = [];
  for (let i = 0; i < json.length; i++) {
    let code = json.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < json.length) {
      const next = json.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
        bytes.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f),
        );
      } else {
        bytes.push(0xef, 0xbf, 0xbd);
      }
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += p1B64[a >> 2];
    out += p1B64[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? p1B64[((b & 15) << 2) | (c >> 6)] : "=";
    out += i + 2 < bytes.length ? p1B64[c & 63] : "=";
  }
  return out;
}
function p1DecodePayload(b64) {
  const bytes = [];
  let acc = 0;
  let accBits = 0;
  for (let i = 0; i < b64.length; i++) {
    const ch = b64[i];
    if (ch === "=") break;
    const v = p1B64.indexOf(ch);
    if (v < 0) continue;
    acc = (acc << 6) | v;
    accBits += 6;
    if (accBits >= 8) {
      accBits -= 8;
      bytes.push((acc >> accBits) & 0xff);
    }
  }
  let json = "";
  for (let i = 0; i < bytes.length;) {
    const a = bytes[i];
    if (a < 0x80) {
      json += String.fromCharCode(a);
      i += 1;
    } else if ((a & 0xe0) === 0xc0 && i + 1 < bytes.length) {
      json += String.fromCharCode(((a & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
      i += 2;
    } else if ((a & 0xf0) === 0xe0 && i + 2 < bytes.length) {
      json += String.fromCharCode(
        ((a & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f),
      );
      i += 3;
    } else if ((a & 0xf8) === 0xf0 && i + 3 < bytes.length) {
      const code =
        ((a & 0x07) << 18) |
        ((bytes[i + 1] & 0x3f) << 12) |
        ((bytes[i + 2] & 0x3f) << 6) |
        (bytes[i + 3] & 0x3f);
      const c = code - 0x10000;
      json += String.fromCharCode(0xd800 + (c >> 10), 0xdc00 + (c & 0x3ff));
      i += 4;
    } else {
      json += "�";
      i += 1;
    }
  }
  return JSON.parse(json);
}
function p1Host() {
  return typeof Sevyn !== "undefined" ? Sevyn : null;
}
function p1Exec(command) {
  const h = p1Host();
  const run =
    h && typeof h.execAsync === "function"
      ? h.execAsync
      : h && typeof h.exec === "function"
        ? h.exec
        : null;
  if (!run) return Promise.reject(p1Unsupported("SevynOS host"));
  return Promise.resolve(run(command)).then((raw) => {
    const text = String(raw == null ? "" : raw);
    const nl = text.indexOf("\n");
    return {
      code: nl >= 0 ? parseInt(text.slice(0, nl), 10) : 1,
      out: nl >= 0 ? text.slice(nl + 1).trim() : text.trim(),
    };
  });
}
function p1Unsupported(what) {
  const error = new Error(
    "[SevynOS unsupported] " + what + " is not available here; it did not run.",
  );
  error.code = "ERR_SEVYNOS_UNSUPPORTED";
  return error;
}
let p1DialogCounter = 0;
const p1DialogChains = { alert: Promise.resolve(), share: Promise.resolve() };
// Present one system dialog; resolves the answer object, or null
// when the user closed the window unanswered (dismissal). Rejects
// loudly when the dialog cannot be presented at all.
function p1PresentDialog(kind, payload) {
  const run = () =>
    new Promise((resolve, reject) => {
      if (!p1Host()) {
        reject(p1Unsupported(kind === "alert" ? "Alert" : "Share"));
        return;
      }
      const id =
        kind + "-" + Date.now().toString(36) + "-" + (++p1DialogCounter).toString(36);
      const encoded = p1EncodePayload(payload);
      if (encoded.length > 16384) {
        reject(new Error("Alert/Share payload too large for the system dialog"));
        return;
      }
      let busyRetries = 0;
      const request = () => {
        p1Exec("sevyn dialog request " + kind + " " + id + " " + encoded).then(
          ({ code, out }) => {
            if (code === 3 || out === "busy") {
              // Another app's dialog is up: queue behind it.
              if (++busyRetries > 120) {
                reject(new Error("System dialog stayed busy; alert not shown"));
                return;
              }
              setTimeout(request, 500);
              return;
            }
            if (code !== 0) {
              reject(
                new Error(
                  "System dialog could not open (sevyn dialog request exit " +
                    code +
                    (out ? ": " + out : "") +
                    ")",
                ),
              );
              return;
            }
            poll();
          },
          reject,
        );
      };
      const poll = () => {
        p1Exec("sevyn dialog poll " + kind + " " + id).then(({ code, out }) => {
          if (code !== 0) {
            reject(new Error("System dialog poll failed (exit " + code + ")"));
            return;
          }
          if (out === "pending") {
            setTimeout(poll, 300);
            return;
          }
          if (out === "dismissed" || out === "") {
            resolve(null);
            return;
          }
          try {
            resolve(p1DecodePayload(out));
          } catch (e) {
            reject(e);
          }
        }, reject);
      };
      request();
    });
  const result = p1DialogChains[kind].then(run, run);
  // Keep the chain alive past failures so later alerts still show.
  p1DialogChains[kind] = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}
// AppState (RN P1): real state from host signals, polled while
// anyone listens (the P2 Keyboard pattern). Minimized window =
// background; another app focused (shell.focusedApp, needs the
// status.read permission to read) = inactive; otherwise active.
// Without status.read the focus distinction is unavailable and an
// unfocused-but-visible app still reports active — a named limit,
// not a fabricated event stream. memoryWarning never fires (no
// host signal). Off-host: active, no events fabricated.
function p1AppStateCurrent() {
  const h = p1Host();
  if (!h) return "active";
  if (h.windowState === "minimized") return "background";
  try {
    if (typeof h.getStatus === "function" && h.appId) {
      const focused = h.getStatus()["shell.focusedApp"];
      if (focused && focused !== h.appId) return "inactive";
    }
  } catch {}
  return "active";
}
const Alert = {
  alert: (title, message, buttons, options) => {
    Alert.prompt(title, message, buttons, "default", undefined, undefined, options);
  },
  prompt: (
    title,
    message,
    callbackOrButtons,
    type,
    defaultValue,
    keyboardType,
    options,
  ) => {
    let callbacks = [];
    let buttonDefs = [];
    if (typeof callbackOrButtons === "function") {
      callbacks = [callbackOrButtons];
      buttonDefs = [{ text: "OK" }];
    } else if (Array.isArray(callbackOrButtons) && callbackOrButtons.length > 0) {
      callbacks = callbackOrButtons.map((b) => b && b.onPress);
      buttonDefs = callbackOrButtons.map((b) => ({
        text: (b && b.text) || "OK",
        style: b && b.style,
        isPreferred: !!(b && b.isPreferred),
      }));
    } else {
      buttonDefs = [{ text: "OK" }];
    }
    const cancelIndex = buttonDefs.findIndex((b) => b.style === "cancel");
    p1PresentDialog("alert", {
      title: title == null ? "" : String(title),
      message: message == null ? "" : String(message),
      buttons: buttonDefs,
      type: type || "default",
      defaultValue: defaultValue == null ? "" : String(defaultValue),
      keyboardType: keyboardType || undefined,
      userInterfaceStyle:
        options && options.userInterfaceStyle ? options.userInterfaceStyle : undefined,
    }).then(
      (answer) => {
        if (answer === null) {
          // Window closed unanswered: the cancel button if there
          // is one, else onDismiss — never a fabricated OK.
          if (cancelIndex >= 0 && callbacks[cancelIndex]) callbacks[cancelIndex]("");
          else if (options && typeof options.onDismiss === "function")
            options.onDismiss();
          return;
        }
        const cb = callbacks[answer.index];
        if (cb) cb(answer.value == null ? "" : String(answer.value));
      },
      (error) => {
        // Loud, not silent: the old Alert only logged the title
        // and the button callback never fired.
        if (typeof console !== "undefined" && console.error)
          console.error("[SevynOS] Alert not shown: " + error.message);
        if (p1Host() && p1Host().log) p1Host().log("[alert-failed] " + error.message);
      },
    );
  },
};
// Linking (S4): real deep-link delivery over the host registry
// (`sevyn open`): http(s) opens in the Browser, a scheme an installed
// app declared in its manifest "schemes" routes to that app (queued +
// launched), unregistered schemes reject honestly. Initial URL and
// "url" events drain this app's queue; listeners poll while any exist.
// Off device: http(s) canOpenURL is true, initial is null, openURL
// rejects for non-http schemes — no fabricated delivery.
const linkingListeners = new Set();
let linkingInitialURL = null;
let linkingInitialResolved = false;
let linkingPollTimer = null;
function linkingHost() {
  return typeof Sevyn !== "undefined" ? Sevyn : null;
}
function linkingQuote(s) {
  return (
    '"' +
    String(s)
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\$/g, "\\$")
      .replace(/`/g, "\\`") +
    '"'
  );
}
function linkingExec(command) {
  const h = linkingHost();
  const run =
    h && typeof h.execAsync === "function"
      ? h.execAsync
      : h && typeof h.exec === "function"
        ? h.exec
        : null;
  if (!run) return Promise.reject(new Error("SevynOS host unavailable"));
  return Promise.resolve(run(command)).then((raw) => {
    const text = String(raw == null ? "" : raw);
    const nl = text.indexOf("\n");
    const code = nl >= 0 ? parseInt(text.slice(0, nl), 10) : 1;
    const out = nl >= 0 ? text.slice(nl + 1).trim() : text;
    if (code !== 0) {
      let reason = out;
      try {
        const parsed = JSON.parse(out);
        if (parsed && parsed.error) reason = parsed.error;
      } catch {}
      throw new Error(reason || "sevyn open failed");
    }
    try {
      return JSON.parse(out);
    } catch {
      return null;
    }
  });
}
function linkingDrain() {
  const h = linkingHost();
  if (!h || !h.appId) return Promise.resolve();
  return linkingExec("sevyn open poll --app " + linkingQuote(h.appId))
    .then((reply) => {
      const urls = reply && Array.isArray(reply.urls) ? reply.urls : [];
      for (const url of urls) {
        if (!linkingInitialResolved) {
          linkingInitialURL = url;
          linkingInitialResolved = true;
        }
        linkingListeners.forEach((fn) => {
          try {
            fn({ url });
          } catch {}
        });
      }
      linkingInitialResolved = true;
    })
    .catch(() => {
      linkingInitialResolved = true;
    });
}
function linkingValidateURL(url) {
  if (typeof url !== "string")
    throw new TypeError("Invalid URL: should be a string. Was: " + url);
  if (!url) throw new TypeError("Invalid URL: cannot be empty");
  return url;
}
const Linking = {
  openURL: (url) => {
    const target = linkingValidateURL(url);
    if (!linkingHost()) {
      if (!/^https?:\/\//i.test(target))
        return Promise.reject(
          new Error("No SevynOS handler for URL scheme: " + target.split(":")[0]),
        );
      return Promise.reject(new Error("SevynOS host unavailable"));
    }
    return linkingExec("sevyn open " + linkingQuote(target)).then(() => undefined);
  },
  canOpenURL: (url) => {
    const target = linkingValidateURL(url);
    if (/^https?:\/\//i.test(target)) return Promise.resolve(true);
    if (!linkingHost()) return Promise.resolve(false);
    return linkingExec("sevyn open can " + linkingQuote(target))
      .then((reply) => !!(reply && reply.canOpen))
      .catch(() => false);
  },
  getInitialURL: () => linkingDrain().then(() => linkingInitialURL),
  addEventListener: (type, fn) => {
    if (type === "url" && typeof fn === "function") {
      linkingListeners.add(fn);
      linkingDrain();
      if (linkingPollTimer === null) {
        linkingPollTimer = setInterval(linkingDrain, 3000);
        if (linkingPollTimer && typeof linkingPollTimer.unref === "function")
          linkingPollTimer.unref();
      }
    }
    return {
      remove() {
        linkingListeners.delete(fn);
        if (linkingListeners.size === 0 && linkingPollTimer !== null) {
          clearInterval(linkingPollTimer);
          linkingPollTimer = null;
        }
      },
    };
  },
  removeEventListener: (type, fn) => {
    linkingListeners.delete(fn);
  },
  sendIntent: () => Promise.reject(new Error("Unsupported")),
  openSettings: () => {
    const h = linkingHost();
    try {
      if (h && typeof h.setStatus === "function")
        h.setStatus("settings.section", "privacy");
    } catch {}
    return linkingExec("sevyn app launch settings").then(
      () => undefined,
      () => undefined,
    );
  },
};
const Share = {
  sharedAction: "sharedAction",
  dismissedAction: "dismissedAction",
  share: (content, options) => {
    if (typeof content !== "object" || content === null)
      throw new TypeError("Content to share must be a valid object");
    if (typeof content.url !== "string" && typeof content.message !== "string")
      throw new TypeError("At least one of URL or message is required");
    const opts = options || {};
    if (typeof opts !== "object") throw new TypeError("Options must be a valid object");
    return p1PresentDialog("share", {
      title: typeof content.title === "string" ? content.title : undefined,
      message: typeof content.message === "string" ? content.message : undefined,
      url: typeof content.url === "string" ? content.url : undefined,
      subject: typeof opts.subject === "string" ? opts.subject : undefined,
      dialogTitle: typeof opts.dialogTitle === "string" ? opts.dialogTitle : undefined,
      excludedActivityTypes: Array.isArray(opts.excludedActivityTypes)
        ? opts.excludedActivityTypes
        : undefined,
    }).then((answer) => {
      if (answer === null || answer.action !== "sharedAction")
        return { action: "dismissedAction", activityType: null };
      return {
        action: "sharedAction",
        activityType: answer.activityType == null ? null : answer.activityType,
      };
    });
  },
};
// ActionSheetIOS (RN system track): options sheet rides the same
// system dialog as Alert (cancel/destructive/disabled honoured);
// share sheet rides Share. Dismissal reports the cancel index,
// never a fabricated choice.
const ActionSheetIOS = {
  showActionSheetWithOptions: (options, callback) => {
    const o = options || {};
    const labels = Array.isArray(o.options) ? o.options : [];
    const destructive = new Set(
      o.destructiveButtonIndices ||
        (typeof o.destructiveButtonIndex === "number" ? [o.destructiveButtonIndex] : []),
    );
    const disabled = new Set(o.disabledButtonIndices || []);
    p1PresentDialog("alert", {
      title: o.title == null ? "" : String(o.title),
      message: o.message == null ? "" : String(o.message),
      buttons: labels.map((label, i) => ({
        text: String(label),
        style:
          o.cancelButtonIndex === i
            ? "cancel"
            : destructive.has(i)
              ? "destructive"
              : undefined,
        disabled: disabled.has(i),
      })),
      type: "default",
      userInterfaceStyle: o.userInterfaceStyle || undefined,
    }).then(
      (answer) => {
        if (typeof callback !== "function") return;
        if (answer === null) {
          callback(typeof o.cancelButtonIndex === "number" ? o.cancelButtonIndex : -1);
          return;
        }
        callback(answer.index);
      },
      (error) => {
        if (typeof console !== "undefined" && console.error)
          console.error("[SevynOS] ActionSheet not shown: " + error.message);
      },
    );
  },
  showShareActionSheetWithOptions: (options, failureCallback, successCallback) => {
    Share.share(options || {}, options || {}).then(
      (result) => {
        if (typeof successCallback === "function")
          successCallback(result.action === "sharedAction", result.activityType);
      },
      (error) => {
        if (typeof failureCallback === "function")
          failureCallback({
            domain: "SevynOS",
            code: error.code || "ERR_SEVYNOS_SHARE",
            message: error.message,
          });
      },
    );
  },
  dismissActionSheet: () => {},
};
const appStateListeners = {
  change: new Set(),
  focus: new Set(),
  blur: new Set(),
  memoryWarning: new Set(),
};
let appStateTimer = null;
let appStateTracked = null;
function appStateListenerCount() {
  return (
    appStateListeners.change.size +
    appStateListeners.focus.size +
    appStateListeners.blur.size +
    appStateListeners.memoryWarning.size
  );
}
function appStateEmit(type, arg) {
  appStateListeners[type].forEach((fn) => {
    try {
      fn(arg);
    } catch {}
  });
}
let appStateMemorySeen = null;
function pollAppState() {
  const h = p1Host();
  const mem =
    h && typeof h.memoryWarningCount === "number"
      ? h.memoryWarningCount
      : h && h.memoryWarning === true
        ? 1
        : 0;
  if (appStateMemorySeen === null) appStateMemorySeen = mem;
  else if (mem !== appStateMemorySeen) {
    appStateMemorySeen = mem;
    appStateEmit("memoryWarning");
  }
  const now = p1AppStateCurrent();
  if (appStateTracked === null) {
    appStateTracked = now;
    return;
  }
  if (now === appStateTracked) return;
  const wasFocused = appStateTracked === "active";
  appStateTracked = now;
  appStateEmit("change", now);
  if (now === "active" && !wasFocused) appStateEmit("focus");
  if (now !== "active" && wasFocused) appStateEmit("blur");
}
function appStateSyncTimer() {
  if (appStateListenerCount() > 0 && appStateTimer === null) {
    appStateTracked = p1AppStateCurrent();
    appStateTimer = setInterval(pollAppState, 250);
    if (appStateTimer && typeof appStateTimer.unref === "function") appStateTimer.unref();
  } else if (appStateListenerCount() === 0 && appStateTimer !== null) {
    clearInterval(appStateTimer);
    appStateTimer = null;
    appStateTracked = null;
  }
}
const AppState = {
  isAvailable: true,
  get currentState() {
    return p1AppStateCurrent();
  },
  addEventListener: (type, handler) => {
    if (!Object.prototype.hasOwnProperty.call(appStateListeners, type))
      throw new Error("Trying to subscribe to unknown event: " + type);
    if (typeof handler === "function") {
      appStateListeners[type].add(handler);
      appStateSyncTimer();
    }
    return {
      remove() {
        appStateListeners[type].delete(handler);
        appStateSyncTimer();
      },
    };
  },
  removeEventListener: (type, handler) => {
    if (appStateListeners[type]) appStateListeners[type].delete(handler);
    appStateSyncTimer();
  },
};
const BackHandler = p3.createBackHandler({
  onHandlersChanged(count) {
    if (typeof renderer.setBackPressHandler === "function") {
      renderer.setBackPressHandler(
        count > 0 ? () => BackHandler.__sevynDispatchBackPress() : null,
      );
    }
  },
});
// Keyboard (RN P2): listeners for the four RN events, driven by
// polling the host's keyboard signal (Sevyn.keyboardVisible /
// keyboardHeight / keyboardMetrics) while anyone is subscribed.
// The host publishes no will-show/will-hide phase, so on a detected
// transition Will fires immediately before Did with the same
// metrics — an approximation, labelled as such. Off-host (or a host
// with no keyboard signal): never visible, metrics() undefined, no
// events fabricated. dismiss() blurs the focused field through the
// host (Sevyn.blur, else Sevyn.dismissKeyboard) when available.
const KEYBOARD_EVENTS = [
  "keyboardWillShow",
  "keyboardDidShow",
  "keyboardWillHide",
  "keyboardDidHide",
  "keyboardWillChangeFrame",
  "keyboardDidChangeFrame",
];
const keyboardListeners = new Map();
let keyboardTimer = null;
let keyboardTrackedVisible = false;
let keyboardTrackedHeight = 0;
function keyboardHostMetrics() {
  const h = p2Host();
  if (!h) return null;
  const raw = h.keyboardMetrics;
  if (raw && typeof raw === "object" && typeof raw.height === "number") {
    return {
      height: raw.height,
      width: p2Positive(raw.width, windowWidth()),
      screenX: typeof raw.screenX === "number" ? raw.screenX : 0,
      screenY:
        typeof raw.screenY === "number" ? raw.screenY : windowHeight() - raw.height,
    };
  }
  if (typeof h.keyboardHeight === "number" && h.keyboardHeight > 0) {
    return {
      height: h.keyboardHeight,
      width: windowWidth(),
      screenX: 0,
      screenY: windowHeight() - h.keyboardHeight,
    };
  }
  return null;
}
function keyboardHostVisible() {
  const h = p2Host();
  if (!h) return false;
  if (typeof h.keyboardVisible === "boolean") return h.keyboardVisible;
  return !!keyboardHostMetrics();
}
function keyboardEvent(metrics) {
  const coords = metrics || {
    height: 0,
    width: windowWidth(),
    screenX: 0,
    screenY: windowHeight(),
  };
  return {
    duration: 0,
    easing: "keyboard",
    startCoordinates: coords,
    endCoordinates: coords,
    isEventFromThisApp: true,
  };
}
function keyboardEmit(type, metrics) {
  const listeners = keyboardListeners.get(type);
  if (!listeners) return;
  const event = keyboardEvent(metrics);
  listeners.forEach((fn) => {
    try {
      fn(event);
    } catch {}
  });
}
function keyboardTransition(visible, metrics) {
  keyboardTrackedVisible = visible;
  keyboardTrackedHeight = visible && metrics ? metrics.height : 0;
  if (visible) {
    keyboardEmit("keyboardWillChangeFrame", metrics);
    keyboardEmit("keyboardWillShow", metrics);
    keyboardEmit("keyboardDidShow", metrics);
    keyboardEmit("keyboardDidChangeFrame", metrics);
  } else {
    keyboardEmit("keyboardWillChangeFrame", metrics);
    keyboardEmit("keyboardWillHide", metrics);
    keyboardEmit("keyboardDidHide", metrics);
    keyboardEmit("keyboardDidChangeFrame", metrics);
  }
}
function pollKeyboard() {
  const visible = keyboardHostVisible();
  const metrics = visible ? keyboardHostMetrics() : null;
  if (visible !== keyboardTrackedVisible) {
    keyboardTransition(visible, metrics);
  } else if (visible && metrics && metrics.height !== keyboardTrackedHeight) {
    // Frame change while visible: RN re-fires DidShow + changeFrame.
    keyboardTrackedHeight = metrics.height;
    keyboardEmit("keyboardWillChangeFrame", metrics);
    keyboardEmit("keyboardDidShow", metrics);
    keyboardEmit("keyboardDidChangeFrame", metrics);
  }
}
function keyboardListenerCount() {
  let count = 0;
  keyboardListeners.forEach((listeners) => {
    count += listeners.size;
  });
  return count;
}
function keyboardSyncTimer() {
  if (keyboardListenerCount() > 0 && keyboardTimer === null) {
    keyboardTrackedVisible = keyboardHostVisible();
    const metrics = keyboardTrackedVisible ? keyboardHostMetrics() : null;
    keyboardTrackedHeight = metrics ? metrics.height : 0;
    keyboardTimer = p2PollTimer(pollKeyboard, 250);
  } else if (keyboardListenerCount() === 0 && keyboardTimer !== null) {
    clearInterval(keyboardTimer);
    keyboardTimer = null;
  }
}
const Keyboard = {
  addListener(type, fn) {
    if (KEYBOARD_EVENTS.indexOf(type) >= 0 && typeof fn === "function") {
      if (!keyboardListeners.has(type)) keyboardListeners.set(type, new Set());
      keyboardListeners.get(type).add(fn);
      keyboardSyncTimer();
    }
    return {
      remove() {
        Keyboard.removeListener(type, fn);
      },
    };
  },
  removeListener(type, fn) {
    const listeners = keyboardListeners.get(type);
    if (listeners) listeners.delete(fn);
    keyboardSyncTimer();
  },
  removeAllListeners(type) {
    if (type) keyboardListeners.delete(type);
    else keyboardListeners.clear();
    keyboardSyncTimer();
  },
  dismiss() {
    const h = p2Host();
    const wasVisible = keyboardTrackedVisible || keyboardHostVisible();
    try {
      if (h && typeof h.blur === "function") h.blur();
      else if (h && typeof h.dismissKeyboard === "function") h.dismissKeyboard();
    } catch {}
    if (wasVisible && keyboardTrackedVisible) keyboardTransition(false, null);
    else keyboardTrackedVisible = false;
  },
  isVisible() {
    return keyboardHostVisible() || keyboardTrackedVisible;
  },
  metrics() {
    if (!Keyboard.isVisible()) return undefined;
    return keyboardHostMetrics() || undefined;
  },
  scheduleLayoutAnimation(event) {
    const e = event || {};
    if (typeof e.duration === "number" && e.duration !== 0) {
      LayoutAnimation.configureNext({
        duration: e.duration,
        update: {
          duration: e.duration,
          type: (e.easing && LayoutAnimation.Types[e.easing]) || "keyboard",
        },
      });
    }
  },
};

// StatusBar (RN P2): renders null, records the requested state,
// and forwards it to the host status channel (Sevyn.setStatus,
// dotted keys like the existing settings.section/ai.overlay keys)
// when available, so the shell can honour it. No host: the state
// is still recorded, nothing is pretended to be painted.
// currentHeight is the host's Sevyn.statusBarHeight, else the top
// safe-area inset, else 0 (a normal window sits below the top bar
// and has no status bar of its own).
const statusBarState = {
  barStyle: "default",
  backgroundColor: undefined,
  hidden: false,
  translucent: false,
  networkActivityIndicatorVisible: false,
  animated: false,
};
const statusBarStack = [];
function applyStatusBar(patch) {
  Object.assign(statusBarState, patch);
  const h = p2Host();
  if (!h || typeof h.setStatus !== "function") return;
  const entries = [
    ["statusBar.barStyle", statusBarState.barStyle],
    [
      "statusBar.backgroundColor",
      statusBarState.backgroundColor == null ? "" : statusBarState.backgroundColor,
    ],
    ["statusBar.hidden", statusBarState.hidden ? "true" : "false"],
    ["statusBar.translucent", statusBarState.translucent ? "true" : "false"],
    [
      "statusBar.networkActivityIndicatorVisible",
      statusBarState.networkActivityIndicatorVisible ? "true" : "false",
    ],
    ["statusBar.animated", statusBarState.animated ? "true" : "false"],
  ];
  for (const [key, value] of entries) {
    try {
      h.setStatus(key, String(value));
    } catch {}
  }
}
function StatusBar(props) {
  const p = props || {};
  React.useEffect(() => {
    const patch = {};
    if (p.barStyle !== undefined) patch.barStyle = p.barStyle;
    if (p.backgroundColor !== undefined) patch.backgroundColor = p.backgroundColor;
    if (p.hidden !== undefined) patch.hidden = !!p.hidden;
    if (p.translucent !== undefined) patch.translucent = !!p.translucent;
    if (p.networkActivityIndicatorVisible !== undefined)
      patch.networkActivityIndicatorVisible = !!p.networkActivityIndicatorVisible;
    if (p.animated !== undefined) patch.animated = !!p.animated;
    if (!Object.keys(patch).length) return undefined;
    const entry = StatusBar.pushStackEntry(patch);
    return () => StatusBar.popStackEntry(entry);
  }, [
    p.barStyle,
    p.backgroundColor,
    p.hidden,
    p.translucent,
    p.networkActivityIndicatorVisible,
    p.animated,
  ]);
  return null;
}
StatusBar.setBarStyle = (style, animated) =>
  applyStatusBar({ barStyle: style, animated: !!animated });
StatusBar.setBackgroundColor = (color, animated) =>
  applyStatusBar({ backgroundColor: color, animated: !!animated });
StatusBar.setHidden = (hidden, animation) =>
  applyStatusBar({
    hidden: !!hidden,
    hiddenAnimation: animation || "none",
    animated: !!animation,
  });
StatusBar.setTranslucent = (translucent) =>
  applyStatusBar({ translucent: !!translucent });
StatusBar.setNetworkActivityIndicatorVisible = (visible) =>
  applyStatusBar({ networkActivityIndicatorVisible: !!visible });
StatusBar.pushStackEntry = (props) => {
  const entry = { ...(props || {}) };
  statusBarStack.push(entry);
  applyStatusBar(entry);
  return entry;
};
StatusBar.popStackEntry = (entry) => {
  const i = statusBarStack.indexOf(entry);
  if (i >= 0) statusBarStack.splice(i, 1);
  // Recompute from defaults + remaining stack (RN semantics).
  const next = {
    barStyle: "default",
    backgroundColor: undefined,
    hidden: false,
    translucent: false,
    networkActivityIndicatorVisible: false,
    animated: false,
  };
  for (const e of statusBarStack) Object.assign(next, e);
  applyStatusBar(next);
};
StatusBar.replaceStackEntry = (entry, props) => {
  const next = { ...(props || {}) };
  const i = statusBarStack.indexOf(entry);
  if (i >= 0) statusBarStack[i] = next;
  else statusBarStack.push(next);
  const merged = {
    barStyle: "default",
    backgroundColor: undefined,
    hidden: false,
    translucent: false,
    networkActivityIndicatorVisible: false,
    animated: false,
  };
  for (const e of statusBarStack) Object.assign(merged, e);
  applyStatusBar(merged);
  return next;
};
Object.defineProperty(StatusBar, "currentHeight", {
  enumerable: true,
  get() {
    const h = p2Host();
    if (h && typeof h.statusBarHeight === "number" && h.statusBarHeight >= 0)
      return h.statusBarHeight;
    const insets = h && h.safeAreaInsets;
    if (insets && typeof insets.top === "number" && insets.top > 0) return insets.top;
    return 0;
  },
});
// Internal record, non-enumerable like the __sevynStub marker:
// tests and diagnostics read what was requested; it is not RN API.
Object.defineProperty(StatusBar, "__sevynState", { value: statusBarState });
const I18nManager = p3.sharedI18nManager;
const LogBox = rnComplete.LogBox;
const AccessibilityInfo = p3.createAccessibilityInfo({
  getTree: () =>
    typeof renderer.getAccessibilityTree === "function"
      ? renderer.getAccessibilityTree()
      : [],
  setFocus: (tag) =>
    typeof renderer.setAccessibilityFocus === "function"
      ? renderer.setAccessibilityFocus(tag)
      : false,
  getFocus: () =>
    typeof renderer.getAccessibilityFocus === "function"
      ? renderer.getAccessibilityFocus()
      : null,
  moveFocus: (dir) =>
    typeof renderer.moveAccessibilityFocus === "function"
      ? renderer.moveAccessibilityFocus(dir)
      : null,
  activateFocus: () =>
    typeof renderer.activateAccessibilityFocus === "function"
      ? renderer.activateAccessibilityFocus()
      : false,
});
// Announce focus changes when the screen-reader preference is on.
if (typeof renderer.setFocusChangeHandler === "function") {
  renderer.setFocusChangeHandler((inst) => {
    if (!inst || !p3.accessibilityState().screenReader) return;
    const props = inst.props || {};
    const label = props.accessibilityLabel || props.title || props.placeholder || "";
    if (label) p3.announceForAccessibility(label);
  });
}
const PanResponder = p3.createPanResponder();
const Easing = p3.Easing;
const Animated = p3.createAnimated(React);
rnCore = rnCoreLib.createRnCore({ React, Animated, Dimensions, Platform });
const LayoutAnimation = p3.createLayoutAnimation({
  schedule: (config, onEnd) =>
    typeof renderer.animateNextLayout === "function"
      ? renderer.animateNextLayout(config, onEnd)
      : false,
});
const Clipboard = p3.createClipboard();
const Vibration = p3.sharedVibration;
const ToastAndroid = p3.sharedToast;
const PermissionsAndroid = p3.createPermissionsAndroid();
const p3Components = p3.createP3Components(React, {
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  Keyboard,
  Dimensions,
});
// Codegen hosted components: every vendored native-component name
// maps to the real SevynOS component above (function declarations
// hoist, so ActivityIndicator/Modal/SafeAreaView/Switch/
// RefreshControl/SevynImage are in scope here).
const codegen = p3.createCodegen(React, {
  Dimensions,
  dispatchCommand: (ref, command, args) =>
    typeof renderer.dispatchCommand === "function"
      ? renderer.dispatchCommand(ref, command, args)
      : false,
  components: {
    Image: SevynImage,
    Switch,
    ActivityIndicator,
    RefreshControl,
    DrawerLayoutAndroid: p3Components.DrawerLayoutAndroid,
    ProgressBarAndroid: p3Components.ProgressBarAndroid,
    InputAccessoryView: p3Components.InputAccessoryView,
    SafeAreaView,
    Modal,
  },
});

// Components the renderer does not implement, mapped to the closest
// host component. They render statically; interaction is a later
// milestone.
function NullComponent() {
  return null;
}
// ActivityIndicator — real animated spinner (P1): 8 dots
// fading around a circle, phase advancing on a 100ms interval
// while animating. size small=20 / large=36 / number, color,
// animating, hidesWhenStopped (layout box is kept, as in RN).
function alphaColor(color, factor) {
  const c = String(color || "#8e8e93");
  if (factor >= 1) return c;
  const hex = /^#([0-9a-f]{3,8})$/i.exec(c);
  if (hex) {
    let h = hex[1];
    if (h.length === 3 || h.length === 4)
      h = h
        .split("")
        .map((ch) => ch + ch)
        .join("");
    if (h.length === 6) h += "ff";
    if (h.length === 8) {
      const a = Math.max(0, Math.min(255, Math.round(parseInt(h.slice(6), 16) * factor)));
      return "#" + h.slice(0, 6) + a.toString(16).padStart(2, "0");
    }
    return c;
  }
  const rgba =
    /^rgba?\(\s*([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)(?:[,/ ]+([\d.]+))?\s*\)$/i.exec(c);
  if (rgba) {
    const a = (rgba[4] != null ? Number(rgba[4]) : 1) * factor;
    return `rgba(${rgba[1]},${rgba[2]},${rgba[3]},${Math.max(0, Math.min(1, a))})`;
  }
  return c;
}
function ActivityIndicator(props) {
  const p = props || {};
  const animating = p.animating !== false;
  const size = p.size === "large" ? 36 : typeof p.size === "number" ? p.size : 20;
  const color = p.color || "#8e8e93";
  const [phase, setPhase] = React.useState(0);
  React.useEffect(() => {
    if (!animating) return undefined;
    const id = setInterval(() => setPhase((v) => (v + 1) % 8), 100);
    return () => clearInterval(id);
  }, [animating]);
  const hidden = !animating && p.hidesWhenStopped !== false;
  const dot = Math.max(2, Math.round(size / 6));
  const orbit = size / 2 - dot / 2 - 1;
  const dots = [];
  if (!hidden) {
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      const fade = animating ? 1 - ((phase - i + 8) % 8) / 8 : 0.6;
      dots.push(
        React.createElement("View", {
          key: i,
          style: {
            position: "absolute",
            left: size / 2 + Math.cos(a) * orbit - dot / 2,
            top: size / 2 + Math.sin(a) * orbit - dot / 2,
            width: dot,
            height: dot,
            borderRadius: dot / 2,
            backgroundColor: alphaColor(color, 0.25 + 0.75 * fade),
          },
        }),
      );
    }
  }
  return React.createElement(
    "View",
    {
      accessibilityRole: "progressbar",
      accessibilityLabel: p.accessibilityLabel,
      style: [{ width: size, height: size }, p.style],
    },
    dots,
  );
}
// Pressable (Wave A): the host "Pressable" string carries the
// interaction (disabled/pressed/hover/long-press in the
// renderer, style-as-function resolved there). This wrapper
// exists for children-as-function ({pressed, hovered, focused})
// and style-as-function when children also need the state: it
// tracks the state from the renderer's onPressIn/Out +
// onHoverIn/Out + onFocus/onBlur and resolves both. Static
// style/children render the host component directly, unchanged.
function Pressable(props) {
  const p = props || {};
  const dynamic = typeof p.children === "function" || typeof p.style === "function";
  const [state, setState] = React.useState({
    pressed: false,
    hovered: false,
    focused: false,
  });
  if (!dynamic) {
    return React.createElement("Pressable", p, p.children);
  }
  const patch = (key, value, handler) => (e) => {
    setState((prev) =>
      prev[key] === value ? prev : Object.assign({}, prev, { [key]: value }),
    );
    if (handler) handler(e);
  };
  const style = typeof p.style === "function" ? p.style(state) : p.style;
  const children = typeof p.children === "function" ? p.children(state) : p.children;
  return React.createElement(
    "Pressable",
    Object.assign({}, p, {
      style,
      onPressIn: patch("pressed", true, p.onPressIn),
      onPressOut: patch("pressed", false, p.onPressOut),
      onHoverIn: patch("hovered", true, p.onHoverIn),
      onHoverOut: patch("hovered", false, p.onHoverOut),
      onFocus: patch("focused", true, p.onFocus),
      onBlur: patch("focused", false, p.onBlur),
    }),
    children,
  );
}
function Modal(props) {
  // Full-window overlay (2026-12-18 GF65 identity sheet): inline
  // flex:1 collapsed inside the header parent and sheet children
  // overflow-painted over the feed. Absolute + explicit window
  // size + topmost zIndex; transparent honoured so the caller's
  // dim backdrop/sheet layout shows. Fade/slide animate through
  // Animated opacity/translateY (host paint path PR #668);
  // closing stays mounted until the exit animation finishes.
  const visible = !!(props && props.visible);
  // onRequestClose (Wave A): Escape / hardware back while visible
  // asks the app to close (RN Android semantics; the renderer
  // routes Escape through BackHandler). Registered only while
  // visible so a hidden Modal never eats the back press.
  const onRequestClose = props && props.onRequestClose;
  React.useEffect(() => {
    if (!visible || typeof onRequestClose !== "function") return undefined;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      onRequestClose();
      return true;
    });
    return () => sub.remove();
  }, [visible, onRequestClose]);
  const animationType = (props && props.animationType) || "none";
  const win = Dimensions.get("window");
  const [mounted, setMounted] = React.useState(visible);
  const progress = React.useRef(new Animated.Value(0)).current;
  const wasVisible = React.useRef(false);
  React.useEffect(() => {
    if (visible) {
      setMounted(true);
      progress.setValue(0);
      const anim = Animated.timing(progress, {
        toValue: 1,
        duration: animationType === "none" ? 0 : 260,
        useNativeDriver: true,
      });
      anim.start(() => props && props.onShow && props.onShow());
      wasVisible.current = true;
      return () => anim.stop && anim.stop();
    }
    if (wasVisible.current) {
      wasVisible.current = false;
      const anim = Animated.timing(progress, {
        toValue: 0,
        duration: animationType === "none" ? 0 : 220,
        useNativeDriver: true,
      });
      anim.start(({ finished }) => {
        if (finished) {
          setMounted(false);
          if (props && props.onDismiss) props.onDismiss();
        }
      });
      return () => anim.stop && anim.stop();
    }
    return undefined;
  }, [visible]);
  if (!mounted && !visible) return null;
  const animatedStyle =
    animationType === "slide"
      ? {
          opacity: progress,
          transform: [
            {
              translateY: progress.interpolate({
                inputRange: [0, 1],
                outputRange: [win.height, 0],
              }),
            },
          ],
        }
      : animationType === "fade"
        ? { opacity: progress }
        : null;
  return React.createElement(
    Animated.View,
    {
      style: [
        {
          position: "absolute",
          left: 0,
          top: 0,
          width: win.width,
          height: win.height,
          zIndex: 9999,
          elevation: 9999,
          backgroundColor:
            props && props.transparent
              ? "transparent"
              : props && props.backdropColor != null
                ? props.backdropColor
                : "#ffffff",
        },
        animatedStyle,
        props && props.style,
      ],
    },
    React.createElement(
      "View",
      { style: { flex: 1 }, collapsable: false },
      props && props.children,
    ),
  );
}
const KeyboardAvoidingView = p3Components.KeyboardAvoidingView;
// SafeAreaView — real host insets (nav slice). The host publishes
// Sevyn.safeAreaInsets from the window mode (see sevyn-rn-host.cc
// truth table): zero for normal/maximized app windows (maximized
// fills the work area below the 32px top bar), top=32 only while
// fullscreen top-edge reveal overlaps content, top=32 on the shell
// surface. The old copy padded 32px unconditionally — a blank
// strip on every windowed app. Off-host/older host: zero, honest.
function safeAreaInsets() {
  const sevyn = typeof Sevyn !== "undefined" ? Sevyn : null;
  const raw = sevyn && sevyn.safeAreaInsets;
  if (!raw || typeof raw !== "object") return { top: 0, bottom: 0, left: 0, right: 0 };
  const out = {};
  for (const edge of ["top", "bottom", "left", "right"]) {
    out[edge] = typeof raw[edge] === "number" && raw[edge] > 0 ? raw[edge] : 0;
  }
  return out;
}
function SafeAreaView(props) {
  const p = props || {};
  const mode = p.mode === "margin" ? "margin" : "padding";
  // Live insets: re-render on host window-metrics (fullscreen /
  // top-edge reveal) and poll as fallback for hosts that mutate
  // Sevyn.safeAreaInsets without an event.
  const [insets, setInsets] = React.useState(() => safeAreaInsets());
  React.useEffect(() => {
    const update = (ev) => {
      if (ev && ev.insets && typeof ev.insets === "object") {
        const next = {};
        for (const edge of ["top", "bottom", "left", "right"])
          next[edge] =
            typeof ev.insets[edge] === "number" && ev.insets[edge] > 0
              ? ev.insets[edge]
              : 0;
        setInsets(next);
      } else setInsets(safeAreaInsets());
    };
    update();
    // No onWindowMetrics registration here: the host has a single
    // slot owned by the safe-area provider fan-out; polling the
    // published insets avoids stealing that stream.
    const timer = setInterval(update, 1000);
    if (timer && typeof timer.unref === "function") timer.unref();
    return () => clearInterval(timer);
  }, []);
  // edges: array (additive) or object map {top:'additive'|'maximum'|'off'}
  const edgeModes = {};
  if (Array.isArray(p.edges)) for (const e of p.edges) edgeModes[e] = "additive";
  else if (p.edges && typeof p.edges === "object") Object.assign(edgeModes, p.edges);
  else for (const e of ["top", "bottom", "left", "right"]) edgeModes[e] = "additive";
  const flatStyle = {};
  const collect = (style) => {
    if (!style) return;
    if (Array.isArray(style)) return style.forEach(collect);
    if (typeof style === "object") Object.assign(flatStyle, style);
  };
  collect(p.style);
  const inset = {};
  let hasMaximum = false;
  for (const edge of Object.keys(edgeModes)) {
    if (edgeModes[edge] === "off") continue;
    const key = mode + edge.charAt(0).toUpperCase() + edge.slice(1);
    if (edgeModes[edge] === "maximum") {
      hasMaximum = true;
      inset[key] = Math.max(
        typeof flatStyle[key] === "number" ? flatStyle[key] : 0,
        insets[edge] || 0,
      );
    } else inset[key] = insets[edge] || 0;
  }
  const rest = Object.assign({}, p);
  delete rest.edges;
  delete rest.mode;
  return React.createElement(
    "View",
    Object.assign({}, rest, { style: hasMaximum ? [p.style, inset] : [inset, p.style] }),
    p.children,
  );
}
// Button — real in this copy (P1-B). A Pressable with a Text label:
// violet accent background (#5B5BD6, the SevynOS accent), white
// label, 8px radius. `color` overrides the background (RN iOS
// uses it as the text colour — named divergence, SevynOS buttons
// are filled). Disabled renders gray and never fires onPress
// (gated here and by the renderer's Pressable disabled).
function Button(props) {
  const p = props || {};
  const disabled = !!p.disabled;
  return React.createElement(
    "Pressable",
    {
      onPress: disabled ? undefined : p.onPress,
      disabled,
      testID: p.testID,
      accessibilityRole: "button",
      accessibilityLabel: p.accessibilityLabel,
      accessibilityHint: p.accessibilityHint,
      accessibilityState: Object.assign({}, p.accessibilityState, {
        disabled,
      }),
      accessibilityActions: p.accessibilityActions,
      onAccessibilityAction: p.onAccessibilityAction,
      hitSlop: p.hitSlop,
      onLayout: p.onLayout,
      // Pressed feedback via the renderer's Pressable
      // style-function state (Wave A).
      style: ({ pressed }) => [
        {
          backgroundColor: disabled ? "#d1d5db" : p.color || "#5B5BD6",
          paddingVertical: 10,
          paddingHorizontal: 16,
          borderRadius: 8,
          alignItems: "center",
          justifyContent: "center",
          opacity: pressed && !disabled ? 0.7 : 1,
        },
      ],
    },
    React.createElement(
      "Text",
      { style: { color: "#ffffff", fontSize: 16, textAlign: "center" } },
      p.title || "",
    ),
  );
}
function TouchableOpacity(props) {
  const p = props || {};
  const [pressed, setPressed] = React.useState(false);
  const activeOpacity = p.activeOpacity != null ? p.activeOpacity : 0.2;
  const rest = Object.assign({}, p);
  delete rest.activeOpacity;
  return React.createElement(
    "Pressable",
    Object.assign({}, rest, {
      style: [p.style, pressed && !p.disabled ? { opacity: activeOpacity } : null],
      onPressIn: (e) => {
        setPressed(true);
        if (p.onPressIn) p.onPressIn(e);
      },
      onPressOut: (e) => {
        setPressed(false);
        if (p.onPressOut) p.onPressOut(e);
      },
    }),
    p.children,
  );
}
function TouchableHighlight(props) {
  const p = props || {};
  const [pressed, setPressed] = React.useState(false);
  const rest = Object.assign({}, p);
  delete rest.underlayColor;
  delete rest.onShowUnderlay;
  delete rest.onHideUnderlay;
  delete rest.activeOpacity;
  return React.createElement(
    "Pressable",
    Object.assign({}, rest, {
      style: [
        p.style,
        pressed && !p.disabled ? { backgroundColor: p.underlayColor || "#000000" } : null,
      ],
      onPressIn: (e) => {
        setPressed(true);
        if (p.onShowUnderlay) p.onShowUnderlay();
        if (p.onPressIn) p.onPressIn(e);
      },
      onPressOut: (e) => {
        setPressed(false);
        if (p.onHideUnderlay) p.onHideUnderlay();
        if (p.onPressOut) p.onPressOut(e);
      },
    }),
    p.children,
  );
}
function TouchableWithoutFeedback(props) {
  const p = props || {};
  return React.createElement("Pressable", p, p.children);
}
const UTFSequence = Object.freeze({
  BOM: "\ufeff", BULLET: "\u2022", BULLET_SP: "\u00a0\u2022\u00a0",
  MIDDOT: "\u00b7", MIDDOT_SP: "\u00a0\u00b7\u00a0", MIDDOT_KATAKANA: "\u30fb",
  MDASH: "\u2014", MDASH_SP: "\u00a0\u2014\u00a0", NDASH: "\u2013",
  NDASH_SP: "\u00a0\u2013\u00a0", NEWLINE: "\n", NBSP: "\u00a0",
  PIZZA: "\ud83c\udf55", TRIANGLE_LEFT: "\u25c0", TRIANGLE_RIGHT: "\u25b6",
});
const ReactNativeVersion = { major: 0, minor: 88, patch: 1, prerelease: null };
const RootTagContext =
  typeof React.createContext === "function"
    ? React.createContext(0)
    : { Provider: "RootTagProvider", Consumer: "RootTagConsumer", _currentValue: 0 };
// Switch — real toggle (P1 + Track A drag): value/disabled/
// trackColor {false,true}/thumbColor/ios_backgroundColor,
// onValueChange and onChange({nativeEvent:{value}}) both fire,
// disabled never fires. Controlled, as in RN: the thumb follows
// value at rest; a drag moves it continuously and release
// settles by midpoint (a fast flick wins by direction), firing
// once only when the settled value changes. A tap still
// toggles. If the parent rejects the change, the thumb returns
// to the prop value on re-render.
function Switch(props) {
  const p = props || {};
  const on = !!p.value;
  const disabled = !!p.disabled;
  const track = p.trackColor || {};
  const [dragFraction, setDragFraction] = React.useState(null);
  const dragRef = React.useRef(null);
  const fraction = dragFraction === null ? (on ? 1 : 0) : dragFraction;
  const trackColor =
    fraction >= 0.5
      ? track.true || "#34c759"
      : track.false || p.ios_backgroundColor || "#d1d5db";
  // Double-fire guard (Wave A): one gesture can reach both the
  // responder release and onPress. Only the onPress echo of a
  // responder-release fire (same value, same tick, no new grant
  // since) is swallowed — a fresh tap, drag, or keyboard press
  // always toggles, even if the parent rejected the last change.
  const lastResponderFireRef = React.useRef({ value: null, at: 0, grants: 0 });
  const grantCountRef = React.useRef(0);
  const fire = (next, target, source) => {
    const now = Date.now();
    if (
      source === "press" &&
      lastResponderFireRef.current.value === next &&
      lastResponderFireRef.current.grants === grantCountRef.current &&
      now - lastResponderFireRef.current.at < 50
    )
      return;
    if (source === "responder")
      lastResponderFireRef.current = {
        value: next,
        at: now,
        grants: grantCountRef.current,
      };
    if (p.onChange)
      p.onChange({
        nativeEvent: { value: next, target: target != null ? target : 0 },
      });
    if (p.onValueChange) p.onValueChange(next);
  };
  const fractionAt = (locationX) => Math.max(0, Math.min(1, (locationX - 15.5) / 20));
  return React.createElement(
    "Pressable",
    {
      accessibilityRole: "switch",
      accessibilityLabel: p.accessibilityLabel,
      accessibilityHint: p.accessibilityHint,
      accessibilityState: { checked: on, disabled },
      disabled,
      onStartShouldSetResponder: disabled ? undefined : () => true,
      onResponderGrant: disabled
        ? undefined
        : (e) => {
            const ne = (e && e.nativeEvent) || {};
            grantCountRef.current++;
            dragRef.current = {
              startX: ne.locationX || 0,
              lastX: ne.locationX || 0,
              lastT: ne.timestamp || Date.now(),
              vx: 0,
              moved: false,
            };
            setDragFraction(on ? 1 : 0);
          },
      onResponderMove: disabled
        ? undefined
        : (e) => {
            const ne = (e && e.nativeEvent) || {};
            const drag = dragRef.current;
            if (!drag) return;
            const now = ne.timestamp || Date.now();
            const dt = Math.max(1, now - drag.lastT);
            drag.vx = ((ne.locationX || 0) - drag.lastX) / dt;
            drag.lastX = ne.locationX || 0;
            drag.lastT = now;
            if (Math.abs(drag.lastX - drag.startX) > 4) drag.moved = true;
            if (drag.moved) setDragFraction(fractionAt(drag.lastX));
          },
      onResponderRelease: disabled
        ? undefined
        : (e) => {
            const ne = (e && e.nativeEvent) || {};
            const drag = dragRef.current;
            dragRef.current = null;
            setDragFraction(null);
            if (!drag || !drag.moved) {
              fire(!on, ne.target, "responder");
              return;
            }
            const settled =
              Math.abs(drag.vx) > 0.3
                ? drag.vx > 0
                : fractionAt(ne.locationX || drag.lastX) >= 0.5;
            if (settled !== on) fire(settled, ne.target, "responder");
          },
      onResponderTerminate: disabled
        ? undefined
        : () => {
            dragRef.current = null;
            setDragFraction(null);
          },
      onPress: disabled
        ? undefined
        : (e) =>
            fire(!on, e && e.nativeEvent ? e.nativeEvent.target : undefined, "press"),
      testID: p.testID,
      onLayout: p.onLayout,
      hitSlop: p.hitSlop,
      style: [
        {
          width: 51,
          height: 31,
          borderRadius: 16,
          backgroundColor: alphaColor(trackColor, disabled ? 0.5 : 1),
        },
        p.style,
      ],
    },
    React.createElement("View", {
      style: {
        width: 27,
        height: 27,
        borderRadius: 14,
        backgroundColor: alphaColor(p.thumbColor || "#ffffff", disabled ? 0.7 : 1),
        margin: 2,
        marginLeft: 2 + 20 * fraction,
        shadowColor: "#000000",
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.25,
        shadowRadius: 2,
        elevation: 2,
      },
    }),
  );
}
// Lists (pagination 2026-12-17; scroll behaviour 2026-12-18;
// windowed virtualization 2026-12-18): only visible cells plus
// overscan mount, spacers preserve content size. The shared
// list-scroll.js hook owns scroll/window/viewability behaviour
// for this FlatList, SectionList, and the LegendList stub; here
// scrolling goes through renderer.scrollTo because the
// reconciler ScrollView ref is a raw instance with no methods.
// The renderer dispatches onScroll into props, so the window
// follows user scrolling.
const {
  useListScroll,
  listScrollViewProps,
  renderComponentProp: renderListComponentProp,
  withItemLayout,
  forwardRefCompat,
  buildDataCells,
  buildSectionCells,
  renderWindowedCells,
  separatorElement,
  headerElement,
  withStickyOverlay,
} = require("./list-scroll.js");

function renderFlatList(props, ref) {
  const data = (props && props.data) || [];
  const renderItem = props && props.renderItem;
  const keyExtractor =
    (props && props.keyExtractor) ||
    ((item, i) =>
      item != null && item.key != null
        ? String(item.key)
        : item != null && item.id != null
          ? String(item.id)
          : String(i));
  const inverted = !!(props && props.inverted);
  const keys = data.map((item, index) => String(keyExtractor(item, index)));
  const { cells, numColumns } = buildDataCells(props, data, keys);
  const scroll = useListScroll(props, {
    ref: ref || (props && props.ref),
    dataLength: data.length,
    keys,
    cells,
    rendererScrollTo: renderer.scrollTo,
  });
  const renderCell = (cell) => {
    if (!renderItem) return React.createElement(React.Fragment, { key: cell.key });
    if (numColumns > 1) {
      return React.createElement(
        "View",
        {
          key: cell.key,
          style: [{ flexDirection: "row" }, props && props.columnWrapperStyle],
          onLayout: scroll.itemLayoutHandler(cell.indices, cell.key),
        },
        cell.entries.map(({ item, index }) =>
          React.createElement(
            React.Fragment,
            { key: keys[index] },
            renderItem({ item, index, separators: scroll.separatorsFor(cell) }),
          ),
        ),
      );
    }
    const { item, index } = cell.entries[0];
    const cellElement = withItemLayout(
      renderItem({ item, index, separators: scroll.separatorsFor(cell) }),
      scroll.itemLayoutHandler([index], cell.key),
    );
    if (props && props.CellRendererComponent)
      return React.createElement(
        props.CellRendererComponent,
        { key: cell.key, item, index },
        cellElement,
      );
    return React.createElement(React.Fragment, { key: cell.key }, cellElement);
  };
  const items = renderWindowedCells(
    scroll,
    cells,
    renderCell,
    (cell) => separatorElement(props, scroll, cell),
    "View",
    !!(props && props.horizontal),
  );
  const header = headerElement(props, scroll);
  const footer = renderListComponentProp(props && props.ListFooterComponent);
  return withStickyOverlay(
    scroll,
    React.createElement(
      "ScrollView",
      listScrollViewProps(props, scroll),
      inverted ? footer : header,
      items,
      data.length === 0
        ? renderListComponentProp(props && props.ListEmptyComponent)
        : null,
      inverted ? header : footer,
    ),
    renderCell,
    "View",
    !!(props && props.horizontal),
  );
}
const FlatList = forwardRefCompat(renderFlatList);
Animated.FlatList = Animated.createAnimatedComponent(FlatList);

function renderSectionList(props, ref) {
  const sections = (props && props.sections) || [];
  const renderItem = props && props.renderItem;
  const renderSectionHeader = props && props.renderSectionHeader;
  const renderSectionFooter = props && props.renderSectionFooter;
  const { cells, keys, itemCount } = buildSectionCells(sections);
  // Flat index across sections, for scrollToLocation.
  const flatIndexOf = (sectionIndex, itemIndex) => {
    let flat = 0;
    for (let si = 0; si < sectionIndex && si < sections.length; si++)
      flat += (sections[si] && sections[si].data && sections[si].data.length) || 0;
    return flat + itemIndex;
  };
  // SectionList inverted is not rendered reversed (section
  // header/footer order would need flipping too); strip it so
  // the scroll semantics match what is on screen.
  const scroll = useListScroll(
    Object.assign({}, props, {
      inverted: false,
      data: sections,
      stickySectionHeadersEnabled:
        props && props.stickySectionHeadersEnabled != null
          ? props.stickySectionHeadersEnabled
          : true,
    }),
    {
      ref: ref || (props && props.ref),
      dataLength: itemCount,
      keys,
      cells,
      rendererScrollTo: renderer.scrollTo,
      extraHandle: (handle) => ({
        scrollToLocation(params) {
          if (!params) return;
          handle.scrollToIndex({
            index: flatIndexOf(params.sectionIndex || 0, params.itemIndex || 0),
            animated: params.animated,
            viewPosition: params.viewPosition,
            viewOffset: params.viewOffset,
          });
        },
      }),
    },
  );
  const renderCell = (cell) => {
    if (cell.kind === "header") {
      if (!renderSectionHeader)
        return React.createElement(React.Fragment, { key: cell.key });
      return React.createElement(
        React.Fragment,
        { key: cell.key },
        withItemLayout(
          renderSectionHeader({ section: cell.section }),
          scroll.itemLayoutHandler([], cell.key),
        ),
      );
    }
    if (cell.kind === "footer") {
      if (!renderSectionFooter)
        return React.createElement(React.Fragment, { key: cell.key });
      return React.createElement(
        React.Fragment,
        { key: cell.key },
        withItemLayout(
          renderSectionFooter({ section: cell.section }),
          scroll.itemLayoutHandler([], cell.key),
        ),
      );
    }
    if (!renderItem) return React.createElement(React.Fragment, { key: cell.key });
    return React.createElement(
      React.Fragment,
      { key: cell.key },
      withItemLayout(
        renderItem({
          item: cell.item,
          index: cell.index,
          section: cell.section,
          separators: scroll.separatorsFor(cell),
        }),
        scroll.itemLayoutHandler([cell.flatIndex], cell.key),
      ),
    );
  };
  const items = renderWindowedCells(
    scroll,
    cells,
    renderCell,
    (cell) => (cell.kind === "item" ? separatorElement(props, scroll, cell) : null),
    "View",
    !!(props && props.horizontal),
  );
  return withStickyOverlay(
    scroll,
    React.createElement(
      "ScrollView",
      listScrollViewProps(props, scroll),
      headerElement(props, scroll),
      items,
      itemCount === 0 ? renderListComponentProp(props && props.ListEmptyComponent) : null,
      renderListComponentProp(props && props.ListFooterComponent),
    ),
    renderCell,
    "View",
    !!(props && props.horizontal),
  );
}
const SectionList = forwardRefCompat(renderSectionList);
Animated.SectionList = Animated.createAnimatedComponent(SectionList);
// VirtualizedSectionList: sections materialized via
// getItemCount/getItem when provided, else sections as-is.
function renderVirtualizedSectionList(props, ref) {
  let sections = (props && props.sections) || [];
  if (
    props &&
    typeof props.getItem === "function" &&
    typeof props.getItemCount === "function"
  ) {
    sections = sections.map((section) => {
      const count = props.getItemCount(section.data);
      const data = new Array(count);
      for (let i = 0; i < count; i++) data[i] = props.getItem(section.data, i);
      return Object.assign({}, section, { data });
    });
  }
  return React.createElement(
    SectionList,
    Object.assign({}, props, { sections, ref: ref || (props && props.ref) }),
  );
}
const VirtualizedSectionList = forwardRefCompat(renderVirtualizedSectionList);

function renderVirtualizedList(props, ref) {
  // VirtualizedList's data is opaque: getItemCount/getItem
  // materialize it for the FlatList window engine.
  let data = props && props.data;
  if (
    props &&
    typeof props.getItem === "function" &&
    typeof props.getItemCount === "function"
  ) {
    const count = props.getItemCount(data);
    const materialized = new Array(count);
    for (let i = 0; i < count; i++) materialized[i] = props.getItem(data, i);
    data = materialized;
  }
  return React.createElement(
    FlatList,
    Object.assign({}, props, { data, ref: ref || (props && props.ref) }),
  );
}
const VirtualizedList = forwardRefCompat(renderVirtualizedList);

function ImageBackground(props) {
  const p = props || {};
  const { source, children, style, imageStyle } = p;
  return React.createElement(
    "View",
    { style },
    source
      ? React.createElement(SevynImage, {
          source,
          defaultSource: p.defaultSource,
          loadingIndicatorSource: p.loadingIndicatorSource,
          resizeMode: p.resizeMode,
          onLoadStart: p.onLoadStart,
          onLoad: p.onLoad,
          onLoadEnd: p.onLoadEnd,
          onError: p.onError,
          style: [
            { position: "absolute", left: 0, top: 0, right: 0, bottom: 0 },
            imageStyle,
          ],
        })
      : null,
    children,
  );
}
// RefreshControl — real (P1). As a ScrollView refreshControl
// prop the renderer owns the pull gesture + header paint and
// fires onRefresh (see sevyn-renderer.js); rendered standalone
// it shows the spinner header while refreshing.
function RefreshControl(props) {
  const p = props || {};
  if (!p.refreshing)
    return React.createElement("View", { style: [{ height: 0 }, p.style] });
  return React.createElement(
    "View",
    {
      style: [{ height: 48, alignItems: "center", justifyContent: "center" }, p.style],
    },
    React.createElement(ActivityIndicator, {
      animating: true,
      color: p.tintColor || (Array.isArray(p.colors) && p.colors[0]) || undefined,
    }),
    p.title
      ? React.createElement(
          "Text",
          {
            style: {
              color: p.titleColor || p.tintColor || "#8e8e93",
              fontSize: 12,
              textAlign: "center",
            },
          },
          String(p.title),
        )
      : null,
  );
}

// Image — load events are real: onLoadStart on mount/source
// change, then exactly one of onLoad/onError, then onLoadEnd.
// Local files probe through Sevyn.imageInfo (the painter's
// decode). Remote (http/https, headers honoured) and data: URIs
// are fetched/decoded in JS and written to the disk image cache
// (sevyn files write-base64/append-base64 via the exec bridge),
// then painted from that file — the same cache-dir contract the
// Fabric ImageManager uses. Numeric Metro assets resolve through
// AssetRegistry (uri, or httpServerLocation/name.type) and then
// follow the same path. defaultSource paints after an error,
// loadingIndicatorSource while loading.
function assetUriOf(asset) {
  if (!asset || typeof asset !== "object") return null;
  if (typeof asset.uri === "string" && asset.uri) return asset.uri;
  if (asset.httpServerLocation && asset.name) {
    const scales =
      Array.isArray(asset.scales) && asset.scales.length ? asset.scales : [1];
    const scale = scales.indexOf(2) !== -1 ? 2 : scales[0];
    const suffix = scale && scale !== 1 ? "@" + scale + "x" : "";
    const type = asset.type ? "." + String(asset.type).replace(/^\./, "") : "";
    return (
      String(asset.httpServerLocation).replace(/\/$/, "") +
      "/" +
      asset.name +
      suffix +
      type
    );
  }
  return null;
}
function imageSourceOf(source) {
  if (source == null) return null;
  if (typeof source === "number") {
    const asset =
      rnCore && rnCore.AssetRegistry ? rnCore.AssetRegistry.getAssetByID(source) : null;
    const uri = assetUriOf(asset);
    return {
      uri: uri || "asset:" + source,
      headers: (asset && asset.headers) || undefined,
      width: (asset && asset.width) || 0,
      height: (asset && asset.height) || 0,
      scale: (asset && asset.scales && asset.scales[0]) || 1,
    };
  }
  if (typeof source === "string") return { uri: source };
  if (Array.isArray(source)) return imageSourceOf(source[0]);
  if (typeof source === "object" && typeof source.uri === "string")
    return {
      uri: source.uri,
      headers: source.headers,
      width: source.width || 0,
      height: source.height || 0,
      scale: source.scale || 1,
      cache: source.cache,
    };
  return null;
}
function imageUriOf(source) {
  const s = imageSourceOf(source);
  return s ? s.uri : null;
}
function probeImage(uri) {
  const sevyn = typeof Sevyn !== "undefined" ? Sevyn : null;
  if (sevyn && typeof sevyn.imageInfo === "function") {
    try {
      const info = sevyn.imageInfo(uri);
      if (info && typeof info.then === "function") return info;
      return Promise.resolve(info);
    } catch (e) {
      return Promise.resolve({ ok: false, error: String((e && e.message) || e) });
    }
  }
  return Promise.resolve({
    ok: false,
    error: "host image probe unavailable (Sevyn.imageInfo missing)",
  });
}
const imageCacheMemory = new Map();
function imageCachePath(uri, headers) {
  let hash = 5381;
  const key = uri + "\n" + JSON.stringify(headers || {});
  for (let i = 0; i < key.length; i++)
    hash = ((hash << 5) + hash + key.charCodeAt(i)) >>> 0;
  return "/data/.sevyn-image-cache/js-" + hash.toString(16) + ".img";
}
function bytesToBase64(bytes) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += chars[a >> 2];
    out += chars[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? chars[((b & 15) << 2) | (c >> 6)] : "=";
    out += i + 2 < bytes.length ? chars[c & 63] : "=";
  }
  return out;
}
function cliExec(command) {
  const sevyn = typeof Sevyn !== "undefined" ? Sevyn : null;
  if (!sevyn || typeof sevyn.execAsync !== "function")
    return Promise.reject(
      new Error("image cache write needs the Sevyn exec bridge (cli.exec)"),
    );
  return Promise.resolve(sevyn.execAsync(command)).then((raw) => {
    const text = String(raw || "");
    const nl = text.indexOf("\n");
    const code = nl >= 0 ? parseInt(text.slice(0, nl), 10) : -1;
    if (code !== 0)
      throw new Error(
        "image cache write failed: " + (nl >= 0 ? text.slice(nl + 1) : text).trim(),
      );
    return text;
  });
}
function writeImageCache(path, bytes) {
  const b64 = bytesToBase64(bytes);
  const chunk = 24000;
  let chain = cliExec("sevyn files mkdir /data/.sevyn-image-cache").catch(() => "");
  chain = chain.then(() =>
    cliExec("sevyn files write-base64 " + path + " " + b64.slice(0, chunk)),
  );
  for (let at = chunk; at < b64.length; at += chunk) {
    const part = b64.slice(at, at + chunk);
    chain = chain.then(() => cliExec("sevyn files append-base64 " + path + " " + part));
  }
  return chain.then(() => path);
}
function dataUriBytes(uri) {
  const comma = uri.indexOf(",");
  if (comma === -1) throw new Error("malformed data URI");
  const meta = uri.slice(5, comma);
  const payload = uri.slice(comma + 1);
  if (/;base64/i.test(meta)) {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const bytes = [];
    let val = 0;
    let bits = -8;
    for (let i = 0; i < payload.length; i++) {
      const c = payload[i];
      if (c === "=") break;
      const at = chars.indexOf(c);
      if (at === -1) continue;
      val = (val << 6) | at;
      bits += 6;
      if (bits >= 0) {
        bytes.push((val >> bits) & 255);
        bits -= 8;
      }
    }
    return new Uint8Array(bytes);
  }
  const text = decodeURIComponent(payload);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 255;
  return bytes;
}
// Resolve any source to a paintable local path + natural size.
// Rejects with the real reason (fetch status, decode, exec gate).
function resolveImage(uri, headers, cacheMode) {
  if (!uri) return Promise.reject(new Error("no image source"));
  const key = uri + "\n" + JSON.stringify(headers || {});
  if (cacheMode !== "reload" && imageCacheMemory.has(key))
    return Promise.resolve(imageCacheMemory.get(key));
  const remember = (info) => {
    imageCacheMemory.set(key, info);
    return info;
  };
  if (/^(camera:live|video:remote|video:live:)/.test(uri))
    return Promise.resolve(remember({ ok: true, path: uri, width: 0, height: 0 }));
  if (/^asset:/.test(uri))
    return Promise.reject(
      new Error("numeric Metro asset " + uri + " is not in AssetRegistry"),
    );
  if (/^(https?|data):/i.test(uri)) {
    const path = imageCachePath(uri, headers);
    const fromDisk =
      cacheMode === "reload"
        ? Promise.resolve(null)
        : probeImage(path).then((info) =>
            info && info.ok
              ? { ok: true, path, width: info.width || 0, height: info.height || 0 }
              : null,
          );
    return fromDisk.then((hit) => {
      if (hit) return remember(hit);
      if (cacheMode === "only-if-cached")
        throw new Error("image not in cache (only-if-cached): " + uri);
      const bytesPromise = /^data:/i.test(uri)
        ? Promise.resolve().then(() => dataUriBytes(uri))
        : typeof fetch === "function"
          ? fetch(uri, { headers: headers || {} }).then((res) => {
              if (!res.ok) throw new Error("HTTP " + res.status + " for " + uri);
              return res.arrayBuffer().then((buf) => new Uint8Array(buf));
            })
          : Promise.reject(new Error("fetch unavailable for remote image"));
      return bytesPromise
        .then((bytes) => writeImageCache(path, bytes).then(() => bytes.length))
        .then((total) =>
          probeImage(path).then((info) => {
            if (!info || !info.ok)
              throw new Error((info && info.error) || "image failed to decode: " + uri);
            return remember({
              ok: true,
              path,
              width: info.width || 0,
              height: info.height || 0,
              total,
            });
          }),
        );
    });
  }
  return probeImage(uri).then((info) => {
    if (!info || !info.ok)
      throw new Error((info && info.error) || "image failed to load: " + uri);
    return remember({
      ok: true,
      path: info.path || uri,
      width: info.width || 0,
      height: info.height || 0,
    });
  });
}
function SevynImage(props) {
  const p = props || {};
  const src = imageSourceOf(p.source);
  const uri = src ? src.uri : null;
  const headersKey = JSON.stringify((src && src.headers) || {});
  const defaultUri = imageUriOf(p.defaultSource);
  const loadingUri = imageUriOf(p.loadingIndicatorSource);
  const [state, setState] = React.useState({ uri: null, status: "idle", path: null });
  React.useEffect(() => {
    let cancelled = false;
    setState({ uri, status: "loading", path: null });
    if (p.onLoadStart) p.onLoadStart();
    const finish = (ok, info) => {
      if (cancelled) return;
      setState({ uri, status: ok ? "loaded" : "error", path: ok ? info.path : null });
      if (ok) {
        if (p.onProgress && info.total)
          p.onProgress({ nativeEvent: { loaded: info.total, total: info.total } });
        if (p.onLoad)
          p.onLoad({
            nativeEvent: {
              source: { uri, width: info.width || 0, height: info.height || 0 },
            },
          });
      } else if (p.onError) {
        p.onError({
          nativeEvent: { error: (info && info.error) || "image failed to load" },
        });
      }
      if (p.onLoadEnd) p.onLoadEnd();
    };
    resolveImage(uri, src && src.headers, src && src.cache).then(
      (info) => finish(true, info),
      (e) => finish(false, { error: String((e && e.message) || e) }),
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uri, headersKey]);
  const status = state.uri === uri ? state.status : "loading";
  const paintUri =
    status === "loaded" && state.path
      ? state.path
      : status === "error" && defaultUri
        ? defaultUri
        : status === "loading" && loadingUri
          ? loadingUri
          : status === "loading" && uri && !/^(https?|data|asset):/i.test(uri)
            ? uri
            : null;
  if (paintUri && !/^(https?|data):/i.test(paintUri)) {
    const rest = Object.assign({}, p);
    delete rest.defaultSource;
    delete rest.loadingIndicatorSource;
    delete rest.onLoadStart;
    delete rest.onLoad;
    delete rest.onLoadEnd;
    delete rest.onError;
    delete rest.onProgress;
    return React.createElement("Image", Object.assign({}, rest, { source: paintUri }));
  }
  return React.createElement("View", {
    style: [{ backgroundColor: "#e5e7eb" }, p.style],
  });
}
SevynImage.resolveAssetSource = (source) => {
  const s = imageSourceOf(source);
  if (!s) return null;
  return {
    uri: s.uri,
    width: s.width || 0,
    height: s.height || 0,
    scale: s.scale || 1,
    headers: s.headers,
  };
};
SevynImage.getSize = (uri, success, failure) =>
  SevynImage.getSizeWithHeaders(uri, undefined, success, failure);
SevynImage.getSizeWithHeaders = (uri, headers, success, failure) => {
  resolveImage(uri, headers).then(
    (info) => {
      if (success) success(info.width || 0, info.height || 0);
    },
    (e) => {
      if (failure) failure(e instanceof Error ? e : new Error(String(e)));
    },
  );
};
SevynImage.prefetch = (uri, headers) => resolveImage(uri, headers).then(() => true);
SevynImage.queryCache = (uris) => {
  const out = {};
  return Promise.all(
    (uris || []).map((uri) => {
      const inMemory = [...imageCacheMemory.keys()].some((k) => k.startsWith(uri + "\n"));
      if (inMemory) {
        out[uri] = "memory";
        return null;
      }
      if (/^(https?|data):/i.test(uri))
        return probeImage(imageCachePath(uri)).then((info) => {
          if (info && info.ok) out[uri] = "disk";
        });
      return probeImage(uri).then((info) => {
        if (info && info.ok) out[uri] = "disk";
      });
    }),
  ).then(() => out);
};
const TextAncestorContext =
  typeof React.createContext === "function"
    ? React.createContext(false)
    : {
        Provider: "TextAncestorProvider",
        Consumer: "TextAncestorConsumer",
        _currentValue: false,
      };
TextAncestorContext.displayName = "TextAncestorContext";
const exportsObj = {
  View: "View",
  Text: "Text",
  Image: SevynImage,
  Pressable,
  ScrollView: "ScrollView",
  TextInput: "TextInput",
  // SevynOS extension: the real backdrop-blur host component, so
  // shell components (dock/top-bar) get glass via plain RN imports.
  BlurView: "BlurView",
  ActivityIndicator,
  Modal,
  KeyboardAvoidingView,
  SafeAreaView,
  Button,
  TouchableOpacity,
  TouchableHighlight,
  TouchableWithoutFeedback,
  ReactNativeVersion,
  RootTagContext,
  UTFSequence,
  Switch,
  FlatList,
  SectionList,
  VirtualizedList,
  VirtualizedSectionList,
  ImageBackground,
  RefreshControl,
  StyleSheet,
  Platform,
  Dimensions,
  PixelRatio,
  Appearance,
  useColorScheme,
  useWindowDimensions,
  AppRegistry,
  NativeModules,
  // expo-modules-core's requireNativeModule calls
  // TurboModuleRegistry.get(name) on the 'react-native' export. On the
  // host there are no turbo modules: return the same no-op module
  // Proxy as NativeModules so the call succeeds and the caller gets a
  // harmless stand-in instead of a load-time throw.
  // RN P3: real registry — P3 special modules, classified loud
  // modules reject on call, unclassified get() is null and
  // getEnforcing() throws naming rn-inventory.js. The old proxy
  // answered every module with a no-op stand-in.
  TurboModuleRegistry: p3.createTurboModuleRegistry(coreSpecialModule),
  NativeEventEmitter,
  NativeAppEventEmitter: rnCore.NativeAppEventEmitter,
  DeviceEventEmitter: rnCore.DeviceEventEmitter,
  EventEmitter: rnCore.EventEmitter,
  AssetRegistry: rnCore.AssetRegistry,
  DeviceInfo: rnCore.DeviceInfo,
  Networking: rnCore.Networking,
  Touchable: rnCore.Touchable,
  TouchableNativeFeedback: rnCore.TouchableNativeFeedback,
  registerCallableModule: rnCore.registerCallableModule,
  useAnimatedValue: rnCore.useAnimatedValue,
  useAnimatedValueXY: rnCore.useAnimatedValueXY,
  useAnimatedColor: rnCore.useAnimatedColor,
  usePressability: rnCore.usePressability,
  UIManager,
  findNodeHandle,
  Alert,
  ActionSheetIOS,
  Linking,
  Share,
  BackHandler,
  AppState,
  Keyboard,
  StatusBar,
  I18nManager,
  LogBox,
  InteractionManager: rnComplete.InteractionManager,
  Settings: rnComplete.Settings,
  DevMenu: rnComplete.DevMenu,
  DevSettings: rnComplete.DevSettings,
  DynamicColorIOS: rnComplete.DynamicColorIOS,
  PlatformColor: rnComplete.PlatformColor,
  processColor: rnComplete.processColor,
  Systrace: rnComplete.Systrace,
  PushNotificationIOS: rnComplete.PushNotificationIOS,
  VirtualViewMode: rnComplete.VirtualViewMode,
  unstable_VirtualArray: rnVirtual.VirtualArray,
  unstable_createVirtualCollectionView: rnVirtual.createVirtualCollectionView,
  unstable_VirtualColumn: rnVirtual.VirtualColumn,
  unstable_VirtualColumnGenerator: rnVirtual.VirtualColumnGenerator,
  unstable_VirtualRow: rnVirtual.VirtualRow,
  unstable_getScrollParent: rnVirtual.getScrollParent,
  unstable_DEFAULT_INITIAL_NUM_TO_RENDER: rnVirtual.DEFAULT_INITIAL_NUM_TO_RENDER,
  unstable_NativeView: "View",
  unstable_NativeText: "Text",
  unstable_TextAncestorContext: TextAncestorContext,
  unstable_VirtualView: codegen.codegenNativeComponent("VirtualView"),
  AccessibilityInfo,
  PanResponder,
  Easing,
  Animated,
  LayoutAnimation,
  Clipboard,
  Vibration,
  ToastAndroid,
  PermissionsAndroid,
  DrawerLayoutAndroid: p3Components.DrawerLayoutAndroid,
  ProgressBarAndroid: p3Components.ProgressBarAndroid,
  InputAccessoryView: p3Components.InputAccessoryView,
  codegenNativeComponent: codegen.codegenNativeComponent,
  codegenNativeCommands: codegen.codegenNativeCommands,
  NativeComponentRegistry: codegen.NativeComponentRegistry,
  requireNativeComponent: codegen.requireNativeComponent,
  experimental_LayoutConformance: codegen.codegenNativeComponent("LayoutConformance"),
  // Re-exported so `require('react-native')` also serves as the
  // renderer's entry point for the SevynOS app entry.
  __sevynRenderer: renderer,
};

// Unknown exports (RN P3): import/probe stays safe (libraries
// feature-detect), but rendering or calling one throws loudly
// naming the export — the old null-rendering stub was a silent
// fake. Every vendored export is classified in rn-inventory.js;
// an unknown name here is unclassified by definition.
module.exports = new Proxy(exportsObj, {
  get(target, prop) {
    if (prop in target) return target[prop];
    if (prop === "__esModule" || prop === "then" || prop === "default") return undefined;
    if (typeof prop !== "string" || prop.startsWith("$$")) return undefined;
    const name = prop;
    return function UnknownRNExport() {
      throw p3.unsupportedError(
        "react-native export '" +
          name +
          "' — unclassified; classify it in rn-inventory.js",
      );
    };
  },
});
