// SevynOS M6 — @legendapp/list stub.
// LegendList renders every item eagerly inside a ScrollView (no
// virtualization on the SevynOS host — the renderer has no recycling
// cells). Correct for the mount proof; large feeds are slower, not
// broken.
//
// Layout props are passed through to the ScrollView: `horizontal`
// (the Live category pills are a horizontal list — dropping it stacked
// them vertically at full width, 618px instead of ~60px) and
// `contentContainerStyle` (the feed list's `paddingTop: safe.top + 76`
// keeps content below the absolute header — dropping it let the feed
// start underneath the header). Both are honored by the vendored
// ScrollView via Yoga, so no host change is needed.
//
// Pagination: `onEndReached` is checked from onScroll AND from
// onLayout/onContentSizeChange — a short first page that fits the
// viewport never scrolls, so a scroll-only trigger would never
// paginate (Tokrah-on-SevynOS, 2026-12-17). Horizontal lists use
// the x axis. It fires once per data length until data grows.
//
// `numColumns` is honored by grouping items into explicit rows.
// Tokrah's Add Media Recents grid asks for four columns; dropping the
// prop stacked every fixed-size tile in one column and made a populated
// library look like only the Camera tile existed. `onEndReached` is
// driven from ScrollView's onScroll so paginated grids can load the
// next page.
const React = require("react");

// Fabric (Tokrah launch, throw #10): render the vendored component,
// not a raw host string — the Fabric view-config registry only
// knows RCTView/RCTText/... (registered by the vendored
// NativeComponents), so createElement("View") throws "View config
// getter callback for component `View` must be a function".
// Bare "react-native" resolves per-mode (vendored 0.88.1 in Fabric,
// the shim in reconciler mode), so this stays correct in both.
const { ScrollView, View } = require("react-native");

// ListHeader/Footer/EmptyComponent may be a component type OR an
// already-created element (FlatList accepts both): an element must be
// rendered as-is — createElement() on it makes the element the TYPE,
// which throws React #130 (an element-shaped object as a type).
function renderComponentProp(comp) {
  if (comp == null) return null;
  if (typeof comp === "object" && comp.$$typeof != null) return comp;
  return React.createElement(comp);
}

function LegendList(props) {
  const data = (props && props.data) || [];
  const renderItem = props && props.renderItem;
  const keyExtractor = (props && props.keyExtractor) || ((item, i) => String(i));
  const numColumns =
    props &&
    Number.isFinite(props.numColumns) &&
    props.numColumns > 1 &&
    !props.horizontal
      ? Math.floor(props.numColumns)
      : 1;

  const rendered = renderItem
    ? data.map((item, index) =>
        React.createElement(
          React.Fragment,
          { key: keyExtractor(item, index) },
          renderItem({ item, index, separators: {} }),
        ),
      )
    : [];

  let items = rendered;
  if (numColumns > 1) {
    items = [];
    for (let start = 0; start < rendered.length; start += numColumns) {
      items.push(
        React.createElement(
          View,
          {
            key: "legend-row-" + start,
            style: [{ flexDirection: "row" }, props && props.columnWrapperStyle],
          },
          rendered.slice(start, start + numColumns),
        ),
      );
    }
  }

  const header =
    props && props.ListHeaderComponent
      ? React.createElement(
          React.Fragment,
          null,
          renderComponentProp(props.ListHeaderComponent),
        )
      : null;
  const footer =
    props && props.ListFooterComponent
      ? React.createElement(
          React.Fragment,
          null,
          renderComponentProp(props.ListFooterComponent),
        )
      : null;
  const empty =
    data.length === 0 && props && props.ListEmptyComponent
      ? React.createElement(
          React.Fragment,
          null,
          renderComponentProp(props.ListEmptyComponent),
        )
      : null;

  const stateRef = React.useRef({
    endReachedForLength: -1,
    metrics: { offset: 0, layout: 0, content: 0 },
  });
  const metricsRef = {
    get current() {
      return stateRef.current.metrics;
    },
  };
  const horizontal = !!(props && props.horizontal);
  const maybeEndReached = () => {
    if (!props || typeof props.onEndReached !== "function") return;
    const { offset, layout, content } = metricsRef.current;
    if (![offset, layout, content].every(Number.isFinite)) return;
    if (content <= 0 || layout <= 0) return;
    const threshold =
      Number.isFinite(props.onEndReachedThreshold) && props.onEndReachedThreshold >= 0
        ? props.onEndReachedThreshold
        : 0.5;
    const distanceFromEnd = content - (offset + layout);
    if (distanceFromEnd > layout * threshold) return;
    if (stateRef.current.endReachedForLength === data.length) return;
    stateRef.current.endReachedForLength = data.length;
    props.onEndReached({ distanceFromEnd });
  };
  const onScroll = (event) => {
    if (props && typeof props.onScroll === "function") props.onScroll(event);
    const native = event && event.nativeEvent;
    if (!native) return;
    const axis = horizontal ? "x" : "y";
    const sizeAxis = horizontal ? "width" : "height";
    if (native.contentOffset && Number.isFinite(native.contentOffset[axis]))
      metricsRef.current.offset = native.contentOffset[axis];
    if (native.layoutMeasurement && Number.isFinite(native.layoutMeasurement[sizeAxis]))
      metricsRef.current.layout = native.layoutMeasurement[sizeAxis];
    if (native.contentSize && Number.isFinite(native.contentSize[sizeAxis]))
      metricsRef.current.content = native.contentSize[sizeAxis];
    maybeEndReached();
  };
  const onLayout = (event) => {
    if (props && typeof props.onLayout === "function") props.onLayout(event);
    const layout = event && event.nativeEvent && event.nativeEvent.layout;
    const size = layout && (horizontal ? layout.width : layout.height);
    if (Number.isFinite(size)) metricsRef.current.layout = size;
    maybeEndReached();
  };
  const onContentSizeChange = (width, height) => {
    if (props && typeof props.onContentSizeChange === "function")
      props.onContentSizeChange(width, height);
    const size = horizontal ? width : height;
    if (Number.isFinite(size)) metricsRef.current.content = size;
    maybeEndReached();
  };
  // Data grew while the page still fits the viewport: re-check
  // with the last known metrics (content size may lag a frame).
  if (typeof React.useEffect === "function")
    React.useEffect(() => {
      maybeEndReached();
    }, [data.length]);

  return React.createElement(
    ScrollView,
    {
      style: props && props.style,
      horizontal: !!(props && props.horizontal),
      contentContainerStyle: props && props.contentContainerStyle,
      onScroll,
      onLayout,
      onContentSizeChange,
      onScrollBeginDrag: props && props.onScrollBeginDrag,
      onScrollEndDrag: props && props.onScrollEndDrag,
      onMomentumScrollBegin: props && props.onMomentumScrollBegin,
      onMomentumScrollEnd: props && props.onMomentumScrollEnd,
      scrollEventThrottle:
        props && props.scrollEventThrottle != null ? props.scrollEventThrottle : 16,
      refreshControl: props && props.refreshControl,
      showsHorizontalScrollIndicator: props && props.showsHorizontalScrollIndicator,
      showsVerticalScrollIndicator: props && props.showsVerticalScrollIndicator,
    },
    header,
    items,
    empty,
    footer,
  );
}
module.exports = { LegendList, default: LegendList };

// Mark as an ES module (the real package is ESM with a default
// export): without this, Babel wraps the stub as { default: exports }
// and `X.default` resolves to the exports object, not the default.
Object.defineProperty(module.exports, "__esModule", { value: true });
