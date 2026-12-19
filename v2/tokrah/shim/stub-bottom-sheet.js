// SevynOS — @gorhom/bottom-sheet, SevynOS-side implementation (v3).
// Byte-identical copy in v2/app-build/stubs/ (parity test enforces).
//
// The real package needs Reanimated + gesture-handler, neither of
// which is ported yet (W7, unscoped until the done-line proof), so
// SevynOS ships this stub in Tokrah bundles (metro.config.js maps
// @gorhom/bottom-sheet here). v1 rendered children in-flow when
// index >= 0 and null otherwise, with no ref handle — Tokrah opens
// every sheet imperatively (ref.expand() / ref.snapToIndex(i)) on a
// <BottomSheet index={-1}> that never changes, so the open call was
// a silent no-op and sheets never appeared (diag
// ~/workspace/sevynos-tokrah-bottom-sheet-diag/DIAGNOSIS.md).
//
// v2 honors the way Tokrah actually uses the sheet:
// - BottomSheet is a forwardRef component with a real imperative
//   handle (expand / snapToIndex / close / collapse / forceClose /
//   present / dismiss). Visibility is driven by the imperative calls,
//   not by the index prop, which Tokrah holds constant at -1. A
//   caller that DOES drive index as state (EventMap mounts with
//   index={1}) is honored when the prop actually changes.
// - When open it renders a bottom-anchored overlay: a full-screen
//   absolute container (pointerEvents box-none, so touches above the
//   sheet pass through at peek), a backdrop while the live index is
//   in the backdrop's [appearsOnIndex, disappearsOnIndex) window,
//   and the sheet itself at the resolved snap height (percentages of
//   the window height, or pixel numbers), capped by topInset.
// - onChange fires with the new index on every index change;
//   onClose fires once when the sheet finishes closing (index -1
//   from >= 0). BottomSheetModal starts dismissed; present() opens
//   at the first snap point, dismiss() closes, onDismiss fires.
// - useBottomSheet() returns the nearest sheet's live handle (the
//   reply handlers call snapToIndex(1) through it); outside a sheet
//   it is a no-op handle. useBottomSheetInternal() returns .get()
//   objects so the comment sheets' footer math (evaluated
//   synchronously by the Reanimated stub's useDerivedValue) does not
//   throw: handleHeight is INITIAL_LAYOUT_VALUE, so the footer stays
//   put (no keyboard interplay in v1).
// - BottomSheetFlatList / BottomSheetScrollView pass their props
//   through to the host ScrollView (refreshControl, keyboard
//   handling, contentContainerStyle) and flex to fill the sheet, so
//   the in-flow BottomSheetFooter (composer) lands at the bottom.
//
// v3: spring-animated snap transitions (host frame loop, height
// applied via setNativeProps when the host ref supports it), handle
// pan drag with velocity snap + enablePanDownToClose, live
// animatedPosition/animatedIndex shared values, dynamic sizing from
// measured content, backdrop receives animatedIndex/Position.
// Honest limits (warn once): keyboardBehavior lift (no host keyboard
// height signal), content panning (handle pan only).
//
// Fabric: render the vendored components, not raw host strings — the
// Fabric view-config registry only knows RCTView/RCTText/... (registered
// by the vendored NativeComponents), so createElement("View") throws
// "View config getter callback for component `View` must be a
// function". Bare "react-native" resolves per-mode (vendored 0.88.1 in
// Fabric, the shim in reconciler mode), so this stays correct in both.
const React = require("react");

const { View, ScrollView, TextInput, Pressable, Dimensions } = require("react-native");

const ABSOLUTE_FILL = {
  position: "absolute",
  left: 0,
  right: 0,
  top: 0,
  bottom: 0,
};

const INITIAL_LAYOUT_VALUE = { x: 0, y: 0, width: 0, height: 0 };
const KEYBOARD_STATUS = { SHOWN: "shown", HIDDEN: "hidden" };
const warnedSheet = new Set();
function warnOnceSheet(key, message) {
  if (warnedSheet.has(key)) return;
  warnedSheet.add(key);
  if (typeof console !== "undefined" && console.warn)
    console.warn("[sevyn bottom-sheet] " + message);
}
function makeShared(initial) {
  return {
    _value: initial,
    get value() {
      return this._value;
    },
    set value(v) {
      this._value = v;
    },
    get() {
      return this._value;
    },
    set(v) {
      this._value = v;
    },
  };
}

// The handle bar at the top of the sheet. Callers pass
// handleIndicatorStyle (width/height/color); these are the fallback
// dimensions when they do not.
const DEFAULT_HANDLE_INDICATOR = { width: 38, height: 4, borderRadius: 2 };
const HANDLE_WRAP = { alignItems: "center", paddingTop: 8, paddingBottom: 4 };

// Snap points are percentages of the window height ("92%") or pixel
// numbers (410). Anything else resolves to 0.
function resolveSnapPoint(point, windowHeight) {
  if (typeof point === "number" && !Number.isNaN(point)) return point;
  if (typeof point === "string") {
    const trimmed = point.trim();
    if (trimmed.endsWith("%")) {
      const n = parseFloat(trimmed.slice(0, -1));
      if (!Number.isNaN(n)) return (n / 100) * windowHeight;
    }
    const n = parseFloat(trimmed);
    if (!Number.isNaN(n)) return n;
  }
  return 0;
}

function windowHeight() {
  try {
    const d = Dimensions && Dimensions.get("window");
    if (d && typeof d.height === "number" && d.height > 0) return d.height;
  } catch (e) {
    // Fall through to the fallback below.
  }
  return 900;
}

// The nearest BottomSheet's live handle, index, and animated-state
// stand-ins, for useBottomSheet / useBottomSheetInternal /
// BottomSheetBackdrop (all rendered inside the sheet tree).
const BottomSheetContext = React.createContext(null);

const noop = () => {};
const NOOP_HANDLE = {
  close: noop,
  expand: noop,
  collapse: noop,
  snapToIndex: noop,
  snapToPosition: noop,
  forceClose: noop,
  present: noop,
  dismiss: noop,
};

// The comment sheets' footer math (useDerivedValue, evaluated
// synchronously by the Reanimated stub) calls .get() on all three
// and early-returns 0 when handleHeight is INITIAL_LAYOUT_VALUE —
// so the footer stays put. Keyboard state is always hidden (no
// keyboard interplay in v1).
const NOOP_INTERNAL = {
  animatedKeyboardState: {
    get: () => ({ status: KEYBOARD_STATUS.HIDDEN, heightWithinContainer: 0 }),
  },
  animatedLayoutState: {
    get: () => ({
      containerHeight: 0,
      footerHeight: 0,
      handleHeight: INITIAL_LAYOUT_VALUE,
    }),
  },
  animatedPosition: { get: () => 0 },
};

function useBottomSheet() {
  const ctx = React.useContext(BottomSheetContext);
  return ctx ? ctx.handle : NOOP_HANDLE;
}

function useBottomSheetInternal() {
  const ctx = React.useContext(BottomSheetContext);
  return ctx ? ctx.internal : NOOP_INTERNAL;
}

const BottomSheet = React.forwardRef(function BottomSheet(props, ref) {
  const snapPoints = (props && props.snapPoints) || [];
  const snapPointsRef = React.useRef(snapPoints);
  snapPointsRef.current = snapPoints;
  const propsRef = React.useRef(props);
  propsRef.current = props;
  if (props && props.keyboardBehavior && props.keyboardBehavior !== "interactive")
    warnOnceSheet(
      "keyboard",
      "keyboardBehavior lift unsupported: no host keyboard height signal",
    );
  if (props && props.enableContentPanningGesture)
    warnOnceSheet("content-pan", "content panning unsupported; handle pan only");

  const initialIndex = props && typeof props.index === "number" ? props.index : -1;
  const [index, setIndex] = React.useState(initialIndex);
  const [mounted, setMounted] = React.useState(initialIndex >= 0);
  const [, setTick] = React.useState(0);
  const prevIndexRef = React.useRef(initialIndex);
  const prevPropIndexRef = React.useRef(initialIndex);
  const onChangeRef = React.useRef(props && props.onChange);
  onChangeRef.current = props && props.onChange;
  const onCloseRef = React.useRef(props && props.onClose);
  onCloseRef.current = props && props.onClose;

  const stateRef = React.useRef(null);
  if (stateRef.current === null) {
    stateRef.current = {
      height: 0,
      velocity: 0,
      cancel: null,
      sheetNode: null,
      contentHeight: 0,
      handleHeight: 0,
      animatedPosition: makeShared(windowHeight()),
      animatedIndex: makeShared(initialIndex),
      pan: null,
      closing: false,
    };
  }
  const st = stateRef.current;

  const clampIndex = (i) => {
    const pts = snapPointsRef.current;
    if (typeof i !== "number" || Number.isNaN(i)) return -1;
    if (i < 0) return -1;
    if (!pts || pts.length === 0)
      return propsRef.current && propsRef.current.enableDynamicSizing ? 0 : -1;
    return Math.min(i, pts.length - 1);
  };
  const targetHeight = (i) => {
    if (i < 0) return 0;
    const wh = windowHeight();
    const topInset = (propsRef.current && propsRef.current.topInset) || 0;
    let h;
    if (
      propsRef.current &&
      propsRef.current.enableDynamicSizing &&
      st.contentHeight > 0 &&
      (!snapPointsRef.current || snapPointsRef.current.length === 0)
    )
      h = st.contentHeight + st.handleHeight;
    else h = resolveSnapPoint(snapPointsRef.current[i], wh);
    return Math.max(0, Math.min(h, wh - topInset));
  };
  const publishAnimated = () => {
    const wh = windowHeight();
    st.animatedPosition.value = wh - st.height;
    const pts = snapPointsRef.current || [];
    let frac = -1;
    if (pts.length) {
      const heights = pts.map((pt) => resolveSnapPoint(pt, wh));
      if (st.height <= heights[0])
        frac = heights[0] > 0 ? st.height / heights[0] - 1 + 1 : 0;
      else {
        frac = heights.length - 1;
        for (let k = 0; k < heights.length - 1; k++) {
          if (st.height >= heights[k] && st.height <= heights[k + 1]) {
            const span = heights[k + 1] - heights[k] || 1;
            frac = k + (st.height - heights[k]) / span;
            break;
          }
        }
      }
      if (st.height <= 0) frac = -1;
    }
    st.animatedIndex.value = frac;
    const ap = propsRef.current && propsRef.current.animatedPosition;
    if (ap && typeof ap === "object") ap.value = st.animatedPosition.value;
    const ai = propsRef.current && propsRef.current.animatedIndex;
    if (ai && typeof ai === "object") ai.value = frac;
  };
  const applyHeight = () => {
    publishAnimated();
    const node = st.sheetNode;
    if (node && typeof node.setNativeProps === "function") {
      try {
        node.setNativeProps({ style: { height: st.height } });
        return;
      } catch (_e) {}
    }
    setTick((n) => n + 1);
  };
  const animateTo = (target, done) => {
    if (st.cancel) st.cancel();
    let cancelled = false;
    st.cancel = () => {
      cancelled = true;
    };
    let last = Date.now();
    const step = () => {
      if (cancelled) return;
      const t = Date.now();
      const dt = Math.min(0.064, Math.max(0.001, (t - last) / 1000));
      last = t;
      // Spring: stiffness/damping tuned like gorhom's default.
      const stiffness = 300;
      const damping = 30;
      let remaining = dt;
      const h = 1 / 240;
      while (remaining > 0) {
        const stepH = Math.min(h, remaining);
        const force = -stiffness * (st.height - target) - damping * st.velocity;
        st.velocity += force * stepH;
        st.height += st.velocity * stepH;
        remaining -= stepH;
      }
      if (Math.abs(st.velocity) < 5 && Math.abs(st.height - target) < 0.5) {
        st.height = target;
        st.velocity = 0;
        applyHeight();
        st.cancel = null;
        if (done) done();
        return;
      }
      applyHeight();
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(step);
      else setTimeout(step, 16);
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(step);
    else setTimeout(step, 16);
  };

  const goToIndex = React.useCallback((raw) => {
    const i = clampIndex(raw);
    setIndex(i);
    if (i >= 0) {
      st.closing = false;
      setMounted(true);
      // Next tick so the sheet mounts before height applies natively.
      setTimeout(() => animateTo(targetHeight(i)), 0);
    } else {
      st.closing = true;
      animateTo(0, () => {
        if (!st.closing) return;
        setMounted(false);
        if (typeof onCloseRef.current === "function") onCloseRef.current();
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const close = React.useCallback(() => goToIndex(-1), [goToIndex]);
  const snapToIndex = React.useCallback((i) => goToIndex(i), [goToIndex]);
  const expand = React.useCallback(() => {
    const pts = snapPointsRef.current;
    goToIndex(pts && pts.length > 0 ? pts.length - 1 : 0);
  }, [goToIndex]);
  const collapse = React.useCallback(() => snapToIndex(0), [snapToIndex]);
  const present = React.useCallback(() => snapToIndex(0), [snapToIndex]);
  const dismiss = close;
  const forceClose = React.useCallback(() => {
    if (st.cancel) st.cancel();
    st.height = 0;
    st.velocity = 0;
    setIndex(-1);
    setMounted(false);
    publishAnimated();
    if (typeof onCloseRef.current === "function") onCloseRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const snapToPosition = React.useCallback(
    (y) => {
      const pts = snapPointsRef.current;
      if (!pts || pts.length === 0 || typeof y !== "number") return;
      const target = windowHeight() - y;
      let best = 0;
      let bestDelta = Infinity;
      for (let i = 0; i < pts.length; i++) {
        const delta = Math.abs(resolveSnapPoint(pts[i], windowHeight()) - target);
        if (delta < bestDelta) {
          bestDelta = delta;
          best = i;
        }
      }
      snapToIndex(best);
    },
    [snapToIndex],
  );

  const handle = React.useMemo(
    () => ({
      close,
      expand,
      collapse,
      snapToIndex,
      snapToPosition,
      forceClose,
      present,
      dismiss,
    }),
    [close, expand, collapse, snapToIndex, snapToPosition, present, dismiss],
  );
  React.useImperativeHandle(ref, () => handle, [handle]);

  React.useEffect(() => {
    const propIndex = props && typeof props.index === "number" ? props.index : -1;
    if (propIndex !== prevPropIndexRef.current) {
      prevPropIndexRef.current = propIndex;
      goToIndex(propIndex);
    }
  });

  // onChange on target-index change; onClose fires from the close
  // animation completion (above), once. Never on mount.
  React.useEffect(() => {
    const prev = prevIndexRef.current;
    if (prev === index) return;
    prevIndexRef.current = index;
    if (typeof onChangeRef.current === "function") onChangeRef.current(index);
  }, [index]);

  // Initial open (index>=0 at mount): set height without animation
  // on first render, then publish animated values.
  if (mounted && index >= 0 && st.height === 0 && !st.cancel && !st.pan)
    st.height = targetHeight(index);

  if (!mounted && index < 0) return null;

  const height = st.height;
  const internal = {
    animatedKeyboardState: {
      get: () => ({ status: KEYBOARD_STATUS.HIDDEN, heightWithinContainer: 0 }),
    },
    animatedLayoutState: {
      get: () => ({
        containerHeight: windowHeight(),
        footerHeight: 0,
        handleHeight:
          st.handleHeight > 0
            ? { x: 0, y: 0, width: 0, height: st.handleHeight }
            : INITIAL_LAYOUT_VALUE,
      }),
    },
    animatedPosition: st.animatedPosition,
    animatedIndex: st.animatedIndex,
  };

  const backdropElement =
    props && typeof props.backdropComponent === "function"
      ? props.backdropComponent({
          animatedIndex: st.animatedIndex,
          animatedPosition: st.animatedPosition,
        })
      : null;

  const panHandlers = {
    onStartShouldSetResponder: () => true,
    onMoveShouldSetResponder: () => true,
    onResponderGrant: (event) => {
      if (st.cancel) st.cancel();
      const e = (event && event.nativeEvent) || {};
      st.pan = {
        startY: e.pageY ?? e.locationY ?? 0,
        startHeight: st.height,
        lastY: e.pageY ?? e.locationY ?? 0,
        lastT: Date.now(),
        velocityY: 0,
      };
      st.velocity = 0;
    },
    onResponderMove: (event) => {
      if (!st.pan) return;
      const e = (event && event.nativeEvent) || {};
      const y = e.pageY ?? e.locationY ?? st.pan.lastY;
      const t = Date.now();
      if (t > st.pan.lastT)
        st.pan.velocityY = ((y - st.pan.lastY) / (t - st.pan.lastT)) * 1000;
      st.pan.lastY = y;
      st.pan.lastT = t;
      const maxH = windowHeight() - ((props && props.topInset) || 0);
      st.height = Math.max(0, Math.min(maxH, st.pan.startHeight - (y - st.pan.startY)));
      applyHeight();
    },
    onResponderRelease: () => {
      if (!st.pan) return;
      const vy = st.pan.velocityY; // + = dragging down
      st.pan = null;
      st.velocity = -vy;
      const pts = snapPointsRef.current || [];
      const heights = pts.map((pt) => resolveSnapPoint(pt, windowHeight()));
      const smallest = heights.length ? Math.min(...heights) : 0;
      if (
        propsRef.current &&
        propsRef.current.enablePanDownToClose &&
        (vy > 800 || st.height < smallest * 0.5)
      ) {
        goToIndex(-1);
        return;
      }
      // Project with velocity, snap to nearest point.
      const projected = st.height - vy * 0.12;
      let best = 0;
      let bestDelta = Infinity;
      heights.forEach((hh, i) => {
        const d = Math.abs(hh - projected);
        if (d < bestDelta) {
          bestDelta = d;
          best = i;
        }
      });
      goToIndex(best);
    },
    onResponderTerminate: () => {
      st.pan = null;
      goToIndex(index >= 0 ? index : 0);
    },
  };

  return React.createElement(
    BottomSheetContext.Provider,
    { value: { handle, index, internal } },
    React.createElement(
      View,
      {
        style: [
          props && props.containerStyle,
          props && props.style,
          ABSOLUTE_FILL,
          { flexDirection: "column", justifyContent: "flex-end" },
        ],
        pointerEvents: "box-none",
      },
      backdropElement,
      React.createElement(
        View,
        {
          ref: (node) => {
            st.sheetNode = node;
          },
          style: [
            props && props.backgroundStyle,
            { height, width: "100%", overflow: "hidden" },
          ],
        },
        React.createElement(
          View,
          Object.assign(
            {
              style: [HANDLE_WRAP, props && props.handleStyle],
              onLayout: (event) => {
                const l = event && event.nativeEvent && event.nativeEvent.layout;
                if (l) st.handleHeight = l.height;
              },
            },
            panHandlers,
          ),
          React.createElement(View, {
            style: [DEFAULT_HANDLE_INDICATOR, props && props.handleIndicatorStyle],
          }),
        ),
        React.createElement(
          View,
          {
            style: { flex: 1 },
            onLayout: (event) => {
              const l = event && event.nativeEvent && event.nativeEvent.layout;
              if (l && l.height > 0) {
                const changed = Math.abs(l.height - st.contentHeight) > 1;
                st.contentHeight = l.height;
                if (
                  changed &&
                  propsRef.current &&
                  propsRef.current.enableDynamicSizing &&
                  index >= 0 &&
                  (!snapPointsRef.current || snapPointsRef.current.length === 0)
                )
                  animateTo(targetHeight(index));
              }
            },
          },
          props && props.children,
        ),
      ),
    ),
  );
});

// Gorhom's modal: no index prop, starts dismissed. present() opens
// at the first snap point, dismiss() closes. Delegates to
// BottomSheet so the modal gets the same overlay, backdrop, and
// handle; onDismiss is the modal's close callback.
const BottomSheetModal = React.forwardRef(function BottomSheetModal(props, ref) {
  return React.createElement(
    BottomSheet,
    Object.assign({}, props, {
      ref,
      index: props && props.index != null ? props.index : -1,
      onClose: (props && props.onDismiss) || (props && props.onClose),
    }),
    props && props.children,
  );
});

// The modal provider just renders children (no modal layer on the host).
function BottomSheetProvider(props) {
  return React.createElement(React.Fragment, null, props && props.children);
}

function BottomSheetView(props) {
  return React.createElement(
    View,
    { style: props && props.style },
    props && props.children,
  );
}

function BottomSheetScrollView(props) {
  const next = Object.assign({}, props, {
    style: [props && props.style, { flex: 1 }],
  });
  return React.createElement(ScrollView, next, props && props.children);
}

function BottomSheetFlatList(props) {
  const data = (props && props.data) || [];
  const renderItem = props && props.renderItem;
  const items = renderItem
    ? data.map((item, index) =>
        React.createElement(React.Fragment, { key: index }, renderItem({ item, index })),
      )
    : null;
  const body =
    data.length === 0 && props && props.ListEmptyComponent
      ? props.ListEmptyComponent
      : items;
  return React.createElement(
    ScrollView,
    {
      style: [props && props.style, { flex: 1 }],
      contentContainerStyle: props && props.contentContainerStyle,
      showsVerticalScrollIndicator: props && props.showsVerticalScrollIndicator,
      keyboardShouldPersistTaps: props && props.keyboardShouldPersistTaps,
      keyboardDismissMode: props && props.keyboardDismissMode,
      refreshControl: props && props.refreshControl,
    },
    props && props.ListHeaderComponent,
    body,
    props && props.ListFooterComponent,
  );
}

function BottomSheetTextInput(props) {
  return React.createElement(TextInput, props);
}

// Rendered by the sheet's backdropComponent (Tokrah passes
// appearsOnIndex / disappearsOnIndex / opacity / pressBehavior).
// Visible only while the live index is in the window: the hub shows
// it at any open index (appears 0, disappears -1), the comment
// sheets only at expanded (appears 1, disappears 0). A tap follows
// pressBehavior ("close" by default).
function BottomSheetBackdrop(props) {
  const ctx = React.useContext(BottomSheetContext);
  const index = ctx ? ctx.index : -1;
  const appearsOnIndex = props && props.appearsOnIndex != null ? props.appearsOnIndex : 0;
  const disappearsOnIndex =
    props && props.disappearsOnIndex != null ? props.disappearsOnIndex : -1;
  const visible = index >= appearsOnIndex && index > disappearsOnIndex;
  if (!visible) return null;
  const opacity = props && props.opacity != null ? props.opacity : 0.5;
  const pressBehavior = (props && props.pressBehavior) || "close";
  const onPress = () => {
    if (!ctx) return;
    if (pressBehavior === "close") ctx.handle.close();
    else if (pressBehavior === "collapse") ctx.handle.collapse();
  };
  return React.createElement(Pressable, {
    style: [ABSOLUTE_FILL, { backgroundColor: "#000000", opacity }],
    onPress,
  });
}

// The footer renders in-flow at the bottom of the sheet content
// (the list flexes above it). animatedFooterPosition is accepted
// but ignored: with no keyboard interplay in v1 the footer stays
// put, matching the early return in the comment sheets' footer math.
function BottomSheetFooter(props) {
  return React.createElement(
    View,
    { style: props && props.style },
    props && props.children,
  );
}

module.exports = {
  default: BottomSheet,
  BottomSheet,
  BottomSheetModal,
  BottomSheetModalProvider: BottomSheetProvider,
  BottomSheetView,
  BottomSheetScrollView,
  BottomSheetFlatList,
  BottomSheetTextInput,
  BottomSheetBackdrop,
  BottomSheetFooter,
  INITIAL_LAYOUT_VALUE,
  KEYBOARD_STATUS,
  useBottomSheet,
  useBottomSheetInternal,
};

// Mark as an ES module (the real package is ESM with a default
// export): without this, Babel wraps the stub as { default: exports }
// and `X.default` resolves to the exports object, not the default.
Object.defineProperty(module.exports, "__esModule", { value: true });
