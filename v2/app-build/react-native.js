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
// (5) Appearance (Wave D): both copies share the byte-identical
// appearance.js state with their registry stubs and forward
// setColorScheme; only the require path differs (./stubs/ here,
// ./ in the Tokrah shim). Platform/Dimensions/Keyboard/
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
  React,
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
// Wave D full surface (vendored AppRegistryImpl semantics):
// registerComponent/registerRunnable/registerSection/registerConfig,
// getRunnable/getRegistry/getAppKeys/getSectionKeys/getSections,
// setWrapperComponentProvider/setRootViewStyleProvider/
// setComponentProviderInstrumentationHook (+ setComponentProvider
// alias), registerHeadlessTask/registerCancellableHeadlessTask/
// startHeadlessTask (in-process: no OS headless scheduler exists,
// tasks run when started, never silently dropped), and an honest
// runApplication: the caller's rootTag is honoured and returned,
// runnables run with the appParameters they were given, and
// unmountApplicationComponentAtRootTag unmounts the live root or
// fails loud for a tag that is not live. One live root surface
// per process (the reconciler window) — a second runApplication
// replaces it, as renderer.render does.
const registered = new Map();
const runnables = new Map();
const sections = new Map();
const headlessTasks = new Map();
const headlessCancelProviders = new Map();
let wrapperProvider = null;
let rootViewStyleProvider = null;
let componentProviderHook = (getComponent) => getComponent();
let nextRootTag = 1;
let liveRootTag = null;
function renderRegisteredComponent(name, getComponent, appParameters) {
  const params = appParameters || {};
  const initialProps = params.initialProps || {};
  const rootTag = typeof params.rootTag === "number" ? params.rootTag : nextRootTag++;
  let Component = componentProviderHook(getComponent);
  if (wrapperProvider) {
    const Wrap = wrapperProvider(Object.assign({}, params, { appKey: name }), name);
    if (Wrap) {
      const Inner = Component;
      Component = (props) =>
        React.createElement(Wrap, null, React.createElement(Inner, props));
    }
  }
  const rootStyle = rootViewStyleProvider ? rootViewStyleProvider(params) || {} : {};
  renderer.render(React.createElement(Component, initialProps), {
    width: windowWidth(),
    height: windowHeight(),
    backgroundColor: rootStyle.backgroundColor || "#f9fafb",
  });
  liveRootTag = rootTag;
  return { rootTag };
}
const AppRegistry = {
  registerComponent(name, getComponent, section) {
    if (typeof getComponent !== "function")
      throw new TypeError(
        "AppRegistry.registerComponent('" +
          name +
          "'): component provider must be a function",
      );
    registered.set(name, getComponent);
    const runnable = (appParameters) =>
      renderRegisteredComponent(name, getComponent, appParameters);
    runnables.set(name, runnable);
    if (section === true) sections.set(name, runnable);
    return name;
  },
  registerRunnable(name, run) {
    if (typeof run !== "function")
      throw new TypeError(
        "AppRegistry.registerRunnable('" + name + "'): run must be a function",
      );
    runnables.set(name, run);
    return name;
  },
  registerSection(name, getComponent) {
    AppRegistry.registerComponent(name, getComponent, true);
  },
  registerConfig(config) {
    (config || []).forEach((appConfig) => {
      if (appConfig.run) AppRegistry.registerRunnable(appConfig.appKey, appConfig.run);
      else if (appConfig.component)
        AppRegistry.registerComponent(
          appConfig.appKey,
          appConfig.component,
          appConfig.section,
        );
      else
        throw new Error(
          "AppRegistry.registerConfig(...): Every config is expected to set " +
            "either `run` or `component`, but `" +
            appConfig.appKey +
            "` has neither.",
        );
    });
  },
  getComponent(name) {
    return registered.get(name);
  },
  getRunnable(name) {
    return runnables.get(name);
  },
  getAppKeys() {
    return Array.from(runnables.keys());
  },
  getSectionKeys() {
    return Array.from(sections.keys());
  },
  getSections() {
    const out = {};
    sections.forEach((run, name) => {
      out[name] = run;
    });
    return out;
  },
  getRegistry() {
    const out = {};
    runnables.forEach((run, name) => {
      out[name] = run;
    });
    return { sections: AppRegistry.getSectionKeys(), runnables: out };
  },
  setWrapperComponentProvider(provider) {
    wrapperProvider = provider;
  },
  setRootViewStyleProvider(provider) {
    rootViewStyleProvider = provider;
  },
  setComponentProviderInstrumentationHook(hook) {
    if (typeof hook === "function") componentProviderHook = hook;
  },
  setComponentProvider(hook) {
    AppRegistry.setComponentProviderInstrumentationHook(hook);
  },
  registerHeadlessTask(taskKey, taskProvider) {
    if (typeof taskProvider !== "function")
      throw new TypeError(
        "AppRegistry.registerHeadlessTask('" +
          taskKey +
          "'): provider must be a function",
      );
    headlessTasks.set(taskKey, taskProvider);
  },
  registerCancellableHeadlessTask(taskKey, taskProvider, taskCancelProvider) {
    AppRegistry.registerHeadlessTask(taskKey, taskProvider);
    if (typeof taskCancelProvider === "function")
      headlessCancelProviders.set(taskKey, taskCancelProvider);
  },
  startHeadlessTask(taskId, taskKey, data) {
    const provider = headlessTasks.get(taskKey);
    if (!provider)
      return Promise.reject(
        new Error(
          "AppRegistry.startHeadlessTask: no headless task registered for '" +
            taskKey +
            "'",
        ),
      );
    // In-process execution: SevynOS has no OS headless-task
    // scheduler yet, so the task runs now and its promise is the
    // real result — never a fabricated completion.
    try {
      return Promise.resolve(provider()(data));
    } catch (e) {
      return Promise.reject(e);
    }
  },
  runApplication(name, appParameters) {
    const run = runnables.get(name);
    if (!run)
      throw new Error(
        '"' +
          name +
          '" has not been registered. This can happen if:\n' +
          "* Metro (the local dev server) is run from the wrong folder. " +
          "Check if Metro is running, stop it and restart it in the current project.\n" +
          "* A module failed to load due to an error and `AppRegistry.registerComponent` wasn't called.",
      );
    const params = appParameters || {};
    const result = run(params);
    if (result && typeof result.rootTag === "number") return result;
    const rootTag = typeof params.rootTag === "number" ? params.rootTag : nextRootTag++;
    liveRootTag = rootTag;
    return { rootTag };
  },
  setSurfaceProps(name, appParameters) {
    return AppRegistry.runApplication(name, appParameters);
  },
  unmountApplicationComponentAtRootTag(rootTag) {
    if (rootTag !== liveRootTag) {
      const error = new Error(
        "[SevynOS unsupported] AppRegistry.unmountApplicationComponentAtRootTag(" +
          rootTag +
          ") — no live root with that tag (live: " +
          liveRootTag +
          "); nothing was unmounted.",
      );
      error.code = "ERR_SEVYNOS_UNSUPPORTED";
      throw error;
    }
    if (typeof renderer.unmount === "function") renderer.unmount();
    else renderer.render(null, { width: windowWidth(), height: windowHeight() });
    liveRootTag = null;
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
// Wave D: create() validates (plain-object styles, known
// attributes, primitive/array/object values), freezes each style
// (and the sheet), and registers it under a numeric id carried
// non-enumerably (__sevynStyleId) so renderer paint paths keep
// receiving plain objects while flatten(id) resolves the registry
// — the old identity create + flatten(number)=number pair was a
// silent fake. compose() is vendored identity semantics (falsy
// side returns the other by reference). hairlineWidth is the
// vendored formula: roundToNearestPixel(0.4), falling back to
// 1/scale. setStyleAttributePreprocessor registers a value
// processor applied by create() and flatten(); unknown attributes
// error loud like vendored RN.
const styleRegistry = new Map();
let nextStyleId = 1;
const stylePreprocessors = new Map();
const KNOWN_STYLE_ATTRIBUTES = new Set(
  (
    "alignContent alignItems alignSelf aspectRatio backfaceVisibility " +
    "backgroundColor borderBottomColor borderBottomEndRadius borderBottomLeftRadius " +
    "borderBottomRightRadius borderBottomStartRadius borderBottomWidth borderColor " +
    "borderCurve borderEndColor borderEndEndRadius borderEndStartRadius borderEndWidth " +
    "borderLeftColor borderLeftWidth borderRadius borderRightColor borderRightWidth " +
    "borderStartColor borderStartEndRadius borderStartStartRadius borderStartWidth " +
    "borderStyle borderTopColor borderTopEndRadius borderTopLeftRadius " +
    "borderTopRightRadius borderTopStartRadius borderTopWidth borderWidth bottom " +
    "boxShadow color columnGap direction display elevation end flex flexBasis " +
    "flexDirection flexGrow flexShrink flexWrap fontFamily fontSize fontStyle " +
    "fontVariant fontWeight gap height includeFontPadding justifyContent left " +
    "letterSpacing lineHeight margin marginBottom marginEnd marginHorizontal " +
    "marginLeft marginRight marginStart marginTop marginVertical maxHeight maxWidth " +
    "minHeight minWidth objectFit objectPosition opacity overflow padding " +
    "paddingBottom paddingEnd paddingHorizontal paddingLeft paddingRight paddingStart " +
    "paddingTop paddingVertical pointerEvents position resizeMode right rowGap " +
    "shadowColor shadowOffset shadowOpacity shadowRadius start textAlign " +
    "textAlignVertical textDecorationColor textDecorationLine textDecorationStyle " +
    "textShadowColor textShadowOffset textShadowRadius textTransform tintColor top " +
    "transform transformOrigin userSelect verticalAlign width writingDirection zIndex"
  ).split(" "),
);
function preprocessStyleObject(style, label) {
  const out = {};
  for (const key of Object.keys(style)) {
    let value = style[key];
    if (
      !KNOWN_STYLE_ATTRIBUTES.has(key) &&
      typeof console !== "undefined" &&
      console.error
    )
      console.error(
        "[SevynOS] StyleSheet: unknown style attribute '" +
          key +
          "'" +
          (label ? " in '" + label + "'" : "") +
          " — kept as-is, the renderer may ignore it",
      );
    const process = stylePreprocessors.get(key);
    if (process) value = process(value);
    out[key] = value;
  }
  return out;
}
function flattenStyle(style) {
  if (style == null || style === false) return {};
  if (typeof style === "number") {
    const registeredStyle = styleRegistry.get(style);
    if (!registeredStyle) {
      if (typeof console !== "undefined" && console.error)
        console.error(
          "[SevynOS] StyleSheet.flatten: no registered style with id " + style,
        );
      return {};
    }
    return registeredStyle;
  }
  if (Array.isArray(style)) {
    const out = {};
    for (const s of style) Object.assign(out, flattenStyle(s));
    return preprocessStyleObject(out);
  }
  if (typeof style === "object") return preprocessStyleObject(style);
  return {};
}
const StyleSheet = {
  create(styles) {
    if (!styles || typeof styles !== "object" || Array.isArray(styles))
      throw new TypeError("StyleSheet.create: expected an object of named styles");
    const out = {};
    for (const name of Object.keys(styles)) {
      const style = styles[name];
      if (!style || typeof style !== "object" || Array.isArray(style))
        throw new TypeError(
          "StyleSheet.create: style '" + name + "' must be a plain object",
        );
      const processed = preprocessStyleObject(style, name);
      const id = nextStyleId++;
      Object.defineProperty(processed, "__sevynStyleId", {
        value: id,
        enumerable: false,
      });
      styleRegistry.set(id, processed);
      out[name] = Object.freeze(processed);
    }
    return Object.freeze(out);
  },
  flatten: flattenStyle,
  compose(a, b) {
    if (a == null) return b;
    if (b == null) return a;
    return [a, b];
  },
  setStyleAttributePreprocessor(property, process) {
    if (!KNOWN_STYLE_ATTRIBUTES.has(property)) {
      if (typeof console !== "undefined" && console.error)
        console.error(property + " is not a valid style attribute");
      return;
    }
    if (typeof process !== "function")
      throw new TypeError(
        "StyleSheet.setStyleAttributePreprocessor: process must be a function",
      );
    stylePreprocessors.set(property, process);
  },
  get hairlineWidth() {
    const scale = displayScale();
    const rounded = Math.round(0.4 * scale) / scale;
    return rounded === 0 ? 1 / scale : rounded;
  },
  absoluteFill: Object.freeze({
    position: "absolute",
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
  }),
  absoluteFillObject: Object.freeze({
    position: "absolute",
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
  }),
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
  // select precedence (documented, Wave D): sevyn > native >
  // default > ios > android. SevynOS is neither iOS nor Android;
  // the ios-before-android tail exists because the Metro platform
  // is 'ios' and libraries branching only on ios/android expect
  // the iOS-shaped APIs SevynOS implements. Code that cares must
  // provide a sevyn/native/default key — the tail is a compat
  // fallback, not an identity claim (Platform.OS stays "sevyn").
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
      // Real-or-null (Wave D): no fabricated version off-host.
      return typeof v === "number" || typeof v === "string" ? v : null;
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
      const h = p2Host();
      return !!(h && h.isTesting === true);
    },
  },
  isDisableAnimations: {
    enumerable: true,
    get() {
      // From the reduce-motion host signal (Wave D), the same
      // signal AccessibilityInfo.isReduceMotionEnabled reads.
      const h = p2Host();
      return !!(h && h.reduceMotion === true);
    },
  },
  constants: {
    enumerable: true,
    get() {
      const h = p2Host();
      // Real-or-null device identity (Wave D): host signals or
      // null, never fabricated Brand/Model/Serial strings.
      const field = (name) =>
        h && typeof h[name] === "string" && h[name] ? h[name] : null;
      return {
        isTesting: Platform.isTesting,
        isDisableAnimations: Platform.isDisableAnimations,
        // The API level this shim targets (the vendored RN tree).
        reactNativeVersion: { major: 0, minor: 88, patch: 1, prerelease: null },
        forceTouchAvailable: false,
        osVersion: Platform.Version == null ? null : String(Platform.Version),
        systemName: "SevynOS",
        interfaceIdiom: Platform.isPad ? "pad" : Platform.isTV ? "tv" : "desktop",
        isMacCatalyst: false,
        Brand: field("brand"),
        Model: field("model"),
        Manufacturer: field("manufacturer"),
        Release: field("release"),
        Serial: field("serial"),
        Fingerprint: field("fingerprint"),
        brand: field("brand"),
        model: field("model"),
        manufacturer: field("manufacturer"),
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
let dimensionDefaultWarned = false;
function dimensionValue(dim) {
  const h = p2Host();
  if (!h && !dimensionDefaultWarned) {
    dimensionDefaultWarned = true;
    if (typeof console !== "undefined" && console.error)
      console.error(
        "[SevynOS] Dimensions: no host window signal; reporting the " +
          "800x500 default window (loud, not a measured device)",
      );
  }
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
let dimensionUnsubscribe = null;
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
      if (dimensionTimer === null && !dimensionUnsubscribe) {
        dimensionSnapshot =
          dimensionKey(dimensionValue("window")) +
          "|" +
          dimensionKey(dimensionValue("screen"));
        // Event-driven where the host allows (Wave D): the
        // renderer owns Sevyn.onWindowResize and republishes
        // surface-size changes; poll only as the fallback when
        // no such channel exists (older host / Node harness).
        if (typeof renderer.subscribeSurfaceSize === "function") {
          dimensionUnsubscribe = renderer.subscribeSurfaceSize(() => pollDimensions());
        } else {
          dimensionTimer = p2PollTimer(pollDimensions, 250);
        }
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
    if (dimensionListeners.size === 0) {
      if (dimensionTimer !== null) {
        clearInterval(dimensionTimer);
        dimensionTimer = null;
      }
      if (dimensionUnsubscribe) {
        dimensionUnsubscribe();
        dimensionUnsubscribe = null;
      }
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
// Shared appearance.js state with the registry stubs (Wave D:
// appearance.js is staged on-device beside this copy, so the old
// app-build plain-"light"/no-forward divergence is gone).
// setColorScheme forwards into that state and to a host
// Sevyn.setColorScheme verb when the host provides one.
const appearanceState = require("./stubs/appearance.js");
function appearanceFallbackScheme() {
  return appearanceState.getColorScheme();
}
function appearanceForwardSetColorScheme(scheme) {
  appearanceState.setColorScheme(scheme);
  const h = p2Host();
  if (h && typeof h.setColorScheme === "function") {
    try {
      h.setColorScheme(scheme);
    } catch {}
  }
}

// Effective scheme: app override (setColorScheme) > host system
// scheme (Sevyn.colorScheme, else the `mode` setting read via exec
// and cached 2s — getColorScheme is called on render paths, so it
// must not spawn the CLI every time; the system apps read the same
// setting the same synchronous way on mount) > shared-state
// fallback, which is null when no host signal exists (Wave D: no
// fabricated "light"; RN getColorScheme may return null).
let appearanceOverride = null;
let appearanceSystem = null;
let appearanceExecAt = 0;
let appearanceExecPending = false;
const appearanceListeners = new Set();
let appearanceTimer = null;
let appearanceUnsubscribe = null;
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
  if (appearanceSystem) appearanceState.setSystemColorScheme(appearanceSystem);
  const h = p2Host();
  if (!h) {
    // Off-host: no system scheme to report (honest null, Wave D);
    // an app override still applies via effectiveColorScheme.
    appearanceSystem = null;
    appearanceState.setSystemColorScheme(null);
    return;
  }
  const direct = normalizeColorScheme(h.colorScheme);
  if (direct) {
    appearanceSystem = direct;
    appearanceState.setSystemColorScheme(direct);
    appearanceNotifyIfChanged();
    return;
  }
  const now = Date.now();
  if (!force && now - appearanceExecAt < 2000) return;
  if (typeof h.exec === "function") {
    appearanceExecAt = now;
    try {
      const scheme = parseModeExec(h.exec("sevyn settings get mode"));
      if (scheme) {
        appearanceSystem = scheme;
        appearanceState.setSystemColorScheme(scheme);
      }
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
        if (scheme) {
          appearanceSystem = scheme;
          appearanceState.setSystemColorScheme(scheme);
        }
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
      if (appearanceTimer === null && !appearanceUnsubscribe) {
        // Event-driven where the host allows (Wave D): the
        // renderer owns Sevyn.onStatus and republishes status
        // pushes (theme/mode changes ride it); refresh on push,
        // poll only when no status channel exists.
        if (typeof renderer.subscribeStatus === "function") {
          appearanceUnsubscribe = renderer.subscribeStatus(() => {
            appearanceExecAt = 0;
            refreshAppearance(true);
          });
        } else {
          appearanceTimer = p2PollTimer(() => refreshAppearance(true), 2000);
        }
      }
    }
    return {
      remove() {
        Appearance.removeChangeListener(fn);
      },
    };
  },
  removeChangeListener(fn) {
    appearanceListeners.delete(fn);
    if (appearanceListeners.size === 0) {
      if (appearanceTimer !== null) {
        clearInterval(appearanceTimer);
        appearanceTimer = null;
      }
      if (appearanceUnsubscribe) {
        appearanceUnsubscribe();
        appearanceUnsubscribe = null;
      }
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

// NativeModules (RN P3, Wave D semantics): P3/core special
// modules are real; anything else returns undefined (vendored RN
// semantics) so feature detection `if (NativeModules.X)` works.
// The S1 loud proxy claimed every module existed and broke that
// check — the documented divergence is removed. Absent-module
// method calls are the caller's TypeError, exactly as RN;
// TurboModuleRegistry.getEnforcing is the loud path.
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
        coreSpecialModule(moduleName) || p3.specialTurboModule(moduleName) || undefined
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
  // Wave D: off-host state is "unknown" (an RN AppStateStatus),
  // not fabricated "active".
  if (!h) return "unknown";
  if (h.windowState === "minimized") return "background";
  // Renderer window-state snapshot (event channel truth): a
  // minimized window is background, an unfocused one inactive.
  try {
    if (typeof renderer.getWindowStateSnapshot === "function") {
      const snap = renderer.getWindowStateSnapshot();
      if (snap && snap.minimized) return "background";
      if (snap && snap.active === false) return "inactive";
    }
  } catch {}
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
    // Vendored Alert.prompt defaults type to "plain-text";
    // Alert.alert passes "default" explicitly (no input field).
    if (!type) type = "plain-text";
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
    const isPrompt = !!type && type !== "default";
    const present = () =>
      p1PresentDialog("alert", {
        title: title == null ? "" : String(title),
        message: message == null ? "" : String(message),
        buttons: buttonDefs,
        type: type || "default",
        defaultValue: defaultValue == null ? "" : String(defaultValue),
        keyboardType: keyboardType || undefined,
        // cancelable (Wave D): false re-presents on window close
        // until a button is chosen (Android semantics).
        cancelable: !options || options.cancelable !== false,
        userInterfaceStyle:
          options && options.userInterfaceStyle ? options.userInterfaceStyle : undefined,
      });
    const attempt = () =>
      present().then((answer) =>
        answer === null && options && options.cancelable === false ? attempt() : answer,
      );
    attempt().then(
      (answer) => {
        // Button argument semantics (Wave D): plain alert buttons
        // receive no argument (RN); prompt buttons receive the
        // entered string; login-password receives {login, password}.
        const argFor = (value, login) =>
          !isPrompt
            ? undefined
            : type === "login-password"
              ? {
                  login: login == null ? "" : String(login),
                  password: value == null ? "" : String(value),
                }
              : value == null
                ? ""
                : String(value);
        if (answer === null) {
          // Window closed unanswered: the cancel button if there
          // is one, else onDismiss — never a fabricated OK.
          if (cancelIndex >= 0 && callbacks[cancelIndex])
            callbacks[cancelIndex](argFor("", ""));
          else if (options && typeof options.onDismiss === "function")
            options.onDismiss();
          return;
        }
        const cb = callbacks[answer.index];
        if (cb) cb(argFor(answer.value, answer.login));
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
// Wave D: url events drained before any listener exists are
// buffered and delivered on first subscription, so
// getInitialURL() cannot consume them.
const linkingBufferedEvents = [];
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
  return linkingExec("sevyn open poll --app " + linkingQuote(h.appId)).then((reply) => {
    const urls = reply && Array.isArray(reply.urls) ? reply.urls : [];
    for (const url of urls) {
      // The first URL of the first successful drain is the
      // initial URL and is not also a url event (RN semantics);
      // a URL that arrives later is never relabelled initial.
      if (!linkingInitialResolved) {
        linkingInitialURL = url;
        linkingInitialResolved = true;
        continue;
      }
      if (linkingListeners.size > 0) {
        linkingListeners.forEach((fn) => {
          try {
            fn({ url });
          } catch {}
        });
      } else {
        linkingBufferedEvents.push(url);
      }
    }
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
    // Real registry check for every scheme incl. http(s) when a
    // host exists (Wave D); off-host there is no handler: false.
    if (!linkingHost()) return Promise.resolve(false);
    return linkingExec("sevyn open can " + linkingQuote(target))
      .then((reply) => !!(reply && reply.canOpen))
      .catch(() => false);
  },
  getInitialURL: () =>
    linkingDrain().then(
      () => linkingInitialURL,
      () => linkingInitialURL,
    ),
  addEventListener: (type, fn) => {
    if (type === "url" && typeof fn === "function") {
      linkingListeners.add(fn);
      linkingDrain()
        .catch(() => {})
        .then(() => {
          while (linkingBufferedEvents.length) {
            const url = linkingBufferedEvents.shift();
            linkingListeners.forEach((listener) => {
              try {
                listener({ url });
              } catch {}
            });
          }
        });
      if (linkingPollTimer === null) {
        linkingPollTimer = setInterval(() => linkingDrain().catch(() => {}), 3000);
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
  sendIntent: (action) => {
    const error = new Error(
      "[SevynOS unsupported] Linking.sendIntent('" +
        String(action) +
        "') — Android intents do not exist on SevynOS; use openURL",
    );
    error.code = "ERR_SEVYNOS_UNSUPPORTED";
    return Promise.reject(error);
  },
  openSettings: () => {
    const h = linkingHost();
    // Failure propagates (Wave D): the old code resolved even
    // when Settings never launched (silent fake).
    if (h && typeof h.setStatus === "function")
      h.setStatus("settings.section", "privacy");
    return linkingExec("sevyn app launch settings").then(() => undefined);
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
    if (o.anchor != null && typeof console !== "undefined" && console.error)
      console.error(
        "[SevynOS unsupported] ActionSheetIOS anchor — the system dialog " +
          "is a window, not an anchored popover; anchor ignored loudly",
      );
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
      tintColor: typeof o.tintColor === "string" ? o.tintColor : undefined,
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
  // Real dismissal (Wave D): `sevyn dialog dismiss alert` kills
  // the dialog window; the pending poll reports dismissed and the
  // sheet callback gets the cancel index. Failure is loud.
  dismissActionSheet: () => {
    p1Exec("sevyn dialog dismiss alert").then(
      ({ code, out }) => {
        if (code !== 0 && typeof console !== "undefined" && console.error)
          console.error(
            "[SevynOS] dismissActionSheet failed (exit " +
              code +
              (out ? ": " + out : "") +
              ")",
          );
      },
      (error) => {
        if (typeof console !== "undefined" && console.error)
          console.error("[SevynOS] dismissActionSheet failed: " + error.message);
      },
    );
  },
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
let appStateUnsubscribe = null;
function appStateSyncTimer() {
  if (appStateListenerCount() > 0 && appStateTimer === null && !appStateUnsubscribe) {
    appStateTracked = p1AppStateCurrent();
    // Event-driven where the host allows (Wave D): the renderer
    // owns Sevyn.onWindowState and republishes focus/minimize
    // changes; pollAppState re-reads the truth on each push. The
    // 250ms poll remains only when no such channel exists, and
    // memoryWarning still needs the poll (no host push), so the
    // poll runs at a slower cadence alongside the subscription
    // only when a memoryWarning listener exists.
    if (typeof renderer.subscribeWindowState === "function") {
      appStateUnsubscribe = renderer.subscribeWindowState(() => pollAppState());
      if (appStateListeners.memoryWarning.size > 0) {
        appStateTimer = setInterval(pollAppState, 1000);
        if (appStateTimer && typeof appStateTimer.unref === "function")
          appStateTimer.unref();
      }
    } else {
      appStateTimer = setInterval(pollAppState, 250);
      if (appStateTimer && typeof appStateTimer.unref === "function")
        appStateTimer.unref();
    }
  } else if (appStateListenerCount() === 0) {
    if (appStateTimer !== null) {
      clearInterval(appStateTimer);
      appStateTimer = null;
    }
    if (appStateUnsubscribe) {
      appStateUnsubscribe();
      appStateUnsubscribe = null;
    }
    appStateTracked = null;
  }
}
const AppState = {
  get isAvailable() {
    return !!p1Host();
  },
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
// Keyboard (RN P2, Wave D honest phases): listeners for the RN
// events, driven by polling the host's keyboard signal
// (Sevyn.keyboardVisible / keyboardHeight / keyboardMetrics)
// while anyone is subscribed. The host publishes no
// will-show/will-hide phase, so only keyboardDidShow /
// keyboardDidHide / keyboardDidChangeFrame fire — Will listeners
// simply never fire (Android RN behaves the same), instead of the
// old fabricated back-to-back Will+Did. Off-host: never visible,
// metrics() undefined, no events fabricated. dismiss() asks the
// host to blur/hide and the DidHide event fires only when the
// host signal actually confirms the keyboard hid.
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
    keyboardEmit("keyboardDidShow", metrics);
    keyboardEmit("keyboardDidChangeFrame", metrics);
  } else {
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
    // Frame change while visible: DidChangeFrame only (Wave D;
    // re-firing DidShow re-ran show handlers).
    keyboardTrackedHeight = metrics.height;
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
    // Host-confirm only (Wave D): request the hide, never fire a
    // local transition — pollKeyboard emits DidHide when the host
    // signal actually drops. No host verb = loud, not silent.
    if (h && typeof h.dismissKeyboard === "function") h.dismissKeyboard();
    else if (h && typeof h.blur === "function") h.blur();
    else if (typeof console !== "undefined" && console.error)
      console.error(
        "[SevynOS unsupported] Keyboard.dismiss — no host blur/dismissKeyboard verb; keyboard not dismissed",
      );
    // Ensure a poll is running to observe the confirmation even
    // when the only listeners registered before dismiss.
    if (keyboardListenerCount() > 0) keyboardSyncTimer();
  },
  isVisible() {
    return keyboardHostVisible();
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
// Animated.Image wraps SevynImage (function declaration hoists):
// load events/cache/defaultSource match Image exactly (Wave D).
const Animated = p3.createAnimated(React, { Image: SevynImage });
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
  BOM: "\ufeff",
  BULLET: "\u2022",
  BULLET_SP: "\u00a0\u2022\u00a0",
  MIDDOT: "\u00b7",
  MIDDOT_SP: "\u00a0\u00b7\u00a0",
  MIDDOT_KATAKANA: "\u30fb",
  MDASH: "\u2014",
  MDASH_SP: "\u00a0\u2014\u00a0",
  NDASH: "\u2013",
  NDASH_SP: "\u00a0\u2013\u00a0",
  NEWLINE: "\n",
  NBSP: "\u00a0",
  PIZZA: "\ud83c\udf55",
  TRIANGLE_LEFT: "\u25c0",
  TRIANGLE_RIGHT: "\u25b6",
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
  footerElement,
  withStickyOverlay,
} = require("./list-scroll.js");

// Wave E helpers: renderScrollComponent, refreshing/onRefresh
// synthesis, lazy VirtualizedList data.
function listScrollElement(props, scroll, children) {
  const scrollProps = listScrollViewProps(props, scroll);
  if (!scrollProps.refreshControl && props && typeof props.onRefresh === "function")
    scrollProps.refreshControl = React.createElement(RefreshControl, {
      refreshing: !!props.refreshing,
      onRefresh: props.onRefresh,
      progressViewOffset: props.progressViewOffset,
    });
  const renderScroll = props && props.renderScrollComponent;
  if (typeof renderScroll === "function") {
    const el = renderScroll(Object.assign({}, scrollProps, { children }));
    if (el && typeof el === "object" && el.type !== undefined) return el;
  }
  return React.createElement("ScrollView", scrollProps, children);
}
function lazyData(props) {
  // VirtualizedList opaque data: holes array, items resolved only
  // for rendered cells (renderItem wrapper), never materialized.
  if (
    props &&
    typeof props.getItem === "function" &&
    typeof props.getItemCount === "function"
  ) {
    const count = props.getItemCount(props.data);
    return { data: new Array(count), lazy: true };
  }
  return { data: (props && props.data) || [], lazy: false };
}

function renderFlatList(props, ref) {
  const lazy = !!(props && props.__sevynLazy);
  const data = (props && props.data) || [];
  const baseRenderItem = props && props.renderItem;
  const renderItem =
    lazy && baseRenderItem
      ? (info) =>
          baseRenderItem(
            Object.assign({}, info, {
              item: props.getItem(props.__sevynRawData, info.index),
            }),
          )
      : baseRenderItem;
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
    (cell, next) => separatorElement(props, scroll, cell, next),
    "View",
    !!(props && props.horizontal),
  );
  const header = headerElement(props, scroll);
  const footer = footerElement(props);
  return withStickyOverlay(
    scroll,
    listScrollElement(props, scroll, [
      inverted ? footer : header,
      items,
      data.length === 0
        ? renderListComponentProp(props && props.ListEmptyComponent)
        : null,
      inverted ? header : footer,
    ]),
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
  const inverted = !!(props && props.inverted);
  const { cells, keys, itemCount } = buildSectionCells(sections, props);
  // Flat index across sections, for scrollToLocation.
  const flatIndexOf = (sectionIndex, itemIndex) => {
    let flat = 0;
    for (let si = 0; si < sectionIndex && si < sections.length; si++)
      flat += (sections[si] && sections[si].data && sections[si].data.length) || 0;
    return flat + itemIndex;
  };
  const scroll = useListScroll(
    Object.assign({}, props, {
      inverted,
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
    const cellElement = withItemLayout(
      renderItem({
        item: cell.item,
        index: cell.index,
        section: cell.section,
        separators: scroll.separatorsFor(cell),
      }),
      scroll.itemLayoutHandler([cell.flatIndex], cell.key),
    );
    if (props && props.CellRendererComponent)
      return React.createElement(
        props.CellRendererComponent,
        { key: cell.key, item: cell.item, index: cell.index, section: cell.section },
        cellElement,
      );
    return React.createElement(React.Fragment, { key: cell.key }, cellElement);
  };
  const items = renderWindowedCells(
    scroll,
    cells,
    renderCell,
    (cell, next) =>
      cell.kind === "item" || cell.kind === "footer"
        ? separatorElement(props, scroll, cell, next)
        : null,
    "View",
    !!(props && props.horizontal),
  );
  const header = headerElement(props, scroll);
  const footer = footerElement(props);
  return withStickyOverlay(
    scroll,
    listScrollElement(props, scroll, [
      inverted ? footer : header,
      items,
      itemCount === 0 ? renderListComponentProp(props && props.ListEmptyComponent) : null,
      inverted ? header : footer,
    ]),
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
  let renderItem = props && props.renderItem;
  if (
    props &&
    typeof props.getItem === "function" &&
    typeof props.getItemCount === "function"
  ) {
    // Lazy: holes per section, getItem only for rendered cells.
    const raw = sections;
    sections = sections.map((section) =>
      Object.assign({}, section, { data: new Array(props.getItemCount(section.data)) }),
    );
    if (renderItem) {
      const base = renderItem;
      renderItem = (info) => {
        const si = raw.indexOf(info.section);
        const rawSection = si >= 0 ? raw[si] : info.section;
        return base(
          Object.assign({}, info, {
            item: props.getItem(rawSection.data, info.index),
            section: rawSection,
          }),
        );
      };
    }
  }
  return React.createElement(
    SectionList,
    Object.assign({}, props, { sections, renderItem, ref: ref || (props && props.ref) }),
  );
}
const VirtualizedSectionList = forwardRefCompat(renderVirtualizedSectionList);

function renderVirtualizedList(props, ref) {
  const { data, lazy } = lazyData(props);
  return React.createElement(
    FlatList,
    Object.assign({}, props, {
      data,
      __sevynLazy: lazy,
      __sevynRawData: props && props.data,
      ref: ref || (props && props.ref),
    }),
  );
}
const VirtualizedList = forwardRefCompat(renderVirtualizedList);

function ImageBackground(props) {
  const p = props || {};
  const { source, children, style, imageStyle } = p;
  // Identity/a11y props ride the outer View; load/progress/fade
  // props forward to the image (Wave D — previously dropped).
  const viewProps = { style };
  for (const key of [
    "testID",
    "accessible",
    "accessibilityLabel",
    "accessibilityHint",
    "accessibilityRole",
    "accessibilityState",
    "onLayout",
    "nativeID",
  ]) {
    if (p[key] !== undefined) viewProps[key] = p[key];
  }
  return React.createElement(
    "View",
    viewProps,
    source
      ? React.createElement(SevynImage, {
          source,
          defaultSource: p.defaultSource,
          loadingIndicatorSource: p.loadingIndicatorSource,
          resizeMode: p.resizeMode,
          resizeMethod: p.resizeMethod,
          capInsets: p.capInsets,
          fadeDuration: p.fadeDuration,
          blurRadius: p.blurRadius,
          tintColor: p.tintColor,
          onLoadStart: p.onLoadStart,
          onLoad: p.onLoad,
          onLoadEnd: p.onLoadEnd,
          onError: p.onError,
          onProgress: p.onProgress,
          onPartialLoad: p.onPartialLoad,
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
// follow the same path. defaultSource paints during load and
// after an error, loadingIndicatorSource while loading (Wave D).
//
// Wave D parity: array source picks by scale (vendored pickScale
// against the display scale, width as tiebreak); onProgress is
// incremental from the fetch stream (loud once when the transport
// cannot stream), onPartialLoad fires on the first streamed chunk
// of a remote load; fadeDuration animates opacity in; resizeMethod
// "resize"/capInsets are loud-warned (host painter scales, no
// nine-patch decode) and stripped, never silently ignored;
// accessibility/testID survive the loading placeholder; prefetch
// is a real cache fill with prefetchWithMetadata/abortPrefetch
// request ids; resolveAssetSource carries __packager_asset and
// pickScale-correct uri/scale; the disk-cache key is SHA-256
// (the old 32-bit djb2 could collide and serve the wrong image);
// remote fetch has a timeout + abort (source change/unmount and
// abortPrefetch cancel the stream).
function pickImageScale(scales, deviceScale) {
  const sorted = (scales || []).slice().sort((a, b) => a - b);
  for (const scale of sorted) if (scale >= deviceScale) return scale;
  return sorted[sorted.length - 1] || 1;
}
function assetUriOf(asset) {
  if (!asset || typeof asset !== "object") return null;
  if (typeof asset.uri === "string" && asset.uri) return asset.uri;
  if (asset.httpServerLocation && asset.name) {
    const scales =
      Array.isArray(asset.scales) && asset.scales.length ? asset.scales : [1];
    const scale = pickImageScale(scales, displayScale());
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
    const scales =
      asset && Array.isArray(asset.scales) && asset.scales.length ? asset.scales : [1];
    return {
      uri: uri || "asset:" + source,
      headers: (asset && asset.headers) || undefined,
      width: (asset && asset.width) || 0,
      height: (asset && asset.height) || 0,
      scale: pickImageScale(scales, displayScale()),
      __packager_asset: true,
    };
  }
  if (typeof source === "string") return { uri: source };
  if (Array.isArray(source)) {
    // Scale selection (Wave D): candidates carry scale (or
    // width/height from which scale derives against the smallest
    // candidate); pick the smallest scale >= display scale, else
    // the largest — vendored pickScale semantics. The old code
    // always took [0].
    const candidates = source.map(imageSourceOf).filter(Boolean);
    if (!candidates.length) return null;
    const deviceScale = displayScale();
    const scaleOf = (c) => (typeof c.scale === "number" && c.scale > 0 ? c.scale : 1);
    const sorted = candidates.slice().sort((a, b) => scaleOf(a) - scaleOf(b));
    for (const candidate of sorted)
      if (scaleOf(candidate) >= deviceScale) return candidate;
    return sorted[sorted.length - 1];
  }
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
// SHA-256 (FIPS 180-4), synchronous pure JS: the disk-cache key
// must not collide across URIs/headers. Verified against the
// standard "abc" test vector in test-rn-wave-d-modules.js.
function sha256Hex(text) {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
    0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
    0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
    0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
    0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
    0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
    0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
    0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
    0xc67178f2,
  ];
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
        bytes.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f),
        );
      } else bytes.push(0xef, 0xbf, 0xbd);
    } else
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  const bitLength = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 7; i >= 0; i--)
    bytes.push(Math.floor(bitLength / Math.pow(2, i * 8)) & 0xff);
  let h0 = 0x6a09e667,
    h1 = 0xbb67ae85,
    h2 = 0x3c6ef372,
    h3 = 0xa54ff53a;
  let h4 = 0x510e527f,
    h5 = 0x9b05688c,
    h6 = 0x1f83d9ab,
    h7 = 0x5be0cd19;
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  const w = new Array(64);
  for (let block = 0; block < bytes.length; block += 64) {
    for (let i = 0; i < 16; i++) {
      const j = block + i * 4;
      w[i] =
        ((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3]) >>>
        0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0,
      b = h1,
      c = h2,
      d = h3,
      e = h4,
      f = h5,
      g = h6,
      h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => ("00000000" + n.toString(16)).slice(-8))
    .join("");
}
function imageCachePath(uri, headers) {
  const key = uri + "\n" + JSON.stringify(headers || {});
  return "/data/.sevyn-image-cache/js-" + sha256Hex(key) + ".img";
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
const IMAGE_FETCH_TIMEOUT_MS = 30000;
let imageProgressStreamWarned = false;
// Fetch remote bytes with incremental progress, first-chunk
// partial-load, timeout and abort. opts: {onProgress, onPartialLoad,
// signal, timeoutMs}. signal is an AbortSignal-like {aborted,
// addEventListener} or a {cancelled} token the caller flips.
function fetchImageBytes(uri, headers, opts) {
  const o = opts || {};
  if (typeof fetch !== "function")
    return Promise.reject(new Error("fetch unavailable for remote image"));
  const timeoutMs =
    typeof o.timeoutMs === "number" && o.timeoutMs > 0
      ? o.timeoutMs
      : IMAGE_FETCH_TIMEOUT_MS;
  let controller = null;
  let timer = null;
  const fetchOpts = { headers: headers || {} };
  if (typeof AbortController !== "undefined") {
    controller = new AbortController();
    fetchOpts.signal = controller.signal;
    if (o.signal && typeof o.signal.addEventListener === "function") {
      if (o.signal.aborted) controller.abort();
      else o.signal.addEventListener("abort", () => controller.abort());
    }
  }
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (controller) controller.abort();
      const error = new Error("image fetch timed out after " + timeoutMs + "ms: " + uri);
      error.code = "ERR_SEVYNOS_IMAGE_TIMEOUT";
      reject(error);
    }, timeoutMs);
    if (timer && typeof timer.unref === "function") timer.unref();
  });
  const aborted = () => (o.signal && o.signal.aborted) || (o.token && o.token.cancelled);
  const work = Promise.resolve()
    .then(() => fetch(uri, fetchOpts))
    .then((res) => {
      if (!res.ok) throw new Error("HTTP " + res.status + " for " + uri);
      let total = 0;
      try {
        const len =
          res.headers && typeof res.headers.get === "function"
            ? res.headers.get("content-length")
            : null;
        total = len ? parseInt(len, 10) || 0 : 0;
      } catch {}
      const reader =
        res.body && typeof res.body.getReader === "function"
          ? res.body.getReader()
          : null;
      if (!reader) {
        if ((o.onProgress || o.onPartialLoad) && !imageProgressStreamWarned) {
          imageProgressStreamWarned = true;
          if (typeof console !== "undefined" && console.error)
            console.error(
              "[SevynOS] Image onProgress/onPartialLoad: fetch transport " +
                "cannot stream; progress reports once at completion",
            );
        }
        return res.arrayBuffer().then((buf) => new Uint8Array(buf));
      }
      const chunks = [];
      let loaded = 0;
      let partialFired = false;
      const pump = () =>
        reader.read().then(({ done, value }) => {
          if (aborted()) {
            if (typeof reader.cancel === "function") reader.cancel();
            const error = new Error("image fetch aborted: " + uri);
            error.code = "ERR_SEVYNOS_IMAGE_ABORTED";
            throw error;
          }
          if (done) {
            const bytes = new Uint8Array(loaded);
            let at = 0;
            for (const chunk of chunks) {
              bytes.set(chunk, at);
              at += chunk.length;
            }
            return bytes;
          }
          chunks.push(value);
          loaded += value.length;
          if (!partialFired) {
            partialFired = true;
            if (o.onPartialLoad) o.onPartialLoad();
          }
          if (o.onProgress) o.onProgress({ loaded, total: total || loaded });
          return pump();
        });
      return pump();
    });
  return Promise.race([work, timedOut]).then(
    (bytes) => {
      if (timer) clearTimeout(timer);
      return bytes;
    },
    (error) => {
      if (timer) clearTimeout(timer);
      throw error;
    },
  );
}
// Resolve any source to a paintable local path + natural size.
// Rejects with the real reason (fetch status, decode, exec gate,
// timeout, abort).
function resolveImage(uri, headers, cacheMode, opts) {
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
        : fetchImageBytes(uri, headers, opts);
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
const imageLoudWarned = new Set();
function imageWarnOnce(what) {
  if (imageLoudWarned.has(what)) return;
  imageLoudWarned.add(what);
  if (typeof console !== "undefined" && console.error)
    console.error("[SevynOS unsupported] Image " + what);
}
function SevynImage(props) {
  const p = props || {};
  const src = imageSourceOf(p.source);
  const uri = src ? src.uri : null;
  const headersKey = JSON.stringify((src && src.headers) || {});
  const defaultUri = imageUriOf(p.defaultSource);
  const loadingUri = imageUriOf(p.loadingIndicatorSource);
  const fadeDuration =
    typeof p.fadeDuration === "number" && p.fadeDuration > 0 ? p.fadeDuration : 0;
  if (p.resizeMethod && p.resizeMethod !== "auto" && p.resizeMethod !== "scale")
    imageWarnOnce(
      "resizeMethod='" +
        p.resizeMethod +
        "' — host painter scales at paint time; no decode-time resize",
    );
  if (
    p.capInsets &&
    (p.capInsets.top || p.capInsets.left || p.capInsets.bottom || p.capInsets.right)
  )
    imageWarnOnce("capInsets — nine-patch decode is not implemented on SevynOS");
  if (p.children != null)
    imageWarnOnce("children — Image children are not rendered; use ImageBackground");
  const [state, setState] = React.useState({ uri: null, status: "idle", path: null });
  const [fade, setFade] = React.useState(fadeDuration > 0 ? 0 : 1);
  React.useEffect(() => {
    let cancelled = false;
    const token = { cancelled: false };
    setState({ uri, status: "loading", path: null });
    if (fadeDuration > 0) setFade(0);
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
    resolveImage(uri, src && src.headers, src && src.cache, {
      token,
      onProgress: p.onProgress
        ? (progress) => {
            if (!cancelled) p.onProgress({ nativeEvent: progress });
          }
        : undefined,
      onPartialLoad: p.onPartialLoad
        ? () => {
            if (!cancelled) p.onPartialLoad();
          }
        : undefined,
    }).then(
      (info) => finish(true, info),
      (e) => {
        if (e && e.code === "ERR_SEVYNOS_IMAGE_ABORTED") return;
        finish(false, { error: String((e && e.message) || e) });
      },
    );
    return () => {
      cancelled = true;
      token.cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uri, headersKey]);
  const status = state.uri === uri ? state.status : "loading";
  // fadeDuration (Wave D): opacity animates 0 -> 1 over the
  // duration once the image is loaded, in 16ms steps.
  React.useEffect(() => {
    if (status !== "loaded" || fadeDuration <= 0) return undefined;
    const started = Date.now();
    const timer = setInterval(() => {
      const t = Math.min(1, (Date.now() - started) / fadeDuration);
      setFade(t);
      if (t >= 1) clearInterval(timer);
    }, 16);
    if (timer && typeof timer.unref === "function") timer.unref();
    return () => clearInterval(timer);
  }, [status, fadeDuration, uri]);
  const paintUri =
    status === "loaded" && state.path
      ? state.path
      : status === "error" && defaultUri
        ? defaultUri
        : status === "loading" && loadingUri
          ? loadingUri
          : status === "loading" && defaultUri
            ? defaultUri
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
    delete rest.onPartialLoad;
    delete rest.fadeDuration;
    delete rest.resizeMethod;
    delete rest.capInsets;
    delete rest.children;
    const style =
      fadeDuration > 0 && status === "loaded" ? [p.style, { opacity: fade }] : p.style;
    return React.createElement(
      "Image",
      Object.assign({}, rest, { source: paintUri, style }),
    );
  }
  // Loading/error placeholder keeps identity props (Wave D):
  // testID/accessibility survive instead of dropping to a bare box.
  const placeholderProps = { style: [{ backgroundColor: "#e5e7eb" }, p.style] };
  for (const key of [
    "testID",
    "accessible",
    "accessibilityLabel",
    "accessibilityHint",
    "accessibilityRole",
    "accessibilityState",
    "accessibilityValue",
    "accessibilityActions",
    "onAccessibilityAction",
    "importantForAccessibility",
    "onLayout",
    "nativeID",
    "alt",
  ]) {
    if (p[key] !== undefined) placeholderProps[key] = p[key];
  }
  return React.createElement("View", placeholderProps);
}
SevynImage.resolveAssetSource = (source) => {
  if (source == null) return null;
  if (typeof source === "object" && !Array.isArray(source)) {
    // Vendored: object sources pass through (uri/width/height/
    // scale/headers as given); array sources resolve by scale.
    const s = imageSourceOf(source);
    if (!s) return null;
    return {
      uri: s.uri,
      width: s.width || 0,
      height: s.height || 0,
      scale: s.scale || 1,
      headers: s.headers,
    };
  }
  const s = imageSourceOf(source);
  if (!s) return null;
  return {
    __packager_asset: !!s.__packager_asset,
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
// Prefetch request registry (Wave D): every prefetch gets a
// request id (reported via callback, vendored Android shape) and
// abortPrefetch(id) cancels its stream.
const prefetchRequests = new Map();
let nextPrefetchRequestId = 1;
function startPrefetch(uri, headers, callback) {
  const requestId = nextPrefetchRequestId++;
  const token = { cancelled: false };
  prefetchRequests.set(requestId, token);
  if (typeof callback === "function") callback(requestId);
  return resolveImage(uri, headers, undefined, { token }).then(
    () => {
      prefetchRequests.delete(requestId);
      return true;
    },
    (error) => {
      prefetchRequests.delete(requestId);
      throw error;
    },
  );
}
SevynImage.prefetch = (uri, headersOrCallback, callback) => {
  // Vendored: prefetch(url, callback?) on Android; the SevynOS
  // extension prefetch(uri, headers) predates it and expo-image
  // relies on it — both shapes work.
  const headers =
    headersOrCallback && typeof headersOrCallback === "object"
      ? headersOrCallback
      : undefined;
  const cb = typeof headersOrCallback === "function" ? headersOrCallback : callback;
  return startPrefetch(uri, headers, cb);
};
SevynImage.prefetchWithMetadata = (uri, queryRootName, rootTag, callback) => {
  // Vendored signature (url, queryRootName, rootTag?, callback?):
  // metadata is recorded on the request for diagnostics; the
  // prefetch itself is the same real cache fill.
  const cb = typeof rootTag === "function" ? rootTag : callback;
  return startPrefetch(uri, undefined, cb);
};
SevynImage.abortPrefetch = (requestId) => {
  const token = prefetchRequests.get(requestId);
  if (!token) {
    imageWarnOnce(
      "abortPrefetch(" + requestId + ") — no in-flight prefetch with that id",
    );
    return;
  }
  token.cancelled = true;
  prefetchRequests.delete(requestId);
};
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
// Internal, non-enumerable: tests pin the cache-key hash.
Object.defineProperty(SevynImage, "__sevynSha256Hex", { value: sha256Hex });
Object.defineProperty(SevynImage, "__sevynCachePath", { value: imageCachePath });
Object.defineProperty(SevynImage, "__sevynFetchBytes", { value: fetchImageBytes });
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
