// SevynOS M6 experiment — mock Sevyn host for Node.
// Lets a Metro bundle run under the real v2 renderer in Node, with a
// trivial Yoga stand-in (column stack; style dims win, measured text
// otherwise) and present() recording the draw ops instead of painting.
// This is the fast loop: bundle -> run -> read the rendered tree in
// seconds, no QEMU. The real host is the gate later.
// The Node HTTP transport for the bundle's env glue (the bundle
// itself never references Node builtins, so Metro can bundle it for
// Hermes): {status, headers, body}.
const http = require("http");
const https = require("https");
globalThis.__sevynHttpRequest = (method, url, headers, body) =>
  new Promise((resolve, reject) => {
    const lib = url.startsWith("https:") ? https : http;
    const req = lib.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("error", reject);
    if (body != null) req.write(body);
    req.end();
  });

const nodes = new Map();
let nextId = 1;

function styleOf(id) {
  return nodes.get(id)?.style || {};
}
function measureNode(id, availW) {
  const n = nodes.get(id);
  if (!n) return { width: 0, height: 0 };
  if (n.measure) {
    const m = n.measure(availW, availW === Infinity ? 0 : 2, 0, 0);
    return { width: m.width || 0, height: m.height || 0 };
  }
  return { width: 0, height: 0 };
}
// Resolve a style dimension: numbers pass through, "N%" resolves
// against the available size (real Yoga does this; the mock used to
// pass the string through, which made percentage-width buttons
// zero-width / unhittable).
function resolveDim(v, avail) {
  if (typeof v === "string" && v.endsWith("%")) {
    const pct = parseFloat(v) / 100;
    return avail != null && Number.isFinite(avail) ? avail * pct : 0;
  }
  return v;
}
function padOf(st) {
  return {
    l: st.paddingLeft ?? st.paddingHorizontal ?? st.padding ?? 0,
    r: st.paddingRight ?? st.paddingHorizontal ?? st.padding ?? 0,
    t: st.paddingTop ?? st.paddingVertical ?? st.padding ?? 0,
    b: st.paddingBottom ?? st.paddingVertical ?? st.padding ?? 0,
  };
}
// Intrinsic size of a node given the available space. Children are
// sized recursively; flex:1 children take a share of the remaining
// space on the parent's main axis. min/max clamps apply.
function computeSize(id, availW, availH) {
  const n = nodes.get(id);
  if (!n) return { width: 0, height: 0 };
  const st = n.style || {};
  let width = resolveDim(st.width, availW);
  let height = resolveDim(st.height, availH);
  const row = st.flexDirection === "row";
  const gap = typeof st.gap === "number" ? st.gap : 0;
  const pad = padOf(st);
  const innerW = width != null ? width - pad.l - pad.r : availW;
  const innerH = height != null ? height - pad.t - pad.b : availH;
  // First pass: fixed-size children.
  const childSizes = new Map();
  let fixedMain = 0;
  let flexTotal = 0;
  for (const c of n.children) {
    const cs = styleOf(c);
    const flex = typeof cs.flex === "number" ? cs.flex : 0;
    if (flex > 0) {
      flexTotal += flex;
      continue;
    }
    const s = computeSize(c, row ? innerW : innerW, row ? innerH : innerH);
    childSizes.set(c, s);
    fixedMain += row ? s.width : s.height;
  }
  const gaps = Math.max(0, n.children.length - 1) * gap;
  // Flex children share what is left on the main axis.
  if (flexTotal > 0) {
    const mainAvail = row ? innerW : innerH;
    const remaining = mainAvail != null ? Math.max(0, mainAvail - fixedMain - gaps) : 0;
    for (const c of n.children) {
      const cs = styleOf(c);
      const flex = typeof cs.flex === "number" ? cs.flex : 0;
      if (flex <= 0) continue;
      const share = remaining * (flex / flexTotal);
      const s = computeSize(c, row ? share : innerW, row ? innerH : share);
      if (row) s.width = share;
      else s.height = share;
      childSizes.set(c, s);
    }
  }
  let contentW = 0;
  let contentH = 0;
  for (const c of n.children) {
    const s = childSizes.get(c) || { width: 0, height: 0 };
    if (row) {
      contentW += s.width;
      contentH = Math.max(contentH, s.height);
    } else {
      contentH += s.height;
      contentW = Math.max(contentW, s.width);
    }
  }
  if (n.children.length > 1) {
    if (row) contentW += gaps;
    else contentH += gaps;
  }
  if (width == null) {
    width = n.measure ? measureNode(id, availW ?? 0).width : contentW + pad.l + pad.r;
  }
  if (height == null) {
    height = n.measure ? measureNode(id, width ?? 0).height : contentH + pad.t + pad.b;
  }
  if (width == null) width = 0;
  if (height == null) height = 0;
  if (st.minWidth != null) width = Math.max(width, resolveDim(st.minWidth, availW) ?? 0);
  if (st.maxWidth != null)
    width = Math.min(width, resolveDim(st.maxWidth, availW) ?? Infinity);
  if (st.minHeight != null)
    height = Math.max(height, resolveDim(st.minHeight, availH) ?? 0);
  if (st.maxHeight != null)
    height = Math.min(height, resolveDim(st.maxHeight, availH) ?? Infinity);
  return { width, height };
}
// Layout: assign positions. Sizes come from computeSize (children
// sized before the parent's height is derived from them, so a column
// of fields stacks instead of collapsing onto one row).
// yogaGetLayout must return PARENT-RELATIVE coordinates (real Yoga
// semantics: emitInstance adds the parent's offset itself), so the
// stored layout is the delta from the parent's absolute position.
function layout(id, x, y, w, h, px = 0, py = 0) {
  const n = nodes.get(id);
  if (!n) return;
  const st = n.style || {};
  const size = computeSize(id, w, h);
  n.layout = { x: x - px, y: y - py, width: size.width, height: size.height };
  const row = st.flexDirection === "row";
  const gap = typeof st.gap === "number" ? st.gap : 0;
  const pad = padOf(st);
  let cx = x + pad.l;
  let cy = y + pad.t;
  const innerW = size.width - pad.l - pad.r;
  const innerH = size.height - pad.t - pad.b;
  for (const c of n.children) {
    const s = computeSize(c, innerW, innerH);
    layout(c, cx, cy, s.width, s.height, x, y);
    if (row) cx += s.width + gap;
    else cy += s.height + gap;
  }
}

const presents = [];
const logs = [];
const handlers = {};

// Pre-install ErrorUtils before the bundle loads (env.js skips its
// install when one exists). The vendored setUpErrorHandling replaces
// the handler with ExceptionsManager's, whose fatal path reports to a
// native module that is stubbed here — so a module-load error would
// otherwise be swallowed by Metro's guardedLoadModule (it calls
// reportFatalError and returns undefined) and surface only as the
// misleading "main has not been registered" invariant. The dispatcher
// records every fatal error in the host logs and rethrows it, so the
// harness fails with the real error. Non-fatal reports just run the
// installed handler. Shape mirrors the error-guard polyfill
// (setGlobalHandler / getGlobalHandler / reportError /
// reportFatalError / applyWithGuard / applyWithGuardIfNeeded /
// inGuard / guard); the default handler throws only when fatal.
if (!globalThis.ErrorUtils) {
  let _inGuard = 0;
  let _rawHandler = null;
  const _defaultHandler = (e, isFatal) => {
    if (isFatal) {
      throw e;
    }
  };
  const _dispatch = (error, isFatal) => {
    const fun = _rawHandler || _defaultHandler;
    if (isFatal) {
      logs.push("[fatal] " + (error && error.stack ? error.stack : String(error)));
    }
    const result = fun(error, isFatal);
    if (isFatal) {
      throw error;
    }
    return result;
  };
  const ErrorUtils = {
    setGlobalHandler(fun) {
      _rawHandler = fun;
    },
    getGlobalHandler() {
      return _rawHandler || _defaultHandler;
    },
    reportError(error) {
      _dispatch(error, false);
    },
    reportFatalError(error) {
      _dispatch(error, true);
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

global.Sevyn = {
  yogaCreateNode() {
    const id = nextId++;
    nodes.set(id, {
      style: {},
      children: [],
      measure: null,
      layout: { x: 0, y: 0, width: 0, height: 0 },
    });
    return id;
  },
  yogaFreeNode(id) {
    nodes.delete(id);
  },
  yogaSetStyle(id, style) {
    const n = nodes.get(id);
    if (n) n.style = style || {};
  },
  yogaSetChildren(id, children) {
    const n = nodes.get(id);
    if (n) n.children = children || [];
  },
  yogaSetMeasureFunc(id, fn) {
    const n = nodes.get(id);
    if (n) n.measure = fn;
  },
  yogaClearMeasureFunc(id) {
    const n = nodes.get(id);
    if (n) n.measure = null;
  },
  yogaCalculateLayout(rootId, width, height) {
    layout(rootId, 0, 0, width, height);
  },
  yogaGetLayout(id) {
    const n = nodes.get(id);
    return n ? { ...n.layout } : { x: 0, y: 0, width: 0, height: 0 };
  },
  present(ops, backgroundColor) {
    presents.push({ ops, backgroundColor });
  },
  measureText(text, size, _bold, maxWidth) {
    const w = String(text).length * size * 0.55;
    const width = maxWidth > 0 ? Math.min(w, maxWidth) : w;
    const lines = maxWidth > 0 ? Math.max(1, Math.ceil(w / maxWidth)) : 1;
    return { width, height: size * 1.25 * lines };
  },
  onPointer(fn) {
    handlers.pointer = fn;
  },
  onKey(fn) {
    handlers.key = fn;
  },
  onStatus(fn) {
    handlers.status = fn;
  },
  onAppEvent(fn) {
    handlers.appEvent = fn;
  },
  listApps() {
    return [];
  },
  launchApp() {
    return false;
  },
  closeApp() {
    return false;
  },
  getStatus() {
    return {};
  },
  hasPermission() {
    return true;
  },
  exec() {
    return "0\n";
  },
  log(msg) {
    logs.push(String(msg));
  },
  appId: "tokrah",
  appName: "Tokrah",
  appColor: "#111827",
  appGlyph: "T",
};

// Mock of the real host's UIManagerBinding global. On the device,
// sevyn-fabric.cc step 3 installs global.nativeFabricUIManager (via
// UIManagerBinding) before the bundle runs; the vendored JS Fabric
// renderer (ReactFabric-prod.js) dereferences it at load
// (fabricUIManager.createViewTransitionInstance, createNode, ...) and
// calls it to build/commit the shadow tree. The Node harness has no
// C++ host, so this stands in: it keeps a node tree and, on
// completeRoot, walks it into the same draw ops the v2 renderer emits
// (rect/text/image) so run-bundle.js can read the presented screen.
// Method surface + signatures mirror Libraries/ReactNative/
// FabricUIManager.js (Spec + CACHED_PROPERTIES) plus the three
// view-transition methods and registerEventHandler /
// suspendOnActiveViewTransition that ReactFabric-prod.js reads at
// load. Event priorities mirror ReactEventPriority.h
// (Default 0, Discrete 1, Continuous 2, Idle 3). Layout is not
// computed — ops carry 0 positions; the harness proves the mount
// (which texts present), not geometry.
const fabricNodes = new Map(); // reactTag -> node
function flattenFabricStyle(style) {
  if (style == null) return {};
  if (Array.isArray(style)) {
    const out = {};
    for (const s of style) Object.assign(out, flattenFabricStyle(s));
    return out;
  }
  if (typeof style === "object") return style;
  return {};
}
function fabricNode(tag, name, props) {
  return { tag, name, props: props || {}, children: [] };
}
function fabricClone(node, newProps, newChildren) {
  return {
    tag: node.tag,
    name: node.name,
    props: newProps != null ? newProps : node.props,
    children: newChildren != null ? newChildren : [...node.children],
  };
}
function fabricTextOp(text, st) {
  return {
    type: "text",
    x: 0,
    y: 0,
    w: 0,
    h: 0,
    text,
    fontSize: typeof st.fontSize === "number" ? st.fontSize : 16,
    bold:
      st.fontWeight === "bold" ||
      (typeof st.fontWeight === "number" && st.fontWeight >= 600),
    lineHeight: typeof st.lineHeight === "number" ? st.lineHeight : 20,
    letterSpacing: st.letterSpacing || 0,
    mono: false,
    color: st.color || "#000000",
    align: st.textAlign || "left",
    nodeId: -1,
  };
}
function fabricWalk(node, ops) {
  const props = node.props || {};
  const st = flattenFabricStyle(props.style);
  if (st.backgroundColor) {
    ops.push({
      type: "rect",
      x: 0,
      y: 0,
      w: 0,
      h: 0,
      color: st.backgroundColor,
      radius: st.borderRadius || 0,
      nodeId: -1,
    });
  }
  // Raw text leaves carry the string in props.text (ReactFabric
  // createTextInstance: "RCTRawText", {text}); fall back to a string
  // props.children for good measure.
  if (typeof props.text === "string" && props.text.length > 0) {
    ops.push(fabricTextOp(props.text, st));
  } else if (typeof props.children === "string" && props.children.length > 0) {
    ops.push(fabricTextOp(props.children, st));
  }
  if (props.source) {
    const src = props.source;
    ops.push({
      type: "image",
      x: 0,
      y: 0,
      w: 0,
      h: 0,
      asset: String(typeof src === "string" ? src : src.uri || ""),
      nodeId: -1,
      cover: false,
    });
  }
  for (const c of node.children) fabricWalk(c, ops);
}

global.nativeFabricUIManager = {
  createNode(reactTag, viewName, _rootTag, props, _instanceHandle) {
    const node = fabricNode(reactTag, viewName, props);
    fabricNodes.set(reactTag, node);
    return node;
  },
  cloneNode(node) {
    return fabricClone(node);
  },
  cloneNodeWithNewChildren(node) {
    return fabricClone(node, null, []);
  },
  cloneNodeWithNewProps(node, newProps) {
    return fabricClone(node, newProps);
  },
  cloneNodeWithNewChildrenAndProps(node, newProps) {
    return fabricClone(node, newProps, []);
  },
  createChildSet(_rootTag) {
    return [];
  },
  appendChild(parentNode, childNode) {
    parentNode.children.push(childNode);
  },
  appendChildToSet(childSet, childNode) {
    childSet.push(childNode);
  },
  completeRoot(_rootTag, childSet) {
    const ops = [];
    for (const c of childSet) fabricWalk(c, ops);
    presents.push({ ops, backgroundColor: null });
  },
  measure(_node, callback) {
    if (typeof callback === "function") callback(0, 0, 0, 0, 0, 0);
  },
  measureInWindow(_node, callback) {
    if (typeof callback === "function") callback(0, 0, 0, 0);
  },
  measureLayout(_node, _relativeNode, onFail, onSuccess) {
    if (typeof onSuccess === "function") onSuccess(0, 0, 0, 0);
    else if (typeof onFail === "function") onFail();
  },
  configureNextLayoutAnimation(_config, callback, _errorCallback) {
    if (typeof callback === "function") callback();
  },
  sendAccessibilityEvent() {},
  findShadowNodeByTag_DEPRECATED(reactTag) {
    return fabricNodes.get(reactTag) || null;
  },
  setNativeProps(node, newProps) {
    if (node) node.props = { ...(node.props || {}), ...(newProps || {}) };
  },
  dispatchCommand() {},
  findNodeAtPoint(_node, _x, _y, callback) {
    if (typeof callback === "function") callback(null);
  },
  compareDocumentPosition() {
    return 0;
  },
  getBoundingClientRect() {
    return [0, 0, 0, 0];
  },
  setIsJSResponder() {},
  registerEventHandler(fn) {
    handlers.fabricEvent = fn;
  },
  suspendOnActiveViewTransition() {
    return false;
  },
  createViewTransitionInstance(name) {
    return { name };
  },
  startViewTransition() {},
  startViewTransitionReadyFinished() {},
  unstable_DefaultEventPriority: 0,
  unstable_DiscreteEventPriority: 1,
  unstable_ContinuousEventPriority: 2,
  unstable_IdleEventPriority: 3,
  unstable_getCurrentEventPriority() {
    return 0;
  },
};

module.exports = { presents, logs, handlers, nodes };
