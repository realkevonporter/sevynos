// SevynOS — react-native-screens, SevynOS-side (real-not-shims
// nav slice). Byte-identical in v2/tokrah/shim and
// v2/app-build/stubs. There is no native screen stack on SevynOS;
// what is real here: stack layout/visibility, modal backdrop,
// sheet detents (index state + grabber drag + change event),
// freeze-on-blur (hidden screens stop re-rendering), lifecycle +
// transitionEnd events, fullWindowOverlay. What is honestly not:
// native transitions/gestures and native headers — screensEnabled()
// stays false so navigators keep their JS header, and
// enableScreens(true) warns instead of pretending.
// The generic stub rendered every screen as a Fragment, so the
// native-stack's presentation props (absoluteFill, activityState,
// stackPresentation, sheetAllowedDetents) were dropped and every
// route's flex:1 content root laid out as an in-flow flex sibling:
// two screens split the window 450/450, three stacked in strips
// (Tokrah Kickbacks panel + Create composer on the GF65, build18).
// This stub gives the stack real layout: ScreenStack is a flex:1
// container, each ScreenStackItem is an absolute full-screen overlay,
// and only the focused screen (aria-hidden === false) is visible —
// the ones below are display:none. Modal presentations keep the
// screen below visible beneath a dimmed backdrop, as on a real
// device. Sheet detents: sheetAllowedDetents +
// sheetInitialDetentIndex, grabber drag snaps between detents and
// fires onSheetDetentChanged. screensEnabled() stays false
// (MaybeScreen keeps its plain-View fallback + JS header).
// Fabric: render the vendored component, not a raw host string — the
// Fabric view-config registry only knows RCTView/RCTText/... so
// createElement("View") throws "View config getter callback for
// component `View` must be a function". Bare "react-native" resolves
// per-mode (vendored 0.88.1 in Fabric, the shim in reconciler mode),
// so this stays correct in both.
const React = require("react");

const { View } = require("react-native");

const ABSOLUTE_FILL = {
  position: "absolute",
  left: 0,
  right: 0,
  top: 0,
  bottom: 0,
};

// Presentations that overlay the previous screen instead of
// replacing it. 'push' (cards) and anything else hide the screens
// below; these keep the screen directly below visible.
const MODAL_PRESENTATIONS = [
  "modal",
  "formSheet",
  "transparentModal",
  "containedModal",
  "containedTransparentModal",
];

function isModalPresentation(presentation) {
  return MODAL_PRESENTATIONS.indexOf(presentation) !== -1;
}

// Freeze (react-freeze semantics): a frozen screen returns the
// exact element tree it last rendered while visible. React bails
// out on an identical element reference, so the subtree does not
// re-render (no hooks, no layout, no paint) until it unfreezes —
// state is preserved, work is not done. enableFreeze() turns it
// on globally; a screen's freezeOnBlur prop overrides per screen.
let freezeEnabledGlobally = false;
const warnedOnce = new Set();
function warnOnce(key, message) {
  if (warnedOnce.has(key)) return;
  warnedOnce.add(key);
  if (typeof console !== "undefined" && console.warn) {
    console.warn("[sevynos-screens] " + message);
  }
}
function FrozenChildren(props) {
  const cacheRef = React.useRef(null);
  if (!props.frozen) {
    cacheRef.current = props.children;
    return React.createElement(React.Fragment, null, props.children);
  }
  if (cacheRef.current == null) cacheRef.current = props.children;
  return React.createElement(React.Fragment, null, cacheRef.current);
}

// The focus signal is aria-hidden={!focused} on each item:
// activityState is 2 for every non-preloaded route, so it is useless
// as a focus signal. Stack order is the fallback: last child = top.
function topIndex(children) {
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child && child.props && child.props["aria-hidden"] === false) {
      return i;
    }
  }
  return children.length - 1;
}

// One screen in the stack: an absolute full-screen overlay. Hidden
// screens stay mounted (state preserved) but take no layout and are
// not painted. Visibility flips fire the native-stack lifecycle
// events (onWillAppear/onAppear, onWillDisappear/onDisappear), which
// only emit transitionEnd notifications in the bundled navigator.
function ScreenOverlay(props) {
  const hidden = props.__sevynHidden === true;
  const appearedRef = React.useRef(false);
  React.useEffect(() => {
    if (hidden) {
      if (appearedRef.current) {
        appearedRef.current = false;
        if (typeof props.onWillDisappear === "function") {
          props.onWillDisappear();
        }
        if (typeof props.onDisappear === "function") {
          props.onDisappear();
        }
        if (typeof props.onTransitionEnd === "function") {
          props.onTransitionEnd({ nativeEvent: { closing: true } });
        }
      }
    } else if (!appearedRef.current) {
      appearedRef.current = true;
      if (typeof props.onWillAppear === "function") {
        props.onWillAppear();
      }
      if (typeof props.onAppear === "function") {
        props.onAppear();
      }
      if (typeof props.onTransitionEnd === "function") {
        props.onTransitionEnd({ nativeEvent: { closing: false } });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hidden]);
  const detents = props.sheetAllowedDetents;
  const isSheet =
    (props.stackPresentation === "formSheet" || props.stackPresentation === "modal") &&
    Array.isArray(detents) &&
    detents.length > 0;
  const sortedDetents = isSheet
    ? detents.map((d) => Math.max(0.1, Math.min(1, d))).sort((a, b) => a - b)
    : [1];
  const initialDetentIndex =
    props.sheetInitialDetentIndex != null
      ? Math.max(0, Math.min(sortedDetents.length - 1, props.sheetInitialDetentIndex))
      : sortedDetents.length - 1;
  const [detentIndex, setDetentIndex] = React.useState(initialDetentIndex);
  const [dragFraction, setDragFraction] = React.useState(null);
  const dragRef = React.useRef(null);
  const fraction = isSheet
    ? dragFraction != null
      ? dragFraction
      : sortedDetents[Math.min(detentIndex, sortedDetents.length - 1)]
    : 1;
  const sheetHeightRef = React.useRef(0);
  const onSheetLayout = (e) => {
    const l = e && e.nativeEvent && e.nativeEvent.layout;
    if (l && l.height > 0 && fraction > 0) {
      sheetHeightRef.current = l.height / fraction;
    }
    if (typeof props.onLayout === "function") props.onLayout(e);
  };
  // Grabber drag: touch handlers on the sheet container; only the
  // top 32px strip starts a drag, so sheet content keeps its
  // touches. Release snaps to the nearest detent and fires
  // onSheetDetentChanged.
  const sheetTouchHandlers = isSheet
    ? {
        onTouchStart: (e) => {
          const t =
            e && e.nativeEvent && e.nativeEvent.touches
              ? e.nativeEvent.touches[0]
              : e && e.nativeEvent;
          if (!t) return;
          const localY = t.locationY != null ? t.locationY : 0;
          if (localY > 32) return;
          dragRef.current = {
            startY: t.pageY != null ? t.pageY : t.locationY || 0,
            startFraction: fraction,
          };
        },
        onTouchMove: (e) => {
          if (!dragRef.current) return;
          const t =
            e && e.nativeEvent && e.nativeEvent.touches
              ? e.nativeEvent.touches[0]
              : e && e.nativeEvent;
          if (!t) return;
          const full = sheetHeightRef.current || 600;
          const dy = (t.pageY != null ? t.pageY : 0) - dragRef.current.startY;
          const next = Math.max(
            sortedDetents[0],
            Math.min(1, dragRef.current.startFraction - dy / full),
          );
          setDragFraction(next);
        },
        onTouchEnd: () => {
          if (!dragRef.current) return;
          dragRef.current = null;
          const current = dragFraction != null ? dragFraction : fraction;
          let nearest = 0;
          for (let i = 1; i < sortedDetents.length; i++) {
            if (
              Math.abs(sortedDetents[i] - current) <=
              Math.abs(sortedDetents[nearest] - current)
            ) {
              nearest = i;
            }
          }
          setDragFraction(null);
          if (nearest !== detentIndex) {
            setDetentIndex(nearest);
            if (typeof props.onSheetDetentChanged === "function") {
              props.onSheetDetentChanged({
                nativeEvent: { index: nearest, detent: sortedDetents[nearest] },
              });
            }
          }
        },
        onTouchCancel: () => {
          dragRef.current = null;
          setDragFraction(null);
        },
      }
    : null;
  const sheetStyle =
    fraction < 1
      ? {
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          height: Math.round(fraction * 100) + "%",
          borderTopLeftRadius: props.sheetCornerRadius || 16,
          borderTopRightRadius: props.sheetCornerRadius || 16,
          overflow: "hidden",
        }
      : ABSOLUTE_FILL;
  const grabber =
    isSheet && props.sheetGrabberVisible
      ? React.createElement(View, {
          key: "__sevyn-grabber",
          style: {
            position: "absolute",
            top: 6,
            alignSelf: "center",
            width: 40,
            height: 5,
            borderRadius: 3,
            backgroundColor: "rgba(128,128,128,0.6)",
            zIndex: 10,
          },
        })
      : null;
  const freezeOnBlur =
    props.freezeOnBlur != null ? props.freezeOnBlur : freezeEnabledGlobally;
  return React.createElement(
    View,
    Object.assign(
      {
        style: [sheetStyle, props.style, hidden ? { display: "none" } : null],
        onLayout: onSheetLayout,
      },
      sheetTouchHandlers || {},
    ),
    grabber,
    React.createElement(
      FrozenChildren,
      { frozen: hidden && freezeOnBlur === true },
      props.children,
    ),
  );
}

function ScreenStackItem(props) {
  const hidden =
    props.__sevynHidden !== undefined
      ? props.__sevynHidden
      : props["aria-hidden"] === true;
  return React.createElement(
    ScreenOverlay,
    Object.assign({}, props, { __sevynHidden: hidden }),
  );
}

// Standalone Screen: same overlay, but activityState is its own
// visibility signal (0/false = inactive) when it is not inside a
// ScreenStack.
function Screen(props) {
  const hidden =
    props.__sevynHidden !== undefined
      ? props.__sevynHidden
      : props["aria-hidden"] === true ||
        props.activityState === 0 ||
        props.activityState === false;
  return React.createElement(
    ScreenOverlay,
    Object.assign({}, props, { __sevynHidden: hidden }),
  );
}

function ScreenStack(props) {
  const children = React.Children.toArray((props && props.children) || []);
  const top = children.length === 0 ? -1 : topIndex(children);
  const topChild = top >= 0 ? children[top] : null;
  const topPresentation =
    topChild && topChild.props ? topChild.props.stackPresentation : undefined;
  const modal = isModalPresentation(topPresentation);
  const below = modal ? top - 1 : -1;
  const items = [];
  children.forEach((child, i) => {
    if (!React.isValidElement(child)) {
      items.push(child);
      return;
    }
    const visible = i === top || i === below;
    if (i === top && modal && below >= 0) {
      // Dimmed backdrop between the still-visible screen below and
      // the modal on top. sheetLargestUndimmedDetentIndex: at or
      // below that detent the sheet does not dim what's under it.
      const topProps = topChild && topChild.props ? topChild.props : {};
      const undimmed = topProps.sheetLargestUndimmedDetentIndex;
      const detents = topProps.sheetAllowedDetents;
      const initialIndex =
        topProps.sheetInitialDetentIndex != null
          ? topProps.sheetInitialDetentIndex
          : Array.isArray(detents)
            ? detents.length - 1
            : 0;
      const dimmed = undimmed == null || initialIndex > undimmed;
      if (dimmed) {
        items.push(
          React.createElement(View, {
            key: "__sevyn-backdrop",
            style: [ABSOLUTE_FILL, { backgroundColor: "rgba(0,0,0,0.5)" }],
          }),
        );
      }
    }
    items.push(
      React.cloneElement(child, {
        __sevynHidden: !visible,
      }),
    );
  });
  return React.createElement(
    View,
    {
      style: [{ flex: 1 }, props && props.nativeContainerStyle, props && props.style],
    },
    items,
  );
}

// ScreenContainer is only reached when screensEnabled() is truthy
// (never on SevynOS); give it the same stack behavior.
function ScreenContainer(props) {
  return ScreenStack(props);
}

// fullWindowOverlay (iOS component in the real package): content
// that must float above the whole stack. Real here as an absolute
// full-window layer above its siblings.
function FullWindowOverlay(props) {
  return React.createElement(
    View,
    {
      style: [ABSOLUTE_FILL, { zIndex: 1000 }, props && props.style],
      pointerEvents: props && props.pointerEvents,
    },
    props && props.children,
  );
}

// Header pieces: only reached when screensEnabled() is truthy
// (never on SevynOS — navigators render their JS header instead).
// Children pass through; a configured native header warns once
// rather than silently vanishing.
function HeaderPassthrough(props) {
  if (
    props &&
    (props.title != null || props.headerTitle != null || props.headerShown === true)
  ) {
    warnOnce(
      "native-header",
      "native stack headers are not implemented on SevynOS; " +
        "screensEnabled() is false so the navigator JS header renders",
    );
  }
  if (props && props.children != null) {
    return React.createElement(React.Fragment, null, props.children);
  }
  return null;
}

function screensEnabled() {
  // Stay false: navigators then render their own JS header +
  // MaybeScreen plain-View fallback, while ScreenStack above
  // still provides real stack layout. Flipping true would hand
  // headers to HeaderPassthrough and lose them.
  return false;
}

function enableScreens(enabled) {
  if (enabled) {
    warnOnce(
      "enable-screens",
      "enableScreens(true): no native screen stack on SevynOS; " +
        "the JS stack (layout/freeze/detents) stays in use and " +
        "screensEnabled() remains false",
    );
  }
}
function enableFreeze(enabled) {
  // Real: hidden screens stop re-rendering (FrozenChildren).
  freezeEnabledGlobally = enabled !== false;
}

// Feature flags (react-native-screens 4.26.2 shape, same defaults):
// the bundled navigator writes the experiment flags at startup
// (initScreensFeatureFlags) and the screens logger reads
// stable.debugLogging. A plain mutable object — there is no native
// side to honor them on SevynOS.
const featureFlags = {
  experiment: {
    synchronousScreenUpdatesEnabled: true,
    synchronousHeaderConfigUpdatesEnabled: true,
    synchronousHeaderSubviewUpdatesEnabled: true,
    androidLegacyTopInsetBehavior: false,
    androidResetScreenShadowStateOnOrientationChangeEnabled: true,
    iosPreventReattachmentOfDismissedScreens: true,
    iosPreventReattachmentOfDismissedModals: true,
    ios26AllowInteractionsDuringTransition: true,
  },
  stable: {
    debugLogging: false,
  },
};

// Compatibility flags (react-native-screens 4.26.2 values): the
// bundled navigator probes 'usesNewAndroidHeaderHeightImplementation'
// with `in` — this object must exist or the probe throws.
const compatibilityFlags = {
  isNewBackTitleImplementation: true,
  usesHeaderFlexboxImplementation: true,
  usesNewAndroidHeaderHeightImplementation: true,
  usesStableTabsApi: true,
};

// No native search bar on SevynOS: the bundled navigator checks this
// boolean first and never renders SearchBar when it is false.
const isSearchBarAvailableForCurrentPlatform = false;

module.exports = {
  ScreenStack,
  ScreenStackItem,
  Screen,
  ScreenContainer,
  FullWindowOverlay,
  ScreenStackHeaderConfig: HeaderPassthrough,
  ScreenStackHeaderLeftView: HeaderPassthrough,
  ScreenStackHeaderRightView: HeaderPassthrough,
  ScreenStackHeaderCenterView: HeaderPassthrough,
  ScreenStackHeaderBackButtonImage: HeaderPassthrough,
  ScreenStackHeaderSearchBarView: HeaderPassthrough,
  SearchBar: HeaderPassthrough,
  screensEnabled,
  enableScreens,
  enableFreeze,
  featureFlags,
  compatibilityFlags,
  isSearchBarAvailableForCurrentPlatform,
};

// Mark as an ES module (the real package is ESM with named exports):
// without this, Babel wraps the stub as { default: exports } and the
// named imports resolve to undefined.
Object.defineProperty(module.exports, "__esModule", { value: true });
