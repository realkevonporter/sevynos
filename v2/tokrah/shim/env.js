// SevynOS M6 — environment glue for Tokrah under the SevynOS host.
//
// Tokrah is a real React Native + Expo app: it expects the RN runtime
// globals (fetch, XMLHttpRequest, console, timers, performance,
// TextEncoder, URL, crypto.getRandomValues). The v2 host provides
// Sevyn.* + setTimeout/setImmediate only, so this module installs the
// rest before Tokrah loads.
//
// Transport: XHR/fetch go through the `sevyn net fetch` CLI verb
// (raw sockets + OpenSSL TLS in sevyn.c) via Sevyn.exec when running on the
// real host — the ONLY network path an app has (cli.exec permission).
// Under Node (the mock harness) the harness installs
// globalThis.__sevynHttpRequest (Node http/https) before the bundle
// loads; this file never references Node builtins, so Metro can bundle
// it for Hermes. WebSocket is provided by the host: the
// `WebSocket` global in sevyn-rn-host.cc (host WebSocket
// client, wss:// via the verified TLS transport).
// engine.io-client starts on XHR polling and upgrades to
// the real WebSocket transport when the server supports
// it; when it does not, it stays on polling.
(function () {
  const isNode =
    typeof process !== "undefined" && process.versions && process.versions.node;
  const hasSevyn =
    typeof Sevyn !== "undefined" && Sevyn && typeof Sevyn.exec === "function";

  // B1b: SevynOS IS bridgeless — there is no BatchedBridge, no
  // native-module queue. The real registerCallableModule calls
  // global.RN$registerCallableModule whenever this is true, and
  // setUpTimers keeps the host's timers instead of replacing them
  // with JSTimers (whose NativeTiming never fires here — without
  // this flag every setTimeout in the bundle is dead and the app
  // never mounts). Same block as v2/app-build/env.js; the Fabric
  // host (sevyn-fabric.cc) assumes env.js sets it.
  globalThis.RN$Bridgeless = true;

  // B1b: the bridgeless contract — the real registerCallableModule
  // calls global.RN$registerCallableModule whenever RN$Bridgeless
  // is true, and AppRegistry calls it at load, so EVERY Metro
  // bundle needs the global to exist. The Fabric runtime installs
  // a native one before the bundle evaluates; this fallback only
  // applies when no native one exists (the harness), and stores
  // the factories in a JS-side registry. Without this, the bundle
  // throws "undefined is not a function" at AppRegistry load.
  if (typeof globalThis.RN$registerCallableModule !== "function") {
    const sevynCallableModules = {};
    globalThis.RN$registerCallableModule = (name, factory) => {
      if (typeof name !== "string" || typeof factory !== "function") {
        throw new Error(
          "registerCallableModule requires a string name and a function factory",
        );
      }
      sevynCallableModules[name] = factory;
    };
  }

  // The Expo native runtime installs `globalThis.expo` (modules
  // registry + the native EventEmitter base class). expo-modules-core
  // reads it at load (`globalThis.expo.EventEmitter`). On the SevynOS
  // host there is no native runtime, so install a minimal stand-in:
  // no modules, and a no-op EventEmitter base class for the modules
  // that subclass it.
  if (!globalThis.expo) {
    class SevynExpoEventEmitter {
      constructor() {}
      addListener() {
        return { remove() {} };
      }
      removeListener() {}
      removeAllListeners() {}
      emit() {}
      listeners() {
        return [];
      }
    }
    globalThis.expo = { modules: {}, EventEmitter: SevynExpoEventEmitter };
  }

  // ErrorUtils: React Native's error-guard polyfill
  // (@react-native/js-polyfills/error-guard.js) installs a global
  // `ErrorUtils` before any module loads; the vendored
  // Libraries/vendor/core/ErrorUtils.js just re-exports that global
  // (`export default global.ErrorUtils`). Nothing installs it on the
  // SevynOS host, so setUpErrorHandling.js throws at load
  // (`ErrorUtils.setGlobalHandler` on undefined). Install the same
  // shape here: the default handler rethrows, setGlobalHandler
  // replaces it (setUpErrorHandling wires ExceptionsManager in), and
  // the guard helpers mirror the polyfill.
  if (!globalThis.ErrorUtils) {
    let _inGuard = 0;
    let _globalHandler = (e) => {
      throw e;
    };
    const ErrorUtils = {
      setGlobalHandler(fun) {
        _globalHandler = fun;
      },
      getGlobalHandler() {
        return _globalHandler;
      },
      reportError(error) {
        if (_globalHandler) _globalHandler(error, false);
      },
      reportFatalError(error) {
        if (_globalHandler) _globalHandler(error, true);
      },
      applyWithGuard(fun, context, args) {
        try {
          _inGuard++;
          return fun.apply(context, args);
        } catch (e) {
          ErrorUtils.reportError(e);
        } finally {
          _inGuard--;
        }
        return null;
      },
      applyWithGuardIfNeeded(fun, context, args) {
        if (ErrorUtils.inGuard()) {
          return fun.apply(context, args);
        }
        return ErrorUtils.applyWithGuard(fun, context, args);
      },
      inGuard() {
        return !!_inGuard;
      },
      guard(fun, name, context) {
        if (typeof fun !== "function") {
          return null;
        }
        const guardName = name || fun.name || "<generated guard>";
        function guarded(...args) {
          return ErrorUtils.applyWithGuard(fun, context || this, args, null, guardName);
        }
        return guarded;
      },
    };
    globalThis.ErrorUtils = ErrorUtils;
  }

  // console: the host's console (if any) writes to the serial; fall
  // back to Sevyn.log so Tokrah's logging never throws.
  if (typeof console === "undefined" || !console.log) {
    globalThis.console = {
      log: (...a) => hasSevyn && Sevyn.log("[tokrah] " + a.map(String).join(" ")),
      info: (...a) => hasSevyn && Sevyn.log("[tokrah] " + a.map(String).join(" ")),
      warn: (...a) => hasSevyn && Sevyn.log("[tokrah:warn] " + a.map(String).join(" ")),
      error: (...a) => hasSevyn && Sevyn.log("[tokrah:error] " + a.map(String).join(" ")),
      debug: () => {},
    };
  }

  // Timers: the host installs setTimeout/setImmediate only. Tokrah
  // (and React) use setInterval + queueMicrotask + requestAnimationFrame.
  if (typeof setInterval === "undefined") {
    globalThis.setInterval = (fn, ms, ...args) => {
      let alive = true;
      const id = { __sevynInterval: true };
      const tick = () => {
        if (!alive) return;
        fn(...args);
        if (alive) id._t = setTimeout(tick, ms);
      };
      id._t = setTimeout(tick, ms);
      id.__cancel = () => {
        alive = false;
        clearTimeout(id._t);
      };
      return id;
    };
    globalThis.clearInterval = (id) => {
      if (id && id.__cancel) id.__cancel();
      else if (typeof clearTimeout === "function") clearTimeout(id);
    };
  }
  // Capture the native Promise before any polyfill can replace it:
  // rn-core's NativeMicrotasksCxx fallback drains its queue through
  // this constructor for real microtask ordering. The shim below is
  // marked so rn-core never mistakes it for a native channel (it
  // closes over the live global Promise, which the
  // promise/setimmediate polyfill would route back through
  // setImmediate -> global queueMicrotask — the Tokrah build46
  // black-window recursion).
  if (typeof Promise === "function" && !globalThis.__sevynNativePromise) {
    globalThis.__sevynNativePromise = Promise;
  }
  if (typeof queueMicrotask === "undefined") {
    const sevynQueueMicrotaskShim = (fn) =>
      globalThis.__sevynNativePromise.resolve().then(fn);
    sevynQueueMicrotaskShim.__sevynQueueMicrotaskShim = true;
    globalThis.queueMicrotask = sevynQueueMicrotaskShim;
  }
  if (typeof requestAnimationFrame === "undefined") {
    globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 16);
    globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  }
  if (typeof performance === "undefined" || !performance.now) {
    globalThis.performance = { now: () => Date.now() };
  }
  if (typeof TextEncoder === "undefined") {
    globalThis.TextEncoder = function TextEncoder() {};
    TextEncoder.prototype.encode = (s) => {
      const str = String(s);
      const bytes = [];
      for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        if (c < 0x80) bytes.push(c);
        else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
        else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
      return new Uint8Array(bytes);
    };
  }
  if (typeof TextDecoder === "undefined") {
    globalThis.TextDecoder = function TextDecoder() {};
    TextDecoder.prototype.decode = (buf) => {
      const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
      let s = "";
      for (let i = 0; i < b.length; i++) {
        const c = b[i];
        if (c < 0x80) s += String.fromCharCode(c);
        else if ((c & 0xe0) === 0xc0)
          s += String.fromCharCode(((c & 0x1f) << 6) | (b[++i] & 0x3f));
        else
          s += String.fromCharCode(
            ((c & 0x0f) << 12) | ((b[++i] & 0x3f) << 6) | (b[++i] & 0x3f),
          );
      }
      return s;
    };
  }
  if (typeof crypto === "undefined" || !crypto.getRandomValues) {
    // S1 fake-success purge (2026-12-18): NO Math.random fallback.
    // Predictable bytes that look like a CSPRNG are worse than a
    // loud failure. Until the host exposes a real CSPRNG verb,
    // getRandomValues throws ERR_SEVYNOS_UNSUPPORTED.
    globalThis.crypto = {
      getRandomValues: () => {
        const error = new Error(
          "[SevynOS unsupported] crypto.getRandomValues() has no CSPRNG on this host; refusing Math.random fallback",
        );
        error.code = "ERR_SEVYNOS_UNSUPPORTED";
        throw error;
      },
    };
  }

  // URL + URLSearchParams: Hermes has neither; expo-router calls
  // `new URLSearchParams()` at module load (route state) and `new
  // URL(url)` while routing. Node has both natively, so the guards
  // keep the harness on the real ones. This is a small subset — the
  // WHATWG surface the bundle touches (parse + origin/hostname/path/
  // searchParams + the params get/set/append/entries) — not a full
  // implementation.
  // Install Sevyn's URL classes unconditionally (not only when the
  // globals are absent) and non-configurably: the vendored setUpXHR
  // polyfills global URL/URLSearchParams from Libraries/Blob/URL.js,
  // whose URL.validateBaseUrl only accepts http(s)/ftp bases, so
  // `new URL(href, 'file:')` (expo-router's route parser) throws
  // "Invalid base URL: file:". SevynURL handles the file: base.
  // Non-configurable stops setUpXHR's polyfillObjectProperty from
  // overwriting it (it skips non-configurable properties).
  {
    class SevynURLSearchParams {
      constructor(init) {
        this._pairs = [];
        if (init == null) return;
        if (typeof init === "string") {
          const q = init.charAt(0) === "?" ? init.slice(1) : init;
          if (!q) return;
          for (const part of q.split("&")) {
            if (!part) continue;
            const eq = part.indexOf("=");
            const rawK = eq < 0 ? part : part.slice(0, eq);
            const rawV = eq < 0 ? "" : part.slice(eq + 1);
            this._pairs.push([this._dec(rawK), this._dec(rawV)]);
          }
        } else if (Array.isArray(init)) {
          for (const pair of init) this._pairs.push([String(pair[0]), String(pair[1])]);
        } else if (typeof init === "object") {
          if (init instanceof SevynURLSearchParams) {
            this._pairs = init._pairs.map((p) => [p[0], p[1]]);
          } else {
            for (const k of Object.keys(init)) this._pairs.push([k, String(init[k])]);
          }
        }
      }
      _dec(s) {
        try {
          return decodeURIComponent(s.replace(/\+/g, " "));
        } catch (e) {
          return s;
        }
      }
      _enc(s) {
        return encodeURIComponent(String(s)).replace(/%20/g, "+");
      }
      append(k, v) {
        this._pairs.push([String(k), String(v)]);
      }
      delete(k) {
        const key = String(k);
        this._pairs = this._pairs.filter((p) => p[0] !== key);
      }
      get(k) {
        const key = String(k);
        for (const p of this._pairs) if (p[0] === key) return p[1];
        return null;
      }
      getAll(k) {
        const key = String(k);
        return this._pairs.filter((p) => p[0] === key).map((p) => p[1]);
      }
      has(k) {
        return this.get(k) !== null;
      }
      set(k, v) {
        const key = String(k);
        const val = String(v);
        let seen = false;
        this._pairs = this._pairs.filter((p) => {
          if (p[0] !== key) return true;
          if (seen) return false;
          seen = true;
          p[1] = val;
          return true;
        });
        if (!seen) this._pairs.push([key, val]);
      }
      get size() {
        return this._pairs.length;
      }
      toString() {
        return this._pairs.map((p) => this._enc(p[0]) + "=" + this._enc(p[1])).join("&");
      }
      forEach(fn, thisArg) {
        for (const p of this._pairs) fn.call(thisArg, p[1], p[0], this);
      }
      keys() {
        return this._pairs.map((p) => p[0]).values();
      }
      values() {
        return this._pairs.map((p) => p[1]).values();
      }
      entries() {
        return this._pairs.map((p) => [p[0], p[1]]).values();
      }
    }
    SevynURLSearchParams.prototype[Symbol.iterator] =
      SevynURLSearchParams.prototype.entries;
    Object.defineProperty(globalThis, "URLSearchParams", {
      value: SevynURLSearchParams,
      writable: true,
      enumerable: true,
      configurable: false,
    });
  }
  {
    class SevynURL {
      constructor(url, base) {
        let input = String(url);
        if (base != null) {
          const b = base instanceof SevynURL ? base : new SevynURL(String(base));
          if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(input)) {
            // Resolve against the base's protocol + host, NOT its
            // origin: origin is the string "null" for non-http(s)
            // schemes (file:), and expo-router parses routes with
            // `new URL(href, 'file:')` — resolving against "null"
            // would produce the invalid URL "null/...".
            const prefix = b.protocol + "//" + b.host;
            if (input.charAt(0) === "/") input = prefix + input;
            else if (input.charAt(0) === "?") input = prefix + b.pathname + input;
            else input = prefix + b.pathname.replace(/\/[^/]*$/, "/") + input;
          }
        }
        const m =
          /^([a-zA-Z][a-zA-Z0-9+.-]*):(?:\/\/([^\/?#]*))?([^?#]*)(\?[^#]*)?(#.*)?$/.exec(
            input,
          );
        if (!m) throw new TypeError("Invalid URL: " + input);
        this.protocol = m[1] + ":";
        const authority = m[2] || "";
        this.pathname = m[3] || "/";
        this.search = m[4] || "";
        this.hash = m[5] || "";
        const at = authority.lastIndexOf("@");
        const hostport = at >= 0 ? authority.slice(at + 1) : authority;
        const colon = hostport.lastIndexOf(":");
        if (colon > 0 && /^[0-9]+$/.test(hostport.slice(colon + 1))) {
          this.hostname = hostport.slice(0, colon);
          this.port = hostport.slice(colon + 1);
        } else {
          this.hostname = hostport;
          this.port = "";
        }
        this.host = this.port ? this.hostname + ":" + this.port : this.hostname;
        this.origin =
          this.protocol === "http:" || this.protocol === "https:"
            ? this.protocol + "//" + this.host
            : "null";
        this.href =
          this.protocol + "//" + authority + this.pathname + this.search + this.hash;
        this.searchParams = new globalThis.URLSearchParams(
          this.search.charAt(0) === "?" ? this.search.slice(1) : this.search,
        );
      }
      toString() {
        return this.href;
      }
      toJSON() {
        return this.href;
      }
    }
    Object.defineProperty(globalThis, "URL", {
      value: SevynURL,
      writable: true,
      enumerable: true,
      configurable: false,
    });
  }

  // DOMException: Hermes has none; livekit-client subclasses it at
  // module load (`class DeferrableMapAbortError extends DOMException`)
  // and constructs it for WebRTC errors. A minimal Error subclass
  // with the (message, name) constructor is enough.
  if (typeof DOMException === "undefined") {
    class SevynDOMException extends Error {
      constructor(message, name) {
        super(message == null ? "" : String(message));
        this.name = name == null ? "Error" : String(name);
        this.message = message == null ? "" : String(message);
      }
    }
    globalThis.DOMException = SevynDOMException;
  }

  // Intl: Hermes has none. Tokrah uses NumberFormat (compact counts,
  // currency, grouped decimals) and DateTimeFormat (dateStyle /
  // timeStyle) at module load and in feed/event renders, so a
  // missing Intl is a hard crash on the home feed, not a cosmetic
  // gap. Minimal en-US-only implementation of the observed surface.
  if (typeof Intl === "undefined") {
    const CURRENCY_SYMBOLS = {
      USD: "$",
      EUR: "€",
      GBP: "£",
      JPY: "¥",
      CAD: "$",
      AUD: "$",
      CHF: "CHF ",
      CNY: "¥",
      INR: "₹",
    };
    function groupInt(intPart) {
      return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    }
    function trimZeros(frac, minFrac) {
      while (frac.length > minFrac && frac.endsWith("0")) frac = frac.slice(0, -1);
      return frac;
    }
    function formatDecimal(num, minFrac, maxFrac) {
      const neg = num < 0 || Object.is(num, -0);
      const fixed = Math.abs(num).toFixed(maxFrac);
      let parts = fixed.split(".");
      let intPart = groupInt(parts[0]);
      let fracPart = parts.length > 1 ? parts[1] : "";
      fracPart = trimZeros(fracPart, minFrac);
      let out = intPart;
      if (fracPart.length > 0) out += "." + fracPart;
      else if (minFrac > 0) out += "." + "0".repeat(minFrac);
      return (neg ? "-" : "") + out;
    }
    function SevynNumberFormat(locales, options) {
      // Intl constructors are callable without `new` (spec); a plain
      // call used to run sloppy-mode and return undefined, crashing
      // Tokrah's Events screen on mount (2026-12-10).
      if (!(this instanceof SevynNumberFormat)) {
        return new SevynNumberFormat(locales, options);
      }
      const opts = options || {};
      this._notation = opts.notation || "standard";
      this._style = opts.style || "decimal";
      this._currency = opts.currency || "USD";
      this._minFrac =
        opts.minimumFractionDigits != null
          ? opts.minimumFractionDigits
          : this._style === "currency"
            ? 2
            : 0;
      this._maxFrac =
        opts.maximumFractionDigits != null
          ? opts.maximumFractionDigits
          : this._style === "currency"
            ? 2
            : 3;
      void locales;
    }
    SevynNumberFormat.prototype.format = function (value) {
      const num = Number(value);
      if (!Number.isFinite(num)) return String(value);
      if (this._notation === "compact") {
        const abs = Math.abs(num);
        const units = [
          [1e12, "T"],
          [1e9, "B"],
          [1e6, "M"],
          [1e3, "K"],
        ];
        for (const pair of units) {
          if (abs >= pair[0]) {
            const scaled = num / pair[0];
            const fixed = Math.abs(scaled).toFixed(this._maxFrac);
            const frac = trimZeros(fixed.indexOf(".") >= 0 ? fixed.split(".")[1] : "", 0);
            const intPart = fixed.split(".")[0];
            return (num < 0 ? "-" : "") + intPart + (frac ? "." + frac : "") + pair[1];
          }
        }
        return formatDecimal(num, 0, this._maxFrac);
      }
      const body = formatDecimal(num, this._minFrac, this._maxFrac);
      if (this._style === "currency") {
        const symbol = CURRENCY_SYMBOLS[this._currency] || this._currency + " ";
        return body.charAt(0) === "-" ? "-" + symbol + body.slice(1) : symbol + body;
      }
      return body;
    };
    SevynNumberFormat.prototype.resolvedOptions = function () {
      return {
        locale: "en-US",
        notation: this._notation,
        style: this._style,
        currency: this._currency,
        minimumFractionDigits: this._minFrac,
        maximumFractionDigits: this._maxFrac,
      };
    };
    const MONTHS_SHORT = [
      "Jan",
      "Feb",
      "Mar",
      "Apr",
      "May",
      "Jun",
      "Jul",
      "Aug",
      "Sep",
      "Oct",
      "Nov",
      "Dec",
    ];
    const MONTHS_LONG = [
      "January",
      "February",
      "March",
      "April",
      "May",
      "June",
      "July",
      "August",
      "September",
      "October",
      "November",
      "December",
    ];
    const DAYS_LONG = [
      "Sunday",
      "Monday",
      "Tuesday",
      "Wednesday",
      "Thursday",
      "Friday",
      "Saturday",
    ];
    function SevynDateTimeFormat(locales, options) {
      if (!(this instanceof SevynDateTimeFormat)) {
        return new SevynDateTimeFormat(locales, options);
      }
      const opts = options || {};
      this._dateStyle = opts.dateStyle || null;
      this._timeStyle = opts.timeStyle || null;
      this._utc = opts.timeZone === "UTC";
      this._weekday = opts.weekday || null;
      this._month = opts.month || null;
      this._day = opts.day || null;
      this._year = opts.year || null;
      this._hour = opts.hour || null;
      this._minute = opts.minute || null;
      this._second = opts.second || null;
      this._hour12 = opts.hour12 !== false;
      void locales;
    }
    SevynDateTimeFormat.prototype.format = function (date) {
      const d = date instanceof Date ? date : new Date(date);
      const g = this._utc
        ? function (name) {
            return d["getUTC" + name]();
          }
        : function (name) {
            return d["get" + name]();
          };
      const month = g("Month");
      const dayNum = g("Date");
      const yearNum = g("FullYear");
      const weekdayNum = g("Day");
      let hourNum = g("Hours");
      const minuteNum = g("Minutes");
      const secondNum = g("Seconds");
      const pad2 = function (n) {
        return (n < 10 ? "0" : "") + n;
      };
      let datePart = "";
      const style = this._dateStyle;
      if (style === "full")
        datePart =
          DAYS_LONG[weekdayNum] +
          ", " +
          MONTHS_LONG[month] +
          " " +
          dayNum +
          ", " +
          yearNum;
      else if (style === "long")
        datePart = MONTHS_LONG[month] + " " + dayNum + ", " + yearNum;
      else if (style === "medium")
        datePart = MONTHS_SHORT[month] + " " + dayNum + ", " + yearNum;
      else if (style === "short")
        datePart = month + 1 + "/" + dayNum + "/" + String(yearNum).slice(2);
      else if (this._month || this._day || this._year || this._weekday) {
        const bits = [];
        if (this._weekday)
          bits.push(
            this._weekday === "long"
              ? DAYS_LONG[weekdayNum]
              : DAYS_LONG[weekdayNum].slice(0, 3),
          );
        if (this._month)
          bits.push(this._month === "long" ? MONTHS_LONG[month] : MONTHS_SHORT[month]);
        if (this._day) bits.push(String(dayNum));
        if (this._year) bits.push(String(yearNum));
        datePart = bits.join(" ");
      }
      let timePart = "";
      const tstyle = this._timeStyle;
      if (tstyle || this._hour || this._minute || this._second) {
        let suffix = "";
        if (this._hour12) {
          suffix = hourNum >= 12 ? " PM" : " AM";
          hourNum = hourNum % 12;
          if (hourNum === 0) hourNum = 12;
        }
        const showSeconds = tstyle === "medium" || tstyle === "long" || this._second;
        timePart =
          (this._hour === "2-digit" ? pad2(hourNum) : String(hourNum)) +
          ":" +
          pad2(minuteNum) +
          (showSeconds ? ":" + pad2(secondNum) : "") +
          suffix;
      }
      if (datePart && timePart) return datePart + ", " + timePart;
      return datePart || timePart;
    };
    SevynDateTimeFormat.prototype.resolvedOptions = function () {
      return {
        locale: "en-US",
        dateStyle: this._dateStyle,
        timeStyle: this._timeStyle,
        timeZone: this._utc ? "UTC" : undefined,
      };
    };
    globalThis.Intl = {
      NumberFormat: SevynNumberFormat,
      DateTimeFormat: SevynDateTimeFormat,
    };
  }

  // ---- HTTP transport + fetch/XHR ----------------------------------
  // One transport serves fetch and XMLHttpRequest. A transport is
  // httpRequest(method, url, headersObject, body) -> Promise of
  // {status, headers, body, statusText?, url?, redirected?}.
  // Request body: a string for text bodies (the historical contract),
  // a Uint8Array for binary bodies (Blob/FormData/ArrayBuffer/view).
  // Response body: a string, or a Uint8Array/ArrayBuffer for exact
  // binary; a string body with bodyEncoding:"latin1" is read as one
  // byte per char code, any other string as UTF-8 text.
  //
  // Host transport: `sevyn net fetch` through the exec bridge.
  // Small NUL-free request bodies ride --data percent-encoded;
  // large/binary request bodies and every response stage through
  // files (stage-append/stage-read base64 chunks, fetch
  // --data-stage/--out-stage), so exact bytes — NUL included,
  // multi-MB included — survive both directions. The CLI follows
  // redirects and reports the final URL on the bytes line, so
  // Response.url/redirected/XHR.responseURL are truthful. Upload
  // and download progress fire per staged chunk (real transfer
  // progress into JS; headers still arrive with the completed
  // transfer, not at header time).
  // Staged cap is 64 MiB each way (CLI-enforced, loud over it).
  // The Node harness (__sevynHttpRequest) may return a Uint8Array
  // body / bodyBytes for exact binary.

  function utf8Encode(str) {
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
  function utf8Decode(bytes) {
    let out = "";
    let i = 0;
    while (i < bytes.length) {
      const b0 = bytes[i];
      let cp = -1;
      let len = 0;
      if (b0 < 0x80) {
        cp = b0;
        len = 1;
      } else if ((b0 & 0xe0) === 0xc0 && b0 >= 0xc2) {
        cp = b0 & 0x1f;
        len = 2;
      } else if ((b0 & 0xf0) === 0xe0) {
        cp = b0 & 0x0f;
        len = 3;
      } else if ((b0 & 0xf8) === 0xf0 && b0 <= 0xf4) {
        cp = b0 & 0x07;
        len = 4;
      }
      if (len === 0 || i + len > bytes.length) {
        out += "�";
        i++;
        continue;
      }
      let valid = true;
      for (let j = 1; j < len; j++) {
        const bj = bytes[i + j];
        if ((bj & 0xc0) !== 0x80) {
          valid = false;
          break;
        }
        cp = (cp << 6) | (bj & 0x3f);
      }
      if (
        !valid ||
        (len === 3 && cp < 0x800) ||
        (len === 4 && (cp < 0x10000 || cp > 0x10ffff)) ||
        (cp >= 0xd800 && cp <= 0xdfff)
      ) {
        out += "�";
        i++;
        continue;
      }
      i += len;
      if (cp < 0x10000) out += String.fromCharCode(cp);
      else {
        cp -= 0x10000;
        out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
      }
    }
    return out;
  }
  function latin1Decode(str) {
    const bytes = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i) & 0xff;
    return bytes;
  }
  function isArrayBuffer(v) {
    return (
      v != null &&
      typeof v === "object" &&
      Object.prototype.toString.call(v) === "[object ArrayBuffer]"
    );
  }
  function viewBytes(v) {
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  }
  function copyBytes(bytes) {
    const out = new Uint8Array(bytes.length);
    out.set(bytes);
    return out;
  }
  function concatBytes(parts) {
    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  }
  function domError(message, name) {
    if (typeof DOMException === "function") return new DOMException(message, name);
    const e = new Error(message);
    e.name = name;
    return e;
  }
  function iteratorOf(items) {
    let i = 0;
    const it = {
      next: function () {
        return i < items.length
          ? { value: items[i++], done: false }
          : { value: undefined, done: true };
      },
    };
    if (typeof Symbol === "function" && Symbol.iterator)
      it[Symbol.iterator] = function () {
        return it;
      };
    return it;
  }
  function emitEvent(target, type, event) {
    const ev = event || {};
    if (!ev.type) ev.type = type;
    if (!ev.target) ev.target = target;
    if (!ev.currentTarget) ev.currentTarget = target;
    const h = target["on" + type];
    if (typeof h === "function") {
      try {
        h.call(target, ev);
      } catch (e) {}
    }
    const list = (target._listeners && target._listeners[type]) || [];
    for (const fn of list.slice()) {
      try {
        fn.call(target, ev);
      } catch (e) {}
    }
    return ev;
  }
  function addEventTargetMethods(proto) {
    proto.addEventListener = function (type, fn) {
      if (typeof fn !== "function") return;
      if (!this._listeners) this._listeners = {};
      const list = (this._listeners[type] = this._listeners[type] || []);
      if (list.indexOf(fn) < 0) list.push(fn);
    };
    proto.removeEventListener = function (type, fn) {
      const list = this._listeners && this._listeners[type];
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    };
    proto.dispatchEvent = function (event) {
      if (!event || !event.type) throw new TypeError("dispatchEvent: no event type");
      emitEvent(this, event.type, event);
      return true;
    };
  }

  // ---- Headers -------------------------------------------------------
  function SevynHeaders(init) {
    this._map = {}; // lowercase name -> [values]
    this._order = []; // lowercase names, first-seen order
    if (init == null) return;
    if (init instanceof SevynHeaders) {
      for (const name of init._order)
        for (const v of init._map[name]) this.append(name, v);
      return;
    }
    if (
      typeof init === "object" &&
      typeof init.forEach === "function" &&
      typeof init.get === "function"
    ) {
      // A foreign Headers (Node/whatwg-fetch): copy via forEach.
      const self = this;
      init.forEach(function (value, name) {
        self.append(name, value);
      });
      return;
    }
    if (
      typeof init === "object" &&
      typeof Symbol === "function" &&
      Symbol.iterator &&
      typeof init[Symbol.iterator] === "function"
    ) {
      for (const pair of init) {
        if (!pair || pair.length !== 2)
          throw new TypeError("Headers: sequence entry must be a [name, value] pair");
        this.append(pair[0], pair[1]);
      }
      return;
    }
    if (typeof init === "object" && typeof init.length === "number") {
      for (let i = 0; i < init.length; i++) {
        const pair = init[i];
        if (!pair || pair.length !== 2)
          throw new TypeError("Headers: sequence entry must be a [name, value] pair");
        this.append(pair[0], pair[1]);
      }
      return;
    }
    if (typeof init === "object") {
      for (const name of Object.keys(init)) {
        const value = init[name];
        if (Array.isArray(value)) for (const v of value) this.append(name, v);
        else if (value != null) this.append(name, value);
      }
      return;
    }
    throw new TypeError("Headers: unsupported initializer");
  }
  SevynHeaders.prototype._name = function (name) {
    const n = String(name).toLowerCase();
    if (!/^[!#$%&'*+\-.^_`|~0-9a-z]+$/.test(n))
      throw new TypeError("Headers: invalid header name " + JSON.stringify(String(name)));
    return n;
  };
  SevynHeaders.prototype._value = function (value) {
    const v = String(value).replace(/^[\t ]+|[\t ]+$/g, "");
    if (/[\0\r\n]/.test(v)) throw new TypeError("Headers: invalid header value");
    return v;
  };
  SevynHeaders.prototype.append = function (name, value) {
    const n = this._name(name);
    if (!this._map[n]) {
      this._map[n] = [];
      this._order.push(n);
    }
    this._map[n].push(this._value(value));
  };
  SevynHeaders.prototype.set = function (name, value) {
    const n = this._name(name);
    if (!this._map[n]) this._order.push(n);
    this._map[n] = [this._value(value)];
  };
  SevynHeaders.prototype.get = function (name) {
    const values = this._map[this._name(name)];
    return values ? values.join(", ") : null;
  };
  SevynHeaders.prototype.getSetCookie = function () {
    return (this._map["set-cookie"] || []).slice();
  };
  SevynHeaders.prototype.has = function (name) {
    return !!this._map[this._name(name)];
  };
  SevynHeaders.prototype.delete = function (name) {
    const n = this._name(name);
    if (!this._map[n]) return;
    delete this._map[n];
    this._order.splice(this._order.indexOf(n), 1);
  };
  SevynHeaders.prototype._entriesList = function () {
    const names = this._order.slice().sort();
    const out = [];
    for (const name of names) {
      if (name === "set-cookie") for (const v of this._map[name]) out.push([name, v]);
      else out.push([name, this._map[name].join(", ")]);
    }
    return out;
  };
  SevynHeaders.prototype.entries = function () {
    return iteratorOf(this._entriesList());
  };
  SevynHeaders.prototype.keys = function () {
    return iteratorOf(
      this._entriesList().map(function (p) {
        return p[0];
      }),
    );
  };
  SevynHeaders.prototype.values = function () {
    return iteratorOf(
      this._entriesList().map(function (p) {
        return p[1];
      }),
    );
  };
  SevynHeaders.prototype.forEach = function (fn, thisArg) {
    const entries = this._entriesList();
    for (const pair of entries) fn.call(thisArg, pair[1], pair[0], this);
  };
  if (typeof Symbol === "function" && Symbol.iterator)
    SevynHeaders.prototype[Symbol.iterator] = SevynHeaders.prototype.entries;
  function headersToObject(headers) {
    const obj = {};
    headers.forEach(function (value, name) {
      obj[name] = value;
    });
    return obj;
  }

  // ---- Blob / File ---------------------------------------------------
  function SevynBlob(parts, options) {
    const chunks = [];
    if (parts != null) {
      if (typeof parts === "string" || typeof parts.length !== "number")
        throw new TypeError("Blob: parts must be a sequence");
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (part instanceof SevynBlob) chunks.push(part._bytes);
        else if (typeof part === "string") chunks.push(utf8Encode(part));
        else if (ArrayBuffer.isView(part)) chunks.push(copyBytes(viewBytes(part)));
        else if (isArrayBuffer(part)) chunks.push(copyBytes(new Uint8Array(part)));
        else if (
          part &&
          typeof part === "object" &&
          typeof part.arrayBuffer === "function"
        )
          throw domError(
            "foreign Blob part cannot be read synchronously by the env transport",
            "NotSupportedError",
          );
        else chunks.push(utf8Encode(String(part)));
      }
    }
    this._bytes = concatBytes(chunks);
    this.size = this._bytes.length;
    let type = options && options.type != null ? String(options.type).toLowerCase() : "";
    if (/[^\x20-\x7e]/.test(type)) type = "";
    this.type = type;
  }
  SevynBlob.prototype.arrayBuffer = function () {
    return Promise.resolve(copyBytes(this._bytes).buffer);
  };
  SevynBlob.prototype.text = function () {
    return Promise.resolve(utf8Decode(this._bytes));
  };
  SevynBlob.prototype.slice = function (start, end, contentType) {
    const size = this.size;
    let s = start == null ? 0 : Math.trunc(Number(start)) || 0;
    let e = end == null ? size : Math.trunc(Number(end)) || 0;
    if (s < 0) s = Math.max(size + s, 0);
    else s = Math.min(s, size);
    if (e < 0) e = Math.max(size + e, 0);
    else e = Math.min(e, size);
    if (e < s) e = s;
    const blob = new SevynBlob([], { type: contentType || "" });
    blob._bytes = this._bytes.slice(s, e);
    blob.size = blob._bytes.length;
    return blob;
  };
  // Minimal ReadableStream (Track 3): constructor with
  // start/pull/cancel, getReader (read/cancel/releaseLock),
  // locked, cancel, tee. Enough for Response.body, Blob.stream
  // and stream request bodies on hosts without a native one;
  // a host-provided ReadableStream always wins.
  function SevynReadableStream(underlyingSource) {
    const source = underlyingSource || {};
    this._queue = [];
    this._closed = false;
    this._errored = null;
    this._reader = null;
    this._pulling = false;
    this._cancelled = false;
    const self = this;
    this._controller = {
      enqueue: function (chunk) {
        if (self._closed || self._cancelled)
          throw new TypeError("ReadableStream controller is closed");
        self._queue.push(chunk);
        self._pump();
      },
      close: function () {
        self._closed = true;
        self._pump();
      },
      error: function (e) {
        self._errored = e || new Error("ReadableStream errored");
        self._pump();
      },
      get desiredSize() {
        return self._closed ? null : 1 - self._queue.length;
      },
    };
    this._source = source;
    if (typeof source.start === "function") {
      const started = source.start(this._controller);
      if (started && typeof started.catch === "function")
        started.catch(function (e) {
          self._controller.error(e);
        });
    }
  }
  SevynReadableStream.prototype._pump = function () {
    const reader = this._reader;
    if (!reader || !reader._pending.length) return;
    while (reader._pending.length) {
      if (this._queue.length) {
        const chunk = this._queue.shift();
        reader._pending.shift().resolve({ done: false, value: chunk });
      } else if (this._errored) {
        reader._pending.shift().reject(this._errored);
      } else if (this._closed || this._cancelled) {
        reader._pending.shift().resolve({ done: true, value: undefined });
      } else {
        break;
      }
    }
    if (
      !this._queue.length &&
      !this._closed &&
      !this._cancelled &&
      typeof this._source.pull === "function" &&
      !this._pulling
    ) {
      this._pulling = true;
      const self = this;
      Promise.resolve()
        .then(function () {
          return self._source.pull(self._controller);
        })
        .then(
          function () {
            self._pulling = false;
            self._pump();
          },
          function (e) {
            self._pulling = false;
            self._controller.error(e);
          },
        );
    }
  };
  Object.defineProperty(SevynReadableStream.prototype, "locked", {
    get: function () {
      return !!this._reader;
    },
  });
  SevynReadableStream.prototype.getReader = function () {
    if (this._reader) throw new TypeError("ReadableStream is locked");
    const stream = this;
    const reader = {
      _pending: [],
      read: function () {
        return new Promise(function (resolve, reject) {
          reader._pending.push({ resolve: resolve, reject: reject });
          stream._pump();
        });
      },
      cancel: function (reason) {
        return stream.cancel(reason);
      },
      releaseLock: function () {
        if (stream._reader === reader) stream._reader = null;
        reader._pending.forEach(function (pending) {
          pending.reject(new TypeError("Reader lock released"));
        });
        reader._pending = [];
      },
    };
    reader.closed = new Promise(function (resolve) {
      reader._resolveClosed = resolve;
    });
    this._reader = reader;
    return reader;
  };
  SevynReadableStream.prototype.cancel = function (reason) {
    this._cancelled = true;
    this._queue = [];
    this._pump();
    if (typeof this._source.cancel === "function")
      return Promise.resolve(this._source.cancel(reason)).then(function () {
        return undefined;
      });
    return Promise.resolve(undefined);
  };
  SevynReadableStream.prototype.tee = function () {
    if (this._reader) throw new TypeError("ReadableStream is locked");
    const reader = this.getReader();
    const branches = [[], []];
    const controllers = [null, null];
    let reading = false;
    const pump = function () {
      if (reading) return;
      reading = true;
      reader.read().then(function (result) {
        reading = false;
        if (result.done) {
          controllers.forEach(function (c) {
            if (c) c.close();
          });
          return;
        }
        controllers.forEach(function (c) {
          if (c) c.enqueue(result.value);
        });
        pump();
      });
    };
    const make = function (index) {
      return new SevynReadableStream({
        start: function (controller) {
          controllers[index] = controller;
        },
        pull: function () {
          pump();
        },
      });
    };
    void branches;
    return [make(0), make(1)];
  };
  function streamFromBytes(bytes) {
    const StreamCtor =
      typeof ReadableStream === "function" ? ReadableStream : SevynReadableStream;
    let offset = 0;
    return new StreamCtor({
      pull: function (controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + 16384));
        offset += chunk.length;
        controller.enqueue(copyBytes(chunk));
      },
    });
  }
  function readStreamToBytes(stream) {
    const reader = stream.getReader();
    const parts = [];
    const step = function () {
      return reader.read().then(function (result) {
        if (result.done) return concatBytes(parts);
        const value = result.value;
        parts.push(
          ArrayBuffer.isView(value)
            ? copyBytes(viewBytes(value))
            : utf8Encode(String(value)),
        );
        return step();
      });
    };
    return step();
  }
  SevynBlob.prototype.stream = function () {
    const bytes = copyBytes(this._bytes);
    return new ReadableStream({
      start: function (controller) {
        if (bytes.length) controller.enqueue(bytes);
        controller.close();
      },
    });
  };
  function SevynFile(parts, name, options) {
    SevynBlob.call(this, parts, options);
    this.name = String(name);
    this.lastModified =
      options && options.lastModified != null ? Number(options.lastModified) : Date.now();
  }
  SevynFile.prototype = Object.create(SevynBlob.prototype);
  SevynFile.prototype.constructor = SevynFile;

  // ---- FormData ------------------------------------------------------
  function SevynFormData() {
    this._entries = []; // [name, string | SevynFile | {_rnFile}]
  }
  SevynFormData.prototype._entryValue = function (value, filename) {
    if (value instanceof SevynBlob) {
      const name =
        filename != null
          ? String(filename)
          : value.name != null
            ? String(value.name)
            : "blob";
      if (value instanceof SevynFile && value.name === name) return value;
      return new SevynFile([value], name, { type: value.type });
    }
    if (
      value &&
      typeof value === "object" &&
      typeof value.arrayBuffer === "function" &&
      typeof value.size === "number"
    )
      throw domError(
        "foreign Blob in FormData cannot be read synchronously by the env transport",
        "NotSupportedError",
      );
    if (value && typeof value === "object" && typeof value.uri === "string")
      return { _rnFile: value }; // RN {uri,name,type}: no file-read path here
    return String(value);
  };
  SevynFormData.prototype.append = function (name, value, filename) {
    this._entries.push([String(name), this._entryValue(value, filename)]);
  };
  SevynFormData.prototype.set = function (name, value, filename) {
    const n = String(name);
    const entry = [n, this._entryValue(value, filename)];
    let replaced = false;
    const out = [];
    for (const e of this._entries) {
      if (e[0] === n) {
        if (!replaced) {
          out.push(entry);
          replaced = true;
        }
      } else out.push(e);
    }
    if (!replaced) out.push(entry);
    this._entries = out;
  };
  SevynFormData.prototype.get = function (name) {
    for (const e of this._entries) if (e[0] === String(name)) return e[1];
    return null;
  };
  SevynFormData.prototype.getAll = function (name) {
    const out = [];
    for (const e of this._entries) if (e[0] === String(name)) out.push(e[1]);
    return out;
  };
  SevynFormData.prototype.has = function (name) {
    return this.get(name) !== null;
  };
  SevynFormData.prototype.delete = function (name) {
    const n = String(name);
    this._entries = this._entries.filter(function (e) {
      return e[0] !== n;
    });
  };
  SevynFormData.prototype.entries = function () {
    return iteratorOf(
      this._entries.map(function (e) {
        return [e[0], e[1]];
      }),
    );
  };
  SevynFormData.prototype.keys = function () {
    return iteratorOf(
      this._entries.map(function (e) {
        return e[0];
      }),
    );
  };
  SevynFormData.prototype.values = function () {
    return iteratorOf(
      this._entries.map(function (e) {
        return e[1];
      }),
    );
  };
  SevynFormData.prototype.forEach = function (fn, thisArg) {
    for (const e of this._entries) fn.call(thisArg, e[1], e[0], this);
  };
  if (typeof Symbol === "function" && Symbol.iterator)
    SevynFormData.prototype[Symbol.iterator] = SevynFormData.prototype.entries;

  let boundaryCounter = 0;
  function serializeFormData(formData) {
    boundaryCounter++;
    let boundary =
      "----SevynFormBoundary" +
      Date.now().toString(36) +
      boundaryCounter.toString(36) +
      Math.floor(Math.random() * 0xffffffff).toString(36);
    const escapeParam = function (s) {
      return String(s).replace(/"/g, "%22").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
    };
    const build = function () {
      const parts = [];
      for (const entry of formData._entries) {
        const name = entry[0];
        const value = entry[1];
        if (value && value._rnFile)
          throw domError(
            "FormData file {uri:" +
              JSON.stringify(value._rnFile.uri) +
              "} cannot be uploaded here: resolve it through fetch/XHR (no file-read path in a sync Request body)",
            "NotSupportedError",
          );
        if (value instanceof SevynBlob) {
          parts.push(
            utf8Encode(
              "--" +
                boundary +
                '\r\nContent-Disposition: form-data; name="' +
                escapeParam(name) +
                '"; filename="' +
                escapeParam(value.name || "blob") +
                '"\r\nContent-Type: ' +
                (value.type || "application/octet-stream") +
                "\r\n\r\n",
            ),
          );
          parts.push(value._bytes);
          parts.push(utf8Encode("\r\n"));
        } else {
          parts.push(
            utf8Encode(
              "--" +
                boundary +
                '\r\nContent-Disposition: form-data; name="' +
                escapeParam(name) +
                '"\r\n\r\n' +
                String(value) +
                "\r\n",
            ),
          );
        }
      }
      parts.push(utf8Encode("--" + boundary + "--\r\n"));
      return concatBytes(parts);
    };
    // The boundary must not occur inside any entry payload.
    const boundaryBytes = function () {
      return utf8Encode(boundary);
    };
    const contains = function (haystack, needle) {
      outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
        for (let j = 0; j < needle.length; j++)
          if (haystack[i + j] !== needle[j]) continue outer;
        return true;
      }
      return false;
    };
    for (let attempt = 0; attempt < 8; attempt++) {
      const needle = boundaryBytes();
      let clash = false;
      for (const entry of formData._entries) {
        const value = entry[1];
        const payload =
          value instanceof SevynBlob ? value._bytes : utf8Encode(String(value));
        if (contains(payload, needle) || contains(utf8Encode(entry[0]), needle))
          clash = true;
      }
      if (!clash) break;
      boundary += "x" + attempt.toString(36);
    }
    return {
      bytes: build(),
      contentType: "multipart/form-data; boundary=" + boundary,
    };
  }

  // ---- AbortController / AbortSignal ---------------------------------
  function SevynAbortSignal() {
    this.aborted = false;
    this.reason = undefined;
    this.onabort = null;
    this._listeners = {};
  }
  addEventTargetMethods(SevynAbortSignal.prototype);
  SevynAbortSignal.prototype.throwIfAborted = function () {
    if (this.aborted) throw this.reason;
  };
  SevynAbortSignal.prototype._abort = function (reason) {
    if (this.aborted) return;
    this.aborted = true;
    this.reason =
      reason !== undefined ? reason : domError("The operation was aborted", "AbortError");
    emitEvent(this, "abort");
  };
  SevynAbortSignal.abort = function (reason) {
    const signal = new SevynAbortSignal();
    signal._abort(reason);
    return signal;
  };
  SevynAbortSignal.timeout = function (ms) {
    const signal = new SevynAbortSignal();
    setTimeout(
      function () {
        signal._abort(domError("The operation timed out", "TimeoutError"));
      },
      Math.max(0, Number(ms) || 0),
    );
    return signal;
  };
  SevynAbortSignal.any = function (signals) {
    const out = new SevynAbortSignal();
    for (const s of signals || []) {
      if (!s) continue;
      if (s.aborted) {
        out._abort(s.reason);
        return out;
      }
      if (typeof s.addEventListener === "function")
        s.addEventListener("abort", function () {
          out._abort(s.reason);
        });
    }
    return out;
  };
  function SevynAbortController() {
    this.signal = new SevynAbortSignal();
  }
  SevynAbortController.prototype.abort = function (reason) {
    this.signal._abort(reason);
  };

  // ---- Body serialization --------------------------------------------
  // Returns {bytes, transportBody, contentType}: transportBody is the
  // string form for text bodies (historical contract) and the exact
  // Uint8Array for binary bodies.
  function serializeBody(body) {
    if (body == null)
      return { bytes: new Uint8Array(0), transportBody: null, contentType: null };
    if (typeof body === "string")
      return {
        bytes: utf8Encode(body),
        transportBody: body,
        contentType: "text/plain;charset=UTF-8",
      };
    if (body instanceof SevynFormData) {
      const serialized = serializeFormData(body);
      return {
        bytes: serialized.bytes,
        transportBody: serialized.bytes,
        contentType: serialized.contentType,
      };
    }
    if (body instanceof SevynBlob)
      return {
        bytes: copyBytes(body._bytes),
        transportBody: copyBytes(body._bytes),
        contentType: body.type || null,
      };
    if (ArrayBuffer.isView(body)) {
      const bytes = copyBytes(viewBytes(body));
      return { bytes: bytes, transportBody: bytes, contentType: null };
    }
    if (isArrayBuffer(body)) {
      const bytes = copyBytes(new Uint8Array(body));
      return { bytes: bytes, transportBody: bytes, contentType: null };
    }
    if (typeof URLSearchParams === "function" && body instanceof URLSearchParams) {
      const text = body.toString();
      return {
        bytes: utf8Encode(text),
        transportBody: text,
        contentType: "application/x-www-form-urlencoded;charset=UTF-8",
      };
    }
    if (body && typeof body === "object" && typeof body.getReader === "function")
      throw domError(
        "ReadableStream body must go through fetch/XHR send (async read)",
        "NotSupportedError",
      );
    if (
      body &&
      typeof body === "object" &&
      typeof body.arrayBuffer === "function" &&
      typeof body.size === "number" &&
      typeof body.type === "string"
    )
      throw domError(
        "foreign Blob body cannot be read synchronously by the env transport",
        "NotSupportedError",
      );
    const text = String(body);
    return {
      bytes: utf8Encode(text),
      transportBody: text,
      contentType: "text/plain;charset=UTF-8",
    };
  }
  function bodyFromTransport(result) {
    const raw = result
      ? result.bodyBytes != null
        ? result.bodyBytes
        : result.body
      : null;
    if (raw == null) return new Uint8Array(0);
    if (ArrayBuffer.isView(raw)) return copyBytes(viewBytes(raw));
    if (isArrayBuffer(raw)) return copyBytes(new Uint8Array(raw));
    if (typeof raw === "string")
      return result.bodyEncoding === "latin1" ? latin1Decode(raw) : utf8Encode(raw);
    return utf8Encode(String(raw));
  }
  const STATUS_TEXT = {
    200: "OK",
    201: "Created",
    202: "Accepted",
    204: "No Content",
    301: "Moved Permanently",
    302: "Found",
    303: "See Other",
    304: "Not Modified",
    307: "Temporary Redirect",
    308: "Permanent Redirect",
    400: "Bad Request",
    401: "Unauthorized",
    403: "Forbidden",
    404: "Not Found",
    405: "Method Not Allowed",
    409: "Conflict",
    422: "Unprocessable Entity",
    429: "Too Many Requests",
    500: "Internal Server Error",
    502: "Bad Gateway",
    503: "Service Unavailable",
  };
  function normalizeResult(result, requestUrl) {
    const r = result || {};
    const status = typeof r.status === "number" ? r.status : 0;
    const url = r.url != null ? String(r.url) : requestUrl || "";
    return {
      status: status,
      statusText: r.statusText != null ? String(r.statusText) : STATUS_TEXT[status] || "",
      headers: new SevynHeaders(r.headers || {}),
      bytes: bodyFromTransport(r),
      url: url,
      redirected: r.redirected != null ? !!r.redirected : url !== (requestUrl || ""),
    };
  }

  // Host transport: one `sevyn net fetch` exec per request. Prefer
  // the async bridge (Sevyn.execAsync): the synchronous exec blocks
  // the JS thread for the whole request, and a socket.io long-poll
  // (held open ~5 s by the server ping) would starve the app.
  // execAsync runs the CLI on a worker thread and resolves on the
  // main loop. Falls back to the synchronous exec on older hosts.

  // ---- staged-file transport ---------------------------------------
  // Exact binary / large bodies stage through files via the CLI
  // (sevyn net stage-append/stage-read/stage-clear, fetch
  // --data-stage/--out-stage): base64 chunks of 24 KiB raw bytes
  // stay inside the 64 KiB exec bridge, NUL and multi-MB bodies
  // travel byte-exact, and the response is read back as exact
  // bytes (never UTF-8-mangled). Small text requests keep the
  // one-exec --data fast path only when the body fits and has no
  // NUL — but the response always stages, because its size and
  // binary-ness are unknown before it arrives.
  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  function b64Encode(bytes) {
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
  function b64Decode(text) {
    const clean = String(text).replace(/\s+/g, "");
    const bytes = [];
    for (let i = 0; i + 4 <= clean.length; i += 4) {
      const pad = clean[i + 3] === "=" ? (clean[i + 2] === "=" ? 2 : 1) : 0;
      let v = 0;
      for (let j = 0; j < 4; j++) {
        const idx = clean[i + j] === "=" ? 0 : B64.indexOf(clean[i + j]);
        if (idx < 0) throw new Error("net stage: bad base64 from CLI");
        v = (v << 6) | idx;
      }
      bytes.push((v >> 16) & 255);
      if (pad < 2) bytes.push((v >> 8) & 255);
      if (pad < 1) bytes.push(v & 255);
    }
    return new Uint8Array(bytes);
  }
  let stageCounter = 0;
  function stageId() {
    stageCounter++;
    return (
      "s" +
      Date.now().toString(36) +
      "-" +
      stageCounter.toString(36) +
      "-" +
      Math.floor(Math.random() * 0xffffffff).toString(36)
    );
  }
  function runCli(cmdline) {
    const run = typeof Sevyn.execAsync === "function" ? Sevyn.execAsync : Sevyn.exec;
    return Promise.resolve(run(cmdline)).then(function (raw) {
      const text = String(raw);
      const nl = text.indexOf("\n");
      if (nl < 0) throw new Error("net fetch failed: " + text.slice(0, 120));
      const exitCode = parseInt(text.slice(0, nl), 10);
      if (Number.isNaN(exitCode))
        throw new Error("net fetch failed: " + text.slice(0, 120));
      const rest = text.slice(nl + 1);
      if (exitCode !== 0)
        throw new Error(
          "net fetch failed (exit " + exitCode + "): " + rest.slice(0, 200),
        );
      return rest;
    });
  }
  function stageClear(id) {
    // Fire-and-forget: ids are unique, a leftover staged file is
    // reaped by the next clear of the same id (never reused).
    try {
      runCli("sevyn net stage-clear " + id).catch(function () {});
    } catch (e) {}
  }
  function stageAppendAll(id, bytes, onProgress) {
    let chain = Promise.resolve();
    for (let off = 0; off < bytes.length; off += 24576) {
      const chunk = bytes.subarray(off, Math.min(bytes.length, off + 24576));
      const loaded = off + chunk.length;
      chain = chain.then(function () {
        return runCli("sevyn net stage-append " + id + " " + b64Encode(chunk)).then(
          function () {
            if (onProgress) onProgress(loaded, bytes.length);
          },
        );
      });
    }
    return chain;
  }
  // Read a staged file (stage-read) or any file (stage-read-file
  // with a percent-encoded absolute path) back as exact bytes.
  function stageReadAll(readCmd, onProgress) {
    const parts = [];
    let total = null;
    const step = function (off) {
      return runCli(readCmd + " " + off + " 32768").then(function (rest) {
        const nl = rest.indexOf("\n");
        const head = nl >= 0 ? rest.slice(0, nl) : rest;
        const m = /^bytes=(\d+)$/.exec(head.trim());
        if (!m) throw new Error("net stage: bad stage-read reply");
        total = parseInt(m[1], 10);
        const chunk = b64Decode(nl >= 0 ? rest.slice(nl + 1) : "");
        if (chunk.length) parts.push(chunk);
        const have = off + chunk.length;
        if (onProgress) onProgress(have, total);
        if (have < total) {
          if (chunk.length === 0) throw new Error("net stage: staged file truncated");
          return step(have);
        }
        return concatBytes(parts);
      });
    };
    return step(0);
  }
  // RN FormData {uri,name,type} file parts: read the file exact
  // (host stage-read-file chunks; harness __sevynReadFileBytes)
  // and swap in a Blob part so serializeFormData stays sync.
  function formDataNeedsFiles(body) {
    return (
      body instanceof SevynFormData &&
      body._entries.some(function (e) {
        return e[1] && e[1]._rnFile;
      })
    );
  }
  function readUriFile(uri) {
    let path = String(uri);
    if (path.indexOf("file://") === 0) {
      path = path.slice(7);
      try {
        path = decodeURIComponent(path);
      } catch (e) {}
    }
    if (typeof globalThis.__sevynReadFileBytes === "function")
      return Promise.resolve(globalThis.__sevynReadFileBytes(path)).then(function (b) {
        return ArrayBuffer.isView(b) ? copyBytes(viewBytes(b)) : new Uint8Array(b);
      });
    if (
      typeof Sevyn === "undefined" ||
      (typeof Sevyn.exec !== "function" && typeof Sevyn.execAsync !== "function")
    )
      return Promise.reject(
        domError(
          "FormData file {uri:" +
            JSON.stringify(uri) +
            "} cannot be uploaded: no file-read path on this host",
          "NotSupportedError",
        ),
      );
    if (path[0] !== "/")
      return Promise.reject(
        domError(
          "FormData file {uri:" +
            JSON.stringify(uri) +
            "} cannot be uploaded: uri is not an absolute file path",
          "NotSupportedError",
        ),
      );
    return stageReadAll("sevyn net stage-read-file " + encodeURIComponent(path));
  }
  function resolveFormDataFiles(body) {
    const out = new SevynFormData();
    let chain = Promise.resolve();
    for (const entry of body._entries) {
      const name = entry[0];
      const value = entry[1];
      if (value && value._rnFile) {
        const file = value._rnFile;
        chain = chain.then(function () {
          return readUriFile(file.uri).then(function (bytes) {
            const blob = new SevynBlob([], {
              type: file.type || "application/octet-stream",
            });
            blob._bytes = bytes;
            blob.size = bytes.length;
            blob.name = file.name || String(file.uri).split("/").pop() || "file";
            out.append(name, blob, blob.name);
          });
        });
      } else {
        chain = chain.then(function () {
          out.append(name, value);
        });
      }
    }
    return chain.then(function () {
      return out;
    });
  }

  function percentEncodeBytes(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      const unreserved =
        (b >= 0x41 && b <= 0x5a) ||
        (b >= 0x61 && b <= 0x7a) ||
        (b >= 0x30 && b <= 0x39) ||
        b === 0x2d ||
        b === 0x2e ||
        b === 0x5f ||
        b === 0x7e;
      out += unreserved
        ? String.fromCharCode(b)
        : "%" + (b < 16 ? "0" : "") + b.toString(16).toUpperCase();
    }
    return out;
  }
  function execRequest(method, url, headers, body, onProgress) {
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        // Plain promise chain, not async/await: app-build/env.js is
        // emitted verbatim by Metro and the preset rewrites async
        // into a bare @babel/runtime/helpers require.
        const bytes =
          body == null ? null : typeof body === "string" ? utf8Encode(body) : body;
        const hasNul =
          bytes != null &&
          bytes.some(function (b) {
            return b === 0;
          });
        // Fast path: small NUL-free body rides --data percent-
        // encoded in the fetch exec itself. Anything else stages.
        const stageRequest = bytes != null && (bytes.length > 24576 || hasNul);
        const reqId = stageRequest ? stageId() : null;
        const respId = stageId();
        const cleanup = function () {
          if (reqId) stageClear(reqId);
          stageClear(respId);
        };
        const doFetch = function () {
          const args = [
            "sevyn",
            "net",
            "fetch",
            "--method",
            method,
            String(url).replace(/ /g, "%20"),
          ];
          for (const k of Object.keys(headers || {}))
            args.push("--header", k + ":" + encodeURIComponent(headers[k]));
          if (stageRequest) args.push("--data-stage", reqId);
          else if (body != null)
            args.push(
              "--data",
              typeof body === "string"
                ? encodeURIComponent(body)
                : percentEncodeBytes(bytes),
            );
          args.push("--out-stage", respId);
          return runCli(args.join(" "));
        };
        const start = stageRequest
          ? stageAppendAll(reqId, bytes, function (loaded, total) {
              if (onProgress) onProgress("upload", loaded, total);
            }).then(doFetch)
          : doFetch().then(function (rest) {
              if (onProgress && bytes && bytes.length)
                onProgress("upload", bytes.length, bytes.length);
              return rest;
            });
        start
          .then(function (rest) {
            const nl = rest.indexOf("\n");
            if (nl < 0) throw new Error("net fetch failed: no status line");
            const status = parseInt(rest.slice(0, nl), 10);
            if (Number.isNaN(status))
              throw new Error("net fetch failed: bad status: " + rest.slice(0, 120));
            const rest2 = rest.slice(nl + 1);
            const nl2 = rest2.indexOf("\n");
            let respHeaders = {};
            if (nl2 >= 0) {
              try {
                respHeaders = JSON.parse(rest2.slice(0, nl2));
              } catch (e) {
                respHeaders = {};
              }
            }
            // Final URL after redirects rides the bytes line as
            // url=<percent-encoded> (sevyn net fetch --out-stage);
            // older hosts omit it and the request URL stands.
            let finalUrl = null;
            const bytesLine = nl2 >= 0 ? rest2.slice(nl2 + 1).split("\n")[0] : "";
            const urlMatch = /(?:^|\s)url=(\S+)/.exec(bytesLine);
            if (urlMatch) {
              try {
                finalUrl = decodeURIComponent(urlMatch[1]);
              } catch (e) {
                finalUrl = urlMatch[1];
              }
            }
            return stageReadAll(
              "sevyn net stage-read " + respId,
              function (loaded, total) {
                if (onProgress) onProgress("download", loaded, total);
              },
            ).then(function (respBytes) {
              cleanup();
              resolve({
                status: status,
                headers: respHeaders,
                bodyBytes: respBytes,
                url: finalUrl != null ? finalUrl : String(url),
                redirected: finalUrl != null && finalUrl !== String(url),
              });
            });
          })
          .catch(function (e) {
            cleanup();
            reject(e);
          });
      }, 0);
    });
  }
  // Node harness installs __sevynHttpRequest (real http/https); the
  // host uses the exec bridge. Neither is present only if the bundle
  // runs somewhere with no network at all — XHR then errors cleanly
  // and fetch is not installed (feature detection stays honest).
  const httpRequest =
    typeof globalThis.__sevynHttpRequest === "function"
      ? globalThis.__sevynHttpRequest
      : hasSevyn
        ? execRequest
        : null;

  // ---- XMLHttpRequest -------------------------------------------------
  // XHR over the same transport: open/send, readyState, status,
  // responseText/response (responseType "", "text", "json",
  // "arraybuffer", "blob"; "document" yields response null),
  // getResponseHeader(s), overrideMimeType, timeout, abort (fires
  // abort + loadend), upload loadstart/load/loadend (the transport
  // reports no progress, so no progress events are faked).
  function SevynXHRUpload() {
    this._listeners = {};
    this.onloadstart = null;
    this.onprogress = null;
    this.onload = null;
    this.onloadend = null;
    this.onerror = null;
    this.onabort = null;
    this.ontimeout = null;
  }
  addEventTargetMethods(SevynXHRUpload.prototype);
  function SevynXHR() {
    this.readyState = 0;
    this.status = 0;
    this.statusText = "";
    this.responseURL = "";
    this.responseType = "";
    this.timeout = 0;
    this.withCredentials = false;
    this.upload = new SevynXHRUpload();
    this._headers = new SevynHeaders();
    this._listeners = {};
    this._respHeaders = null;
    this._response = "";
    this._responseText = "";
    this._overrideMime = null;
    this._sent = false;
    this._sendId = 0;
    this.onreadystatechange = null;
    this.onloadstart = null;
    this.onprogress = null;
    this.onload = null;
    this.onloadend = null;
    this.onerror = null;
    this.onabort = null;
    this.ontimeout = null;
    const self = this;
    Object.defineProperty(this, "response", {
      enumerable: true,
      get: function () {
        return self._response;
      },
    });
    Object.defineProperty(this, "responseText", {
      enumerable: true,
      get: function () {
        if (self.responseType !== "" && self.responseType !== "text")
          throw domError(
            "responseText is only available for responseType '' or 'text'",
            "InvalidStateError",
          );
        return self._responseText;
      },
    });
    Object.defineProperty(this, "responseXML", {
      enumerable: true,
      get: function () {
        return null;
      },
    });
  }
  SevynXHR.UNSENT = 0;
  SevynXHR.OPENED = 1;
  SevynXHR.HEADERS_RECEIVED = 2;
  SevynXHR.LOADING = 3;
  SevynXHR.DONE = 4;
  SevynXHR.prototype.UNSENT = 0;
  SevynXHR.prototype.OPENED = 1;
  SevynXHR.prototype.HEADERS_RECEIVED = 2;
  SevynXHR.prototype.LOADING = 3;
  SevynXHR.prototype.DONE = 4;
  addEventTargetMethods(SevynXHR.prototype);
  SevynXHR.prototype._emit = function (type, ev) {
    emitEvent(this, type, ev);
  };
  SevynXHR.prototype._setState = function (state) {
    this.readyState = state;
    this._emit("readystatechange");
  };
  SevynXHR.prototype.open = function (method, url) {
    // async/user/password arguments are accepted and ignored: the
    // transport is always async and carries no credentials.
    this._sendId++;
    this._method = String(method).toUpperCase();
    this._url = String(url);
    this._headers = new SevynHeaders();
    this._respHeaders = null;
    this._response = "";
    this._responseText = "";
    this._overrideMime = null;
    this._sent = false;
    this.status = 0;
    this.statusText = "";
    this.responseURL = "";
    this._setState(1);
  };
  SevynXHR.prototype.setRequestHeader = function (k, v) {
    this._headers.append(k, v);
  };
  SevynXHR.prototype.overrideMimeType = function (mime) {
    if (this.readyState === 3 || this.readyState === 4)
      throw domError("overrideMimeType after response started", "InvalidStateError");
    this._overrideMime = String(mime);
  };
  SevynXHR.prototype.getResponseHeader = function (name) {
    if (!this._respHeaders) return null;
    if (String(name).toLowerCase() === "content-type" && this._overrideMime)
      return this._overrideMime;
    return this._respHeaders.get(name);
  };
  SevynXHR.prototype.getSetCookie = function () {
    return this._respHeaders && typeof this._respHeaders.getSetCookie === "function"
      ? this._respHeaders.getSetCookie()
      : [];
  };
  SevynXHR.prototype.getAllResponseHeaders = function () {
    if (!this._respHeaders) return "";
    let out = "";
    const override = this._overrideMime;
    this._respHeaders.forEach(function (value, name) {
      out +=
        name + ": " + (name === "content-type" && override ? override : value) + "\r\n";
    });
    return out;
  };
  SevynXHR.prototype.abort = function () {
    if (this.readyState === 0 || this.readyState === 4) return;
    if (!this._sent) {
      this.readyState = 0;
      return;
    }
    this._sendId++;
    this._sent = false;
    this.status = 0;
    this.statusText = "";
    this._response = "";
    this._responseText = "";
    this._setState(4);
    this._emit("abort");
    emitEvent(this.upload, "abort");
    this._emit("loadend");
    emitEvent(this.upload, "loadend");
    this.readyState = 0;
  };
  SevynXHR.prototype.send = function (body) {
    if (this.readyState !== 1 || this._sent)
      throw domError("send() requires an opened, unsent request", "InvalidStateError");
    if (body && typeof body === "object" && typeof body.getReader === "function") {
      this._sent = true;
      const streamSelf = this;
      const streamSendId = ++this._sendId;
      readStreamToBytes(body).then(
        function (bytes) {
          if (streamSendId !== streamSelf._sendId) return;
          streamSelf._sent = false;
          streamSelf.send(bytes);
        },
        function (e) {
          if (streamSendId !== streamSelf._sendId) return;
          streamSelf._sent = false;
          streamSelf.status = 0;
          streamSelf._setState(4);
          streamSelf._emit("error", e instanceof Error ? e : new Error(String(e)));
          emitEvent(streamSelf.upload, "error");
          streamSelf._emit("loadend");
          emitEvent(streamSelf.upload, "loadend");
        },
      );
      return;
    }
    if (formDataNeedsFiles(body)) {
      this._sent = true;
      const xhrSelf = this;
      const xhrSendId = ++this._sendId;
      resolveFormDataFiles(body).then(
        function (resolved) {
          if (xhrSendId !== xhrSelf._sendId) return;
          xhrSelf._sent = false;
          xhrSelf.send(resolved);
        },
        function (e) {
          if (xhrSendId !== xhrSelf._sendId) return;
          xhrSelf._sent = false;
          xhrSelf.status = 0;
          xhrSelf._setState(4);
          xhrSelf._emit("error", e instanceof Error ? e : new Error(String(e)));
          emitEvent(xhrSelf.upload, "error");
          xhrSelf._emit("loadend");
          emitEvent(xhrSelf.upload, "loadend");
        },
      );
      return;
    }
    this._sent = true;
    const self = this;
    const sendId = ++this._sendId;
    const method = this._method || "GET";
    let serialized;
    try {
      serialized =
        method === "GET" || method === "HEAD"
          ? { bytes: new Uint8Array(0), transportBody: null, contentType: null }
          : serializeBody(body);
    } catch (e) {
      this._sent = false;
      throw e;
    }
    if (serialized.contentType && !this._headers.has("content-type"))
      this._headers.set("content-type", serialized.contentType);
    this._emit("loadstart");
    emitEvent(this.upload, "loadstart");
    if (!httpRequest) {
      this._sent = false;
      this._setState(4);
      this._emit("error", new Error("no HTTP transport on this host"));
      emitEvent(this.upload, "error");
      this._emit("loadend");
      emitEvent(this.upload, "loadend");
      return;
    }
    let done = false;
    const finish = function () {
      done = true;
      if (timer) clearTimeout(timer);
      self._sent = false;
    };
    const timer =
      this.timeout > 0
        ? setTimeout(function () {
            if (done || sendId !== self._sendId) return;
            finish();
            self._sendId++;
            self.status = 0;
            self.statusText = "";
            self._setState(4);
            self._emit("timeout");
            emitEvent(self.upload, "timeout");
            self._emit("loadend");
            emitEvent(self.upload, "loadend");
          }, this.timeout)
        : null;
    let result;
    let sawDownloadProgress = false;
    const onTransportProgress = function (phase, loaded, total) {
      if (done || sendId !== self._sendId) return;
      const event = {
        lengthComputable: total > 0,
        loaded: loaded,
        total: total,
      };
      if (phase === "upload") {
        emitEvent(self.upload, "progress", event);
      } else {
        if (!sawDownloadProgress) {
          sawDownloadProgress = true;
          self._setState(3);
        }
        self._emit("progress", event);
      }
    };
    try {
      result = httpRequest(
        method,
        this._url,
        headersToObject(this._headers),
        serialized.transportBody,
        onTransportProgress,
      );
    } catch (e) {
      result = Promise.reject(e);
    }
    Promise.resolve(result).then(
      function (r) {
        if (done || sendId !== self._sendId) return;
        finish();
        const normalized = normalizeResult(r, self._url);
        self.status = normalized.status;
        self.statusText = normalized.statusText;
        self._respHeaders = normalized.headers;
        self.responseURL = normalized.url;
        const bytes = normalized.bytes;
        self._responseText = utf8Decode(bytes);
        const type = self.responseType || "";
        if (type === "" || type === "text") self._response = self._responseText;
        else if (type === "arraybuffer") self._response = copyBytes(bytes).buffer;
        else if (type === "blob") {
          const blobType =
            self._overrideMime || normalized.headers.get("content-type") || "";
          const blob = new SevynBlob([], { type: blobType });
          blob._bytes = copyBytes(bytes);
          blob.size = blob._bytes.length;
          self._response = blob;
        } else if (type === "json") {
          try {
            self._response = JSON.parse(self._responseText);
          } catch (e) {
            self._response = null;
          }
        } else if (type === "document") self._response = null;
        else self._response = self._responseText;
        if (!sawDownloadProgress) {
          self._setState(2);
          self._setState(3);
          self._emit("progress", {
            lengthComputable: true,
            loaded: bytes.length,
            total: bytes.length,
          });
        } else {
          self._setState(2);
        }
        self._setState(4);
        const loadEvent = {
          lengthComputable: true,
          loaded: bytes.length,
          total: bytes.length,
        };
        self._emit("load", loadEvent);
        emitEvent(self.upload, "load", loadEvent);
        self._emit("loadend", loadEvent);
        emitEvent(self.upload, "loadend", loadEvent);
      },
      function (e) {
        if (done || sendId !== self._sendId) return;
        finish();
        self.status = 0;
        self.statusText = "";
        self._setState(4);
        self._emit("error", e instanceof Error ? e : new Error(String(e)));
        emitEvent(self.upload, "error");
        self._emit("loadend");
        emitEvent(self.upload, "loadend");
      },
    );
  };

  // ---- Request / Response / fetch -------------------------------------
  function addBodyMethods(proto) {
    proto._consume = function () {
      if (this._disturbed)
        return Promise.reject(new TypeError("Body has already been consumed"));
      this._disturbed = true;
      return Promise.resolve(this._bytes || new Uint8Array(0));
    };
    proto.text = function () {
      return this._consume().then(function (bytes) {
        return utf8Decode(bytes);
      });
    };
    proto.json = function () {
      return this._consume().then(function (bytes) {
        return JSON.parse(utf8Decode(bytes));
      });
    };
    proto.arrayBuffer = function () {
      return this._consume().then(function (bytes) {
        return copyBytes(bytes).buffer;
      });
    };
    proto.blob = function () {
      const type = this.headers ? this.headers.get("content-type") || "" : "";
      return this._consume().then(function (bytes) {
        const blob = new SevynBlob([], { type: type });
        blob._bytes = copyBytes(bytes);
        blob.size = blob._bytes.length;
        return blob;
      });
    };
  }
  function bodyUsedGetter(obj) {
    Object.defineProperty(obj, "bodyUsed", {
      enumerable: true,
      get: function () {
        return !!obj._disturbed;
      },
    });
  }
  function SevynRequest(input, init) {
    const options = init || {};
    let url;
    let method = "GET";
    let headers = null;
    let body = null;
    let signal = null;
    let redirect = "follow";
    if (input instanceof SevynRequest) {
      if (input._disturbed && options.body == null)
        throw new TypeError("Request: input body has already been consumed");
      url = input.url;
      method = input.method;
      headers = new SevynHeaders(input.headers);
      body = input._bytes && input._bytes.length ? copyBytes(input._bytes) : null;
      signal = input.signal;
      redirect = input.redirect;
    } else if (input && typeof input === "object" && typeof input.url === "string") {
      url = input.url;
      method = input.method || "GET";
      headers = input.headers ? new SevynHeaders(input.headers) : null;
      signal = input.signal || null;
      redirect = input.redirect || "follow";
    } else {
      url = String(input);
    }
    if (options.method != null) method = String(options.method);
    method = method.toUpperCase();
    if (options.headers != null) headers = new SevynHeaders(options.headers);
    if (options.signal !== undefined) signal = options.signal;
    if (options.redirect != null) redirect = String(options.redirect);
    if (options.body !== undefined) body = options.body;
    if ((method === "GET" || method === "HEAD") && body != null)
      throw new TypeError("Request with GET/HEAD method cannot have body");
    // Copying a SevynRequest with no body override preserves its
    // exact transport body (text stays text, binary stays bytes)
    // instead of re-serializing the byte copy as binary.
    const copiedTransportBody =
      input instanceof SevynRequest && options.body === undefined
        ? input._transportBody
        : undefined;
    const serialized = body == null ? null : serializeBody(body);
    this.url = url;
    this.method = method;
    this.headers = headers || new SevynHeaders();
    if (serialized && serialized.contentType && !this.headers.has("content-type"))
      this.headers.set("content-type", serialized.contentType);
    this._bytes = serialized ? serialized.bytes : new Uint8Array(0);
    this._transportBody =
      copiedTransportBody !== undefined
        ? typeof copiedTransportBody === "string" || copiedTransportBody == null
          ? copiedTransportBody
          : copyBytes(copiedTransportBody)
        : serialized
          ? serialized.transportBody
          : null;
    this._disturbed = false;
    this.signal = signal || new SevynAbortSignal();
    this.redirect = redirect;
    this.mode = options.mode != null ? String(options.mode) : "cors";
    this.credentials =
      options.credentials != null ? String(options.credentials) : "same-origin";
    this.cache = options.cache != null ? String(options.cache) : "default";
    this.referrer = options.referrer != null ? String(options.referrer) : "";
    this.body = null; // no ReadableStream body on this transport
    bodyUsedGetter(this);
  }
  addBodyMethods(SevynRequest.prototype);
  SevynRequest.prototype.clone = function () {
    if (this._disturbed) throw new TypeError("Request.clone: body already consumed");
    const copy = new SevynRequest(this.url, {
      method: this.method,
      headers: this.headers,
      signal: this.signal,
      redirect: this.redirect,
      mode: this.mode,
      credentials: this.credentials,
      cache: this.cache,
      referrer: this.referrer,
    });
    copy._bytes = copyBytes(this._bytes);
    copy._transportBody =
      typeof this._transportBody === "string"
        ? this._transportBody
        : this._transportBody
          ? copyBytes(this._transportBody)
          : null;
    return copy;
  };
  function SevynResponse(body, init) {
    const options = init || {};
    const status = options.status != null ? Number(options.status) : 200;
    if (!Number.isInteger(status) || status < 200 || status > 599)
      throw new RangeError("Response: status must be 200-599");
    if (body != null && (status === 204 || status === 205 || status === 304))
      throw new TypeError("Response: null-body status cannot have a body");
    const serialized = body == null ? null : serializeBody(body);
    this.status = status;
    this.statusText =
      options.statusText != null ? String(options.statusText) : STATUS_TEXT[status] || "";
    this.headers = new SevynHeaders(options.headers || {});
    if (serialized && serialized.contentType && !this.headers.has("content-type"))
      this.headers.set("content-type", serialized.contentType);
    this.ok = status >= 200 && status < 300;
    this.url = "";
    this.redirected = false;
    this.type = "default";
    this._bytes = serialized ? serialized.bytes : new Uint8Array(0);
    this._disturbed = false;
    this.body = null;
    bodyUsedGetter(this);
    const self = this;
    Object.defineProperty(this, "body", {
      enumerable: true,
      get: function () {
        if (!self._bodyStream) {
          if (!self._bytes.length && self._disturbed) return null;
          self._bodyStream = streamFromBytes(self._bytes);
          const originalGetReader = self._bodyStream.getReader.bind(self._bodyStream);
          self._bodyStream.getReader = function () {
            self._disturbed = true;
            return originalGetReader();
          };
        }
        return self._bodyStream;
      },
    });
  }
  addBodyMethods(SevynResponse.prototype);
  SevynResponse.prototype.clone = function () {
    if (this._disturbed) throw new TypeError("Response.clone: body already consumed");
    const copy = new SevynResponse(null, {
      status: this.status === 0 ? 200 : this.status,
      statusText: this.statusText,
      headers: this.headers,
    });
    copy.status = this.status;
    copy.ok = this.ok;
    copy.url = this.url;
    copy.redirected = this.redirected;
    copy.type = this.type;
    copy._bytes = copyBytes(this._bytes);
    return copy;
  };
  SevynResponse.json = function (data, init) {
    const options = init || {};
    const headers = new SevynHeaders(options.headers || {});
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    return new SevynResponse(JSON.stringify(data), {
      status: options.status,
      statusText: options.statusText,
      headers: headers,
    });
  };
  SevynResponse.redirect = function (url, status) {
    const code = status == null ? 302 : Number(status);
    if ([301, 302, 303, 307, 308].indexOf(code) < 0)
      throw new RangeError("Response.redirect: invalid status");
    return new SevynResponse(null, {
      status: code,
      headers: { location: String(url) },
    });
  };
  SevynResponse.error = function () {
    const response = new SevynResponse(null, { status: 200 });
    response.status = 0;
    response.statusText = "";
    response.ok = false;
    response.type = "error";
    return response;
  };
  function sevynFetch(input, init) {
    if (
      init &&
      init.body &&
      typeof init.body === "object" &&
      typeof init.body.getReader === "function"
    ) {
      return readStreamToBytes(init.body).then(function (bytes) {
        const nextInit = {};
        for (const k of Object.keys(init)) nextInit[k] = init[k];
        nextInit.body = bytes;
        return sevynFetch(input, nextInit);
      });
    }
    if (init && formDataNeedsFiles(init.body)) {
      return resolveFormDataFiles(init.body).then(function (resolved) {
        const nextInit = {};
        for (const k of Object.keys(init)) nextInit[k] = init[k];
        nextInit.body = resolved;
        return sevynFetch(input, nextInit);
      });
    }
    let request;
    try {
      request = new SevynRequest(input, init);
      if (
        input instanceof SevynRequest &&
        (!init || init.body === undefined) &&
        input._bytes.length
      )
        input._disturbed = true;
    } catch (e) {
      return Promise.reject(e);
    }
    if (!httpRequest)
      return Promise.reject(
        new TypeError("fetch failed: no HTTP transport on this host"),
      );
    const signal = request.signal;
    return new Promise(function (resolve, reject) {
      let settled = false;
      const onAbort = function () {
        if (settled) return;
        settled = true;
        reject(
          signal.reason !== undefined
            ? signal.reason
            : domError("The operation was aborted", "AbortError"),
        );
      };
      if (signal && signal.aborted) {
        onAbort();
        return;
      }
      if (signal && typeof signal.addEventListener === "function")
        signal.addEventListener("abort", onAbort);
      const cleanup = function () {
        if (signal && typeof signal.removeEventListener === "function")
          signal.removeEventListener("abort", onAbort);
      };
      let result;
      try {
        result = httpRequest(
          request.method,
          request.url,
          headersToObject(request.headers),
          request._transportBody,
        );
      } catch (e) {
        cleanup();
        if (!settled) {
          settled = true;
          reject(e);
        }
        return;
      }
      // Abort rejects promptly; the underlying CLI/harness request
      // cannot be cancelled and its late result is dropped.
      Promise.resolve(result).then(
        function (r) {
          cleanup();
          if (settled) return;
          settled = true;
          const normalized = normalizeResult(r, request.url);
          const response = new SevynResponse(null, {
            status: normalized.status >= 200 ? normalized.status : 200,
            statusText: normalized.statusText,
            headers: normalized.headers,
          });
          response.status = normalized.status;
          response.ok = normalized.status >= 200 && normalized.status < 300;
          response.url = normalized.url;
          response.redirected = normalized.redirected;
          response._bytes = normalized.bytes;
          resolve(response);
        },
        function (e) {
          cleanup();
          if (settled) return;
          settled = true;
          reject(e);
        },
      );
    });
  }

  // Install only what the host lacks: Node harness natives and any
  // host-provided globals keep working untouched; on Hermes these
  // are the fetch/XHR stack. fetch additionally requires a
  // transport, so feature detection stays honest offline.
  if (typeof Headers === "undefined") globalThis.Headers = SevynHeaders;
  if (typeof Blob === "undefined") globalThis.Blob = SevynBlob;
  if (typeof File === "undefined") globalThis.File = SevynFile;
  if (typeof FormData === "undefined") globalThis.FormData = SevynFormData;
  if (typeof AbortSignal === "undefined") globalThis.AbortSignal = SevynAbortSignal;
  if (typeof AbortController === "undefined")
    globalThis.AbortController = SevynAbortController;
  if (typeof Request === "undefined") globalThis.Request = SevynRequest;
  if (typeof Response === "undefined") globalThis.Response = SevynResponse;
  if (typeof XMLHttpRequest === "undefined") globalThis.XMLHttpRequest = SevynXHR;
  if (typeof fetch === "undefined" && httpRequest) globalThis.fetch = sevynFetch;
  if (typeof ReadableStream === "undefined")
    globalThis.ReadableStream = SevynReadableStream;

  // These must survive setUpXHR (sign-in hang, 2026-12-09; Tokrah
  // launch throw #11): the vendored setUpXHR lazy-installs fetch /
  // Headers / Request / Response / XMLHttpRequest / FormData / Blob
  // from Libraries/Network + Libraries/Blob, whose send() goes
  // through the native RCTNetworking/BlobModule stubs here, so
  // requests would vanish silently. Lock the installed globals in
  // as non-configurable WRITABLE data properties: setUpXHR's
  // polyfillObjectProperty skips non-configurable properties, while
  // a later Object.defineProperty({value: wrapped}) (expo-router's
  // install.native) still succeeds on a writable property.
  for (const name of [
    "fetch",
    "Headers",
    "Request",
    "Response",
    "XMLHttpRequest",
    "AbortController",
    "AbortSignal",
    "FormData",
    "Blob",
    "File",
  ]) {
    if (typeof globalThis[name] === "function") {
      try {
        Object.defineProperty(globalThis, name, {
          value: globalThis[name],
          writable: true,
          enumerable: true,
          configurable: false,
        });
      } catch (e) {}
    }
  }

  // Keep the linter honest: isNode is intentionally unused beyond
  // documentation (transport selection is by __sevynHttpRequest /
  // Sevyn.exec presence, not by a Node check).
  void isNode;
})();
