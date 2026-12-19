// SevynOS W7 — react-native-reanimated, SevynOS-side implementation.
//
// The real package installs a native worklet runtime at load and
// cannot run on the SevynOS host, and vendored code is off-limits.
// This is a functional JS implementation of the API Tokrah uses:
// shared values are observable, withTiming/withSpring/withDecay/
// withDelay/withSequence/withRepeat actually animate on a frame
// scheduler, derived values and reactions track their dependencies,
// useAnimatedStyle/useAnimatedProps re-evaluate when the shared
// values they read change, entering animations play on mount, and
// gesture/scroll/frame handlers fire. Animation evaluation runs on
// the host frame loop (requestAnimationFrame from the Fabric host);
// animated style/props updates are applied through the host view's
// setNativeProps (FabricUIManager) so a gesture/shared-value change
// does NOT re-render React — re-render is only the fallback when a
// host ref has no setNativeProps. There is still no separate UI
// worklet thread: runOnUI/runOnJS execute the function, and
// unsupported surface warns once instead of faking success.
// Byte-identical copy in v2/app-build/stubs/ (parity test enforces).
const React = require("react");
// Fabric: animated components wrap the vendored RN components, not
// raw host strings — Fabric's view-config registry only knows
// RCTView/RCTText/... so createElement("View") throws (the Reels
// tab crash, 2026-12-12). Bare "react-native" resolves per-mode.
const RN = require("react-native");

const warned = new Set();
function warnOnce(key, message) {
  if (warned.has(key)) return;
  warned.add(key);
  if (typeof console !== "undefined" && console.warn)
    console.warn("[sevyn reanimated] " + message);
}

// ------------------------------------------------------------------
// Frame scheduler: requestAnimationFrame when the host provides it,
// otherwise a 16ms timer. One shared loop drives every animation.
const now = () =>
  typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
const frameCallbacks = new Set();
let frameScheduled = false;
let lastFrameTime = 0;
function scheduleFrame() {
  if (frameScheduled) return;
  frameScheduled = true;
  const tick = () => {
    frameScheduled = false;
    const t = now();
    const dt = lastFrameTime ? Math.min(64, t - lastFrameTime) : 16.7;
    lastFrameTime = t;
    for (const cb of Array.from(frameCallbacks)) {
      try {
        cb(t, dt);
      } catch (_e) {
        frameCallbacks.delete(cb);
      }
    }
    if (frameCallbacks.size) scheduleFrame();
    else lastFrameTime = 0;
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(tick);
  else setTimeout(tick, 16);
}
function onFrame(cb) {
  frameCallbacks.add(cb);
  scheduleFrame();
  return () => frameCallbacks.delete(cb);
}

// Dependency tracking: while a derived value / reaction / animated
// style evaluates, every SharedValue read registers itself.
let tracking = null;
function trackRead(sv) {
  if (tracking) tracking.add(sv);
}
function evaluateTracked(fn) {
  const deps = new Set();
  const prev = tracking;
  tracking = deps;
  try {
    return { value: fn(), deps };
  } finally {
    tracking = prev;
  }
}

const ANIMATION = "__sevynAnimation";
function isAnimation(v) {
  return !!v && typeof v === "object" && v[ANIMATION] === true;
}
function animation(kind, props) {
  return Object.assign({ [ANIMATION]: true, kind }, props);
}

class SharedValue {
  constructor(v) {
    this._value = isAnimation(v) ? 0 : v;
    this._listeners = new Map();
    this._nextListenerId = 1;
    this._cancel = null;
    if (isAnimation(v)) this.value = v;
  }
  get value() {
    trackRead(this);
    return this._value;
  }
  set value(v) {
    if (isAnimation(v)) {
      this._startAnimation(v);
      return;
    }
    this._stopAnimation(false);
    this._set(v);
  }
  _set(v) {
    if (Object.is(this._value, v)) return;
    this._value = v;
    for (const listener of Array.from(this._listeners.values())) {
      try {
        listener(v);
      } catch (_e) {}
    }
  }
  _stopAnimation(finished) {
    if (this._cancel) {
      const cancel = this._cancel;
      this._cancel = null;
      cancel(finished);
    }
  }
  _startAnimation(anim) {
    this._stopAnimation(false);
    const from = typeof this._value === "number" ? this._value : 0;
    this._cancel = runAnimation(
      anim,
      from,
      (v) => this._set(v),
      (finished, finalValue) => {
        this._cancel = null;
        if (finished && typeof finalValue === "number") this._set(finalValue);
        if (anim.callback) {
          try {
            anim.callback(finished);
          } catch (_e) {}
        }
      },
    );
  }
  addListener(listener) {
    const id = this._nextListenerId++;
    this._listeners.set(id, listener);
    return id;
  }
  removeListener(id) {
    this._listeners.delete(id);
  }
  modify(modifier, forceUpdate) {
    const next = modifier(this._value);
    if (forceUpdate) {
      this._value = next;
      for (const listener of Array.from(this._listeners.values())) listener(next);
    } else this.value = next;
  }
  get() {
    return this.value;
  }
  set(v) {
    this.value = v;
  }
}
function isSharedValue(v) {
  return v instanceof SharedValue;
}
function makeMutable(v) {
  return new SharedValue(v);
}
function cancelAnimation(sv) {
  if (sv && sv._stopAnimation) sv._stopAnimation(false);
}

// Runs an animation descriptor from `from`, calling emit(value)
// each frame and done(finished, finalValue) once. Returns cancel.
function runAnimation(anim, from, emit, done) {
  let cancelled = false;
  let stopFrame = null;
  let timer = null;
  let childCancel = null;
  const finish = (finished, finalValue) => {
    if (cancelled) return;
    cancelled = true;
    if (stopFrame) stopFrame();
    if (timer) clearTimeout(timer);
    done(finished, finalValue);
  };
  const cancel = (finished) => {
    if (childCancel) childCancel(finished);
    finish(finished, undefined);
  };

  switch (anim.kind) {
    case "timing": {
      const duration = Math.max(0, anim.config.duration ?? 300);
      const easing = anim.config.easing || Easing.inOut(Easing.quad);
      const to = anim.toValue;
      if (duration === 0 || typeof to !== "number") {
        emit(to);
        finish(true, to);
        break;
      }
      const start = now();
      stopFrame = onFrame((t) => {
        const p = Math.min(1, (t - start) / duration);
        emit(from + (to - from) * easing(p));
        if (p >= 1) finish(true, to);
      });
      break;
    }
    case "spring": {
      const cfg = anim.config;
      const to = anim.toValue;
      if (typeof to !== "number") {
        emit(to);
        finish(true, to);
        break;
      }
      const stiffness = cfg.stiffness ?? 100;
      const damping = cfg.damping ?? 10;
      const mass = cfg.mass ?? 1;
      const velocity0 = cfg.velocity ?? 0;
      let x = from;
      let v = velocity0;
      let last = now();
      const overshootClamping = !!cfg.overshootClamping;
      const restSpeed = cfg.restSpeedThreshold ?? 0.001;
      const restDisp = cfg.restDisplacementThreshold ?? 0.001;
      stopFrame = onFrame((t) => {
        // Sub-step for stability at stiff settings.
        let remaining = Math.min(0.064, (t - last) / 1000);
        last = t;
        const step = 1 / 240;
        while (remaining > 0) {
          const h = Math.min(step, remaining);
          const force = -stiffness * (x - to) - damping * v;
          v += (force / mass) * h;
          x += v * h;
          remaining -= h;
          if (overshootClamping && ((from < to && x > to) || (from > to && x < to))) {
            x = to;
            v = 0;
            break;
          }
        }
        emit(x);
        if (Math.abs(v) < restSpeed && Math.abs(x - to) < restDisp) {
          emit(to);
          finish(true, to);
        }
      });
      break;
    }
    case "decay": {
      const cfg = anim.config;
      let x = from;
      let v = cfg.velocity ?? 0;
      const deceleration = cfg.deceleration ?? 0.998;
      const clamp = cfg.clamp;
      let last = now();
      stopFrame = onFrame((t) => {
        const dt = Math.min(64, t - last);
        last = t;
        v *= Math.pow(deceleration, dt / 16.7);
        x += (v * dt) / 1000;
        if (clamp) {
          if (x < clamp[0]) {
            x = clamp[0];
            v = 0;
          } else if (x > clamp[1]) {
            x = clamp[1];
            v = 0;
          }
        }
        emit(x);
        if (Math.abs(v) < 1) finish(true, x);
      });
      break;
    }
    case "delay": {
      timer = setTimeout(
        () => {
          timer = null;
          childCancel = runAnimation(anim.inner, from, emit, (fin, fv) =>
            finish(fin, fv),
          );
        },
        Math.max(0, anim.delayMs),
      );
      break;
    }
    case "sequence": {
      let index = 0;
      let current = from;
      const next = () => {
        if (cancelled) return;
        if (index >= anim.items.length) {
          finish(true, current);
          return;
        }
        const item = anim.items[index++];
        childCancel = runAnimation(
          item,
          current,
          (v) => {
            current = v;
            emit(v);
          },
          (fin, fv) => {
            if (typeof fv === "number") current = fv;
            if (fin) next();
            else finish(false, undefined);
          },
        );
      };
      next();
      break;
    }
    case "repeat": {
      const total = anim.numberOfReps === -1 ? Infinity : anim.numberOfReps;
      let rep = 0;
      let current = from;
      const startValue = from;
      const next = () => {
        if (cancelled) return;
        if (rep >= total) {
          finish(true, current);
          return;
        }
        rep++;
        const reverseThis = anim.reverse && rep % 2 === 0 && isAnimation(anim.inner);
        const item = reverseThis ? reverseAnimation(anim.inner, startValue) : anim.inner;
        childCancel = runAnimation(
          item,
          current,
          (v) => {
            current = v;
            emit(v);
          },
          (fin, fv) => {
            if (typeof fv === "number") current = fv;
            if (fin) next();
            else finish(false, undefined);
          },
        );
      };
      next();
      break;
    }
    case "clamp": {
      const min = anim.config.min ?? -Infinity;
      const max = anim.config.max ?? Infinity;
      childCancel = runAnimation(
        anim.inner,
        from,
        (v) => emit(typeof v === "number" ? Math.min(max, Math.max(min, v)) : v),
        (fin, fv) =>
          finish(fin, typeof fv === "number" ? Math.min(max, Math.max(min, fv)) : fv),
      );
      break;
    }
    default:
      emit(anim.toValue);
      finish(true, anim.toValue);
  }
  return cancel;
}
function reverseAnimation(anim, toValue) {
  if (anim.kind === "timing" || anim.kind === "spring") {
    return animation(anim.kind, {
      toValue,
      config: anim.config,
      callback: undefined,
    });
  }
  return anim;
}

const withTiming = (toValue, config, callback) =>
  animation("timing", {
    toValue,
    config: config || {},
    callback: typeof config === "function" ? config : callback,
  });
const withSpring = (toValue, config, callback) =>
  animation("spring", {
    toValue,
    config: config || {},
    callback: typeof config === "function" ? config : callback,
  });
const withDecay = (config, callback) =>
  animation("decay", { config: config || {}, callback });
const withDelay = (delayMs, inner) => animation("delay", { delayMs, inner });
const withSequence = (...items) =>
  animation("sequence", {
    items: items.map((i) => (isAnimation(i) ? i : withTiming(i, { duration: 0 }))),
  });
const withRepeat = (inner, numberOfReps, reverse, callback) => {
  const anim = animation("repeat", {
    inner: isAnimation(inner) ? inner : withTiming(inner, { duration: 0 }),
    numberOfReps: numberOfReps ?? 2,
    reverse: !!reverse,
  });
  anim.callback = callback;
  return anim;
};
const withClamp = (config, inner) =>
  animation("clamp", {
    config: config || {},
    inner: isAnimation(inner) ? inner : withTiming(inner, { duration: 0 }),
  });

// ------------------------------------------------------------------
// Easing / interpolation
function cubicBezier(x1, y1, x2, y2) {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  const sampleX = (t) => ((ax * t + bx) * t + cx) * t;
  const sampleY = (t) => ((ay * t + by) * t + cy) * t;
  const sampleDX = (t) => (3 * ax * t + 2 * bx) * t + cx;
  return (x) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let t = x;
    for (let i = 0; i < 8; i++) {
      const err = sampleX(t) - x;
      if (Math.abs(err) < 1e-6) break;
      const d = sampleDX(t);
      if (Math.abs(d) < 1e-6) break;
      t -= err / d;
    }
    return sampleY(Math.max(0, Math.min(1, t)));
  };
}
const Easing = {
  linear: (t) => t,
  ease: cubicBezier(0.42, 0, 1, 1),
  quad: (t) => t * t,
  cubic: (t) => t * t * t,
  poly: (n) => (t) => Math.pow(t, n),
  sin: (t) => 1 - Math.cos((t * Math.PI) / 2),
  circle: (t) => 1 - Math.sqrt(1 - t * t),
  exp: (t) => Math.pow(2, 10 * (t - 1)),
  elastic:
    (bounciness = 1) =>
    (t) => {
      const p = bounciness * Math.PI;
      return 1 - Math.pow(Math.cos((t * p) / 2), 3) * Math.cos(t * p);
    },
  back:
    (s = 1.70158) =>
    (t) =>
      t * t * ((s + 1) * t - s),
  bounce: (t) => {
    if (t < 1 / 2.75) return 7.5625 * t * t;
    if (t < 2 / 2.75) return 7.5625 * (t -= 1.5 / 2.75) * t + 0.75;
    if (t < 2.5 / 2.75) return 7.5625 * (t -= 2.25 / 2.75) * t + 0.9375;
    return 7.5625 * (t -= 2.625 / 2.75) * t + 0.984375;
  },
  bezier: (x1, y1, x2, y2) => cubicBezier(x1, y1, x2, y2),
  bezierFn: (x1, y1, x2, y2) => cubicBezier(x1, y1, x2, y2),
  steps: (n) => (t) => Math.floor(t * n) / n,
  in: (e) => e,
  out: (e) => (t) => 1 - e(1 - t),
  inOut: (e) => (t) => (t < 0.5 ? e(2 * t) / 2 : 1 - e(2 * (1 - t)) / 2),
};
const Extrapolation = {
  EXTEND: "extend",
  CLAMP: "clamp",
  IDENTITY: "identity",
};
function interpolate(value, input, output, extrapolation) {
  if (!Array.isArray(input) || !Array.isArray(output) || input.length < 2) return value;
  const type =
    typeof extrapolation === "string"
      ? extrapolation
      : extrapolation && extrapolation.extrapolate;
  const left = (extrapolation && extrapolation.extrapolateLeft) || type || "extend";
  const right = (extrapolation && extrapolation.extrapolateRight) || type || "extend";
  if (value < input[0]) {
    if (left === "clamp") return output[0];
    if (left === "identity") return value;
  }
  if (value > input[input.length - 1]) {
    if (right === "clamp") return output[output.length - 1];
    if (right === "identity") return value;
  }
  let i = 0;
  while (i < input.length - 2 && value > input[i + 1]) i++;
  const inRange = input[i + 1] - input[i];
  const p = inRange === 0 ? 0 : (value - input[i]) / inRange;
  return output[i] + p * (output[i + 1] - output[i]);
}
function parseColor(c) {
  if (typeof c !== "string") return [0, 0, 0, 1];
  const hex = c.match(/^#([0-9a-f]{3,8})$/i);
  if (hex) {
    let h = hex[1];
    if (h.length === 3 || h.length === 4)
      h = h
        .split("")
        .map((ch) => ch + ch)
        .join("");
    const n = parseInt(h, 16);
    if (h.length === 8)
      return [(n >> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, (n & 255) / 255];
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const rgb = c.match(/rgba?\(([^)]+)\)/);
  if (rgb) {
    const parts = rgb[1].split(",").map((s) => parseFloat(s));
    return [parts[0] || 0, parts[1] || 0, parts[2] || 0, parts[3] ?? 1];
  }
  return [0, 0, 0, 1];
}
function interpolateColor(value, input, output, colorSpace) {
  if (colorSpace && String(colorSpace).toUpperCase() !== "RGB")
    warnOnce(
      "colorSpace",
      "interpolateColor colorSpace " + colorSpace + " unsupported; RGB used",
    );
  const channels = [0, 1, 2, 3].map((ch) =>
    interpolate(
      value,
      input,
      output.map((c) => parseColor(c)[ch]),
      Extrapolation.CLAMP,
    ),
  );
  return `rgba(${Math.round(channels[0])}, ${Math.round(channels[1])}, ${Math.round(channels[2])}, ${channels[3]})`;
}
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

// ------------------------------------------------------------------
// Hooks
function useSharedValue(initial) {
  const ref = React.useRef(null);
  if (ref.current === null) ref.current = new SharedValue(initial);
  return ref.current;
}
function subscribeDeps(deps, onChange) {
  const subs = [];
  for (const dep of deps) {
    const id = dep.addListener(onChange);
    subs.push(() => dep.removeListener(id));
  }
  return () => subs.forEach((u) => u());
}
function useDerivedValue(fn) {
  const ref = React.useRef(null);
  if (ref.current === null) {
    const derived = new SharedValue(undefined);
    const recompute = () => {
      const { value, deps } = evaluateTracked(fn);
      if (ref.current.unsubscribe) ref.current.unsubscribe();
      ref.current.unsubscribe = subscribeDeps(deps, recompute);
      derived._set(value);
    };
    ref.current = { derived, unsubscribe: null, recompute };
    const { value, deps } = evaluateTracked(fn);
    derived._value = value;
    ref.current.unsubscribe = subscribeDeps(deps, recompute);
  }
  // Keep the latest closure for recomputes.
  ref.current.recompute = () => {
    const { value, deps } = evaluateTracked(fn);
    if (ref.current.unsubscribe) ref.current.unsubscribe();
    ref.current.unsubscribe = subscribeDeps(deps, ref.current.recompute);
    ref.current.derived._set(value);
  };
  return ref.current.derived;
}
const ANIMATED_STYLE = "__sevynAnimatedStyle";
function useAnimatedStyle(fn) {
  // Returned as a descriptor; Animated.* components evaluate it and
  // re-render when a shared value it reads changes. Plain components
  // receiving it get the current snapshot via resolveAnimatedStyle
  // in createAnimatedComponent only — Tokrah passes these to
  // Animated.View, which is the supported path.
  const ref = React.useRef(null);
  if (ref.current === null) ref.current = { [ANIMATED_STYLE]: true, fn };
  ref.current.fn = fn;
  return ref.current;
}
function useAnimatedProps(fn) {
  return useAnimatedStyle(fn);
}
function resolveAnimated(descriptor) {
  return evaluateTracked(descriptor.fn);
}
function useAnimatedReaction(prepare, react) {
  const ref = React.useRef(null);
  if (ref.current === null) {
    let previous;
    let first = true;
    const run = () => {
      const { value, deps } = evaluateTracked(prepare);
      if (ref.current.unsubscribe) ref.current.unsubscribe();
      ref.current.unsubscribe = subscribeDeps(deps, run);
      react(value, first ? null : previous);
      previous = value;
      first = false;
    };
    ref.current = { unsubscribe: null, run };
    run();
  }
  return undefined;
}
function useAnimatedRef() {
  return React.useRef(null);
}
function measure(ref) {
  const node = ref && ref.current;
  if (!node) return null;
  // Fabric host refs expose measureInWindow/measure synchronously in
  // some builds; otherwise report the last onLayout we captured.
  if (node.__sevynLayout) return node.__sevynLayout;
  return { x: 0, y: 0, width: 0, height: 0, pageX: 0, pageY: 0 };
}
function scrollTo(ref, x, y, animated) {
  const node = ref && ref.current;
  if (node && node.scrollTo) node.scrollTo({ x, y, animated: !!animated });
}
function useAnimatedScrollHandler(handlers) {
  const ref = React.useRef(null);
  if (ref.current === null) {
    const ctx = {};
    ref.current = (event) => {
      const e = (event && event.nativeEvent) || event || {};
      const payload = {
        contentOffset: e.contentOffset || { x: 0, y: 0 },
        contentSize: e.contentSize || { width: 0, height: 0 },
        layoutMeasurement: e.layoutMeasurement || { width: 0, height: 0 },
        velocity: e.velocity || { x: 0, y: 0 },
        eventName: "onScroll",
      };
      if (typeof handlers === "function") handlers(payload, ctx);
      else if (handlers && handlers.onScroll) handlers.onScroll(payload, ctx);
    };
  }
  return ref.current;
}
function useAnimatedGestureHandler(handlers) {
  const ref = React.useRef(null);
  if (ref.current === null) {
    const ctx = {};
    let started = false;
    ref.current = (event) => {
      const e = (event && event.nativeEvent) || event || {};
      const state = e.state;
      if (!started && handlers.onStart) {
        handlers.onStart(e, ctx);
        started = true;
      } else if (state === 5 /* END */ || state === 3 /* CANCELLED */) {
        if (handlers.onEnd) handlers.onEnd(e, ctx);
        if (handlers.onFinish) handlers.onFinish(e, ctx, state === 5);
        started = false;
      } else if (handlers.onActive) handlers.onActive(e, ctx);
    };
  }
  return ref.current;
}
function useFrameCallback(callback, autostart = true) {
  const ref = React.useRef(null);
  if (ref.current === null) {
    let lastTimestamp = null;
    const frame = {
      isActive: false,
      setActive(active) {
        if (active === frame.isActive) return;
        frame.isActive = active;
        if (active) {
          lastTimestamp = null;
          frame._stop = onFrame((t) => {
            callback({
              timestamp: t,
              timeSincePreviousFrame: lastTimestamp === null ? null : t - lastTimestamp,
              timeSinceFirstFrame: t,
            });
            lastTimestamp = t;
          });
        } else if (frame._stop) {
          frame._stop();
          frame._stop = null;
        }
      },
    };
    ref.current = frame;
    if (autostart) frame.setActive(true);
  }
  return ref.current;
}
const useReducedMotion = () => false;
function useAnimatedKeyboard() {
  const ref = React.useRef(null);
  if (ref.current === null) {
    ref.current = {
      height: new SharedValue(0),
      state: new SharedValue(0),
    };
  }
  return ref.current;
}
function useAnimatedSensor() {
  warnOnce(
    "sensor",
    "useAnimatedSensor: no host sensor source; isAvailable=false, values stay 0",
  );
  const ref = React.useRef(null);
  if (ref.current === null) {
    ref.current = {
      sensor: {
        x: new SharedValue(0),
        y: new SharedValue(0),
        z: new SharedValue(0),
        qw: new SharedValue(1),
        qx: new SharedValue(0),
        qy: new SharedValue(0),
        qz: new SharedValue(0),
        yaw: new SharedValue(0),
        pitch: new SharedValue(0),
        roll: new SharedValue(0),
      },
      unregister: () => {},
      isAvailable: false,
    };
  }
  return ref.current;
}
function useEvent(handler, eventNames, rebuild) {
  void eventNames;
  void rebuild;
  const ref = React.useRef(null);
  if (ref.current === null) {
    ref.current = (event) => handler((event && event.nativeEvent) || event);
  }
  return ref.current;
}
function useHandler(handlers) {
  return { context: {}, doDependenciesDiffer: false, useWeb: false, handlers };
}
function useComposedEventHandler(handlers) {
  return (event) => handlers.forEach((h) => h && h(event));
}

// Worklet scheduling: one thread here, so these run the function.
const runOnJS =
  (fn) =>
  (...args) =>
    fn(...args);
const runOnUI =
  (fn) =>
  (...args) =>
    fn(...args);
const scheduleOnJS = (fn, ...args) => fn(...args);
const scheduleOnUI = (fn, ...args) => fn(...args);
const runOnRuntime =
  (_runtime, fn) =>
  (...args) =>
    fn(...args);
const scheduleOnRuntime = (_runtime, fn, ...args) => fn(...args);
const createWorkletRuntime = (name) => ({ name: name || "sevyn" });
const isWorkletFunction = (fn) => typeof fn === "function";
const executeOnUIRuntimeSync = (fn) => fn;

// ------------------------------------------------------------------
// Entering / exiting / layout animation builders
function makeBuilder(name, from, to) {
  const builder = {
    __sevynEntering: true,
    name,
    from,
    to,
    _duration: 300,
    _delay: 0,
    _easing: undefined,
    duration(ms) {
      builder._duration = ms;
      return builder;
    },
    delay(ms) {
      builder._delay = ms;
      return builder;
    },
    easing(e) {
      builder._easing = e;
      return builder;
    },
    springify() {
      builder._spring = true;
      return builder;
    },
    damping(v) {
      builder._damping = v;
      return builder;
    },
    stiffness(v) {
      builder._stiffness = v;
      return builder;
    },
    mass(v) {
      builder._mass = v;
      return builder;
    },
    withCallback(cb) {
      builder._callback = cb;
      return builder;
    },
    randomDelay() {
      return builder;
    },
    build() {
      return () => ({
        initialValues: from,
        animations: to,
      });
    },
  };
  return builder;
}
const builders = {};
function defineBuilder(name, from, to) {
  // Each access returns a fresh builder so chained .duration() in
  // one place never mutates another component's animation.
  Object.defineProperty(builders, name, {
    enumerable: true,
    get: () => makeBuilder(name, from, to),
  });
}
defineBuilder("FadeIn", { opacity: 0 }, { opacity: 1 });
defineBuilder("FadeOut", { opacity: 1 }, { opacity: 0 });
defineBuilder(
  "FadeInUp",
  { opacity: 0, transform: [{ translateY: 25 }] },
  { opacity: 1, transform: [{ translateY: 0 }] },
);
defineBuilder(
  "FadeInDown",
  { opacity: 0, transform: [{ translateY: -25 }] },
  { opacity: 1, transform: [{ translateY: 0 }] },
);
defineBuilder(
  "FadeInLeft",
  { opacity: 0, transform: [{ translateX: -25 }] },
  { opacity: 1, transform: [{ translateX: 0 }] },
);
defineBuilder(
  "FadeInRight",
  { opacity: 0, transform: [{ translateX: 25 }] },
  { opacity: 1, transform: [{ translateX: 0 }] },
);
defineBuilder(
  "FadeOutUp",
  { opacity: 1 },
  { opacity: 0, transform: [{ translateY: -25 }] },
);
defineBuilder(
  "FadeOutDown",
  { opacity: 1 },
  { opacity: 0, transform: [{ translateY: 25 }] },
);
defineBuilder(
  "FadeOutLeft",
  { opacity: 1 },
  { opacity: 0, transform: [{ translateX: -25 }] },
);
defineBuilder(
  "FadeOutRight",
  { opacity: 1 },
  { opacity: 0, transform: [{ translateX: 25 }] },
);
defineBuilder(
  "SlideInUp",
  { transform: [{ translateY: 100 }] },
  { transform: [{ translateY: 0 }] },
);
defineBuilder(
  "SlideInDown",
  { transform: [{ translateY: -100 }] },
  { transform: [{ translateY: 0 }] },
);
defineBuilder(
  "SlideInLeft",
  { transform: [{ translateX: -100 }] },
  { transform: [{ translateX: 0 }] },
);
defineBuilder(
  "SlideInRight",
  { transform: [{ translateX: 100 }] },
  { transform: [{ translateX: 0 }] },
);
defineBuilder("SlideOutUp", {}, { transform: [{ translateY: -100 }] });
defineBuilder("SlideOutDown", {}, { transform: [{ translateY: 100 }] });
defineBuilder("SlideOutLeft", {}, { transform: [{ translateX: -100 }] });
defineBuilder("SlideOutRight", {}, { transform: [{ translateX: 100 }] });
defineBuilder(
  "ZoomIn",
  { opacity: 0, transform: [{ scale: 0 }] },
  { opacity: 1, transform: [{ scale: 1 }] },
);
defineBuilder(
  "ZoomOut",
  { opacity: 1, transform: [{ scale: 1 }] },
  { opacity: 0, transform: [{ scale: 0 }] },
);
defineBuilder(
  "BounceIn",
  { opacity: 0, transform: [{ scale: 0.3 }] },
  { opacity: 1, transform: [{ scale: 1 }] },
);
defineBuilder(
  "FlipInXUp",
  { opacity: 0, transform: [{ rotateX: "90deg" }] },
  { opacity: 1, transform: [{ rotateX: "0deg" }] },
);
defineBuilder(
  "FlipInYLeft",
  { opacity: 0, transform: [{ rotateY: "90deg" }] },
  { opacity: 1, transform: [{ rotateY: "0deg" }] },
);
defineBuilder(
  "LightSpeedInLeft",
  { opacity: 0, transform: [{ translateX: -100 }] },
  { opacity: 1, transform: [{ translateX: 0 }] },
);
defineBuilder(
  "PinwheelIn",
  { opacity: 0, transform: [{ rotate: "-180deg" }, { scale: 0 }] },
  { opacity: 1, transform: [{ rotate: "0deg" }, { scale: 1 }] },
);
defineBuilder(
  "RotateInDownLeft",
  { opacity: 0, transform: [{ rotate: "-45deg" }] },
  { opacity: 1, transform: [{ rotate: "0deg" }] },
);
defineBuilder(
  "RollInLeft",
  { opacity: 0, transform: [{ translateX: -100 }, { rotate: "-120deg" }] },
  { opacity: 1, transform: [{ translateX: 0 }, { rotate: "0deg" }] },
);
defineBuilder(
  "StretchInX",
  { transform: [{ scaleX: 0 }] },
  { transform: [{ scaleX: 1 }] },
);
defineBuilder(
  "StretchInY",
  { transform: [{ scaleY: 0 }] },
  { transform: [{ scaleY: 1 }] },
);
const Layout = makeBuilder("Layout", {}, {});
const LinearTransition = makeBuilder("LinearTransition", {}, {});
const CurvedTransition = makeBuilder("CurvedTransition", {}, {});
const FadingTransition = makeBuilder("FadingTransition", {}, {});
const SequencedTransition = makeBuilder("SequencedTransition", {}, {});
const JumpingTransition = makeBuilder("JumpingTransition", {}, {});

// Interpolates a style object between from/to at progress p for
// entering animations (numbers, opacity, transform entries).
function interpolateStyle(from, to, p) {
  const out = {};
  const keys = new Set([...Object.keys(from || {}), ...Object.keys(to || {})]);
  for (const key of keys) {
    if (key === "transform") {
      const fromT = (from && from.transform) || [];
      const toT = (to && to.transform) || [];
      const names = [];
      for (const entry of [...fromT, ...toT]) {
        const name = Object.keys(entry)[0];
        if (!names.includes(name)) names.push(name);
      }
      out.transform = names.map((name) => {
        const f = fromT.find((e) => name in e);
        const t = toT.find((e) => name in e);
        const fv = f ? f[name] : name.startsWith("scale") ? 1 : 0;
        const tv = t ? t[name] : name.startsWith("scale") ? 1 : 0;
        if (typeof fv === "number" && typeof tv === "number")
          return { [name]: fv + (tv - fv) * p };
        const fNum = parseFloat(fv) || 0;
        const tNum = parseFloat(tv) || 0;
        const unit = String(tv).replace(/[-0-9.]/g, "") || "deg";
        return { [name]: `${fNum + (tNum - fNum) * p}${unit}` };
      });
    } else if (
      typeof (from && from[key]) === "number" &&
      typeof (to && to[key]) === "number"
    ) {
      out[key] = from[key] + (to[key] - from[key]) * p;
    } else if (to && key in to) out[key] = p >= 1 ? to[key] : from && from[key];
    else out[key] = from[key];
  }
  return out;
}

// ------------------------------------------------------------------
// Animated components: evaluate animated style/props descriptors,
// subscribe to the shared values they read, play entering
// animations, and forward everything else untouched.
function flattenStyle(style, acc) {
  if (!style) return acc;
  if (Array.isArray(style)) {
    for (const s of style) flattenStyle(s, acc);
    return acc;
  }
  if (style[ANIMATED_STYLE]) {
    acc.animated.push(style);
    return acc;
  }
  acc.plain.push(style);
  return acc;
}
function createAnimatedComponent(Component) {
  function AnimatedComponent(props) {
    const [, setTick] = React.useState(0);
    const stateRef = React.useRef(null);
    if (stateRef.current === null) {
      stateRef.current = {
        unsubscribe: null,
        innerRef: { current: null },
        enteringProgress: props && props.entering ? 0 : 1,
        enteringDone: !(props && props.entering),
        descriptors: [],
        animatedPropsDescriptor: null,
        plain: [],
        entering: null,
      };
    }
    const state = stateRef.current;
    if (props && props.exiting)
      warnOnce(
        "exiting",
        "exiting animations need a keeping-mounted wrapper the host does not provide; component unmounts immediately",
      );
    if (props && props.layout)
      warnOnce(
        "layout",
        "layout transition animations are not host-driven yet; layout changes apply immediately",
      );

    // Apply current animated style/props straight to the host view.
    // Returns true when the native path took it (no React re-render).
    const applyNative = () => {
      const node = state.innerRef.current;
      if (!node || typeof node.setNativeProps !== "function") return false;
      const resolved = state.descriptors.map((d) => resolveAnimated(d).value);
      const style = [...state.plain, ...resolved];
      if (state.entering && !state.enteringDone)
        style.push(
          interpolateStyle(
            state.entering.from,
            state.entering.to,
            state.enteringProgress,
          ),
        );
      const next = { style };
      if (state.animatedPropsDescriptor)
        Object.assign(next, resolveAnimated(state.animatedPropsDescriptor).value || {});
      try {
        node.setNativeProps(next);
        return true;
      } catch (_e) {
        return false;
      }
    };
    state.applyNative = applyNative;
    const notify = () => {
      if (!applyNative()) setTick((n) => n + 1);
    };
    state.notify = notify;

    // Entering animation, once on mount; frames go native when possible.
    if (props && props.entering && !state.enteringStarted) {
      state.enteringStarted = true;
      state.entering = props.entering;
      const builder = props.entering;
      const startAt = now() + (builder._delay || 0);
      const duration = Math.max(1, builder._duration || 300);
      const easing = builder._easing || Easing.out(Easing.quad);
      const stop = onFrame((t) => {
        if (t < startAt) return;
        const p = Math.min(1, (t - startAt) / duration);
        state.enteringProgress = easing(p);
        notify();
        if (p >= 1) {
          state.enteringDone = true;
          stop();
          notify();
          if (builder._callback) builder._callback(true);
        }
      });
    }

    const { plain, animated } = flattenStyle(props && props.style, {
      plain: [],
      animated: [],
    });
    state.plain = plain;
    state.descriptors = animated;
    state.animatedPropsDescriptor =
      props && props.animatedProps && props.animatedProps[ANIMATED_STYLE]
        ? props.animatedProps
        : null;
    const deps = new Set();
    const resolved = animated.map((descriptor) => {
      const result = resolveAnimated(descriptor);
      result.deps.forEach((d) => deps.add(d));
      return result.value;
    });
    let animatedProps = {};
    if (state.animatedPropsDescriptor) {
      const result = resolveAnimated(state.animatedPropsDescriptor);
      result.deps.forEach((d) => deps.add(d));
      animatedProps = result.value || {};
    }
    const depKey = Array.from(deps)
      .map(
        (d) => d._nextListenerId + ":" + (d.__sevynId || (d.__sevynId = Math.random())),
      )
      .join(",");
    if (state.depKey !== depKey) {
      state.depKey = depKey;
      if (state.unsubscribe) state.unsubscribe();
      state.unsubscribe = subscribeDeps(deps, () => state.notify());
    }

    const style = [...plain, ...resolved];
    if (props && props.entering && !state.enteringDone) {
      style.push(
        interpolateStyle(props.entering.from, props.entering.to, state.enteringProgress),
      );
    }
    const nextProps = Object.assign({}, props, animatedProps, { style });
    delete nextProps.entering;
    delete nextProps.exiting;
    delete nextProps.layout;
    delete nextProps.animatedProps;
    // Merge our host ref with the caller's ref.
    const userRef = props && props.ref;
    nextProps.ref = (node) => {
      state.innerRef.current = node;
      if (typeof userRef === "function") userRef(node);
      else if (userRef && typeof userRef === "object") userRef.current = node;
    };
    const userOnLayout = props && props.onLayout;
    nextProps.onLayout = (event) => {
      const layout = event && event.nativeEvent && event.nativeEvent.layout;
      if (layout && state.innerRef.current) {
        state.innerRef.current.__sevynLayout = Object.assign(
          { pageX: layout.x, pageY: layout.y },
          layout,
        );
      }
      if (userOnLayout) userOnLayout(event);
    };
    return React.createElement(Component, nextProps, props && props.children);
  }
  AnimatedComponent.displayName =
    "Animated(" + (Component.displayName || Component.name || "Component") + ")";
  return AnimatedComponent;
}

const Animated = {
  View: createAnimatedComponent(RN.View),
  Text: createAnimatedComponent(RN.Text),
  Image: createAnimatedComponent(RN.Image),
  ScrollView: createAnimatedComponent(RN.ScrollView),
  FlatList: createAnimatedComponent(RN.FlatList || RN.ScrollView),
  createAnimatedComponent,
  useSharedValue,
  useDerivedValue,
  useAnimatedStyle,
  useAnimatedProps,
  addWhitelistedNativeProps: () => {},
  addWhitelistedUIProps: () => {},
};

function LayoutAnimationConfig(props) {
  return React.createElement(React.Fragment, null, props && props.children);
}
function ScreenTransition(props) {
  return React.createElement(React.Fragment, null, props && props.children);
}

module.exports = Object.assign({}, builders, {
  default: Animated,
  Animated,
  SharedValue,
  isSharedValue,
  makeMutable,
  useSharedValue,
  useDerivedValue,
  useAnimatedStyle,
  useAnimatedProps,
  useAnimatedReaction,
  useAnimatedRef,
  useAnimatedScrollHandler,
  useAnimatedGestureHandler,
  useAnimatedKeyboard,
  useAnimatedSensor,
  useFrameCallback,
  useReducedMotion,
  useEvent,
  useHandler,
  useComposedEventHandler,
  runOnJS,
  runOnUI,
  scheduleOnJS,
  scheduleOnUI,
  runOnRuntime,
  scheduleOnRuntime,
  createWorkletRuntime,
  isWorkletFunction,
  executeOnUIRuntimeSync,
  withTiming,
  withSpring,
  withDecay,
  withDelay,
  withSequence,
  withRepeat,
  withClamp,
  cancelAnimation,
  interpolate,
  interpolateColor,
  clamp,
  Extrapolation,
  Easing,
  measure,
  scrollTo,
  Layout,
  LinearTransition,
  CurvedTransition,
  FadingTransition,
  SequencedTransition,
  JumpingTransition,
  LayoutAnimationConfig,
  ScreenTransition,
  AnimatedScreenTransition: ScreenTransition,
  GoBackGesture: { Progress: new SharedValue(0) },
  SensorType: {
    ACCELEROMETER: 1,
    GYROSCOPE: 2,
    GRAVITY: 3,
    MAGNETIC_FIELD: 4,
    ROTATION: 5,
  },
  KeyboardState: { UNKNOWN: 0, OPENING: 1, OPEN: 2, CLOSING: 3, CLOSED: 4 },
  ReduceMotion: { System: "system", Always: "always", Never: "never" },
  // Test hooks (not part of the upstream API).
  __test: { SharedValue, runAnimation, interpolateStyle, onFrame, warnOnce },
});
Object.defineProperty(module.exports, "__esModule", { value: true });
