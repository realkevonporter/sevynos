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
//
// Scroll behaviour (Tokrah chat, 2026-12-18): the ref is forwarded
// and exposes scrollToEnd/scrollToOffset/scrollToIndex/scrollToItem;
// maintainVisibleContentPosition pins the bottom on new messages
// when the user is at/near it and preserves position across history
// prepends; alignItemsAtEnd, initialScrollIndex and inverted are
// honored. All of it lives in list-scroll.js, shared with the
// reconciler FlatList so the two lists can never disagree.
const React = require("react");

// Fabric (Tokrah launch, throw #10): render the vendored component,
// not a raw host string — the Fabric view-config registry only
// knows RCTView/RCTText/... (registered by the vendored
// NativeComponents), so createElement("View") throws "View config
// getter callback for component `View` must be a function".
// Bare "react-native" resolves per-mode (vendored 0.88.1 in Fabric,
// the shim in reconciler mode), so this stays correct in both.
const RN = require("react-native");
const { ScrollView, View } = RN;
const {
  useListScroll,
  listScrollViewProps,
  renderComponentProp,
  withItemLayout,
  forwardRefCompat,
} = require("./list-scroll.js");

function renderLegendList(props, ref) {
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
  const inverted = !!(props && props.inverted);
  const keys = data.map((item, index) => String(keyExtractor(item, index)));

  const scroll = useListScroll(props, {
    ref: ref || (props && props.ref),
    dataLength: data.length,
    keys,
    // Reconciler mode only: the shim's ScrollView ref is a raw
    // renderer instance with no scrollTo method, so scrolling
    // goes through the renderer. Fabric's vendored react-native
    // has no __sevynRenderer and its ScrollView scrolls itself.
    rendererScrollTo:
      RN.__sevynRenderer && RN.__sevynRenderer.scrollTo
        ? RN.__sevynRenderer.scrollTo
        : null,
  });

  // Inverted: data[0] sits at the visual bottom, so render in
  // reverse data order (list-scroll.js owns the scroll semantics).
  const entries = data.map((item, index) => ({ item, index }));
  if (inverted) entries.reverse();

  const rendered = renderItem
    ? entries.map(({ item, index }) =>
        React.createElement(
          React.Fragment,
          { key: keys[index] },
          // Grid rows record their own offset; an item's onLayout
          // inside a row is row-relative and would overwrite it.
          numColumns > 1
            ? renderItem({ item, index, separators: {} })
            : withItemLayout(
                renderItem({ item, index, separators: {} }),
                scroll.itemLayoutHandler([index]),
              ),
        ),
      )
    : [];

  let items = rendered;
  if (numColumns > 1) {
    items = [];
    for (let start = 0; start < rendered.length; start += numColumns) {
      const rowEntries = entries.slice(start, start + numColumns);
      items.push(
        React.createElement(
          View,
          {
            key: "legend-row-" + start,
            style: [{ flexDirection: "row" }, props && props.columnWrapperStyle],
            onLayout: scroll.itemLayoutHandler(rowEntries.map((entry) => entry.index)),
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

  // Inverted lists flip header/footer visually (RN renders the
  // header at the bottom); reversed rendering swaps them to match.
  return React.createElement(
    ScrollView,
    listScrollViewProps(props, scroll),
    inverted ? footer : header,
    items,
    empty,
    inverted ? header : footer,
  );
}

const LegendList = forwardRefCompat(renderLegendList);
module.exports = { LegendList, default: LegendList };

// Mark as an ES module (the real package is ESM with a default
// export): without this, Babel wraps the stub as { default: exports }
// and `X.default` resolves to the exports object, not the default.
Object.defineProperty(module.exports, "__esModule", { value: true });
