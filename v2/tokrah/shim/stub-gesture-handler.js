// SevynOS — react-native-gesture-handler, SevynOS-side
// (real-not-shims nav slice). Byte-identical in v2/tokrah/shim
// and v2/app-build/stubs — user apps previously got a 75-line
// no-op; now they get the same recognisers Tokrah gets.
//
// Host backing: Fabric delivers real multi-touch TouchEvents
// (wl_touch points, identifier per finger — pinch/rotation fire
// on device), left-button mouse as touch, right/middle as
// pointer-only, hover as pointer-only. Recognisers run in JS on
// those events (onTouchStart/Move/End/Cancel); there is no
// separate native recogniser thread, so callbacks are JS-thread
// (runOnJS is a no-op because everything already runs there).
// Force touch and trackpad two-finger have no hardware/host
// signal and warn once instead of faking it. GestureDetector injects those handlers into its single
// child (preserving the child's layout/props and chaining any
// handlers the child already had); recognisers run a small state
// machine per gesture and fire the chainable callbacks with RNGH-
// shaped payloads (x/y, absoluteX/Y, translation, velocity, scale,
// rotation, state, handlerTag, numberOfPointers).
//
// Fabric-safety: components come from bare "react-native", which
// resolves per-mode (vendored 0.88.1 in Fabric, the shim in
// reconciler mode) — never raw host strings like "View", whose
// view-config the Fabric registry does not know. No vendored code
// is touched; callbacks are plain JS (runOnJS is accepted and is a
// no-op because everything already runs on the JS thread, so
// worklet-style callbacks that mutate shared values just work).
const React = require("react");
const RN = require("react-native");

const View = RN.View;
const Pressable = RN.Pressable || RN.TouchableOpacity || View;

// Hook access that tolerates being called outside a React render
// (the shim test harnesses invoke components directly as functions).
// In a real render these are the ordinary hooks, in the same order
// every time; outside one they degrade to per-call stand-ins and
// the components fall back to WeakMap-keyed state (see below).
function safeUseRef(initial) {
  try {
    return React.useRef(initial);
  } catch (err) {
    return { current: initial, __sevynFallback: true };
  }
}
function safeUseState(initial) {
  try {
    return React.useState(initial);
  } catch (err) {
    let value = initial;
    return [
      value,
      (next) => {
        value = typeof next === "function" ? next(value) : next;
      },
    ];
  }
}
function safeUseEffect(fn, deps) {
  try {
    React.useEffect(fn, deps);
  } catch (err) {
    /* no renderer: nothing to clean up */
  }
}
function safeUseImperativeHandle(ref, create) {
  try {
    React.useImperativeHandle(ref, create);
  } catch (err) {
    if (ref) ref.current = create();
  }
}

// ---------------------------------------------------------------------------
// Enums (values match RNGH so persisted/compared numbers stay correct)
// ---------------------------------------------------------------------------
const State = {
  UNDETERMINED: 0,
  FAILED: 1,
  BEGAN: 2,
  CANCELLED: 3,
  ACTIVE: 4,
  END: 5,
};
const Directions = { RIGHT: 1, LEFT: 2, UP: 4, DOWN: 8 };
// RNGH MouseButton bitmask values.
const MouseButton = { LEFT: 1, RIGHT: 2, MIDDLE: 4 };
const gestureWarnedOnce = new Set();
function warnGestureOnce(key, message) {
  if (gestureWarnedOnce.has(key)) return;
  gestureWarnedOnce.add(key);
  if (typeof console !== "undefined" && console.warn) {
    console.warn("[sevynos-gesture] " + message);
  }
}
const TouchEventType = {
  UNDETERMINED: 0,
  TOUCHES_DOWN: 1,
  TOUCHES_MOVE: 2,
  TOUCHES_UP: 3,
  TOUCHES_CANCELLED: 4,
};

// ---------------------------------------------------------------------------
// Gesture builders
// ---------------------------------------------------------------------------
let nextHandlerTag = 1;

const CALLBACK_KEYS = [
  "onBegin",
  "onStart",
  "onUpdate",
  "onChange",
  "onEnd",
  "onFinalize",
  "onTouchesDown",
  "onTouchesMove",
  "onTouchesUp",
  "onTouchesCancelled",
  "onHoverIn",
  "onHoverOut",
];
const CONFIG_KEYS = [
  "minDistance",
  "maxDistance",
  "minPointers",
  "maxPointers",
  "numberOfPointers",
  "averageTouches",
  "enableTrackpadTwoFingerGesture",
  "activeOffsetX",
  "activeOffsetY",
  "failOffsetX",
  "failOffsetY",
  "minVelocity",
  "minVelocityX",
  "minVelocityY",
  "maxDuration",
  "maxDelay",
  "numberOfTaps",
  "minDuration",
  "direction",
  "maxDeltaX",
  "maxDeltaY",
  "shouldCancelWhenOutside",
  "hitSlop",
  "cancelsTouchesInView",
  "disallowInterruption",
  "shouldActivateOnStart",
  "mouseButton",
  "activeCursor",
  "userSelect",
  "touchAction",
  "minForce",
  "maxForce",
  "activateAfterLongPress",
];

function defaultConfig(type) {
  const base = { enabled: true, runOnJS: true, averageTouches: true };
  switch (type) {
    case "pan":
      return Object.assign(base, { minDistance: 10, minPointers: 1 });
    case "tap":
      return Object.assign(base, {
        numberOfTaps: 1,
        numberOfPointers: 1,
        maxDuration: 500,
        maxDelay: 500,
        maxDistance: 10,
      });
    case "longPress":
      return Object.assign(base, {
        minDuration: 500,
        maxDistance: 10,
        numberOfPointers: 1,
      });
    case "fling":
      return Object.assign(base, { minVelocity: 500, numberOfPointers: 1 });
    case "pinch":
    case "rotation":
      return Object.assign(base, { numberOfPointers: 2 });
    case "native":
      return Object.assign(base, { shouldActivateOnStart: true });
    default:
      return base;
  }
}

function makeGesture(type, composedGestures, compositionType) {
  const g = {
    __isSevynGesture: true,
    type: type,
    handlerTag: nextHandlerTag++,
    testId: undefined,
    config: defaultConfig(type),
    callbacks: {},
    gestures: composedGestures || null,
    compositionType: compositionType || null,
    // External relations, resolved against the runtime registry.
    simultaneousExternal: [],
    requireExternalToFail: [],
    blocksExternal: [],
  };
  CALLBACK_KEYS.forEach((key) => {
    g[key] = (cb) => {
      g.callbacks[key] = cb;
      return g;
    };
  });
  CONFIG_KEYS.forEach((key) => {
    g[key] = (value) => {
      g.config[key] = value;
      return g;
    };
  });
  g.enabled = (value) => {
    g.config.enabled = value !== false;
    return g;
  };
  // Everything already runs on the JS thread; accepted for API parity.
  g.runOnJS = (value) => {
    g.config.runOnJS = value !== false;
    return g;
  };
  g.withTestId = (id) => {
    g.testId = id;
    g.config.testId = id;
    return g;
  };
  g.testId = g.withTestId;
  g.withRef = (ref) => {
    if (ref) ref.current = g;
    g.config.ref = ref;
    return g;
  };
  const relation =
    (list) =>
    (...args) => {
      args.forEach((arg) => {
        if (Array.isArray(arg)) list.push.apply(list, arg);
        else if (arg != null) list.push(arg);
      });
      return g;
    };
  g.simultaneousWithExternalGesture = relation(g.simultaneousExternal);
  g.requireExternalGestureToFail = relation(g.requireExternalToFail);
  g.blocksExternalGesture = relation(g.blocksExternal);
  // Legacy-flavoured aliases occasionally chained on new gestures.
  g.simultaneousHandlers = g.simultaneousWithExternalGesture;
  g.waitFor = g.requireExternalGestureToFail;
  return g;
}

function flattenInto(gesture, path, groups, out) {
  if (!gesture) return;
  if (Array.isArray(gesture)) {
    // A bare array is treated as Simultaneous.
    gesture.forEach((child, i) =>
      flattenInto(
        child,
        path + "." + i,
        groups.concat([{ kind: "simultaneous", id: path }]),
        out,
      ),
    );
    return;
  }
  if (gesture.gestures && gesture.gestures.length) {
    gesture.gestures.forEach((child, i) =>
      flattenInto(
        child,
        path + "." + i,
        groups.concat([{ kind: gesture.compositionType, id: path }]),
        out,
      ),
    );
    return;
  }
  out.push({ path: path, gesture: gesture, groups: groups });
}

const Gesture = {
  Tap: () => makeGesture("tap"),
  Pan: () => makeGesture("pan"),
  Pinch: () => makeGesture("pinch"),
  Rotation: () => makeGesture("rotation"),
  LongPress: () => makeGesture("longPress"),
  Fling: () => makeGesture("fling"),
  Hover: () => makeGesture("hover"),
  Native: () => makeGesture("native"),
  Manual: () => makeGesture("manual"),
  ForceTouch: () => {
    warnGestureOnce(
      "force-touch",
      "ForceTouch: no force hardware signal on SevynOS; " +
        "recogniser behaves as Tap and minForce is ignored",
    );
    return makeGesture("tap");
  },
  Race: (...gs) => makeGesture("composed", gs, "race"),
  Simultaneous: (...gs) => makeGesture("composed", gs, "simultaneous"),
  Exclusive: (...gs) => makeGesture("composed", gs, "exclusive"),
};

// ---------------------------------------------------------------------------
// Runtime registry (for external-gesture relations across detectors)
// ---------------------------------------------------------------------------
const allRuntimes = new Set();

function resolveExternalRuntimes(refs, self) {
  const found = [];
  (refs || []).forEach((ref) => {
    let tag = null;
    let testId = null;
    if (typeof ref === "number") tag = ref;
    else if (typeof ref === "string") testId = ref;
    else if (ref && ref.__isSevynGesture) tag = ref.handlerTag;
    else if (ref && ref.current) {
      if (ref.current.__isSevynGesture) tag = ref.current.handlerTag;
      else if (typeof ref.current.handlerTag === "number") tag = ref.current.handlerTag;
    }
    allRuntimes.forEach((rt) => {
      if (rt === self) return;
      if (tag != null && rt.handlerTag === tag) found.push(rt);
      else if (testId != null && rt.testId === testId) found.push(rt);
    });
  });
  return found;
}

function isSimultaneousPair(a, b) {
  const check = (rt, other) =>
    resolveExternalRuntimes(rt.gesture.simultaneousExternal, rt).indexOf(other) !== -1;
  return check(a, b) || check(b, a);
}

// ---------------------------------------------------------------------------
// Recogniser runtime
// ---------------------------------------------------------------------------
function createRuntime(session, descriptor) {
  const rt = {
    session: session,
    path: descriptor.path,
    gesture: descriptor.gesture,
    groups: descriptor.groups,
    handlerTag: descriptor.gesture.handlerTag,
    testId: descriptor.gesture.testId,
    phase: "idle", // idle|possible|waiting|pending|active|ended|failed|cancelled
    beganFired: false,
    startTime: 0,
    downCentroid: null,
    startCentroid: null,
    lastCentroid: null,
    lastTimestamp: 0,
    velocityX: 0,
    velocityY: 0,
    translationX: 0,
    translationY: 0,
    prevTranslationX: 0,
    prevTranslationY: 0,
    startDistance: 0,
    scale: 1,
    prevScale: 1,
    scaleVelocity: 0,
    startAngle: 0,
    prevAngle: 0,
    rotation: 0,
    prevRotation: 0,
    rotationVelocity: 0,
    tapCount: 0,
    timer: null,
    pending: null, // {payload, continuation} deferred activation
    lastPayload: null,
    hoverInside: false,
  };
  allRuntimes.add(rt);
  return rt;
}

function clearTimer(rt) {
  if (rt.timer != null) {
    clearTimeout(rt.timer);
    rt.timer = null;
  }
}

function destroyRuntime(rt) {
  clearTimer(rt);
  rt.pending = null;
  allRuntimes.delete(rt);
}

function fire(rt, key, payload, extra) {
  const cb = rt.gesture.callbacks[key];
  if (typeof cb !== "function") return;
  try {
    cb(payload, extra);
  } catch (err) {
    // A throwing user callback must not break the touch pipeline.
    if (typeof console !== "undefined" && console.warn)
      console.warn("[sevynos-gesture] " + key + " callback threw", err);
  }
}

function centroidOf(touches, average) {
  if (!touches.length) return { x: 0, y: 0, absoluteX: 0, absoluteY: 0 };
  if (average === false) {
    const t = touches[0];
    return { x: t.x, y: t.y, absoluteX: t.absoluteX, absoluteY: t.absoluteY };
  }
  let x = 0,
    y = 0,
    ax = 0,
    ay = 0;
  touches.forEach((t) => {
    x += t.x;
    y += t.y;
    ax += t.absoluteX;
    ay += t.absoluteY;
  });
  const n = touches.length;
  return { x: x / n, y: y / n, absoluteX: ax / n, absoluteY: ay / n };
}

function buildPayload(rt, ctx, state) {
  const cfg = rt.gesture.config;
  const touches = ctx.touches;
  const c = centroidOf(touches, cfg.averageTouches);
  const payload = {
    handlerTag: rt.handlerTag,
    state: state,
    numberOfPointers: touches.length,
    x: c.x,
    y: c.y,
    absoluteX: c.absoluteX,
    absoluteY: c.absoluteY,
    translationX: rt.translationX,
    translationY: rt.translationY,
    velocityX: rt.velocityX,
    velocityY: rt.velocityY,
    scale: rt.scale,
    focalX: c.x,
    focalY: c.y,
    rotation: rt.rotation,
    anchorX: c.x,
    anchorY: c.y,
    duration: ctx.timestamp - rt.startTime,
  };
  if (rt.gesture.type === "pinch") payload.velocity = rt.scaleVelocity;
  if (rt.gesture.type === "rotation") payload.velocity = rt.rotationVelocity;
  rt.lastPayload = payload;
  return payload;
}

function changePayload(rt, payload) {
  const change = Object.assign({}, payload, {
    changeX: rt.translationX - rt.prevTranslationX,
    changeY: rt.translationY - rt.prevTranslationY,
    scaleChange: rt.prevScale ? rt.scale / rt.prevScale : 1,
    rotationChange: rt.rotation - rt.prevRotation,
  });
  rt.prevTranslationX = rt.translationX;
  rt.prevTranslationY = rt.translationY;
  rt.prevScale = rt.scale;
  rt.prevRotation = rt.rotation;
  return change;
}

function stateManagerFor(rt, ctx) {
  return {
    begin: () => beginGesture(rt, ctx),
    activate: () => {
      if (rt.phase !== "active") {
        const result = attemptActivate(rt, buildPayload(rt, ctx, State.ACTIVE));
        if (result === "deferred")
          rt.pending = { payload: rt.lastPayload, continuation: null };
      }
    },
    fail: () => failGesture(rt, buildPayload(rt, ctx, State.FAILED), false),
    end: () => {
      if (rt.phase === "active") endGesture(rt, buildPayload(rt, ctx, State.END));
      else failGesture(rt, buildPayload(rt, ctx, State.FAILED), false);
    },
  };
}

// --- arbitration ------------------------------------------------------------

function siblingsInGroup(rt, kind) {
  const out = [];
  rt.session.runtimes.forEach((other) => {
    if (other === rt) return;
    const shared = other.groups.some(
      (g) =>
        g.kind === kind &&
        rt.groups.some((mine) => mine.kind === kind && mine.id === g.id),
    );
    if (shared) out.push(other);
  });
  return out;
}

// Returns "active" | "deferred" | "failed".
function attemptActivate(rt, payload) {
  if (rt.phase === "active") return "active";
  // External gestures that must fail first.
  const blockers = resolveExternalRuntimes(rt.gesture.requireExternalToFail, rt);
  for (const other of blockers) {
    if (other.phase === "active") {
      failGesture(rt, payload, false);
      return "failed";
    }
    if (
      other.phase === "possible" ||
      other.phase === "waiting" ||
      other.phase === "pending"
    )
      return "deferred";
  }
  // Race / Exclusive: an already-active sibling wins.
  for (const kind of ["race", "exclusive"]) {
    for (const other of siblingsInGroup(rt, kind)) {
      if (isSimultaneousPair(rt, other)) continue;
      if (other.phase === "active") {
        failGesture(rt, payload, false);
        return "failed";
      }
    }
  }
  // Exclusive priority: earlier siblings still in play defer us
  // (e.g. Exclusive(doubleTap, singleTap) holds the single tap
  // until the double tap fails or wins).
  const order = Array.from(rt.session.runtimes.values());
  for (const other of siblingsInGroup(rt, "exclusive")) {
    if (isSimultaneousPair(rt, other)) continue;
    if (order.indexOf(other) > order.indexOf(rt)) continue;
    if (
      other.phase === "possible" ||
      other.phase === "waiting" ||
      other.phase === "pending"
    )
      return "deferred";
  }
  rt.phase = "active";
  rt.pending = null;
  const startPayload = Object.assign({}, payload, { state: State.ACTIVE });
  rt.lastPayload = startPayload;
  fire(rt, "onStart", startPayload);
  // Race / Exclusive losers fail now.
  for (const kind of ["race", "exclusive"]) {
    siblingsInGroup(rt, kind).forEach((other) => {
      if (isSimultaneousPair(rt, other)) return;
      if (
        other.phase === "possible" ||
        other.phase === "waiting" ||
        other.phase === "pending"
      )
        failGesture(
          other,
          other.lastPayload || buildPayload(other, rt.session.lastCtx, State.FAILED),
          false,
        );
    });
  }
  // Gestures this one blocks fail too.
  resolveExternalRuntimes(rt.gesture.blocksExternal, rt).forEach((other) => {
    if (
      other.phase === "possible" ||
      other.phase === "waiting" ||
      other.phase === "pending"
    )
      failGesture(
        other,
        other.lastPayload || buildPayload(other, rt.session.lastCtx, State.FAILED),
        false,
      );
  });
  return "active";
}

function flushPendings() {
  // Retry deferred activations whose blockers have resolved. Loop
  // because one activation/failure can unblock another.
  let progressed = true;
  let guard = 0;
  while (progressed && guard++ < 20) {
    progressed = false;
    allRuntimes.forEach((rt) => {
      if (!rt.pending || rt.phase === "active") return;
      const pending = rt.pending;
      rt.pending = null;
      const result = attemptActivate(rt, pending.payload);
      if (result === "active") {
        progressed = true;
        if (pending.continuation) pending.continuation();
      } else if (result === "deferred") {
        rt.pending = pending;
      } else {
        progressed = true;
      }
    });
  }
}

function beginGesture(rt, ctx) {
  if (rt.beganFired) return;
  rt.beganFired = true;
  if (rt.phase === "idle" || rt.phase === "ended" || rt.phase === "failed")
    rt.phase = "possible";
  fire(rt, "onBegin", buildPayload(rt, ctx, State.BEGAN));
}

function failGesture(rt, payload, cancelled) {
  if (
    rt.phase === "idle" ||
    rt.phase === "ended" ||
    rt.phase === "failed" ||
    rt.phase === "cancelled"
  )
    return;
  clearTimer(rt);
  const wasActive = rt.phase === "active";
  const wasBegan = rt.beganFired;
  rt.pending = null;
  rt.phase = cancelled ? "cancelled" : "failed";
  rt.tapCount = 0;
  const finalPayload = Object.assign({}, payload, {
    state: cancelled ? State.CANCELLED : State.FAILED,
  });
  rt.lastPayload = finalPayload;
  if (wasActive) fire(rt, "onEnd", finalPayload, false);
  if (wasBegan || wasActive) fire(rt, "onFinalize", finalPayload, false);
  flushPendings();
}

function endGesture(rt, payload) {
  clearTimer(rt);
  rt.pending = null;
  rt.phase = "ended";
  rt.tapCount = 0;
  const finalPayload = Object.assign({}, payload, { state: State.END });
  rt.lastPayload = finalPayload;
  fire(rt, "onEnd", finalPayload, true);
  fire(rt, "onFinalize", finalPayload, true);
  flushPendings();
}

// Activate (if needed) then end successfully — tap/fling style.
function activateAndEnd(rt, payload) {
  if (rt.phase === "active") {
    endGesture(rt, payload);
    return;
  }
  const result = attemptActivate(rt, payload);
  if (result === "active") endGesture(rt, payload);
  else if (result === "deferred") {
    rt.phase = "pending";
    rt.pending = {
      payload: payload,
      continuation: () => endGesture(rt, payload),
    };
  }
}

function resetRuntime(rt) {
  clearTimer(rt);
  rt.phase = "idle";
  rt.beganFired = false;
  rt.pending = null;
  rt.translationX = 0;
  rt.translationY = 0;
  rt.prevTranslationX = 0;
  rt.prevTranslationY = 0;
  rt.velocityX = 0;
  rt.velocityY = 0;
  rt.scale = 1;
  rt.prevScale = 1;
  rt.rotation = 0;
  rt.prevRotation = 0;
  rt.startCentroid = null;
  rt.downCentroid = null;
  rt.lastCentroid = null;
  rt.startDistance = 0;
  rt.hoverInside = false;
  // tapCount survives only while waiting for the next tap; the
  // waiting timer owns clearing it via failGesture.
  if (rt.phase !== "waiting") rt.tapCount = rt.tapCount || 0;
}

// --- geometry helpers -------------------------------------------------------

function offsetCrossed(offset, value) {
  if (offset == null) return false;
  if (Array.isArray(offset)) {
    const lo = Math.min(offset[0], offset[1]);
    const hi = Math.max(offset[0], offset[1]);
    return value < lo || value > hi;
  }
  return offset >= 0 ? value > offset : value < offset;
}

function hitSlopInsets(hitSlop) {
  if (hitSlop == null) return null;
  if (typeof hitSlop === "number")
    return { top: hitSlop, bottom: hitSlop, left: hitSlop, right: hitSlop };
  return {
    top: hitSlop.top != null ? hitSlop.top : hitSlop.vertical || 0,
    bottom: hitSlop.bottom != null ? hitSlop.bottom : hitSlop.vertical || 0,
    left: hitSlop.left != null ? hitSlop.left : hitSlop.horizontal || 0,
    right: hitSlop.right != null ? hitSlop.right : hitSlop.horizontal || 0,
  };
}

function outsideBounds(session, cfg, point) {
  const layout = session.layout;
  if (!layout || !layout.width || !layout.height) return false;
  const insets = hitSlopInsets(cfg.hitSlop) || {
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
  };
  return (
    point.x < -insets.left ||
    point.y < -insets.top ||
    point.x > layout.width + insets.right ||
    point.y > layout.height + insets.bottom
  );
}

function twoTouchGeometry(touches) {
  const a = touches[0];
  const b = touches[1];
  return {
    distance: Math.hypot(b.x - a.x, b.y - a.y),
    angle: Math.atan2(b.y - a.y, b.x - a.x),
  };
}

function normalizeAngle(angle) {
  while (angle > Math.PI) angle -= 2 * Math.PI;
  while (angle < -Math.PI) angle += 2 * Math.PI;
  return angle;
}

function updateKinematics(rt, ctx) {
  const cfg = rt.gesture.config;
  const c = centroidOf(ctx.touches, cfg.averageTouches);
  if (rt.startCentroid) {
    rt.translationX = c.x - rt.startCentroid.x;
    rt.translationY = c.y - rt.startCentroid.y;
  }
  const dt = (ctx.timestamp - rt.lastTimestamp) / 1000;
  if (rt.lastCentroid && dt > 0) {
    const vx = (c.x - rt.lastCentroid.x) / dt;
    const vy = (c.y - rt.lastCentroid.y) / dt;
    // Light smoothing so a single jittery sample does not dominate.
    rt.velocityX = rt.velocityX ? rt.velocityX * 0.3 + vx * 0.7 : vx;
    rt.velocityY = rt.velocityY ? rt.velocityY * 0.3 + vy * 0.7 : vy;
  }
  rt.lastCentroid = c;
  rt.lastTimestamp = ctx.timestamp;
  if (ctx.touches.length >= 2) {
    const geo = twoTouchGeometry(ctx.touches);
    if (rt.startDistance > 0) {
      const newScale = geo.distance / rt.startDistance;
      if (dt > 0) rt.scaleVelocity = (newScale - rt.scale) / dt;
      rt.scale = newScale;
      const delta = normalizeAngle(geo.angle - rt.prevAngle);
      if (dt > 0) rt.rotationVelocity = delta / dt;
      rt.rotation += delta;
    }
    rt.prevAngle = geo.angle;
  }
  return c;
}

// Rebase translation/scale/rotation anchors when the pointer count
// changes mid-gesture so values do not jump.
function rebaseAnchors(rt, ctx) {
  const cfg = rt.gesture.config;
  const c = centroidOf(ctx.touches, cfg.averageTouches);
  rt.startCentroid = {
    x: c.x - rt.translationX,
    y: c.y - rt.translationY,
    absoluteX: c.absoluteX - rt.translationX,
    absoluteY: c.absoluteY - rt.translationY,
  };
  rt.lastCentroid = c;
  rt.lastTimestamp = ctx.timestamp;
  if (ctx.touches.length >= 2) {
    const geo = twoTouchGeometry(ctx.touches);
    rt.startDistance = rt.scale > 0 ? geo.distance / rt.scale : geo.distance;
    rt.prevAngle = geo.angle;
  }
}

// --- per-type recognisers ---------------------------------------------------

function pointerCountOk(rt, count) {
  const cfg = rt.gesture.config;
  if (
    cfg.numberOfPointers != null &&
    rt.gesture.type !== "pinch" &&
    rt.gesture.type !== "rotation"
  ) {
    // For tap/longPress/fling the count must match exactly; pan uses
    // min/max. Pinch/rotation need at least two (handled by caller).
    if (rt.gesture.type !== "pan" && count !== cfg.numberOfPointers) return false;
  }
  if (cfg.minPointers != null && count < cfg.minPointers) return false;
  if (cfg.maxPointers != null && count > cfg.maxPointers) return false;
  return true;
}

function onTouchDown(rt, ctx) {
  const cfg = rt.gesture.config;
  const type = rt.gesture.type;
  if (cfg.enabled === false || type === "hover") return;
  if (cfg.enableTrackpadTwoFingerGesture) {
    warnGestureOnce(
      "trackpad-two-finger",
      "enableTrackpadTwoFingerGesture: wheel/trackpad scroll is " +
        "host-owned on SevynOS and never reaches JS recognisers",
    );
  }
  // mouseButton: only the configured button starts the gesture.
  // Touch events carry no button (finger = left). Pointer-shaped
  // events carry W3C button (0 left, 1 middle, 2 right).
  if (cfg.mouseButton != null && ctx.button != null) {
    const bit = ctx.button === 0 ? 1 : ctx.button === 2 ? 2 : ctx.button === 1 ? 4 : 0;
    if (!(cfg.mouseButton & bit)) return;
  }
  const c = centroidOf(ctx.touches, cfg.averageTouches);
  if (
    rt.phase === "idle" ||
    rt.phase === "ended" ||
    rt.phase === "failed" ||
    rt.phase === "cancelled"
  ) {
    if (cfg.hitSlop != null && outsideBounds(rt.session, cfg, c)) return;
    resetRuntime(rt);
    rt.phase = "possible";
    rt.startTime = ctx.timestamp;
    rt.downCentroid = c;
    rt.startCentroid = c;
    rt.lastCentroid = c;
    rt.lastTimestamp = ctx.timestamp;
    if (ctx.touches.length >= 2) {
      const geo = twoTouchGeometry(ctx.touches);
      rt.startDistance = geo.distance;
      rt.prevAngle = geo.angle;
    }
    beginGesture(rt, ctx);
    if (type === "tap") {
      clearTimer(rt);
      if (cfg.maxDuration != null) {
        rt.timer = setTimeout(() => {
          if (rt.phase === "possible") failGesture(rt, rt.lastPayload, false);
        }, cfg.maxDuration);
      }
    } else if (type === "longPress") {
      clearTimer(rt);
      rt.timer = setTimeout(
        () => {
          if (rt.phase !== "possible") return;
          const payload = buildPayload(rt, rt.session.lastCtx, State.ACTIVE);
          const result = attemptActivate(rt, payload);
          if (result === "deferred") {
            rt.phase = "pending";
            rt.pending = { payload: payload, continuation: null };
          }
        },
        cfg.minDuration != null ? cfg.minDuration : 500,
      );
    } else if (type === "native" && cfg.shouldActivateOnStart !== false) {
      const result = attemptActivate(rt, buildPayload(rt, ctx, State.ACTIVE));
      if (result === "deferred")
        rt.pending = { payload: rt.lastPayload, continuation: null };
    }
    return;
  }
  if (rt.phase === "waiting") {
    // Next tap in a multi-tap sequence.
    clearTimer(rt);
    rt.phase = "possible";
    rt.startTime = ctx.timestamp;
    rt.downCentroid = c;
    rt.startCentroid = c;
    rt.lastCentroid = c;
    rt.lastTimestamp = ctx.timestamp;
    rt.beganFired = false;
    beginGesture(rt, ctx);
    if (cfg.maxDuration != null) {
      rt.timer = setTimeout(() => {
        if (rt.phase === "possible") failGesture(rt, rt.lastPayload, false);
      }, cfg.maxDuration);
    }
    return;
  }
  // Additional pointer while already tracking.
  rebaseAnchors(rt, ctx);
  if (
    (type === "pinch" || type === "rotation") &&
    ctx.touches.length >= 2 &&
    rt.phase === "possible"
  ) {
    const geo = twoTouchGeometry(ctx.touches);
    rt.startDistance = geo.distance;
    rt.prevAngle = geo.angle;
    rt.scale = 1;
    rt.rotation = 0;
    const result = attemptActivate(rt, buildPayload(rt, ctx, State.ACTIVE));
    if (result === "deferred")
      rt.pending = { payload: rt.lastPayload, continuation: null };
  }
  if (
    !pointerCountOk(rt, ctx.touches.length) &&
    type !== "pinch" &&
    type !== "rotation"
  ) {
    if (rt.phase === "possible")
      failGesture(rt, buildPayload(rt, ctx, State.FAILED), false);
  }
}

function onTouchMove(rt, ctx) {
  const cfg = rt.gesture.config;
  const type = rt.gesture.type;
  if (cfg.enabled === false || type === "hover") return;
  if (
    rt.phase === "idle" ||
    rt.phase === "ended" ||
    rt.phase === "failed" ||
    rt.phase === "cancelled" ||
    rt.phase === "waiting"
  )
    return;
  const c = updateKinematics(rt, ctx);
  if (cfg.shouldCancelWhenOutside && outsideBounds(rt.session, cfg, c)) {
    failGesture(rt, buildPayload(rt, ctx, State.CANCELLED), true);
    return;
  }
  const payload = buildPayload(rt, ctx, State.ACTIVE);

  switch (type) {
    case "pan": {
      if (
        offsetCrossed(cfg.failOffsetX, rt.translationX) ||
        offsetCrossed(cfg.failOffsetY, rt.translationY)
      ) {
        if (rt.phase !== "active") {
          failGesture(rt, payload, false);
          return;
        }
      }
      if (rt.phase !== "active") {
        const hasActiveOffset = cfg.activeOffsetX != null || cfg.activeOffsetY != null;
        const offsetOk =
          !hasActiveOffset ||
          offsetCrossed(cfg.activeOffsetX, rt.translationX) ||
          offsetCrossed(cfg.activeOffsetY, rt.translationY);
        const distance = Math.hypot(rt.translationX, rt.translationY);
        const distanceOk =
          hasActiveOffset || cfg.minDistance == null || distance >= cfg.minDistance;
        const velocityOk =
          (cfg.minVelocity == null ||
            Math.hypot(rt.velocityX, rt.velocityY) >= cfg.minVelocity) &&
          (cfg.minVelocityX == null || Math.abs(rt.velocityX) >= cfg.minVelocityX) &&
          (cfg.minVelocityY == null || Math.abs(rt.velocityY) >= cfg.minVelocityY);
        if (!offsetOk || !distanceOk || !velocityOk) return;
        if (!pointerCountOk(rt, ctx.touches.length)) return;
        const result = attemptActivate(rt, payload);
        if (result === "deferred") {
          rt.pending = { payload: payload, continuation: null };
          return;
        }
        if (result !== "active") return;
      }
      fire(rt, "onUpdate", payload);
      fire(rt, "onChange", changePayload(rt, payload));
      return;
    }
    case "pinch":
    case "rotation": {
      if (ctx.touches.length < 2) return;
      if (rt.phase !== "active") {
        const result = attemptActivate(rt, payload);
        if (result === "deferred") {
          rt.pending = { payload: payload, continuation: null };
          return;
        }
        if (result !== "active") return;
      }
      fire(rt, "onUpdate", payload);
      fire(rt, "onChange", changePayload(rt, payload));
      return;
    }
    case "tap":
    case "longPress": {
      if (rt.phase !== "active") {
        const dx = c.x - (rt.downCentroid ? rt.downCentroid.x : c.x);
        const dy = c.y - (rt.downCentroid ? rt.downCentroid.y : c.y);
        const maxDistance = cfg.maxDistance != null ? cfg.maxDistance : 10;
        if (
          Math.hypot(dx, dy) > maxDistance ||
          (cfg.maxDeltaX != null && Math.abs(dx) > cfg.maxDeltaX) ||
          (cfg.maxDeltaY != null && Math.abs(dy) > cfg.maxDeltaY)
        ) {
          failGesture(rt, payload, false);
          return;
        }
        return;
      }
      fire(rt, "onUpdate", payload);
      fire(rt, "onChange", changePayload(rt, payload));
      return;
    }
    case "fling": {
      if (flingSatisfied(rt)) activateAndEnd(rt, payload);
      return;
    }
    case "native":
    case "manual": {
      if (type === "native" && rt.phase !== "active") {
        const result = attemptActivate(rt, payload);
        if (result === "deferred") {
          rt.pending = { payload: payload, continuation: null };
          return;
        }
        if (result !== "active") return;
      }
      if (rt.phase === "active") {
        fire(rt, "onUpdate", payload);
        fire(rt, "onChange", changePayload(rt, payload));
      }
      return;
    }
    default:
      return;
  }
}

function flingSatisfied(rt) {
  const cfg = rt.gesture.config;
  const minVelocity = cfg.minVelocity != null ? cfg.minVelocity : 500;
  const speed = Math.hypot(rt.velocityX, rt.velocityY);
  if (speed < minVelocity) return false;
  const direction = cfg.direction;
  if (!direction) return true;
  const horizontal = Math.abs(rt.velocityX) >= Math.abs(rt.velocityY);
  if (horizontal && rt.velocityX > 0) return !!(direction & Directions.RIGHT);
  if (horizontal && rt.velocityX < 0) return !!(direction & Directions.LEFT);
  if (!horizontal && rt.velocityY > 0) return !!(direction & Directions.DOWN);
  if (!horizontal && rt.velocityY < 0) return !!(direction & Directions.UP);
  return false;
}

function onTouchUp(rt, ctx, cancelled) {
  const cfg = rt.gesture.config;
  const type = rt.gesture.type;
  if (cfg.enabled === false || type === "hover") return;
  if (
    rt.phase === "idle" ||
    rt.phase === "ended" ||
    rt.phase === "failed" ||
    rt.phase === "cancelled" ||
    rt.phase === "waiting" ||
    rt.phase === "pending"
  )
    return;
  // Final kinematics from the remaining/last known touches.
  if (ctx.touches.length) updateKinematics(rt, ctx);
  const payload = buildPayload(rt, ctx, State.END);

  if (cancelled) {
    failGesture(rt, payload, true);
    return;
  }

  switch (type) {
    case "tap": {
      clearTimer(rt);
      const duration = ctx.timestamp - rt.startTime;
      if (cfg.maxDuration != null && duration > cfg.maxDuration) {
        failGesture(rt, payload, false);
        return;
      }
      if (!pointerCountOk(rt, Math.max(1, ctx.changed.length))) {
        // Pointer-count mismatch is judged on the down phase; a
        // normal single-finger lift has changed.length === 1.
        if (cfg.numberOfPointers != null && cfg.numberOfPointers !== 1) {
          failGesture(rt, payload, false);
          return;
        }
      }
      rt.tapCount += 1;
      const needed = cfg.numberOfTaps != null ? cfg.numberOfTaps : 1;
      if (rt.tapCount >= needed) {
        activateAndEnd(rt, payload);
      } else {
        rt.phase = "waiting";
        const delay = cfg.maxDelay != null ? cfg.maxDelay : 500;
        clearTimer(rt);
        rt.timer = setTimeout(() => {
          if (rt.phase === "waiting") failGesture(rt, rt.lastPayload || payload, false);
        }, delay);
      }
      return;
    }
    case "fling": {
      if (rt.phase === "active") endGesture(rt, payload);
      else if (flingSatisfied(rt)) activateAndEnd(rt, payload);
      else failGesture(rt, payload, false);
      return;
    }
    case "pinch":
    case "rotation": {
      if (ctx.remaining >= 2) {
        rebaseAnchors(rt, ctx);
        return;
      }
      if (rt.phase === "active") endGesture(rt, payload);
      else failGesture(rt, payload, false);
      return;
    }
    case "manual": {
      if (rt.phase === "active") endGesture(rt, payload);
      else {
        // Manual gestures that never activated still finalize.
        rt.phase = "ended";
        const finalPayload = Object.assign({}, payload, {
          state: State.END,
        });
        if (rt.beganFired) fire(rt, "onFinalize", finalPayload, false);
        flushPendings();
      }
      return;
    }
    default: {
      // pan / longPress / native
      if (ctx.remaining > 0 && type === "pan") {
        rebaseAnchors(rt, ctx);
        return;
      }
      if (rt.phase === "active") endGesture(rt, payload);
      else failGesture(rt, payload, false);
      return;
    }
  }
}

// --- hover ------------------------------------------------------------------

function onHover(rt, ctx, phase) {
  const cfg = rt.gesture.config;
  if (cfg.enabled === false || rt.gesture.type !== "hover") return;
  if (phase === "enter") {
    resetRuntime(rt);
    rt.phase = "possible";
    rt.hoverInside = true;
    rt.startTime = ctx.timestamp;
    rt.downCentroid = centroidOf(ctx.touches, true);
    rt.startCentroid = rt.downCentroid;
    rt.lastCentroid = rt.downCentroid;
    rt.lastTimestamp = ctx.timestamp;
    beginGesture(rt, ctx);
    fire(rt, "onHoverIn", buildPayload(rt, ctx, State.BEGAN));
    const result = attemptActivate(rt, buildPayload(rt, ctx, State.ACTIVE));
    if (result === "deferred")
      rt.pending = { payload: rt.lastPayload, continuation: null };
  } else if (phase === "move") {
    if (!rt.hoverInside) {
      onHover(rt, ctx, "enter");
      return;
    }
    updateKinematics(rt, ctx);
    const payload = buildPayload(rt, ctx, State.ACTIVE);
    if (rt.phase === "active") {
      fire(rt, "onUpdate", payload);
      fire(rt, "onChange", changePayload(rt, payload));
    }
  } else if (phase === "leave") {
    if (!rt.hoverInside) return;
    rt.hoverInside = false;
    const payload = buildPayload(rt, ctx, State.END);
    fire(rt, "onHoverOut", payload);
    if (rt.phase === "active") endGesture(rt, payload);
    else failGesture(rt, payload, false);
  }
}

// ---------------------------------------------------------------------------
// Detector session: touch bookkeeping + dispatch
// ---------------------------------------------------------------------------
function normalizeTouch(t, fallback) {
  const src = t || {};
  const fb = fallback || {};
  // changedTouches entries sometimes carry only pageX/pageY; fall
  // back to the event-level location, then to page coordinates.
  const pick = (...values) => {
    for (const v of values) if (v != null) return v;
    return 0;
  };
  const x = pick(src.locationX, src.offsetX, src.x, fb.locationX, src.pageX, fb.pageX);
  const y = pick(src.locationY, src.offsetY, src.y, fb.locationY, src.pageY, fb.pageY);
  return {
    id: src.identifier != null ? src.identifier : src.id != null ? src.id : 0,
    x: x,
    y: y,
    absoluteX: pick(src.pageX, src.clientX, fb.pageX, x),
    absoluteY: pick(src.pageY, src.clientY, fb.pageY, y),
    force: src.force,
  };
}

function createSession() {
  return {
    runtimes: new Map(), // path -> runtime, insertion-ordered
    touches: new Map(), // identifier -> normalized touch
    layout: null,
    lastCtx: {
      touches: [],
      changed: [],
      timestamp: 0,
      event: null,
    },
  };
}

function syncSession(session, gesture) {
  const descriptors = [];
  flattenInto(gesture, "0", [], descriptors);
  const seen = new Set();
  descriptors.forEach((descriptor) => {
    seen.add(descriptor.path);
    let rt = session.runtimes.get(descriptor.path);
    if (!rt) {
      rt = createRuntime(session, descriptor);
      session.runtimes.set(descriptor.path, rt);
    } else {
      // Gesture objects are typically recreated every render; keep
      // the recogniser state, adopt the fresh config/callbacks.
      rt.gesture = descriptor.gesture;
      rt.groups = descriptor.groups;
      rt.handlerTag = descriptor.gesture.handlerTag;
      rt.testId = descriptor.gesture.testId;
    }
  });
  Array.from(session.runtimes.keys()).forEach((path) => {
    if (!seen.has(path)) {
      destroyRuntime(session.runtimes.get(path));
      session.runtimes.delete(path);
    }
  });
}

function destroySession(session) {
  session.runtimes.forEach(destroyRuntime);
  session.runtimes.clear();
  session.touches.clear();
}

function makeCtx(session, event, kind) {
  const native = (event && event.nativeEvent) || event || {};
  const timestamp =
    native.timestamp != null
      ? native.timestamp
      : event && event.timeStamp != null
        ? event.timeStamp
        : Date.now();
  const changedRaw =
    native.changedTouches && native.changedTouches.length
      ? native.changedTouches
      : native.touches && native.touches.length
        ? native.touches
        : [native];
  const changed = changedRaw.map((t) => normalizeTouch(t, native));
  if (kind === "down" || kind === "move") {
    changed.forEach((t) => session.touches.set(t.id, t));
    if (native.touches && native.touches.length) {
      // Trust the host's full touch list when it provides one.
      const all = native.touches.map((t) => normalizeTouch(t, native));
      if (kind === "down" || all.length >= session.touches.size) {
        session.touches.clear();
        all.forEach((t) => session.touches.set(t.id, t));
      }
    }
  } else if (kind === "up" || kind === "cancel") {
    changed.forEach((t) => session.touches.delete(t.id));
    if (native.touches) {
      // Remaining = listed touches minus the ones that just ended.
      // (Some hosts/synthetics still list the ending touch.)
      const changedIds = new Set(changed.map((t) => t.id));
      const remaining = native.touches
        .map((t) => normalizeTouch(t, native))
        .filter((t) => !changedIds.has(t.id));
      session.touches.clear();
      remaining.forEach((t) => session.touches.set(t.id, t));
    }
  }
  const ctx = {
    touches: Array.from(session.touches.values()),
    remaining: session.touches.size,
    changed: changed,
    timestamp: timestamp,
    event: event,
    button: native.button != null ? native.button : null,
    pointerType: native.pointerType || null,
  };
  // Payloads should describe where the finger is/was even on the
  // final lift, when no touches remain down.
  if (!ctx.touches.length && changed.length) ctx.touches = changed.slice();
  session.lastCtx = ctx;
  return ctx;
}

function touchesPayload(rt, ctx, eventType) {
  const mapTouch = (t) => ({
    id: t.id,
    x: t.x,
    y: t.y,
    absoluteX: t.absoluteX,
    absoluteY: t.absoluteY,
  });
  return {
    handlerTag: rt.handlerTag,
    state: rt.phase === "active" ? State.ACTIVE : State.BEGAN,
    numberOfTouches: ctx.touches.length,
    numberOfPointers: ctx.touches.length,
    allTouches: ctx.touches.map(mapTouch),
    changedTouches: ctx.changed.map(mapTouch),
    eventType: eventType,
  };
}

function dispatch(session, event, kind) {
  const ctx = makeCtx(session, event, kind);
  const runtimes = Array.from(session.runtimes.values());
  const touchesKey = {
    down: ["onTouchesDown", TouchEventType.TOUCHES_DOWN],
    move: ["onTouchesMove", TouchEventType.TOUCHES_MOVE],
    up: ["onTouchesUp", TouchEventType.TOUCHES_UP],
    cancel: ["onTouchesCancelled", TouchEventType.TOUCHES_CANCELLED],
  }[kind];
  runtimes.forEach((rt) => {
    if (rt.gesture.config.enabled === false) return;
    if (rt.gesture.type === "hover") return;
    fire(
      rt,
      touchesKey[0],
      touchesPayload(rt, ctx, touchesKey[1]),
      stateManagerFor(rt, ctx),
    );
  });
  runtimes.forEach((rt) => {
    if (kind === "down") onTouchDown(rt, ctx);
    else if (kind === "move") onTouchMove(rt, ctx);
    else onTouchUp(rt, ctx, kind === "cancel");
  });
  // When every finger is up, settled recognisers return to idle so
  // the next sequence starts clean (waiting taps keep their timer).
  const native = (event && event.nativeEvent) || {};
  const remaining = native.touches ? native.touches.length : null;
  if (
    (kind === "up" || kind === "cancel") &&
    (remaining === 0 || session.touches.size === 0)
  ) {
    session.touches.clear();
    runtimes.forEach((rt) => {
      if (rt.phase === "ended" || rt.phase === "failed" || rt.phase === "cancelled") {
        const tapCount = rt.tapCount;
        resetRuntime(rt);
        rt.tapCount = tapCount;
      }
    });
  }
}

function dispatchHover(session, event, phase) {
  const native = (event && event.nativeEvent) || event || {};
  const touch = normalizeTouch(native, native);
  const ctx = {
    touches: [touch],
    changed: [touch],
    timestamp:
      native.timestamp != null
        ? native.timestamp
        : event && event.timeStamp != null
          ? event.timeStamp
          : Date.now(),
    event: event,
  };
  session.lastCtx = ctx;
  session.runtimes.forEach((rt) => onHover(rt, ctx, phase));
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------
function GestureHandlerRootView(props) {
  // Forward layout/identity props: Tokrah's Discover deck measures
  // its viewport through GestureHandlerRootView onLayout — dropping
  // it left the deck at its 360x600 default and the card undersized
  // (2026-12-12 GF65).
  return React.createElement(
    View,
    {
      style: props && props.style,
      onLayout: props && props.onLayout,
      testID: props && props.testID,
      accessibilityLabel: props && props.accessibilityLabel,
      pointerEvents: props && props.pointerEvents,
    },
    props && props.children,
  );
}

function gestureHandlerRootHOC(Component, containerStyles) {
  const Wrapped = React.forwardRef((props, ref) =>
    React.createElement(
      GestureHandlerRootView,
      { style: [{ flex: 1 }, containerStyles] },
      React.createElement(Component, Object.assign({}, props, { ref: ref })),
    ),
  );
  Wrapped.displayName =
    "gestureHandlerRootHOC(" +
    (Component.displayName || Component.name || "Component") +
    ")";
  return Wrapped;
}

const fallbackSessions = new WeakMap();

function GestureDetector(props) {
  const sessionRef = safeUseRef(null);
  let session = sessionRef.current;
  if (!session) {
    // Outside a React render the ref is a fresh stand-in each call;
    // key the session to the gesture object so repeat direct calls
    // with the same gesture keep recogniser state.
    if (sessionRef.__sevynFallback && props && props.gesture) {
      session = fallbackSessions.get(props.gesture);
      if (!session) {
        session = createSession();
        fallbackSessions.set(props.gesture, session);
      }
    } else {
      session = createSession();
    }
    sessionRef.current = session;
  }
  syncSession(session, props && props.gesture);
  safeUseEffect(() => () => destroySession(session), [session]);

  const children = props && props.children;
  if (!props || !props.gesture) {
    return React.createElement(React.Fragment, null, children);
  }

  const hasHover = Array.from(session.runtimes.values()).some(
    (rt) => rt.gesture.type === "hover",
  );

  const inject = (originalProps) => {
    const chain = (name, handler) => (event) => {
      handler(event);
      const original = originalProps && originalProps[name];
      if (typeof original === "function") original(event);
    };
    const injected = {
      onTouchStart: chain("onTouchStart", (e) => dispatch(session, e, "down")),
      onTouchMove: chain("onTouchMove", (e) => dispatch(session, e, "move")),
      onTouchEnd: chain("onTouchEnd", (e) => dispatch(session, e, "up")),
      onTouchCancel: chain("onTouchCancel", (e) => dispatch(session, e, "cancel")),
      onLayout: (event) => {
        const layout = event && event.nativeEvent && event.nativeEvent.layout;
        if (layout) session.layout = layout;
        const original = originalProps && originalProps.onLayout;
        if (typeof original === "function") original(event);
      },
    };
    if (hasHover) {
      injected.onMouseEnter = chain("onMouseEnter", (e) =>
        dispatchHover(session, e, "enter"),
      );
      injected.onMouseMove = chain("onMouseMove", (e) =>
        dispatchHover(session, e, "move"),
      );
      injected.onMouseLeave = chain("onMouseLeave", (e) =>
        dispatchHover(session, e, "leave"),
      );
      injected.onHoverIn = chain("onHoverIn", (e) => dispatchHover(session, e, "enter"));
      injected.onHoverOut = chain("onHoverOut", (e) =>
        dispatchHover(session, e, "leave"),
      );
      // Fabric host delivers hover as pointer events (mouse move
      // with no button held); RN View surfaces these props.
      injected.onPointerEnter = chain("onPointerEnter", (e) =>
        dispatchHover(session, e, "enter"),
      );
      injected.onPointerMove = chain("onPointerMove", (e) =>
        dispatchHover(session, e, "move"),
      );
      injected.onPointerLeave = chain("onPointerLeave", (e) =>
        dispatchHover(session, e, "leave"),
      );
    }
    return injected;
  };

  let child = null;
  try {
    child = React.Children.only(children);
  } catch (err) {
    child = null;
  }
  if (child && React.isValidElement(child)) {
    const extra = inject(child.props);
    if (child.props.collapsable === undefined) extra.collapsable = false;
    // Clone preserves the child's type, key, ref, style and every
    // other prop; only the touch/layout handlers are augmented.
    return React.cloneElement(child, extra);
  }
  // Multiple/text/no children: fall back to a wrapper view so the
  // recognisers still have a touch target.
  return React.createElement(
    View,
    Object.assign({ style: props.style, testID: props.testID }, inject(null)),
    children,
  );
}

// --- legacy handlers --------------------------------------------------------

const LEGACY_PROP_MAP = {
  pan: [
    ["minDist", "minDistance"],
    ["activeOffsetX", "activeOffsetX"],
    ["activeOffsetY", "activeOffsetY"],
    ["failOffsetX", "failOffsetX"],
    ["failOffsetY", "failOffsetY"],
    ["minVelocity", "minVelocity"],
    ["minVelocityX", "minVelocityX"],
    ["minVelocityY", "minVelocityY"],
    ["minPointers", "minPointers"],
    ["maxPointers", "maxPointers"],
    ["avgTouches", "averageTouches"],
    ["enableTrackpadTwoFingerGesture", "enableTrackpadTwoFingerGesture"],
  ],
  tap: [
    ["numberOfTaps", "numberOfTaps"],
    ["maxDurationMs", "maxDuration"],
    ["maxDelayMs", "maxDelay"],
    ["maxDeltaX", "maxDeltaX"],
    ["maxDeltaY", "maxDeltaY"],
    ["minPointers", "minPointers"],
    ["maxPointers", "maxPointers"],
  ],
  longPress: [
    ["minDurationMs", "minDuration"],
    ["maxDist", "maxDistance"],
    ["numberOfPointers", "numberOfPointers"],
  ],
  fling: [
    ["direction", "direction"],
    ["numberOfPointers", "numberOfPointers"],
    ["minVelocity", "minVelocity"],
  ],
  pinch: [],
  rotation: [],
  native: [
    ["shouldActivateOnStart", "shouldActivateOnStart"],
    ["disallowInterruption", "disallowInterruption"],
  ],
  forceTouch: [
    ["minForce", "minForce"],
    ["maxForce", "maxForce"],
    ["activateAfterLongPress", "activateAfterLongPress"],
  ],
};

function makeLegacyHandler(type, displayName) {
  const Component = React.forwardRef((props, ref) => {
    const gesture = makeGesture(type === "forceTouch" ? "tap" : type);
    const map = LEGACY_PROP_MAP[type] || [];
    map.forEach(([propKey, configKey]) => {
      if (props && props[propKey] != null) gesture.config[configKey] = props[propKey];
    });
    if (props) {
      if (props.enabled === false) gesture.config.enabled = false;
      if (props.shouldCancelWhenOutside != null)
        gesture.config.shouldCancelWhenOutside = props.shouldCancelWhenOutside;
      if (props.hitSlop != null) gesture.config.hitSlop = props.hitSlop;
      if (props.id != null) gesture.withTestId(props.id);
      if (props.testID != null) gesture.withTestId(props.testID);
      if (props.simultaneousHandlers != null)
        gesture.simultaneousWithExternalGesture(props.simultaneousHandlers);
      if (props.waitFor != null) gesture.requireExternalGestureToFail(props.waitFor);
    }
    let oldState = State.UNDETERMINED;
    const emitState = (payload, state) => {
      const nativeEvent = Object.assign({}, payload, {
        state: state,
        oldState: oldState,
      });
      oldState = state;
      if (props && typeof props.onHandlerStateChange === "function")
        props.onHandlerStateChange({ nativeEvent: nativeEvent });
    };
    const emitEvent = (payload) => {
      if (props && typeof props.onGestureEvent === "function")
        props.onGestureEvent({
          nativeEvent: Object.assign({}, payload, { state: State.ACTIVE }),
        });
    };
    gesture
      .onBegin((e) => {
        emitState(e, State.BEGAN);
        if (props && props.onBegan) props.onBegan({ nativeEvent: e });
      })
      .onStart((e) => {
        emitState(e, State.ACTIVE);
        emitEvent(e);
        if (props && props.onActivated) props.onActivated({ nativeEvent: e });
      })
      .onUpdate(emitEvent)
      .onEnd((e, success) => {
        emitState(e, success ? State.END : State.FAILED);
        if (success && props && props.onEnded) props.onEnded({ nativeEvent: e });
      })
      .onFinalize((e, success) => {
        if (!success) {
          const state = e && e.state === State.CANCELLED ? State.CANCELLED : State.FAILED;
          // onEnd already reported FAILED for active gestures; only
          // report here when the gesture never activated.
          if (oldState === State.BEGAN || oldState === State.UNDETERMINED)
            emitState(e, state);
          if (props && props.onFailed && state === State.FAILED)
            props.onFailed({ nativeEvent: e });
          if (props && props.onCancelled && state === State.CANCELLED)
            props.onCancelled({ nativeEvent: e });
        }
      });
    safeUseImperativeHandle(ref, () => ({
      handlerTag: gesture.handlerTag,
      setNativeProps: () => {},
    }));
    let child = null;
    try {
      child = React.Children.only(props && props.children);
    } catch (err) {
      child = null;
    }
    const content =
      child && React.isValidElement(child)
        ? child
        : React.createElement(View, null, props && props.children);
    return React.createElement(GestureDetector, { gesture: gesture }, content);
  });
  Component.displayName = displayName;
  return Component;
}

const PanGestureHandler = makeLegacyHandler("pan", "PanGestureHandler");
const TapGestureHandler = makeLegacyHandler("tap", "TapGestureHandler");
const PinchGestureHandler = makeLegacyHandler("pinch", "PinchGestureHandler");
const RotationGestureHandler = makeLegacyHandler("rotation", "RotationGestureHandler");
const LongPressGestureHandler = makeLegacyHandler("longPress", "LongPressGestureHandler");
const FlingGestureHandler = makeLegacyHandler("fling", "FlingGestureHandler");
const NativeViewGestureHandler = makeLegacyHandler("native", "NativeViewGestureHandler");
const ForceTouchGestureHandler = makeLegacyHandler(
  "forceTouch",
  "ForceTouchGestureHandler",
);

// --- buttons ----------------------------------------------------------------

function makeButton(displayName) {
  const Component = React.forwardRef((props, ref) => {
    const rest = Object.assign({}, props);
    const onActiveStateChange = rest.onActiveStateChange;
    delete rest.onActiveStateChange;
    delete rest.exclusive;
    delete rest.rippleColor;
    delete rest.underlayColor;
    delete rest.borderless;
    delete rest.foreground;
    if (rest.enabled === false) rest.disabled = true;
    delete rest.enabled;
    const originalIn = rest.onPressIn;
    const originalOut = rest.onPressOut;
    rest.onPressIn = (event) => {
      if (onActiveStateChange) onActiveStateChange(true);
      if (originalIn) originalIn(event);
    };
    rest.onPressOut = (event) => {
      if (onActiveStateChange) onActiveStateChange(false);
      if (originalOut) originalOut(event);
    };
    rest.ref = ref;
    return React.createElement(Pressable, rest, props && props.children);
  });
  Component.displayName = displayName;
  return Component;
}

const BaseButton = makeButton("BaseButton");
const RectButton = makeButton("RectButton");
const BorderlessButton = makeButton("BorderlessButton");
const RawButton = makeButton("RawButton");

// --- passthroughs -----------------------------------------------------------

function makePassthrough(rnComponent, displayName) {
  const Target = rnComponent || View;
  const Component = React.forwardRef((props, ref) =>
    React.createElement(
      Target,
      Object.assign({}, props, { ref: ref }),
      props && props.children,
    ),
  );
  Component.displayName = displayName;
  return Component;
}

const ScrollView = makePassthrough(RN.ScrollView, "GestureHandlerScrollView");
const FlatList = makePassthrough(RN.FlatList, "GestureHandlerFlatList");
const TextInput = makePassthrough(RN.TextInput, "GestureHandlerTextInput");
const Switch = makePassthrough(RN.Switch, "GestureHandlerSwitch");
const TouchableOpacity = makePassthrough(
  RN.TouchableOpacity || Pressable,
  "GestureHandlerTouchableOpacity",
);
const TouchableHighlight = makePassthrough(
  RN.TouchableHighlight || Pressable,
  "GestureHandlerTouchableHighlight",
);
const TouchableWithoutFeedback = makePassthrough(
  RN.TouchableWithoutFeedback || Pressable,
  "GestureHandlerTouchableWithoutFeedback",
);
const TouchableNativeFeedback = makePassthrough(
  RN.TouchableNativeFeedback || Pressable,
  "GestureHandlerTouchableNativeFeedback",
);
const RNGHPressable = makePassthrough(Pressable, "GestureHandlerPressable");

// ---------------------------------------------------------------------------
// Swipeable
// ---------------------------------------------------------------------------
function makeAnimatedValue(initial) {
  if (RN.Animated && typeof RN.Animated.Value === "function") {
    try {
      return new RN.Animated.Value(initial);
    } catch (err) {
      /* fall through to the plain stand-in */
    }
  }
  return {
    _value: initial,
    setValue(v) {
      this._value = v;
    },
    interpolate(config) {
      const out = (config && config.outputRange) || [0, 1];
      return makeAnimatedValue(out[0]);
    },
  };
}

const Swipeable = React.forwardRef((props, ref) => {
  const [, setOffsetState] = safeUseState(0);
  const stateRef = safeUseRef(null);
  if (!stateRef.current) {
    stateRef.current = {
      offset: 0,
      openDirection: null, // 'left' | 'right' | null
      leftWidth: 0,
      rightWidth: 0,
      dragStartOffset: 0,
      animTimer: null,
      progress: makeAnimatedValue(0),
      dragX: makeAnimatedValue(0),
    };
  }
  const st = stateRef.current;

  const applyOffset = (value) => {
    st.offset = value;
    const width =
      value > 0
        ? st.leftWidth || (props && props.leftThreshold) || 40
        : st.rightWidth || (props && props.rightThreshold) || 40;
    const progress = Math.min(1, Math.abs(value) / Math.max(1, width));
    if (st.progress.setValue) st.progress.setValue(progress);
    if (st.dragX.setValue) st.dragX.setValue(value);
    setOffsetState(value);
  };

  const stopAnimation = () => {
    if (st.animTimer != null) {
      clearInterval(st.animTimer);
      st.animTimer = null;
    }
  };

  const animateTo = (target, direction) => {
    stopAnimation();
    const willOpen = direction != null;
    if (willOpen && st.openDirection !== direction) {
      if (props && props.onSwipeableWillOpen) props.onSwipeableWillOpen(direction);
    } else if (!willOpen && st.openDirection != null) {
      if (props && props.onSwipeableWillClose)
        props.onSwipeableWillClose(st.openDirection);
    }
    const finish = () => {
      applyOffset(target);
      const previous = st.openDirection;
      st.openDirection = direction;
      if (direction != null && previous !== direction) {
        if (props && props.onSwipeableOpen) props.onSwipeableOpen(direction);
      } else if (direction == null && previous != null) {
        if (props && props.onSwipeableClose) props.onSwipeableClose(previous);
      }
    };
    if (Math.abs(st.offset - target) < 0.5) {
      finish();
      return;
    }
    st.animTimer = setInterval(() => {
      const next = st.offset + (target - st.offset) * 0.3;
      if (Math.abs(target - next) < 0.5) {
        stopAnimation();
        finish();
      } else {
        applyOffset(next);
      }
    }, 16);
  };

  const methods = {
    openLeft: () => {
      if (props && props.renderLeftActions) animateTo(st.leftWidth || 80, "left");
    },
    openRight: () => {
      if (props && props.renderRightActions) animateTo(-(st.rightWidth || 80), "right");
    },
    close: () => animateTo(0, null),
    reset: () => {
      stopAnimation();
      st.openDirection = null;
      applyOffset(0);
    },
  };
  safeUseImperativeHandle(ref, () => methods);
  safeUseEffect(() => () => stopAnimation(), []);

  const friction = props && props.friction != null ? props.friction : 1;
  const overshootFriction =
    props && props.overshootFriction != null ? props.overshootFriction : 8;
  const leftThreshold = props && props.leftThreshold != null ? props.leftThreshold : 40;
  const rightThreshold =
    props && props.rightThreshold != null ? props.rightThreshold : 40;

  const pan = Gesture.Pan()
    .enabled(!props || props.enabled !== false)
    .activeOffsetX([-10, 10])
    .failOffsetY([-10, 10])
    .onBegin(() => {
      stopAnimation();
      st.dragStartOffset = st.offset;
    })
    .onStart(() => {
      if (props && props.onSwipeableDragStart) props.onSwipeableDragStart();
      if (st.openDirection != null) {
        if (props && props.onSwipeableCloseStartDrag)
          props.onSwipeableCloseStartDrag(st.openDirection);
      } else if (props && props.onSwipeableOpenStartDrag) {
        props.onSwipeableOpenStartDrag(st.offset >= 0 ? "left" : "right");
      }
    })
    .onUpdate((e) => {
      let next = st.dragStartOffset + e.translationX / friction;
      if (next > 0) {
        if (!props || !props.renderLeftActions) next = 0;
        else if (st.leftWidth && next > st.leftWidth) {
          next =
            props.overshootLeft === false
              ? st.leftWidth
              : st.leftWidth + (next - st.leftWidth) / overshootFriction;
        }
      } else if (next < 0) {
        if (!props || !props.renderRightActions) next = 0;
        else if (st.rightWidth && next < -st.rightWidth) {
          next =
            props.overshootRight === false
              ? -st.rightWidth
              : -st.rightWidth + (next + st.rightWidth) / overshootFriction;
        }
      }
      applyOffset(next);
    })
    .onEnd((e) => {
      const velocity = e.velocityX || 0;
      if (velocity > 500 && props && props.renderLeftActions) methods.openLeft();
      else if (velocity < -500 && props && props.renderRightActions) methods.openRight();
      else if (st.offset > leftThreshold) methods.openLeft();
      else if (st.offset < -rightThreshold) methods.openRight();
      else methods.close();
    })
    .onFinalize((e, success) => {
      if (!success) methods.close();
    });

  const leftActions =
    props && props.renderLeftActions
      ? props.renderLeftActions(st.progress, st.dragX, methods)
      : null;
  const rightActions =
    props && props.renderRightActions
      ? props.renderRightActions(st.progress, st.dragX, methods)
      : null;

  return React.createElement(
    View,
    {
      style: [{ overflow: "hidden" }, props && props.containerStyle],
      onLayout: props && props.onLayout,
      testID: props && props.testID,
    },
    leftActions
      ? React.createElement(
          View,
          {
            style: {
              position: "absolute",
              left: 0,
              top: 0,
              bottom: 0,
              flexDirection: "row",
            },
            onLayout: (event) => {
              const layout = event && event.nativeEvent && event.nativeEvent.layout;
              if (layout) st.leftWidth = layout.width;
            },
          },
          leftActions,
        )
      : null,
    rightActions
      ? React.createElement(
          View,
          {
            style: {
              position: "absolute",
              right: 0,
              top: 0,
              bottom: 0,
              flexDirection: "row",
            },
            onLayout: (event) => {
              const layout = event && event.nativeEvent && event.nativeEvent.layout;
              if (layout) st.rightWidth = layout.width;
            },
          },
          rightActions,
        )
      : null,
    React.createElement(
      GestureDetector,
      { gesture: pan },
      React.createElement(
        View,
        {
          style: [
            props && props.childrenContainerStyle,
            { transform: [{ translateX: st.offset }] },
          ],
        },
        props && props.children,
      ),
    ),
  );
});
Swipeable.displayName = "Swipeable";

// ---------------------------------------------------------------------------
// DrawerLayout: edge-pan drawer over the Pan recogniser. Real
// open/close state, overlay, imperative openDrawer/closeDrawer,
// onDrawerOpen/Close/StateChanged. Position left/right, width via
// drawerWidth, lockMode honoured.
const DrawerLayout = React.forwardRef((props, ref) => {
  const [open, setOpen] = safeUseState(false);
  const stateRef = safeUseRef(null);
  if (!stateRef.current) stateRef.current = { offset: 0 };
  const width = (props && props.drawerWidth) || 280;
  const fromRight = props && props.drawerPosition === "right";
  const locked =
    props &&
    (props.drawerLockMode === "locked-closed" || props.drawerLockMode === "locked-open");
  const setDrawer = (next, source) => {
    if (locked && source === "gesture") return;
    setOpen(next);
    if (props && props.onDrawerStateChanged) {
      props.onDrawerStateChanged(next ? "Settling" : "Idle");
    }
    if (next && props && props.onDrawerOpen) props.onDrawerOpen();
    if (!next && props && props.onDrawerClose) props.onDrawerClose();
  };
  safeUseImperativeHandle(ref, () => ({
    openDrawer: () => setDrawer(true, "imperative"),
    closeDrawer: () => setDrawer(false, "imperative"),
  }));
  const edgePan = Gesture.Pan()
    .enabled(!locked)
    .activeOffsetX(fromRight ? [-24, 10000] : [-10000, 24])
    .onEnd((e) => {
      if (!fromRight && e.translationX > width / 3) setDrawer(true, "gesture");
      else if (fromRight && e.translationX < -width / 3) setDrawer(true, "gesture");
      else if (open && !fromRight && e.translationX < -width / 3)
        setDrawer(false, "gesture");
      else if (open && fromRight && e.translationX > width / 3)
        setDrawer(false, "gesture");
    });
  const navigation =
    props && typeof props.renderNavigationView === "function"
      ? props.renderNavigationView()
      : null;
  return React.createElement(
    View,
    { style: [{ flex: 1 }, props && props.style] },
    React.createElement(
      GestureDetector,
      { gesture: edgePan },
      React.createElement(View, { style: { flex: 1 } }, props && props.children),
    ),
    open
      ? React.createElement(View, {
          style: {
            position: "absolute",
            left: 0,
            right: 0,
            top: 0,
            bottom: 0,
            backgroundColor: "rgba(0,0,0,0.4)",
          },
          onTouchStart: () => setDrawer(false, "gesture"),
        })
      : null,
    React.createElement(
      View,
      {
        style: {
          position: "absolute",
          top: 0,
          bottom: 0,
          width: width,
          [fromRight ? "right" : "left"]: open ? 0 : -width,
          backgroundColor: (props && props.drawerBackgroundColor) || "#ffffff",
        },
      },
      navigation,
    ),
  );
});
DrawerLayout.displayName = "DrawerLayout";
DrawerLayout.positions = { Left: "left", Right: "right" };

// createNativeWrapper: wraps a component so it participates in
// gesture arbitration as a native handler (ScrollView etc.).
function createNativeWrapper(Component, config) {
  const Wrapped = React.forwardRef((props, ref) => {
    const gesture = Gesture.Native()
      .enabled(!props || props.enabled !== false)
      .shouldCancelWhenOutside(!!(config && config.shouldCancelWhenOutside))
      .disallowInterruption(!!(config && config.disallowInterruption));
    return React.createElement(
      GestureDetector,
      { gesture: gesture },
      React.createElement(Component, Object.assign({}, props, { ref: ref })),
    );
  });
  Wrapped.displayName =
    "createNativeWrapper(" +
    (Component.displayName || Component.name || "Component") +
    ")";
  return Wrapped;
}

// ---------------------------------------------------------------------------
const exportsObject = {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
  gestureHandlerRootHOC,
  State,
  Directions,
  TouchEventType,
  PanGestureHandler,
  TapGestureHandler,
  PinchGestureHandler,
  RotationGestureHandler,
  LongPressGestureHandler,
  FlingGestureHandler,
  NativeViewGestureHandler,
  ForceTouchGestureHandler,
  BaseButton,
  RectButton,
  BorderlessButton,
  RawButton,
  ScrollView,
  FlatList,
  TextInput,
  Switch,
  TouchableOpacity,
  TouchableHighlight,
  TouchableWithoutFeedback,
  TouchableNativeFeedback,
  Pressable: RNGHPressable,
  Swipeable,
  DrawerLayout,
  createNativeWrapper,
  MouseButton,
};
exportsObject.default = exportsObject;
module.exports = exportsObject;
