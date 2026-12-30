// SevynOS — real @legendapp/list implementation (renamed from
// stub-legend-list.js 2026-12-21 under the shim rule: the chat-pin
// failure was the host dropping scrollTo commands and this module
// dropping maintainVisibleContentPosition, not a stub to patch —
// host scroll anchoring now lives in sevyn-mount.cc).
// Real windowed virtualization (2026-12-18, shim-replacement
// program): only visible cells plus overscan (drawDistance, or
// two viewports) are mounted inside the ScrollView; spacer Views
// preserve the full content size. Cell sizes resolve from
// getItemLayout, measured onLayout sizes cached by key,
// estimatedItemSize, then the measured average. The host has no
// recycling cells, so cells unmount/mount as the window moves
// (stable keys); recycleItems warns once instead of pretending
// to pool native views. Sticky headers warn once, unimplemented.
//
// Layout props pass through to the ScrollView: `horizontal`
// (the Live category pills are a horizontal list) and
// `contentContainerStyle` (the feed list's paddingTop keeps
// content below the absolute header).
//
// Pagination: `onEndReached`/`onStartReached` are checked from
// onScroll AND onLayout/onContentSizeChange — a short first page
// that fits the viewport never scrolls. Each fires once per
// data length until data grows.
//
// Scroll behaviour (Tokrah chat): ref scrollToEnd/scrollToOffset/
// scrollToIndex/scrollToItem, maintainVisibleContentPosition
// pinning, alignItemsAtEnd, initialScrollIndex, inverted, and
// viewability callbacks all live in list-scroll.js, shared with
// the FlatList/SectionList implementations so the lists can
// never disagree.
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
  buildDataCells,
  renderWindowedCells,
  separatorElement,
  headerElement,
  withStickyOverlay,
} = require("./list-scroll.js");

function renderLegendList(props, ref) {
  const data = (props && props.data) || [];
  const renderItem = props && props.renderItem;
  const keyExtractor =
    (props && props.keyExtractor) ||
    ((item, i) =>
      item != null && item.key != null
        ? String(item.key)
        : item != null && item.id != null
          ? String(item.id)
          : String(i));
  const inverted = !!(props && props.inverted);
  const keys = data.map((item, index) => String(keyExtractor(item, index)));
  const { cells, numColumns } = buildDataCells(props, data, keys);

  const scroll = useListScroll(props, {
    model: "legend",
    ref: ref || (props && props.ref),
    dataLength: data.length,
    keys,
    cells,
    // Reconciler mode only: the shim's ScrollView ref is a raw
    // renderer instance with no scrollTo method, so scrolling
    // goes through the renderer. Fabric's vendored react-native
    // has no __sevynRenderer and its ScrollView scrolls itself.
    rendererScrollTo:
      RN.__sevynRenderer && RN.__sevynRenderer.scrollTo
        ? RN.__sevynRenderer.scrollTo
        : null,
  });

  const renderCell = (cell) => {
    if (!renderItem) return React.createElement(React.Fragment, { key: cell.key });
    if (numColumns > 1) {
      return React.createElement(
        View,
        {
          key: cell.key,
          style: [{ flexDirection: "row" }, props && props.columnWrapperStyle],
          onLayout: scroll.itemLayoutHandler(cell.indices, cell.key),
        },
        cell.entries.map(({ item, index }) =>
          React.createElement(
            React.Fragment,
            { key: keys[index] },
            renderItem({ item, index, separators: scroll.separatorsFor(cell) }),
          ),
        ),
      );
    }
    const { item, index } = cell.entries[0];
    return React.createElement(
      React.Fragment,
      { key: scroll.recycleKeyFor(cell) },
      withItemLayout(
        renderItem({ item, index, separators: scroll.separatorsFor(cell) }),
        scroll.itemLayoutHandler([index], cell.key),
      ),
    );
  };

  scroll.beginRecyclePass(cells.slice(scroll.window.start, scroll.window.end));
  const items = renderWindowedCells(
    scroll,
    cells,
    renderCell,
    (cell) => separatorElement(props, scroll, cell),
    View,
    !!(props && props.horizontal),
  );

  const header = headerElement(props, scroll);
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
  return withStickyOverlay(
    scroll,
    React.createElement(
      ScrollView,
      listScrollViewProps(props, scroll),
      inverted ? footer : header,
      items,
      empty,
      inverted ? header : footer,
    ),
    renderCell,
    View,
    !!(props && props.horizontal),
  );
}

const LegendList = forwardRefCompat(renderLegendList);
module.exports = { LegendList, default: LegendList };

// Mark as an ES module (the real package is ESM with a default
// export): without this, Babel wraps the module as { default: exports }
// and `X.default` resolves to the exports object, not the default.
Object.defineProperty(module.exports, "__esModule", { value: true });
