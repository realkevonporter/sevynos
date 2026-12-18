// SevynOS — shared list scroll behaviour for the LegendList stub
// (stub-legend-list.js, both renderer modes) and the reconciler
// FlatList/SectionList (react-native.js).
//
// Why this exists (Tokrah chat, 2026-12-18): the chat screen drives
// its LegendList imperatively — ref.scrollToEnd() from
// onContentSizeChange, scrollToIndex for jump-to-message — and
// declares maintainVisibleContentPosition + alignItemsAtEnd so the
// newest message pins to the bottom and history prepends don't
// yank the viewport. The shims forwarded no ref, exposed no scroll
// methods, and ignored those props, so chat opened at the top and
// never followed new messages. Same gap in the reconciler FlatList.
//
// Model: the list is one ScrollView with every item rendered
// eagerly (no virtualization — see stub-legend-list.js). This hook
// owns everything scroll-shaped around that ScrollView:
//
//   - imperative handle: scrollToEnd / scrollToOffset /
//     scrollToIndex / scrollToItem (+ FlatList no-op verbs), backed
//     by the inner ScrollView node. Fabric: the vendored ScrollView
//     ref has scrollTo({x,y,animated}). Reconciler: the ref is the
//     raw renderer instance (no methods; the renderer never fires
//     onLayout/onScroll/onContentSizeChange either), so scrolling
//     goes through renderer.scrollTo(instance, x, y), which clamps
//     against the instance's measured content size — callers pass
//     it in as options.rendererScrollTo (react-native.js has the
//     renderer; the LegendList stub reads it off the shim's
//     __sevynRenderer export, absent in Fabric).
//   - metrics {offset, layout, content} along the scroll axis,
//     from onScroll/onLayout/onContentSizeChange when the host
//     fires them (Fabric), else read off the reconciler instance
//     (contentWidth/contentHeight/scrollX/scrollY) at effect time.
//   - maintainVisibleContentPosition: content growing at the
//     visual top (history prepend; data append when inverted)
//     shifts the offset by the content delta so the same items
//     stay on screen; content growing at the visual bottom (new
//     message append; data prepend when inverted) pins to the
//     bottom when the user was at/near it (autoscrollToBottom
//     Threshold: <= 1 is a fraction of the viewport, > 1 is px;
//     default near = 64px).
//   - alignItemsAtEnd: short content hugs the end via
//     contentContainerStyle flexGrow + justifyContent flex-end,
//     and the initial position pins to the bottom.
//   - initialScrollIndex: applied once layout/content are known
//     (or on the first non-empty data, chat history loads async).
//   - inverted: items render in reverse data order (data[0] at
//     the visual bottom, header/footer swapped to match RN's
//     flipped rendering), initial position is the visual bottom,
//     scrollToEnd goes to the last data item (visual top) and
//     scrollToOffset counts from the visual bottom, as RN does.
//   - onEndReached pagination, unchanged from the previous
//     per-shim copies: checked from onScroll AND
//     onLayout/onContentSizeChange (a short first page never
//     scrolls), horizontal axis honoured, once per data length.
//
// Item offsets for scrollToIndex come from onLayout chained onto
// each rendered item element (Fabric), else getItemLayout, else
// estimatedItemSize, else content/dataLength average (the only
// option in reconciler mode, where onLayout never fires).
//
// Hook discipline: exactly one useRef (all state in one object),
// useImperativeHandle/useEffect only when present — the Node stub
// harnesses provide a minimal React (one test file has useRef
// only, single-slot), and the behaviour must not depend on
// effects where content-size events can drive it.
const React = require("react");

const NEAR_BOTTOM_PX = 64;

function isFiniteNumber(v) {
  return typeof v === "number" && Number.isFinite(v);
}

// ListHeader/Footer/EmptyComponent may be a component type OR an
// already-created element (FlatList accepts both): an element must
// be rendered as-is — createElement() on it makes the element the
// TYPE, which throws React #130.
function renderComponentProp(comp) {
  if (comp == null) return null;
  if (typeof comp === "object" && comp.$$typeof != null) return comp;
  return React.createElement(comp);
}

// Chain an onLayout onto a rendered item element so scrollToIndex
// can use measured offsets, without wrapping it in an extra View
// (a wrapper would change flex/alignSelf behaviour of chat
// bubbles and grid tiles). Non-elements (strings, arrays, null)
// render untouched.
function withItemLayout(element, onLayout) {
  if (!element || typeof element !== "object" || Array.isArray(element)) return element;
  if (element.type === undefined || typeof element.props !== "object") return element;
  const original = element.props && element.props.onLayout;
  const chained = (event) => {
    onLayout(event);
    if (typeof original === "function") original(event);
  };
  if (typeof React.cloneElement === "function")
    return React.cloneElement(element, { onLayout: chained });
  // Minimal-React stub harnesses have no cloneElement; rebuild the
  // element shape they use ({type, props, children}).
  const config = Object.assign({}, element.props, { onLayout: chained });
  if (element.ref != null) config.ref = element.ref;
  const children =
    element.children !== undefined
      ? element.children
      : element.props && element.props.children;
  return React.createElement(element.type, config, children);
}

function useListScroll(props, options) {
  const opts = options || {};
  const dataLength = opts.dataLength || 0;
  const keys = opts.keys || [];
  const horizontal = !!(props && props.horizontal);
  const inverted = !!(props && props.inverted);
  const alignItemsAtEnd = !!(props && props.alignItemsAtEnd);
  const mvcp = props && props.maintainVisibleContentPosition;
  const maintain = !!mvcp;

  const stateRef = React.useRef(null);
  if (stateRef.current == null) {
    stateRef.current = {
      node: null,
      metrics: { offset: 0, layout: 0, content: 0 },
      // True while the viewport sits at/near the visual bottom.
      // Starts pinned when the list declares it opens at the end
      // (chat: alignItemsAtEnd / inverted / maintain), so the
      // first async history load lands on the newest message.
      pinned: alignItemsAtEnd || inverted || maintain,
      endReachedForLength: -1,
      measured: new Map(), // data index -> {offset, length}
      prevKeys: null,
      prevContent: 0,
      // Data change waiting for fresh content metrics:
      // {growthAtTop, growthAtBottom, wasPinned, prevContent,
      //  prevOffset} — applied from onContentSizeChange (Fabric)
      // or the post-commit effect (reconciler instance fields).
      pendingChange: null,
      pendingScroll: null, // imperative scroll before metrics known
      initialApplied: false,
    };
  }
  const state = stateRef.current;

  // ---- metrics -------------------------------------------------
  // Reconciler instances carry live content size + offset; Fabric
  // nodes do not (events feed state.metrics instead).
  const readNodeMetrics = () => {
    const node = state.node;
    if (!node || node.type !== "ScrollView") return false;
    const content = horizontal ? node.contentWidth : node.contentHeight;
    const offset = horizontal ? node.scrollX : node.scrollY;
    if (!isFiniteNumber(content) || content <= 0) return false;
    state.metrics.content = content;
    if (isFiniteNumber(offset)) state.metrics.offset = offset;
    return true;
  };
  const maxOffset = () => Math.max(0, state.metrics.content - state.metrics.layout);
  const metricsKnown = () =>
    state.metrics.content > 0 && (state.metrics.layout > 0 || readNodeMetrics());
  const nearBottomThreshold = () => {
    const t = mvcp && typeof mvcp === "object" ? mvcp.autoscrollToBottomThreshold : null;
    if (isFiniteNumber(t) && t >= 0)
      return t <= 1 ? t * Math.max(state.metrics.layout, 1) : t;
    return NEAR_BOTTOM_PX;
  };
  const distanceFromBottom = () =>
    state.metrics.content - (state.metrics.offset + state.metrics.layout);
  const refreshPinned = () => {
    if (state.metrics.content <= 0 || state.metrics.layout <= 0) return;
    state.pinned = distanceFromBottom() <= nearBottomThreshold();
  };

  // ---- raw scrolling -------------------------------------------
  const scrollToVisual = (offset, animated) => {
    const node = state.node;
    if (!node || !isFiniteNumber(offset)) return false;
    const target = Math.max(0, offset);
    const x = horizontal ? target : 0;
    const y = horizontal ? 0 : target;
    if (typeof node.scrollTo === "function") {
      node.scrollTo({ x, y, animated: !!animated });
    } else if (typeof opts.rendererScrollTo === "function") {
      // Reconciler: clamps to content - viewport itself, so an
      // oversized target is exactly "scroll to end".
      opts.rendererScrollTo(node, x, y);
    } else if (node.type === "ScrollView") {
      // Last resort (no renderer handle): move the instance; the
      // next commit presents it. Clamped by the renderer then.
      if (horizontal) node.scrollX = target;
      else node.scrollY = target;
    } else {
      return false;
    }
    state.metrics.offset = Math.min(
      target,
      state.metrics.layout > 0 ? maxOffset() : target,
    );
    refreshPinned();
    if (state.metrics.layout > 0) {
      if (target >= maxOffset()) state.pinned = true;
    } else if (state.metrics.content > 0) {
      // No viewport size known (reconciler): only a target at the
      // very end of the content counts as pinned.
      state.pinned = target >= state.metrics.content - NEAR_BOTTOM_PX;
    }
    return true;
  };
  const scrollToVisualEnd = (animated) => {
    readNodeMetrics();
    // Without a layout size (reconciler) maxOffset() overstates;
    // renderer.scrollTo clamps, Fabric always reports layout
    // before content, so the overshoot is safe in both modes.
    return scrollToVisual(
      state.metrics.layout > 0 ? maxOffset() : state.metrics.content,
      animated,
    );
  };

  // ---- scrollToIndex offset resolution -------------------------
  const itemOffset = (index) => {
    const measured = state.measured.get(index);
    if (measured) return measured;
    if (props && typeof props.getItemLayout === "function") {
      const layout = props.getItemLayout(props.data, index);
      if (layout && isFiniteNumber(layout.offset)) {
        const length = layout.length || 0;
        // getItemLayout offsets count from the data start; when
        // inverted that is the visual bottom.
        const offset =
          inverted && state.metrics.content > 0
            ? state.metrics.content - layout.offset - length
            : layout.offset;
        return { offset, length };
      }
    }
    if (props && isFiniteNumber(props.estimatedItemSize) && props.estimatedItemSize > 0) {
      const position = inverted ? dataLength - 1 - index : index;
      return {
        offset: position * props.estimatedItemSize,
        length: props.estimatedItemSize,
      };
    }
    if (state.metrics.content > 0 && dataLength > 0) {
      const average = state.metrics.content / dataLength;
      // Inverted renders reversed: data index i sits at visual
      // position (dataLength - 1 - i) in the average estimate.
      const position = inverted ? dataLength - 1 - index : index;
      return { offset: position * average, length: average };
    }
    return null;
  };
  const scrollToIndexInternal = (params) => {
    const index = params && params.index;
    if (!isFiniteNumber(index)) return false;
    readNodeMetrics();
    const target = itemOffset(index);
    if (!target) {
      if (props && typeof props.onScrollToIndexFailed === "function")
        props.onScrollToIndexFailed({
          index,
          highestMeasuredFrameIndex: state.measured.size
            ? Math.max(...state.measured.keys())
            : -1,
          averageItemLength: 0,
        });
      return false;
    }
    const viewPosition = isFiniteNumber(params.viewPosition) ? params.viewPosition : 0;
    const viewOffset = isFiniteNumber(params.viewOffset) ? params.viewOffset : 0;
    const offset =
      target.offset -
      viewPosition * Math.max(0, state.metrics.layout - target.length) -
      viewOffset;
    return scrollToVisual(offset, params.animated !== false);
  };

  // ---- imperative handle ---------------------------------------
  const handle = {
    scrollToEnd(params) {
      const animated = !params || params.animated !== false;
      readNodeMetrics();
      if (!state.node || state.metrics.content <= 0) {
        state.pendingScroll = { kind: "end", animated };
        return;
      }
      // Data end: visual bottom normally, visual top when
      // inverted (last item renders first).
      if (inverted) scrollToVisual(0, animated);
      else scrollToVisualEnd(animated);
    },
    scrollToOffset(params) {
      const offset = params && params.offset;
      if (!isFiniteNumber(offset)) return;
      const animated = !params || params.animated !== false;
      readNodeMetrics();
      if (!state.node || (inverted && state.metrics.content <= 0)) {
        state.pendingScroll = { kind: "offset", offset, animated };
        return;
      }
      // Inverted offsets count from the visual bottom (RN).
      scrollToVisual(inverted ? maxOffset() - offset : offset, animated);
    },
    scrollToIndex(params) {
      if (!scrollToIndexInternal(params || {}))
        state.pendingScroll = { kind: "index", params: params || {} };
    },
    scrollToItem(params) {
      const data = (props && props.data) || [];
      const index = params ? data.indexOf(params.item) : -1;
      if (index >= 0) handle.scrollToIndex(Object.assign({}, params, { index }));
    },
    // FlatList verbs with no shim equivalent: harmless no-ops so
    // callers never crash on a missing method.
    flashScrollIndicators() {},
    recordInteraction() {},
    getNativeScrollRef: () => state.node,
    getScrollResponder: () => state.node,
    getScrollableNode: () => state.node,
  };
  if (typeof opts.extraHandle === "function")
    Object.assign(handle, opts.extraHandle(handle));

  const ref = opts.ref || (props && props.ref);
  if (typeof React.useImperativeHandle === "function") {
    React.useImperativeHandle(ref, () => handle);
  } else if (ref) {
    // Minimal-React harnesses: assign directly.
    if (typeof ref === "function") ref(handle);
    else ref.current = handle;
  }

  // ---- data-change bookkeeping (render time) -------------------
  // Detect prepend/append/replace by key so the content-size
  // handler knows which end grew. Measurements keyed by data
  // index go stale when indices shift (prepend/replace, and any
  // length change when inverted); appends keep earlier indices.
  if (state.prevKeys === null) {
    state.prevKeys = keys;
  } else if (keys !== state.prevKeys) {
    const prev = state.prevKeys;
    const sameHead = prev.length > 0 && keys[0] === prev[0];
    const prependAt = prev.length > 0 ? keys.indexOf(prev[0]) : -1;
    const grew = keys.length > prev.length;
    if (grew && prev.length > 0 && (sameHead || prependAt > 0)) {
      const prepended = prependAt > 0;
      state.pendingChange = {
        // Visual-top growth shifts existing content down;
        // visual-bottom growth is where new messages land.
        growthAtTop: inverted ? !prepended : prepended,
        wasPinned: state.pinned,
        prevContent: state.metrics.content,
        prevOffset: state.metrics.offset,
      };
      if (prepended || inverted) state.measured.clear();
    } else if (!sameHead && prependAt < 0 && prev.length > 0) {
      // Wholesale replacement (switching chats): treat like a
      // fresh list — re-apply the initial position.
      state.measured.clear();
      state.initialApplied = false;
      state.pendingChange = null;
      state.pinned = alignItemsAtEnd || inverted || maintain;
    } else if (inverted && keys.length !== prev.length) {
      state.measured.clear();
    }
    state.prevKeys = keys;
  }

  // ---- applying pending work once metrics are fresh ------------
  const maybeEndReached = () => {
    if (!props || typeof props.onEndReached !== "function") return;
    const { offset, layout, content } = state.metrics;
    if (![offset, layout, content].every(isFiniteNumber)) return;
    if (content <= 0 || layout <= 0) return;
    const threshold =
      isFiniteNumber(props.onEndReachedThreshold) && props.onEndReachedThreshold >= 0
        ? props.onEndReachedThreshold
        : 0.5;
    const distanceFromEnd = content - (offset + layout);
    if (distanceFromEnd > layout * threshold) return;
    if (state.endReachedForLength === dataLength) return;
    state.endReachedForLength = dataLength;
    props.onEndReached({ distanceFromEnd });
  };

  const applyPending = () => {
    if (!metricsKnown()) return;
    // Initial position first: explicit index wins, else the
    // end-aligned/inverted opening pin. Only once there is data,
    // so an empty mount doesn't consume it before history loads.
    if (!state.initialApplied && dataLength > 0) {
      state.initialApplied = true;
      if (props && isFiniteNumber(props.initialScrollIndex)) {
        scrollToIndexInternal({
          index: props.initialScrollIndex,
          animated: false,
        });
      } else if (alignItemsAtEnd || inverted) {
        scrollToVisualEnd(false);
      }
    }
    const change = state.pendingChange;
    if (change && maintain) {
      const delta = state.metrics.content - change.prevContent;
      if (change.prevContent <= 0) {
        // No baseline content size was known when the data
        // changed, so no delta can be trusted; initial pin /
        // pinned state already cover the chat case.
        state.pendingChange = null;
        if (!change.growthAtTop && change.wasPinned) scrollToVisualEnd(true);
      } else if (delta > 0) {
        state.pendingChange = null;
        if (!change.growthAtTop && change.wasPinned) {
          // New message while reading the latest: follow it.
          scrollToVisualEnd(true);
        } else if (change.growthAtTop && !(inverted && change.wasPinned)) {
          // History loaded above: keep the same items in view.
          // (Inverted + pinned: the visual bottom is unchanged
          // by top growth only if we re-pin — handled below.)
          scrollToVisual(change.prevOffset + delta, false);
        } else if (change.wasPinned) {
          scrollToVisualEnd(false);
        }
      } else if (change.prevContent > 0 && state.metrics.content > 0) {
        // Content settled without growing (e.g. same-size swap):
        // nothing to preserve.
        state.pendingChange = null;
      }
    } else if (change && !maintain) {
      state.pendingChange = null;
    }
    const pending = state.pendingScroll;
    if (pending) {
      state.pendingScroll = null;
      if (pending.kind === "end") handle.scrollToEnd(pending);
      else if (pending.kind === "offset") handle.scrollToOffset(pending);
      else if (pending.kind === "index") handle.scrollToIndex(pending.params);
    }
    maybeEndReached();
  };

  // Reconciler mode fires no content events; the post-commit
  // effect reads the instance's fresh content size instead. In
  // Fabric this is a cheap no-op re-check (pending work is
  // normally already applied from onContentSizeChange).
  if (typeof React.useEffect === "function") {
    React.useEffect(() => {
      readNodeMetrics();
      applyPending();
    });
  }

  // ---- ScrollView handlers -------------------------------------
  // Internal metrics update BEFORE the caller's handler runs:
  // chat calls ref.scrollToEnd() from onContentSizeChange and
  // needs the fresh content size already recorded.
  const handlers = {
    onScroll(event) {
      const native = event && event.nativeEvent;
      if (native) {
        const axis = horizontal ? "x" : "y";
        const sizeAxis = horizontal ? "width" : "height";
        if (native.contentOffset && isFiniteNumber(native.contentOffset[axis]))
          state.metrics.offset = native.contentOffset[axis];
        if (
          native.layoutMeasurement &&
          isFiniteNumber(native.layoutMeasurement[sizeAxis])
        )
          state.metrics.layout = native.layoutMeasurement[sizeAxis];
        if (native.contentSize && isFiniteNumber(native.contentSize[sizeAxis]))
          state.metrics.content = native.contentSize[sizeAxis];
        refreshPinned();
      }
      if (props && typeof props.onScroll === "function") props.onScroll(event);
      maybeEndReached();
    },
    onLayout(event) {
      const layout = event && event.nativeEvent && event.nativeEvent.layout;
      const size = layout && (horizontal ? layout.width : layout.height);
      if (isFiniteNumber(size)) state.metrics.layout = size;
      applyPending();
      if (props && typeof props.onLayout === "function") props.onLayout(event);
      maybeEndReached();
    },
    onContentSizeChange(width, height) {
      const size = horizontal ? width : height;
      if (isFiniteNumber(size)) state.metrics.content = size;
      applyPending();
      if (props && typeof props.onContentSizeChange === "function")
        props.onContentSizeChange(width, height);
      maybeEndReached();
    },
  };

  return {
    handle,
    handlers,
    // Callback ref for the inner ScrollView.
    scrollRef(node) {
      state.node = node || null;
      if (node) {
        readNodeMetrics();
        applyPending();
      }
    },
    // onLayout recorder for one item (or a whole grid row: pass
    // every data index the row holds).
    itemLayoutHandler(indices) {
      return (event) => {
        const layout = event && event.nativeEvent && event.nativeEvent.layout;
        if (!layout) return;
        const offset = horizontal ? layout.x : layout.y;
        const length = horizontal ? layout.width : layout.height;
        if (!isFiniteNumber(offset)) return;
        for (const index of indices)
          state.measured.set(index, {
            offset,
            length: isFiniteNumber(length) ? length : 0,
          });
      };
    },
    // alignItemsAtEnd: hug the end while content is short. Merged
    // after the caller's style so the prop wins over a stray
    // justifyContent; padding etc. from the caller survives.
    contentContainerStyle: alignItemsAtEnd
      ? [
          props && props.contentContainerStyle,
          { flexGrow: 1, justifyContent: "flex-end" },
        ]
      : props && props.contentContainerStyle,
  };
}

// ScrollView props shared by both list shims.
function listScrollViewProps(props, scroll) {
  return {
    ref: scroll.scrollRef,
    style: props && props.style,
    horizontal: !!(props && props.horizontal),
    contentContainerStyle: scroll.contentContainerStyle,
    onScroll: scroll.handlers.onScroll,
    onLayout: scroll.handlers.onLayout,
    onContentSizeChange: scroll.handlers.onContentSizeChange,
    onScrollBeginDrag: props && props.onScrollBeginDrag,
    onScrollEndDrag: props && props.onScrollEndDrag,
    onMomentumScrollBegin: props && props.onMomentumScrollBegin,
    onMomentumScrollEnd: props && props.onMomentumScrollEnd,
    scrollEventThrottle:
      props && props.scrollEventThrottle != null ? props.scrollEventThrottle : 16,
    refreshControl: props && props.refreshControl,
    showsHorizontalScrollIndicator: props && props.showsHorizontalScrollIndicator,
    showsVerticalScrollIndicator: props && props.showsVerticalScrollIndicator,
  };
}

// forwardRef when React has it (real React, test-stub-shims);
// plain function otherwise (minimal-React harnesses call the
// component directly and read ref from props, React 19 style).
function forwardRefCompat(render) {
  return typeof React.forwardRef === "function" ? React.forwardRef(render) : render;
}

module.exports = {
  useListScroll,
  listScrollViewProps,
  renderComponentProp,
  withItemLayout,
  forwardRefCompat,
};
