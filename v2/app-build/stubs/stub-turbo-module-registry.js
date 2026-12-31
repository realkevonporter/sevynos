// Stand-in for real react-native's TurboModuleRegistry. The real file
// has ONLY named exports (get / getEnforcing) — no default export — so
// this stub must not define one either: Babel's _interopNamespace
// copies `default` as a getter and then assigns it, which throws.
// Host-provided and special-cased modules below are real and pass
// through shaped. Any OTHER module is unknown: property access is
// safe (load-time enumeration must not die), but calling a method
// logs loudly and rejects with ERR_SEVYNOS_UNSUPPORTED — money/auth
// names hard-throw (S1 fake-success purge, 2026-12-18; the old
// no-op Proxy resolved undefined for everything).
"use strict";

// Host-provided TurboModules (B2, clipboard fix 4c): the host installs
// Sevyn.getTurboModule(name) before the bundle evaluates
// (sevyn-rn-host.cc installSevyn). When it returns a module, shape it
// into the vendored spec exactly — the spec is the contract the app
// code was written against, and this stub is the only adapter between
// the host's synchronous primitives and that spec.
//
// Clipboard (NativeClipboard spec): getString() => Promise<string>,
// setString(content: string) => void, getConstants() => {}. The host
// module's getString/setString are the same TextClipboard / Wayland
// selection as Sevyn.clipboardRead/Write, so the standard RN Clipboard
// API round-trips with the renderer's TextInput copy/paste. When there
// is no host (node tests, a bundle run without Sevyn) or the host does
// not provide the module yet, fall through to the unknown-module proxy below —
// the old behaviour — instead of throwing at import time. The lookup
// happens on every get/getEnforcing call, not at module load, so the
// host only needs to exist by the time the app asks for the module.
//
// W5 — native Animated (NativeAnimatedModule + the feature-flags
// module): the host returns Meta's real AnimatedModule as a JSI
// HostObject (its methodMap_ IS the generated spec's method set, so
// no shaping is needed — the object passes through as-is), and a
// plain JSI object for NativeReactNativeFeatureFlagsCxx whose
// methods read the live C++ flags (merged over the vendored
// defaults table in specialModule, so the full 88-getter spec
// surface answers). The AnimatedModule is
// created lazily by the host on first use, after the Fabric runtime
// exists; the flags module must exist by the time the bundle first
// reads a flag (the JS getters cache on first read), which the host
// guarantees because the Fabric runtime is created before the bundle
// evaluates.
function hostModule(name) {
  try {
    const sevyn = globalThis.Sevyn;
    if (!sevyn || typeof sevyn.getTurboModule !== "function") return null;
    const mod = sevyn.getTurboModule(name);
    if (!mod || typeof mod !== "object") return null;
    if (name === "Clipboard") {
      if (typeof mod.getString !== "function" || typeof mod.setString !== "function")
        return null;
      return {
        getConstants: () =>
          typeof mod.getConstants === "function" ? mod.getConstants() : {},
        getString: () => {
          try {
            return Promise.resolve(mod.getString());
          } catch (e) {
            return Promise.reject(e);
          }
        },
        setString: (content) => {
          mod.setString(content);
        },
      };
    }
    if (name === "NativeAnimatedModule") {
      // W5: Meta's real AnimatedModule, passed through as-is — its
      // JSI HostObject methods are the generated spec's method set.
      // Validate the shape (the spec's core entry points) so a
      // half-built host falls back to the unknown-module proxy instead of
      // throwing at animation start.
      if (
        typeof mod.createAnimatedNode !== "function" ||
        typeof mod.startAnimatingNode !== "function" ||
        typeof mod.finishOperationBatch !== "function"
      )
        return null;
      return mod;
    }
    if (name === "NativeDOMCxx") {
      // Fix 2: Meta's real NativeDOM TurboModule, passed through
      // as-is — its JSI HostObject methods are the generated spec's
      // method set (getParentNode, getChildNodes, ...), so no
      // shaping is needed. Validate the FULL spec shape (rn-core
      // validateNativeDOMModule: every required Spec method, the
      // optional getElementById/linkRootNode function-typed when
      // present) so a half-built host falls back to the optional
      // null instead of throwing at first DOM use.
      return require("./rn-core.js").validateNativeDOMModule(mod);
    }
    if (name === "SevynMaps") {
      // Sevyn Maps S5: the host's commands TurboModule (setCamera /
      // setMarkers / getCamera / coordinate conversion, tag-first,
      // synchronous — see sevyn-fabric.cc). Passed through as-is;
      // validate the full shape so a half-built host falls back to
      // the no-op Proxy instead of throwing at first map use. The
      // sevyn-map-view wrapper shape-checks again on its side.
      return require("./rn-core.js").validateSevynMapsModule(mod);
    }
    if (name === "NativeReactNativeFeatureFlagsCxx") {
      // Not passed through raw: specialModule merges the host's
      // live C++ getters over the full vendored defaults table
      // (rn-core featureFlagsModule), so all 88 spec getters answer
      // even when the host object carries only a subset.
      return null;
    }
    if (name === "NativeIdleCallbacksCxx") {
      // Meta's real NativeIdleCallbacks (RuntimeScheduler idle
      // queue), passed through as-is when the full spec shape is
      // present; otherwise the rn-core JS fallback in
      // specialModule answers.
      if (
        typeof mod.requestIdleCallback !== "function" ||
        typeof mod.cancelIdleCallback !== "function"
      )
        return null;
      return mod;
    }
    if (name === "NativeMicrotasksCxx") {
      // Meta's real NativeMicrotasks (Hermes job queue via
      // runtime.queueMicrotask), passed through as-is; otherwise
      // the rn-core captured-native-channel fallback answers.
      if (typeof mod.queueMicrotask !== "function") return null;
      return mod;
    }
    if (name === "ImageLoader") {
      // Image.getSize/prefetch/queryCache (NativeImageLoaderIOS
      // spec). The host primitives are synchronous
      // (startImageProbe/pollImageProbe/imageCacheState over the
      // real SevynImageManager — local decode, remote fetch +
      // disk cache); shape them into the spec's Promises here.
      // Polling runs on the JS thread with setTimeout, bounded:
      // a probe that never settles rejects loudly instead of
      // hanging the caller forever.
      if (
        typeof mod.startImageProbe !== "function" ||
        typeof mod.pollImageProbe !== "function" ||
        typeof mod.imageCacheState !== "function"
      )
        return null;
      const probe = (uri, headers) =>
        new Promise((resolve, reject) => {
          let id;
          try {
            id = mod.startImageProbe(String(uri), headers || {});
          } catch (e) {
            reject(e);
            return;
          }
          const started = Date.now();
          const poll = () => {
            let result;
            try {
              result = mod.pollImageProbe(id);
            } catch (e) {
              reject(e);
              return;
            }
            if (result && result.state === "ok") {
              resolve({
                width: result.width || 0,
                height: result.height || 0,
              });
            } else if (result && result.state === "error") {
              reject(new Error(result.error || "image failed to load"));
            } else if (Date.now() - started > 30000) {
              reject(new Error("image probe timed out: " + uri));
            } else {
              setTimeout(poll, 25);
            }
          };
          poll();
        });
      return {
        getConstants: () => ({}),
        getSize: (uri) => probe(uri).then(({ width, height }) => [width, height]),
        getSizeWithHeaders: (uri, headers) => probe(uri, headers),
        prefetchImage: (uri, headers) => probe(uri, headers).then(() => true),
        prefetchImageWithMetadata: (uri) => probe(uri).then(() => true),
        queryCache: (uris) => {
          const out = {};
          for (const uri of uris || []) {
            try {
              const state = mod.imageCacheState(String(uri));
              if (state) out[uri] = state;
            } catch {
              // One bad URI must not fail the whole query.
            }
          }
          return Promise.resolve(out);
        },
      };
    }
    return null;
  } catch {
    return null;
  }
}

// Microtask / idle-callback specs: on the host, Meta's real
// NativeMicrotasks / NativeIdleCallbacks pass through hostModule
// above (Hermes job queue / RuntimeScheduler idle queue). Off-host
// the rn-core JS modules answer from specialModule — captured
// native microtask channel with poison-guarded setTimeout
// degradation (never delegate to the live global queueMicrotask:
// setUpTimers replaces it with this module's own function, the
// Tokrah build46 black-window recursion), and a FIFO idle queue
// with the vendored 50ms deadline semantics. The full rationale
// lives with the implementations in rn-core.js.
// KeyboardObserver (Settings crash, 2026-12-27): the vendored
// Keyboard module constructs `new NativeEventEmitter(
// Platform.OS !== 'ios' ? null : NativeKeyboardObserver)` at load
// (ScrollView imports Keyboard, Settings imports ScrollView), and
// Metro bundles with platform 'ios', so a null module throws
// "`new NativeEventEmitter()` requires a non-null argument" before
// Settings renders. P0 made get() return null for this spec because
// the inventory gate only enumerated getEnforcing specs and
// KeyboardObserver (a get spec) was unclassified. The real fix is a
// real module, not a proxy: the spec is only addListener(eventName)
// / removeListeners(count) — the RCTEventEmitter counting surface.
// Listener events are driven by polling the host keyboard signal
// (Sevyn.keyboardVisible / keyboardHeight / keyboardMetrics, the
// same signal the P2 reconciler Keyboard polls) and emitting on
// RCTDeviceEventEmitter, which is where vendored NativeEventEmitter
// subscribes. The host publishes no will-show/will-hide phase, so
// only the honest Did events fire (Wave D — Will was previously
// fabricated back-to-back with Did). Off-host: never visible, no
// events fabricated. Singleton: every get() returns the same
// module so listener counts agree across importers.
let keyboardObserverModule = null;
function makeKeyboardObserverModule() {
  let listenerCount = 0;
  let timer = null;
  let trackedVisible = false;
  let trackedHeight = 0;
  function host() {
    try {
      return globalThis.Sevyn || null;
    } catch {
      return null;
    }
  }
  function metrics() {
    const h = host();
    if (!h) return null;
    const width = typeof h.width === "number" && h.width > 0 ? h.width : 800;
    const height = typeof h.height === "number" && h.height > 0 ? h.height : 500;
    const raw = h.keyboardMetrics;
    if (raw && typeof raw === "object" && typeof raw.height === "number") {
      return {
        height: raw.height,
        width: typeof raw.width === "number" && raw.width > 0 ? raw.width : width,
        screenX: typeof raw.screenX === "number" ? raw.screenX : 0,
        screenY: typeof raw.screenY === "number" ? raw.screenY : height - raw.height,
      };
    }
    if (typeof h.keyboardHeight === "number" && h.keyboardHeight > 0) {
      return {
        height: h.keyboardHeight,
        width,
        screenX: 0,
        screenY: height - h.keyboardHeight,
      };
    }
    return null;
  }
  function visible() {
    const h = host();
    if (!h) return false;
    if (typeof h.keyboardVisible === "boolean") return h.keyboardVisible;
    return !!metrics();
  }
  // Track 2: startCoordinates is the previous frame (RN
  // semantics — animations interpolate start -> end), duration/
  // easing pass through from host metrics when published, and a
  // height change while visible is a frame change only (the old
  // code re-fired keyboardDidShow, which re-ran show handlers).
  let trackedFrame = null;
  function frameFor(coords) {
    if (coords) return coords;
    const h = host();
    const width = h && typeof h.width === "number" && h.width > 0 ? h.width : 800;
    const height = h && typeof h.height === "number" && h.height > 0 ? h.height : 500;
    return { height: 0, width, screenX: 0, screenY: height };
  }
  function emit(type, coords) {
    const emitter = globalThis.__rctDeviceEventEmitter;
    if (!emitter || typeof emitter.emit !== "function") return;
    const end = frameFor(coords);
    const raw = host() && host().keyboardMetrics;
    emitter.emit(type, {
      duration:
        raw && typeof raw.duration === "number" && raw.duration >= 0 ? raw.duration : 0,
      easing: raw && typeof raw.easing === "string" ? raw.easing : "keyboard",
      startCoordinates: trackedFrame || end,
      endCoordinates: end,
      isEventFromThisApp: true,
    });
  }
  function poll() {
    const nowVisible = visible();
    const nowMetrics = nowVisible ? metrics() : null;
    if (nowVisible !== trackedVisible) {
      trackedVisible = nowVisible;
      trackedHeight = nowVisible && nowMetrics ? nowMetrics.height : 0;
      if (nowVisible) {
        emit("keyboardDidShow", nowMetrics);
        emit("keyboardDidChangeFrame", nowMetrics);
      } else {
        emit("keyboardDidHide", null);
        emit("keyboardDidChangeFrame", null);
      }
      trackedFrame = frameFor(nowVisible ? nowMetrics : null);
    } else if (nowVisible && nowMetrics && nowMetrics.height !== trackedHeight) {
      trackedHeight = nowMetrics.height;
      emit("keyboardDidChangeFrame", nowMetrics);
      trackedFrame = frameFor(nowMetrics);
    }
  }
  const mod = {
    addListener: () => {
      listenerCount++;
      if (listenerCount === 1 && typeof setInterval === "function") {
        trackedVisible = visible();
        const m = trackedVisible ? metrics() : null;
        trackedHeight = m ? m.height : 0;
        trackedFrame = frameFor(m);
        timer = setInterval(poll, 250);
        if (timer && typeof timer.unref === "function") timer.unref();
      }
    },
    removeListeners: (count) => {
      const n = typeof count === "number" && count > 0 ? count : 1;
      listenerCount = Math.max(0, listenerCount - n);
      if (listenerCount === 0 && timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
    getConstants: () => ({}),
  };
  Object.defineProperty(mod, "exportedMethods", { value: {}, enumerable: false });
  Object.defineProperty(mod, "modulesConstants", { value: {}, enumerable: false });
  return mod;
}

// RN P1 modules (2026-12-27): AlertManager, ActionSheetManager,
// ShareModule, LinkingManager and AppState as real special
// modules, so the vendored Alert/Share/Linking/AppState JS runs
// against working native specs instead of null (Alert silently
// dropped its callback, Share's iOS path invariant-threw on the
// missing ActionSheetManager, Linking's constructor nullthrows
// on a null LinkingManager, AppState reported a frozen "active").
// Alert/Share present in the system dialog window through the
// `sevyn dialog request` file exchange (see sevyn.c /
// AlertShareDialog.tsx); Linking rides the same `sevyn open`
// registry as the reconciler shim; AppState reads host window
// state + shell.focusedApp. Named limits: dialog/Linking need
// cli.exec; AppState focus distinction needs status.read;
// memoryWarning never fires (no host signal); Share targets are
// Copy and Open-in-Browser only.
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
  try {
    return globalThis.Sevyn || null;
  } catch {
    return null;
  }
}
function p1Unsupported(what) {
  const error = new Error(
    "[SevynOS unsupported] " + what + " is not available here; it did not run.",
  );
  error.code = "ERR_SEVYNOS_UNSUPPORTED";
  return error;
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
let p1DialogCounter = 0;
const p1DialogChains = { alert: Promise.resolve(), share: Promise.resolve() };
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
  p1DialogChains[kind] = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}
function p1AppStateCurrent() {
  const h = p1Host();
  // Wave D: off-host state is unknown, not fabricated "active"
  // (RN AppStateStatus includes "unknown" for exactly this).
  if (!h) return "unknown";
  if (h.windowState === "minimized") return "background";
  try {
    if (typeof h.getStatus === "function" && h.appId) {
      const focused = h.getStatus()["shell.focusedApp"];
      if (focused && focused !== h.appId) return "inactive";
    }
  } catch {}
  return "active";
}
function p1Emit(type, event) {
  const emitter = globalThis.__rctDeviceEventEmitter;
  if (emitter && typeof emitter.emit === "function") emitter.emit(type, event);
}
function p1Quote(s) {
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
// `sevyn open` CLI exchange, same contract as the shim Linking.
function p1OpenExec(command) {
  return p1Exec(command).then(({ code, out }) => {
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
function p1Special(mod) {
  if (!Object.prototype.hasOwnProperty.call(mod, "exportedMethods"))
    Object.defineProperty(mod, "exportedMethods", { value: {}, enumerable: false });
  if (!Object.prototype.hasOwnProperty.call(mod, "modulesConstants"))
    Object.defineProperty(mod, "modulesConstants", { value: {}, enumerable: false });
  return mod;
}
let p1AlertModule = null;
function makeAlertManagerModule() {
  return p1Special({
    alertWithArgs: (args, callback) => {
      const a = args || {};
      // Vendored Alert.prompt sends buttons as [{index: text}].
      const buttons = (Array.isArray(a.buttons) ? a.buttons : []).map((b, i) => {
        let text = "";
        if (b && typeof b === "object") {
          text = b[i] != null ? String(b[i]) : b.text != null ? String(b.text) : "";
        }
        return {
          text: text || "OK",
          style:
            a.cancelButtonKey === String(i)
              ? "cancel"
              : a.destructiveButtonKey === String(i)
                ? "destructive"
                : undefined,
          isPreferred: a.preferredButtonKey === String(i),
        };
      });
      const cancelIndex = buttons.findIndex((b) => b.style === "cancel");
      const present = () =>
        p1PresentDialog("alert", {
          title: a.title == null ? "" : String(a.title),
          message: a.message == null ? "" : String(a.message),
          buttons: buttons.length > 0 ? buttons : [{ text: "OK" }],
          type: a.type || "default",
          defaultValue: a.defaultValue == null ? "" : String(a.defaultValue),
          keyboardType: a.keyboardType || undefined,
          cancelable: a.cancelable !== false,
          userInterfaceStyle: a.userInterfaceStyle || undefined,
        });
      // cancelable:false — a window close unanswered re-presents
      // until a button is chosen (Android semantics).
      const attempt = () =>
        present().then((answer) =>
          answer === null && a.cancelable === false ? attempt() : answer,
        );
      attempt().then(
        (answer) => {
          if (typeof callback !== "function") return;
          if (answer === null) {
            // Window closed unanswered: cancel if there is one,
            // else an index with no callback — never a fake OK.
            callback(cancelIndex >= 0 ? cancelIndex : -1, "");
            return;
          }
          callback(answer.index, answer.value == null ? "" : String(answer.value));
        },
        (error) => {
          if (typeof console !== "undefined" && console.error)
            console.error("[SevynOS] Alert not shown: " + error.message);
          const h = p1Host();
          if (h && h.log) h.log("[alert-failed] " + error.message);
        },
      );
    },
    getConstants: () => ({}),
  });
}
function p1SharePresent(content, options) {
  const c = content || {};
  const o = options || {};
  return p1PresentDialog("share", {
    title: typeof c.title === "string" ? c.title : undefined,
    message: typeof c.message === "string" ? c.message : undefined,
    url: typeof c.url === "string" ? c.url : undefined,
    subject: typeof o.subject === "string" ? o.subject : undefined,
    dialogTitle: typeof o.dialogTitle === "string" ? o.dialogTitle : undefined,
    excludedActivityTypes: Array.isArray(o.excludedActivityTypes)
      ? o.excludedActivityTypes
      : undefined,
  }).then((answer) => {
    if (answer === null || answer.action !== "sharedAction")
      return { action: "dismissedAction", activityType: null };
    return {
      action: "sharedAction",
      activityType: answer.activityType == null ? null : answer.activityType,
    };
  });
}
let p1ActionSheetModule = null;
function makeActionSheetManagerModule() {
  return p1Special({
    getConstants: () => ({}),
    showShareActionSheetWithOptions: (options, failureCallback, successCallback) => {
      p1SharePresent(options || {}, options || {}).then(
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
    showActionSheetWithOptions: (options, callback) => {
      const o = options || {};
      const labels = Array.isArray(o.options) ? o.options : [];
      const destructive = new Set(
        o.destructiveButtonIndices ||
          (typeof o.destructiveButtonIndex === "number"
            ? [o.destructiveButtonIndex]
            : []),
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
    // Real dismissal (Wave D): `sevyn dialog dismiss alert` kills
    // the dialog window; the pending poll then reports dismissed
    // and the sheet callback gets the cancel index. Failure is
    // loud, never a silent no-op.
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
  });
}
let p1ShareModule = null;
function makeShareModule() {
  return p1Special({
    getConstants: () => ({}),
    share: (content, dialogTitle) =>
      p1SharePresent(content || {}, { dialogTitle }).then((result) => ({
        action: result.action,
      })),
  });
}
let p1LinkingModule = null;
function makeLinkingManagerModule() {
  let listenerCount = 0;
  let timer = null;
  let initialURL = null;
  let initialResolved = false;
  // Wave D non-draining initial URL: the first URL of the first
  // successful drain is the initial URL and is NOT also emitted
  // as a url event (RN semantics); later URLs are events, buffered
  // until a listener exists so getInitialURL() cannot consume
  // them. A failed drain does not resolve the initial URL.
  const bufferedEvents = [];
  function drain() {
    const h = p1Host();
    if (!h || !h.appId) return Promise.resolve();
    return p1OpenExec("sevyn open poll --app " + p1Quote(h.appId)).then((reply) => {
      const urls = reply && Array.isArray(reply.urls) ? reply.urls : [];
      for (const url of urls) {
        if (!initialResolved) {
          initialURL = url;
          initialResolved = true;
          continue;
        }
        if (listenerCount > 0) p1Emit("url", { url });
        else bufferedEvents.push(url);
      }
      initialResolved = true;
    });
  }
  return p1Special({
    getInitialURL: () =>
      drain().then(
        () => initialURL,
        () => initialURL,
      ),
    canOpenURL: (url) => {
      const target = String(url);
      // Real registry check for every scheme incl. http(s) when a
      // host exists; off-host there is no handler, so false.
      if (!p1Host()) return Promise.resolve(false);
      return p1OpenExec("sevyn open can " + p1Quote(target))
        .then((reply) => !!(reply && reply.canOpen))
        .catch(() => false);
    },
    openURL: (url) => {
      const target = String(url);
      if (!p1Host()) {
        if (!/^https?:\/\//i.test(target))
          return Promise.reject(
            new Error("No SevynOS handler for URL scheme: " + target.split(":")[0]),
          );
        return Promise.reject(p1Unsupported("Linking.openURL"));
      }
      return p1OpenExec("sevyn open " + p1Quote(target)).then(() => undefined);
    },
    openSettings: () => {
      const h = p1Host();
      // Failure propagates (Wave D): the old code resolved even
      // when Settings never launched.
      if (h && typeof h.setStatus === "function")
        h.setStatus("settings.section", "privacy");
      return p1OpenExec("sevyn app launch settings").then(() => undefined);
    },
    addListener: () => {
      listenerCount++;
      if (listenerCount === 1) {
        drain()
          .catch(() => {})
          .then(() => {
            while (bufferedEvents.length) p1Emit("url", { url: bufferedEvents.shift() });
          });
        timer = setInterval(() => drain().catch(() => {}), 3000);
        if (timer && typeof timer.unref === "function") timer.unref();
      }
    },
    removeListeners: (count) => {
      const n = typeof count === "number" && count > 0 ? count : 1;
      listenerCount = Math.max(0, listenerCount - n);
      if (listenerCount === 0 && timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
    getConstants: () => ({}),
  });
}
let p1AppStateModule = null;
let systemCompleteModule = null;
function makeAppStateModule() {
  let listenerCount = 0;
  let timer = null;
  let tracked = null;
  let memorySeen = null;
  function poll() {
    const h = p1Host();
    const mem =
      h && typeof h.memoryWarningCount === "number"
        ? h.memoryWarningCount
        : h && h.memoryWarning === true
          ? 1
          : 0;
    if (memorySeen === null) memorySeen = mem;
    else if (mem !== memorySeen) {
      memorySeen = mem;
      p1Emit("memoryWarning", {});
    }
    const now = p1AppStateCurrent();
    if (tracked === null) {
      tracked = now;
      return;
    }
    if (now === tracked) return;
    const wasFocused = tracked === "active";
    tracked = now;
    p1Emit("appStateDidChange", { app_state: now });
    if ((now === "active") !== wasFocused)
      p1Emit("appStateFocusChange", now === "active");
  }
  return p1Special({
    getConstants: () => ({ initialAppState: p1AppStateCurrent() }),
    getCurrentAppState: (success) => {
      if (typeof success === "function") success({ app_state: p1AppStateCurrent() });
    },
    addListener: () => {
      listenerCount++;
      if (listenerCount === 1) {
        tracked = p1AppStateCurrent();
        timer = setInterval(poll, 250);
        if (timer && typeof timer.unref === "function") timer.unref();
      }
    },
    removeListeners: (count) => {
      const n = typeof count === "number" && count > 0 ? count : 1;
      listenerCount = Math.max(0, listenerCount - n);
      if (listenerCount === 0 && timer !== null) {
        clearInterval(timer);
        timer = null;
        tracked = null;
      }
    },
  });
}

// Eager-loud turbo specs (Tokrah build45 won't open, 2026-12-28):
// vendored setup-env -> setUpPerformance() getEnforcing()s
// NativePerformanceCxx BEFORE error handling installs, so a
// loud-unsupported classification there is a silent startup death
// for every Fabric bundle (build44 SourceCode, build45 this).
// FileReaderModule / ImageStoreManager / ImageEditingManager /
// SegmentFetcher are the same class (getEnforcing at import in
// vendored Blob/Image/segment code) — provided for real here so
// the next bundle does not whack-a-mole. No fake success: limits
// are named in rn-inventory.js (performance event/longtask/
// resource entries have no host source, segment fetch has no
// segment server and errors via its callback, crop is PNG-only).
const perfState = {
  origin: Date.now(),
  lastNow: 0,
  entries: [],
  observers: new Set(),
};
function perfNow() {
  const elapsed = Date.now() - perfState.origin;
  if (elapsed > perfState.lastNow) perfState.lastNow = elapsed;
  return perfState.lastNow;
}
function perfNotify(entry) {
  for (const observer of perfState.observers) {
    if (!observer.types.has(entry.entryType)) continue;
    if (observer.durationThreshold != null && entry.duration < observer.durationThreshold)
      continue;
    if (observer.queue.length >= 1000) {
      observer.dropped++;
      continue;
    }
    observer.queue.push(entry);
    if (!observer.scheduled) {
      observer.scheduled = true;
      setTimeout(() => {
        observer.scheduled = false;
        if (observer.queue.length > 0 && perfState.observers.has(observer)) {
          try {
            observer.callback();
          } catch (e) {
            setTimeout(() => {
              throw e;
            }, 0);
          }
        }
      }, 0);
    }
  }
}
function perfAddEntry(entry) {
  perfState.entries.push(entry);
  if (perfState.entries.length > 1000) perfState.entries.shift();
  perfNotify(entry);
}
let performanceModule = null;
function makePerformanceModule() {
  const sorted = (list) => list.slice().sort((a, b) => a.startTime - b.startTime);
  return p1Special({
    now: perfNow,
    timeOrigin: () => perfState.origin,
    reportMark: (name, startTime) =>
      perfAddEntry({
        name: String(name),
        entryType: 1,
        startTime: typeof startTime === "number" ? startTime : perfNow(),
        duration: 0,
      }),
    reportMeasure: (name, startTime, duration) =>
      perfAddEntry({
        name: String(name),
        entryType: 2,
        startTime: typeof startTime === "number" ? startTime : perfNow(),
        duration: typeof duration === "number" ? duration : 0,
      }),
    getMarkTime: (name) => {
      for (let i = perfState.entries.length - 1; i >= 0; i--) {
        const e = perfState.entries[i];
        if (e.entryType === 1 && e.name === String(name)) return e.startTime;
      }
      return null;
    },
    clearMarks: (name) => {
      perfState.entries = perfState.entries.filter(
        (e) => e.entryType !== 1 || (name != null && e.name !== String(name)),
      );
    },
    clearMeasures: (name) => {
      perfState.entries = perfState.entries.filter(
        (e) => e.entryType !== 2 || (name != null && e.name !== String(name)),
      );
    },
    getEntries: () => sorted(perfState.entries),
    getEntriesByName: (name, type) =>
      sorted(
        perfState.entries.filter(
          (e) => e.name === String(name) && (type == null || e.entryType === type),
        ),
      ),
    getEntriesByType: (type) =>
      sorted(perfState.entries.filter((e) => e.entryType === type)),
    getEventCounts: () => [],
    getSimpleMemoryInfo: () => ({}),
    getReactNativeStartupTiming: () => ({
      startTime: 0,
      initializeRuntimeStart: null,
      executeJavaScriptBundleEntryPointStart: 0,
      endTime: null,
    }),
    createObserver: (callback) => {
      const observer = {
        callback,
        types: new Set(),
        queue: [],
        dropped: 0,
        scheduled: false,
        durationThreshold: null,
      };
      perfState.observers.add(observer);
      return observer;
    },
    getDroppedEntriesCount: (observer) =>
      observer && typeof observer.dropped === "number" ? observer.dropped : 0,
    observe: (observer, options) => {
      if (!observer || !perfState.observers.has(observer)) return;
      const o = options || {};
      const types = Array.isArray(o.entryTypes)
        ? o.entryTypes
        : o.type != null
          ? [o.type]
          : [];
      for (const t of types) observer.types.add(t);
      observer.durationThreshold =
        typeof o.durationThreshold === "number" ? o.durationThreshold : null;
      if (o.buffered) {
        for (const e of sorted(perfState.entries)) {
          if (
            observer.types.has(e.entryType) &&
            (observer.durationThreshold == null ||
              e.duration >= observer.durationThreshold)
          )
            observer.queue.push(e);
        }
        if (observer.queue.length > 0 && !observer.scheduled) {
          observer.scheduled = true;
          setTimeout(() => {
            observer.scheduled = false;
            if (observer.queue.length > 0) observer.callback();
          }, 0);
        }
      }
    },
    disconnect: (observer) => {
      if (!observer) return;
      observer.types.clear();
      observer.queue = [];
      perfState.observers.delete(observer);
    },
    takeRecords: (observer, sort) => {
      if (!observer) return [];
      const records = observer.queue;
      observer.queue = [];
      return sort ? sorted(records) : records;
    },
    // Only mark/measure have a real source here; claiming
    // event/longtask/resource would fabricate entries.
    getSupportedPerformanceEntryTypes: () => [1, 2],
    clearEventCountsForTesting: () => {},
    getConstants: () => ({}),
  });
}

// Shared byte helpers for FileReader/ImageStore/ImageEditing.
function bytesToBase64(bytes) {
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
function base64ToBytesValue(text) {
  const clean = String(text).replace(/\s/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1)
    throw new Error("invalid base64 data");
  const bytes = [];
  let acc = 0;
  let accBits = 0;
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === "=") break;
    acc = (acc << 6) | p1B64.indexOf(clean[i]);
    accBits += 6;
    if (accBits >= 8) {
      accBits -= 8;
      bytes.push((acc >> accBits) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}
function utf8EncodeValue(text) {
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
  return Uint8Array.from(bytes);
}
function decodeBytesText(bytes, encoding) {
  const enc = String(encoding || "utf-8").toLowerCase();
  if (enc === "utf-16le" || enc === "utf-16" || enc === "ucs-2") {
    let out = "";
    for (let i = 0; i + 1 < bytes.length; i += 2)
      out += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8));
    return out.replace(/^\uFEFF/, "");
  }
  if (enc === "utf-16be") {
    let out = "";
    for (let i = 0; i + 1 < bytes.length; i += 2)
      out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    return out.replace(/^\uFEFF/, "");
  }
  if (enc === "iso-8859-1" || enc === "latin1" || enc === "ascii") {
    let out = "";
    for (const b of bytes) out += String.fromCharCode(b);
    return out;
  }
  if (enc !== "utf-8" && enc !== "utf8")
    throw p1Unsupported("FileReader encoding " + encoding);
  let out = "";
  for (let i = 0; i < bytes.length;) {
    const a = bytes[i];
    if (a < 0x80) {
      out += String.fromCharCode(a);
      i += 1;
    } else if ((a & 0xe0) === 0xc0 && i + 1 < bytes.length) {
      out += String.fromCharCode(((a & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
      i += 2;
    } else if ((a & 0xf0) === 0xe0 && i + 2 < bytes.length) {
      out += String.fromCharCode(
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
      out += String.fromCharCode(0xd800 + (c >> 10), 0xdc00 + (c & 0x3ff));
      i += 4;
    } else {
      out += "\uFFFD";
      i += 1;
    }
  }
  return out.replace(/^\uFEFF/, "");
}
function blobDataBytes(data) {
  // Vendored FileReader passes blob.data ({blobId,offset,size} for
  // native blobs); env SevynBlob carries _bytes; fetch Blobs answer
  // arrayBuffer(). Native blob store is absent on SevynOS
  // (BlobModule optional-null), so a bare blobId cannot be read —
  // reject loudly instead of returning empty text.
  if (data == null) return Promise.reject(new TypeError("FileReader: no data"));
  if (typeof data === "string") return Promise.resolve(utf8EncodeValue(data));
  if (ArrayBuffer.isView(data))
    return Promise.resolve(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice(),
    );
  if (data instanceof ArrayBuffer) return Promise.resolve(new Uint8Array(data).slice());
  if (data._bytes && ArrayBuffer.isView(data._bytes))
    return Promise.resolve(data._bytes.slice());
  if (data.blobId) {
    const bytes = require("./rn-core.js").blobBytes(data);
    if (bytes) return Promise.resolve(bytes);
    return Promise.reject(p1Unsupported("FileReader unknown blobId " + data.blobId));
  }
  if (data.data && data.data !== data) return blobDataBytes(data.data);
  if (typeof data.arrayBuffer === "function")
    return Promise.resolve(data.arrayBuffer()).then((buf) =>
      ArrayBuffer.isView(buf)
        ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice()
        : new Uint8Array(buf).slice(),
    );
  if (typeof data.text === "function")
    return Promise.resolve(data.text()).then(utf8EncodeValue);
  if (typeof data.base64 === "string")
    return Promise.resolve(base64ToBytesValue(data.base64));
  return Promise.reject(
    p1Unsupported("FileReader native blobId data (no native blob store on SevynOS)"),
  );
}
let fileReaderModule = null;
function makeFileReaderModule() {
  return p1Special({
    readAsDataURL: (data) =>
      blobDataBytes(data).then((bytes) => {
        const type =
          data && typeof data.type === "string" && data.type
            ? data.type
            : "application/octet-stream";
        return "data:" + type + ";base64," + bytesToBase64(bytes);
      }),
    readAsText: (data, encoding) =>
      blobDataBytes(data).then((bytes) => decodeBytesText(bytes, encoding)),
    getConstants: () => ({}),
  });
}

const imageStore = new Map();
let imageStoreCounter = 0;
let imageStoreModule = null;
function makeImageStoreModule() {
  return p1Special({
    getConstants: () => ({}),
    addImageFromBase64: (base64ImageData, successCallback, errorCallback) => {
      try {
        const bytes = base64ToBytesValue(base64ImageData);
        const uri = "sevyn-image-store://" + ++imageStoreCounter;
        imageStore.set(uri, bytesToBase64(bytes));
        if (typeof successCallback === "function") successCallback(uri);
      } catch (e) {
        if (typeof errorCallback === "function") errorCallback({ message: e.message });
      }
    },
    getBase64ForTag: (uri, successCallback, errorCallback) => {
      const key = String(uri);
      if (imageStore.has(key)) {
        if (typeof successCallback === "function") successCallback(imageStore.get(key));
        return;
      }
      const dataMatch = /^data:[^;,]*;base64,(.*)$/.exec(key);
      if (dataMatch) {
        if (typeof successCallback === "function") successCallback(dataMatch[1]);
        return;
      }
      if (typeof errorCallback === "function")
        errorCallback({ message: "No image stored for tag: " + key });
    },
    hasImageForTag: (uri, callback) => {
      if (typeof callback === "function")
        callback(imageStore.has(String(uri)) || /^data:/.test(String(uri)));
    },
    removeImageForTag: (uri) => {
      imageStore.delete(String(uri));
    },
  });
}

let imageEditingModule = null;
function makeImageEditingModule() {
  const resolveBytes = (uri) => {
    const key = String(uri);
    if (imageStore.has(key))
      return Promise.resolve(base64ToBytesValue(imageStore.get(key)));
    const dataMatch = /^data:[^;,]*;base64,(.*)$/.exec(key);
    if (dataMatch) return Promise.resolve(base64ToBytesValue(dataMatch[1]));
    if (/^https?:\/\//i.test(key) && typeof fetch === "function")
      return fetch(key)
        .then((r) => {
          if (!r.ok) throw new Error("fetch " + key + ": HTTP " + r.status);
          return r.arrayBuffer();
        })
        .then((buf) => new Uint8Array(buf));
    return Promise.reject(
      p1Unsupported("ImageEditingManager uri " + key.split(":")[0] + ":"),
    );
  };
  return p1Special({
    getConstants: () => ({}),
    cropImage: (uri, cropData, successCallback, errorCallback) => {
      const fail = (e) => {
        if (typeof errorCallback === "function")
          errorCallback(e && e.message ? e.message : String(e));
      };
      resolveBytes(uri)
        .then((bytes) => {
          // PNG codec lives in stub-skia (pure JS, both copies);
          // lazy require so registry load never pulls React.
          let codec;
          try {
            codec = require("./stub-skia.js").__test;
          } catch (e) {
            throw p1Unsupported("ImageEditingManager PNG codec");
          }
          const decoded = codec.decodePng(bytes);
          if (!decoded)
            throw p1Unsupported(
              "ImageEditingManager non-PNG or interlaced/16-bit PNG image",
            );
          const offset = (cropData && cropData.offset) || { x: 0, y: 0 };
          const size = (cropData && cropData.size) || {
            width: decoded.width,
            height: decoded.height,
          };
          const x0 = Math.max(0, Math.min(decoded.width - 1, Math.round(offset.x || 0)));
          const y0 = Math.max(0, Math.min(decoded.height - 1, Math.round(offset.y || 0)));
          const w = Math.max(
            1,
            Math.min(decoded.width - x0, Math.round(size.width || decoded.width)),
          );
          const h = Math.max(
            1,
            Math.min(decoded.height - y0, Math.round(size.height || decoded.height)),
          );
          const display = cropData && cropData.displaySize;
          const outW =
            display && display.width ? Math.max(1, Math.round(display.width)) : w;
          const outH =
            display && display.height ? Math.max(1, Math.round(display.height)) : h;
          const pixels = new Uint8Array(outW * outH * 4);
          for (let y = 0; y < outH; y++) {
            const sy = y0 + Math.min(h - 1, Math.floor((y * h) / outH));
            for (let x = 0; x < outW; x++) {
              const sx = x0 + Math.min(w - 1, Math.floor((x * w) / outW));
              const src = (sy * decoded.width + sx) * 4;
              const dst = (y * outW + x) * 4;
              pixels.set(decoded.pixels.subarray(src, src + 4), dst);
            }
          }
          const png = codec.pngEncode(pixels, outW, outH);
          const outUri = "sevyn-image-store://" + ++imageStoreCounter;
          imageStore.set(outUri, bytesToBase64(png));
          if (typeof successCallback === "function") successCallback(outUri);
        })
        .catch(fail);
    },
  });
}

let segmentFetcherModule = null;
function makeSegmentFetcherModule() {
  // No segment server / split-bundle segments on SevynOS: the spec
  // contract is callback(error), so importing must not throw and
  // fetching must not fake success.
  const fail = (segmentId, callback) => {
    if (typeof callback === "function")
      callback(p1Unsupported("SegmentFetcher segment " + segmentId), null);
  };
  return p1Special({
    fetchSegment: (segmentId, options, callback) => fail(segmentId, callback),
    getSegment: (segmentId, options, callback) => fail(segmentId, callback),
    getConstants: () => ({}),
  });
}

function specialModule(name) {
  // RN core Track 3 specs: DeviceInfo/NativeDeviceInfo,
  // PlatformConstants, Networking, UIManager, idle/microtask/
  // feature-flags — real modules from rn-core.js (host constants,
  // env XHR transport), replacing the loud unknown-module proxy.
  if (
    name === "DeviceInfo" ||
    name === "NativeDeviceInfo" ||
    name === "PlatformConstants" ||
    name === "Networking" ||
    name === "UIManager" ||
    name === "NativeIdleCallbacksCxx" ||
    name === "NativeMicrotasksCxx" ||
    name === "NativeReactNativeFeatureFlagsCxx"
  ) {
    const core = require("./rn-core.js");
    let mod = null;
    if (name === "DeviceInfo" || name === "NativeDeviceInfo") {
      mod = {
        getConstants: () => ({
          Dimensions: core.hostDimensions(),
          isIPhoneX_deprecated: false,
          isEdgeToEdge: false,
        }),
      };
    } else if (name === "PlatformConstants") {
      mod = { getConstants: () => core.hostPlatformConstants() };
    } else if (name === "Networking") {
      mod = core.networkingTurboModule();
    } else if (name === "UIManager") {
      const hostMod = hostModule(name) || core.hostTurboModule(name);
      mod =
        hostMod && typeof hostMod.measure === "function"
          ? hostMod
          : core.createUIManager({});
    } else if (name === "NativeIdleCallbacksCxx") {
      mod = core.idleCallbacksModule();
    } else if (name === "NativeMicrotasksCxx") {
      mod = core.microtasksModule();
    } else if (name === "NativeReactNativeFeatureFlagsCxx") {
      mod = core.featureFlagsModule(hostModule(name) || core.hostTurboModule(name));
    }
    if (mod) {
      Object.defineProperty(mod, "exportedMethods", { value: {}, enumerable: false });
      Object.defineProperty(mod, "modulesConstants", { value: {}, enumerable: false });
      return mod;
    }
  }
  // RN P3 native specs (rn-p3.js): Vibration, ToastAndroid,
  // AccessibilityInfo, AccessibilityManager, I18nManager,
  // DeviceEventManager, PermissionsAndroid — real SevynOS
  // mappings, replacing the loud unknown-module proxy / null
  // optional fallback these specs had. PermissionsAndroid maps
  // Android names to manifest grants (camera/microphone/location/
  // notifications/photos/bluetooth/calendar/contacts); unmapped
  // permissions are denied, never faked.
  if (name === "SourceCode") {
    // Vendored resolveAssetSource getEnforcing()s this at load
    // (via Image import); loud-unsupported here killed every
    // Fabric bundle importing Image (Tokrah build44 won't open).
    // Truthful non-http bundle URL: no dev server on SevynOS, so
    // resolveAssetSource falls through to AssetRegistry.
    const sevyn = typeof Sevyn !== "undefined" ? Sevyn : null;
    const scriptURL =
      (sevyn && (sevyn.scriptURL || sevyn.bundleURL || sevyn.bundlePath)) ||
      "sevyn://bundle/app.hbc";
    return p1Special({ getConstants: () => ({ scriptURL: String(scriptURL) }) });
  }
  if (name === "ExceptionsManager") {
    // Real reporting sink: fatals must surface, never double-fault
    // inside the error handler (build44 silent death).
    const report = (kind, message, stack, id) => {
      const frames = Array.isArray(stack)
        ? stack
            .map(
              (f) =>
                "    at " +
                (f.methodName || "?") +
                " (" +
                (f.file || "?") +
                ":" +
                (f.lineNumber || 0) +
                ":" +
                (f.column || 0) +
                ")",
            )
            .join("\n")
        : "";
      const line =
        "[ExceptionsManager:" +
        kind +
        " #" +
        id +
        "] " +
        message +
        (frames ? "\n" + frames : "");
      const sevyn = typeof Sevyn !== "undefined" ? Sevyn : null;
      if (sevyn && typeof sevyn.log === "function") sevyn.log(line);
      else if (typeof console !== "undefined") console.error(line);
    };
    return p1Special({
      reportFatalException: (m, s, id) => report("fatal", m, s, id),
      reportSoftException: (m, s, id) => report("soft", m, s, id),
      reportException: (d) =>
        report(
          d && d.isFatal ? "fatal" : "soft",
          (d && d.message) || "unknown",
          d && d.stack,
          d && d.id,
        ),
      dismissRedbox: () => {},
      getConstants: () => ({}),
    });
  }
  if (name === "NativePerformanceCxx") {
    if (!performanceModule) performanceModule = makePerformanceModule();
    return performanceModule;
  }
  if (name === "BlobModule") {
    return p1Special(require("./rn-core.js").blobModule());
  }
  if (name === "FileReaderModule") {
    if (!fileReaderModule) fileReaderModule = makeFileReaderModule();
    return fileReaderModule;
  }
  if (name === "ImageStoreManager") {
    if (!imageStoreModule) imageStoreModule = makeImageStoreModule();
    return imageStoreModule;
  }
  if (name === "ImageEditingManager") {
    if (!imageEditingModule) imageEditingModule = makeImageEditingModule();
    return imageEditingModule;
  }
  if (name === "SegmentFetcher") {
    if (!segmentFetcherModule) segmentFetcherModule = makeSegmentFetcherModule();
    return segmentFetcherModule;
  }
  const p3 = require("./rn-p3.js").specialTurboModule(name);
  if (p3) {
    // Singleton p3 modules (DeviceEventManager, StatusBarManager)
    // return the same object on every get(); define once.
    if (!Object.prototype.hasOwnProperty.call(p3, "exportedMethods"))
      Object.defineProperty(p3, "exportedMethods", {
        value: {},
        enumerable: false,
        configurable: true,
      });
    if (!Object.prototype.hasOwnProperty.call(p3, "modulesConstants"))
      Object.defineProperty(p3, "modulesConstants", {
        value: {},
        enumerable: false,
        configurable: true,
      });
    return p3;
  }
  if (name === "Appearance") {
    // Appearance (header-dark fix): the vendored real Appearance
    // reads NativeAppearance.getColorScheme(); the generic Proxy
    // answered undefined, so Tokrah's header (anything !== "light"
    // is dark) painted black over the light feed. Real module from
    // the shared appearance state: light by default, app override
    // honoured, "auto" resets. See shim/appearance.js.
    return require("./appearance.js").nativeAppearanceModule();
  }
  if (name === "KeyboardObserver") {
    if (!keyboardObserverModule) keyboardObserverModule = makeKeyboardObserverModule();
    return keyboardObserverModule;
  }
  if (name === "AppState") {
    if (!p1AppStateModule) p1AppStateModule = makeAppStateModule();
    return p1AppStateModule;
  }
  if (name === "AlertManager") {
    if (!p1AlertModule) p1AlertModule = makeAlertManagerModule();
    return p1AlertModule;
  }
  if (name === "ActionSheetManager") {
    if (!p1ActionSheetModule) p1ActionSheetModule = makeActionSheetManagerModule();
    return p1ActionSheetModule;
  }
  if (name === "ShareModule") {
    if (!p1ShareModule) p1ShareModule = makeShareModule();
    return p1ShareModule;
  }
  if (
    name === "DevMenu" ||
    name === "DevSettings" ||
    name === "SettingsManager" ||
    name === "PushNotificationManager"
  ) {
    if (!systemCompleteModule) {
      systemCompleteModule = require("./rn-complete.js").createRnComplete({
        presentDialog: (kind, payload) => p1PresentDialog(kind, payload),
      });
    }
    const c = systemCompleteModule;
    if (name === "DevMenu")
      return p1Special({
        show: () => c.DevMenu.show(),
        addListener: () => ({ remove() {} }),
        removeListeners: () => {},
        getConstants: () => ({}),
      });
    if (name === "DevSettings")
      return p1Special({
        addMenuItem: (title) =>
          c.DevSettings.addMenuItem(title, () => {
            p1Emit("didPressMenuItem", { title });
          }),
        reload: () => c.DevSettings.reload(),
        reloadWithReason: () => c.DevSettings.reload(),
        onFastRefresh: () => c.DevSettings.onFastRefresh(),
        setProfilingEnabled: (enabled) => c.DevSettings.setProfilingEnabled(enabled),
        toggleElementInspector: () => c.DevSettings.toggleElementInspector(),
        setIsShakeToShowDevMenuEnabled: (enabled) =>
          c.DevSettings.setIsShakeToShowDevMenuEnabled(enabled),
        addListener: () => ({ remove() {} }),
        removeListeners: () => {},
        getConstants: () => ({}),
      });
    if (name === "SettingsManager") {
      // Track 2: shared defaults database (rn-complete module
      // store) — set/delete persist to rn-settings.json and emit
      // settingsUpdated; deleteValues really deletes the keys.
      let listenerCount = 0;
      return p1Special({
        getConstants: () => ({ settings: c.Settings._dump() }),
        setValues: (values) => c.Settings.set(values || {}),
        deleteValues: (keys) => c.Settings.delete(keys || []),
        addListener: () => {
          listenerCount++;
          return {
            remove() {
              listenerCount = Math.max(0, listenerCount - 1);
            },
          };
        },
        removeListeners: (count) => {
          const n = typeof count === "number" && count > 0 ? count : 1;
          listenerCount = Math.max(0, listenerCount - n);
        },
      });
    }
    return p1Special({
      presentLocalNotification: (d) => c.PushNotificationIOS.presentLocalNotification(d),
      scheduleLocalNotification: (d) =>
        c.PushNotificationIOS.scheduleLocalNotification(d),
      cancelAllLocalNotifications: () =>
        c.PushNotificationIOS.cancelAllLocalNotifications(),
      cancelLocalNotifications: (u) => c.PushNotificationIOS.cancelLocalNotifications(u),
      getScheduledLocalNotifications: (cb) =>
        c.PushNotificationIOS.getScheduledLocalNotifications(cb),
      requestPermissions: () => c.PushNotificationIOS.requestPermissions(),
      checkPermissions: (cb) => c.PushNotificationIOS.checkPermissions(cb),
      abandonPermissions: () => c.PushNotificationIOS.abandonPermissions(),
      registerForRemoteNotifications: () =>
        c.PushNotificationIOS.registerForRemoteNotifications(),
      getInitialNotification: () => c.PushNotificationIOS.getInitialNotification(),
      setApplicationIconBadgeNumber: (n) =>
        c.PushNotificationIOS.setApplicationIconBadgeNumber(n),
      getApplicationIconBadgeNumber: (cb) =>
        c.PushNotificationIOS.getApplicationIconBadgeNumber(cb),
      addListener: () => ({ remove() {} }),
      removeListeners: () => {},
      getConstants: () => ({}),
    });
  }
  if (name === "LinkingManager") {
    if (!p1LinkingModule) p1LinkingModule = makeLinkingManagerModule();
    return p1LinkingModule;
  }
  return null;
}

const { unsupportedError } = require("./unsupported.js");
const { TURBO_SPECS } = require("./rn-inventory.js");

// P0 inventory gate at runtime: a turbo module nobody classified in
// rn-inventory.js must not silently resolve to a proxy. get() follows
// real RN semantics (null when absent); getEnforcing() throws, naming
// the module and the registry to update. Classified partial/loud
// modules keep the unknown-module proxy: property access is safe for
// load-time enumeration, method calls reject loudly (money/auth throw).
function classified(name) {
  return Object.prototype.hasOwnProperty.call(TURBO_SPECS, name);
}

module.exports = {
  // Wave D throw semantics (vendored TurboModuleRegistry): get()
  // is the optional lookup — null when absent, classified or not,
  // so feature detection and vendor null fallbacks work (a proxy
  // here flipped `isAvailable` checks true). getEnforcing()
  // throws when absent, naming the inventory classification and
  // limits. Eager getEnforcing specs are all provided for real
  // above (the Tokrah build44/45 lesson), so the throw only
  // reaches modules vendored code does not touch at load.
  // KeyboardObserver is provided for real: the vendored Keyboard
  // assumes it exists on 'ios' (our Metro platform).
  get: (name) => hostModule(name) || specialModule(name) || null,
  getEnforcing: (name) => {
    const mod = hostModule(name) || specialModule(name);
    if (mod) return mod;
    if (classified(name)) {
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
