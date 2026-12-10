// SevynOS — @gorhom/bottom-sheet stub (dedicated, v2).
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
// v2 limitations (no Reanimated / gesture-handler, so no animation):
// - No animated transitions: index changes apply instantly.
// - No pan-down-to-close or content-panning gestures
//   (enablePanDownToClose is accepted but inert); dismiss via the
//   backdrop tap (pressBehavior="close") or close()/dismiss().
// - No keyboard interplay (keyboardBehavior is accepted but inert):
//   the composer does not lift with the keyboard.
// - The sheet's animatedPosition prop is accepted but ignored, so
//   callers that derive layout from it (the reel/story shrink) do
//   not track the sheet; onSheetIndexChange still reports the index,
//   so the expanded/peek state is visible to callers.
// - enableDynamicSizing is accepted but inert (snap heights rule).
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

  const initialIndex =
    props && typeof props.index === "number" ? props.index : -1;
  const [index, setIndex] = React.useState(initialIndex);
  const prevIndexRef = React.useRef(initialIndex);
  const prevPropIndexRef = React.useRef(initialIndex);
  const onChangeRef = React.useRef(props && props.onChange);
  onChangeRef.current = props && props.onChange;
  const onCloseRef = React.useRef(props && props.onClose);
  onCloseRef.current = props && props.onClose;

  const clampIndex = (i) => {
    const pts = snapPointsRef.current;
    if (typeof i !== "number" || Number.isNaN(i)) return -1;
    if (i < 0) return -1;
    if (!pts || pts.length === 0) return -1;
    return Math.min(i, pts.length - 1);
  };

  const close = React.useCallback(() => {
    setIndex((cur) => (cur === -1 ? cur : -1));
  }, []);
  const snapToIndex = React.useCallback((i) => {
    setIndex(() => clampIndex(i));
  }, []);
  const expand = React.useCallback(() => {
    setIndex(() => {
      const pts = snapPointsRef.current;
      return pts && pts.length > 0 ? pts.length - 1 : -1;
    });
  }, []);
  const collapse = React.useCallback(() => snapToIndex(0), [snapToIndex]);
  // BottomSheetModal: present() opens at the first snap point.
  const present = React.useCallback(() => snapToIndex(0), [snapToIndex]);
  const dismiss = close;
  const forceClose = close;
  const snapToPosition = React.useCallback(
    (y) => {
      // y is the sheet top's distance from the container top: pick
      // the snap point whose height is closest to windowHeight - y.
      // Tokrah does not call this; best effort only.
      const pts = snapPointsRef.current;
      if (!pts || pts.length === 0 || typeof y !== "number") return;
      const target = windowHeight() - y;
      let best = 0;
      let bestDelta = Infinity;
      for (let i = 0; i < pts.length; i++) {
        const delta = Math.abs(
          resolveSnapPoint(pts[i], windowHeight()) - target,
        );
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

  // A caller that drives `index` as state (EventMap mounts with
  // index={1}) is honored when the prop actually changes.
  // Imperative calls only touch state, so the constant index={-1}
  // Tokrah passes never clobbers an imperative open.
  React.useEffect(() => {
    const propIndex =
      props && typeof props.index === "number" ? props.index : -1;
    if (propIndex !== prevPropIndexRef.current) {
      prevPropIndexRef.current = propIndex;
      setIndex(clampIndex(propIndex));
    }
  });

  // Fire onChange on every index change and onClose once when the
  // sheet finishes closing. Never fires on mount.
  React.useEffect(() => {
    const prev = prevIndexRef.current;
    if (prev === index) return;
    prevIndexRef.current = index;
    if (typeof onChangeRef.current === "function") {
      onChangeRef.current(index);
    }
    if (
      prev >= 0 &&
      index === -1 &&
      typeof onCloseRef.current === "function"
    ) {
      onCloseRef.current();
    }
  }, [index]);

  if (index < 0) {
    // Closed: nothing mounted, exactly as the v1 stub rendered for
    // index < 0. The ref handle above is still attached, so
    // expand() / snapToIndex() from a closed sheet work.
    return null;
  }

  const height = Math.max(
    0,
    Math.min(
      resolveSnapPoint(snapPoints[index], windowHeight()),
      windowHeight() - ((props && props.topInset) || 0),
    ),
  );

  const backdropElement =
    props && typeof props.backdropComponent === "function"
      ? props.backdropComponent({})
      : null;

  return React.createElement(
    BottomSheetContext.Provider,
    { value: { handle, index, internal: NOOP_INTERNAL } },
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
          style: [
            props && props.backgroundStyle,
            { height, width: "100%", overflow: "hidden" },
          ],
        },
        React.createElement(
          View,
          { style: [HANDLE_WRAP, props && props.handleStyle] },
          React.createElement(View, {
            style: [
              DEFAULT_HANDLE_INDICATOR,
              props && props.handleIndicatorStyle,
            ],
          }),
        ),
        props && props.children,
      ),
    ),
  );
});

// Gorhom's modal: no index prop, starts dismissed. present() opens
// at the first snap point, dismiss() closes. Delegates to
// BottomSheet so the modal gets the same overlay, backdrop, and
// handle; onDismiss is the modal's close callback.
const BottomSheetModal = React.forwardRef(function BottomSheetModal(
  props,
  ref,
) {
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
        React.createElement(
          React.Fragment,
          { key: index },
          renderItem({ item, index }),
        ),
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
      showsVerticalScrollIndicator:
        props && props.showsVerticalScrollIndicator,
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
  const appearsOnIndex =
    props && props.appearsOnIndex != null ? props.appearsOnIndex : 0;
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
