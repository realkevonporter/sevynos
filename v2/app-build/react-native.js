// SevynOS — react-native compatibility shim (v1), user-app toolchain copy.
//
// Promoted from v2/tokrah/shim/react-native.js (Phase 1 bridge, Shape B):
// the same file, so `import {View, Text} from 'react-native'` builds
// for user apps (`sevyn app build`) the way it already does for Tokrah
// in the bring-up harness. The Tokrah original is the source of truth
// — keep the two in sync until the Shape B cutover deletes this copy
// along with the shim. It differs from the original in FIVE places:
// (1) the require() below: on-device this file lives at
// /usr/share/sevyn/app-build/react-native.js, next to
// renderer/sevyn-renderer.js, so the renderer is required by the
// toolchain layout, not by the repo layout. (2) The three `class`
// declarations (NativeEventEmitter, AnimatedValue, Animated.ValueXY)
// are function constructors with prototype methods: Hermes 0.13 has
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
// StatusBar are identical in both copies.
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
    return obj.ios;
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
  constants: {
    enumerable: true,
    get() {
      return {
        isTesting: false,
        // The API level this shim targets (the vendored RN tree).
        reactNativeVersion: { major: 0, minor: 88, patch: 1 },
        osVersion: Platform.Version,
        systemName: "SevynOS",
        interfaceIdiom: Platform.isPad ? "pad" : Platform.isTV ? "tv" : "desktop",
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
const Dimensions = {
  get(dim) {
    return dimensionValue(dim);
  },
  addEventListener(type, fn) {
    if (type === "change" && typeof fn === "function") {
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
  getFontScale: () => displayFontScale(),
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

// Any native module: property access returns a no-op function, so
// `NativeModules.Foo.bar()` never throws at load or call time.
const NativeModules = new Proxy(
  {},
  {
    get(_t, moduleName) {
      if (moduleName === "__esModule") return undefined;
      return makeNativeModuleProxy(moduleName);
    },
  },
);

// Hermes 0.13 has no `class` syntax at all (Metro's Babel downlevels
// it for Tokrah; esbuild at target es2019 preserves it), so the three
// classes below are function constructors with prototype methods.
function NativeEventEmitter() {}
NativeEventEmitter.prototype.addListener = function () {
  return { remove() {} };
};
NativeEventEmitter.prototype.removeListener = function () {};
NativeEventEmitter.prototype.removeAllListeners = function () {};

const UIManager = {
  hasViewManagerConfig: () => false,
  getViewManagerConfig: () => undefined,
  measure: (_node, cb) => cb && cb(0, 0, 0, 0, 0, 0),
  measureInWindow: (_node, cb) => cb && cb(0, 0, 0, 0),
  measureLayout: (_node, _rel, _err, cb) => cb && cb(0, 0, 0, 0),
};
const findNodeHandle = () => null;

const Alert = {
  alert: (title, message) => {
    if (typeof Sevyn !== "undefined" && Sevyn.log)
      Sevyn.log(`[alert] ${title}: ${message || ""}`);
  },
  prompt: () => {},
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
const Linking = {
  openURL: (url) => {
    const target = String(url);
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
    const target = String(url);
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
  share: () => Promise.resolve({ action: "dismissedActivity" }),
  dismiss: () => {},
};
const BackHandler = {
  addEventListener: () => ({ remove() {} }),
  removeEventListener: () => {},
  exitApp: () => {},
};
const AppState = {
  currentState: "active",
  addEventListener: () => ({ remove() {} }),
  removeEventListener: () => {},
};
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
    keyboardEmit("keyboardWillShow", metrics);
    keyboardEmit("keyboardDidShow", metrics);
  } else {
    keyboardEmit("keyboardWillHide", metrics);
    keyboardEmit("keyboardDidHide", metrics);
  }
}
function pollKeyboard() {
  const visible = keyboardHostVisible();
  const metrics = visible ? keyboardHostMetrics() : null;
  if (visible !== keyboardTrackedVisible) {
    keyboardTransition(visible, metrics);
  } else if (visible && metrics && metrics.height !== keyboardTrackedHeight) {
    // Frame change while visible: RN re-fires DidShow.
    keyboardTrackedHeight = metrics.height;
    keyboardEmit("keyboardDidShow", metrics);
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
  scheduleLayoutAnimation() {},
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
};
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
    if (Object.keys(patch).length > 0) applyStatusBar(patch);
  }, [
    p.barStyle,
    p.backgroundColor,
    p.hidden,
    p.translucent,
    p.networkActivityIndicatorVisible,
  ]);
  return null;
}
StatusBar.setBarStyle = (style) => applyStatusBar({ barStyle: style });
StatusBar.setBackgroundColor = (color) => applyStatusBar({ backgroundColor: color });
StatusBar.setHidden = (hidden) => applyStatusBar({ hidden: !!hidden });
StatusBar.setTranslucent = (translucent) =>
  applyStatusBar({ translucent: !!translucent });
StatusBar.setNetworkActivityIndicatorVisible = (visible) =>
  applyStatusBar({ networkActivityIndicatorVisible: !!visible });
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
const I18nManager = {
  isRTL: false,
  allowRTL: () => {},
  forceRTL: () => {},
  swapLeftAndRightInRTL: (v) => v,
  doLeftAndRightSwapInRTL: false,
  // @react-navigation/native reads the RTL constants through
  // getConstants() at NavigationContainer render time.
  getConstants: () => ({ isRTL: false, doLeftAndRightSwapInRTL: false }),
};
const LogBox = { ignoreLogs: () => {}, ignoreAllLogs: () => {} };
const AccessibilityInfo = {
  isScreenReaderEnabled: () => Promise.resolve(false),
  isReduceMotionEnabled: () => Promise.resolve(false),
  addEventListener: () => ({ remove() {} }),
  removeEventListener: () => {},
  announceForAccessibility: () => {},
};
const PanResponder = {
  create: () => ({ panHandlers: {} }),
};
const Easing = {
  linear: (t) => t,
  ease: (t) => t,
  quad: (t) => t * t,
  cubic: (t) => t * t * t,
  poly: (n) => (t) => Math.pow(t, n),
  sin: (t) => 1 - Math.cos((t * Math.PI) / 2),
  circle: (t) => 1 - Math.sqrt(1 - t * t),
  exp: (t) => (t === 0 ? 0 : Math.pow(2, 10 * t - 10)),
  elastic: (b) => (t) => t,
  back: (s) => (t) => t,
  bounce: (t) => t,
  bezier: () => (t) => t,
  in: (e) => e,
  out: (e) => e,
  inOut: (e) => e,
};

// Animated: values resolve to their initial value immediately; every
// animation completes synchronously. UI that animates simply renders
// its end state — correct for the mount proof, wrong for motion.
function AnimatedValue(v) {
  this._value = v;
  this._offset = 0;
  this.__isAnimated = true;
  this._listeners = new Map();
  this._nextListenerId = 1;
}
AnimatedValue.prototype.setValue = function (v) {
  this._value = v;
};
AnimatedValue.prototype.setOffset = function (o) {
  this._offset = o;
};
AnimatedValue.prototype.flattenOffset = function () {
  this._value += this._offset;
  this._offset = 0;
};
AnimatedValue.prototype.extractOffset = function () {
  this._offset = this._value;
  this._value = 0;
};
AnimatedValue.prototype.stopAnimation = function () {};
AnimatedValue.prototype.resetAnimation = function () {
  this._value = 0;
  this._offset = 0;
};
AnimatedValue.prototype.addListener = function (cb) {
  const id = String(this._nextListenerId++);
  this._listeners.set(id, cb);
  return id;
};
AnimatedValue.prototype.removeListener = function (id) {
  this._listeners.delete(id);
};
AnimatedValue.prototype.removeAllListeners = function () {
  this._listeners.clear();
};
AnimatedValue.prototype.__getValue = function () {
  return this._value + this._offset;
};
AnimatedValue.prototype.interpolate = function (config) {
  return new AnimatedValue(config.outputRange ? config.outputRange[0] : this._value);
};
function animEnd(v) {
  return {
    start(cb) {
      if (typeof cb === "function") cb({ finished: true });
    },
    stop() {},
    reset() {},
  };
}
// Numeric value of an Animated node or a plain number (composition
// helpers evaluate once against the current static value).
function numOf(v) {
  if (v == null) return 0;
  if (typeof v === "number") return v;
  if (typeof v.__getValue === "function") return v.__getValue();
  if (typeof v._value === "number") return v._value;
  return 0;
}
function AnimatedValueXY(v) {
  this.x = new AnimatedValue(v ? v.x : 0);
  this.y = new AnimatedValue(v ? v.y : 0);
}
AnimatedValueXY.prototype.setValue = function (v) {
  if (v) {
    this.x.setValue(v.x);
    this.y.setValue(v.y);
  }
};
AnimatedValueXY.prototype.setOffset = function (o) {
  if (o) {
    this.x.setOffset(o.x);
    this.y.setOffset(o.y);
  }
};
AnimatedValueXY.prototype.flattenOffset = function () {
  this.x.flattenOffset();
  this.y.flattenOffset();
};
AnimatedValueXY.prototype.extractOffset = function () {
  this.x.extractOffset();
  this.y.extractOffset();
};
AnimatedValueXY.prototype.stopAnimation = function () {
  this.x.stopAnimation();
  this.y.stopAnimation();
};
AnimatedValueXY.prototype.resetAnimation = function () {
  this.x.resetAnimation();
  this.y.resetAnimation();
};
AnimatedValueXY.prototype.addListener = function (cb) {
  const id = `xy:${this.x.addListener(({ value }) => cb({ x: value, y: this.y._value }))}`;
  this.y.addListener(({ value }) => cb({ x: this.x._value, y: value }));
  return id;
};
AnimatedValueXY.prototype.removeListener = function () {};
AnimatedValueXY.prototype.removeAllListeners = function () {
  this.x.removeAllListeners();
  this.y.removeAllListeners();
};
AnimatedValueXY.prototype.getLayout = function () {
  return { left: this.x, top: this.y };
};
AnimatedValueXY.prototype.getTranslateTransform = function () {
  return [{ translateX: this.x }, { translateY: this.y }];
};
const Animated = {
  Value: AnimatedValue,
  ValueXY: AnimatedValueXY,
  timing: (value, config) => {
    if (
      value &&
      typeof value.setValue === "function" &&
      config &&
      config.toValue !== undefined
    )
      value.setValue(config.toValue);
    return animEnd();
  },
  spring: (value, config) => {
    if (
      value &&
      typeof value.setValue === "function" &&
      config &&
      config.toValue !== undefined
    )
      value.setValue(config.toValue);
    return animEnd();
  },
  decay: () => animEnd(),
  sequence: (anims) => animEnd(),
  parallel: (anims, _config) => animEnd(),
  stagger: (_t, anims) => animEnd(),
  delay: () => animEnd(),
  loop: (anim) => anim,
  event: () => () => {},
  // Composition: navigation interpolates screen progress with these.
  // The stub evaluates them once against the current static values
  // (animations complete instantly on the host), returning a plain
  // AnimatedValue the caller can interpolate.
  add: (a, b) => new AnimatedValue(numOf(a) + numOf(b)),
  subtract: (a, b) => new AnimatedValue(numOf(a) - numOf(b)),
  multiply: (a, b) => new AnimatedValue(numOf(a) * numOf(b)),
  divide: (a, b) => new AnimatedValue(numOf(b) === 0 ? 0 : numOf(a) / numOf(b)),
  modulo: (a, b) => new AnimatedValue(numOf(b) === 0 ? 0 : numOf(a) % numOf(b)),
  diffClamp: (a, min, max) => {
    const v = numOf(a);
    return new AnimatedValue(Math.min(max, Math.max(min, v)));
  },
  createAnimatedComponent: (C) => C,
  View: "View",
  Text: "Text",
  Image: "Image",
  ScrollView: "ScrollView",
};

// Components the renderer does not implement, mapped to the closest
// host component. They render statically; interaction is a later
// milestone.
function NullComponent() {
  return null;
}
function ActivityIndicator(props) {
  return React.createElement(
    "Text",
    { style: [{ color: "#9ca3af", fontSize: 20 }, props && props.style] },
    "●",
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
function KeyboardAvoidingView(props) {
  return React.createElement(
    "View",
    { style: props && props.style },
    props && props.children,
  );
}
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
  const edges = p.edges || ["top", "bottom", "left", "right"];
  const mode = p.mode || "padding";
  const insets = safeAreaInsets();
  const inset = {};
  for (const edge of edges) {
    const key =
      mode +
      (edge === "top"
        ? "Top"
        : edge === "bottom"
          ? "Bottom"
          : edge === "left"
            ? "Left"
            : "Right");
    inset[key] = insets[edge] || 0;
  }
  const rest = Object.assign({}, p);
  delete rest.edges;
  delete rest.mode;
  return React.createElement(
    "View",
    Object.assign({}, rest, { style: [inset, p.style] }),
    p.children,
  );
}
// Button — real in this copy (P1-B). A Pressable with a Text label:
// violet accent background (#5B5BD6, the SevynOS accent), white
// label, 8px radius. `color` overrides the background. Disabled
// renders gray and never fires onPress — the renderer has no
// `disabled` on Pressable yet, so the gate lives here.
function Button(props) {
  const p = props || {};
  const disabled = !!p.disabled;
  return React.createElement(
    "Pressable",
    {
      onPress: disabled ? undefined : p.onPress,
      accessibilityLabel: p.accessibilityLabel,
      style: [
        {
          backgroundColor: disabled ? "#d1d5db" : p.color || "#5B5BD6",
          paddingVertical: 10,
          paddingHorizontal: 16,
          borderRadius: 8,
          alignItems: "center",
          justifyContent: "center",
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
  return React.createElement("Pressable", props, props && props.children);
}
function Switch(props) {
  const on = props && props.value;
  return React.createElement(
    "Pressable",
    {
      onPress: () => props && props.onValueChange && props.onValueChange(!on),
      style: [
        {
          width: 48,
          height: 28,
          borderRadius: 14,
          backgroundColor: on ? "#111827" : "#d1d5db",
        },
        props && props.style,
      ],
    },
    React.createElement("View", {
      style: {
        width: 22,
        height: 22,
        borderRadius: 11,
        backgroundColor: "#ffffff",
        margin: 3,
        marginLeft: on ? 23 : 3,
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
} = require("./list-scroll.js");

function renderFlatList(props, ref) {
  const data = (props && props.data) || [];
  const renderItem = props && props.renderItem;
  const keyExtractor = (props && props.keyExtractor) || ((item, i) => String(i));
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
            renderItem({ item, index, separators: {} }),
          ),
        ),
      );
    }
    const { item, index } = cell.entries[0];
    return React.createElement(
      React.Fragment,
      { key: cell.key },
      withItemLayout(
        renderItem({ item, index, separators: {} }),
        scroll.itemLayoutHandler([index], cell.key),
      ),
    );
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
  return React.createElement(
    "ScrollView",
    listScrollViewProps(props, scroll),
    inverted ? footer : header,
    items,
    data.length === 0 ? renderListComponentProp(props && props.ListEmptyComponent) : null,
    inverted ? header : footer,
  );
}
const FlatList = forwardRefCompat(renderFlatList);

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
    Object.assign({}, props, { inverted: false, data: sections }),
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
          separators: {},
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
  return React.createElement(
    "ScrollView",
    listScrollViewProps(props, scroll),
    headerElement(props, scroll),
    items,
    itemCount === 0 ? renderListComponentProp(props && props.ListEmptyComponent) : null,
    renderListComponentProp(props && props.ListFooterComponent),
  );
}
const SectionList = forwardRefCompat(renderSectionList);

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
  const { source, children, style, imageStyle } = props || {};
  return React.createElement(
    "View",
    { style },
    source
      ? React.createElement("Image", {
          source,
          style: [
            { position: "absolute", left: 0, top: 0, right: 0, bottom: 0 },
            imageStyle,
          ],
        })
      : null,
    children,
  );
}
function RefreshControl() {
  return null;
}

// Image: the v2 renderer paints a PNG from the bundle's assets by
// name. Remote URIs have no local file (no image fetch in the host
// yet), so they render as a tinted placeholder rect with the same
// layout — the screen's structure stays true while the pixels are
// honest about what loaded.
function SevynImage(props) {
  const source = props && props.source;
  const uri = source && typeof source === "object" ? source.uri : null;
  const asset =
    source && typeof source === "number"
      ? `asset:${source}`
      : uri && uri.startsWith("asset:")
        ? uri
        : null;
  if (asset) return React.createElement("Image", props);
  return React.createElement("View", {
    style: [{ backgroundColor: "#e5e7eb" }, props && props.style],
  });
}
SevynImage.resolveAssetSource = (source) => {
  if (source == null) return null;
  if (typeof source === "number") return { uri: `asset:${source}`, width: 0, height: 0 };
  return source;
};
SevynImage.prefetch = () => Promise.resolve(true);
SevynImage.queryCache = () => Promise.resolve({});

const exportsObj = {
  View: "View",
  Text: "Text",
  Image: SevynImage,
  Pressable: "Pressable",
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
  Switch,
  FlatList,
  SectionList,
  VirtualizedList,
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
  TurboModuleRegistry: {
    get: (_name) => makeNativeModuleProxy(),
    getEnforcing: (_name) => makeNativeModuleProxy(),
  },
  NativeEventEmitter,
  UIManager,
  findNodeHandle,
  Alert,
  Linking,
  Share,
  BackHandler,
  AppState,
  Keyboard,
  StatusBar,
  I18nManager,
  LogBox,
  AccessibilityInfo,
  PanResponder,
  Easing,
  Animated,
  // Re-exported so `require('react-native')` also serves as the
  // renderer's entry point for the SevynOS app entry.
  __sevynRenderer: renderer,
};

// Unknown exports resolve to a null-rendering stub component instead
// of throwing — a missing export is a visible gap, never a crash.
module.exports = new Proxy(exportsObj, {
  get(target, prop) {
    if (prop in target) return target[prop];
    if (prop === "__esModule") return undefined;
    if (typeof prop === "string" && prop.startsWith("$$")) return undefined;
    return NullComponent;
  },
});
