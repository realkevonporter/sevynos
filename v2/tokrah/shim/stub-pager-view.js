// SevynOS M6 — react-native-pager-view stub.
// No native pager on the SevynOS host yet (a real PagerView module is
// W7 scope). The generic stub rendered ALL pages at once in a Fragment,
// so the tab navigator's seven pages stacked in ~129px slots with every
// page's content overflowing and painting over the pages below it
// (Tokrah home feed, GF65 build15). This stub renders ONLY the selected
// page, inside a View carrying the pager's style, and drives selection
// through the same API the app uses: `initialPage`, the controlled
// `page` prop, and `setPage` / `setPageWithoutAnimation` on the ref.
// `onPageSelected` fires with { nativeEvent: { position } } on every
// programmatic change. Drag scrolling (`scrollEnabled`, `onPageScroll`)
// stays unimplemented for v1 — the tab bar and the Feed/Go buttons
// drive setPage, and there is no finger drag on the host yet.
const React = require("react");

// Fabric (Tokrah launch, throw #10): render the vendored component,
// not a raw host string — the Fabric view-config registry only
// knows RCTView/RCTText/... (registered by the vendored
// NativeComponents), so createElement("View") throws "View config
// getter callback for component `View` must be a function".
// Bare "react-native" resolves per-mode (vendored 0.88.1 in Fabric,
// the shim in reconciler mode), so this stays correct in both.
const { View } = require("react-native");

const PagerView = React.forwardRef(function PagerView(props, ref) {
  const children = React.Children.toArray((props && props.children) || []);
  const count = children.length;
  const clamp = (index) => {
    if (count === 0) return 0;
    if (typeof index !== "number" || Number.isNaN(index)) return 0;
    return Math.max(0, Math.min(count - 1, Math.floor(index)));
  };
  const initial = props && props.initialPage != null ? clamp(props.initialPage) : 0;
  const [selected, setSelected] = React.useState(initial);
  // The ref mirrors the state so select() stays idempotent even when
  // called twice before a re-render (the app's wrapper calls
  // setPageWithoutAnimation from an effect AND the controlled `page`
  // prop may change in the same commit).
  const selectedRef = React.useRef(initial);

  function select(index) {
    const next = clamp(index);
    if (selectedRef.current === next) return;
    selectedRef.current = next;
    setSelected(next);
    if (props && typeof props.onPageSelected === "function") {
      props.onPageSelected({ nativeEvent: { position: next } });
    }
  }

  React.useImperativeHandle(ref, () => ({
    setPage: select,
    setPageWithoutAnimation: select,
  }));

  // Controlled `page` prop (TokrahPagerView drives it from the router
  // state): follow it the same way setPage does. Idempotent — no
  // re-fire when the page is already selected, so there is no sync
  // loop with the wrapper's own effect.
  React.useEffect(() => {
    if (props && typeof props.page === "number") select(props.page);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props && props.page]);

  // Guard against the child count shrinking below the selection
  // (pages mount lazily): never render an out-of-range child.
  const visible = count === 0 ? 0 : Math.min(selected, count - 1);
  return React.createElement(
    View,
    { style: props && props.style },
    count === 0 ? null : children[visible],
  );
});

module.exports = { PagerView, default: PagerView };

// Mark as an ES module (the real package is ESM with a default
// export): without this, Babel wraps the stub as { default: exports }
// and `X.default` resolves to the exports object, not the default.
Object.defineProperty(module.exports, "__esModule", { value: true });
