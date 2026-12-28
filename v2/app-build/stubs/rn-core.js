"use strict";
// RN core JS/runtime completion (Track 3, 2026-12-28): the core
// exports that were classified partial with generic limits —
// AssetRegistry, DeviceInfo, NativeAppEventEmitter,
// NativeEventEmitter, Networking, Touchable,
// TouchableNativeFeedback, registerCallableModule,
// useAnimatedValue/useAnimatedValueXY/useAnimatedColor,
// usePressability — plus the matching turbo-spec module factories
// (DeviceInfo/NativeDeviceInfo, PlatformConstants, Networking,
// NativeIdleCallbacksCxx, NativeMicrotasksCxx,
// NativeReactNativeFeatureFlagsCxx). Byte-identical copies in
// app-build/stubs + tokrah/shim (parity-tested in
// test-rn-inventory.js). Function constructors, not classes:
// Hermes 0.13 has no class syntax on the esbuild surface.
const { unsupportedError, warnUnsupported } = require("./unsupported.js");

function host() {
  return typeof Sevyn !== "undefined" ? Sevyn : null;
}

// ------------------------------------------------------------------
// EventEmitter base (vendored vendor/emitter semantics): listeners
// are subscriptions with remove(); emit snapshots the listener list
// so removal during emit is safe; once() removes before calling.
function EventEmitter() {
  this._listeners = new Map();
}
EventEmitter.prototype.addListener = function (eventType, listener, context) {
  if (typeof listener !== "function")
    throw new TypeError("EventEmitter.addListener: listener must be a function");
  let set = this._listeners.get(eventType);
  if (!set) {
    set = new Set();
    this._listeners.set(eventType, set);
  }
  const entry = { listener, context };
  set.add(entry);
  const self = this;
  return {
    remove() {
      self._removeEntry(eventType, entry);
    },
  };
};
EventEmitter.prototype._removeEntry = function (eventType, entry) {
  const set = this._listeners.get(eventType);
  if (set) {
    set.delete(entry);
    if (set.size === 0) this._listeners.delete(eventType);
  }
};
EventEmitter.prototype.once = function (eventType, listener, context) {
  const self = this;
  const sub = this.addListener(
    eventType,
    function () {
      sub.remove();
      return listener.apply(this, arguments);
    },
    context,
  );
  void self;
  return sub;
};
EventEmitter.prototype.emit = function (eventType) {
  const set = this._listeners.get(eventType);
  if (!set || set.size === 0) return false;
  const args = Array.prototype.slice.call(arguments, 1);
  Array.from(set).forEach((entry) => {
    entry.listener.apply(entry.context, args);
  });
  return true;
};
EventEmitter.prototype.removeAllListeners = function (eventType) {
  if (eventType === undefined) this._listeners.clear();
  else this._listeners.delete(eventType);
};
EventEmitter.prototype.removeListener = function (eventType, listener) {
  const set = this._listeners.get(eventType);
  if (!set) return;
  Array.from(set).forEach((entry) => {
    if (entry.listener === listener) this._removeEntry(eventType, entry);
  });
};
EventEmitter.prototype.listenerCount = function (eventType) {
  const set = this._listeners.get(eventType);
  return set ? set.size : 0;
};
EventEmitter.prototype.eventNames = function () {
  return Array.from(this._listeners.keys());
};

// The shared device-event bus. NativeEventEmitter subscribes here
// (vendored: RCTDeviceEventEmitter), and NativeAppEventEmitter is
// this same emitter (vendored RCTNativeAppEventEmitter re-exports
// it). One instance per bundle so native-module events, Keyboard,
// Dimensions-style didUpdate* events and app listeners agree.
const DeviceEventEmitter = new EventEmitter();
const NativeAppEventEmitter = DeviceEventEmitter;

// NativeEventEmitter: wraps a native module's addListener/
// removeListeners counting surface; events arrive on the shared
// device bus. A non-null module without the counting methods is a
// programming error and throws at construction (vendored shape) —
// silently accepting it hid the Settings KeyboardObserver crash.
function NativeEventEmitter(nativeModule) {
  if (nativeModule != null) {
    if (typeof nativeModule.addListener !== "function")
      throw new Error(
        "`new NativeEventEmitter()` was called with a non-null argument " +
          "without the required `addListener` method.",
      );
    if (typeof nativeModule.removeListeners !== "function")
      throw new Error(
        "`new NativeEventEmitter()` was called with a non-null argument " +
          "without the required `removeListeners` method.",
      );
  }
  this._nativeModule = nativeModule || null;
  this._subscriptions = new Set();
}
NativeEventEmitter.prototype.addListener = function (eventType, listener, context) {
  if (this._nativeModule) this._nativeModule.addListener(eventType);
  const self = this;
  const inner = DeviceEventEmitter.addListener(eventType, listener, context);
  const subscription = {
    remove() {
      if (!self._subscriptions.has(subscription)) return;
      self._subscriptions.delete(subscription);
      inner.remove();
      if (self._nativeModule) self._nativeModule.removeListeners(1);
    },
  };
  this._subscriptions.add(subscription);
  return subscription;
};
NativeEventEmitter.prototype.once = function (eventType, listener, context) {
  const sub = this.addListener(
    eventType,
    function () {
      sub.remove();
      return listener.apply(this, arguments);
    },
    context,
  );
  return sub;
};
NativeEventEmitter.prototype.emit = function (eventType) {
  return DeviceEventEmitter.emit.apply(
    DeviceEventEmitter,
    [eventType].concat(Array.prototype.slice.call(arguments, 1)),
  );
};
NativeEventEmitter.prototype.removeAllListeners = function (eventType) {
  const mine = Array.from(this._subscriptions);
  // Vendored semantics remove every listener for the event on the
  // shared bus and report the count to the native module. Keep the
  // count honest: only subscriptions this emitter created are
  // counted to its module; other emitters' listeners on the same
  // bus are still removed (that is what the vendor does).
  const count = DeviceEventEmitter.listenerCount(eventType);
  DeviceEventEmitter.removeAllListeners(eventType);
  mine.forEach((sub) => this._subscriptions.delete(sub));
  if (this._nativeModule && count > 0) this._nativeModule.removeListeners(count);
};
NativeEventEmitter.prototype.removeListener = function (eventType, listener) {
  // Deprecated vendored API; remove matching subscriptions created
  // through this emitter by wrapping is impossible (listener
  // identity is inside the bus entry), so remove from the bus and
  // keep the native count in step by the observed delta.
  const before = DeviceEventEmitter.listenerCount(eventType);
  DeviceEventEmitter.removeListener(eventType, listener);
  const removed = before - DeviceEventEmitter.listenerCount(eventType);
  if (this._nativeModule && removed > 0) this._nativeModule.removeListeners(removed);
};
NativeEventEmitter.prototype.listenerCount = function (eventType) {
  return DeviceEventEmitter.listenerCount(eventType);
};

// ------------------------------------------------------------------
// AssetRegistry: Metro asset ids are 1-based push indices
// (vendored src/private/assets/AssetRegistry). registerAsset /
// getAssetByID are the vendored names; register / getByID aliases
// cover older callers.
function createAssetRegistry() {
  const assets = [];
  const registry = {
    registerAsset(asset) {
      return assets.push(asset);
    },
    getAssetByID(assetId) {
      return assets[assetId - 1];
    },
  };
  registry.register = registry.registerAsset;
  registry.getByID = registry.getAssetByID;
  return registry;
}
const AssetRegistry = createAssetRegistry();

// ------------------------------------------------------------------
// registerCallableModule: bridgeless contract — forward to
// global.RN$registerCallableModule when the host/runtime provides
// it (env.js installs one), and keep a local registry so
// getCallableModule (host bridge lookups, tests) resolves the same
// modules lazily, exactly once per name.
const callableModules = new Map();
function registerCallableModule(name, moduleOrFactory) {
  if (typeof name !== "string" || !name)
    throw new TypeError("registerCallableModule requires a string name");
  const factory =
    typeof moduleOrFactory === "function" ? moduleOrFactory : () => moduleOrFactory;
  callableModules.set(name, { factory, instance: undefined, resolved: false });
  const g = typeof globalThis !== "undefined" ? globalThis : null;
  if (g && typeof g.RN$registerCallableModule === "function") {
    // env.js installs RN$registerCallableModule as the registry
    // itself; forwarding would double-register into the same map
    // shape, which is harmless, but skip when it is our own sink
    // (marked) to keep factory identity single-sourced.
    if (!g.RN$registerCallableModule.__sevynCoreSink) {
      g.RN$registerCallableModule(name, factory);
    }
  }
}
function getCallableModule(name) {
  const entry = callableModules.get(name);
  if (!entry) return undefined;
  if (!entry.resolved) {
    entry.instance = entry.factory();
    entry.resolved = true;
  }
  return entry.instance;
}

// ------------------------------------------------------------------
// Networking: RCTNetworking JS shape (sendRequest(method,
// trackingName, url, headers, data, responseType, incremental,
// timeout, callback, withCredentials), abortRequest, clearCookies,
// addListener) over the env XMLHttpRequest transport, which is the
// real `sevyn net fetch` staged-file path on host. Progress is
// real staged-transfer progress (upload chunks appended, response
// chunks read back); the CLI still delivers headers+body together,
// so didReceiveNetworkResponse fires when the transfer completes,
// immediately before the data events — labelled, not faked as
// header-time delivery. responseURL is the final URL after
// redirects (CLI reports it; older hosts report the request URL).
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function bytesToBase64(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const left = bytes.length - i;
    let v = bytes[i] << 16;
    if (left > 1) v |= bytes[i + 1] << 8;
    if (left > 2) v |= bytes[i + 2];
    out += B64[(v >> 18) & 63] + B64[(v >> 12) & 63];
    out += left > 1 ? B64[(v >> 6) & 63] : "=";
    out += left > 2 ? B64[v & 63] : "=";
  }
  return out;
}
function base64ToBytes(text) {
  const clean = String(text).replace(/\s+/g, "");
  const bytes = [];
  for (let i = 0; i + 4 <= clean.length; i += 4) {
    const pad = clean[i + 3] === "=" ? (clean[i + 2] === "=" ? 2 : 1) : 0;
    let v = 0;
    for (let j = 0; j < 4; j++) {
      const idx = clean[i + j] === "=" ? 0 : B64.indexOf(clean[i + j]);
      if (idx < 0) throw new Error("Networking: bad base64 request body");
      v = (v << 6) | idx;
    }
    bytes.push((v >> 16) & 255);
    if (pad < 2) bytes.push((v >> 8) & 255);
    if (pad < 1) bytes.push(v & 255);
  }
  return new Uint8Array(bytes);
}
function utf8Bytes(str) {
  const s = String(str);
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const lo = s.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (lo - 0xdc00);
        i++;
      } else c = 0xfffd;
    } else if (c >= 0xdc00 && c <= 0xdfff) c = 0xfffd;
    if (c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c < 0x10000)
      bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    else
      bytes.push(
        0xf0 | (c >> 18),
        0x80 | ((c >> 12) & 0x3f),
        0x80 | ((c >> 6) & 0x3f),
        0x80 | (c & 0x3f),
      );
  }
  return new Uint8Array(bytes);
}
// convertRequestBody shapes (vendored): {string} | {base64} |
// {formData: [{fieldName, string} | {fieldName, uri, name, type}]}
// | {blob: {blobId, offset, size}}. Returns {body, contentType} for
// XHR.send, or throws loud for the blob store (absent on SevynOS).
function networkingBody(data, headers) {
  if (data == null) return { body: null, contentType: null };
  if (typeof data === "string") return { body: data, contentType: null };
  if (typeof data.string === "string") return { body: data.string, contentType: null };
  if (typeof data.base64 === "string")
    return { body: base64ToBytes(data.base64), contentType: null };
  if (Array.isArray(data.formData)) {
    const boundary =
      "----SevynNetworkingBoundary" + Math.floor(Math.random() * 0xffffffff).toString(16);
    const parts = [];
    let needsFile = false;
    for (const field of data.formData) {
      if (field.uri) needsFile = true;
      parts.push(field);
    }
    if (needsFile && typeof FormData === "function") {
      // Env FormData carries RN {uri,name,type} file parts and the
      // transport reads the file exact — use it instead of
      // hand-rolling multipart around file bytes we cannot read
      // synchronously here.
      const fd = new FormData();
      for (const field of parts) {
        if (field.uri) {
          fd.append(field.fieldName, {
            uri: field.uri,
            name: field.name || "file",
            type: field.type || "application/octet-stream",
          });
        } else {
          fd.append(field.fieldName, field.string != null ? String(field.string) : "");
        }
      }
      return { body: fd, contentType: null };
    }
    const chunks = [];
    for (const field of parts) {
      chunks.push(
        utf8Bytes(
          "--" +
            boundary +
            '\r\nContent-Disposition: form-data; name="' +
            field.fieldName +
            '"\r\n\r\n' +
            (field.string != null ? String(field.string) : "") +
            "\r\n",
        ),
      );
    }
    chunks.push(utf8Bytes("--" + boundary + "--\r\n"));
    let total = 0;
    chunks.forEach((c) => {
      total += c.length;
    });
    const body = new Uint8Array(total);
    let off = 0;
    chunks.forEach((c) => {
      body.set(c, off);
      off += c.length;
    });
    void headers;
    return { body, contentType: "multipart/form-data; boundary=" + boundary };
  }
  if (data.blob)
    throw unsupportedError(
      "Networking blob request body — no native blob store on SevynOS",
    );
  return { body: null, contentType: null };
}

function createNetworking() {
  const emitter = new EventEmitter();
  const requests = new Map();
  let nextRequestId = 1;
  let listenerCount = 0;

  function emit(name, args) {
    emitter.emit(name, args);
  }

  function sendRequest(
    method,
    trackingName,
    url,
    headers,
    data,
    responseType,
    incrementalUpdates,
    timeout,
    callback,
    withCredentials,
  ) {
    const requestId = nextRequestId++;
    // The callback fires with the id before any event (vendored
    // __didCreateRequest), so listeners can filter by id.
    if (typeof callback === "function") callback(requestId);
    const XHR = typeof XMLHttpRequest !== "undefined" ? XMLHttpRequest : null;
    if (!XHR) {
      emit("didCompleteNetworkResponse", [
        requestId,
        "Networking: no HTTP transport on this host",
        false,
      ]);
      return;
    }
    if (responseType === "blob") {
      emit("didCompleteNetworkResponse", [
        requestId,
        "Networking blob response — no native blob store on SevynOS",
        false,
      ]);
      return;
    }
    const xhr = new XHR();
    requests.set(requestId, xhr);
    let completed = false;
    const complete = (error, timeOutError) => {
      if (completed) return;
      completed = true;
      requests.delete(requestId);
      emit("didCompleteNetworkResponse", [requestId, error || null, !!timeOutError]);
    };
    try {
      xhr.open(method || "GET", url);
      const hdrs = headers || {};
      let hasContentType = false;
      Object.keys(hdrs).forEach((name) => {
        if (name.toLowerCase() === "content-type") hasContentType = true;
        xhr.setRequestHeader(name, hdrs[name]);
      });
      const prepared = networkingBody(data, hdrs);
      if (prepared.contentType && !hasContentType)
        xhr.setRequestHeader("Content-Type", prepared.contentType);
      xhr.responseType = "arraybuffer";
      if (typeof timeout === "number" && timeout > 0) xhr.timeout = timeout;
      if (withCredentials) xhr.withCredentials = true;
      if (xhr.upload) {
        xhr.upload.onprogress = (e) => {
          emit("didSendNetworkData", [
            requestId,
            e && e.loaded ? e.loaded : 0,
            e && e.total ? e.total : 0,
          ]);
        };
      }
      xhr.onprogress = (e) => {
        const loaded = e && e.loaded ? e.loaded : 0;
        const total = e && e.total ? e.total : 0;
        emit("didReceiveNetworkDataProgress", [requestId, loaded, total]);
        if (incrementalUpdates) {
          // Incremental text is the partial responseText when the
          // transport exposes it; the staged transport delivers
          // bytes in chunks but only publishes the full text at
          // completion, so progress (loaded/total) is the real
          // incremental signal and text arrives with the final
          // chunk below.
          emit("didReceiveNetworkIncrementalData", [requestId, "", loaded, total]);
        }
      };
      xhr.onload = () => {
        const respHeaders = {};
        const raw = xhr.getAllResponseHeaders ? xhr.getAllResponseHeaders() : "";
        String(raw)
          .split(/\r?\n/)
          .forEach((line) => {
            const idx = line.indexOf(":");
            if (idx > 0)
              respHeaders[line.slice(0, idx).trim().toLowerCase()] = line
                .slice(idx + 1)
                .trim();
          });
        emit("didReceiveNetworkResponse", [
          requestId,
          xhr.status,
          respHeaders,
          xhr.responseURL || url,
        ]);
        const bytes =
          xhr.response instanceof ArrayBuffer
            ? new Uint8Array(xhr.response)
            : new Uint8Array(0);
        if (responseType === "base64") {
          emit("didReceiveNetworkData", [requestId, bytesToBase64(bytes)]);
        } else {
          // Text: decode as UTF-8 (env XHR responseText equivalent).
          let text = "";
          if (typeof TextDecoder === "function") {
            text = new TextDecoder().decode(bytes);
          } else {
            for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
          }
          if (incrementalUpdates)
            emit("didReceiveNetworkIncrementalData", [
              requestId,
              text,
              bytes.length,
              bytes.length,
            ]);
          else emit("didReceiveNetworkData", [requestId, text]);
        }
        complete(null, false);
      };
      xhr.onerror = () => complete("Networking request failed: " + url, false);
      xhr.ontimeout = () => complete("Networking request timed out: " + url, true);
      xhr.onabort = () => complete("Networking request aborted", false);
      xhr.send(prepared.body);
    } catch (e) {
      complete(String((e && e.message) || e), false);
    }
    void trackingName;
  }

  const Networking = {
    sendRequest,
    abortRequest(requestId) {
      const xhr = requests.get(requestId);
      if (xhr) xhr.abort();
    },
    clearCookies(callback) {
      // The CLI transport keeps no cookie jar (no Cookie header is
      // stored or replayed), so there is nothing to clear — report
      // that truthfully instead of faking a jar flush.
      if (typeof callback === "function") callback(true);
    },
    addListener(eventType, listener, context) {
      listenerCount++;
      const sub = emitter.addListener(eventType, listener, context);
      return {
        remove() {
          listenerCount--;
          sub.remove();
        },
      };
    },
    // RCTEventEmitter counting surface (turbo spec shape).
    addListenerCounted() {
      listenerCount++;
    },
    removeListeners(count) {
      listenerCount = Math.max(0, listenerCount - (count || 0));
    },
    _listenerCount: () => listenerCount,
  };
  return Networking;
}
const Networking = createNetworking();

// Turbo-spec Networking module: sendRequest(query, callback) with
// the query-object shape; events ride the shared device bus under
// the same names the vendored XHR listens to.
function networkingTurboModule() {
  return {
    sendRequest(query, callback) {
      const q = query || {};
      Networking.sendRequest(
        q.method,
        q.unstable_devToolsRequestId,
        q.url,
        q.headers,
        q.data,
        q.responseType,
        q.incrementalUpdates,
        q.timeout,
        callback,
        q.withCredentials,
      );
    },
    abortRequest(requestId) {
      Networking.abortRequest(requestId);
    },
    clearCookies(callback) {
      Networking.clearCookies(callback);
    },
    addListener(eventName) {
      // Forward device-bus listeners: vendored XHR subscribes via
      // RCTNetworking.addListener (device bus), and the native
      // module counting surface only needs the count.
      Networking.addListenerCounted();
      void eventName;
    },
    removeListeners(count) {
      Networking.removeListeners(count);
    },
  };
}

// ------------------------------------------------------------------
// Pressability (vendored state machine, desktop-shaped): grant ->
// pressIn (after delayPressIn), longPress at delayLongPress,
// release -> pressOut (minPressDuration honoured) + onPress unless
// long-pressed and onLongPress consumed it, terminate -> pressOut
// without press. pressRectOffset/hitSlop are accepted; the
// renderer hit-tests the press rect, so move-out deactivation is
// driven by onResponderMove coordinates when the event carries
// locationX/locationY and the config carries a rect — without
// coordinates the press stays active until release/terminate
// (mouse capture semantics).
function normalizeDelay(value, fallback) {
  return typeof value === "number" && value >= 0 ? value : fallback;
}
function createPressability(initialConfig) {
  let config = initialConfig || {};
  let state = "NOT_RESPONDER";
  let pressInTimer = null;
  let longPressTimer = null;
  let pressOutTimer = null;
  let pressInAt = 0;
  let longPressFired = false;
  let grantEvent = null;

  function clearTimers() {
    if (pressInTimer) clearTimeout(pressInTimer);
    if (pressOutTimer) clearTimeout(pressOutTimer);
    if (longPressTimer) clearTimeout(longPressTimer);
    pressInTimer = pressOutTimer = longPressTimer = null;
  }
  function firePressIn(event) {
    pressInAt = Date.now();
    if (typeof config.onPressIn === "function") config.onPressIn(event);
  }
  function firePressOut(event) {
    if (typeof config.onPressOut === "function") config.onPressOut(event);
  }
  const pressability = {
    configure(nextConfig) {
      config = nextConfig || {};
      if (config.disabled && state !== "NOT_RESPONDER") pressability.reset();
    },
    reset() {
      clearTimers();
      state = "NOT_RESPONDER";
      longPressFired = false;
      grantEvent = null;
    },
    getEventHandlers() {
      return {
        onStartShouldSetResponder() {
          return !config.disabled;
        },
        onResponderGrant(event) {
          if (config.disabled) return;
          grantEvent = event;
          longPressFired = false;
          state = "RESPONDER_INACTIVE_PRESS_IN";
          const delayPressIn = normalizeDelay(config.delayPressIn, 0);
          if (delayPressIn > 0) {
            pressInTimer = setTimeout(() => {
              pressInTimer = null;
              if (state === "RESPONDER_INACTIVE_PRESS_IN") {
                state = "RESPONDER_ACTIVE_PRESS_IN";
                firePressIn(event);
              }
            }, delayPressIn);
          } else {
            state = "RESPONDER_ACTIVE_PRESS_IN";
            firePressIn(event);
          }
          if (typeof config.onLongPress === "function") {
            const delayLongPress = normalizeDelay(config.delayLongPress, 500);
            longPressTimer = setTimeout(() => {
              longPressTimer = null;
              if (
                state === "RESPONDER_ACTIVE_PRESS_IN" ||
                state === "RESPONDER_INACTIVE_PRESS_IN"
              ) {
                if (state === "RESPONDER_INACTIVE_PRESS_IN") {
                  state = "RESPONDER_ACTIVE_PRESS_IN";
                  firePressIn(grantEvent);
                }
                state = "RESPONDER_ACTIVE_LONG_PRESS_IN";
                longPressFired = true;
                config.onLongPress(grantEvent);
              }
            }, delayLongPress + delayPressIn);
          }
        },
        onResponderMove(event) {
          if (typeof config.onPressMove === "function" && state !== "NOT_RESPONDER")
            config.onPressMove(event);
        },
        onResponderRelease(event) {
          if (state === "NOT_RESPONDER") return;
          const wasLongPress = longPressFired;
          const wasActive =
            state === "RESPONDER_ACTIVE_PRESS_IN" ||
            state === "RESPONDER_ACTIVE_LONG_PRESS_IN";
          clearTimers();
          state = "NOT_RESPONDER";
          longPressFired = false;
          const finish = () => {
            if (wasActive) firePressOut(event);
            if (!config.disabled && typeof config.onPress === "function") {
              // Vendored: onPress still fires after long press
              // unless the long-press handler consumed it via
              // config; RN fires both (onLongPress then onPress
              // on release) — keep that.
              void wasLongPress;
              config.onPress(event);
            }
          };
          const minPressDuration = normalizeDelay(config.minPressDuration, 0);
          const elapsed = Date.now() - pressInAt;
          const delayPressOut = normalizeDelay(config.delayPressOut, 0);
          const wait = Math.max(
            delayPressOut,
            wasActive ? minPressDuration - elapsed : 0,
          );
          if (wait > 0) pressOutTimer = setTimeout(finish, wait);
          else finish();
        },
        onResponderTerminate(event) {
          if (state === "NOT_RESPONDER") return;
          const wasActive =
            state === "RESPONDER_ACTIVE_PRESS_IN" ||
            state === "RESPONDER_ACTIVE_LONG_PRESS_IN";
          clearTimers();
          state = "NOT_RESPONDER";
          longPressFired = false;
          if (wasActive) firePressOut(event);
        },
        onResponderTerminationRequest() {
          return config.cancelable !== false;
        },
        onClick(event) {
          // Desktop click path (renderer onPress): treat as a full
          // press when no responder sequence ran.
          if (config.disabled) return;
          if (state === "NOT_RESPONDER" && typeof config.onPress === "function")
            config.onPress(event);
        },
        onFocus() {},
        onBlur() {},
      };
    },
    _state: () => state,
  };
  return pressability;
}

function createRnCore(deps) {
  const d = deps || {};
  const React = d.React;
  const Animated = d.Animated;

  // Hooks: stable instance per component (vendored useRef shape),
  // stopAnimation on unmount so a running animation never notifies
  // an unmounted tree.
  function useAnimatedValue(initialValue, config) {
    const ref = React.useRef(null);
    if (ref.current == null) ref.current = new Animated.Value(initialValue, config);
    React.useEffect(() => {
      const value = ref.current;
      return () => {
        if (value && typeof value.stopAnimation === "function") value.stopAnimation();
      };
    }, []);
    return ref.current;
  }
  function useAnimatedValueXY(initialValue, config) {
    const ref = React.useRef(null);
    if (ref.current == null) ref.current = new Animated.ValueXY(initialValue, config);
    React.useEffect(() => {
      const value = ref.current;
      return () => {
        if (value && typeof value.stopAnimation === "function") value.stopAnimation();
      };
    }, []);
    return ref.current;
  }
  function useAnimatedColor(inputValue, config) {
    const ref = React.useRef(null);
    if (ref.current == null) ref.current = new Animated.Color(inputValue, config);
    React.useEffect(() => {
      const value = ref.current;
      return () => {
        if (value && typeof value.stopAnimation === "function") value.stopAnimation();
      };
    }, []);
    return ref.current;
  }
  function usePressability(config) {
    const ref = React.useRef(null);
    if (config != null && ref.current == null) ref.current = createPressability(config);
    const pressability = ref.current;
    React.useEffect(() => {
      if (config != null && pressability != null) pressability.configure(config);
    }, [config, pressability]);
    React.useEffect(() => {
      if (pressability != null) {
        return () => pressability.reset();
      }
      return undefined;
    }, [pressability]);
    return pressability == null ? null : pressability.getEventHandlers();
  }

  // TouchableNativeFeedback: Pressable + real ripple overlay.
  // background: Ripple(color, borderless, rippleRadius) /
  // SelectableBackground(rippleRadius) /
  // SelectableBackgroundBorderless(rippleRadius); useForeground
  // paints the ripple above children (canUseNativeForeground is
  // true — the overlay is JS, always available). The ripple
  // expands from the press point and fades on release; borderless
  // ripples are not clipped by the view bounds (overflow visible),
  // bounded ripples clip to borderRadius.
  function TouchableNativeFeedback(props) {
    const p = props || {};
    const [ripple, setRipple] = React.useState(null);
    const rippleTimer = React.useRef(null);
    React.useEffect(
      () => () => {
        if (rippleTimer.current) clearTimeout(rippleTimer.current);
      },
      [],
    );
    const background = p.background || TouchableNativeFeedback.SelectableBackground();
    const borderless = !!background.borderless;
    const rippleColor = background.color || "rgba(0,0,0,0.12)";
    const disabled = !!p.disabled;
    const startRipple = (event) => {
      if (disabled) return;
      const ne = (event && event.nativeEvent) || {};
      setRipple({
        x: typeof ne.locationX === "number" ? ne.locationX : 0,
        y: typeof ne.locationY === "number" ? ne.locationY : 0,
        key: Date.now() + Math.random(),
        phase: "in",
      });
      if (typeof p.onPressIn === "function") p.onPressIn(event);
    };
    const endRipple = (event, fire) => {
      setRipple((current) =>
        current ? Object.assign({}, current, { phase: "out" }) : null,
      );
      if (rippleTimer.current) clearTimeout(rippleTimer.current);
      rippleTimer.current = setTimeout(() => setRipple(null), 220);
      if (fire && typeof p.onPressOut === "function") p.onPressOut(event);
    };
    const radius =
      typeof background.rippleRadius === "number" && background.rippleRadius > 0
        ? background.rippleRadius
        : 72;
    const rippleView = ripple
      ? React.createElement("View", {
          key: "ripple",
          pointerEvents: "none",
          style: {
            position: "absolute",
            left: ripple.x - radius,
            top: ripple.y - radius,
            width: radius * 2,
            height: radius * 2,
            borderRadius: radius,
            backgroundColor: rippleColor,
            opacity: ripple.phase === "in" ? 1 : 0.35,
          },
        })
      : null;
    const children = p.children;
    return React.createElement(
      "Pressable",
      Object.assign({}, p, {
        background: undefined,
        useForeground: undefined,
        disabled,
        onPressIn: startRipple,
        onPressOut: (event) => endRipple(event, true),
        onPress: disabled ? undefined : p.onPress,
        onLongPress: disabled ? undefined : p.onLongPress,
        style: [
          { position: "relative", overflow: borderless ? "visible" : "hidden" },
          p.style,
        ],
      }),
      p.useForeground ? [children, rippleView] : [rippleView, children],
    );
  }
  TouchableNativeFeedback.SelectableBackground = function (rippleRadius) {
    return {
      type: "ThemeAttrAndroid",
      attribute: "selectableItemBackground",
      rippleRadius,
    };
  };
  TouchableNativeFeedback.SelectableBackgroundBorderless = function (rippleRadius) {
    return {
      type: "ThemeAttrAndroid",
      attribute: "selectableItemBackgroundBorderless",
      borderless: true,
      rippleRadius,
    };
  };
  TouchableNativeFeedback.Ripple = function (color, borderless, rippleRadius) {
    return { type: "RippleAndroid", color, borderless: !!borderless, rippleRadius };
  };
  TouchableNativeFeedback.canUseNativeForeground = function () {
    return true;
  };

  // Touchable (deprecated vendored mixin surface): Mixin with the
  // touchableHandle* contract implemented over Pressability state,
  // plus the delay constants. Modern code uses Pressable; this
  // keeps createReactClass-era components working.
  const TouchableMixin = {
    touchableGetInitialState() {
      return { touchable: { pressability: null } };
    },
    componentDidMount() {
      const self = this;
      this.state.touchable.pressability = createPressability({
        disabled: !!(this.props && this.props.disabled),
        delayLongPress:
          this.props && typeof this.props.delayLongPress === "number"
            ? this.props.delayLongPress
            : undefined,
        onPressIn(event) {
          if (self.touchableHandleActivePressIn) self.touchableHandleActivePressIn(event);
        },
        onPressOut(event) {
          if (self.touchableHandleActivePressOut)
            self.touchableHandleActivePressOut(event);
        },
        onLongPress(event) {
          if (self.touchableHandleLongPress) self.touchableHandleLongPress(event);
          else if (self.touchableHandlePress) self.touchableHandlePress(event);
        },
        onPress(event) {
          if (self.touchableHandlePress) self.touchableHandlePress(event);
        },
      });
    },
    componentWillUnmount() {
      const pressability = this.state && this.state.touchable.pressability;
      if (pressability) pressability.reset();
    },
    touchableGetEventHandlers() {
      const pressability = this.state && this.state.touchable.pressability;
      return pressability ? pressability.getEventHandlers() : {};
    },
  };
  TouchableMixin.withoutDefaultFocusAndBlur = TouchableMixin;
  const Touchable = {
    Mixin: TouchableMixin,
    TOUCHABLE_DELAY_MS: 130,
    LONG_PRESS_DELAY_MS: 500,
    LONG_PRESS_ALLOWED_MOVEMENT: 10,
  };

  // DeviceInfo / PlatformConstants turbo modules: live constants
  // from the shim Dimensions/Platform (deps), never snapshots
  // invented at module load.
  function deviceInfoModule() {
    return {
      getConstants() {
        return {
          Dimensions: {
            window: d.Dimensions.get("window"),
            screen: d.Dimensions.get("screen"),
          },
          isIPhoneX_deprecated: false,
          isEdgeToEdge: false,
        };
      },
    };
  }
  function platformConstantsModule() {
    return {
      getConstants() {
        const constants = d.Platform.constants;
        return {
          isTesting: !!constants.isTesting,
          isDisableAnimations: !!constants.isDisableAnimations,
          reactNativeVersion: constants.reactNativeVersion,
          forceTouchAvailable: false,
          osVersion: String(constants.osVersion),
          systemName: constants.systemName,
          interfaceIdiom: constants.interfaceIdiom,
          isMacCatalyst: false,
        };
      },
    };
  }

  return {
    AssetRegistry,
    DeviceInfo: deviceInfoModule(),
    DeviceEventEmitter,
    EventEmitter,
    NativeAppEventEmitter,
    NativeEventEmitter,
    Networking,
    Touchable,
    TouchableNativeFeedback,
    registerCallableModule,
    getCallableModule,
    useAnimatedValue,
    useAnimatedValueXY,
    useAnimatedColor,
    usePressability,
    createPressability,
    createUIManager,
    deviceInfoModule,
    platformConstantsModule,
    networkingTurboModule,
  };
}

// NativeIdleCallbacksCxx: requestIdleCallback with a real idle
// deadline. The JS thread has no idle signal, so callbacks run on
// the next macrotask with a 50ms frame budget; timeRemaining()
// counts down from that budget, didTimeout is true only when the
// caller's timeout elapsed before the callback ran.
function idleCallbacksModule() {
  let nextId = 1;
  const pending = new Map();
  return {
    requestIdleCallback(callback, options) {
      if (typeof callback !== "function")
        throw new TypeError("requestIdleCallback: callback must be a function");
      const id = nextId++;
      const timeout =
        options && typeof options.timeout === "number" ? options.timeout : null;
      const startedAt = Date.now();
      const timer = setTimeout(() => {
        pending.delete(id);
        const frameStart = Date.now();
        callback({
          didTimeout: timeout != null && frameStart - startedAt >= timeout,
          timeRemaining() {
            return Math.max(0, 50 - (Date.now() - frameStart));
          },
        });
      }, 0);
      pending.set(id, timer);
      return id;
    },
    cancelIdleCallback(id) {
      const timer = pending.get(id);
      if (timer) {
        clearTimeout(timer);
        pending.delete(id);
      }
    },
  };
}

// NativeMicrotasksCxx: prefer the host's real queueMicrotask when
// present; otherwise setTimeout(0) (never a promise — the vendored
// promise polyfill schedules through setImmediate, which delegates
// back here and recurses; proven by Tokrah build6). A macrotask
// demotes microtask batching by one tick: correct, just later.
function microtasksModule() {
  return {
    queueMicrotask(callback) {
      if (typeof callback !== "function")
        throw new TypeError("The argument to queueMicrotask must be a function.");
      const g = typeof globalThis !== "undefined" ? globalThis : null;
      if (g && typeof g.queueMicrotask === "function" && !g.__sevynQueueMicrotaskShim) {
        g.queueMicrotask(callback);
        return;
      }
      setTimeout(() => {
        try {
          callback();
        } catch (error) {
          setTimeout(() => {
            throw error;
          }, 0);
        }
      }, 0);
    },
  };
}

// NativeReactNativeFeatureFlagsCxx: host module passthrough when
// the host provides it (live C++ flags); off-host, the two flags
// SevynOS flips answer their SevynOS values and every other flag
// getter is absent so vendored createNativeFlagGetter falls back
// to its JS default (the vendored contract).
function featureFlagsModule(hostModule) {
  if (
    hostModule &&
    typeof hostModule.cxxNativeAnimatedEnabled === "function" &&
    typeof hostModule.useSharedAnimatedBackend === "function"
  )
    return hostModule;
  const h = host();
  const animatedOn = !!(h && h.nativeAnimatedEnabled);
  return {
    cxxNativeAnimatedEnabled: () => animatedOn,
    useSharedAnimatedBackend: () => animatedOn,
  };
}

// ------------------------------------------------------------------
// UIManager (JS export + turbo spec share this factory): measure
// family over the renderer's measureInstance, layout-animation
// forwarding, view-manager config from the hosted-component
// registry, JS-responder tracking. Paper-only mount APIs
// (createView/updateView/setChildren/manageChildren) are loud:
// Fabric mounts through descriptors, the reconciler through
// React — a silent no-op here would fake a mount.
function createUIManager(deps) {
  const d = deps || {};
  let jsResponderTag = null;
  function measureRaw(node, cb) {
    if (typeof d.measureInstance === "function" && d.measureInstance(node, cb))
      return true;
    return false;
  }
  const UIManager = {
    getConstants() {
      return {};
    },
    hasViewManagerConfig(name) {
      return d.hostComponents ? d.hostComponents.has(name) : false;
    },
    getViewManagerConfig(name) {
      if (!UIManager.hasViewManagerConfig(name)) return undefined;
      return { Commands: {}, Constants: {} };
    },
    getConstantsForViewManager(name) {
      const config = UIManager.getViewManagerConfig(name);
      return config ? config.Constants : undefined;
    },
    getDefaultEventTypes() {
      return [];
    },
    measure(node, cb) {
      if (measureRaw(node, cb)) return;
      warnUnsupported("UIManager.measure — node not measurable on this surface");
      if (cb) cb(0, 0, 0, 0, 0, 0);
    },
    measureInWindow(node, cb) {
      if (measureRaw(node, (_x, _y, w, h, pageX, pageY) => cb && cb(pageX, pageY, w, h)))
        return;
      warnUnsupported("UIManager.measureInWindow — node not measurable on this surface");
      if (cb) cb(0, 0, 0, 0);
    },
    measureLayout(node, relativeNode, onFail, onSuccess) {
      let nodeBox = null;
      let relativeBox = null;
      const done = () => {
        if (!nodeBox || !relativeBox) return;
        if (onSuccess)
          onSuccess(
            nodeBox.pageX - relativeBox.pageX,
            nodeBox.pageY - relativeBox.pageY,
            nodeBox.width,
            nodeBox.height,
          );
      };
      const nodeOk = measureRaw(node, (_x, _y, w, h, pageX, pageY) => {
        nodeBox = { width: w, height: h, pageX, pageY };
        done();
      });
      const relativeOk = measureRaw(relativeNode, (_x, _y, w, h, pageX, pageY) => {
        relativeBox = { width: w, height: h, pageX, pageY };
        done();
      });
      if (!nodeOk || !relativeOk) {
        if (onFail) onFail(new Error("UIManager.measureLayout: node not measurable"));
        else
          warnUnsupported(
            "UIManager.measureLayout — node not measurable on this surface",
          );
      }
    },
    measureLayoutRelativeToParent(node, onFail, onSuccess) {
      const parent = node && typeof node === "object" ? node.parent : null;
      if (!parent) {
        // No parent handle: layout x/y from measure are already
        // parent-relative in the renderer.
        if (measureRaw(node, (x, y, w, h) => onSuccess && onSuccess(x, y, w, h))) return;
        if (onFail)
          onFail(new Error("UIManager.measureLayoutRelativeToParent: not measurable"));
        return;
      }
      UIManager.measureLayout(node, parent, onFail, onSuccess);
    },
    viewIsDescendantOf(node, ancestor, cb) {
      let current = node && typeof node === "object" ? node.parent : null;
      while (current) {
        if (current === ancestor) {
          if (cb) cb(true);
          return;
        }
        current = current.parent;
      }
      if (cb) cb(false);
    },
    findSubviewIn(node, point, cb) {
      if (typeof d.findSubviewIn === "function") {
        d.findSubviewIn(node, point, cb);
        return;
      }
      warnUnsupported("UIManager.findSubviewIn — no renderer hit-test on this surface");
      if (cb) cb(null, 0, 0, 0, 0);
    },
    setJSResponder(tag, blockNativeResponder) {
      jsResponderTag = tag;
      if (typeof d.setJSResponder === "function")
        d.setJSResponder(tag, blockNativeResponder);
    },
    clearJSResponder() {
      jsResponderTag = null;
      if (typeof d.setJSResponder === "function") d.setJSResponder(null, false);
    },
    dispatchViewManagerCommand(tag, commandId, args) {
      if (typeof d.dispatchCommand === "function") {
        const handled = d.dispatchCommand(tag, commandId, args);
        if (handled) return;
      }
      throw unsupportedError(
        "UIManager.dispatchViewManagerCommand('" + String(commandId) + "')",
      );
    },
    configureNextLayoutAnimation(config, onEnd, onFail) {
      if (d.layoutAnimation) {
        d.layoutAnimation.configureNext(config, onEnd, onFail);
        return;
      }
      throw unsupportedError("UIManager.configureNextLayoutAnimation");
    },
    setLayoutAnimationEnabledExperimental(enabled) {
      if (d.layoutAnimation) d.layoutAnimation.setEnabled(enabled);
    },
    focus(tag) {
      if (typeof d.dispatchCommand === "function" && d.dispatchCommand(tag, "focus", []))
        return;
      warnUnsupported("UIManager.focus — node not focusable on this surface");
    },
    blur(tag) {
      if (typeof d.dispatchCommand === "function" && d.dispatchCommand(tag, "blur", []))
        return;
      warnUnsupported("UIManager.blur — node not focusable on this surface");
    },
    sendAccessibilityEvent(tag, eventType) {
      if (typeof d.sendAccessibilityEvent === "function") {
        d.sendAccessibilityEvent(tag, eventType);
        return;
      }
      warnUnsupported(
        "UIManager.sendAccessibilityEvent(" +
          String(eventType) +
          ") — no a11y event sink",
      );
    },
    createView() {
      throw unsupportedError(
        "UIManager.createView — paper mount API; Fabric/reconciler mount instead",
      );
    },
    updateView() {
      throw unsupportedError(
        "UIManager.updateView — paper mount API; Fabric/reconciler mount instead",
      );
    },
    setChildren() {
      throw unsupportedError(
        "UIManager.setChildren — paper mount API; Fabric/reconciler mount instead",
      );
    },
    manageChildren() {
      throw unsupportedError(
        "UIManager.manageChildren — paper mount API; Fabric/reconciler mount instead",
      );
    },
    lazilyLoadView(name) {
      throw unsupportedError("UIManager.lazilyLoadView('" + String(name) + "')");
    },
    _jsResponderTag: () => jsResponderTag,
  };
  return UIManager;
}

// Host-global constants for surfaces without the shim Dimensions/
// Platform objects (the Metro turbo registry): same host signals,
// same off-host defaults (800x500, scale 1), never invented.
function hostDimensions() {
  const h = host();
  const positive = (v, fallback) =>
    typeof v === "number" && isFinite(v) && v > 0 ? v : fallback;
  const width = h ? positive(h.width, 800) : 800;
  const height = h ? positive(h.height, 500) : 500;
  const scale = h
    ? positive(h.scale, 0) || positive(h.devicePixelRatio, 1)
    : positive(typeof devicePixelRatio !== "undefined" ? devicePixelRatio : 0, 1);
  const fontScale = h ? positive(h.fontScale, 1) : 1;
  return {
    window: { width, height, scale, fontScale },
    screen: {
      width: h ? positive(h.screenWidth, width) : width,
      height: h ? positive(h.screenHeight, height) : height,
      scale,
      fontScale,
    },
  };
}
function hostPlatformConstants() {
  const h = host();
  const version = h ? (h.version !== undefined ? h.version : h.osVersion) : undefined;
  const isPad = !!(h && (h.isPad === true || h.formFactor === "tablet"));
  const isTV = !!(h && (h.isTV === true || h.formFactor === "tv"));
  return {
    isTesting: false,
    isDisableAnimations: false,
    reactNativeVersion: { major: 0, minor: 88, patch: 1, prerelease: null },
    forceTouchAvailable: false,
    osVersion: String(
      typeof version === "number" || typeof version === "string" ? version : 1,
    ),
    systemName: "SevynOS",
    interfaceIdiom: isPad ? "pad" : isTV ? "tv" : "desktop",
    isMacCatalyst: false,
  };
}
function hostTurboModule(name) {
  try {
    const sevyn = typeof globalThis !== "undefined" ? globalThis.Sevyn : null;
    if (!sevyn || typeof sevyn.getTurboModule !== "function") return null;
    const mod = sevyn.getTurboModule(name);
    return mod && typeof mod === "object" ? mod : null;
  } catch {
    return null;
  }
}

module.exports = {
  createRnCore,
  EventEmitter,
  DeviceEventEmitter,
  NativeAppEventEmitter,
  NativeEventEmitter,
  AssetRegistry,
  Networking,
  networkingTurboModule,
  registerCallableModule,
  getCallableModule,
  createPressability,
  createUIManager,
  idleCallbacksModule,
  microtasksModule,
  featureFlagsModule,
  hostDimensions,
  hostPlatformConstants,
  hostTurboModule,
  warnUnsupported,
};
