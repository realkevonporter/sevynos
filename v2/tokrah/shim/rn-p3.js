"use strict";
// SevynOS RN P3 (2026-12-27): real implementations for the last
// shim-replacement tier — AccessibilityInfo, LayoutAnimation,
// Vibration, ToastAndroid, PermissionsAndroid, BackHandler,
// I18nManager, codegen descriptors, Animated, PanResponder,
// Clipboard — plus the real-or-loud components (InputAccessoryView,
// DrawerLayoutAndroid, ProgressBarAndroid, KeyboardAvoidingView).
//
// One shared core, byte-identical copies in v2/app-build/stubs/ and
// v2/tokrah/shim/ (parity-tested by test-rn-inventory.js). Every
// surface reaches the same code:
//   - esbuild/reconciler: react-native.js (both copies) re-exports
//     the factories below, wired to the reconciler renderer.
//   - Metro/Fabric: stub-turbo-module-registry.js serves the native
//     specs (Vibration, ToastAndroid, AccessibilityInfo,
//     AccessibilityManager, I18nManager, DeviceEventManager) from
//     here, and the metro configs substitute the vendored .ios
//     no-op files (BackHandler, ToastAndroid, PermissionsAndroid,
//     DrawerLayoutAndroid, ProgressBarAndroid, InputAccessoryView)
//     with rn-p3-*.js adapters over this file. The vendored JS for
//     AccessibilityInfo / LayoutAnimation / Animated /
//     PanResponder / Clipboard already runs on Fabric; what was
//     missing was the native spec underneath it.
// Rule (locked 2026-12-21): real or loud unsupported, never a
// silent fake. Where SevynOS has no capability (no vibration
// motor on a desktop, no screen-reader engine yet), the call logs
// loudly once per surface and records what was asked; query APIs
// report the truthful state. No `class` syntax: esbuild bundles
// this file for Hermes 0.13 without downleveling it.
const { unsupportedError, warnUnsupported, unknownModule } = require("./unsupported.js");
const { TURBO_SPECS } = require("./rn-inventory.js");

function host() {
  try {
    return typeof globalThis !== "undefined" ? globalThis.Sevyn || null : null;
  } catch {
    return null;
  }
}
function hostFn(name) {
  const h = host();
  return h && typeof h[name] === "function" ? h[name].bind(h) : null;
}
function logLine(message) {
  const log = hostFn("log");
  if (log) {
    try {
      log(message);
      return;
    } catch {}
  }
  if (typeof console !== "undefined" && console.log) console.log(message);
}
function pollTimer(fn, ms) {
  const timer = setInterval(fn, ms);
  if (timer && typeof timer.unref === "function") timer.unref();
  return timer;
}
// Synchronous `sevyn settings get <key>` read (the Appearance P2
// pattern): cached per key, because query APIs sit on render paths
// and must not spawn the CLI every call. Returns null off-host or
// when the host refuses (no cli.exec permission) — callers then
// report their honest default, never a fabricated value.
const settingCache = new Map();
function readSetting(key, maxAgeMs) {
  const now = Date.now();
  const cached = settingCache.get(key);
  if (cached && now - cached.at < (maxAgeMs || 2000)) return cached.value;
  let value = null;
  const exec = hostFn("exec");
  if (exec) {
    try {
      const raw = String(exec("sevyn settings get " + key) || "");
      const nl = raw.indexOf("\n");
      const code = nl >= 0 ? parseInt(raw.slice(0, nl), 10) : -1;
      const out = nl >= 0 ? raw.slice(nl + 1) : "";
      const match = out.match(new RegExp("(?:^|\\s)" + key + "[=:][ ]?([^\\s]+)"));
      if (code === 0 && match) value = match[1];
    } catch {}
  }
  settingCache.set(key, { at: now, value });
  return value;
}
function settingToggle(key) {
  const h = host();
  if (h && typeof h[key] === "boolean") return h[key];
  return readSetting(key) === "1";
}

// ------------------------------------------------------------------
// Accessibility state: the six onboarding toggles are persisted
// settings (accessibilityScreenReader / Magnifier / HighContrast /
// StickyKeys / SlowKeys / BounceKeys, sevyn.c SETTINGS_KEYS). They
// are preferences the reader engine below consumes: when
// screenReader is on, focus moves are described + announced
// (host speak/tts when the image provides one, else the status
// channel + log — never a fabricated voice). Reduce motion has no
// OS toggle yet: Sevyn.reduceMotion (host signal) or false.
function accessibilityState() {
  const h = host();
  return {
    screenReader: settingToggle("accessibilityScreenReader"),
    magnifier: settingToggle("accessibilityMagnifier"),
    highContrast: settingToggle("accessibilityHighContrast"),
    stickyKeys: settingToggle("accessibilityStickyKeys"),
    slowKeys: settingToggle("accessibilitySlowKeys"),
    bounceKeys: settingToggle("accessibilityBounceKeys"),
    reduceMotion: !!(h && h.reduceMotion === true),
    boldText: !!(h && h.boldText === true),
    grayscale: !!(h && h.grayscale === true),
    invertColors: !!(h && h.invertColors === true),
    reduceTransparency: !!(h && h.reduceTransparency === true),
    darkerSystemColors: !!(h && h.darkerSystemColors === true),
    prefersCrossFadeTransitions: !!(h && h.prefersCrossFadeTransitions === true),
  };
}
const announcements = [];
function announceForAccessibility(announcement, options) {
  const text = String(announcement == null ? "" : announcement);
  if (options && options.queue === false) announcements.length = 0;
  announcements.push(text);
  if (announcements.length > 50) announcements.shift();
  const setStatus = hostFn("setStatus");
  if (setStatus) {
    try {
      setStatus("accessibility.announcement", text.slice(0, 200));
    } catch {}
  }
  const speak = hostFn("speak") || hostFn("tts");
  if (speak && text) {
    try {
      speak(text);
    } catch {}
  }
  logLine("[a11y announce] " + text);
  emitDeviceEvent("announcementFinished", { announcement: text, success: true });
}
function emitDeviceEvent(type, payload) {
  try {
    const emitter = globalThis.__rctDeviceEventEmitter;
    if (emitter && typeof emitter.emit === "function") emitter.emit(type, payload);
  } catch {}
}
// Poll the persisted toggles while anyone listens (host has no JS
// event channel for settings) and emit the vendored event names.
const a11yEventMap = [
  ["screenReader", ["screenReaderChanged", "change", "touchExplorationDidChange"]],
  ["reduceMotion", ["reduceMotionChanged", "reduceMotionDidChange"]],
  ["highContrast", ["highTextContrastChanged", "highTextContrastDidChange"]],
  ["grayscale", ["grayscaleChanged", "grayscaleModeDidChange"]],
  ["invertColors", ["invertColorsChanged", "invertColorDidChange"]],
  ["boldText", ["boldTextChanged"]],
  ["reduceTransparency", ["reduceTransparencyChanged"]],
  ["darkerSystemColors", ["darkerSystemColorsChanged"]],
];
let a11yPollTimer = null;
let a11ySnapshot = null;
const a11yLocalListeners = new Map();
function a11yLocalCount() {
  let n = 0;
  a11yLocalListeners.forEach((s) => {
    n += s.size;
  });
  return n;
}
function a11yPoll() {
  const state = accessibilityState();
  if (a11ySnapshot) {
    for (const [key, names] of a11yEventMap) {
      if (state[key] !== a11ySnapshot[key]) {
        for (const name of names) {
          emitDeviceEvent(name, state[key]);
          const local = a11yLocalListeners.get(name);
          if (local)
            local.forEach((fn) => {
              try {
                fn(state[key]);
              } catch {}
            });
        }
      }
    }
  }
  a11ySnapshot = state;
}
function a11ySyncPolling() {
  const wanted = a11yLocalCount() > 0 || a11yNativeListenerCount > 0;
  if (wanted && a11yPollTimer === null) {
    a11ySnapshot = accessibilityState();
    a11yPollTimer = pollTimer(a11yPoll, 2000);
  } else if (!wanted && a11yPollTimer !== null) {
    clearInterval(a11yPollTimer);
    a11yPollTimer = null;
    a11ySnapshot = null;
  }
}
let a11yNativeListenerCount = 0;
function a11yNativeAddListener() {
  a11yNativeListenerCount++;
  a11ySyncPolling();
}
function a11yNativeRemoveListeners(count) {
  const n = typeof count === "number" && count > 0 ? count : 1;
  a11yNativeListenerCount = Math.max(0, a11yNativeListenerCount - n);
  a11ySyncPolling();
}

// ------------------------------------------------------------------
// Screen-reader engine (Track P): traversal over the renderer's
// accessibility tree in reading order, spoken-style descriptions
// (label, role, state, value, hint), activation of the focused
// element, and the announcement queue. Hooks come from the
// reconciler renderer (getTree/setFocus/moveFocus/activateFocus/
// getFocus); the native Fabric specs below delegate to the same
// registered hooks, so setAccessibilityFocus is real wherever a
// renderer tree exists and loud where none does.
let registeredA11yHooks = null;
function registerAccessibilityHooks(hooks) {
  if (hooks && typeof hooks.getTree === "function") registeredA11yHooks = hooks;
  return registeredA11yHooks;
}
function flattenA11yTree(tree) {
  const out = [];
  const walk = (nodes) => {
    for (const node of nodes || []) {
      if (node.tag != null && (node.label || node.role !== "none" || node.focusable))
        out.push(node);
      walk(node.children);
    }
  };
  walk(tree);
  return out;
}
function describeA11yNode(node) {
  if (!node) return "";
  const parts = [];
  if (node.label) parts.push(node.label);
  if (node.role && node.role !== "none" && node.role !== "text") parts.push(node.role);
  const st = node.state || {};
  if (st.checked !== undefined) parts.push(st.checked ? "checked" : "unchecked");
  if (st.selected) parts.push("selected");
  if (st.expanded !== undefined) parts.push(st.expanded ? "expanded" : "collapsed");
  if (st.disabled) parts.push("disabled");
  if (st.busy) parts.push("busy");
  const v = node.value;
  if (v && typeof v === "object") {
    if (v.text) parts.push(String(v.text));
    else if (typeof v.now === "number")
      parts.push(
        v.now +
          (typeof v.max === "number" ? " of " + v.max : "") +
          (typeof v.min === "number" ? ", minimum " + v.min : ""),
      );
  } else if (v != null && v !== "") parts.push(String(v));
  if (node.hint) parts.push(node.hint);
  return parts.join(", ");
}
function createScreenReader(hooks) {
  const h = hooks || {};
  let currentTag = null;
  const nodes = () => flattenA11yTree(typeof h.getTree === "function" ? h.getTree() : []);
  const current = () => {
    if (typeof h.getFocus === "function") {
      const focused = h.getFocus();
      if (focused) {
        currentTag = focused.tag;
        return focused;
      }
    }
    return nodes().find((n) => n.tag === currentTag) || null;
  };
  const focusNode = (node) => {
    if (!node) return null;
    if (typeof h.setFocus === "function" && !h.setFocus(node.tag)) return null;
    currentTag = node.tag;
    const fresh = nodes().find((n) => n.tag === node.tag) || node;
    if (accessibilityState().screenReader)
      announceForAccessibility(describeA11yNode(fresh));
    return fresh;
  };
  const move = (dir) => {
    if (typeof h.moveFocus === "function") {
      const moved = h.moveFocus(dir);
      if (moved) {
        currentTag = moved.tag;
        if (accessibilityState().screenReader)
          announceForAccessibility(describeA11yNode(moved));
        return moved;
      }
    }
    const list = nodes();
    if (list.length === 0) return null;
    let i = list.findIndex((n) => n.tag === currentTag);
    if (i < 0) i = dir < 0 ? 0 : -1;
    return focusNode(list[(i + dir + list.length) % list.length]);
  };
  return {
    nodes,
    current,
    describe: describeA11yNode,
    next: () => move(1),
    previous: () => move(-1),
    first: () => focusNode(nodes()[0] || null),
    last: () => {
      const list = nodes();
      return focusNode(list[list.length - 1] || null);
    },
    focus: (tag) => focusNode(nodes().find((n) => n.tag === tag) || null),
    activate() {
      const node = current();
      if (!node || (node.state && node.state.disabled)) return false;
      if (typeof h.activateFocus === "function") return !!h.activateFocus();
      if (typeof h.sendEvent === "function") return !!h.sendEvent(node.tag, "activate");
      return false;
    },
    readAll() {
      return nodes().map(describeA11yNode).filter(Boolean);
    },
    announce: announceForAccessibility,
  };
}

// AccessibilityInfo (esbuild/reconciler surface; the Fabric path
// runs the vendored JS over the native specs below). `hooks` wires
// the renderer: getTree() -> a11y tree, setFocus(tag) -> bool.
function createAccessibilityInfo(hooks) {
  const h = hooks || {};
  registerAccessibilityHooks(h);
  const reader = createScreenReader(h);
  const query = (key) => () => Promise.resolve(!!accessibilityState()[key]);
  return {
    isScreenReaderEnabled: query("screenReader"),
    isReduceMotionEnabled: query("reduceMotion"),
    isBoldTextEnabled: query("boldText"),
    isGrayscaleEnabled: query("grayscale"),
    isInvertColorsEnabled: query("invertColors"),
    isHighTextContrastEnabled: query("highContrast"),
    isDarkerSystemColorsEnabled: query("darkerSystemColors"),
    isReduceTransparencyEnabled: query("reduceTransparency"),
    prefersCrossFadeTransitions: query("prefersCrossFadeTransitions"),
    isAccessibilityServiceEnabled: query("screenReader"),
    isTouchExplorationEnabled: query("screenReader"),
    announceForAccessibility,
    announceForAccessibilityWithOptions: (announcement, options) =>
      announceForAccessibility(announcement, options),
    setAccessibilityFocus(tag) {
      if (typeof h.setFocus === "function" && h.setFocus(tag)) return;
      warnUnsupported(
        "AccessibilityInfo.setAccessibilityFocus(" +
          String(tag) +
          ") — no focusable node with that tag in this surface",
      );
    },
    sendAccessibilityEvent(tag, eventType) {
      if (eventType === "focus") {
        this.setAccessibilityFocus(tag);
        return;
      }
      if (eventType === "activate" || eventType === "click") {
        if (reader.focus(tag) && reader.activate()) return;
      }
      if (typeof h.sendEvent === "function" && h.sendEvent(tag, eventType)) return;
      warnUnsupported(
        "AccessibilityInfo.sendAccessibilityEvent(" + String(eventType) + ")",
      );
    },
    getRecommendedTimeoutMillis(mSec) {
      // RN: scale timeouts up when a screen reader is on.
      return Promise.resolve(
        accessibilityState().screenReader ? Math.max(mSec * 2, mSec + 1000) : mSec,
      );
    },
    addEventListener(type, fn) {
      if (typeof fn === "function") {
        if (!a11yLocalListeners.has(type)) a11yLocalListeners.set(type, new Set());
        a11yLocalListeners.get(type).add(fn);
        a11ySyncPolling();
      }
      return {
        remove() {
          const set = a11yLocalListeners.get(type);
          if (set) set.delete(fn);
          a11ySyncPolling();
        },
      };
    },
    removeEventListener(type, fn) {
      const set = a11yLocalListeners.get(type);
      if (set) set.delete(fn);
      a11ySyncPolling();
    },
    // SevynOS extension: the renderer's accessibility tree (role /
    // label / state / bounds / focusable per node). The shell
    // screen reader consumes this when it lands; tests assert it.
    __sevynTree() {
      return typeof h.getTree === "function" ? h.getTree() : [];
    },
    __sevynAnnouncements: announcements,
    // SevynOS screen-reader engine surface (traversal/activate).
    __sevynScreenReader: reader,
  };
}

// Native specs for the vendored AccessibilityInfo JS (Fabric).
// Callback shapes are the vendored spec's, exactly.
function nativeAccessibilityInfoModule() {
  const state = (key) => (onSuccess) => {
    if (typeof onSuccess === "function") onSuccess(!!accessibilityState()[key]);
  };
  const mod = {
    isReduceMotionEnabled: state("reduceMotion"),
    isInvertColorsEnabled: state("invertColors"),
    isHighTextContrastEnabled: state("highContrast"),
    isTouchExplorationEnabled: state("screenReader"),
    isAccessibilityServiceEnabled: state("screenReader"),
    isGrayscaleEnabled: state("grayscale"),
    setAccessibilityFocus(tag) {
      const h = registeredA11yHooks;
      if (h && typeof h.setFocus === "function" && h.setFocus(tag)) return;
      warnUnsupported(
        "AccessibilityInfo.setAccessibilityFocus(" +
          String(tag) +
          ") — no renderer accessibility tree registered in this surface",
      );
    },
    announceForAccessibility,
    getRecommendedTimeoutMillis(mSec, onSuccess) {
      if (typeof onSuccess === "function")
        onSuccess(
          accessibilityState().screenReader ? Math.max(mSec * 2, mSec + 1000) : mSec,
        );
    },
    addListener: a11yNativeAddListener,
    removeListeners: a11yNativeRemoveListeners,
    getConstants: () => ({}),
  };
  return mod;
}
function nativeAccessibilityManagerModule() {
  const state = (key) => (onSuccess) => {
    if (typeof onSuccess === "function") onSuccess(!!accessibilityState()[key]);
  };
  return {
    getCurrentBoldTextState: state("boldText"),
    getCurrentGrayscaleState: state("grayscale"),
    getCurrentInvertColorsState: state("invertColors"),
    getCurrentReduceMotionState: state("reduceMotion"),
    getCurrentDarkerSystemColorsState: state("darkerSystemColors"),
    getCurrentPrefersCrossFadeTransitionsState: state("prefersCrossFadeTransitions"),
    getCurrentReduceTransparencyState: state("reduceTransparency"),
    getCurrentVoiceOverState: state("screenReader"),
    setAccessibilityContentSizeMultipliers(multipliers) {
      // Stored for the shell's Dynamic Type scaling; read back via
      // getConstants so the value is real state, not a dropped call.
      nativeAccessibilityManagerModule._contentSizeMultipliers = multipliers || {};
    },
    setAccessibilityFocus(tag) {
      const h = registeredA11yHooks;
      if (h && typeof h.setFocus === "function" && h.setFocus(tag)) return;
      warnUnsupported(
        "AccessibilityManager.setAccessibilityFocus(" +
          String(tag) +
          ") — no renderer accessibility tree registered in this surface",
      );
    },
    announceForAccessibility,
    announceForAccessibilityWithOptions: (announcement) =>
      announceForAccessibility(announcement),
    addListener: a11yNativeAddListener,
    removeListeners: a11yNativeRemoveListeners,
    getConstants: () => ({
      contentSizeMultipliers:
        nativeAccessibilityManagerModule._contentSizeMultipliers || {},
    }),
  };
}

// ------------------------------------------------------------------
// Vibration: SevynOS desktops have no vibration motor. The real
// OS mapping is a connected gamepad's rumble (Sevyn.gamepadRumble,
// permission-gated) or a host Sevyn.vibrate when hardware provides
// one (phone form factor). With neither, the call warns loudly
// once and records the pattern — never a silent no-op.
function createVibration() {
  let timers = [];
  let last = null;
  let active = false;
  function buzz(ms) {
    const vibrate = hostFn("vibrate");
    if (vibrate) {
      try {
        return vibrate(ms) !== false;
      } catch {}
    }
    const rumble = hostFn("gamepadRumble");
    const hasPermission = hostFn("hasPermission");
    if (rumble && hasPermission && hasPermission("gamepad")) {
      try {
        const reply = rumble(0, 1, 1, Math.max(1, Math.round(ms)));
        return !reply || reply.ok !== false;
      } catch {}
    }
    return false;
  }
  function schedule(pattern, repeat) {
    // Android pattern semantics: [wait, vibrate, wait, vibrate...]
    let at = 0;
    for (let i = 0; i < pattern.length; i++) {
      const duration = Math.max(0, pattern[i] || 0);
      if (i % 2 === 1 && duration > 0) {
        const ms = duration;
        timers.push(setTimeout(() => buzz(ms), at));
      }
      at += duration;
    }
    if (repeat && at > 0) {
      timers.push(setTimeout(() => schedule(pattern, repeat), at));
    }
  }
  const api = {
    vibrate(pattern, repeat) {
      const p = pattern === undefined ? 400 : pattern;
      if (typeof p !== "number" && !Array.isArray(p))
        throw new Error("Vibration pattern should be a number or array");
      api.cancel();
      active = true;
      last = { pattern: p, repeat: !!repeat, at: Date.now() };
      const capable = !!(
        hostFn("vibrate") ||
        (hostFn("gamepadRumble") &&
          hostFn("hasPermission") &&
          hostFn("hasPermission")("gamepad"))
      );
      const delivered =
        typeof p === "number" ? buzz(p) : capable ? (schedule(p, !!repeat), true) : false;
      if (!delivered) {
        warnUnsupported(
          "Vibration.vibrate() — no vibration motor, host Sevyn.vibrate, or permitted gamepad on this device",
        );
      }
    },
    cancel() {
      for (const t of timers) clearTimeout(t);
      timers = [];
      const cancel = hostFn("vibrateCancel");
      if (cancel) {
        try {
          cancel();
        } catch {}
      }
      const rumble = active ? hostFn("gamepadRumble") : null;
      active = false;
      if (rumble) {
        try {
          rumble(0, 0, 0, 0);
        } catch {}
      }
    },
    __sevynLast: () => last,
  };
  return api;
}
const sharedVibration = createVibration();
function nativeVibrationModule() {
  return {
    getConstants: () => ({}),
    vibrate: (ms) => sharedVibration.vibrate(ms),
    vibrateByPattern: (pattern, repeat) => sharedVibration.vibrate(pattern, repeat === 0),
    cancel: () => sharedVibration.cancel(),
    addListener: () => ({ remove() {} }),
    removeListeners() {},
  };
}

// ------------------------------------------------------------------
// ToastAndroid: the OS mapping is the shell toast pill — the
// toast.* status keys carry message/gravity/offsets/duration and
// ToastOverlay in both shells renders it at the requested
// gravity for SHORT/LONG. A toast is transient: it never posts
// to the notification inbox/Center.
const TOAST_CONSTANTS = { SHORT: 0, LONG: 1, TOP: 48, BOTTOM: 80, CENTER: 17 };
function createToastAndroid() {
  let last = null;
  function show(message, duration, gravity, xOffset, yOffset) {
    const text = String(message == null ? "" : message);
    last = { message: text, duration, gravity, xOffset, yOffset, at: Date.now() };
    let delivered = false;
    const setStatus = hostFn("setStatus");
    if (setStatus) {
      try {
        const statusOk = setStatus("toast.message", text.slice(0, 60)) === true;
        setStatus(
          "toast.gravity",
          String(gravity == null ? TOAST_CONSTANTS.BOTTOM : gravity),
        );
        setStatus("toast.xOffset", String(xOffset || 0));
        setStatus("toast.yOffset", String(yOffset || 0));
        setStatus(
          "toast.duration",
          String(duration == null ? TOAST_CONSTANTS.SHORT : duration),
        );
        setStatus("toast.at", String(Date.now()));
        delivered = delivered || statusOk;
      } catch {}
    }
    logLine("[toast] " + text);
    if (!delivered) {
      warnUnsupported("ToastAndroid.show() — no status channel for the shell toast pill");
    }
  }
  return {
    SHORT: TOAST_CONSTANTS.SHORT,
    LONG: TOAST_CONSTANTS.LONG,
    TOP: TOAST_CONSTANTS.TOP,
    BOTTOM: TOAST_CONSTANTS.BOTTOM,
    CENTER: TOAST_CONSTANTS.CENTER,
    show: (message, duration) => show(message, duration),
    showWithGravity: (message, duration, gravity) => show(message, duration, gravity),
    showWithGravityAndOffset: (message, duration, gravity, xOffset, yOffset) =>
      show(message, duration, gravity, xOffset, yOffset),
    __sevynLast: () => last,
  };
}
const sharedToast = createToastAndroid();
function nativeToastModule() {
  return {
    getConstants: () => Object.assign({}, TOAST_CONSTANTS),
    show: sharedToast.show,
    showWithGravity: sharedToast.showWithGravity,
    showWithGravityAndOffset: sharedToast.showWithGravityAndOffset,
    addListener: () => ({ remove() {} }),
    removeListeners() {},
  };
}

// ------------------------------------------------------------------
// PermissionsAndroid: the manifest is the ceiling (appd passes
// --permissions; a permission the manifest never declared can
// never be granted at runtime — request resolves
// never_ask_again). A declared permission the user revoked in
// Settings Privacy (or chose "Don't ask again" for) is prompted
// for real through the host verb Sevyn.requestPermission, which
// presents the system dialog and persists the answer in
// /data/permissions.json; Sevyn.hasPermission then reflects it.
// Unmapped Android names have no SevynOS capability:
// never_ask_again, never faked. Rationale is true exactly when
// declared-but-revoked (the user denied before, may re-grant).
const PERMISSION_MAP = {
  "android.permission.CAMERA": "camera",
  "android.permission.RECORD_AUDIO": "microphone",
  "android.permission.ACCESS_FINE_LOCATION": "location",
  "android.permission.ACCESS_COARSE_LOCATION": "location",
  "android.permission.ACCESS_BACKGROUND_LOCATION": "location",
  "android.permission.POST_NOTIFICATIONS": "notifications",
  "android.permission.READ_MEDIA_IMAGES": "photos",
  "android.permission.READ_MEDIA_VIDEO": "photos",
  "android.permission.READ_MEDIA_VISUAL_USER_SELECTED": "photos",
  "android.permission.READ_EXTERNAL_STORAGE": "photos",
  "android.permission.BLUETOOTH_CONNECT": "bluetooth",
  "android.permission.BLUETOOTH_SCAN": "bluetooth",
  "android.permission.BLUETOOTH_ADVERTISE": "bluetooth",
  "android.permission.NEARBY_WIFI_DEVICES": "bluetooth",
  "android.permission.READ_CALENDAR": "calendar",
  "android.permission.WRITE_CALENDAR": "calendar",
  "android.permission.READ_CONTACTS": "contacts",
  "android.permission.WRITE_CONTACTS": "contacts",
  "android.permission.READ_MEDIA_AUDIO": "photos",
  "android.permission.ACCESS_MEDIA_LOCATION": "photos",
  "android.permission.WRITE_EXTERNAL_STORAGE": "photos",
  "android.permission.BODY_SENSORS": "health",
  "android.permission.ACTIVITY_RECOGNITION": "health",
  "android.permission.ACCESS_LOCAL_NETWORK": "network",
};
function permissionGranted(permission) {
  const sevynName = PERMISSION_MAP[String(permission)];
  if (!sevynName) return false;
  const hasPermission = hostFn("hasPermission");
  if (!hasPermission) return false;
  try {
    return hasPermission(sevynName) === true;
  } catch {
    return false;
  }
}
const ANDROID_PERMISSIONS = Object.freeze({
  READ_CALENDAR: "android.permission.READ_CALENDAR",
  WRITE_CALENDAR: "android.permission.WRITE_CALENDAR",
  CAMERA: "android.permission.CAMERA",
  READ_CONTACTS: "android.permission.READ_CONTACTS",
  WRITE_CONTACTS: "android.permission.WRITE_CONTACTS",
  GET_ACCOUNTS: "android.permission.GET_ACCOUNTS",
  ACCESS_FINE_LOCATION: "android.permission.ACCESS_FINE_LOCATION",
  ACCESS_COARSE_LOCATION: "android.permission.ACCESS_COARSE_LOCATION",
  ACCESS_BACKGROUND_LOCATION: "android.permission.ACCESS_BACKGROUND_LOCATION",
  RECORD_AUDIO: "android.permission.RECORD_AUDIO",
  READ_PHONE_STATE: "android.permission.READ_PHONE_STATE",
  CALL_PHONE: "android.permission.CALL_PHONE",
  READ_CALL_LOG: "android.permission.READ_CALL_LOG",
  WRITE_CALL_LOG: "android.permission.WRITE_CALL_LOG",
  ADD_VOICEMAIL: "com.android.voicemail.permission.ADD_VOICEMAIL",
  READ_VOICEMAIL: "com.android.voicemail.permission.READ_VOICEMAIL",
  WRITE_VOICEMAIL: "com.android.voicemail.permission.WRITE_VOICEMAIL",
  USE_SIP: "android.permission.USE_SIP",
  PROCESS_OUTGOING_CALLS: "android.permission.PROCESS_OUTGOING_CALLS",
  BODY_SENSORS: "android.permission.BODY_SENSORS",
  BODY_SENSORS_BACKGROUND: "android.permission.BODY_SENSORS_BACKGROUND",
  SEND_SMS: "android.permission.SEND_SMS",
  RECEIVE_SMS: "android.permission.RECEIVE_SMS",
  READ_SMS: "android.permission.READ_SMS",
  RECEIVE_WAP_PUSH: "android.permission.RECEIVE_WAP_PUSH",
  RECEIVE_MMS: "android.permission.RECEIVE_MMS",
  READ_EXTERNAL_STORAGE: "android.permission.READ_EXTERNAL_STORAGE",
  READ_MEDIA_IMAGES: "android.permission.READ_MEDIA_IMAGES",
  READ_MEDIA_VIDEO: "android.permission.READ_MEDIA_VIDEO",
  READ_MEDIA_AUDIO: "android.permission.READ_MEDIA_AUDIO",
  READ_MEDIA_VISUAL_USER_SELECTED: "android.permission.READ_MEDIA_VISUAL_USER_SELECTED",
  WRITE_EXTERNAL_STORAGE: "android.permission.WRITE_EXTERNAL_STORAGE",
  BLUETOOTH_CONNECT: "android.permission.BLUETOOTH_CONNECT",
  BLUETOOTH_SCAN: "android.permission.BLUETOOTH_SCAN",
  BLUETOOTH_ADVERTISE: "android.permission.BLUETOOTH_ADVERTISE",
  ACCESS_MEDIA_LOCATION: "android.permission.ACCESS_MEDIA_LOCATION",
  ACCEPT_HANDOVER: "android.permission.ACCEPT_HANDOVER",
  ACTIVITY_RECOGNITION: "android.permission.ACTIVITY_RECOGNITION",
  ANSWER_PHONE_CALLS: "android.permission.ANSWER_PHONE_CALLS",
  READ_PHONE_NUMBERS: "android.permission.READ_PHONE_NUMBERS",
  UWB_RANGING: "android.permission.UWB_RANGING",
  POST_NOTIFICATIONS: "android.permission.POST_NOTIFICATIONS",
  NEARBY_WIFI_DEVICES: "android.permission.NEARBY_WIFI_DEVICES",
  ACCESS_LOCAL_NETWORK: "android.permission.ACCESS_LOCAL_NETWORK",
});
function permissionState(permission) {
  const sevynName = PERMISSION_MAP[String(permission)];
  if (!sevynName) return "undeclared";
  const stateFn = hostFn("permissionState");
  if (stateFn) {
    try {
      const state = stateFn(sevynName);
      if (state === "granted" || state === "revoked" || state === "never") return state;
      if (state === "undeclared") return "undeclared";
    } catch {}
  }
  return permissionGranted(permission) ? "granted" : "undeclared";
}
function createPermissionsAndroid() {
  const requestOne = (permission, rationale) => {
    const sevynName = PERMISSION_MAP[String(permission)];
    if (!sevynName) return Promise.resolve("never_ask_again");
    const state = permissionState(permission);
    if (state === "granted") return Promise.resolve("granted");
    if (state === "never" || state === "undeclared")
      return Promise.resolve("never_ask_again");
    const requestFn = hostFn("requestPermission");
    if (!requestFn) return Promise.resolve("denied");
    const title =
      rationale && typeof rationale.title === "string"
        ? rationale.title
        : "Permission request";
    const message =
      rationale && typeof rationale.message === "string"
        ? rationale.message
        : "Allow this app to use " + sevynName + "?";
    return Promise.resolve(requestFn(sevynName, title, message)).then(
      (answer) =>
        answer === "granted" || answer === "never_ask_again" ? answer : "denied",
      () => "denied",
    );
  };
  return {
    PERMISSIONS: ANDROID_PERMISSIONS,
    RESULTS: Object.freeze({
      GRANTED: "granted",
      DENIED: "denied",
      NEVER_ASK_AGAIN: "never_ask_again",
    }),
    check: (permission) => Promise.resolve(permissionGranted(permission)),
    checkPermission: (permission) => Promise.resolve(permissionGranted(permission)),
    request: requestOne,
    requestPermission: requestOne,
    requestMultiple: (permissions) => {
      const list = permissions || [];
      const out = {};
      // Sequential: one system prompt at a time, in request order.
      return list
        .reduce(
          (chain, permission) =>
            chain.then(() =>
              requestOne(permission).then((result) => {
                out[permission] = result;
              }),
            ),
          Promise.resolve(),
        )
        .then(() => out);
    },
    shouldShowRequestPermissionRationale: (permission) =>
      Promise.resolve(permissionState(permission) === "revoked"),
  };
}
function nativePermissionsModule() {
  const api = createPermissionsAndroid();
  return {
    checkPermission: api.check,
    requestPermission: api.request,
    requestMultiplePermissions: api.requestMultiple,
    shouldShowRequestPermissionRationale: api.shouldShowRequestPermissionRationale,
    getConstants: () => ({}),
    addListener: () => ({ remove() {} }),
    removeListeners() {},
  };
}

// ------------------------------------------------------------------
// BackHandler: handlers run in reverse registration order; the
// first returning true consumes the press. The OS source on
// desktop is Escape (wired through the reconciler renderer when
// no text field owns it) or a host Sevyn.onBackPress when hardware
// provides one; exitApp is Sevyn.closeApp. Unconsumed presses
// exit, matching Android.
function createBackHandler(hooks) {
  const h = hooks || {};
  const handlers = [];
  const api = {
    addEventListener(eventName, handler) {
      if (
        (eventName === "hardwareBackPress" || eventName === "backPress") &&
        typeof handler === "function" &&
        handlers.indexOf(handler) === -1
      ) {
        handlers.push(handler);
        if (typeof h.onHandlersChanged === "function")
          h.onHandlersChanged(handlers.length);
      }
      return {
        remove() {
          api.removeEventListener(eventName, handler);
        },
      };
    },
    removeEventListener(eventName, handler) {
      const index = handlers.indexOf(handler);
      if (index !== -1) {
        handlers.splice(index, 1);
        if (typeof h.onHandlersChanged === "function")
          h.onHandlersChanged(handlers.length);
      }
    },
    exitApp() {
      const closeApp = hostFn("closeApp");
      if (closeApp) {
        try {
          if (closeApp() === true) return;
        } catch {}
      }
      warnUnsupported(
        "BackHandler.exitApp() — host refused to close this surface (shell?)",
      );
    },
    // Dispatch one back press. Returns true when a handler consumed
    // it; otherwise exits the app (Android semantics) and returns
    // false. The renderer Escape path and host onBackPress call
    // this; tests call it directly.
    __sevynDispatchBackPress(event) {
      const ev = event || { type: "hardwareBackPress", timeStamp: Date.now() };
      for (let i = handlers.length - 1; i >= 0; i--) {
        let consumed = false;
        try {
          consumed = handlers[i](ev) === true;
        } catch (e) {
          logLine("BackHandler handler failed: " + (e && e.message ? e.message : e));
        }
        if (consumed) return true;
      }
      api.exitApp();
      return false;
    },
    __sevynHandlerCount: () => handlers.length,
  };
  const onBackPress = hostFn("onBackPress");
  if (onBackPress) {
    try {
      onBackPress(() => api.__sevynDispatchBackPress());
    } catch {}
  }
  return api;
}
const sharedBackHandler = createBackHandler();
// DeviceEventManager (Track 2): the vendored spec is exactly
// invokeDefaultBackPressHandler() — Android calls it when no JS
// hardwareBackPress handler consumed the press, and the default
// is exit. Singleton so listener counts agree across importers;
// addListener/removeListeners are the RCTEventEmitter counting
// surface (this module emits no events of its own).
let deviceEventManagerModule = null;
function nativeDeviceEventManagerModule() {
  if (deviceEventManagerModule) return deviceEventManagerModule;
  let listenerCount = 0;
  deviceEventManagerModule = {
    invokeDefaultBackPressHandler: () => sharedBackHandler.exitApp(),
    addListener: () => {
      listenerCount++;
      return {
        remove() {
          listenerCount = Math.max(0, listenerCount - 1);
        },
      };
    },
    removeListeners(count) {
      const n = typeof count === "number" && count > 0 ? count : 1;
      listenerCount = Math.max(0, listenerCount - n);
    },
    getConstants: () => ({}),
    __sevynListenerCount: () => listenerCount,
  };
  return deviceEventManagerModule;
}

// StatusBarManager (Track 2): the native spec under vendored
// StatusBar (iOS + Android shapes unioned). Before this, the
// registry answered the loud unknown-module proxy, so vendored
// StatusBar.getConstants().HEIGHT / setStyle / setHidden threw on
// the Fabric surface. State forwards to the shell status channel
// (Sevyn.setStatus dotted keys — the same keys react-native.js
// StatusBar publishes and PhoneShell consumes: barStyle picks
// dark/light glyphs, hidden removes the bar, backgroundColor +
// translucent paint it). HEIGHT is the host's statusBarHeight,
// else the top safe-area inset, else 0 (a desktop window sits
// below the top bar and has no status bar of its own).
// statusBarFrameDidChange emits on the device bus when the
// effective frame changes (hidden toggles height to 0).
let statusBarManagerModule = null;
function nativeStatusBarManagerModule() {
  if (statusBarManagerModule) return statusBarManagerModule;
  const state = {
    barStyle: "default",
    hidden: false,
    backgroundColor: undefined,
    translucent: false,
    networkActivityIndicatorVisible: false,
    animated: false,
  };
  let listenerCount = 0;
  function height() {
    if (state.hidden) return 0;
    const h = host();
    if (h && typeof h.statusBarHeight === "number" && h.statusBarHeight >= 0)
      return h.statusBarHeight;
    const insets = h && h.safeAreaInsets;
    if (insets && typeof insets.top === "number" && insets.top > 0) return insets.top;
    return 0;
  }
  function publish() {
    const setStatus = hostFn("setStatus");
    if (!setStatus) return;
    const entries = [
      ["statusBar.barStyle", state.barStyle],
      [
        "statusBar.backgroundColor",
        state.backgroundColor == null ? "" : String(state.backgroundColor),
      ],
      ["statusBar.hidden", state.hidden ? "true" : "false"],
      ["statusBar.translucent", state.translucent ? "true" : "false"],
      [
        "statusBar.networkActivityIndicatorVisible",
        state.networkActivityIndicatorVisible ? "true" : "false",
      ],
      ["statusBar.animated", state.animated ? "true" : "false"],
    ];
    for (const [key, value] of entries) {
      try {
        setStatus(key, String(value));
      } catch {}
    }
  }
  function emitFrameChange() {
    const emitter =
      typeof globalThis !== "undefined" ? globalThis.__rctDeviceEventEmitter : null;
    if (!emitter || typeof emitter.emit !== "function") return;
    const h = host();
    emitter.emit("statusBarFrameDidChange", {
      frame: {
        x: 0,
        y: 0,
        width: h && typeof h.width === "number" ? h.width : 0,
        height: height(),
      },
    });
  }
  function apply(patch) {
    const before = height();
    Object.assign(state, patch);
    publish();
    if (height() !== before) emitFrameChange();
  }
  statusBarManagerModule = {
    getConstants: () => ({
      HEIGHT: height(),
      DEFAULT_BACKGROUND_COLOR: 0,
    }),
    getHeight(callback) {
      if (typeof callback === "function") callback({ height: height() });
    },
    setStyle(style, animated) {
      const resolved = style == null ? "default" : String(style);
      if (
        resolved !== "default" &&
        resolved !== "dark-content" &&
        resolved !== "light-content"
      )
        throw new TypeError(
          "StatusBarManager.setStyle: unknown style '" +
            resolved +
            "' (expected default | dark-content | light-content)",
        );
      apply({ barStyle: resolved, animated: !!animated });
    },
    setHidden(hidden, withAnimation) {
      apply({
        hidden: !!hidden,
        animated: !!withAnimation && withAnimation !== "none",
      });
    },
    // Android spec surface (older vendored shape + direct callers).
    setColor(color, animated) {
      apply({ backgroundColor: color, animated: !!animated });
    },
    setTranslucent(translucent) {
      apply({ translucent: !!translucent });
    },
    setNetworkActivityIndicatorVisible(visible) {
      apply({ networkActivityIndicatorVisible: !!visible });
    },
    addListener: () => {
      listenerCount++;
      return {
        remove() {
          listenerCount = Math.max(0, listenerCount - 1);
        },
      };
    },
    removeListeners(count) {
      const n = typeof count === "number" && count > 0 ? count : 1;
      listenerCount = Math.max(0, listenerCount - n);
    },
    __sevynState: state,
    __sevynListenerCount: () => listenerCount,
  };
  return statusBarManagerModule;
}

// ------------------------------------------------------------------
// I18nManager: RTL state is real and queryable. isRTL is true when
// forced, or when allowed and the OS language is an RTL language
// (settings `language`, BCP 47). Changes publish i18n.rtl on the
// status channel; the reconciler renderer lays the root out with
// Yoga RTL direction (row mirroring + start/end edges), and a
// per-node style `direction` reaches Yoga through the host parser.
const RTL_LANGUAGES = ["ar", "he", "fa", "ur", "ps", "sd", "ug", "yi", "dv", "ckb"];
function createI18nManager() {
  let allowRTL = true;
  let forceRTL = false;
  let doLeftAndRightSwapInRTL = true;
  function locale() {
    const h = host();
    if (h && typeof h.locale === "string" && h.locale) return h.locale;
    return readSetting("language") || "en";
  }
  function isRTL() {
    if (forceRTL) return true;
    if (!allowRTL) return false;
    const lang = String(locale()).toLowerCase().split(/[-_]/)[0];
    return RTL_LANGUAGES.indexOf(lang) !== -1;
  }
  function publish() {
    const setStatus = hostFn("setStatus");
    if (setStatus) {
      try {
        setStatus("i18n.rtl", isRTL() ? "1" : "0");
        setStatus("i18n.swap", doLeftAndRightSwapInRTL ? "1" : "0");
      } catch {}
    }
  }
  const api = {
    allowRTL(value) {
      allowRTL = !!value;
      publish();
    },
    forceRTL(value) {
      forceRTL = !!value;
      publish();
    },
    swapLeftAndRightInRTL(value) {
      doLeftAndRightSwapInRTL = !!value;
      publish();
    },
    getConstants() {
      return {
        isRTL: isRTL(),
        doLeftAndRightSwapInRTL,
        localeIdentifier: locale(),
      };
    },
  };
  Object.defineProperties(api, {
    isRTL: { enumerable: true, get: isRTL },
    doLeftAndRightSwapInRTL: {
      enumerable: true,
      get: () => doLeftAndRightSwapInRTL,
    },
  });
  return api;
}
const sharedI18nManager = createI18nManager();
function nativeI18nManagerModule() {
  return {
    getConstants: () => sharedI18nManager.getConstants(),
    allowRTL: (v) => sharedI18nManager.allowRTL(v),
    forceRTL: (v) => sharedI18nManager.forceRTL(v),
    swapLeftAndRightInRTL: (v) => sharedI18nManager.swapLeftAndRightInRTL(v),
    addListener: () => ({ remove() {} }),
    removeListeners() {},
  };
}

// ------------------------------------------------------------------
// Clipboard (esbuild surface; Fabric already host-provided):
// Sevyn.clipboardRead/Write — the same Wayland selection the
// renderer's TextInput copy/paste uses. Off-host, an in-memory
// clipboard keeps the round-trip honest within the process and
// says so; it never pretends to be the system clipboard.
let memoryClipboard = "";
function createClipboard() {
  return {
    getString() {
      const read = hostFn("clipboardRead");
      if (read) {
        try {
          return Promise.resolve(String(read() || ""));
        } catch (e) {
          return Promise.reject(e);
        }
      }
      warnUnsupported(
        "Clipboard.getString() — no host clipboard; returning the in-process clipboard",
      );
      return Promise.resolve(memoryClipboard);
    },
    setString(content) {
      const text = String(content == null ? "" : content);
      memoryClipboard = text;
      const write = hostFn("clipboardWrite");
      if (write) {
        try {
          if (write(text) === false) {
            warnUnsupported(
              "Clipboard.setString() — compositor refused the selection offer (unfocused surface?)",
            );
          }
          return;
        } catch {}
      }
      warnUnsupported("Clipboard.setString() — no host clipboard; kept in-process only");
    },
    hasString() {
      return this.getString().then((s) => s.length > 0);
    },
    hasURL() {
      return this.getString().then((s) => /^https?:\/\//i.test(s.trim()));
    },
    hasImage() {
      return Promise.resolve(false);
    },
    getImagePNG() {
      return Promise.reject(
        unsupportedError("Clipboard.getImagePNG() — image clipboard"),
      );
    },
    getImageJPG() {
      return Promise.reject(
        unsupportedError("Clipboard.getImageJPG() — image clipboard"),
      );
    },
    setImage() {
      warnUnsupported("Clipboard.setImage() — image clipboard");
    },
  };
}

// ------------------------------------------------------------------
// Easing: the real RN curves (the old shim returned identity for
// bezier/elastic/back/bounce and every combinator).
function cubicBezier(x1, y1, x2, y2) {
  // Newton-Raphson on the x curve, bisection fallback (the same
  // approach as RN's BezierEasing).
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  const sampleX = (t) => ((ax * t + bx) * t + cx) * t;
  const sampleY = (t) => ((ay * t + by) * t + cy) * t;
  const sampleDerivX = (t) => (3 * ax * t + 2 * bx) * t + cx;
  function solveX(x) {
    let t = x;
    for (let i = 0; i < 8; i++) {
      const err = sampleX(t) - x;
      if (Math.abs(err) < 1e-6) return t;
      const deriv = sampleDerivX(t);
      if (Math.abs(deriv) < 1e-6) break;
      t -= err / deriv;
    }
    let lo = 0;
    let hi = 1;
    t = x;
    while (lo < hi) {
      const v = sampleX(t);
      if (Math.abs(v - x) < 1e-6) return t;
      if (x > v) lo = t;
      else hi = t;
      t = (hi - lo) / 2 + lo;
    }
    return t;
  }
  return (x) => (x <= 0 ? 0 : x >= 1 ? 1 : sampleY(solveX(x)));
}
const Easing = {
  linear: (t) => t,
  ease: cubicBezier(0.42, 0, 1, 1),
  quad: (t) => t * t,
  cubic: (t) => t * t * t,
  poly: (n) => (t) => Math.pow(t, n),
  sin: (t) => 1 - Math.cos((t * Math.PI) / 2),
  circle: (t) => 1 - Math.sqrt(1 - t * t),
  exp: (t) => (t === 0 ? 0 : Math.pow(2, 10 * t - 10)),
  elastic(bounciness) {
    const b = bounciness === undefined ? 1 : bounciness;
    const p = b * Math.PI;
    return (t) =>
      t === 0 || t === 1
        ? t
        : 1 - Math.pow(Math.cos((t * Math.PI) / 2), 3) * Math.cos(t * p);
  },
  back(s) {
    const strength = s === undefined ? 1.70158 : s;
    return (t) => t * t * ((strength + 1) * t - strength);
  },
  bounce(t) {
    if (t < 1 / 2.75) return 7.5625 * t * t;
    if (t < 2 / 2.75) {
      const u = t - 1.5 / 2.75;
      return 7.5625 * u * u + 0.75;
    }
    if (t < 2.5 / 2.75) {
      const u = t - 2.25 / 2.75;
      return 7.5625 * u * u + 0.9375;
    }
    const u = t - 2.625 / 2.75;
    return 7.5625 * u * u + 0.984375;
  },
  bezier: cubicBezier,
  in(easing) {
    return easing;
  },
  out(easing) {
    return (t) => 1 - easing(1 - t);
  },
  inOut(easing) {
    return (t) => (t < 0.5 ? easing(t * 2) / 2 : 1 - easing((1 - t) * 2) / 2);
  },
};

// ------------------------------------------------------------------
// Animated (esbuild surface): a real JS animation engine. Values
// notify listeners on every change (the old shim never fired
// them), timing/spring/decay run on frame timers, interpolate is
// the real piecewise mapping, composition nodes are live, and
// createAnimatedComponent re-renders with resolved style values
// so the renderer paints opacity/translate/scale per frame.
// useNativeDriver:true is loud-warned once per animation kind
// (Wave D) — there is no native driver on the reconciler path,
// frames are JS; it is never silently ignored. Fabric runs the
// vendored Animated over the real NativeAnimatedModule.
function isAnimatedNode(v) {
  return !!v && typeof v === "object" && typeof v.__getValue === "function";
}
function nodeValue(v) {
  if (typeof v === "number") return v;
  if (isAnimatedNode(v)) {
    const n = v.__getValue();
    return typeof n === "number" ? n : 0;
  }
  return 0;
}
function AnimatedNode() {
  this.__isAnimated = true;
  this._listeners = new Map();
  this._nextListenerId = 1;
  this._parentLinks = [];
}
AnimatedNode.prototype.addListener = function (cb) {
  const id = String(this._nextListenerId++);
  this._listeners.set(id, cb);
  return id;
};
AnimatedNode.prototype.removeListener = function (id) {
  this._listeners.delete(id);
};
AnimatedNode.prototype.removeAllListeners = function () {
  this._listeners.clear();
};
AnimatedNode.prototype.hasListeners = function () {
  return this._listeners.size > 0;
};
// Detach from parents: derived/interpolation nodes stop receiving
// parent notifications (vendored __detach). Own listeners stay.
AnimatedNode.prototype.__detach = function () {
  for (const link of this._parentLinks) link.parent.removeListener(link.id);
  this._parentLinks = [];
};
function linkParent(child, parent) {
  if (!isAnimatedNode(parent)) return;
  const id = parent.addListener(() => child.__notify());
  child._parentLinks.push({ parent, id });
}
AnimatedNode.prototype.__notify = function () {
  const value = this.__getValue();
  this._listeners.forEach((cb) => {
    try {
      cb({ value });
    } catch {}
  });
};
function inheritNode(ctor) {
  ctor.prototype = Object.create(AnimatedNode.prototype);
  ctor.prototype.constructor = ctor;
}
function AnimatedValue(v) {
  AnimatedNode.call(this);
  this._value = typeof v === "number" ? v : 0;
  this._offset = 0;
  this._animation = null;
}
inheritNode(AnimatedValue);
AnimatedValue.prototype.__getValue = function () {
  return this._value + this._offset;
};
AnimatedValue.prototype.setValue = function (v) {
  if (this._animation) {
    this._animation.stop();
    this._animation = null;
  }
  this._value = v;
  this.__notify();
};
AnimatedValue.prototype.setOffset = function (o) {
  this._offset = o;
  this.__notify();
};
AnimatedValue.prototype.flattenOffset = function () {
  this._value += this._offset;
  this._offset = 0;
  this.__notify();
};
AnimatedValue.prototype.extractOffset = function () {
  this._offset = this._value;
  this._value = 0;
  this.__notify();
};
AnimatedValue.prototype.stopAnimation = function (cb) {
  if (this._animation) {
    this._animation.stop();
    this._animation = null;
  }
  if (typeof cb === "function") cb(this.__getValue());
};
AnimatedValue.prototype.resetAnimation = function (cb) {
  this.stopAnimation();
  this._value = 0;
  this._offset = 0;
  this.__notify();
  if (typeof cb === "function") cb(this.__getValue());
};
AnimatedValue.prototype.interpolate = function (config) {
  return new AnimatedInterpolation(this, config || {});
};
function AnimatedInterpolation(parent, config) {
  AnimatedNode.call(this);
  this._parent = parent;
  this._config = config;
  const input = config.inputRange;
  const output = config.outputRange;
  if (!Array.isArray(input) || input.length < 2)
    throw new Error("Animated.interpolate: inputRange must have at least 2 values");
  if (!Array.isArray(output) || output.length !== input.length)
    throw new Error(
      "Animated.interpolate: outputRange must have the same length as inputRange",
    );
  for (let i = 1; i < input.length; i++) {
    if (!(input[i] > input[i - 1]))
      throw new Error("Animated.interpolate: inputRange must be strictly increasing");
  }
  linkParent(this, parent);
}
inheritNode(AnimatedInterpolation);
AnimatedInterpolation.prototype.__getValue = function () {
  const config = this._config;
  const input = config.inputRange || [0, 1];
  const output = config.outputRange || [0, 1];
  let value = nodeValue(this._parent);
  const extrapolateLeft = config.extrapolateLeft || config.extrapolate || "extend";
  const extrapolateRight = config.extrapolateRight || config.extrapolate || "extend";
  if (value < input[0]) {
    if (extrapolateLeft === "identity") return value;
    if (extrapolateLeft === "clamp") value = input[0];
  }
  if (value > input[input.length - 1]) {
    if (extrapolateRight === "identity") return value;
    if (extrapolateRight === "clamp") value = input[input.length - 1];
  }
  let i = 1;
  while (i < input.length - 1 && value > input[i]) i++;
  const inMin = input[i - 1];
  const inMax = input[i];
  const outMin = output[i - 1];
  const outMax = output[i];
  if (typeof outMin === "string" || typeof outMax === "string") {
    // Colour / unit interpolation: numeric parts interpolate, the
    // template of the nearer endpoint carries the units.
    return interpolateString(value, inMin, inMax, outMin, outMax, config.easing);
  }
  let t = inMax === inMin ? 0 : (value - inMin) / (inMax - inMin);
  if (typeof config.easing === "function") t = config.easing(t);
  return outMin + t * (outMax - outMin);
};
AnimatedInterpolation.prototype.interpolate = function (config) {
  return new AnimatedInterpolation(this, config || {});
};
function interpolateString(value, inMin, inMax, outMin, outMax, easing) {
  const numRe = /-?\d+\.?\d*/g;
  const aNums = String(outMin).match(numRe) || [];
  const bNums = String(outMax).match(numRe) || [];
  let t = inMax === inMin ? 0 : (value - inMin) / (inMax - inMin);
  if (typeof easing === "function") t = easing(t);
  let index = 0;
  return String(outMin).replace(numRe, () => {
    const a = parseFloat(aNums[index] || "0");
    const b = parseFloat(bNums[index] || "0");
    index++;
    const v = a + t * (b - a);
    return String(Math.round(v * 1000) / 1000);
  });
}
function AnimatedDerived(compute, parents) {
  AnimatedNode.call(this);
  this._compute = compute;
  for (const parent of parents) linkParent(this, parent);
}
inheritNode(AnimatedDerived);
AnimatedDerived.prototype.__getValue = function () {
  return this._compute();
};
AnimatedDerived.prototype.interpolate = function (config) {
  return new AnimatedInterpolation(this, config || {});
};
function AnimatedValueXY(v) {
  this.x = new AnimatedValue(v && typeof v.x === "number" ? v.x : 0);
  this.y = new AnimatedValue(v && typeof v.y === "number" ? v.y : 0);
  this.__isAnimated = true;
  this._xyListeners = new Map();
  this._nextXyListenerId = 1;
}
AnimatedValueXY.prototype.__getValue = function () {
  return { x: this.x.__getValue(), y: this.y.__getValue() };
};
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
AnimatedValueXY.prototype.stopAnimation = function (cb) {
  this.x.stopAnimation();
  this.y.stopAnimation();
  if (typeof cb === "function") cb(this.__getValue());
};
AnimatedValueXY.prototype.resetAnimation = function (cb) {
  this.x.resetAnimation();
  this.y.resetAnimation();
  if (typeof cb === "function") cb(this.__getValue());
};
AnimatedValueXY.prototype.addListener = function (cb) {
  const fire = () => cb(this.__getValue());
  const xId = this.x.addListener(fire);
  const yId = this.y.addListener(fire);
  const id = String(this._nextXyListenerId++);
  this._xyListeners.set(id, { xId, yId });
  return id;
};
AnimatedValueXY.prototype.removeListener = function (id) {
  const entry = this._xyListeners.get(String(id));
  if (!entry) return;
  this._xyListeners.delete(String(id));
  this.x.removeListener(entry.xId);
  this.y.removeListener(entry.yId);
};
AnimatedValueXY.prototype.removeAllListeners = function () {
  // Only listeners registered through the ValueXY itself; derived
  // nodes listening to x/y directly keep working (vendored).
  for (const id of Array.from(this._xyListeners.keys())) this.removeListener(id);
};
AnimatedValueXY.prototype.hasListeners = function () {
  return this._xyListeners.size > 0;
};
AnimatedValueXY.prototype.getLayout = function () {
  return { left: this.x, top: this.y };
};
AnimatedValueXY.prototype.getTranslateTransform = function () {
  return [{ translateX: this.x }, { translateY: this.y }];
};
// Animated.Color: r/g/b/a AnimatedValues; __getValue is an rgba()
// string painters understand. setValue takes a color string
// (#rgb/#rrggbb/#rrggbbaa, rgb()/rgba()) or {r,g,b,a} (a 0..1).
function parseAnimatedColor(value) {
  if (value && typeof value === "object") {
    return {
      r: typeof value.r === "number" ? value.r : 0,
      g: typeof value.g === "number" ? value.g : 0,
      b: typeof value.b === "number" ? value.b : 0,
      a: typeof value.a === "number" ? value.a : 1,
    };
  }
  const str = String(value == null ? "rgba(0,0,0,1)" : value).trim();
  let m = str.match(/^#([0-9a-f]{3,8})$/i);
  if (m) {
    let hex = m[1];
    if (hex.length === 3 || hex.length === 4)
      hex = hex
        .split("")
        .map((c) => c + c)
        .join("");
    if (hex.length === 6) hex += "ff";
    if (hex.length === 8) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: parseInt(hex.slice(6, 8), 16) / 255,
      };
    }
  }
  m = str.match(/^rgba?\(([^)]+)\)$/i);
  if (m) {
    const parts = m[1].split(",").map((x) => parseFloat(x));
    return {
      r: parts[0] || 0,
      g: parts[1] || 0,
      b: parts[2] || 0,
      a: parts.length > 3 ? parts[3] : 1,
    };
  }
  throw unsupportedError("Animated.Color value '" + str + "' — unparseable color");
}
function AnimatedColor(value) {
  AnimatedNode.call(this);
  const rgba = parseAnimatedColor(value);
  this.r = new AnimatedValue(rgba.r);
  this.g = new AnimatedValue(rgba.g);
  this.b = new AnimatedValue(rgba.b);
  this.a = new AnimatedValue(rgba.a);
  linkParent(this, this.r);
  linkParent(this, this.g);
  linkParent(this, this.b);
  linkParent(this, this.a);
}
inheritNode(AnimatedColor);
AnimatedColor.prototype.__getValue = function () {
  const clamp255 = (v) => Math.max(0, Math.min(255, Math.round(v)));
  const alpha = Math.max(0, Math.min(1, this.a.__getValue()));
  return (
    "rgba(" +
    clamp255(this.r.__getValue()) +
    "," +
    clamp255(this.g.__getValue()) +
    "," +
    clamp255(this.b.__getValue()) +
    "," +
    Math.round(alpha * 1000) / 1000 +
    ")"
  );
};
AnimatedColor.prototype.setValue = function (value) {
  const rgba = parseAnimatedColor(value);
  this.r.setValue(rgba.r);
  this.g.setValue(rgba.g);
  this.b.setValue(rgba.b);
  this.a.setValue(rgba.a);
};
AnimatedColor.prototype.setOffset = function (offset) {
  const rgba = parseAnimatedColor(offset);
  this.r.setOffset(rgba.r);
  this.g.setOffset(rgba.g);
  this.b.setOffset(rgba.b);
  this.a.setOffset(rgba.a);
};
AnimatedColor.prototype.flattenOffset = function () {
  this.r.flattenOffset();
  this.g.flattenOffset();
  this.b.flattenOffset();
  this.a.flattenOffset();
};
AnimatedColor.prototype.extractOffset = function () {
  this.r.extractOffset();
  this.g.extractOffset();
  this.b.extractOffset();
  this.a.extractOffset();
};
AnimatedColor.prototype.stopAnimation = function (cb) {
  this.r.stopAnimation();
  this.g.stopAnimation();
  this.b.stopAnimation();
  this.a.stopAnimation();
  if (typeof cb === "function") cb(this.__getValue());
};
AnimatedColor.prototype.resetAnimation = function (cb) {
  this.r.resetAnimation();
  this.g.resetAnimation();
  this.b.resetAnimation();
  this.a.resetAnimation();
  if (typeof cb === "function") cb(this.__getValue());
};

// Frame driver: requestAnimationFrame when the host provides it,
// else a 16ms timer. Animations are cancellable and report
// {finished} exactly once.
function frameTimer(cb) {
  if (typeof requestAnimationFrame === "function") {
    const id = requestAnimationFrame(cb);
    return () => {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
    };
  }
  const id = setTimeout(() => cb(Date.now()), 16);
  return () => clearTimeout(id);
}
function makeAnimation(run) {
  let cancelFrame = null;
  let done = false;
  let endCb = null;
  let resetValue = null;
  const api = {
    start(cb) {
      endCb = typeof cb === "function" ? cb : null;
      done = false;
      run(api);
    },
    stop() {
      if (done) return;
      done = true;
      if (cancelFrame) cancelFrame();
      if (endCb) endCb({ finished: false });
    },
    reset() {
      done = false;
      if (resetValue) resetValue();
    },
    _onReset(fn) {
      resetValue = fn;
    },
    _frame(cb) {
      cancelFrame = frameTimer(cb);
    },
    _finish() {
      if (done) return;
      done = true;
      if (endCb) endCb({ finished: true });
    },
    _stopped: () => done,
  };
  return api;
}
const nativeDriverWarned = new Set();
function warnNativeDriver(kind) {
  if (nativeDriverWarned.has(kind)) return;
  nativeDriverWarned.add(kind);
  if (typeof console !== "undefined" && console.error)
    console.error(
      "[SevynOS] Animated." +
        kind +
        " useNativeDriver: no native driver on the reconciler path; " +
        "animation runs on the JS driver (frames are JS, semantics preserved)",
    );
}
function timingAnimation(value, config) {
  const cfg = config || {};
  if (cfg.useNativeDriver) warnNativeDriver("timing");
  if (value instanceof AnimatedValueXY) {
    const toValue = cfg.toValue || {};
    return compositeAnimation("parallel", [
      timingAnimation(
        value.x,
        Object.assign({}, cfg, {
          toValue: isAnimatedNode(toValue) ? toValue : toValue.x,
        }),
      ),
      timingAnimation(
        value.y,
        Object.assign({}, cfg, {
          toValue: isAnimatedNode(toValue) ? toValue : toValue.y,
        }),
      ),
    ]);
  }
  return makeAnimation((api) => {
    const from = nodeValue(value);
    // Tracking: toValue may be another Animated node; the target
    // is re-read every frame so the animation follows it.
    const to = () => nodeValue(cfg.toValue);
    const duration = typeof cfg.duration === "number" ? cfg.duration : 500;
    const delay = typeof cfg.delay === "number" ? cfg.delay : 0;
    const easing =
      typeof cfg.easing === "function" ? cfg.easing : Easing.inOut(Easing.ease);
    const startAt = Date.now() + delay;
    if (value instanceof AnimatedValue) value._animation = api;
    api._onReset(() => {
      if (value instanceof AnimatedValue) {
        value._value = from - value._offset;
        value.__notify();
      }
    });
    const step = () => {
      if (api._stopped()) return;
      const now = Date.now();
      if (now < startAt) {
        api._frame(step);
        return;
      }
      const t = duration <= 0 ? 1 : Math.min(1, (now - startAt) / duration);
      const next = from + (to() - from) * easing(t);
      if (value instanceof AnimatedValue) {
        value._value = next - value._offset;
        value.__notify();
      }
      if (t >= 1) {
        if (value instanceof AnimatedValue && value._animation === api)
          value._animation = null;
        api._finish();
        return;
      }
      api._frame(step);
    };
    api._frame(step);
  });
}
function springAnimation(value, config) {
  const cfg = config || {};
  if (cfg.useNativeDriver) warnNativeDriver("spring");
  if (value instanceof AnimatedValueXY) {
    const toValue = cfg.toValue || {};
    const velocity = cfg.velocity || {};
    return compositeAnimation("parallel", [
      springAnimation(
        value.x,
        Object.assign({}, cfg, {
          toValue: isAnimatedNode(toValue) ? toValue : toValue.x,
          velocity: typeof velocity === "number" ? velocity : velocity.x,
        }),
      ),
      springAnimation(
        value.y,
        Object.assign({}, cfg, {
          toValue: isAnimatedNode(toValue) ? toValue : toValue.y,
          velocity: typeof velocity === "number" ? velocity : velocity.y,
        }),
      ),
    ]);
  }
  return makeAnimation((api) => {
    // Tracking target, re-read per frame (see timing).
    const to = () => nodeValue(cfg.toValue);
    // RN spring configs: stiffness/damping/mass, or tension/friction
    // (converted with RN's Origami formulas), or bounciness/speed.
    let stiffness = cfg.stiffness;
    let damping = cfg.damping;
    const mass = typeof cfg.mass === "number" ? cfg.mass : 1;
    if (typeof stiffness !== "number" || typeof damping !== "number") {
      let tension = typeof cfg.tension === "number" ? cfg.tension : 40;
      let friction = typeof cfg.friction === "number" ? cfg.friction : 7;
      if (typeof cfg.bounciness === "number" || typeof cfg.speed === "number") {
        // Origami bounciness/speed -> tension/friction (vendored
        // SpringAnimation conversion).
        const bounciness = typeof cfg.bounciness === "number" ? cfg.bounciness : 8;
        const speed = typeof cfg.speed === "number" ? cfg.speed : 12;
        const normalize = (value, start, end) => (value - start) / (end - start);
        const projectNormal = (n, start, end) => start + n * (end - start);
        const linearInterpolation = (t, start, end) => t * end + (1 - t) * start;
        const quadraticOutInterpolation = (t, start, end) =>
          linearInterpolation(2 * t - t * t, start, end);
        const b = normalize(bounciness / 1.7, 0, 20);
        const sNorm = normalize(speed / 1.7, 0, 20);
        tension = projectNormal(sNorm, 0.5, 200);
        friction = quadraticOutInterpolation(b, projectNormal(sNorm, 0.5, 200), 0.01);
        // b3 friction curve from Origami.
        const b3 = (x) => {
          const p = 0.05;
          if (x <= 0.5) return 0.02 * (x / 0.5) * (x / 0.5) * 2;
          return p + (1 - p) * (1 - Math.pow(1 - (x - 0.5) * 2, 2));
        };
        friction = Math.max(0.01, friction * (1 - b3(b)) + 0.01 * b3(b));
      }
      stiffness = (tension - 30) * 3.62 + 194;
      damping = (friction - 8) * 3 + 25;
    }
    let position = nodeValue(value);
    let velocity = typeof cfg.velocity === "number" ? cfg.velocity : 0;
    const restSpeed =
      typeof cfg.restSpeedThreshold === "number" ? cfg.restSpeedThreshold : 0.001;
    const restDisplacement =
      typeof cfg.restDisplacementThreshold === "number"
        ? cfg.restDisplacementThreshold
        : 0.001;
    const delay = typeof cfg.delay === "number" ? cfg.delay : 0;
    const startAt = Date.now() + delay;
    let last = Date.now();
    if (value instanceof AnimatedValue) value._animation = api;
    const step = () => {
      if (api._stopped()) return;
      const now = Date.now();
      if (now < startAt) {
        last = now;
        api._frame(step);
        return;
      }
      // Semi-implicit Euler in <=8ms substeps for stability.
      let dt = Math.min(64, now - last) / 1000;
      last = now;
      while (dt > 0) {
        const h = Math.min(dt, 0.008);
        const force = -stiffness * (position - to()) - damping * velocity;
        velocity += (force / mass) * h;
        position += velocity * h;
        dt -= h;
      }
      const target = to();
      const overshoot =
        cfg.overshootClamping &&
        Math.sign(position - target) !== Math.sign(nodeValue(value) - target);
      if (
        overshoot ||
        (Math.abs(velocity) <= restSpeed &&
          Math.abs(position - target) <= restDisplacement)
      ) {
        position = target;
        if (value instanceof AnimatedValue) {
          value._value = position - value._offset;
          value.__notify();
          if (value._animation === api) value._animation = null;
        }
        api._finish();
        return;
      }
      if (value instanceof AnimatedValue) {
        value._value = position - value._offset;
        value.__notify();
      }
      api._frame(step);
    };
    api._frame(step);
  });
}
function decayAnimation(value, config) {
  const cfg = config || {};
  if (cfg.useNativeDriver) warnNativeDriver("decay");
  if (value instanceof AnimatedValueXY) {
    const velocity = cfg.velocity || {};
    return compositeAnimation("parallel", [
      decayAnimation(value.x, Object.assign({}, cfg, { velocity: velocity.x || 0 })),
      decayAnimation(value.y, Object.assign({}, cfg, { velocity: velocity.y || 0 })),
    ]);
  }
  return makeAnimation((api) => {
    const from = nodeValue(value);
    const velocity = typeof cfg.velocity === "number" ? cfg.velocity : 0;
    const deceleration = typeof cfg.deceleration === "number" ? cfg.deceleration : 0.997;
    const startAt = Date.now() + (typeof cfg.delay === "number" ? cfg.delay : 0);
    if (value instanceof AnimatedValue) value._animation = api;
    const step = () => {
      if (api._stopped()) return;
      const dt = Date.now() - startAt;
      if (dt < 0) {
        api._frame(step);
        return;
      }
      const k = 1 - deceleration;
      const position =
        k === 0 ? from + velocity * dt : from + (velocity / k) * (1 - Math.exp(-k * dt));
      if (value instanceof AnimatedValue) {
        value._value = position - value._offset;
        value.__notify();
      }
      const currentVelocity = velocity * Math.exp(-k * dt);
      if (Math.abs(currentVelocity) < 0.1) {
        if (value instanceof AnimatedValue && value._animation === api)
          value._animation = null;
        api._finish();
        return;
      }
      api._frame(step);
    };
    api._frame(step);
  });
}
function compositeAnimation(kind, animations, config) {
  const list = (animations || []).filter(Boolean);
  return makeAnimation((api) => {
    if (list.length === 0) {
      api._finish();
      return;
    }
    let finished = 0;
    let stopped = false;
    let anyUnfinished = false;
    const stopTogether = !config || config.stopTogether !== false;
    const onOne = (result) => {
      if (stopped) return;
      if (!result.finished) {
        anyUnfinished = true;
        if (kind === "parallel" && !stopTogether) {
          finished++;
          if (finished >= list.length) api.stop();
          return;
        }
        stopped = true;
        for (const a of list) a.stop();
        api.stop();
        return;
      }
      finished++;
      if (kind === "sequence" && finished < list.length) {
        list[finished].start(onOne);
        return;
      }
      if (finished >= list.length) {
        if (anyUnfinished) api.stop();
        else api._finish();
      }
    };
    const originalStop = api.stop;
    api.stop = () => {
      stopped = true;
      for (const a of list) a.stop();
      originalStop();
    };
    api._onReset(() => {
      for (const a of list) if (typeof a.reset === "function") a.reset();
    });
    if (kind === "sequence") {
      list[0].start(onOne);
    } else if (kind === "stagger") {
      const gap = typeof config === "number" ? config : 0;
      list.forEach((a, i) => {
        if (i === 0) a.start(onOne);
        else setTimeout(() => !stopped && a.start(onOne), gap * i);
      });
    } else {
      // parallel
      for (const a of list) a.start(onOne);
    }
  });
}
function resolveAnimatedStyle(style) {
  if (style == null) return style;
  if (Array.isArray(style)) return style.map(resolveAnimatedStyle);
  if (typeof style !== "object") return style;
  const out = {};
  for (const key of Object.keys(style)) {
    const v = style[key];
    if (key === "transform" && Array.isArray(v)) {
      out.transform = v.map((entry) => {
        if (!entry || typeof entry !== "object") return entry;
        const resolved = {};
        for (const k of Object.keys(entry)) {
          resolved[k] = isAnimatedNode(entry[k]) ? entry[k].__getValue() : entry[k];
        }
        return resolved;
      });
    } else {
      out[key] = isAnimatedNode(v) ? v.__getValue() : v;
    }
  }
  return out;
}
function collectAnimatedNodes(style, out) {
  if (!style || typeof style !== "object") return out;
  if (isAnimatedNode(style)) {
    out.push(style);
    return out;
  }
  if (Array.isArray(style)) {
    for (const s of style) collectAnimatedNodes(s, out);
    return out;
  }
  for (const key of Object.keys(style)) collectAnimatedNodes(style[key], out);
  return out;
}
let animatedNodeSeq = 0;
function createAnimated(React, components) {
  const comps = components || {};
  function createAnimatedComponent(Component) {
    function AnimatedComponent(props, ref) {
      const p = props || {};
      const [, setTick] = React.useState(0);
      const nodes = collectAnimatedNodes(p, []);
      const nodesKey = nodes
        .map((node) => node.__sevynNodeId || (node.__sevynNodeId = ++animatedNodeSeq))
        .join(",");
      React.useEffect(() => {
        const ids = nodes.map((node) => node.addListener(() => setTick((t) => t + 1)));
        return () => {
          nodes.forEach((node, i) => node.removeListener(ids[i]));
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [nodesKey]);
      const resolved = {};
      for (const key of Object.keys(p)) {
        if (key === "style") resolved.style = resolveAnimatedStyle(p.style);
        else if (isAnimatedNode(p[key])) resolved[key] = p[key].__getValue();
        else resolved[key] = p[key];
      }
      if (ref) resolved.ref = ref;
      return React.createElement(Component, resolved, p.children);
    }
    const Wrapped =
      typeof React.forwardRef === "function"
        ? React.forwardRef(AnimatedComponent)
        : AnimatedComponent;
    const name =
      typeof Component === "string"
        ? Component
        : (Component && (Component.displayName || Component.name)) || "Component";
    Wrapped.displayName = "Animated(" + name + ")";
    return Wrapped;
  }
  const Animated = {
    Value: AnimatedValue,
    ValueXY: AnimatedValueXY,
    Color: AnimatedColor,
    Interpolation: AnimatedInterpolation,
    timing: timingAnimation,
    spring: springAnimation,
    decay: decayAnimation,
    sequence: (animations) => compositeAnimation("sequence", animations),
    parallel: (animations, config) => compositeAnimation("parallel", animations, config),
    stagger: (time, animations) => compositeAnimation("stagger", animations, time),
    delay: (time) =>
      timingAnimation(new AnimatedValue(0), { toValue: 1, duration: 0, delay: time }),
    loop(animation, config) {
      const iterations =
        config && typeof config.iterations === "number" ? config.iterations : -1;
      const resetBeforeIteration = !config || config.resetBeforeIteration !== false;
      return makeAnimation((api) => {
        let count = 0;
        const runOnce = () => {
          if (api._stopped()) return;
          if (resetBeforeIteration && typeof animation.reset === "function")
            animation.reset();
          animation.start((result) => {
            if (!result.finished) {
              api.stop();
              return;
            }
            count++;
            if (iterations !== -1 && count >= iterations) {
              api._finish();
              return;
            }
            runOnce();
          });
        };
        const originalStop = api.stop;
        api.stop = () => {
          animation.stop();
          originalStop();
        };
        runOnce();
      });
    },
    event(mapping, config) {
      if (config && config.useNativeDriver) warnNativeDriver("event");
      const listener = config && config.listener;
      const handler = function () {
        const event = arguments[0];
        const walk = (map, source) => {
          if (map == null || source == null) return;
          if (Array.isArray(map)) {
            // Mapping array indexes the handler's arguments
            // (vendored Animated.event), not the event object.
            map.forEach((m, i) => walk(m, arguments[i]));
            return;
          }
          if (map instanceof AnimatedValueXY && typeof source === "object") {
            if (typeof source.x === "number") {
              map.x._value = source.x - map.x._offset;
              map.x.__notify();
            }
            if (typeof source.y === "number") {
              map.y._value = source.y - map.y._offset;
              map.y.__notify();
            }
            return;
          }
          if (typeof map === "object" && !isAnimatedNode(map)) {
            for (const key of Object.keys(map)) walk(map[key], source[key]);
            return;
          }
          if (map instanceof AnimatedValue && typeof source === "number") {
            map._value = source - map._offset;
            map.__notify();
          }
        };
        walk(mapping, event);
        if (typeof listener === "function") listener(event);
        if (handler.__sevynForkListeners) {
          Array.from(handler.__sevynForkListeners).forEach((fn) => fn(event));
        }
      };
      return handler;
    },
    add: (a, b) => new AnimatedDerived(() => nodeValue(a) + nodeValue(b), [a, b]),
    subtract: (a, b) => new AnimatedDerived(() => nodeValue(a) - nodeValue(b), [a, b]),
    multiply: (a, b) => new AnimatedDerived(() => nodeValue(a) * nodeValue(b), [a, b]),
    divide: (a, b) =>
      new AnimatedDerived(
        () => (nodeValue(b) === 0 ? 0 : nodeValue(a) / nodeValue(b)),
        [a, b],
      ),
    modulo: (a, b) =>
      new AnimatedDerived(() => {
        const n = nodeValue(b);
        return n === 0 ? 0 : ((nodeValue(a) % n) + n) % n;
      }, [a, b]),
    diffClamp: (a, min, max) => {
      let lastValue = nodeValue(a);
      let clamped = Math.min(max, Math.max(min, lastValue));
      const node = new AnimatedDerived(() => clamped, []);
      if (isAnimatedNode(a)) {
        const id = a.addListener(() => {
          const next = nodeValue(a);
          clamped = Math.min(max, Math.max(min, clamped + (next - lastValue)));
          lastValue = next;
          node.__notify();
        });
        node._parentLinks.push({ parent: a, id });
      }
      return node;
    },
    createAnimatedComponent,
    forkEvent(event, listener) {
      // Attach an extra listener to an Animated.event handler
      // (vendored forkEvent): both the mapping and the listener
      // run per event; unforkEvent detaches it.
      if (typeof event !== "function" || typeof listener !== "function")
        throw new TypeError("Animated.forkEvent(event, listener) requires functions");
      if (!event.__sevynForkListeners) event.__sevynForkListeners = new Set();
      event.__sevynForkListeners.add(listener);
    },
    unforkEvent(event, listener) {
      if (event && event.__sevynForkListeners)
        event.__sevynForkListeners.delete(listener);
    },
    // attachNativeEvent(viewRef, eventName, argMapping) — vendored
    // signature. No native animated-event channel exists on the
    // reconciler path, so the mapping is driven from the real JS
    // event: the instance's existing prop handler (eventName is a
    // prop name like "onScroll") is wrapped so every event the
    // renderer dispatches also writes the mapped Animated values,
    // then calls the original handler. A ref that does not resolve
    // to an instance with props throws loud — never a silent
    // no-op detach handle. detach() restores the original handler.
    attachNativeEvent(viewRef, eventName, argMapping) {
      const mapping =
        Array.isArray(argMapping) && argMapping[0] && argMapping[0].nativeEvent;
      if (!mapping)
        throw new Error(
          "Animated.attachNativeEvent: argMapping[0].nativeEvent is required " +
            "(native driven events only support values inside nativeEvent)",
        );
      let inst = viewRef;
      if (inst && typeof inst === "object" && inst.current) inst = inst.current;
      if (
        !inst ||
        typeof inst !== "object" ||
        !inst.props ||
        typeof inst.props !== "object"
      )
        throw unsupportedError(
          "Animated.attachNativeEvent('" +
            String(eventName) +
            "') — viewRef does not resolve to a mounted instance with props",
        );
      warnNativeDriver("attachNativeEvent");
      const handler = Animated.event(argMapping, {});
      const original = inst.props[eventName];
      const wrapped = function (event) {
        handler(event);
        if (typeof original === "function") return original.apply(this, arguments);
        return undefined;
      };
      inst.props[eventName] = wrapped;
      let detached = false;
      return {
        detach() {
          if (detached) return;
          detached = true;
          if (inst.props[eventName] === wrapped) inst.props[eventName] = original;
        },
      };
    },
  };
  Animated.View = createAnimatedComponent(comps.View || "View");
  Animated.Text = createAnimatedComponent(comps.Text || "Text");
  // Animated.Image wraps the real SevynImage when the shim wires
  // it (load events/cache/defaultSource identical to Image);
  // the host "Image" string is only the unwired fallback.
  Animated.Image = createAnimatedComponent(comps.Image || "Image");
  Animated.ScrollView = createAnimatedComponent(comps.ScrollView || "ScrollView");
  Animated.FlatList = null; // wired by react-native.js (needs its FlatList)
  Animated.SectionList = null; // wired by react-native.js
  return Animated;
}

// ------------------------------------------------------------------
// PanResponder (esbuild surface; Fabric runs the vendored JS over
// the real responder system): the real gesture-state machine. The
// reconciler renderer routes pointer events to instances carrying
// panHandlers props (onStartShouldSetResponder etc.) and supplies
// RN-shaped events; this builds those handlers from the app config
// exactly like RN: grant/move/release/terminate, dx/dy from the
// grant point (centroid for multi-touch), vx/vy in px/ms from
// recent move samples, termination negotiation via
// onResponderTerminationRequest (renderer asks before a ScrollView
// steals the gesture).
let panResponderId = 1;
function createPanResponder() {
  return {
    create(config) {
      const cfg = config || {};
      const gestureState = {
        stateID: panResponderId++,
        moveX: 0,
        moveY: 0,
        x0: 0,
        y0: 0,
        dx: 0,
        dy: 0,
        vx: 0,
        vy: 0,
        numberActiveTouches: 0,
        _accountsForMovesUpTo: 0,
      };
      let samples = [];
      let granted = false;
      // Centroid of all active touches (vendored PanResponder
      // tracks the centroid for multi-touch dx/dy/moveX/moveY).
      function centroidOf(event) {
        const native = (event && event.nativeEvent) || {};
        const touches =
          native.touches && native.touches.length ? native.touches : [native];
        let x = 0;
        let y = 0;
        for (const t of touches) {
          x += typeof t.pageX === "number" ? t.pageX : native.pageX || 0;
          y += typeof t.pageY === "number" ? t.pageY : native.pageY || 0;
        }
        return {
          x: x / touches.length,
          y: y / touches.length,
          timestamp: typeof native.timestamp === "number" ? native.timestamp : Date.now(),
          count: touches.length,
        };
      }
      function update(event, isGrant) {
        const t = centroidOf(event);
        if (isGrant) {
          gestureState.x0 = t.x;
          gestureState.y0 = t.y;
          gestureState.dx = 0;
          gestureState.dy = 0;
          gestureState.vx = 0;
          gestureState.vy = 0;
          samples = [{ x: t.x, y: t.y, timestamp: t.timestamp }];
        } else {
          samples.push({ x: t.x, y: t.y, timestamp: t.timestamp });
          while (samples.length > 2 && t.timestamp - samples[0].timestamp > 100)
            samples.shift();
          const first = samples[0];
          const dt = Math.max(1, t.timestamp - first.timestamp);
          // Velocity in px/ms (vendored gestureState units;
          // Animated.decay consumes vx/vy directly).
          gestureState.vx = (t.x - first.x) / dt;
          gestureState.vy = (t.y - first.y) / dt;
          gestureState.dx = t.x - gestureState.x0;
          gestureState.dy = t.y - gestureState.y0;
        }
        gestureState.moveX = t.x;
        gestureState.moveY = t.y;
        gestureState.numberActiveTouches = t.count;
        gestureState._accountsForMovesUpTo = t.timestamp;
        return gestureState;
      }
      const call = (name, event) => {
        if (typeof cfg[name] === "function") return cfg[name](event, gestureState);
        return undefined;
      };
      const panHandlers = {
        onStartShouldSetResponder(event) {
          // Record the press point for dx/dy if grant never comes
          // through the move-claim path, but do not reset an
          // in-flight gesture: capture+bubble both call this.
          if (!granted) update(event, true);
          return call("onStartShouldSetPanResponder", event) === true;
        },
        onStartShouldSetResponderCapture(event) {
          if (!granted) update(event, true);
          return call("onStartShouldSetPanResponderCapture", event) === true;
        },
        onMoveShouldSetResponder(event) {
          if (!granted && samples.length === 0) update(event, true);
          else update(event, false);
          return call("onMoveShouldSetPanResponder", event) === true;
        },
        onMoveShouldSetResponderCapture(event) {
          if (!granted && samples.length === 0) update(event, true);
          else update(event, false);
          return call("onMoveShouldSetPanResponderCapture", event) === true;
        },
        onResponderGrant(event) {
          granted = true;
          update(event, true);
          call("onPanResponderGrant", event);
        },
        onResponderMove(event) {
          update(event, false);
          call("onPanResponderMove", event);
        },
        onResponderRelease(event) {
          update(event, false);
          gestureState.numberActiveTouches = 0;
          granted = false;
          samples = [];
          call("onPanResponderRelease", event);
        },
        onResponderTerminate(event) {
          gestureState.numberActiveTouches = 0;
          granted = false;
          samples = [];
          call("onPanResponderTerminate", event);
        },
        onResponderTerminationRequest(event) {
          const result = call("onPanResponderTerminationRequest", event);
          return result === undefined ? true : result === true;
        },
        onResponderReject(event) {
          granted = false;
          call("onPanResponderReject", event);
        },
        onResponderStart(event) {
          update(event, false);
          call("onPanResponderStart", event);
        },
        onResponderEnd(event) {
          const t = centroidOf(event);
          gestureState.numberActiveTouches = Math.max(0, t.count - 1);
          call("onPanResponderEnd", event);
        },
      };
      return { panHandlers, gestureState };
    },
  };
}

// ------------------------------------------------------------------
// LayoutAnimation (esbuild surface): configureNext schedules the
// renderer's next-layout animation (moved views glide from their
// old box, created views fade/scale in per config) and guarantees
// onAnimationDidEnd. Delete animations cannot paint a removed
// view — named limit. On Fabric the vendored JS drives
// FabricUIManager.configureNextLayoutAnimation and races the same
// completion guarantee.
function createLayoutAnimation(hooks) {
  const h = hooks || {};
  let enabled = true;
  function create(duration, type, property) {
    return {
      duration,
      create: { type, property },
      update: { type },
      delete: { type, property },
    };
  }
  const Presets = {
    easeInEaseOut: create(300, "easeInEaseOut", "opacity"),
    linear: create(500, "linear", "opacity"),
    spring: {
      duration: 700,
      create: { type: "linear", property: "opacity" },
      update: { type: "spring", springDamping: 0.4 },
      delete: { type: "linear", property: "opacity" },
    },
  };
  function configureNext(config, onAnimationDidEnd, onAnimationDidFail) {
    const cfg = config || {};
    if (typeof cfg.duration !== "number" || cfg.duration < 0) {
      if (typeof onAnimationDidFail === "function") {
        onAnimationDidFail(new Error("LayoutAnimation config needs a duration"));
        return;
      }
      throw new Error("LayoutAnimation.configureNext: config.duration is required");
    }
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      if (typeof onAnimationDidEnd === "function") onAnimationDidEnd();
    };
    if (!enabled || accessibilityState().reduceMotion || cfg.duration === 0) {
      setTimeout(end, 0);
      return;
    }
    let scheduled = false;
    if (typeof h.schedule === "function") {
      try {
        scheduled = h.schedule(cfg, end) === true;
      } catch {}
    }
    if (!scheduled) {
      warnUnsupported(
        "LayoutAnimation.configureNext() — no renderer layout animator on this surface; layout applies instantly",
      );
    }
    // Completion guarantee (the vendored Fabric race, same shape):
    // onAnimationDidEnd fires by duration + one frame even if no
    // layout commit ever arrives.
    setTimeout(end, cfg.duration + 17);
  }
  return {
    configureNext,
    create,
    Types: Object.freeze({
      spring: "spring",
      linear: "linear",
      easeInEaseOut: "easeInEaseOut",
      easeIn: "easeIn",
      easeOut: "easeOut",
      keyboard: "keyboard",
    }),
    Properties: Object.freeze({
      opacity: "opacity",
      scaleX: "scaleX",
      scaleY: "scaleY",
      scaleXY: "scaleXY",
    }),
    Presets,
    easeInEaseOut: (onEnd) => configureNext(Presets.easeInEaseOut, onEnd),
    linear: (onEnd) => configureNext(Presets.linear, onEnd),
    spring: (onEnd) => configureNext(Presets.spring, onEnd),
    setEnabled(value) {
      enabled = !!value;
    },
    checkConfig() {
      warnUnsupported("LayoutAnimation.checkConfig() — disabled upstream");
    },
  };
}

// ------------------------------------------------------------------
// Codegen descriptors (esbuild surface): a third-party
// NativeComponent spec registers its descriptor here. Every
// vendored RN native component whose SevynOS implementation
// exists is hosted: the codegen name (which often differs from
// both the JS export and the spec file — ModalHostView,
// AndroidProgressBar, InputAccessory) maps to the real SevynOS
// component the shim wires in via hooks.components, with the
// spec's prop spellings translated (horizontal scroll, multiline
// text input, Android switch value, refresh refreshing/title).
// DebuggingOverlay, VirtualView, LayoutConformance and
// RCTTextEffect are implemented here. UnimplementedNativeView is
// loud by design (upstream it is a placeholder for a component
// the platform does not implement — rendering a box would be the
// silent fake), and any unknown third-party name throws on
// render naming the missing native component. Commands dispatch
// to the hosted instance / renderer handler; unknown throw.
const HOST_COMPONENT_ALIASES = {
  View: "View",
  RCTView: "View",
  Text: "Text",
  RCTText: "Text",
  RCTVirtualText: "Text",
  RCTSelectableText: "Text",
  Image: "Image",
  ImageView: "Image",
  RCTImageView: "Image",
  ScrollView: "ScrollView",
  RCTScrollView: "ScrollView",
  AndroidHorizontalScrollView: "ScrollView",
  ScrollContentView: "View",
  RCTScrollContentView: "View",
  AndroidHorizontalScrollContentView: "View",
  TextInput: "TextInput",
  AndroidTextInput: "TextInput",
  RCTMultilineTextInput: "TextInput",
  RCTMultilineTextInputView: "TextInput",
  RCTSingelineTextInput: "TextInput",
  RCTSinglelineTextInputView: "TextInput",
  Switch: "Switch",
  AndroidSwitch: "Switch",
  ActivityIndicator: "ActivityIndicator",
  ActivityIndicatorView: "ActivityIndicator",
  RefreshControl: "RefreshControl",
  PullToRefreshView: "RefreshControl",
  AndroidSwipeRefreshLayout: "RefreshControl",
  DrawerLayoutAndroid: "DrawerLayoutAndroid",
  AndroidDrawerLayout: "DrawerLayoutAndroid",
  ProgressBarAndroid: "ProgressBarAndroid",
  AndroidProgressBar: "ProgressBarAndroid",
  InputAccessoryView: "InputAccessoryView",
  InputAccessory: "InputAccessoryView",
  RCTInputAccessoryView: "InputAccessoryView",
  SafeAreaView: "SafeAreaView",
  RCTSafeAreaView: "SafeAreaView",
  Modal: "Modal",
  ModalHostView: "Modal",
  RCTModalHostView: "Modal",
  DebuggingOverlay: "DebuggingOverlay",
  VirtualView: "VirtualView",
  VirtualViewExperimental: "VirtualView",
  LayoutConformance: "LayoutConformance",
  TextEffect: "TextEffect",
  RCTTextEffect: "TextEffect",
  Pressable: "Pressable",
  BlurView: "BlurView",
  SevynBlurView: "BlurView",
  SevynMapView: "SevynMapView",
  SevynWebView: "SevynWebView",
  SevynGameView: "SevynGameView",
};
// Loud by design, with the reason named in the render error.
const LOUD_NATIVE_COMPONENTS = {
  UnimplementedNativeView:
    "upstream placeholder for a native component the platform does not implement",
};
const HOST_COMPONENTS = new Set(Object.keys(HOST_COMPONENT_ALIASES));
// Host tags the reconciler renderer paints directly; every other
// canonical name must be wired in via hooks.components or the
// descriptor is loud (never a dead box).
const HOST_TAGS = new Set([
  "View",
  "Text",
  "Image",
  "ScrollView",
  "TextInput",
  "Pressable",
  "BlurView",
  "SevynMapView",
  "SevynWebView",
  "SevynGameView",
]);
const codegenRegistry = new Map();
function createCodegen(React, hooks) {
  const h = hooks || {};
  const wired = h.components || {};
  let runtimeConfigProvider = null;

  function translateProps(name, props) {
    const p = Object.assign({}, props);
    if (name === "AndroidHorizontalScrollView") p.horizontal = true;
    if (name === "RCTMultilineTextInput" || name === "RCTMultilineTextInputView")
      p.multiline = true;
    if (name === "RCTSingelineTextInput" || name === "RCTSinglelineTextInputView")
      p.multiline = false;
    if (name === "AndroidSwitch" && p.value === undefined && p.on !== undefined)
      p.value = p.on;
    if (name === "AndroidDrawerLayout" && p.renderNavigationView === undefined) {
      // The native spec carries the navigation view as a child with
      // drawerPosition; the JS DrawerLayoutAndroid takes it as a
      // render prop. Split children by their drawerPosition prop.
      const kids = Array.isArray(p.children) ? p.children : [p.children];
      const nav = kids.filter(
        (k) => k && k.props && k.props.drawerPosition !== undefined,
      );
      if (nav.length > 0) {
        p.renderNavigationView = () => nav;
        p.children = kids.filter((k) => nav.indexOf(k) === -1);
      }
    }
    return p;
  }

  function DebuggingOverlay(props) {
    const p = props || {};
    const [highlights, setHighlights] = React.useState([]);
    const handle = {
      dispatchCommand(command, args) {
        if (command === "highlightElements") {
          setHighlights((args[0] || []).map((r) => ({ rectangle: r, color: "#ff3b30" })));
          return;
        }
        if (command === "highlightTraceUpdates") {
          setHighlights(args[0] || []);
          return;
        }
        if (command === "clearElementsHighlights") {
          setHighlights([]);
          return;
        }
        throw unsupportedError(
          "DebuggingOverlay command '" + command + "' is not supported",
        );
      },
      highlightElements: (elements) =>
        handle.dispatchCommand("highlightElements", [elements]),
      highlightTraceUpdates: (updates) =>
        handle.dispatchCommand("highlightTraceUpdates", [updates]),
      clearElementsHighlights: () =>
        handle.dispatchCommand("clearElementsHighlights", []),
      clearElementsHighlight: () => handle.dispatchCommand("clearElementsHighlights", []),
    };
    if (p.ref && typeof p.ref === "object") p.ref.current = handle;
    if (typeof p.ref === "function") p.ref(handle);
    const colorOf = (c) => {
      if (typeof c === "string") return c;
      if (typeof c === "number") {
        const a = ((c >>> 24) & 0xff) / 255;
        return (
          "rgba(" +
          ((c >>> 16) & 0xff) +
          "," +
          ((c >>> 8) & 0xff) +
          "," +
          (c & 0xff) +
          "," +
          a +
          ")"
        );
      }
      return "#ff3b30";
    };
    return React.createElement(
      "View",
      {
        pointerEvents: "none",
        style: [{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0 }, p.style],
      },
      highlights.map((item, i) => {
        const r = item.rectangle || item;
        return React.createElement("View", {
          key: item.id !== undefined ? item.id : i,
          pointerEvents: "none",
          style: {
            position: "absolute",
            left: r.x || 0,
            top: r.y || 0,
            width: r.width || 0,
            height: r.height || 0,
            borderWidth: 1,
            borderColor: colorOf(item.color),
          },
        });
      }),
    );
  }

  function VirtualView(props) {
    const p = Object.assign({}, props);
    const onModeChange = p.onModeChange;
    const onLayout = p.onLayout;
    const initialHidden = !!p.initialHidden;
    delete p.initialHidden;
    delete p.renderState;
    delete p.onModeChange;
    const children = p.children;
    delete p.children;
    // Viewport intersection from the real layout rect against the
    // window (Dimensions when wired, else the layout itself is
    // taken as visible — the pre-existing honest signal). Modes:
    // 0 Visible (intersects), 1 Prerender (within one viewport),
    // 2 Hidden (further out / initialHidden before first layout).
    // Hidden keeps the placeholder box (same style) so layout does
    // not collapse, but children do not render.
    const [mode, setMode] = React.useState(initialHidden ? 2 : 0);
    const modeRef = React.useRef(mode);
    p.onLayout = (event) => {
      if (typeof onLayout === "function") onLayout(event);
      const layout = (event && event.nativeEvent && event.nativeEvent.layout) || {};
      const rect = {
        x: layout.x || 0,
        y: layout.y || 0,
        width: layout.width || 0,
        height: layout.height || 0,
      };
      let next = 0;
      const win =
        h && h.Dimensions && typeof h.Dimensions.get === "function"
          ? h.Dimensions.get("window")
          : null;
      if (win && win.width > 0 && win.height > 0 && (rect.width > 0 || rect.height > 0)) {
        const intersects =
          rect.x < win.width &&
          rect.y < win.height &&
          rect.x + rect.width > 0 &&
          rect.y + rect.height > 0;
        const near =
          rect.x < win.width * 2 &&
          rect.y < win.height * 2 &&
          rect.x + rect.width > -win.width &&
          rect.y + rect.height > -win.height;
        next = intersects ? 0 : near ? 1 : 2;
      }
      if (next !== modeRef.current) {
        modeRef.current = next;
        setMode(next);
      }
      if (typeof onModeChange === "function") {
        onModeChange({
          nativeEvent: { mode: next, targetRect: rect, thresholdRect: rect },
        });
      }
    };
    return React.createElement("View", p, mode === 2 ? null : children);
  }

  function LayoutConformance(props) {
    const p = Object.assign({}, props);
    if (p.mode != null && p.mode !== "strict" && p.mode !== "compatibility") {
      throw unsupportedError(
        "LayoutConformance mode '" + p.mode + "' — expected 'strict' or 'compatibility'",
      );
    }
    const strict = p.mode !== "compatibility";
    delete p.mode;
    const children = p.children;
    delete p.children;
    // strict: display:contents (children lay out in the parent,
    // no intermediate box). compatibility: a real box, matching
    // the legacy layout path the mode exists to opt back into.
    p.style = strict ? [{ display: "contents" }, p.style] : [p.style];
    return React.createElement("View", p, children);
  }

  function TextEffect(props) {
    const p = Object.assign({}, props);
    if (p.effectName) {
      throw unsupportedError(
        "Native text effect '" +
          p.effectName +
          "' — no SevynOS text effect is registered under that name",
      );
    }
    delete p.effectName;
    delete p.effectProps;
    const children = p.children;
    delete p.children;
    return React.createElement("Text", p, children);
  }

  const localComponents = {
    DebuggingOverlay,
    VirtualView,
    LayoutConformance,
    TextEffect,
  };

  // Stable component identity per codegen name: a spec module
  // that calls codegenNativeComponent / requireNativeComponent /
  // NativeComponentRegistry.get more than once (or a render path
  // that re-requires it) must get the same component type back,
  // or React remounts the subtree on every identity change.
  const componentCache = new Map();
  function assertComponentName(name, api) {
    if (typeof name !== "string" || name.length === 0)
      throw new TypeError(
        api + ": component name must be a non-empty string, got " + String(name),
      );
    return name;
  }
  function componentFor(name) {
    assertComponentName(name, "codegenNativeComponent");
    if (componentCache.has(name)) return componentCache.get(name);
    const component = buildComponentFor(name);
    componentCache.set(name, component);
    return component;
  }
  function buildComponentFor(name) {
    const canonical = HOST_COMPONENT_ALIASES[name];
    if (canonical) {
      const impl =
        wired[canonical] ||
        localComponents[canonical] ||
        (HOST_TAGS.has(canonical) ? canonical : null);
      if (impl) {
        function HostedComponent(props) {
          const p = translateProps(name, props || {});
          const children = p.children;
          delete p.children;
          return React.createElement(impl, p, children);
        }
        HostedComponent.displayName = name;
        return HostedComponent;
      }
      function UnwiredComponent() {
        throw unsupportedError(
          "Native component '" +
            name +
            "' maps to SevynOS '" +
            canonical +
            "' but the shim did not wire that component into codegen",
        );
      }
      UnwiredComponent.displayName = name;
      return UnwiredComponent;
    }
    function UnsupportedComponent() {
      throw unsupportedError(
        "Native component '" +
          name +
          "'" +
          (LOUD_NATIVE_COMPONENTS[name]
            ? " — " + LOUD_NATIVE_COMPONENTS[name]
            : " — no SevynOS host component is registered for this codegen descriptor"),
      );
    }
    UnsupportedComponent.displayName = name;
    return UnsupportedComponent;
  }

  function register(name, options, viewConfig) {
    codegenRegistry.set(name, {
      name,
      options: options || {},
      viewConfig: viewConfig || null,
      hosted: HOST_COMPONENTS.has(name),
      canonical: HOST_COMPONENT_ALIASES[name] || null,
    });
  }

  function codegenNativeComponent(name, options) {
    assertComponentName(name, "codegenNativeComponent");
    if (options != null && typeof options !== "object")
      throw new TypeError("codegenNativeComponent: options must be an object");
    const opts = options || {};
    // interfaceOnly / excludedPlatforms are codegen-time markers
    // (no native impl expected / not generated for a platform);
    // SevynOS hosts the component regardless when a real
    // implementation exists, and stays loud when none does —
    // the options are recorded in the registry, never a fake.
    let componentName = opts.paperComponentName || name;
    if (opts.paperComponentNameDeprecated != null) {
      // Vendored semantics: prefer the current name when a view
      // manager exists for it, else the deprecated paper name,
      // else throw naming both.
      if (HOST_COMPONENTS.has(name)) componentName = name;
      else if (HOST_COMPONENTS.has(opts.paperComponentNameDeprecated))
        componentName = opts.paperComponentNameDeprecated;
      else
        throw new Error(
          "Failed to find native component for either " +
            name +
            " or " +
            opts.paperComponentNameDeprecated,
        );
    }
    register(componentName, opts, null);
    return componentFor(componentName);
  }
  function codegenNativeCommands(options) {
    const supported = (options && options.supportedCommands) || [];
    if (!Array.isArray(supported))
      throw new TypeError(
        "codegenNativeCommands: supportedCommands must be an array of command names",
      );
    const commands = {};
    for (const command of supported) {
      if (typeof command !== "string" || command.length === 0)
        throw new TypeError(
          "codegenNativeCommands: command names must be non-empty strings, got " +
            String(command),
        );
      commands[command] = (ref, ...args) => {
        // Vendored dispatchCommand(ref, ...) takes the host
        // instance (ref.current). Accept that, a ref object
        // wrapping it, a hosted handle exposing dispatchCommand,
        // a handle exposing the command as a method
        // (openDrawer/closeDrawer on the drawer handle), and a
        // numeric tag / renderer instance via the hook.
        let target = ref;
        if (
          target &&
          typeof target === "object" &&
          typeof target.dispatchCommand !== "function" &&
          typeof target[command] !== "function" &&
          "current" in target
        )
          target = target.current;
        if (target && typeof target.dispatchCommand === "function") {
          target.dispatchCommand(command, args);
          return;
        }
        if (target && typeof target[command] === "function") {
          target[command](...args);
          return;
        }
        if (
          typeof h.dispatchCommand === "function" &&
          h.dispatchCommand(target, command, args)
        )
          return;
        throw unsupportedError(
          "Native command '" + command + "' — no hosted instance to dispatch to",
        );
      };
    }
    return commands;
  }
  const NativeComponentRegistry = {
    get(name, viewConfigProvider) {
      assertComponentName(name, "NativeComponentRegistry.get");
      const descriptor =
        typeof viewConfigProvider === "function" ? viewConfigProvider() : {};
      register(name, {}, descriptor);
      return componentFor(name);
    },
    getWithFallback(name, viewConfigProvider) {
      // Vendored semantics: unavailable native component -> a stub
      // that renders null (feature detection), never a throw.
      const runtime =
        typeof runtimeConfigProvider === "function" ? runtimeConfigProvider(name) : null;
      const available = runtime != null ? true : HOST_COMPONENTS.has(name);
      if (!available) {
        function FallbackNativeComponent() {
          return null;
        }
        FallbackNativeComponent.displayName = "Fallback(" + name + ")";
        return FallbackNativeComponent;
      }
      return NativeComponentRegistry.get(name, viewConfigProvider);
    },
    setRuntimeConfigProvider(provider) {
      if (runtimeConfigProvider == null) runtimeConfigProvider = provider;
    },
    unstable_hasStaticViewConfig(name) {
      const runtime =
        typeof runtimeConfigProvider === "function" ? runtimeConfigProvider(name) : null;
      return runtime ? !runtime.native : false;
    },
    __sevynRegistry: codegenRegistry,
  };
  // The vendored export spelling (Libraries/NativeComponent/
  // NativeComponentRegistry.js) — same function, both names.
  NativeComponentRegistry.getWithFallback_DEPRECATED =
    NativeComponentRegistry.getWithFallback;
  function requireNativeComponent(name, viewConfig) {
    assertComponentName(name, "requireNativeComponent");
    // The legacy second argument (a static view config) is
    // recorded; hosted components render their real SevynOS
    // implementation, unknown names stay loud on render.
    register(name, {}, viewConfig || null);
    return componentFor(name);
  }
  return {
    codegenNativeComponent,
    codegenNativeCommands,
    NativeComponentRegistry,
    requireNativeComponent,
  };
}

// ------------------------------------------------------------------
// Real-or-loud components (esbuild surface; Metro adapters reuse
// these over the vendored View/Text/Pressable). DrawerLayoutAndroid
// and ProgressBarAndroid are real JS components — a drawer is a
// layout + gesture, a progress bar is paint; neither needs an
// Android native view. InputAccessoryView renders its children as
// a toolbar above the keyboard when a TextInput is focused (the
// renderer keyboard signal), else nothing — its iOS nativeID
// association is honoured by only showing for the focused input's
// inputAccessoryViewID when the host publishes it. KeyboardAvoidingView
// pads/positions by the real keyboard height (P2 Keyboard events).
function createP3Components(React, deps) {
  const d = deps || {};
  const View = d.View || "View";
  const Text = d.Text || "Text";
  const Pressable = d.Pressable || "Pressable";
  const Keyboard = d.Keyboard;
  const Dimensions = d.Dimensions;

  function KeyboardAvoidingView(props) {
    const p = props || {};
    const [keyboardHeight, setKeyboardHeight] = React.useState(0);
    const [keyboardScreenY, setKeyboardScreenY] = React.useState(null);
    const [frame, setFrame] = React.useState(null);
    React.useEffect(() => {
      if (!Keyboard || p.enabled === false) return undefined;
      const apply = (e) => {
        const end = e && e.endCoordinates;
        setKeyboardHeight(end && typeof end.height === "number" ? end.height : 0);
        setKeyboardScreenY(end && typeof end.screenY === "number" ? end.screenY : null);
      };
      // Wave D: the host publishes no will-show/will-hide phase,
      // so only the honest Did events drive this view.
      const show = Keyboard.addListener("keyboardDidShow", apply);
      const frameChange = Keyboard.addListener("keyboardDidChangeFrame", apply);
      const hide = Keyboard.addListener("keyboardDidHide", () => {
        setKeyboardHeight(0);
        setKeyboardScreenY(null);
      });
      if (typeof Keyboard.metrics === "function") {
        const metrics = Keyboard.metrics();
        if (metrics && typeof metrics.height === "number") {
          setKeyboardHeight(metrics.height);
          if (typeof metrics.screenY === "number") setKeyboardScreenY(metrics.screenY);
        }
      }
      return () => {
        show.remove();
        frameChange.remove();
        hide.remove();
      };
    }, []);
    const offset =
      typeof p.keyboardVerticalOffset === "number" ? p.keyboardVerticalOffset : 0;
    // Frame-relative: only the part of the keyboard that actually
    // overlaps this view's laid-out frame displaces it. Without a
    // frame/screenY signal, fall back to full keyboard height.
    let overlap = keyboardHeight;
    if (frame && keyboardScreenY !== null && keyboardHeight > 0) {
      overlap = Math.max(0, frame.y + frame.height - keyboardScreenY);
      overlap = Math.min(overlap, keyboardHeight);
    }
    const displacement = Math.max(0, overlap - offset);
    const behavior = p.behavior || "padding";
    const style = [p.style];
    let contentStyle = null;
    if (displacement > 0 && p.enabled !== false) {
      if (behavior === "padding") style.push({ paddingBottom: displacement });
      else if (behavior === "height") style.push({ marginBottom: displacement });
      else if (behavior === "position") {
        contentStyle = [
          { flex: 1 },
          p.contentContainerStyle,
          { transform: [{ translateY: -displacement }] },
        ];
      }
    }
    const rest = Object.assign({}, p);
    delete rest.behavior;
    delete rest.contentContainerStyle;
    delete rest.enabled;
    delete rest.keyboardVerticalOffset;
    delete rest.children;
    const userOnLayout = rest.onLayout;
    rest.onLayout = (event) => {
      const layout = event && event.nativeEvent && event.nativeEvent.layout;
      if (layout && typeof layout.y === "number") {
        setFrame({
          x: layout.x || 0,
          y: layout.y,
          width: layout.width || 0,
          height: layout.height || 0,
        });
      }
      if (typeof userOnLayout === "function") userOnLayout(event);
    };
    if (contentStyle) {
      return React.createElement(
        View,
        Object.assign({}, rest, { style }),
        React.createElement(View, { style: contentStyle }, p.children),
      );
    }
    return React.createElement(View, Object.assign({}, rest, { style }), p.children);
  }

  function InputAccessoryView(props) {
    const p = props || {};
    const [visible, setVisible] = React.useState(false);
    const [activeID, setActiveID] = React.useState(undefined);
    React.useEffect(() => {
      if (!Keyboard) return undefined;
      const show = Keyboard.addListener("keyboardDidShow", (e) => {
        setVisible(true);
        setActiveID(
          e &&
            (e.inputAccessoryViewID !== undefined
              ? e.inputAccessoryViewID
              : e.nativeEvent && e.nativeEvent.inputAccessoryViewID),
        );
      });
      const hide = Keyboard.addListener("keyboardDidHide", () => {
        setVisible(false);
        setActiveID(undefined);
      });
      if (typeof Keyboard.isVisible === "function" && Keyboard.isVisible()) {
        setVisible(true);
        const metrics =
          typeof Keyboard.metrics === "function" ? Keyboard.metrics() : null;
        if (metrics && metrics.inputAccessoryViewID !== undefined)
          setActiveID(metrics.inputAccessoryViewID);
      }
      return () => {
        show.remove();
        hide.remove();
      };
    }, []);
    if (!visible || !p.children) return null;
    // nativeID association: when the host/keyboard signal names the
    // focused input's accessory, only that accessory shows. When no
    // association signal exists, a lone accessory shows (the prior
    // honest behaviour) rather than never showing.
    if (p.nativeID != null && activeID !== undefined && activeID !== p.nativeID)
      return null;
    const height =
      Keyboard && typeof Keyboard.metrics === "function" && Keyboard.metrics()
        ? Keyboard.metrics().height
        : 0;
    return React.createElement(
      View,
      {
        style: [
          {
            position: "absolute",
            left: 0,
            right: 0,
            bottom: height,
            backgroundColor: p.backgroundColor || "#f2f2f7",
            zIndex: 9998,
          },
          p.style,
        ],
        nativeID: p.nativeID,
      },
      p.children,
    );
  }

  // DrawerLayoutAndroid: ref verbs + edge-swipe gesture, scrim,
  // drawerLockMode, keyboardDismissMode, onDrawerSlide/StateChanged.
  function DrawerLayoutAndroid(props) {
    const p = props || {};
    const lockMode = p.drawerLockMode || "unlocked";
    // locked-open starts open (Fabric mount parity).
    const initialFraction = lockMode === "locked-open" ? 1 : 0;
    const [fraction, setFraction] = React.useState(initialFraction);
    const fractionRef = React.useRef(initialFraction);
    const dragRef = React.useRef(null);
    const width = typeof p.drawerWidth === "number" ? p.drawerWidth : 300;
    const position = p.drawerPosition || "left";
    const win = Dimensions ? Dimensions.get("window") : { width: 800, height: 500 };
    const setFractionAndNotify = (next, notify) => {
      const clamped = Math.max(0, Math.min(1, next));
      const prev = fractionRef.current;
      fractionRef.current = clamped;
      setFraction(clamped);
      if (notify !== false && typeof p.onDrawerSlide === "function" && clamped !== prev)
        p.onDrawerSlide({ nativeEvent: { offset: clamped } });
      if (clamped === 1 && prev !== 1 && typeof p.onDrawerOpen === "function")
        p.onDrawerOpen();
      if (clamped === 0 && prev !== 0 && typeof p.onDrawerClose === "function")
        p.onDrawerClose();
    };
    const stateChanged = (state) => {
      if (typeof p.onDrawerStateChanged === "function") p.onDrawerStateChanged(state);
    };
    // Android DrawerLayout lock semantics: the lock blocks the
    // user's gesture, not the app — openDrawer/closeDrawer still
    // work while locked (the gesture handlers below are the
    // ones gated on lockMode).
    const openDrawer = () => {
      stateChanged("Settling");
      setFractionAndNotify(1);
      stateChanged("Idle");
    };
    const closeDrawer = () => {
      stateChanged("Settling");
      setFractionAndNotify(0);
      stateChanged("Idle");
    };
    const handle = { openDrawer, closeDrawer };
    if (p.ref && typeof p.ref === "object") p.ref.current = handle;
    if (typeof p.ref === "function") p.ref(handle);
    const open = fraction > 0;
    const touchX = (event) => {
      const ne = (event && event.nativeEvent) || {};
      return typeof ne.pageX === "number" ? ne.pageX : ne.locationX || 0;
    };
    const gestureHandlers =
      lockMode === "locked-open" || lockMode === "locked-closed"
        ? {}
        : {
            onStartShouldSetResponder: (event) => {
              const x = touchX(event);
              if (fractionRef.current > 0) return true;
              return position === "right" ? x >= win.width - 24 : x <= 24;
            },
            onResponderGrant: (event) => {
              dragRef.current = {
                startX: touchX(event),
                startFraction: fractionRef.current,
                moved: false,
              };
              stateChanged("Dragging");
              if (
                p.keyboardDismissMode === "on-drag" &&
                Keyboard &&
                typeof Keyboard.dismiss === "function"
              )
                Keyboard.dismiss();
            },
            onResponderMove: (event) => {
              const drag = dragRef.current;
              if (!drag) return;
              const dx = touchX(event) - drag.startX;
              if (Math.abs(dx) > 2) drag.moved = true;
              const delta = (position === "right" ? -dx : dx) / width;
              setFractionAndNotify(drag.startFraction + delta);
            },
            onResponderRelease: () => {
              const drag = dragRef.current;
              dragRef.current = null;
              stateChanged("Settling");
              if (drag && !drag.moved && fractionRef.current > 0) setFractionAndNotify(0);
              else setFractionAndNotify(fractionRef.current >= 0.5 ? 1 : 0);
              stateChanged("Idle");
            },
            onResponderTerminate: () => {
              dragRef.current = null;
              setFractionAndNotify(fractionRef.current >= 0.5 ? 1 : 0);
              stateChanged("Idle");
            },
          };
    const drawer = open
      ? React.createElement(
          View,
          {
            style: [
              {
                position: "absolute",
                top: 0,
                bottom: 0,
                width,
                height: win.height,
                zIndex: 9997,
                backgroundColor: p.drawerBackgroundColor || "#ffffff",
                transform: [
                  {
                    translateX: (position === "right" ? 1 : -1) * width * (1 - fraction),
                  },
                ],
              },
              position === "right" ? { right: 0 } : { left: 0 },
            ],
          },
          typeof p.renderNavigationView === "function" ? p.renderNavigationView() : null,
        )
      : null;
    const scrim = open
      ? React.createElement(Pressable, {
          onPress: () => closeDrawer(),
          style: {
            position: "absolute",
            left: 0,
            top: 0,
            width: win.width,
            height: win.height,
            zIndex: 9996,
            backgroundColor: "rgba(0,0,0," + (0.3 * fraction).toFixed(3) + ")",
          },
        })
      : null;
    const statusBarStrip = p.statusBarBackgroundColor
      ? React.createElement(View, {
          style: {
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            height: 0,
            backgroundColor: p.statusBarBackgroundColor,
            zIndex: 9998,
          },
        })
      : null;
    const rest = Object.assign({}, p);
    for (const key of [
      "drawerWidth",
      "drawerPosition",
      "drawerBackgroundColor",
      "drawerLockMode",
      "keyboardDismissMode",
      "onDrawerOpen",
      "onDrawerClose",
      "onDrawerSlide",
      "onDrawerStateChanged",
      "renderNavigationView",
      "statusBarBackgroundColor",
      "children",
      "ref",
    ])
      delete rest[key];
    return React.createElement(
      View,
      Object.assign({}, rest, { style: [{ flex: 1 }, p.style] }, gestureHandlers),
      p.children,
      scrim,
      drawer,
      statusBarStrip,
    );
  }
  DrawerLayoutAndroid.positions = { Left: "left", Right: "right" };

  // ProgressBarAndroid: styleAttr Horizontal (bar) / Normal, Small,
  // Large, Inverse variants (circular spinner), determinate +
  // indeterminate, animating gate.
  function ProgressBarAndroid(props) {
    const p = props || {};
    const styleAttr = p.styleAttr || "Horizontal";
    const circular = styleAttr !== "Horizontal";
    const indeterminate = p.indeterminate !== false && typeof p.progress !== "number";
    const [phase, setPhase] = React.useState(0);
    React.useEffect(() => {
      if (!indeterminate || p.animating === false) return undefined;
      const timer = setInterval(() => setPhase((v) => (v + 0.05) % 1), 50);
      if (timer && typeof timer.unref === "function") timer.unref();
      return () => clearInterval(timer);
    }, [indeterminate, p.animating]);
    const color = p.color || "#5B5BD6";
    if (circular) {
      const size =
        styleAttr === "Small" || styleAttr === "SmallInverse"
          ? 20
          : styleAttr === "Large" || styleAttr === "LargeInverse"
            ? 48
            : 36;
      const inverse = /Inverse/.test(styleAttr);
      const dots = [];
      const progress = indeterminate ? phase : Math.max(0, Math.min(1, p.progress || 0));
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        const lit = indeterminate ? (i / 8 + phase) % 1 < 0.35 : i / 8 <= progress;
        dots.push(
          React.createElement(View, {
            key: i,
            style: {
              position: "absolute",
              left: size / 2 + Math.cos(a) * (size / 2 - 4) - 3,
              top: size / 2 + Math.sin(a) * (size / 2 - 4) - 3,
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: lit
                ? color
                : inverse
                  ? "rgba(255,255,255,0.35)"
                  : "#e5e7eb",
              opacity: p.animating === false && indeterminate ? 0.4 : 1,
            },
          }),
        );
      }
      return React.createElement(
        View,
        {
          style: [{ width: size, height: size }, p.style],
          accessibilityRole: "progressbar",
          accessibilityValue: indeterminate
            ? undefined
            : { min: 0, max: 1, now: p.progress || 0 },
          testID: p.testID,
        },
        dots,
      );
    }
    const trackWidth = 200;
    const fillWidth = indeterminate
      ? trackWidth * 0.35
      : trackWidth * Math.max(0, Math.min(1, p.progress || 0));
    const fillLeft = indeterminate ? phase * (trackWidth - fillWidth) : 0;
    return React.createElement(
      View,
      {
        style: [
          {
            width: trackWidth,
            height: 4,
            borderRadius: 2,
            backgroundColor: "#e5e7eb",
            overflow: "hidden",
          },
          p.style,
        ],
        accessibilityRole: "progressbar",
        accessibilityValue: indeterminate
          ? undefined
          : { min: 0, max: 1, now: p.progress || 0 },
        testID: p.testID,
      },
      React.createElement(View, {
        style: {
          width: fillWidth,
          height: 4,
          borderRadius: 2,
          backgroundColor: color,
          marginLeft: fillLeft,
          opacity: p.animating === false && indeterminate ? 0.4 : 1,
        },
      }),
    );
  }

  return {
    KeyboardAvoidingView,
    InputAccessoryView,
    DrawerLayoutAndroid,
    ProgressBarAndroid,
  };
}

// ------------------------------------------------------------------
// Turbo registry (esbuild surface): the same classification gate
// as the Metro stub — special modules are real, classified
// loud/partial modules reject loudly on call, unclassified
// get() is null and getEnforcing() throws naming the registry.
function specialTurboModule(name) {
  switch (name) {
    case "Vibration":
      return nativeVibrationModule();
    case "ToastAndroid":
      return nativeToastModule();
    case "AccessibilityInfo":
      return nativeAccessibilityInfoModule();
    case "AccessibilityManager":
      return nativeAccessibilityManagerModule();
    case "I18nManager":
      return nativeI18nManagerModule();
    case "DeviceEventManager":
      return nativeDeviceEventManagerModule();
    case "StatusBarManager":
      return nativeStatusBarManagerModule();
    case "PermissionsAndroid":
    case "NativePermissionsAndroid":
      return nativePermissionsModule();
    case "Networking": {
      return require("./rn-core.js").networkingTurboModule();
    }
    case "NativeIdleCallbacksCxx": {
      // Host passthrough (Meta's real NativeIdleCallbacks on the
      // RuntimeScheduler idle queue), shape-validated; JS FIFO
      // fallback off-host.
      const core = require("./rn-core.js");
      const mod = core.hostTurboModule(name);
      return mod &&
        typeof mod.requestIdleCallback === "function" &&
        typeof mod.cancelIdleCallback === "function"
        ? mod
        : core.idleCallbacksModule();
    }
    case "NativeMicrotasksCxx": {
      // Host passthrough (Meta's real NativeMicrotasks on the
      // Hermes job queue), shape-validated; captured-native JS
      // fallback off-host.
      const core = require("./rn-core.js");
      const mod = core.hostTurboModule(name);
      return mod && typeof mod.queueMicrotask === "function"
        ? mod
        : core.microtasksModule();
    }
    case "NativeReactNativeFeatureFlagsCxx": {
      const core = require("./rn-core.js");
      return core.featureFlagsModule(core.hostTurboModule(name));
    }
    case "NativeDOMCxx": {
      // Host passthrough (Meta's real NativeDOM JSI object),
      // full-spec shape-validated; absent/half-built host =
      // optional null upstream.
      const core = require("./rn-core.js");
      return core.validateNativeDOMModule(core.hostTurboModule(name));
    }
    case "SevynMaps": {
      const core = require("./rn-core.js");
      return core.validateSevynMapsModule(core.hostTurboModule(name));
    }
    case "DeviceInfo":
    case "NativeDeviceInfo": {
      const core = require("./rn-core.js");
      return {
        getConstants: () => ({
          Dimensions: core.hostDimensions(),
          isIPhoneX_deprecated: false,
          isEdgeToEdge: false,
        }),
      };
    }
    case "PlatformConstants": {
      const core = require("./rn-core.js");
      return { getConstants: () => core.hostPlatformConstants() };
    }
    case "BlobModule": {
      return require("./rn-core.js").blobModule();
    }
    case "Clipboard": {
      const clipboard = createClipboard();
      return {
        getConstants: () => ({}),
        getString: () => clipboard.getString(),
        setString: (content) => clipboard.setString(content),
        hasString: () => clipboard.hasString(),
        hasURL: () => clipboard.hasURL(),
        hasImage: () => clipboard.hasImage(),
        getImagePNG: () => clipboard.getImagePNG(),
        getImageJPG: () => clipboard.getImageJPG(),
        setImage: () => clipboard.setImage(),
        addListener() {},
        removeListeners() {},
      };
    }
    default:
      return null;
  }
}
function createTurboModuleRegistry(extraSpecial) {
  const lookup = (name) =>
    (typeof extraSpecial === "function" ? extraSpecial(name) : null) ||
    specialTurboModule(name);
  // Wave D throw semantics (vendored TurboModuleRegistry): get()
  // is the optional lookup — null when the module is absent,
  // classified or not, so feature detection and vendor null
  // fallbacks work. getEnforcing() throws when absent: loud-
  // unsupported and host-only partial specs name their inventory
  // limits, unclassified names the registry to update. The old
  // loud-proxy return made `if (TurboModuleRegistry.get('X'))`
  // claim absent modules existed.
  return {
    get(name) {
      return lookup(name) || null;
    },
    getEnforcing(name) {
      const mod = lookup(name);
      if (mod) return mod;
      if (Object.prototype.hasOwnProperty.call(TURBO_SPECS, name)) {
        const spec = TURBO_SPECS[name];
        throw unsupportedError(
          "TurboModuleRegistry.getEnforcing('" +
            name +
            "') — " +
            (spec.status === "loud-unsupported"
              ? "classified loud-unsupported in rn-inventory.js: "
              : "classified " +
                spec.status +
                " but no provider on this surface (host-only); limits: ") +
            spec.limits,
        );
      }
      throw unsupportedError(
        "TurboModuleRegistry.getEnforcing('" +
          name +
          "') — unclassified turbo module; classify it in rn-inventory.js " +
          "(real / partial / loud-unsupported) before use",
      );
    },
  };
}

module.exports = {
  accessibilityState,
  announceForAccessibility,
  registerAccessibilityHooks,
  createScreenReader,
  describeA11yNode,
  createAccessibilityInfo,
  nativeAccessibilityInfoModule,
  nativeAccessibilityManagerModule,
  createVibration,
  sharedVibration,
  nativeVibrationModule,
  createToastAndroid,
  sharedToast,
  nativeToastModule,
  TOAST_CONSTANTS,
  createPermissionsAndroid,
  nativePermissionsModule,
  permissionGranted,
  PERMISSION_MAP,
  createBackHandler,
  sharedBackHandler,
  nativeDeviceEventManagerModule,
  nativeStatusBarManagerModule,
  createI18nManager,
  sharedI18nManager,
  nativeI18nManagerModule,
  createClipboard,
  Easing,
  createAnimated,
  AnimatedValue,
  AnimatedValueXY,
  AnimatedColor,
  resolveAnimatedStyle,
  createPanResponder,
  createLayoutAnimation,
  createCodegen,
  codegenRegistry,
  HOST_COMPONENTS,
  HOST_COMPONENT_ALIASES,
  LOUD_NATIVE_COMPONENTS,
  createP3Components,
  specialTurboModule,
  createTurboModuleRegistry,
  unknownModule,
  unsupportedError,
};
