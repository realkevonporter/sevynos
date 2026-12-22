"use strict";
// Mock Sevyn host global for Node testing of the renderer.
// Implements the Yoga subset with a deterministic naive layout (row /
// column flow, style width/height or measure results) — enough to prove
// the renderer's wiring: tree building, style application, op emission,
// hit routing, focus, scroll. Real flexbox is Yoga's job (CI/QEMU).

const nodes = new Map();
let nextId = 1;

const handlers = {
  pointer: null,
  key: null,
  status: null,
  appEvent: null,
  scroll: null,
  windowState: null,
  dragDrop: null,
  menuPick: null,
  menuDismiss: null,
  focusChanged: null,
  minimizedChanged: null,
  launcherRequested: null,
  lockRequested: null,
  comms: null,
};
const presents = []; // {ops, bg} per Sevyn.present call
const logs = [];

// The 13 stock apps, as appd's LIST would return them (id|name|
// version|color|glyph|...): the 12 stock apps + the P6 mini
// player (a real appd app, filtered out of the dock by the shell).
// The shell falls back to its built-in list when listApps() is
// empty; the mock returns the full set so the shell renders from
// the appd path. singleInstance follows
// v2/shell/src/apps.ts (Kevon, 2026-11-10): Files, Terminal, Notes
// and Browser are multi-instance; the rest single-instance.
const MOCK_APPS = [
  {
    id: "files",
    name: "Files",
    version: "1.0.0",
    color: "#3b82f6",
    glyph: "F",
    system: false,
    protected: false,
    singleInstance: false,
    permissions: ["status.read"],
  },
  {
    id: "terminal",
    name: "Terminal",
    version: "1.0.0",
    color: "#111827",
    glyph: ">",
    system: true,
    protected: true,
    singleInstance: false,
    permissions: [],
  },
  {
    id: "browser",
    name: "Browser",
    version: "1.0.0",
    color: "#0ea5e9",
    glyph: "B",
    system: false,
    protected: false,
    singleInstance: false,
    permissions: ["cli.exec", "browser"],
  },
  {
    id: "settings",
    name: "Settings",
    version: "1.0.0",
    color: "#6b7280",
    glyph: "S",
    system: false,
    protected: false,
    singleInstance: true,
    permissions: [],
  },
  {
    id: "music",
    name: "Music",
    version: "1.0.0",
    color: "#ec4899",
    glyph: "M",
    system: false,
    protected: false,
    singleInstance: true,
    permissions: [],
  },
  {
    id: "music-mini-player",
    name: "Mini Player",
    version: "1.0.0",
    color: "#ec4899",
    glyph: "M",
    system: false,
    protected: false,
    singleInstance: true,
    permissions: [],
  },
  {
    id: "photos",
    name: "Photos",
    version: "1.0.0",
    color: "#f59e0b",
    glyph: "P",
    system: false,
    protected: false,
    singleInstance: true,
    permissions: [],
  },
  {
    id: "calendar",
    name: "Calendar",
    version: "1.0.0",
    color: "#ef4444",
    glyph: "C",
    system: false,
    protected: false,
    singleInstance: true,
    permissions: [],
  },
  {
    id: "notes",
    name: "Notes",
    version: "1.0.0",
    color: "#eab308",
    glyph: "N",
    system: false,
    protected: false,
    singleInstance: false,
    permissions: [],
  },
  {
    id: "calculator",
    name: "Calculator",
    version: "1.0.0",
    color: "#8b5cf6",
    glyph: "=",
    system: false,
    protected: false,
    singleInstance: true,
    permissions: [],
  },
  {
    id: "camera",
    name: "Camera",
    version: "1.0.0",
    color: "#14b8a6",
    glyph: "O",
    system: false,
    protected: false,
    singleInstance: true,
    permissions: [],
  },
  {
    id: "messages",
    name: "Messages",
    version: "1.0.0",
    color: "#22c55e",
    glyph: "M",
    system: false,
    protected: false,
    singleInstance: true,
    permissions: [],
  },
  {
    id: "store",
    name: "Store",
    version: "1.0.0",
    color: "#f97316",
    glyph: "S",
    system: false,
    protected: false,
    singleInstance: true,
    permissions: [],
  },
];

function dim(v, parent) {
  if (v == null) return null;
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.endsWith("%")) {
    if (parent == null) return null;
    return (parseFloat(v) / 100) * parent;
  }
  return null;
}

function layoutNode(
  id,
  px,
  py,
  pw,
  ph,
  parentPx,
  parentPy,
  flexW,
  flexH,
  stretchW,
  stretchH,
) {
  const n = nodes.get(id);
  if (!n) return { x: px, y: py, width: 0, height: 0 };
  const st = n.style || {};
  let w = dim(st.width, pw);
  if (w == null && flexW != null) w = flexW;
  let h = dim(st.height, ph);
  if (h == null && flexH != null) h = flexH;
  // Yoga parity: an absolute child with both offsets set and no
  // explicit size stretches between them (real Yoga does this; the
  // mock used to leave the size unresolved, so a top:0/bottom:0
  // overlay measured 0 tall and never painted — gap unit 15).
  if (st.position === "absolute") {
    const left = dim(st.left, pw);
    const right = dim(st.right, pw);
    if (w == null && left != null && right != null && pw != null)
      w = Math.max(0, pw - left - right);
    const top = dim(st.top, ph);
    const bottom = dim(st.bottom, ph);
    if (h == null && top != null && bottom != null && ph != null)
      h = Math.max(0, ph - top - bottom);
  }
  if (w == null || h == null) {
    if (n.measure) {
      // widthMode: 0 undefined, 1 exactly, 2 at-most.
      const wm = w != null ? 1 : 0;
      const hm = h != null ? 1 : 0;
      const m = n.measure(w || 0, wm, h || 0, hm);
      if (w == null) w = m.width;
      if (h == null) h = m.height;
    }
  }
  // Yoga stretch (default alignItems): a child with no explicit
  // cross size and no measure function fills the parent's content
  // cross size. Without this the dock row auto-sized to its content
  // (1128px) instead of the 1024px surface, so its flex:1
  // ScrollView took the content width and the dock never overflowed.
  if (w == null && stretchW != null) w = stretchW;
  if (h == null && stretchH != null) h = stretchH;
  // NOTE: unresolved sizes stay null through the children loop and
  // the auto-size block below — zeroing them here pinned
  // content-sized containers (the dock pill) to zero and disabled
  // their auto-size fallback. They default to 0 at the layout
  // assignment at the end of this function.
  // Children flow.
  const row = st.flexDirection === "row";
  const padL = st.paddingLeft || st.paddingHorizontal || st.padding || 0;
  const padT = st.paddingTop || st.paddingVertical || st.padding || 0;
  const padR = st.paddingRight || st.paddingHorizontal || st.padding || 0;
  const padB = st.paddingBottom || st.paddingVertical || st.padding || 0;
  // Flex distribution: children with flex>0 and no explicit size in
  // the flow direction share what is left after the fixed children,
  // margins, and padding. (Without this the ScrollView's flex:1
  // collapsed to its content width and the dock never overflowed.)
  const mainSize = row ? w : h;
  let fixed = row ? padL + padR : padT + padB;
  let flexTotal = 0;
  for (const cid of n.children) {
    const c = nodes.get(cid);
    if (!c) continue;
    const cs = c.style || {};
    const flex = cs.flex || 0;
    const main = row ? cs.width : cs.height;
    if (flex > 0 && dim(main, mainSize) == null) {
      flexTotal += flex;
    } else {
      let sz = dim(main, mainSize);
      if (sz == null && c.measure) {
        const m = c.measure(0, 0, 0, 0);
        sz = row ? m.width : m.height;
      }
      const m1 = row
        ? cs.marginLeft || cs.marginHorizontal || cs.margin || 0
        : cs.marginTop || cs.marginVertical || cs.margin || 0;
      const m2 = row
        ? cs.marginRight || cs.marginHorizontal || cs.margin || 0
        : cs.marginBottom || cs.marginVertical || cs.margin || 0;
      fixed += (sz == null ? 0 : sz) + m1 + m2;
    }
  }
  const flexUnit = flexTotal > 0 ? Math.max(0, mainSize - fixed) / flexTotal : 0;
  let cx = px;
  let cy = py;
  cx += padL;
  cy += padT;
  for (const cid of n.children) {
    const c = nodes.get(cid);
    if (!c) continue;
    const cs = c.style || {};
    const abs = cs.position === "absolute";
    // Yoga honours margins in flow: the child is offset by its
    // start margin and the cursor advances past its end margin.
    const mL = cs.marginLeft || cs.marginHorizontal || cs.margin || 0;
    const mR = cs.marginRight || cs.marginHorizontal || cs.margin || 0;
    const mT = cs.marginTop || cs.marginVertical || cs.margin || 0;
    const mB = cs.marginBottom || cs.marginVertical || cs.margin || 0;
    const flex = cs.flex || 0;
    const main = row ? cs.width : cs.height;
    const isFlexChild = flex > 0 && dim(main, mainSize) == null;
    const childFlexW = row && isFlexChild ? flexUnit * flex : null;
    const childFlexH = !row && isFlexChild ? flexUnit * flex : null;
    // Cross-axis stretch for this child (null when it has an
    // explicit cross size or a measure function). Null — not 0 —
    // when the parent's cross size is itself unresolved: stretching
    // a child to a 0-wide parent pinned content-sized containers
    // (the dock pill) to zero and disabled their auto-size fallback.
    const cross = row ? cs.height : cs.width;
    const crossAvail = row ? h : w;
    const childStretchW =
      !row && dim(cross, crossAvail) == null && !c.measure && w != null
        ? Math.max(0, w - padL - padR - mL - mR)
        : null;
    const childStretchH =
      row && dim(cross, crossAvail) == null && !c.measure && h != null
        ? Math.max(0, h - padT - padB - mT - mB)
        : null;
    const clx = abs ? px + (cs.left || 0) : cx + (row ? mL : 0);
    const cly = abs ? py + (cs.top || 0) : cy + (row ? 0 : mT);
    const cl = layoutNode(
      cid,
      clx,
      cly,
      w,
      h,
      px,
      py,
      childFlexW,
      childFlexH,
      childStretchW,
      childStretchH,
    );
    if (abs) {
      // Yoga parity: an absolute child with no top is placed by its
      // bottom offset (and no left by its right offset) — real Yoga
      // does this; the mock used to pin every absolute child to the
      // parent's top-left, so a bottom-anchored bar (Photos' action
      // bar, Camera's control strip, Calls' self-view) landed on the
      // top bar instead. The child's size is only known after
      // layout, so the adjustment happens here; the descendants'
      // layouts are parent-relative, so shifting the child's own
      // layout is enough. The layout is parent-relative, so the
      // parent's origin cancels out of the placement.
      const top = dim(cs.top, ph);
      const bottom = dim(cs.bottom, ph);
      if (top == null && bottom != null) {
        const parentH = ph != null ? ph : h;
        if (parentH != null) cl.y = parentH - bottom - cl.height;
      }
      const left = dim(cs.left, pw);
      const right = dim(cs.right, pw);
      if (left == null && right != null) {
        const parentW = pw != null ? pw : w;
        if (parentW != null) cl.x = parentW - right - cl.width;
      }
    }
    if (!abs) {
      if (row) cx += cl.width + mL + mR;
      else cy += cl.height + mT + mB;
    }
  }
  // justifyContent: center — shift the flow children so the content
  // is centered in the container. (The mock previously ignored it, so
  // the dock pill sat at x=0 instead of centered, and the shell's
  // welcome text sat at the top of the main area.) Layouts are
  // parent-relative, so shifting a child shifts its whole subtree.
  // Only "center" is implemented; anything else is flex-start.
  if (st.justifyContent === "center") {
    if (row) {
      const used = cx - px;
      const free = Math.max(0, w - used - padR);
      const off = free / 2;
      if (off > 0) {
        for (const cid of n.children) {
          const c = nodes.get(cid);
          if (!c || !c.layout) continue;
          const cs = c.style || {};
          if (cs.position === "absolute") continue;
          c.layout.x += off;
        }
      }
    } else {
      const used = cy - py;
      const free = Math.max(0, h - used - padB);
      const off = free / 2;
      if (off > 0) {
        for (const cid of n.children) {
          const c = nodes.get(cid);
          if (!c || !c.layout) continue;
          const cs = c.style || {};
          if (cs.position === "absolute") continue;
          c.layout.y += off;
        }
      }
    }
  }
  // Auto size from children when the size is genuinely unresolved
  // (no explicit size, no flex share, no stretch, no measure). A
  // stretched or flexed size must NOT be overridden by the content
  // extent — that undid the stretch and re-broke the dock width.
  const wAuto =
    dim(st.width, pw) == null && flexW == null && stretchW == null && !n.measure;
  const hAuto =
    dim(st.height, ph) == null && flexH == null && stretchH == null && !n.measure;
  if (wAuto) {
    if (row) w = Math.max(w, cx - px + (st.paddingRight || 0));
    else {
      // Column width from its widest child (real Yoga sizes a column
      // to its widest child); the mock previously left it 0, which
      // collapsed content-sized columns like the dock pill's ring.
      let widest = padL + padR;
      for (const cid of n.children) {
        const c = nodes.get(cid);
        if (!c || !c.layout) continue;
        const cs = c.style || {};
        if (cs.position === "absolute") continue;
        const mL = cs.marginLeft || cs.marginHorizontal || cs.margin || 0;
        const mR = cs.marginRight || cs.marginHorizontal || cs.margin || 0;
        widest = Math.max(widest, c.layout.x + c.layout.width + mL + mR + padR);
      }
      w = Math.max(w, widest);
    }
  }
  // Row cross size (M9): a row container with no explicit height
  // sizes to its tallest child, margins included — real Yoga does
  // this, and without it every row of a grid collapsed to height 0
  // and the parent column stacked them all at the same y (the M9
  // calculator keys all landed on the first row).
  if (hAuto && row) {
    let cross = padT + padB;
    for (const cid of n.children) {
      const c = nodes.get(cid);
      if (!c || !c.layout) continue;
      const cs = c.style || {};
      const mT2 = cs.marginTop || cs.marginVertical || cs.margin || 0;
      const mB2 = cs.marginBottom || cs.marginVertical || cs.margin || 0;
      cross = Math.max(cross, c.layout.y + c.layout.height + mT2 + mB2 + padB);
    }
    h = Math.max(h, cross);
  }
  if (hAuto) {
    if (!row) h = Math.max(h, cy - py + (st.paddingBottom || 0));
    else h = Math.max(h, 0);
  }
  // Yoga parity: yogaGetLayout returns positions RELATIVE to the
  // parent (the renderer adds the parent offset when emitting ops).
  // The mock used to store absolute positions, which double-counted
  // every ancestor offset in the ops — invisible while every
  // pressable was a direct ScrollView child (one uniform shift), but
  // the M3 dock wraps each tile in a column View and the extra level
  // doubled the tile spacing in the ops.
  n.layout = {
    x: px - (parentPx || 0),
    y: py - (parentPy || 0),
    width: w == null ? 0 : w,
    height: h == null ? 0 : h,
  };
  return n.layout;
}

const Sevyn = {
  // Host font registry (expo-font backing): the mock reports every
  // family loaded so @expo/vector-icons glyphs render in tests the
  // way they do on device (bundle assets/fonts loaded at startup).
  fontLoad() {
    return true;
  },
  fontIsLoaded() {
    return true;
  },
  yogaCreateNode() {
    const id = nextId++;
    nodes.set(id, { style: {}, children: [], layout: null, measure: null });
    return id;
  },
  yogaFreeNode(id) {
    nodes.delete(id);
  },
  yogaSetStyle(id, style) {
    const n = nodes.get(id);
    if (n) n.style = style || {};
  },
  yogaSetMeasureFunc(id, fn) {
    const n = nodes.get(id);
    if (n) n.measure = fn;
  },
  yogaClearMeasureFunc(id) {
    const n = nodes.get(id);
    if (n) n.measure = null;
  },
  yogaSetChildren(id, kids) {
    const n = nodes.get(id);
    if (!n) return;
    // Mirror Yoga's real invariant (YGNodeInsertChild): a node with a
    // measure function cannot have children. The mock used to accept
    // anything, which hid exactly this bug until CI/QEMU hit real Yoga.
    if (n.measure && kids.length > 0) {
      throw new Error(
        "Cannot add child: Nodes with measure functions cannot have children.",
      );
    }
    n.children = kids.slice();
  },
  yogaCalculateLayout(id, w, h) {
    layoutNode(id, 0, 0, w, h);
  },
  yogaGetLayout(id) {
    const n = nodes.get(id);
    if (!n || !n.layout) return { x: 0, y: 0, width: 0, height: 0 };
    return n.layout;
  },
  measureText(text, size, bold, maxWidth, lineHeight, letterSpacing, mono) {
    // Deterministic stand-in: 0.55 * size per char (0.6 for the mono
    // face) plus tracking per char, 1.25 * size per line unless the
    // caller passes its line height. Mirrors the host's
    // measureTextHeight: \n breaks lines, and each \n-separated
    // segment wraps greedily at maxWidth.
    const charW = (mono ? 0.6 : 0.55) * size + (letterSpacing || 0);
    const lineH = lineHeight || size * 1.25;
    if (!maxWidth || maxWidth <= 0) {
      return { width: text.length * charW, height: lineH };
    }
    let lines = 0;
    for (const segment of text.split("\n")) {
      const words = segment.split(" ");
      let segmentLines = 1;
      let lineW = 0;
      for (const word of words) {
        const ww = word.length * charW;
        if (lineW > 0 && lineW + charW + ww > maxWidth) {
          segmentLines++;
          lineW = ww;
        } else {
          lineW += (lineW > 0 ? charW : 0) + ww;
        }
      }
      lines += segmentLines;
    }
    return {
      width: Math.min(text.length * charW, maxWidth),
      height: lines * lineH,
    };
  },
  present(ops, bg) {
    presents.push({ ops, bg });
  },
  onPointer(fn) {
    handlers.pointer = fn;
  },
  // Drag-and-drop (gap unit 15, audit #18): the renderer registers
  // its handler here; tests drive cross-client drops by calling
  // Sevyn._handlers.dragDrop(ev) directly. startFileDrag records its
  // calls (the leave-handoff test asserts on them) and returns true,
  // as the real host does when a compositor drag starts. The label
  // rides in the parallel _startFileDragLabels list (same order as
  // the calls) — the paths list keeps its established shape.
  onDragDrop(fn) {
    handlers.dragDrop = fn;
  },
  _startFileDragCalls: [],
  _startFileDragLabels: [],
  startFileDrag(paths, label) {
    Sevyn._startFileDragCalls.push(paths.slice());
    Sevyn._startFileDragLabels.push(typeof label === "string" ? label : "");
    return true;
  },
  // Text drag (gap unit 16, audit #19): the same recording contract
  // as startFileDrag — the handoff test asserts on the dragged text.
  _startTextDragCalls: [],
  startTextDrag(text) {
    Sevyn._startTextDragCalls.push(text);
    return true;
  },
  onKey(fn) {
    handlers.key = fn;
  },
  onStatus(fn) {
    handlers.status = fn;
  },
  onScroll(fn) {
    handlers.scroll = fn;
  },
  onAppEvent(fn) {
    handlers.appEvent = fn;
  },
  // Menus (M4/M5): the host's menu bar + focus feed. The mock
  // records the calls (tests assert the shell registers the
  // system menu and opens it at the logo's anchor) and stores the
  // handlers so tests can fire picks, dismissals, and focus
  // changes through Sevyn._handlers, as the real host would on a
  // bridge event. All three return true, as the real host does
  // when the compositor accepts the op.
  _setMenuBarCalls: [],
  setMenuBar(menus) {
    Sevyn._setMenuBarCalls.push(menus);
    return true;
  },
  _openMenuCalls: [],
  openMenu(opts) {
    Sevyn._openMenuCalls.push(opts);
    return true;
  },
  _closeMenuCalls: 0,
  closeMenu() {
    Sevyn._closeMenuCalls++;
    return true;
  },
  onMenuPick(fn) {
    handlers.menuPick = fn;
  },
  onMenuDismiss(fn) {
    handlers.menuDismiss = fn;
  },
  onFocusChanged(fn) {
    handlers.focusChanged = fn;
  },
  // Minimized feed (gap unit 36): the handler takes {session,
  // appId, title, minimized}. Only the shell subscribes.
  onMinimizedChanged(fn) {
    handlers.minimizedChanged = fn;
  },
  // Launcher chord (C10 follow-up, Genesis #64): the host calls
  // the handler when Genesis reports a launcher-requested event
  // (the user pressed Cmd+Space anywhere). The event carries no
  // payload; the handler takes no argument. Only the shell
  // subscribes.
  onLauncherRequested(fn) {
    handlers.launcherRequested = fn;
  },
  // Lock chord (gap unit 19): the host calls the handler when
  // Genesis reports a lock-requested event (the user pressed a lock
  // chord anywhere). The event carries no payload; the handler
  // takes no argument. Only the shell subscribes.
  onLockRequested(fn) {
    handlers.lockRequested = fn;
  },
  // Screenshot key (gap unit 24): Print. No payload; only the
  // shell subscribes.
  onScreenshotRequested(fn) {
    handlers.screenshotRequested = fn;
  },
  // Volume keys (gap unit 25): the handler takes "up" / "down" /
  // "mute". Only the shell subscribes.
  onVolumeKey(fn) {
    handlers.volumeKey = fn;
  },
  // Brightness keys (gap unit 27): the handler takes "up" /
  // "down". Only the shell subscribes.
  onBrightnessKey(fn) {
    handlers.brightnessKey = fn;
  },
  // commsd push feed (P4 Messages + notifications): the host calls
  // the handler with a comms event ({kind:"comms-event", ...} or a
  // call-state event). The mock stores the handler so tests can fire
  // events through Sevyn._handlers.comms(ev), as the real host would
  // on a timeline push. Returns an unsubscribe that clears it.
  subscribeComms(fn) {
    handlers.comms = fn;
    return () => {
      if (handlers.comms === fn) handlers.comms = null;
    };
  },
  // Displays (HDMI P5): the compositor's display-status reply,
  // as JSON, plus the mode/output setters. The mock holds a
  // mutable status (tests rewrite _displayStatus to model a
  // second display, then re-render) and records the setter calls
  // so tests assert the UI drives the host with the right args.
  // The setters validate like the real host (mirror/extend, a
  // real secondary output) and apply to the stored status, so a
  // tap is visible in the next read.
  _displayStatus: {
    v: 1,
    ok: true,
    op: "display-status",
    mode: "mirror",
    side: "right",
    outputs: [
      {
        name: "SEVYN-1",
        x: 0,
        y: 0,
        w: 1920,
        h: 1080,
        primary: true,
        mode_w: 1920,
        mode_h: 1080,
        refresh: 60,
        scale: 1,
        modes: [{ w: 1920, h: 1080, refresh: 60, preferred: true }],
      },
      {
        name: "SEVYN-2",
        x: 1920,
        y: 0,
        w: 1920,
        h: 1080,
        primary: false,
        mode_w: 1920,
        mode_h: 1080,
        refresh: 60,
        scale: 1,
        modes: [
          { w: 1920, h: 1080, refresh: 60, preferred: true },
          { w: 1280, h: 720, refresh: 60, preferred: false },
        ],
      },
    ],
  },
  _setDisplayModeCalls: [],
  _setDisplayOutputCalls: [],
  getDisplayStatus() {
    return JSON.stringify(Sevyn._displayStatus);
  },
  setDisplayMode(mode, side) {
    if (mode !== "mirror" && mode !== "extend") return false;
    if (side !== "left" && side !== "right") return false;
    Sevyn._setDisplayModeCalls.push([mode, side]);
    Sevyn._displayStatus.mode = mode;
    Sevyn._displayStatus.side = side;
    return true;
  },
  setDisplayOutput(output, w, h) {
    if (!output || w <= 0 || h <= 0) return false;
    const found = Sevyn._displayStatus.outputs.find((o) => o.name === output);
    if (!found || found.primary) return false;
    if (!found.modes.some((m) => m.w === w && m.h === h)) return false;
    Sevyn._setDisplayOutputCalls.push([output, w, h]);
    found.mode_w = w;
    found.mode_h = h;
    return true;
  },
  // Lock (P4): the idle clock + locked-state guard. Tests drive
  // both through the underscore fields (_idleSecs, _locked); the
  // defaults are "unknown" (-1) and unlocked, so a test that never
  // touches them sees the trigger stay quiet. _locked is tri-state
  // like the real host: set it to null for "unknown".
  _idleSecs: -1,
  _locked: false,
  getIdleSecs() {
    return Sevyn._idleSecs;
  },
  isLocked() {
    return Sevyn._locked;
  },
  // Window state (polish surface (b)): the host reports the window
  // state triple (state + fullscreen + active) via onWindowState.
  // The mock stores the handler so tests can fire events; windowState
  // is the host's tracked string ("normal" | "maximized" |
  // "minimized"), the renderer's initial value for maximized.
  windowState: "normal",
  onWindowState(fn) {
    handlers.windowState = fn;
  },
  _status: { battery: "87", wifi: "on", volume: "43" },
  getStatus() {
    return Object.assign({}, Sevyn._status);
  },
  // Status publish (P9a): the host's setStatus(key, value) — publish
  // one statusd key, fire-and-forget. The mock mirrors the real
  // host's contract: both args must be strings (anything else
  // returns false), the value lands in the same store getStatus()
  // returns (the real host's single statusSnapshot_), and the
  // onStatus subscriber fires with {key, value} — the statusd
  // broadcast back to this process — so the renderer's snapshot
  // (subscribeStatus/getStatusSnapshot) updates and the shell's
  // aiOpen flips. Without the broadcast the AI button's
  // setStatus("ai.overlay", "open") would never reach the snapshot.
  // Calls are recorded in _setStatusCalls so tests can assert the
  // shell drives the host with the right args.
  _setStatusCalls: [],
  setStatus(key, value) {
    if (typeof key !== "string" || typeof value !== "string") return false;
    Sevyn._setStatusCalls.push([key, value]);
    Sevyn._status[key] = value;
    if (typeof handlers.status === "function") {
      handlers.status({ key, value });
    }
    return true;
  },
  // Overlay visibility (P9a): the overlay host's setOverlayVisible /
  // setOverlayFullscreen — the overlay root calls setOverlayVisible
  // on every render (idempotent) and the sidebar calls
  // setOverlayFullscreen when the full-screen toggle flips. The
  // mock records the calls and stores the flag, mirroring the host
  // (which detaches/attaches the layer surface). Without these the
  // overlay root throws "not a function" on its first render, so
  // the sidebar can never paint in the test.
  _setOverlayVisibleCalls: [],
  _overlayVisible: false,
  setOverlayVisible(open) {
    Sevyn._setOverlayVisibleCalls.push(open);
    Sevyn._overlayVisible = open;
    return true;
  },
  _setOverlayFullscreenCalls: [],
  _overlayFullscreen: false,
  setOverlayFullscreen(fullscreen) {
    Sevyn._setOverlayFullscreenCalls.push(fullscreen);
    Sevyn._overlayFullscreen = fullscreen;
    return true;
  },
  // Window ops (P6): the mini-player host's setWindowAlwaysOnTop /
  // setWindowSize — the mini player calls both on mount (the C8
  // always-on-top flag + its compact size). The mock records the
  // calls and stores the state, mirroring the host (which sends
  // the bridge ops and returns false without a compositor). The
  // calls are what the mount check asserts on.
  _setWindowAlwaysOnTopCalls: [],
  _windowAlwaysOnTop: false,
  setWindowAlwaysOnTop(alwaysOnTop) {
    Sevyn._setWindowAlwaysOnTopCalls.push(alwaysOnTop);
    Sevyn._windowAlwaysOnTop = alwaysOnTop;
    return true;
  },
  _setWindowSizeCalls: [],
  _windowWidth: 800,
  _windowHeight: 500,
  setWindowSize(width, height) {
    Sevyn._setWindowSizeCalls.push([width, height]);
    Sevyn._windowWidth = width;
    Sevyn._windowHeight = height;
    return true;
  },
  // Text input (gap unit 18): the host's textInputActive bridge
  // signal — the renderer reports it on every focus change
  // to/from a TextInput. The mock records the calls.
  _textInputActiveCalls: [],
  textInputActive(active) {
    Sevyn._textInputActiveCalls.push(active);
    return true;
  },
  appId: "shell",
  appName: "SevynOS",
  // The file this app was launched to open (--open <path>); ""
  // when launched without a file. Tests set it before loading a
  // bundle to drive the open-file flow.
  openFile: "",
  appColor: "#111827",
  appGlyph: "S",
  hasPermission() {
    return true;
  },
  listApps() {
    return MOCK_APPS.map((a) =>
      Object.assign({}, a, { permissions: a.permissions.slice() }),
    );
  },
  // Workspaces (gap unit 34): the host bridge answers the
  // compositor's workspace list; "" = compositor unreachable,
  // which hides the indicator (never a guessed "1 / 1").
  getWorkspaces() {
    return Sevyn._workspaces || "";
  },
  switchWorkspace() {
    return Sevyn._workspaces || "";
  },
  getTilingState() {
    return "";
  },
  closeApp() {
    logs.push("CLOSEAPP");
    return true;
  },
  // Lock (P3): the host's verifyPasscode/unlock. Records calls;
  // tests answer through _verifyHandler (a function of code ->
  // {ok, retryAfter}), defaulting to "123456" correct with a 1 s
  // delay on a wrong code — the real host's first-wrong delay.
  // unlock() records the call and returns true, as the real host
  // does in --lock mode.
  _verifyCalls: [],
  _verifyHandler: null,
  _unlockCalls: 0,
  verifyPasscode(code) {
    Sevyn._verifyCalls.push(code);
    if (typeof Sevyn._verifyHandler === "function") {
      return Sevyn._verifyHandler(code);
    }
    return code === "123456" ? { ok: true, retryAfter: 0 } : { ok: false, retryAfter: 1 };
  },
  unlock() {
    Sevyn._unlockCalls++;
    logs.push("UNLOCK");
    return true;
  },
  minimizeApp() {
    logs.push("MINIMIZEAPP");
    return true;
  },
  maximizeApp() {
    logs.push("MAXIMIZEAPP");
    return true;
  },
  unmaximizeApp() {
    logs.push("UNMAXIMIZEAPP");
    return true;
  },
  fullscreenApp() {
    logs.push("FULLSCREENAPP");
    return true;
  },
  unfullscreenApp() {
    logs.push("UNFULLSCREENAPP");
    return true;
  },
  // Text clipboard (gap unit 2): the host's in-memory selection.
  // The real host bridges the Wayland data-device selection; the
  // mock holds the string so renderer tests can prove copy/paste
  // round-trips through Sevyn.clipboardRead/Write.
  _clipboard: "",
  clipboardRead() {
    return Sevyn._clipboard;
  },
  clipboardWrite(text) {
    Sevyn._clipboard = typeof text === "string" ? text : "";
    return true;
  },
  // One-shot `sevyn` CLI run (M4). Records the call; tests answer
  // through _execHandler (a function of cmdline -> "code\noutput"),
  // defaulting to a bare success so template tests never see it.
  // Mirrors the real host's gate: without cli.exec the call is
  // refused before it reaches the handler.
  _execHandler: null,
  exec(cmdline) {
    logs.push("EXEC " + cmdline);
    if (!Sevyn.hasPermission("cli.exec")) {
      return "ERR permission denied: cli.exec";
    }
    if (typeof Sevyn._execHandler === "function") {
      return Sevyn._execHandler(cmdline);
    }
    return "0\n";
  },
  // Off-thread exec (M9 wifi scan, M10 comms login/send/call):
  // same string shape as exec, as a Promise.
  execAsync(cmdline) {
    return Promise.resolve(Sevyn.exec(cmdline));
  },
  // RN audio module (Sevyn.audio*): a fake in-memory audiod behind
  // the host's contract — each function resolves to ONE JSON line
  // (the daemon's reply, or a synthesized {ok:false} line), never
  // rejects. Daemon-faithful semantics: scripted durations, clamped
  // volume, stable codes. _audio.calls records every command the
  // adapter sent, so tests can prove bad calls never reached the host.
  _audio: {
    playing: false,
    paused: false,
    positionSec: 0,
    durationSec: 0,
    volume: 100,
    mixerVolume: 100,
    track: null,
    calls: [],
  },
  _audioReset() {
    Sevyn._audio.playing = false;
    Sevyn._audio.paused = false;
    Sevyn._audio.positionSec = 0;
    Sevyn._audio.durationSec = 0;
    Sevyn._audio.volume = 100;
    Sevyn._audio.mixerVolume = 100;
    Sevyn._audio.track = null;
    Sevyn._audio.calls.length = 0;
  },
  _audioStatusLine() {
    const a = Sevyn._audio;
    return JSON.stringify({
      ok: true,
      available: true,
      playing: a.playing,
      paused: a.paused,
      positionSec: a.positionSec,
      durationSec: a.durationSec,
      volume: a.volume,
      mixerVolume: a.mixerVolume,
      track: a.track,
    });
  },
  _audioError(code, error) {
    return JSON.stringify({ ok: false, error, code });
  },
  audioPlay(path) {
    const a = Sevyn._audio;
    a.calls.push("PLAY " + path);
    if (path === "/data/missing.wav")
      return Promise.resolve(Sevyn._audioError("not-found", "audio file not found"));
    if (path === "/data/not-audio.wav")
      return Promise.resolve(
        Sevyn._audioError("unsupported-format", "unsupported audio format"),
      );
    if (path === "/data/boom.wav")
      return Promise.resolve(
        Sevyn._audioError("decode-error", "not a decodable MP3 file"),
      );
    a.playing = true;
    a.paused = false;
    a.positionSec = 0;
    // A live stream URL: MP3, no duration (audiod reports 0).
    const isStream = /^https?:\/\//i.test(path);
    a.durationSec = isStream ? 0 : path.endsWith(".mp3") ? 200 : 21.5;
    a.track = {
      path,
      format: isStream || path.endsWith(".mp3") ? "mp3" : "wav",
      durationSec: a.durationSec,
    };
    return Promise.resolve(Sevyn._audioStatusLine());
  },
  audioPause() {
    const a = Sevyn._audio;
    a.calls.push("PAUSE");
    if (!a.playing)
      return Promise.resolve(Sevyn._audioError("idle", "nothing is playing"));
    a.paused = true;
    return Promise.resolve(Sevyn._audioStatusLine());
  },
  audioResume() {
    const a = Sevyn._audio;
    a.calls.push("RESUME");
    if (!a.playing)
      return Promise.resolve(Sevyn._audioError("idle", "nothing is playing"));
    a.paused = false;
    return Promise.resolve(Sevyn._audioStatusLine());
  },
  audioStop() {
    const a = Sevyn._audio;
    a.calls.push("STOP");
    a.playing = false;
    a.paused = false;
    a.positionSec = 0;
    a.track = null;
    return Promise.resolve(Sevyn._audioStatusLine());
  },
  audioSeek(seconds) {
    const a = Sevyn._audio;
    a.calls.push("SEEK " + seconds);
    if (!a.playing)
      return Promise.resolve(Sevyn._audioError("idle", "nothing is playing"));
    if (seconds > a.durationSec)
      return Promise.resolve(
        Sevyn._audioError(
          "out-of-range",
          "seek " + seconds + " is outside 0.." + a.durationSec,
        ),
      );
    a.positionSec = seconds;
    return Promise.resolve(Sevyn._audioStatusLine());
  },
  audioVolume(volume) {
    const a = Sevyn._audio;
    a.calls.push("VOLUME " + volume);
    a.volume = Math.max(0, Math.min(100, Math.round(volume)));
    return Promise.resolve(Sevyn._audioStatusLine());
  },
  audioMixerVolume(volume) {
    const a = Sevyn._audio;
    a.calls.push("MIXERVOLUME " + volume);
    a.mixerVolume = Math.max(0, Math.min(100, Math.round(volume)));
    return Promise.resolve(Sevyn._audioStatusLine());
  },
  audioStatus() {
    Sevyn._audio.calls.push("STATUS");
    return Promise.resolve(Sevyn._audioStatusLine());
  },
  audioScan(directory) {
    const a = Sevyn._audio;
    a.calls.push(directory === undefined ? "SCAN" : "SCAN " + directory);
    if (directory === "/data/no-such-dir")
      return Promise.resolve(
        Sevyn._audioError("not-found", "cannot list /data/no-such-dir"),
      );
    return Promise.resolve(
      JSON.stringify({
        ok: true,
        tracks: [
          {
            id: "/data/01-sunrise-acoustic.wav",
            title: "01-sunrise-acoustic",
            artist: "Unknown Artist",
            album: "Local Library",
            durationSec: 21.5,
            path: "/data/01-sunrise-acoustic.wav",
            format: "wav",
          },
          {
            id: "/data/song.mp3",
            title: "song",
            artist: "Unknown Artist",
            album: "Local Library",
            durationSec: 200,
            path: "/data/song.mp3",
            format: "mp3",
          },
        ],
      }),
    );
  },
  // RN video module (Sevyn.video*): a fake in-memory videod
  // behind the host's contract — each function resolves to ONE
  // JSON line (the daemon's reply, or a synthesized {ok:false}
  // line), never rejects. Daemon-faithful reply shapes: the short
  // OPEN reply, full status fields on PLAY/PAUSE/SEEK/SETMUTE/STATUS,
  // {id} on STOP, {ok:false, code, message} errors (videod spells
  // the human field "message"). One video slot, scripted 120 s
  // 640x360 h264; a path containing "hevc" is unsupported-codec,
  // a path containing "missing" is open-failed. Position only
  // moves on SEEK (deterministic — the real daemon's clock is
  // proven by v2/video/test-videod.mjs). _video.calls records
  // every command the adapter sent.
  _video: {
    id: null,
    state: "opened",
    currentTime: 0,
    duration: 120,
    muted: false,
    calls: [],
  },
  _videoReset() {
    Sevyn._video.id = null;
    Sevyn._video.state = "opened";
    Sevyn._video.currentTime = 0;
    Sevyn._video.duration = 120;
    Sevyn._video.muted = false;
    Sevyn._video.calls.length = 0;
  },
  _videoStatusLine() {
    const v = Sevyn._video;
    return JSON.stringify({
      ok: true,
      id: v.id,
      state: v.state,
      currentTime: v.currentTime,
      duration: v.duration,
      width: 640,
      height: 360,
      fps: v.state === "playing" ? 30 : 0,
      frames: 1 + Math.round(v.currentTime * 30),
      audioFrames: Math.round(v.currentTime * 100),
      hasAudio: true,
      muted: v.muted,
      codec: "h264",
      shm: "/sevyn-video-" + v.id,
    });
  },
  _videoError(code, message) {
    return JSON.stringify({ ok: false, code, message });
  },
  videoOpen(uri) {
    const v = Sevyn._video;
    v.calls.push("OPEN " + uri);
    if (uri.includes("missing"))
      return Promise.resolve(Sevyn._videoError("open-failed", "cannot open"));
    if (uri.includes("hevc"))
      return Promise.resolve(
        Sevyn._videoError(
          "unsupported-codec",
          "video codec is not supported in v1 (h264/vp8/vp9 only)",
        ),
      );
    v.id = 1;
    v.state = "opened";
    v.currentTime = 0;
    v.muted = false;
    return Promise.resolve(Sevyn._videoStatusLine());
  },
  videoPlay(id) {
    const v = Sevyn._video;
    v.calls.push("PLAY " + id);
    if (v.id !== id)
      return Promise.resolve(Sevyn._videoError("no-such-video", "no such video"));
    if (v.state === "ended") v.currentTime = 0;
    v.state = "playing";
    return Promise.resolve(Sevyn._videoStatusLine());
  },
  videoPause(id) {
    const v = Sevyn._video;
    v.calls.push("PAUSE " + id);
    if (v.id !== id)
      return Promise.resolve(Sevyn._videoError("no-such-video", "no such video"));
    v.state = "paused";
    return Promise.resolve(Sevyn._videoStatusLine());
  },
  videoSeek(id, seconds) {
    const v = Sevyn._video;
    v.calls.push("SEEK " + id + " " + seconds);
    if (v.id !== id)
      return Promise.resolve(Sevyn._videoError("no-such-video", "no such video"));
    if (seconds > v.duration)
      return Promise.resolve(Sevyn._videoError("bad-argument", "seek past end"));
    v.currentTime = seconds;
    if (v.state === "ended") v.state = "paused";
    return Promise.resolve(Sevyn._videoStatusLine());
  },
  videoSetMuted(id, muted) {
    const v = Sevyn._video;
    v.calls.push("SETMUTE " + id + " " + (muted ? "1" : "0"));
    if (v.id !== id)
      return Promise.resolve(Sevyn._videoError("no-such-video", "no such video"));
    v.muted = muted === true;
    return Promise.resolve(Sevyn._videoStatusLine());
  },
  videoStop(id) {
    const v = Sevyn._video;
    v.calls.push("STOP " + id);
    if (v.id !== id)
      return Promise.resolve(Sevyn._videoError("no-such-video", "no such video"));
    v.id = null;
    v.muted = false;
    return Promise.resolve(JSON.stringify({ ok: true, id }));
  },
  videoStatus(id) {
    const v = Sevyn._video;
    v.calls.push("STATUS " + id);
    if (v.id !== id)
      return Promise.resolve(Sevyn._videoError("no-such-video", "no such video"));
    return Promise.resolve(Sevyn._videoStatusLine());
  },
  launchApp(appId) {
    logs.push("LAUNCH " + appId);
    return true;
  },
  // Dock right-click menu (gap unit 12): the Show item focuses a
  // running app (appd FOCUS). Mirrors launchApp above.
  focusApp(appId) {
    logs.push("FOCUS " + appId);
    return true;
  },
  // Genesis shell follow-ups (pin 79f20e41): recording mocks
  // mirroring the bridge contracts.
  _menuAppearance: null,
  setMenuAppearance(mode, accent) {
    if ((mode !== "light" && mode !== "dark") || !/^#[0-9A-Fa-f]{6}$/.test(accent || ""))
      return false;
    this._menuAppearance = { mode, accent };
    return true;
  },
  _placementPolicy: null,
  setPlacementPolicy(policy) {
    if (policy !== "cascade" && policy !== "center") return false;
    this._placementPolicy = policy;
    return true;
  },
  _contextMenu: null,
  registerContextMenu(items) {
    this._contextMenu = items;
    return true;
  },
  onContextMenuRequested(fn) {
    this._handlers.contextMenuRequested = fn;
  },
  _backdropBlur: {},
  setBackdropBlur(id, x, y, w, h, radius, output) {
    if (!id || !(w > 0) || !(h > 0)) return false;
    this._backdropBlur[id] = { x, y, w, h, radius, output: output || "" };
    return true;
  },
  clearBackdropBlur(id) {
    delete this._backdropBlur[id];
    return true;
  },
  _displayPrimary: null,
  setDisplayPrimary(output) {
    const known = this._displayStatus.outputs.some((o) => o.name === output);
    if (!known) return false;
    this._displayPrimary = output;
    for (const o of this._displayStatus.outputs) o.primary = o.name === output;
    return true;
  },
  subscribeLockState() {
    const fn = this._handlers.lockStateChanged;
    if (fn) fn({ locked: !!this._locked, reason: "snapshot" });
    return !!this._locked;
  },
  onLockStateChanged(fn) {
    this._handlers.lockStateChanged = fn;
  },
  _tiling: false,
  setTilingMode(enabled, index) {
    this._tiling = !!enabled;
    return JSON.stringify({
      v: 1,
      ok: true,
      op: "tiling-mode",
      tiling: this._tiling,
      current: typeof index === "number" ? index : 0,
      windows: [],
    });
  },
  getTilingState(index) {
    return JSON.stringify({
      v: 1,
      ok: true,
      op: "tiling-state",
      tiling: this._tiling,
      current: typeof index === "number" ? index : 0,
      windows: [],
    });
  },
  _serverDrags: [],
  _serverDragOk: true,
  startServerDrag(items, actions) {
    if (!this._serverDragOk) return false;
    this._serverDrags.push({ items, actions });
    return true;
  },
  onServerDragEvent(fn) {
    this._handlers.serverDragEvent = fn;
  },
  _globalShortcuts: [],
  bindGlobalShortcuts(shortcuts) {
    const session = "runtime:424242";
    this._globalShortcuts = this._globalShortcuts.filter((s) => s.session !== session);
    const results = shortcuts.map((s) => {
      const reserved = s.trigger === "LOGO+l";
      const entry = {
        session,
        id: s.id,
        description: s.description || "",
        trigger: reserved ? "" : s.trigger,
        bound: !reserved,
        ...(reserved ? { error: "reserved by system shortcut lock" } : {}),
      };
      this._globalShortcuts.push(entry);
      return entry;
    });
    return JSON.stringify({
      v: 1,
      ok: true,
      op: "global-shortcuts-bind",
      shortcuts: results,
    });
  },
  listGlobalShortcuts() {
    return JSON.stringify({
      v: 1,
      ok: true,
      op: "global-shortcuts-list",
      shortcuts: this._globalShortcuts,
    });
  },
  unbindGlobalShortcuts(id) {
    const session = "runtime:424242";
    this._globalShortcuts = this._globalShortcuts.filter(
      (s) => !(s.session === session && (!id || s.id === id)),
    );
    return JSON.stringify({
      v: 1,
      ok: true,
      op: "global-shortcuts-unbind",
      shortcuts: this._globalShortcuts,
    });
  },
  revokeGlobalShortcut(session, id) {
    this._globalShortcuts = this._globalShortcuts.filter(
      (s) => !(s.session === session && s.id === id),
    );
    return JSON.stringify({
      v: 1,
      ok: true,
      op: "global-shortcuts-unbind",
      shortcuts: this._globalShortcuts,
    });
  },
  onGlobalShortcut(fn) {
    this._handlers.globalShortcut = fn;
  },
  log(msg) {
    logs.push(String(msg));
  },
  // Test helpers.
  _nodes: nodes,
  _handlers: handlers,
  _presents: presents,
  _logs: logs,
  _reset() {
    Sevyn._status = { battery: "87", wifi: "on", volume: "43" };
    Sevyn._setStatusCalls.length = 0;
    Sevyn._setOverlayVisibleCalls.length = 0;
    Sevyn._overlayVisible = false;
    Sevyn._setOverlayFullscreenCalls.length = 0;
    Sevyn._overlayFullscreen = false;
    Sevyn._textInputActiveCalls.length = 0;
    Sevyn._setWindowAlwaysOnTopCalls.length = 0;
    Sevyn._windowAlwaysOnTop = false;
    Sevyn._setWindowSizeCalls.length = 0;
    Sevyn._windowWidth = 800;
    Sevyn._windowHeight = 500;
    Sevyn._execHandler = null;
    Sevyn._verifyCalls.length = 0;
    Sevyn._verifyHandler = null;
    Sevyn._unlockCalls = 0;
    Sevyn._clipboard = "";
    Sevyn._audioReset();
    Sevyn._videoReset();
    Sevyn.openFile = "";
    nodes.clear();
    // NOTE: nextId is deliberately NOT reset. Yoga node IDs must be
    // unique for the life of the process (real Yoga never reuses
    // one): a previous load's instances can outlive _reset — the
    // Terminal's auto-scroll setTimeout fires after unmount and
    // calls scrollTo on its stale ScrollView, which re-presents the
    // new tree. If IDs were reused, that stale View could share a
    // yogaId with a new #text (which installs a measure function),
    // and syncYogaChildren would throw "Nodes with measure
    // functions cannot have children" on the View. Monotonic IDs
    // make that collision impossible.
    presents.length = 0;
    logs.length = 0;
    handlers.pointer = null;
    handlers.key = null;
    handlers.status = null;
    handlers.appEvent = null;
    handlers.scroll = null;
    handlers.dragDrop = null;
    Sevyn._startFileDragCalls.length = 0;
    Sevyn._startFileDragLabels.length = 0;
    Sevyn._startTextDragCalls.length = 0;
  },
};

module.exports = Sevyn;
