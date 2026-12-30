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

// Blob store (final-4): the native blob registry BlobManager /
// Networking / FileReader address by blobId. Bytes live here (JS
// heap, same process as env Blob _bytes); createFromParts assembles
// string/blob parts exact, release frees, slices address by
// offset/size without copying. Unknown/released ids fail loud.
const blobStore = new Map();
let blobCounter = 0;
function registerBlob(bytes, type, id) {
  const blobId = id || "sevyn-blob-" + ++blobCounter + "-" + Date.now().toString(36);
  const data = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes || []);
  blobStore.set(blobId, { bytes: data, type: type || "" });
  return { blobId, offset: 0, size: data.length, type: type || "" };
}
function blobBytes(ref) {
  if (!ref || typeof ref.blobId !== "string") return null;
  const entry = blobStore.get(ref.blobId);
  if (!entry) return null;
  const offset = Math.max(0, Math.min(entry.bytes.length, ref.offset || 0));
  const size = typeof ref.size === "number" ? ref.size : entry.bytes.length - offset;
  return entry.bytes.slice(offset, offset + Math.max(0, size));
}
let blobModuleSingleton = null;
function blobModule() {
  if (blobModuleSingleton) return blobModuleSingleton;
  const wsHandlers = new Set();
  blobModuleSingleton = {
    getConstants: () => ({ BLOB_URI_SCHEME: "sevyn-blob", BLOB_URI_HOST: null }),
    addNetworkingHandler: () => {},
    addWebSocketHandler: (id) => {
      wsHandlers.add(id);
    },
    removeWebSocketHandler: (id) => {
      wsHandlers.delete(id);
    },
    sendOverSocket: (blob, socketID) => {
      const bytes = blobBytes(blob && blob.data ? blob.data : blob);
      if (!bytes) throw unsupportedError("BlobModule.sendOverSocket — unknown blobId");
      const send =
        typeof globalThis !== "undefined" && globalThis.__sevynSendBlobOverSocket;
      if (typeof send !== "function")
        throw unsupportedError("BlobModule.sendOverSocket — no host socket sender");
      send(bytes, socketID);
    },
    createFromParts: (parts, withId) => {
      const chunks = [];
      for (const part of parts || []) {
        if (part && part.type === "string") chunks.push(utf8Bytes(String(part.data)));
        else if (part && part.type === "blob") {
          const b = blobBytes(part.data);
          if (!b)
            throw unsupportedError("BlobModule.createFromParts — unknown part blobId");
          chunks.push(b);
        } else throw unsupportedError("BlobModule.createFromParts — bad part type");
      }
      let total = 0;
      chunks.forEach((c) => {
        total += c.length;
      });
      const bytes = new Uint8Array(total);
      let off = 0;
      chunks.forEach((c) => {
        bytes.set(c, off);
        off += c.length;
      });
      registerBlob(bytes, "", withId);
    },
    release: (blobId) => {
      blobStore.delete(blobId);
    },
    _wsHandlers: wsHandlers,
  };
  return blobModuleSingleton;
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
  if (data.blob) {
    const bytes = blobBytes(data.blob);
    if (!bytes) throw unsupportedError("Networking blob request body — unknown blobId");
    return { body: bytes, contentType: data.blob.type || null };
  }
  return { body: null, contentType: null };
}

// Cookie jar (RFC 6265 subset that RCTNetworking relies on):
// host-only vs Domain cookies, Path scoping, Expires/Max-Age,
// Secure, HttpOnly (stored, never exposed to JS), SameSite stored.
// Session jar per bundle; clearCookies empties it for real.
function parseUrlParts(url) {
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#:]+)(?::(\d+))?([^?#]*)/i.exec(
    String(url || ""),
  );
  if (!m) return null;
  return { scheme: m[1].toLowerCase(), host: m[2].toLowerCase(), path: m[4] || "/" };
}
function defaultCookiePath(path) {
  if (!path || path[0] !== "/") return "/";
  const idx = path.lastIndexOf("/");
  return idx <= 0 ? "/" : path.slice(0, idx);
}
function createCookieJar() {
  const cookies = new Map();
  const keyOf = (c) => c.name + "\n" + c.domain + "\n" + c.path;
  function storeFrom(setCookieValues, requestUrl) {
    const parts = parseUrlParts(requestUrl);
    if (!parts) return;
    for (const raw of setCookieValues || []) {
      const segments = String(raw).split(";");
      const first = segments.shift() || "";
      const eq = first.indexOf("=");
      if (eq <= 0) continue;
      const cookie = {
        name: first.slice(0, eq).trim(),
        value: first.slice(eq + 1).trim(),
        domain: parts.host,
        hostOnly: true,
        path: defaultCookiePath(parts.path),
        expires: null,
        secure: false,
        httpOnly: false,
        sameSite: null,
      };
      let maxAge = null;
      for (const seg of segments) {
        const i = seg.indexOf("=");
        const k = (i < 0 ? seg : seg.slice(0, i)).trim().toLowerCase();
        const v = i < 0 ? "" : seg.slice(i + 1).trim();
        if (k === "domain" && v) {
          cookie.domain = v.replace(/^\./, "").toLowerCase();
          cookie.hostOnly = false;
        } else if (k === "path" && v && v[0] === "/") cookie.path = v;
        else if (k === "expires") {
          const t = Date.parse(v);
          if (!isNaN(t)) cookie.expires = t;
        } else if (k === "max-age") {
          const n = parseInt(v, 10);
          if (!isNaN(n)) maxAge = n;
        } else if (k === "secure") cookie.secure = true;
        else if (k === "httponly") cookie.httpOnly = true;
        else if (k === "samesite") cookie.sameSite = v;
      }
      // Domain must suffix-match the request host or it is rejected.
      if (!(parts.host === cookie.domain || parts.host.endsWith("." + cookie.domain)))
        continue;
      if (maxAge != null) cookie.expires = Date.now() + maxAge * 1000;
      if (cookie.expires != null && cookie.expires <= Date.now())
        cookies.delete(keyOf(cookie));
      else cookies.set(keyOf(cookie), cookie);
    }
  }
  function headerFor(requestUrl) {
    const parts = parseUrlParts(requestUrl);
    if (!parts) return "";
    const now = Date.now();
    const pairs = [];
    for (const [key, c] of Array.from(cookies.entries())) {
      if (c.expires != null && c.expires <= now) {
        cookies.delete(key);
        continue;
      }
      const domainOk = c.hostOnly
        ? parts.host === c.domain
        : parts.host === c.domain || parts.host.endsWith("." + c.domain);
      const pathOk =
        parts.path === c.path ||
        parts.path.startsWith(c.path.endsWith("/") ? c.path : c.path + "/");
      if (!domainOk || !pathOk) continue;
      if (c.secure && parts.scheme !== "https" && parts.scheme !== "wss") continue;
      pairs.push(c.name + "=" + c.value);
    }
    return pairs.join("; ");
  }
  return {
    storeFrom,
    headerFor,
    clear() {
      cookies.clear();
    },
    size: () => cookies.size,
    _dump: () =>
      Array.from(cookies.values()).map((c) => ({
        name: c.name,
        domain: c.domain,
        path: c.path,
        secure: c.secure,
        httpOnly: c.httpOnly,
        hostOnly: c.hostOnly,
      })),
  };
}
const sharedCookieJar = createCookieJar();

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
      const credentials = withCredentials !== false;
      if (credentials && !Object.keys(hdrs).some((n) => n.toLowerCase() === "cookie")) {
        const cookieHeader = sharedCookieJar.headerFor(url);
        if (cookieHeader) xhr.setRequestHeader("Cookie", cookieHeader);
      }
      xhr.responseType = "arraybuffer";
      if (typeof timeout === "number" && timeout > 0) xhr.timeout = timeout;
      xhr.withCredentials = withCredentials !== false;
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
      let headersEmitted = false;
      const emitHeaders = () => {
        if (headersEmitted || !xhr.status) return;
        headersEmitted = true;
        const respHeaders = {};
        const setCookies = [];
        if (typeof xhr.getSetCookie === "function") {
          try {
            (xhr.getSetCookie() || []).forEach((v) => setCookies.push(v));
          } catch {}
        }
        const raw = xhr.getAllResponseHeaders ? xhr.getAllResponseHeaders() : "";
        String(raw)
          .split(/\r?\n/)
          .forEach((line) => {
            const idx = line.indexOf(":");
            if (idx <= 0) return;
            const name = line.slice(0, idx).trim().toLowerCase();
            const value = line.slice(idx + 1).trim();
            if (name === "set-cookie") {
              if (!setCookies.length) setCookies.push(value);
              return;
            }
            respHeaders[name] = respHeaders[name]
              ? respHeaders[name] + ", " + value
              : value;
          });
        if (setCookies.length) respHeaders["set-cookie"] = setCookies.join(", ");
        if (withCredentials !== false && setCookies.length)
          sharedCookieJar.storeFrom(setCookies, xhr.responseURL || url);
        emit("didReceiveNetworkResponse", [
          requestId,
          xhr.status,
          respHeaders,
          xhr.responseURL || url,
        ]);
        return respHeaders;
      };
      xhr.onreadystatechange = () => {
        if (xhr.readyState >= 2) emitHeaders();
      };
      xhr.onload = () => {
        const respHeaders = emitHeaders() || {};
        const bytes =
          xhr.response instanceof ArrayBuffer
            ? new Uint8Array(xhr.response)
            : new Uint8Array(0);
        if (responseType === "blob") {
          const type = respHeaders["content-type"] || "";
          emit("didReceiveNetworkData", [requestId, registerBlob(bytes, type)]);
        } else if (responseType === "base64") {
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
      sharedCookieJar.clear();
      if (typeof callback === "function") callback(true);
    },
    _cookieJar: sharedCookieJar,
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
// Pressability (vendored state machine): grant -> pressIn (after
// delayPressIn), longPress at delayLongPress (cancelled by moving
// >10px from grant), release -> pressOut (minPressDuration) +
// onPress, terminate -> pressOut without press. Press-rect
// tracking is real: onResponderMove locationX/locationY against
// the responder size the renderer stamps on the event
// (targetWidth/targetHeight), expanded by hitSlop +
// pressRectOffset (vendored defaults top/left/right 20, bottom
// 30). Leaving the rect deactivates (onPressOut, no onPress on
// release outside); re-entering reactivates (onPressIn again).
// Hover (delayHoverIn/Out) and focus/blur forward to config.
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
  let hoverInTimer = null;
  let hoverOutTimer = null;
  let isHovered = false;
  let responderSize = null;

  function clearTimers() {
    if (pressInTimer) clearTimeout(pressInTimer);
    if (pressOutTimer) clearTimeout(pressOutTimer);
    if (longPressTimer) clearTimeout(longPressTimer);
    if (hoverInTimer) clearTimeout(hoverInTimer);
    if (hoverOutTimer) clearTimeout(hoverOutTimer);
    pressInTimer = pressOutTimer = longPressTimer = null;
    hoverInTimer = hoverOutTimer = null;
  }
  function firePressIn(event) {
    pressInAt = Date.now();
    if (typeof config.onPressIn === "function") config.onPressIn(event);
  }
  function firePressOut(event) {
    if (typeof config.onPressOut === "function") config.onPressOut(event);
  }
  function normalizeRect(rect) {
    if (typeof rect === "number")
      return { top: rect, left: rect, bottom: rect, right: rect };
    if (rect && typeof rect === "object") return rect;
    return null;
  }
  function touchOf(event) {
    const ne = (event && event.nativeEvent) || {};
    if (Array.isArray(ne.touches) && ne.touches.length) return ne.touches[0];
    if (Array.isArray(ne.changedTouches) && ne.changedTouches.length)
      return ne.changedTouches[0];
    return ne;
  }
  // null = cannot tell (no coordinates/size); press stays as-is.
  function withinPressRect(event) {
    const ne = (event && event.nativeEvent) || {};
    const touch = touchOf(event);
    const width =
      typeof ne.targetWidth === "number"
        ? ne.targetWidth
        : responderSize && responderSize.width;
    const height =
      typeof ne.targetHeight === "number"
        ? ne.targetHeight
        : responderSize && responderSize.height;
    if (
      typeof touch.locationX !== "number" ||
      typeof touch.locationY !== "number" ||
      typeof width !== "number" ||
      typeof height !== "number"
    )
      return null;
    const hitSlop = normalizeRect(config.hitSlop) || {};
    const offset = normalizeRect(config.pressRectOffset);
    const left = -(
      (hitSlop.left || 0) + (offset && offset.left != null ? offset.left : 20)
    );
    const top = -((hitSlop.top || 0) + (offset && offset.top != null ? offset.top : 20));
    const right =
      width + (hitSlop.right || 0) + (offset && offset.right != null ? offset.right : 20);
    const bottom =
      height +
      (hitSlop.bottom || 0) +
      (offset && offset.bottom != null ? offset.bottom : 30);
    return (
      touch.locationX > left &&
      touch.locationX < right &&
      touch.locationY > top &&
      touch.locationY < bottom
    );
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
      responderSize = null;
      isHovered = false;
    },
    getEventHandlers() {
      const handlers = {
        onStartShouldSetResponder() {
          return !config.disabled;
        },
        onResponderGrant(event) {
          if (config.disabled) return;
          grantEvent = event;
          longPressFired = false;
          {
            const ne = (event && event.nativeEvent) || {};
            responderSize =
              typeof ne.targetWidth === "number" && typeof ne.targetHeight === "number"
                ? { width: ne.targetWidth, height: ne.targetHeight }
                : null;
          }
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
          if (state === "NOT_RESPONDER") return;
          if (typeof config.onPressMove === "function") config.onPressMove(event);
          // Long-press deactivation distance (vendored: 10px).
          if (longPressTimer && grantEvent) {
            const a = touchOf(grantEvent);
            const b = touchOf(event);
            if (
              typeof a.pageX === "number" &&
              typeof b.pageX === "number" &&
              Math.hypot(b.pageX - a.pageX, b.pageY - a.pageY) > 10
            ) {
              clearTimeout(longPressTimer);
              longPressTimer = null;
            }
          }
          const within = withinPressRect(event);
          if (within === false) {
            if (state === "RESPONDER_ACTIVE_PRESS_IN") {
              state = "RESPONDER_ACTIVE_PRESS_OUT";
              firePressOut(event);
            } else if (state === "RESPONDER_ACTIVE_LONG_PRESS_IN") {
              state = "RESPONDER_ACTIVE_LONG_PRESS_OUT";
              firePressOut(event);
            } else if (state === "RESPONDER_INACTIVE_PRESS_IN") {
              state = "RESPONDER_INACTIVE_PRESS_OUT";
            }
            if (longPressTimer) {
              clearTimeout(longPressTimer);
              longPressTimer = null;
            }
          } else if (within === true) {
            if (state === "RESPONDER_ACTIVE_PRESS_OUT") {
              state = "RESPONDER_ACTIVE_PRESS_IN";
              firePressIn(event);
            } else if (state === "RESPONDER_ACTIVE_LONG_PRESS_OUT") {
              state = "RESPONDER_ACTIVE_LONG_PRESS_IN";
              firePressIn(event);
            } else if (state === "RESPONDER_INACTIVE_PRESS_OUT") {
              state = "RESPONDER_INACTIVE_PRESS_IN";
            }
          }
        },
        onResponderRelease(event) {
          if (state === "NOT_RESPONDER") return;
          const wasLongPress = longPressFired;
          const wasActive =
            state === "RESPONDER_ACTIVE_PRESS_IN" ||
            state === "RESPONDER_ACTIVE_LONG_PRESS_IN";
          const wasPressIn = wasActive || state === "RESPONDER_INACTIVE_PRESS_IN";
          clearTimers();
          state = "NOT_RESPONDER";
          longPressFired = false;
          const finish = () => {
            if (wasActive) firePressOut(event);
            if (wasPressIn && !config.disabled && typeof config.onPress === "function") {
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
        onFocus(event) {
          if (typeof config.onFocus === "function") config.onFocus(event);
        },
        onBlur(event) {
          if (typeof config.onBlur === "function") config.onBlur(event);
        },
        onMouseEnter(event) {
          handlers.onPointerEnter(event);
        },
        onMouseLeave(event) {
          handlers.onPointerLeave(event);
        },
        onPointerEnter(event) {
          if (config.disabled || typeof config.onHoverIn !== "function") return;
          isHovered = true;
          if (hoverOutTimer) {
            clearTimeout(hoverOutTimer);
            hoverOutTimer = null;
          }
          const delay = normalizeDelay(config.delayHoverIn, 0);
          if (delay > 0) {
            hoverInTimer = setTimeout(() => {
              hoverInTimer = null;
              if (isHovered) config.onHoverIn(event);
            }, delay);
          } else config.onHoverIn(event);
        },
        onPointerLeave(event) {
          if (!isHovered || typeof config.onHoverOut !== "function") return;
          isHovered = false;
          if (hoverInTimer) {
            clearTimeout(hoverInTimer);
            hoverInTimer = null;
          }
          const delay = normalizeDelay(config.delayHoverOut, 0);
          if (delay > 0) {
            hoverOutTimer = setTimeout(() => {
              hoverOutTimer = null;
              if (!isHovered) config.onHoverOut(event);
            }, delay);
          } else config.onHoverOut(event);
        },
      };
      return handlers;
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

  // Touchable (deprecated vendored mixin surface): full
  // touchableHandle*/touchableGet* contract over Pressability —
  // press-rect tracking, highlight/long-press/press-out delays,
  // hitSlop, focus/blur defaults, responder grant/release/
  // terminate/move/start/termination-request handlers.
  const TouchableMixin = {
    touchableGetInitialState() {
      return { touchable: { pressability: null } };
    },
    componentDidMount() {
      const self = this;
      const props = this.props || {};
      this.state.touchable.pressability = createPressability({
        disabled: !!props.disabled,
        delayPressIn:
          typeof self.touchableGetHighlightDelayMS === "function"
            ? Math.max(self.touchableGetHighlightDelayMS(), 0)
            : props.delayPressIn,
        delayLongPress:
          typeof self.touchableGetLongPressDelayMS === "function"
            ? Math.max(self.touchableGetLongPressDelayMS(), 10)
            : props.delayLongPress,
        delayPressOut:
          typeof self.touchableGetPressOutDelayMS === "function"
            ? self.touchableGetPressOutDelayMS()
            : props.delayPressOut,
        hitSlop:
          typeof self.touchableGetHitSlop === "function"
            ? self.touchableGetHitSlop()
            : props.hitSlop,
        pressRectOffset:
          typeof self.touchableGetPressRectOffset === "function"
            ? self.touchableGetPressRectOffset()
            : props.pressRetentionOffset,
        cancelable: props.cancelable,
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
        onFocus(event) {
          self.touchableHandleFocus(event);
        },
        onBlur(event) {
          self.touchableHandleBlur(event);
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
    touchableHandleStartShouldSetResponder() {
      return !(this.props && this.props.disabled);
    },
    touchableHandleResponderTerminationRequest() {
      return !(this.props && this.props.cancelable === false);
    },
    touchableHandleResponderGrant(event) {
      this.touchableGetEventHandlers().onResponderGrant(event);
    },
    touchableHandleResponderMove(event) {
      this.touchableGetEventHandlers().onResponderMove(event);
    },
    touchableHandleResponderRelease(event) {
      this.touchableGetEventHandlers().onResponderRelease(event);
    },
    touchableHandleResponderTerminate(event) {
      this.touchableGetEventHandlers().onResponderTerminate(event);
    },
    touchableHandleFocus(event) {
      if (this.props && this.props.onFocus) this.props.onFocus(event);
    },
    touchableHandleBlur(event) {
      if (this.props && this.props.onBlur) this.props.onBlur(event);
    },
  };
  TouchableMixin.withoutDefaultFocusAndBlur = Object.assign({}, TouchableMixin, {
    touchableHandleFocus() {},
    touchableHandleBlur() {},
  });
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

// NativeIdleCallbacksCxx (JS fallback; on the host the registry
// passes through Meta's real NativeIdleCallbacks, which schedules
// on the RuntimeScheduler idle queue): FIFO queue drained on the
// next macrotask, each callback with its own 50ms deadline — the
// vendored C++ per-callback budget. Semantics mirror the C++
// module: only a positive timeout arms didTimeout (timeout 0 /
// absent never times out), didTimeout is true only when execution
// starts after the timeout elapsed, timeRemaining() counts the
// 50ms budget down and is 0 once timed out, cancel removes a
// pending callback (unknown ids are a no-op), callbacks registered
// during a drain run on a later macrotask, and a throwing callback
// is reported on a fresh macrotask without starving the rest of
// the queue. Honest limit: off-host there is no idle signal, so
// the drain is next-macrotask even when the thread is busy.
let idleQueue = null;
function idleCallbacksModule() {
  if (!idleQueue) {
    idleQueue = { nextId: 1, pending: new Map(), scheduled: false };
  }
  const state = idleQueue;
  function drain() {
    state.scheduled = false;
    const batch = Array.from(state.pending.entries());
    state.pending.clear();
    for (const [, entry] of batch) {
      const frameStart = Date.now();
      const didTimeout =
        entry.timeout != null && frameStart - entry.startedAt > entry.timeout;
      try {
        entry.callback({
          didTimeout,
          timeRemaining() {
            if (didTimeout) return 0;
            return Math.max(0, 50 - (Date.now() - frameStart));
          },
        });
      } catch (error) {
        setTimeout(() => {
          throw error;
        }, 0);
      }
    }
  }
  return {
    requestIdleCallback(callback, options) {
      if (typeof callback !== "function")
        throw new TypeError("requestIdleCallback: callback must be a function");
      const id = state.nextId++;
      const rawTimeout =
        options && typeof options.timeout === "number" ? options.timeout : null;
      state.pending.set(id, {
        callback,
        timeout: rawTimeout != null && rawTimeout > 0 ? rawTimeout : null,
        startedAt: Date.now(),
      });
      if (!state.scheduled) {
        state.scheduled = true;
        setTimeout(drain, 0);
      }
      return id;
    },
    cancelIdleCallback(id) {
      state.pending.delete(id);
    },
  };
}

// NativeMicrotasksCxx (JS fallback; on the host the registry
// passes through Meta's real NativeMicrotasks, which enqueues on
// the Hermes job queue via runtime.queueMicrotask): a FIFO queue
// drained as a real microtask wherever a native microtask channel
// can be captured safely, so callbacks run before timers and
// callbacks queued during a drain run in the same drain (WHATWG
// queueMicrotask ordering). Capture rules, learned from the
// Tokrah build46 black window: NEVER delegate to the live global
// queueMicrotask — vendored setUpTimers polyfillGlobal replaces it
// with THIS module's queueMicrotask, so delegation recursed
// unboundedly. Instead capture, at rn-core load, (a) a global
// queueMicrotask that is neither marked as the env.js shim
// (__sevynQueueMicrotaskShim) nor as this module
// (__sevynMicrotaskModule), and (b) the native Promise constructor
// env.js captured before any polyfill could replace it
// (__sevynNativePromise; on Hermes polyfillPromise keeps the
// native Promise anyway). Scheduling is depth-guarded: if a
// captured channel synchronously re-enters this module (it was
// really the promise/setimmediate polyfill routing through
// setImmediate -> global queueMicrotask -> here), that channel is
// poisoned permanently and the drain falls back to setTimeout(0)
// — exactly-once FIFO always, macrotask ordering only when no
// native channel exists. A throwing callback is reported on a
// fresh macrotask and never starves the rest of the queue.
const capturedQueueMicrotask =
  typeof globalThis !== "undefined" &&
  typeof globalThis.queueMicrotask === "function" &&
  !globalThis.queueMicrotask.__sevynQueueMicrotaskShim &&
  !globalThis.queueMicrotask.__sevynMicrotaskModule
    ? globalThis.queueMicrotask
    : null;
const capturedNativePromise =
  typeof globalThis !== "undefined" &&
  typeof globalThis.__sevynNativePromise === "function"
    ? globalThis.__sevynNativePromise
    : typeof Promise === "function"
      ? Promise
      : null;
let microtaskState = null;
function microtasksModule() {
  if (!microtaskState) {
    microtaskState = {
      queue: [],
      scheduled: false,
      schedulingDepth: 0,
      channel: capturedQueueMicrotask
        ? "queueMicrotask"
        : capturedNativePromise
          ? "promise"
          : "timer",
    };
  }
  const state = microtaskState;
  function drain() {
    state.scheduled = false;
    while (state.queue.length > 0) {
      const callback = state.queue.shift();
      try {
        callback();
      } catch (error) {
        setTimeout(() => {
          throw error;
        }, 0);
      }
    }
  }
  function schedule() {
    if (state.scheduled) return;
    state.scheduled = true;
    if (state.channel === "timer") {
      setTimeout(drain, 0);
      return;
    }
    state.schedulingDepth++;
    try {
      if (state.channel === "queueMicrotask") capturedQueueMicrotask(drain);
      else capturedNativePromise.resolve().then(drain);
    } catch {
      state.channel = "timer";
      setTimeout(drain, 0);
    } finally {
      state.schedulingDepth--;
    }
  }
  function queueMicrotask(callback) {
    if (typeof callback !== "function")
      throw new TypeError("The argument to queueMicrotask must be a function.");
    if (state.schedulingDepth > 0) {
      // Synchronous re-entry while scheduling through a captured
      // channel proves the channel routes back into this module
      // (polyfill Promise -> setImmediate -> global queueMicrotask).
      // Poison it; the pending drain reschedules on a macrotask.
      state.channel = "timer";
      state.queue.push(callback);
      if (!state.scheduled) {
        state.scheduled = true;
        setTimeout(drain, 0);
      } else {
        // The in-flight schedule call will not deliver a real
        // microtask; make sure a timer drain is also armed. The
        // scheduled flag keeps it to one extra no-op drain.
        setTimeout(drain, 0);
      }
      return;
    }
    state.queue.push(callback);
    schedule();
  }
  queueMicrotask.__sevynMicrotaskModule = true;
  return { queueMicrotask };
}

// NativeReactNativeFeatureFlagsCxx: the full vendored flag surface
// (88 getters). Host values win per-flag and are read live on
// every call (the host JSI object exposes all 87 C++ getters;
// commonTestFlagWithoutNativeImplementation has no native
// implementation by design). Flags the host does not provide
// answer the vendored JS default from the table below — generated
// from, and conformance-tested against, vendored
// ReactNativeFeatureFlags.js createNativeFlagGetter defaults,
// which match the C++ ReactNativeFeatureFlagsDefaults values.
// The two flags SevynOS flips (cxxNativeAnimatedEnabled,
// useSharedAnimatedBackend) answer the live host values, or
// Sevyn.nativeAnimatedEnabled off-host.
const FEATURE_FLAG_DEFAULTS = {
  commonTestFlag: false,
  commonTestFlagWithoutNativeImplementation: false,
  cdpInteractionMetricsEnabled: false,
  cxxNativeAnimatedEnabled: false,
  defaultTextToOverflowHidden: true,
  disableEarlyViewCommandExecution: false,
  disableImageViewPreallocationAndroid: false,
  disableMountItemReorderingAndroid: false,
  disableSubviewClippingAndroid: false,
  disableTextLayoutManagerCacheAndroid: false,
  disableViewPreallocationAndroid: false,
  enableAccessibilityOrder: false,
  enableAccumulatedUpdatesInRawPropsAndroid: false,
  enableAndroidTextMeasurementOptimizations: false,
  enableBridgelessArchitecture: true,
  enableBufferedCallInvoker: true,
  enableCppPropsIteratorSetter: false,
  enableCustomFocusSearchOnClippedElementsAndroid: true,
  enableDestroyShadowTreeRevisionAsync: false,
  enableDoubleMeasurementFixAndroid: false,
  enableEagerRootViewAttachment: false,
  enableExclusivePropsUpdateAndroid: false,
  enableFabricCommitBranching: false,
  enableFabricLogs: false,
  enableFlexboxAutoMinSizeInStrictMode: false,
  enableFontScaleChangesUpdatingLayout: true,
  enableIOSCompressedTextFrameAdjustment: false,
  enableIOSTextBaselineOffsetPerLine: false,
  enableIOSViewClipToPaddingBox: false,
  enableImagePrefetchingAndroid: false,
  enableImageTransparentTintColor: false,
  enableImmediateUpdateModeForContentOffsetChanges: false,
  enableImperativeEvents: false,
  enableImperativeFocus: false,
  enableInteropViewManagerClassLookUpOptimizationIOS: false,
  enableIntersectionObserverByDefault: false,
  enableKeyEvents: false,
  enableLayoutAnimationsOnAndroid: false,
  enableLayoutAnimationsOnIOS: true,
  enableModuleArgumentNSNullConversionIOS: false,
  enableMountingCoordinatorPullModelAndroid: false,
  enableMutationObserverByDefault: false,
  enableNativeCSSParsing: false,
  enablePreparedTextLayout: false,
  enablePropsUpdateReconciliationAndroid: false,
  enableResizeObserverByDefault: false,
  enableSwiftUIBasedFilters: false,
  enableViewCulling: false,
  enableViewRecycling: false,
  enableViewRecyclingForImage: true,
  enableViewRecyclingForScrollView: false,
  enableViewRecyclingForText: true,
  enableViewRecyclingForView: true,
  enableVirtualViewContainerStateExperimental: false,
  fixDifferentiatorParentTagForUnflattenCase: true,
  fixMappingOfEventPrioritiesBetweenFabricAndReact: false,
  fixYogaFlexBasisFitContentInMainAxis: false,
  fuseboxAssertSingleHostState: true,
  fuseboxEnabledRelease: false,
  fuseboxFrameRecordingEnabled: false,
  fuseboxScreenshotCaptureEnabled: true,
  fuseboxWebSocketEventsEnabled: false,
  optimizedAnimatedPropUpdates: false,
  overrideBySynchronousMountPropsAtMountingAndroid: true,
  perfIssuesEnabled: false,
  perfMonitorV2Enabled: false,
  preparedTextCacheSize: 200,
  preventShadowTreeCommitExhaustion: false,
  redBoxV2Android: false,
  redBoxV2IOS: false,
  shouldPressibilityUseW3CPointerEventsForHover: false,
  shouldTriggerResponderTransferOnScrollAndroid: false,
  skipActivityIdentityAssertionOnHostPause: false,
  syncAndroidClipBoundsWithOverflow: false,
  traceTurboModulePromiseRejectionsOnAndroid: false,
  updateRuntimeShadowNodeReferencesOnCommit: false,
  updateRuntimeShadowNodeReferencesOnCommitThread: false,
  useAlwaysAvailableJSErrorHandling: false,
  useFabricInterop: true,
  useNativeViewConfigsInBridgelessMode: false,
  useNestedScrollViewAndroid: false,
  useSharedAnimatedBackend: false,
  useTraitHiddenOnAndroid: false,
  useTurboModuleInterop: false,
  viewCullingOutsetRatio: 0,
  viewTransitionEnabled: false,
  viewTransitionUseHardwareBitmapAndroid: false,
  virtualViewPrerenderRatio: 5,
};
function featureFlagsModule(hostModule) {
  const h = host();
  const animatedOn = !!(h && h.nativeAnimatedEnabled);
  const mod = {};
  for (const name of Object.keys(FEATURE_FLAG_DEFAULTS)) {
    const fallback =
      name === "cxxNativeAnimatedEnabled" || name === "useSharedAnimatedBackend"
        ? animatedOn
        : FEATURE_FLAG_DEFAULTS[name];
    mod[name] = () => {
      if (hostModule && typeof hostModule[name] === "function") {
        const value = hostModule[name]();
        if (typeof value === typeof fallback) return value;
      }
      return fallback;
    };
  }
  return mod;
}

// NativeDOMCxx / SevynMaps host-module shape validation: the full
// spec surface, not one entry point. A half-built host module is
// rejected whole (DOM: optional get() answers null and the
// vendored fallback runs; Maps: loud unknown-module proxy) rather
// than passing through to throw at first real use. DOM method
// list is the vendored NativeDOM Spec interface; getElementById
// and linkRootNode are optional in the spec, so they are only
// required to be functions when present.
const NATIVE_DOM_METHODS = [
  "compareDocumentPosition",
  "getChildNodes",
  "getParentNode",
  "isConnected",
  "getBorderWidth",
  "getBoundingClientRect",
  "getInnerSize",
  "getScrollPosition",
  "getScrollSize",
  "getTagName",
  "getTextContent",
  "hasPointerCapture",
  "releasePointerCapture",
  "setPointerCapture",
  "getOffset",
  "measure",
  "measureInWindow",
  "measureLayout",
  "setNativeProps",
];
const NATIVE_DOM_OPTIONAL_METHODS = ["getElementById", "linkRootNode"];
function validateNativeDOMModule(mod) {
  if (!mod || typeof mod !== "object") return null;
  for (const name of NATIVE_DOM_METHODS) if (typeof mod[name] !== "function") return null;
  for (const name of NATIVE_DOM_OPTIONAL_METHODS)
    if (mod[name] !== undefined && typeof mod[name] !== "function") return null;
  return mod;
}
const SEVYN_MAPS_METHODS = [
  "setCamera",
  "setMarkers",
  "setRoute",
  "getCamera",
  "coordinateForPoint",
  "pointForCoordinate",
];
function validateSevynMapsModule(mod) {
  if (!mod || typeof mod !== "object") return null;
  for (const name of SEVYN_MAPS_METHODS) if (typeof mod[name] !== "function") return null;
  return mod;
}

// ------------------------------------------------------------------
// UIManager (JS export + turbo spec share this factory): measure
// family over the renderer's measureInstance, layout-animation
// forwarding, view-manager config from the hosted-component
// registry, JS-responder tracking, and the paper mount APIs
// (createView/updateView/setChildren/manageChildren/lazilyLoadView)
// against the real renderer tree when deps.paper* are wired
// (react-native.js), or an in-core paper tree with the same
// parent/children/props semantics on surfaces without a renderer
// (Metro turbo registry) — never a silent no-op mount.
function createUIManager(deps) {
  const d = deps || {};
  let jsResponderTag = null;
  const paperViews = new Map();
  const accessibilityEvents = [];
  function measureRaw(node, cb) {
    if (typeof d.measureInstance === "function" && d.measureInstance(node, cb))
      return true;
    const view = paperViews.get(
      node && typeof node === "object" ? node._nativeTag : node,
    );
    if (view && cb) {
      const st = (view.props && view.props.style) || {};
      let pageX = 0,
        pageY = 0,
        cur = view;
      while (cur) {
        const cs = (cur.props && cur.props.style) || {};
        pageX += Number(cs.left) || 0;
        pageY += Number(cs.top) || 0;
        cur = cur.parent;
      }
      cb(
        Number(st.left) || 0,
        Number(st.top) || 0,
        Number(st.width) || 0,
        Number(st.height) || 0,
        pageX,
        pageY,
      );
      return true;
    }
    return false;
  }
  function paperView(tag) {
    return paperViews.get(tag) || null;
  }
  const UIManager = {
    getConstants() {
      const names = d.hostComponents ? Array.from(d.hostComponents) : [];
      const constants = {
        ViewManagerNames: names,
        AccessibilityEventTypes: {
          typeViewClicked: 1,
          typeViewFocused: 8,
          typeViewAccessibilityFocused: 32768,
        },
      };
      names.forEach((name) => {
        constants[name] = { Commands: {}, Constants: {} };
      });
      return constants;
    },
    hasViewManagerConfig(name) {
      return d.hostComponents ? d.hostComponents.has(name) : false;
    },
    getViewManagerConfig(name) {
      if (!UIManager.hasViewManagerConfig(name)) return undefined;
      return { Commands: {}, Constants: {}, NativeProps: {} };
    },
    getConstantsForViewManager(name) {
      const config = UIManager.getViewManagerConfig(name);
      return config ? config.Constants : undefined;
    },
    getDefaultEventTypes() {
      return ["topChange", "topFocus", "topBlur", "topLayout", "topPress", "topScroll"];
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
      const view = paperView(node && typeof node === "object" ? node._nativeTag : node);
      const parent =
        (node && typeof node === "object" ? node.parent : null) || (view && view.parent);
      if (!parent) {
        if (measureRaw(node, (x, y, w, h) => onSuccess && onSuccess(x, y, w, h))) return;
        if (onFail)
          onFail(new Error("UIManager.measureLayoutRelativeToParent: not measurable"));
        return;
      }
      UIManager.measureLayout(
        node,
        parent._nativeTag != null ? parent._nativeTag : parent,
        onFail,
        onSuccess,
      );
    },
    viewIsDescendantOf(node, ancestor, cb) {
      const start =
        paperView(node && typeof node === "object" ? node._nativeTag : node) ||
        (node && typeof node === "object" ? node : null);
      let current = start ? start.parent : null;
      while (current) {
        if (
          current === ancestor ||
          current._nativeTag === ancestor ||
          current.yogaId === ancestor
        ) {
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
      const view = paperView(node && typeof node === "object" ? node._nativeTag : node);
      if (view && cb) {
        const px = point ? point[0] : 0,
          py = point ? point[1] : 0;
        let found = null;
        const walk = (v, ox, oy) => {
          const st = (v.props && v.props.style) || {};
          const x = ox + (Number(st.left) || 0),
            y = oy + (Number(st.top) || 0),
            w = Number(st.width) || 0,
            h = Number(st.height) || 0;
          if (px < x || py < y || px >= x + w || py >= y + h) return;
          // pointerEvents hit-test semantics: "none" removes the
          // subtree, "box-none" skips self but not children,
          // "box-only" hits self and stops descending.
          const pe = v.props && v.props.pointerEvents;
          if (pe === "none") return;
          if (v !== view && pe !== "box-none") found = { tag: v._nativeTag, x, y, w, h };
          if (pe === "box-only") return;
          (v.children || []).forEach((c) => walk(c, x, y));
        };
        walk(view, 0, 0);
        if (found) cb(found.tag, found.x, found.y, found.w, found.h);
        else cb(null, 0, 0, 0, 0);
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
      const view = paperView(tag);
      if (view && (commandId === "focus" || commandId === "blur")) {
        view._focused = commandId === "focus";
        return;
      }
      throw unsupportedError(
        "UIManager.dispatchViewManagerCommand('" + String(commandId) + "')",
      );
    },
    configureNextLayoutAnimation(config, onEnd, onFail) {
      // Vendored signature: (config, onAnimationDidEnd,
      // onAnimationDidFail). Failure is reported through onFail
      // when the caller provided one (RN semantics), else loud.
      if (!config || typeof config !== "object") {
        const err = new Error(
          "UIManager.configureNextLayoutAnimation: config object required",
        );
        if (typeof onFail === "function") {
          onFail(err);
          return;
        }
        throw err;
      }
      if (d.layoutAnimation) {
        d.layoutAnimation.configureNext(config, onEnd, onFail);
        return;
      }
      const err = unsupportedError(
        "UIManager.configureNextLayoutAnimation — no layout-animation surface here",
      );
      if (typeof onFail === "function") {
        onFail(err);
        return;
      }
      throw err;
    },
    setLayoutAnimationEnabledExperimental(enabled) {
      if (d.layoutAnimation) d.layoutAnimation.setEnabled(enabled);
      else
        warnUnsupported(
          "UIManager.setLayoutAnimationEnabledExperimental — no layout-animation surface here",
        );
    },
    focus(tag) {
      if (typeof d.dispatchCommand === "function" && d.dispatchCommand(tag, "focus", []))
        return;
      const view = paperView(tag);
      if (view) {
        view._focused = true;
        return;
      }
      warnUnsupported("UIManager.focus — node not focusable on this surface");
    },
    blur(tag) {
      if (typeof d.dispatchCommand === "function" && d.dispatchCommand(tag, "blur", []))
        return;
      const view = paperView(tag);
      if (view) {
        view._focused = false;
        return;
      }
      warnUnsupported("UIManager.blur — node not focusable on this surface");
    },
    sendAccessibilityEvent(tag, eventType) {
      accessibilityEvents.push({ tag, eventType });
      if (typeof d.sendAccessibilityEvent === "function") {
        d.sendAccessibilityEvent(tag, eventType);
        return;
      }
      const view = paperView(tag);
      if (view && (eventType === 8 || eventType === 32768)) view._focused = true;
      DeviceEventEmitter.emit("accessibilityEvent", { tag, eventType });
    },
    createView(tag, viewName, rootTag, props) {
      if (typeof d.paperCreateView === "function") {
        d.paperCreateView(tag, viewName, rootTag, props);
      }
      const existing = paperViews.get(tag);
      if (existing) {
        existing.props = Object.assign({}, existing.props, props || {});
        return;
      }
      paperViews.set(tag, {
        _nativeTag: tag,
        type: viewName,
        rootTag,
        props: props || {},
        children: [],
        parent: null,
      });
    },
    updateView(tag, viewName, props) {
      if (typeof d.paperUpdateView === "function")
        d.paperUpdateView(tag, viewName, props);
      const view = paperViews.get(tag);
      if (!view && typeof d.paperUpdateView !== "function")
        throw new Error("UIManager.updateView: unknown reactTag " + tag);
      if (view) view.props = Object.assign({}, view.props, props || {});
    },
    setChildren(containerTag, reactTags) {
      if (typeof d.paperSetChildren === "function")
        d.paperSetChildren(containerTag, reactTags);
      const parent = paperViews.get(containerTag);
      if (!parent) {
        if (typeof d.paperSetChildren === "function") return;
        throw new Error("UIManager.setChildren: unknown containerTag " + containerTag);
      }
      const next = (reactTags || []).map((tag) => {
        const child = paperViews.get(tag);
        if (!child) throw new Error("UIManager.setChildren: unknown reactTag " + tag);
        return child;
      });
      for (const child of parent.children) if (!next.includes(child)) child.parent = null;
      parent.children = next;
      next.forEach((child) => {
        child.parent = parent;
      });
    },
    manageChildren(containerTag, moveFrom, moveTo, addTags, addAt, removeAt) {
      if (typeof d.paperManageChildren === "function")
        d.paperManageChildren(containerTag, moveFrom, moveTo, addTags, addAt, removeAt);
      const parent = paperViews.get(containerTag);
      if (!parent) {
        if (typeof d.paperManageChildren === "function") return;
        throw new Error("UIManager.manageChildren: unknown containerTag " + containerTag);
      }
      for (const i of Array.from(removeAt || []).sort((a, b) => b - a)) {
        const child = parent.children[i];
        if (child) {
          parent.children.splice(i, 1);
          child.parent = null;
          paperViews.delete(child._nativeTag);
        }
      }
      const moves = (moveFrom || [])
        .map((from, i) => ({ child: parent.children[from], to: (moveTo || [])[i] }))
        .filter((m) => m.child);
      for (const m of moves) {
        const i = parent.children.indexOf(m.child);
        if (i >= 0) parent.children.splice(i, 1);
      }
      for (const m of moves.sort((a, b) => a.to - b.to))
        parent.children.splice(
          Math.max(0, Math.min(m.to, parent.children.length)),
          0,
          m.child,
        );
      (addTags || []).forEach((tag, i) => {
        const child = paperViews.get(tag);
        if (!child) throw new Error("UIManager.manageChildren: unknown reactTag " + tag);
        if (child.parent) {
          const j = child.parent.children.indexOf(child);
          if (j >= 0) child.parent.children.splice(j, 1);
        }
        child.parent = parent;
        parent.children.splice(
          Math.max(
            0,
            Math.min(
              (addAt || [])[i] != null ? addAt[i] : parent.children.length,
              parent.children.length,
            ),
          ),
          0,
          child,
        );
      });
    },
    lazilyLoadView(name) {
      if (!UIManager.hasViewManagerConfig(name))
        throw unsupportedError(
          "UIManager.lazilyLoadView('" + String(name) + "') — no such view manager",
        );
      return UIManager.getViewManagerConfig(name);
    },
    _jsResponderTag: () => jsResponderTag,
    _paperViews: paperViews,
    _accessibilityEvents: accessibilityEvents,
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
  // Wave D real-or-null: device identity fields come from host
  // signals (Sevyn.brand/model/manufacturer/release/serial/
  // fingerprint) or are null — never fabricated strings. The
  // Android-shaped fields (Brand/Model/Release/Serial/
  // Fingerprint/Manufacturer) and iOS-shaped fields share the
  // same host truth.
  const field = (name) => (h && typeof h[name] === "string" && h[name] ? h[name] : null);
  return {
    isTesting: !!(h && h.isTesting === true),
    isDisableAnimations: !!(h && h.reduceMotion === true),
    reactNativeVersion: { major: 0, minor: 88, patch: 1, prerelease: null },
    forceTouchAvailable: false,
    osVersion:
      typeof version === "number" || typeof version === "string" ? String(version) : null,
    systemName: "SevynOS",
    interfaceIdiom: isPad ? "pad" : isTV ? "tv" : "desktop",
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
  registerBlob,
  blobBytes,
  blobModule,
  registerCallableModule,
  getCallableModule,
  createPressability,
  createUIManager,
  createCookieJar,
  sharedCookieJar,
  idleCallbacksModule,
  microtasksModule,
  featureFlagsModule,
  FEATURE_FLAG_DEFAULTS,
  NATIVE_DOM_METHODS,
  validateNativeDOMModule,
  SEVYN_MAPS_METHODS,
  validateSevynMapsModule,
  hostDimensions,
  hostPlatformConstants,
  hostTurboModule,
  warnUnsupported,
};
