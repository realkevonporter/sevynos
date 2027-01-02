// SevynOS — shared list scroll behaviour for the real LegendList
// implementation (legend-list.js, both renderer modes) and the reconciler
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
// Model: the list is one ScrollView; this hook owns everything
// scroll-shaped around it, including real windowed virtualization
// (2026-12-18, shim-replacement program): only the visible cells
// plus overscan are mounted, top/bottom spacer Views preserve the
// full content size, cell sizes come from getItemLayout, then
// measured onLayout sizes cached by key, then estimatedItemSize,
// then the measured average. The host has no recycling cells, so
// cells unmount/mount as the window moves (keys stay stable);
// recycleItems therefore cannot pool native views — it warns
// once instead of pretending. Sticky headers are likewise not
// implemented and warn once when requested. This hook owns:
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
//     renderer; the LegendList module reads it off the shim's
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
//     onStartReached mirrors it at the visual start.
//   - viewability: onViewableItemsChanged (itemVisiblePercent-
//     Threshold / viewAreaCoveragePercentThreshold, minimumView-
//     Time, waitForInteraction) from the same metrics.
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
  const hasInitialIndex = !!(props && isFiniteNumber(props.initialScrollIndex));
  // Chat lists declare maintainVisibleContentPosition (Tokrah DM
  // passes boolean true, no alignItemsAtEnd) and expect to open
  // on the newest message. Treat maintain like the other
  // open-at-end declarations for the initial pin; an explicit
  // initialScrollIndex still wins.
  const opensAtEnd = (alignItemsAtEnd || inverted || maintain) && !hasInitialIndex;

  const stateRef = React.useRef(null);
  if (stateRef.current == null) {
    stateRef.current = {
      node: null,
      metrics: { offset: 0, layout: 0, content: 0 },
      // True while the viewport sits at/near the visual bottom.
      // Starts pinned when the list declares it opens at the end
      // (chat: alignItemsAtEnd / inverted / maintain), so the
      // first async history load lands on the newest message.
      pinned: opensAtEnd,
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
      // Initial pin stays armed through async history load and
      // cell measurement: content growth re-pins, and a stale
      // host onScroll at offset 0 cannot clear pinned before
      // the pin lands. Released by a user drag, or after a
      // quiet period with no further growth (see settle timer).
      initialPinActive: opensAtEnd,
      initialPinTimer: null,
      initialPinConfirmed: false,
      userDragged: false,
      // Virtualization: measured cell lengths by cell key (survive
      // prepends, unlike index-keyed measurements), separator and
      // header lengths, last window range/total for change ticks.
      sizesByKey: new Map(),
      measuredSizeSum: 0,
      measuredSizeCount: 0,
      separatorSize: 0,
      headerSize: 0,
      windowStart: -1,
      windowEnd: -1,
      windowTotal: -1,
      startReachedForLength: -1,
      viewable: new Map(), // key -> entry currently reported
      pendingViewable: new Map(), // key -> {entry, timer}
      interacted: false,
      warned: new Set(),
      prevContentSize: 0,
      // Scroll smoothness (2026-12-30): cached cell layout (the
      // O(n) recompute per scroll event was the JS jank source on
      // long lists), scroll velocity for directional overscan,
      // mounted-window batching state, coalesced size updates.
      layoutCache: null,
      sizesVersion: 0,
      velocity: 0, // px/ms along axis, EMA
      lastScrollOffset: null,
      lastScrollT: 0,
      mountedStart: -1,
      mountedEnd: -1,
      batchTimer: null,
      sizeUpdateQueued: false,
      // Separate-models completion (2026-12-30): LegendList
      // recycling pool (slot keys reused per item type so host
      // views are rebound, not remounted), separator highlight
      // state, per-pair viewability, sticky header tracking.
      recycleSlots: new Map(), // cellKey -> slotKey
      recycleFree: new Map(), // type -> [slotKey]
      recycleCounter: 0,
      highlighted: new Set(),
      separatorProps: new Map(),
      viewablePairs: new Map(), // pairIndex -> {viewable,pending}
      stickyCellKey: null,
    };
  }
  const state = stateRef.current;

  // Window changes re-render through a tick state. Guarded like
  // useEffect/useImperativeHandle below: the single-slot
  // minimal-React harness has no useState, and its lists are
  // small enough to render whole anyway.
  let setWindowTick = null;
  if (typeof React.useState === "function") {
    const tickState = React.useState(0);
    setWindowTick = tickState[1];
  }
  const requestRender = () => {
    if (setWindowTick) setWindowTick((t) => t + 1);
  };
  const warnOnce = (name, message) => {
    if (state.warned.has(name)) return;
    state.warned.add(name);
    if (typeof console !== "undefined" && console.warn) console.warn(message);
  };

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
  const refreshPinned = (fromHost) => {
    if (state.metrics.content <= 0 || state.metrics.layout <= 0) return;
    // While the initial pin is armed and the user has not
    // dragged, a scroll event reporting far-from-bottom is the
    // host's stale pre-pin offset, not the user reading
    // history — it must not clear pinned (2026-12-21 GF65:
    // chat opened on old messages and never followed).
    if (state.initialPinActive && !state.userDragged) {
      if (distanceFromBottom() <= nearBottomThreshold()) {
        state.pinned = true;
        if (fromHost) state.initialPinConfirmed = true;
        return;
      }
      // Once the host has confirmed the pin landed, a later
      // far-from-bottom scroll is the user (wheel/trackpad
      // fires no drag-begin): release and honour it.
      if (!state.initialPinConfirmed) return;
      releaseInitialPin();
    }
    state.pinned = distanceFromBottom() <= nearBottomThreshold();
  };
  const settleInitialPin = () => {
    state.initialPinTimer = null;
    state.initialPinActive = false;
    // Never confirmed by the host: the recorded offset may be
    // the stale pre-pin 0, so keep pinned (the pin scroll was
    // issued) instead of trusting it.
    if (state.initialPinConfirmed) refreshPinned();
    else state.pinned = true;
  };
  const armInitialPinSettle = () => {
    if (!state.initialPinActive || state.userDragged) return;
    if (typeof setTimeout !== "function") return;
    if (state.initialPinTimer != null && typeof clearTimeout === "function")
      clearTimeout(state.initialPinTimer);
    state.initialPinTimer = setTimeout(settleInitialPin, 750);
    if (state.initialPinTimer && typeof state.initialPinTimer.unref === "function")
      state.initialPinTimer.unref();
  };
  const releaseInitialPin = () => {
    state.initialPinActive = false;
    if (state.initialPinTimer != null && typeof clearTimeout === "function")
      clearTimeout(state.initialPinTimer);
    state.initialPinTimer = null;
  };

  // ---- virtualization window -----------------------------------
  // Cells are the mountable units in visual order (one item, one
  // grid row, or one section header/item/footer), built by the
  // component and passed as options.cells. Each cell:
  // {key, indices:[dataIndex...], viewableItems:[{item,index,key}],
  //  estimatedSize?}. Sizes resolve getItemLayout > measured by
  // key > cell estimate > estimatedItemSize > measured average >
  // 100. A cell's size includes its trailing separator (except
  // the final cell) so spacer math matches rendered height.
  const cells = () => opts.cells || [];
  const initialNumToRender = () =>
    props && isFiniteNumber(props.initialNumToRender) && props.initialNumToRender > 0
      ? Math.floor(props.initialNumToRender)
      : 10;
  const cellLength = (cell) => {
    if (props && typeof props.getItemLayout === "function" && cell.indices.length) {
      const layout = props.getItemLayout(props.data, cell.indices[0]);
      if (layout && isFiniteNumber(layout.length) && layout.length > 0)
        return layout.length;
    }
    const measured = state.sizesByKey.get(cell.key);
    if (isFiniteNumber(measured) && measured > 0) return measured;
    if (isFiniteNumber(cell.estimatedSize) && cell.estimatedSize >= 0)
      return cell.estimatedSize;
    if (props && isFiniteNumber(props.estimatedItemSize) && props.estimatedItemSize > 0)
      return props.estimatedItemSize;
    if (state.measuredSizeCount > 0)
      return state.measuredSizeSum / state.measuredSizeCount;
    return 100;
  };
  const computeLayout = () => {
    const list = cells();
    const cache = state.layoutCache;
    if (
      cache &&
      cache.sizesVersion === state.sizesVersion &&
      cache.separatorSize === state.separatorSize &&
      cache.count === list.length &&
      cache.estimatedItemSize === (props && props.estimatedItemSize) &&
      cache.keys.length === keys.length &&
      cache.keys.every((k, i) => k === keys[i])
    )
      return cache.layout;
    const sizes = new Array(list.length);
    const offsets = new Array(list.length);
    let total = 0;
    for (let i = 0; i < list.length; i++) {
      offsets[i] = total;
      const size = cellLength(list[i]) + (i < list.length - 1 ? state.separatorSize : 0);
      sizes[i] = size;
      total += size;
    }
    const layout = { sizes, offsets, total };
    state.layoutCache = {
      sizesVersion: state.sizesVersion,
      separatorSize: state.separatorSize,
      count: list.length,
      estimatedItemSize: props && props.estimatedItemSize,
      keys: keys.slice(),
      layout,
    };
    return layout;
  };
  // First cell whose end is past `pos` (binary search over the
  // cached offsets — window math must not scan every cell on
  // every scroll event).
  const firstCellEndingAfter = (layout, pos) => {
    let lo = 0;
    let hi = layout.offsets.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (layout.offsets[mid] + layout.sizes[mid] > pos) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };
  const firstCellStartingAtOrAfter = (layout, pos) => {
    let lo = 0;
    let hi = layout.offsets.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (layout.offsets[mid] >= pos) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };
  const cellIndexForDataIndex = (index) => {
    const list = cells();
    for (let i = 0; i < list.length; i++)
      if (list[i].indices.indexOf(index) >= 0) return i;
    return -1;
  };
  const computeWindow = () => {
    const list = cells();
    const count = list.length;
    if (count === 0)
      return {
        start: 0,
        end: 0,
        topSpacer: 0,
        bottomSpacer: 0,
        totalSize: 0,
        virtualized: false,
      };
    const layout = computeLayout();
    const initial = initialNumToRender();
    if ((props && props.disableVirtualization) || count <= initial) {
      return {
        start: 0,
        end: count,
        topSpacer: 0,
        bottomSpacer: 0,
        totalSize: layout.total,
        virtualized: false,
      };
    }
    const viewport = state.metrics.layout;
    let start;
    let end;
    if (viewport <= 0) {
      // No layout yet: mount the initial batch anchored where the
      // list opens (initial index, else end for chat, else start).
      let anchorCell = 0;
      if (props && isFiniteNumber(props.initialScrollIndex)) {
        const found = cellIndexForDataIndex(props.initialScrollIndex);
        if (found >= 0) anchorCell = found;
      } else if (opensAtEnd) {
        anchorCell = count - initial;
      }
      start = Math.max(0, Math.min(anchorCell, count - initial));
      end = Math.min(count, start + initial);
    } else {
      let offset = state.metrics.offset;
      if (!state.initialApplied && opensAtEnd && state.pinned)
        offset = Math.max(0, layout.total - viewport);
      const overscan =
        props && isFiniteNumber(props.drawDistance) && props.drawDistance >= 0
          ? props.drawDistance
          : props && isFiniteNumber(props.windowSize) && props.windowSize > 0
            ? Math.max(0, (props.windowSize - 1) / 2) * viewport
            : 1.25 * viewport;
      // Directional overscan: a fling needs cells ahead of the
      // motion, not behind it. Split the overscan budget by
      // velocity (px/ms): fast scroll puts most ahead, rest is
      // symmetric. Explicit drawDistance/windowSize keep their
      // total budget, just distributed.
      const speed = Math.min(1, Math.abs(state.velocity) / 2);
      const aheadShare = 0.5 + 0.4 * speed;
      const ahead = overscan * 2 * aheadShare;
      const behind = overscan * 2 * (1 - aheadShare);
      const movingDown = state.velocity >= 0;
      const low = offset - (movingDown ? behind : ahead);
      const high = offset + viewport + (movingDown ? ahead : behind);
      start = firstCellEndingAfter(layout, low);
      end = firstCellStartingAtOrAfter(layout, high);
      if (start >= count) start = Math.max(0, count - initial);
      if (end <= start) end = Math.min(count, start + initial);
      // Tiny cells: never mount fewer than the initial batch.
      if (end - start < initial) {
        end = Math.min(count, start + initial);
        start = Math.max(0, end - initial);
      }
      // Batched mounting (maxToRenderPerBatch /
      // updateCellsBatchingPeriod): visible cells always mount
      // immediately (no blanks); overscan beyond them fills in
      // batches so one commit never mounts a whole fling's worth
      // of new cells at once — that single-commit mount storm
      // was a frame-drop source on every list.
      const visibleStart = firstCellEndingAfter(layout, offset);
      const visibleEnd = Math.max(
        visibleStart,
        firstCellStartingAtOrAfter(layout, offset + viewport),
      );
      const batch =
        props &&
        isFiniteNumber(props.maxToRenderPerBatch) &&
        props.maxToRenderPerBatch > 0
          ? Math.floor(props.maxToRenderPerBatch)
          : 10;
      const period =
        props &&
        isFiniteNumber(props.updateCellsBatchingPeriod) &&
        props.updateCellsBatchingPeriod >= 0
          ? props.updateCellsBatchingPeriod
          : 16;
      const now = typeof Date !== "undefined" && Date.now ? Date.now() : 0;
      const mountedValid =
        state.mountedStart >= 0 &&
        state.mountedEnd > state.mountedStart &&
        state.mountedEnd <= count;
      const visibleCovered =
        mountedValid &&
        state.mountedStart <= visibleStart &&
        state.mountedEnd >= visibleEnd;
      const batchDue = !state.lastBatchExpandT || now - state.lastBatchExpandT >= period;
      if (!visibleCovered || batchDue) {
        let mStart = visibleCovered ? state.mountedStart : visibleStart;
        let mEnd = visibleCovered ? state.mountedEnd : visibleEnd;
        // Shrink toward target immediately (unmount is cheap);
        // expand toward target by at most `batch` cells.
        mStart = Math.max(mStart, start);
        mEnd = Math.min(mEnd, end);
        if (mStart > visibleStart) mStart = visibleStart;
        if (mEnd < visibleEnd) mEnd = visibleEnd;
        let budget = batch;
        const expandDown = Math.min(end - mEnd, budget);
        mEnd += Math.max(0, expandDown);
        budget -= Math.max(0, expandDown);
        const expandUp = Math.min(mStart - start, budget);
        mStart -= Math.max(0, expandUp);
        state.mountedStart = mStart;
        state.mountedEnd = mEnd;
        state.lastBatchExpandT = now;
      }
      start = state.mountedStart;
      end = state.mountedEnd;
      if (start > visibleStart) start = visibleStart;
      if (end < visibleEnd) end = visibleEnd;
      // Overscan still filling: schedule the next batch.
      if (
        (start > firstCellEndingAfter(layout, low) ||
          end < firstCellStartingAtOrAfter(layout, high)) &&
        !state.batchTimer &&
        typeof setTimeout === "function"
      ) {
        state.batchTimer = setTimeout(() => {
          state.batchTimer = null;
          state.lastBatchExpandT = 0;
          requestRender();
        }, period);
        if (state.batchTimer && typeof state.batchTimer.unref === "function")
          state.batchTimer.unref();
      }
    }
    const topSpacer = layout.offsets[start] || 0;
    const bottomSpacer = layout.total - (layout.offsets[end - 1] + layout.sizes[end - 1]);
    return {
      start,
      end,
      topSpacer,
      bottomSpacer: Math.max(0, bottomSpacer),
      totalSize: layout.total,
      virtualized: true,
    };
  };

  // ---- viewability ---------------------------------------------
  const viewabilityPairs = () => {
    const pairs = props && props.viewabilityConfigCallbackPairs;
    if (Array.isArray(pairs) && pairs.length > 0)
      return pairs.map((pair) => ({
        config: (pair && pair.viewabilityConfig) || {},
        callback: pair && pair.onViewableItemsChanged,
      }));
    return [
      {
        config: (props && props.viewabilityConfig) || {},
        callback: props && props.onViewableItemsChanged,
      },
    ];
  };
  const checkViewabilityPair = (pairIndex, config, callback) => {
    if (typeof callback !== "function") return;
    if (config.waitForInteraction && !state.interacted) return;
    const viewport = state.metrics.layout;
    if (viewport <= 0) return;
    let pairState = state.viewablePairs.get(pairIndex);
    if (!pairState) {
      pairState = { viewable: new Map(), pending: new Map() };
      state.viewablePairs.set(pairIndex, pairState);
    }
    const offset = state.metrics.offset;
    const layout = computeLayout();
    const list = cells();
    const nowViewable = new Map();
    const viewStart = firstCellEndingAfter(layout, offset - state.headerSize);
    const viewEnd = firstCellStartingAtOrAfter(
      layout,
      offset + viewport - state.headerSize,
    );
    for (let i = viewStart; i < Math.min(viewEnd, list.length); i++) {
      const cellStart = layout.offsets[i] + state.headerSize;
      const cellEnd = cellStart + layout.sizes[i];
      const visible = Math.min(cellEnd, offset + viewport) - Math.max(cellStart, offset);
      if (visible <= 0) continue;
      const percent = isFiniteNumber(config.viewAreaCoveragePercentThreshold)
        ? (visible / viewport) * 100
        : (visible / Math.max(1, layout.sizes[i])) * 100;
      const threshold = isFiniteNumber(config.viewAreaCoveragePercentThreshold)
        ? config.viewAreaCoveragePercentThreshold
        : isFiniteNumber(config.itemVisiblePercentThreshold)
          ? config.itemVisiblePercentThreshold
          : 50;
      if (percent < threshold) continue;
      for (const entry of list[i].viewableItems || [])
        nowViewable.set(entry.key, {
          item: entry.item,
          index: entry.index,
          key: entry.key,
          isViewable: true,
        });
    }
    const minimumViewTime =
      isFiniteNumber(config.minimumViewTime) && config.minimumViewTime > 0
        ? config.minimumViewTime
        : 0;
    const changed = [];
    for (const [key, entry] of pairState.viewable) {
      if (!nowViewable.has(key)) {
        changed.push(Object.assign({}, entry, { isViewable: false }));
        pairState.viewable.delete(key);
      }
    }
    for (const [key, pending] of pairState.pending) {
      if (!nowViewable.has(key)) {
        if (typeof clearTimeout === "function") clearTimeout(pending.timer);
        pairState.pending.delete(key);
      }
    }
    for (const [key, entry] of nowViewable) {
      if (pairState.viewable.has(key) || pairState.pending.has(key)) continue;
      if (minimumViewTime > 0 && typeof setTimeout === "function") {
        const timer = setTimeout(() => {
          pairState.pending.delete(key);
          pairState.viewable.set(key, entry);
          callback({
            viewableItems: Array.from(pairState.viewable.values()),
            changed: [entry],
          });
        }, minimumViewTime);
        if (timer && typeof timer.unref === "function") timer.unref();
        pairState.pending.set(key, { entry, timer });
      } else {
        pairState.viewable.set(key, entry);
        changed.push(entry);
      }
    }
    if (changed.length > 0)
      callback({
        viewableItems: Array.from(pairState.viewable.values()),
        changed,
      });
  };
  const checkViewability = () => {
    viewabilityPairs().forEach((pair, i) =>
      checkViewabilityPair(i, pair.config, pair.callback),
    );
  };

  // Recompute the window after metrics/size changes; tick a
  // re-render only when the mounted range or total size moved.
  const maybeWindowUpdate = () => {
    const win = computeWindow();
    const rangeChanged = win.start !== state.windowStart || win.end !== state.windowEnd;
    const totalChanged =
      win.virtualized && Math.abs(win.totalSize - state.windowTotal) > 1;
    state.windowStart = win.start;
    state.windowEnd = win.end;
    state.windowTotal = win.totalSize;
    if (rangeChanged || totalChanged) requestRender();
    checkViewability();
    return win;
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
    // Mount the destination window now, not after the scroll
    // settles — scrollToIndex into unmounted territory must not
    // land on spacer blank.
    maybeWindowUpdate();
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
    const cellIndex = cellIndexForDataIndex(index);
    if (cellIndex >= 0 && cells().length > 0) {
      const layout = computeLayout();
      return {
        offset: layout.offsets[cellIndex] + state.headerSize,
        length: layout.sizes[cellIndex],
      };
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
    flashScrollIndicators() {
      const node = state.node;
      if (node && typeof node.flashScrollIndicators === "function") {
        node.flashScrollIndicators();
        return;
      }
      // Host has no flash verb: force indicators visible briefly
      // via the ScrollView props (listScrollViewProps reads this).
      state.flashIndicatorsUntil = Date.now() + 1200;
      requestRender();
      if (typeof setTimeout === "function") {
        const t = setTimeout(() => requestRender(), 1250);
        if (t && typeof t.unref === "function") t.unref();
      }
    },
    recordInteraction() {
      state.interacted = true;
      checkViewability();
    },
    getNativeScrollRef: () => state.node,
    getScrollResponder: () => ({
      scrollTo: (params) => {
        const p = params || {};
        scrollToVisual(horizontal ? p.x || 0 : p.y || 0, p.animated !== false);
      },
      scrollToEnd: (params) => handle.scrollToEnd(params),
      flashScrollIndicators: () => handle.flashScrollIndicators(),
      getScrollableNode: () => state.node,
      getNativeScrollRef: () => state.node,
    }),
    getScrollableNode: () => state.node,
    getState: () => ({
      start: state.windowStart,
      end: state.windowEnd,
      startBuffered: state.windowStart,
      endBuffered: state.windowEnd,
      totalLength: state.windowTotal,
      scroll: state.metrics.offset,
      scrollLength: state.metrics.layout,
      contentLength: state.metrics.content,
      isAtEnd: state.metrics.content > 0 && distanceFromBottom() <= nearBottomThreshold(),
      isAtStart: state.metrics.offset <= 0,
    }),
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
      state.pinned = opensAtEnd;
      state.initialPinActive = opensAtEnd;
      state.initialPinConfirmed = false;
      state.userDragged = false;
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
    if (distanceFromEnd > layout * threshold) {
      // Scrolled away: re-arm so returning to the end refires
      // (RN semantics; previously once per data length forever).
      state.endReachedForLength = -1;
      return;
    }
    if (state.endReachedForLength === dataLength) return;
    state.endReachedForLength = dataLength;
    props.onEndReached({ distanceFromEnd });
  };

  const maybeStartReached = () => {
    if (!props || typeof props.onStartReached !== "function") return;
    const { offset, layout, content } = state.metrics;
    if (![offset, layout, content].every(isFiniteNumber)) return;
    if (content <= 0 || layout <= 0) return;
    const threshold =
      isFiniteNumber(props.onStartReachedThreshold) && props.onStartReachedThreshold >= 0
        ? props.onStartReachedThreshold
        : 0.5;
    if (offset > layout * threshold) {
      state.startReachedForLength = -1;
      return;
    }
    if (state.startReachedForLength === dataLength) return;
    state.startReachedForLength = dataLength;
    props.onStartReached({ distanceFromStart: offset });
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
      } else if (opensAtEnd) {
        scrollToVisualEnd(false);
        armInitialPinSettle();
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
    maybeWindowUpdate();
    maybeEndReached();
    maybeStartReached();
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
        refreshPinned(true);
        // Velocity EMA (px/ms) for directional overscan.
        const nowMs = typeof Date !== "undefined" && Date.now ? Date.now() : 0;
        if (state.lastScrollOffset != null && nowMs > state.lastScrollT) {
          const dt = Math.max(1, nowMs - state.lastScrollT);
          const sample = (state.metrics.offset - state.lastScrollOffset) / dt;
          state.velocity = state.velocity * 0.7 + sample * 0.3;
        }
        state.lastScrollOffset = state.metrics.offset;
        state.lastScrollT = nowMs;
      }
      state.interacted = true;
      maybeWindowUpdate();
      if (stickyCellIndices().length) requestRender();
      if (props && typeof props.onScroll === "function") props.onScroll(event);
      maybeEndReached();
      maybeStartReached();
    },
    onLayout(event) {
      const layout = event && event.nativeEvent && event.nativeEvent.layout;
      const size = layout && (horizontal ? layout.width : layout.height);
      if (isFiniteNumber(size)) state.metrics.layout = size;
      applyPending();
      if (props && typeof props.onLayout === "function") props.onLayout(event);
      maybeEndReached();
      maybeStartReached();
    },
    onScrollBeginDrag(event) {
      // A real user drag releases the initial pin: from here
      // onScroll decides pinned (reading history must not be
      // yanked by later appends/growth).
      state.userDragged = true;
      releaseInitialPin();
      refreshPinned();
      if (props && typeof props.onScrollBeginDrag === "function")
        props.onScrollBeginDrag(event);
    },
    onContentSizeChange(width, height) {
      const size = horizontal ? width : height;
      const prevSize = state.prevContentSize;
      if (isFiniteNumber(size)) {
        state.metrics.content = size;
        state.prevContentSize = size;
      }
      applyPending();
      // Virtualized spacer totals converge as cells measure; if
      // the user is pinned to the end, follow the size change so
      // no blank gap opens under the newest item.
      if (
        isFiniteNumber(size) &&
        size !== prevSize &&
        state.initialApplied &&
        state.pinned &&
        distanceFromBottom() > 1 &&
        (maintain || alignItemsAtEnd || inverted)
      ) {
        // Includes the first real content size (prevSize 0):
        // async history landing after the initial pin must
        // re-pin to the newest message, not leave the viewport
        // wherever the stale metrics put it.
        scrollToVisualEnd(false);
        if (state.initialPinActive) armInitialPinSettle();
      }
      if (props && typeof props.onContentSizeChange === "function")
        props.onContentSizeChange(width, height);
      maybeEndReached();
      maybeStartReached();
    },
  };

  // ---- sticky headers ------------------------------------------
  // FlatList stickyHeaderIndices (data indices) and SectionList
  // stickySectionHeadersEnabled (header cells). The component
  // renders the active sticky cell again as an absolute overlay
  // sibling outside the ScrollView (host has no position:sticky;
  // an absolute child inside a ScrollView scrolls away), pushed
  // off by the next sticky cell approaching. In-flow copy keeps
  // its height so content size never changes.
  const stickyCellIndices = () => {
    const list = cells();
    const out = [];
    if (props && Array.isArray(props.stickyHeaderIndices)) {
      for (const dataIndex of props.stickyHeaderIndices) {
        const ci = cellIndexForDataIndex(dataIndex);
        if (ci >= 0) out.push(ci);
      }
    }
    if (props && props.stickySectionHeadersEnabled) {
      list.forEach((cell, i) => {
        if (cell.kind === "header") out.push(i);
      });
    }
    return out.sort((a, b) => a - b);
  };
  const computeSticky = () => {
    const indices = stickyCellIndices();
    if (!indices.length || state.metrics.layout <= 0) return null;
    const layout = computeLayout();
    const offset = state.metrics.offset - state.headerSize;
    let active = -1;
    for (const ci of indices) {
      if (layout.offsets[ci] <= offset) active = ci;
      else break;
    }
    if (active < 0) return null;
    const size = layout.sizes[active];
    let translate = 0;
    const next = indices.find((ci) => ci > active);
    if (next != null) {
      const gap = layout.offsets[next] - offset;
      if (gap < size) translate = gap - size; // push-off
    }
    return { cellIndex: active, cell: cells()[active], size, translate };
  };

  // ---- LegendList recycling pool -------------------------------
  // recycleItems: cells leaving the window return their slot key
  // to a per-type pool; entering cells reuse a slot, so React
  // rebinds the same host view to the new item instead of
  // unmount/mount (LegendList's model; FlatList does not do this).
  const recycleEnabled = () =>
    opts.model === "legend" && !(props && props.recycleItems === false);
  const cellType = (cell) => {
    if (props && typeof props.getItemType === "function" && cell.entries.length)
      return String(props.getItemType(cell.entries[0].item, cell.entries[0].index));
    return cell.kind || "item";
  };
  const beginRecyclePass = (windowCells) => {
    if (!recycleEnabled()) return;
    const live = new Set(windowCells.map((c) => c.key));
    for (const [key, slot] of Array.from(state.recycleSlots)) {
      if (!live.has(key)) {
        state.recycleSlots.delete(key);
        const type = slot.type;
        if (!state.recycleFree.has(type)) state.recycleFree.set(type, []);
        state.recycleFree.get(type).push(slot.key);
      }
    }
  };
  const recycleKeyFor = (cell) => {
    if (!recycleEnabled()) return cell.key;
    const existing = state.recycleSlots.get(cell.key);
    if (existing) return existing.key;
    const type = cellType(cell);
    const free = state.recycleFree.get(type);
    const key =
      free && free.length ? free.pop() : "recycle-" + type + "-" + state.recycleCounter++;
    state.recycleSlots.set(cell.key, { key, type });
    return key;
  };

  // ---- separators (RN highlight/updateProps semantics) ---------
  const separatorsFor = (cell) => ({
    highlight: () => {
      if (!state.highlighted.has(cell.key)) {
        state.highlighted.add(cell.key);
        requestRender();
      }
    },
    unhighlight: () => {
      if (state.highlighted.delete(cell.key)) requestRender();
    },
    updateProps: (select, newProps) => {
      state.separatorProps.set(cell.key + ":" + select, newProps || {});
      requestRender();
    },
  });

  const win = computeWindow();
  state.windowStart = win.start;
  state.windowEnd = win.end;
  state.windowTotal = win.totalSize;

  return {
    handle,
    handlers,
    window: win,
    sticky: computeSticky(),
    beginRecyclePass,
    recycleKeyFor,
    separatorsFor,
    isHighlighted: (cell) => state.highlighted.has(cell.key),
    separatorPropsFor: (cell, select) =>
      state.separatorProps.get(cell.key + ":" + select) || {},
    metrics: state.metrics,
    get flashIndicatorsUntil() {
      return state.flashIndicatorsUntil || 0;
    },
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
    itemLayoutHandler(indices, cellKey) {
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
        if (cellKey != null && isFiniteNumber(length) && length > 0) {
          const prev = state.sizesByKey.get(cellKey);
          if (prev !== length) {
            state.sizesByKey.set(cellKey, length);
            state.sizesVersion++;
            if (isFiniteNumber(prev)) {
              state.measuredSizeSum += length - prev;
            } else {
              state.measuredSizeSum += length;
              state.measuredSizeCount += 1;
            }
            // Coalesce: a batch of cells measuring in one commit
            // must not each trigger a window recompute + render.
            if (!state.sizeUpdateQueued) {
              state.sizeUpdateQueued = true;
              const run = () => {
                state.sizeUpdateQueued = false;
                maybeWindowUpdate();
              };
              if (typeof queueMicrotask === "function") queueMicrotask(run);
              else if (typeof setTimeout === "function") setTimeout(run, 0);
              else run();
            }
          }
        }
      };
    },
    // Header length feeds scrollToIndex/viewability offsets
    // (cell offsets are list-space, measured offsets are not).
    headerLayoutHandler(event) {
      const layout = event && event.nativeEvent && event.nativeEvent.layout;
      if (!layout) return;
      const length = horizontal ? layout.width : layout.height;
      if (isFiniteNumber(length) && length !== state.headerSize) {
        state.headerSize = length;
        checkViewability();
      }
    },
    separatorLayoutHandler(event) {
      const layout = event && event.nativeEvent && event.nativeEvent.layout;
      if (!layout) return;
      const length = horizontal ? layout.width : layout.height;
      if (isFiniteNumber(length) && length !== state.separatorSize) {
        state.separatorSize = length;
        state.sizesVersion++;
        maybeWindowUpdate();
      }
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

// ScrollView props shared by both list implementations.
// maintainVisibleContentPosition MUST reach the host ScrollView:
// the Fabric host anchors MVCP scroll views itself (pin-to-end
// when near the bottom, anchor-cell shift on prepend —
// sevyn-mount.cc), and dropping the prop here (the pre-2026-12-21
// bug, alongside the host dropping scrollTo commands) meant no
// layer ever anchored Tokrah chat. LegendList/Tokrah pass boolean
// true or {autoscrollToBottomThreshold}; the vendored ScrollView
// prop shape is {minIndexForVisible, autoscrollToTopThreshold}, so
// normalize instead of forwarding a boolean the Fabric props
// parser cannot read. contentOffset forwards as-is (host applies
// it on change).
function normalizedMaintainVisibleContentPosition(props) {
  const mvcp = props && props.maintainVisibleContentPosition;
  if (!mvcp) return undefined;
  const out = { minIndexForVisible: 0 };
  if (typeof mvcp === "object") {
    if (isFiniteNumber(mvcp.minIndexForVisible))
      out.minIndexForVisible = mvcp.minIndexForVisible;
    const threshold = isFiniteNumber(mvcp.autoscrollToTopThreshold)
      ? mvcp.autoscrollToTopThreshold
      : isFiniteNumber(mvcp.autoscrollToBottomThreshold) &&
          mvcp.autoscrollToBottomThreshold > 1
        ? mvcp.autoscrollToBottomThreshold
        : null;
    if (threshold != null) out.autoscrollToTopThreshold = threshold;
  }
  return out;
}

const LIST_ONLY_PROPS = new Set([
  "data",
  "sections",
  "renderItem",
  "renderSectionHeader",
  "renderSectionFooter",
  "keyExtractor",
  "getItem",
  "getItemCount",
  "getItemLayout",
  "extraData",
  "initialNumToRender",
  "maxToRenderPerBatch",
  "windowSize",
  "drawDistance",
  "updateCellsBatchingPeriod",
  "disableVirtualization",
  "numColumns",
  "columnWrapperStyle",
  "inverted",
  "initialScrollIndex",
  "onEndReached",
  "onEndReachedThreshold",
  "onStartReached",
  "onStartReachedThreshold",
  "onViewableItemsChanged",
  "viewabilityConfig",
  "viewabilityConfigCallbackPairs",
  "ItemSeparatorComponent",
  "SectionSeparatorComponent",
  "ListHeaderComponent",
  "ListFooterComponent",
  "ListEmptyComponent",
  "ListHeaderComponentStyle",
  "ListFooterComponentStyle",
  "stickyHeaderIndices",
  "stickySectionHeadersEnabled",
  "CellRendererComponent",
  "renderScrollComponent",
  "onScrollToIndexFailed",
  "estimatedItemSize",
  "recycleItems",
  "getItemType",
  "alignItemsAtEnd",
  "refreshing",
  "onRefresh",
  "progressViewOffset",
  "ref",
  "children",
]);
function listScrollViewProps(props, scroll) {
  // Denylist forwarding (Wave E): every ScrollView prop the caller
  // passed reaches the host unless it is list-only; the explicit
  // entries below then override with normalized/internal values.
  const forwarded = {};
  if (props)
    for (const key of Object.keys(props))
      if (!LIST_ONLY_PROPS.has(key)) forwarded[key] = props[key];
  const flashing =
    scroll && scroll.flashIndicatorsUntil && scroll.flashIndicatorsUntil > Date.now();
  return Object.assign(forwarded, {
    maintainVisibleContentPosition: normalizedMaintainVisibleContentPosition(props),
    contentOffset: props && props.contentOffset,
    ref: scroll.scrollRef,
    style: props && props.style,
    horizontal: !!(props && props.horizontal),
    contentContainerStyle: scroll.contentContainerStyle,
    onScroll: scroll.handlers.onScroll,
    onLayout: scroll.handlers.onLayout,
    onContentSizeChange: scroll.handlers.onContentSizeChange,
    onScrollBeginDrag: scroll.handlers.onScrollBeginDrag,
    onScrollEndDrag: props && props.onScrollEndDrag,
    onMomentumScrollBegin: props && props.onMomentumScrollBegin,
    onMomentumScrollEnd: props && props.onMomentumScrollEnd,
    scrollEventThrottle:
      props && props.scrollEventThrottle != null ? props.scrollEventThrottle : 16,
    refreshControl: props && props.refreshControl,
    showsHorizontalScrollIndicator: props && props.showsHorizontalScrollIndicator,
    showsVerticalScrollIndicator: props && props.showsVerticalScrollIndicator,
    pagingEnabled: props && props.pagingEnabled,
    snapToInterval: props && props.snapToInterval,
    snapToOffsets: props && props.snapToOffsets,
    snapToAlignment: props && props.snapToAlignment,
    snapToStart: props && props.snapToStart,
    snapToEnd: props && props.snapToEnd,
    decelerationRate: props && props.decelerationRate,
    disableIntervalMomentum: props && props.disableIntervalMomentum,
    keyboardShouldPersistTaps: props && props.keyboardShouldPersistTaps,
    keyboardDismissMode: props && props.keyboardDismissMode,
    scrollEnabled: props && props.scrollEnabled,
    bounces: props && props.bounces,
    alwaysBounceVertical: props && props.alwaysBounceVertical,
    alwaysBounceHorizontal: props && props.alwaysBounceHorizontal,
    overScrollMode: props && props.overScrollMode,
    nestedScrollEnabled: props && props.nestedScrollEnabled,
    removeClippedSubviews: props && props.removeClippedSubviews,
    directionalLockEnabled: props && props.directionalLockEnabled,
    contentInset: props && props.contentInset,
    contentInsetAdjustmentBehavior: props && props.contentInsetAdjustmentBehavior,
    automaticallyAdjustContentInsets: props && props.automaticallyAdjustContentInsets,
    indicatorStyle: props && props.indicatorStyle,
    scrollIndicatorInsets: props && props.scrollIndicatorInsets,
    testID: props && props.testID,
    onScrollEndDrag: props && props.onScrollEndDrag,
    showsVerticalScrollIndicator: flashing
      ? true
      : props && props.showsVerticalScrollIndicator,
    showsHorizontalScrollIndicator: flashing
      ? true
      : props && props.showsHorizontalScrollIndicator,
  });
}

// forwardRef when React has it (real React, test-stub-shims);
// plain function otherwise (minimal-React harnesses call the
// component directly and read ref from props, React 19 style).
function forwardRefCompat(render) {
  return typeof React.forwardRef === "function" ? React.forwardRef(render) : render;
}

// ---- cell building + window rendering (shared by every list) --
// Data cells in visual order: one cell per item, or one per grid
// row when numColumns > 1. Inverted lists reverse entry order
// (data[0] at the visual bottom).
function buildDataCells(props, data, keys) {
  const numColumns =
    props &&
    Number.isFinite(props.numColumns) &&
    props.numColumns > 1 &&
    !props.horizontal
      ? Math.floor(props.numColumns)
      : 1;
  const inverted = !!(props && props.inverted);
  const entries = Array.from({ length: data.length }, (_, index) => ({
    item: data[index],
    index,
  }));
  if (inverted) entries.reverse();
  const cells = [];
  if (numColumns > 1) {
    for (let start = 0; start < entries.length; start += numColumns) {
      const rowEntries = entries.slice(start, start + numColumns);
      cells.push({
        key: "row-" + keys[rowEntries[0].index],
        indices: rowEntries.map((entry) => entry.index),
        entries: rowEntries,
        viewableItems: rowEntries.map((entry) => ({
          item: entry.item,
          index: entry.index,
          key: keys[entry.index],
        })),
      });
    }
  } else {
    for (const entry of entries) {
      cells.push({
        key: keys[entry.index],
        indices: [entry.index],
        entries: [entry],
        viewableItems: [{ item: entry.item, index: entry.index, key: keys[entry.index] }],
      });
    }
  }
  return { cells, numColumns };
}

// Section cells: header / item / footer units in render order.
// Item cells carry their flat index (scrollToLocation space);
// headers/footers estimate at 48 until measured.
function buildSectionCells(sections, props) {
  const cells = [];
  const keys = [];
  let flat = 0;
  const keyExtractor = props && props.keyExtractor;
  (sections || []).forEach((section, si) => {
    cells.push({
      key: `h${si}`,
      kind: "header",
      section,
      sectionIndex: si,
      indices: [],
      entries: [],
      viewableItems: [],
      estimatedSize: 48,
    });
    ((section && section.data) || []).forEach((item, index) => {
      const key = keyExtractor
        ? String(keyExtractor(item, index, section))
        : item != null && item.key != null
          ? String(item.key)
          : item != null && item.id != null
            ? String(item.id)
            : `i${si}-${index}`;
      keys.push(key);
      cells.push({
        key,
        kind: "item",
        section,
        sectionIndex: si,
        item,
        index,
        flatIndex: flat,
        indices: [flat],
        entries: [{ item, index }],
        viewableItems: [{ item, index: flat, key }],
      });
      flat += 1;
    });
    cells.push({
      key: `f${si}`,
      kind: "footer",
      section,
      sectionIndex: si,
      indices: [],
      entries: [],
      viewableItems: [],
      estimatedSize: 0,
    });
  });
  if (props && props.inverted) cells.reverse();
  return { cells, keys, itemCount: flat };
}

// Render only the window's cells, with spacer Views preserving
// the unmounted cells' size and ItemSeparatorComponent between
// cells (trailing separator of the last window cell included
// when more cells follow, matching the size math). ViewType is
// the RN View component (Fabric) or the "View" host string
// (reconciler).
function renderWindowedCells(
  scroll,
  cells,
  renderCell,
  renderSeparator,
  ViewType,
  horizontal,
) {
  const win = scroll.window;
  const out = [];
  const spacer = (size, key) =>
    size > 0
      ? React.createElement(ViewType, {
          key,
          style: horizontal
            ? { width: size, flexShrink: 0 }
            : { height: size, flexShrink: 0 },
        })
      : null;
  const top = spacer(win.topSpacer, "__sevyn_top_spacer");
  if (top) out.push(top);
  for (let i = win.start; i < win.end; i++) {
    out.push(renderCell(cells[i], i));
    if (renderSeparator && i < cells.length - 1) {
      const sep = renderSeparator(cells[i], cells[i + 1]);
      if (sep) out.push(sep);
    }
  }
  const bottom = spacer(win.bottomSpacer, "__sevyn_bottom_spacer");
  if (bottom) out.push(bottom);
  return out;
}

// ItemSeparatorComponent element for one cell, with its measured
// length feeding the size math. leadingItem follows RN.
function separatorElement(props, scroll, cell, nextCell) {
  const comp =
    props &&
    (cell.kind === "footer" && props.SectionSeparatorComponent
      ? props.SectionSeparatorComponent
      : props.ItemSeparatorComponent);
  if (!comp) return null;
  const leading =
    cell.entries && cell.entries.length
      ? cell.entries[cell.entries.length - 1].item
      : cell.section;
  const trailing =
    nextCell && nextCell.entries && nextCell.entries.length
      ? nextCell.entries[0].item
      : nextCell
        ? nextCell.section
        : undefined;
  const element =
    typeof comp === "object" && comp.$$typeof != null
      ? comp
      : React.createElement(
          comp,
          Object.assign(
            {
              leadingItem: leading,
              trailingItem: trailing,
              highlighted:
                typeof scroll.isHighlighted === "function"
                  ? scroll.isHighlighted(cell)
                  : false,
            },
            typeof scroll.separatorPropsFor === "function"
              ? scroll.separatorPropsFor(cell, "leading")
              : {},
          ),
        );
  return React.createElement(
    React.Fragment,
    { key: "sep-" + cell.key },
    withItemLayout(element, scroll.separatorLayoutHandler),
  );
}

// Header element with its length recorded for offset math.
function headerElement(props, scroll) {
  if (!props || !props.ListHeaderComponent) return null;
  const inner = withItemLayout(
    renderComponentProp(props.ListHeaderComponent),
    scroll.headerLayoutHandler,
  );
  if (!props.ListHeaderComponentStyle)
    return React.createElement(React.Fragment, null, inner);
  return React.createElement("View", { style: props.ListHeaderComponentStyle }, inner);
}
function footerElement(props) {
  if (!props || !props.ListFooterComponent) return null;
  const inner = renderComponentProp(props.ListFooterComponent);
  if (!props.ListFooterComponentStyle) return inner;
  return React.createElement("View", { style: props.ListFooterComponentStyle }, inner);
}

// Wrap a list ScrollView with its sticky overlay: wrapper View
// (flex:1, relative) + ScrollView + absolute overlay copy of the
// active sticky cell at the top, translated for push-off. No
// sticky active -> bare ScrollView (unchanged tree for lists
// that never asked).
function withStickyOverlay(
  scroll,
  scrollViewElement,
  renderStickyCell,
  ViewType,
  horizontal,
) {
  const sticky = scroll && scroll.sticky;
  if (!sticky || horizontal) return scrollViewElement;
  const overlay = React.createElement(
    ViewType,
    {
      key: "__sevyn_sticky_overlay",
      style: {
        position: "absolute",
        top: sticky.translate,
        left: 0,
        right: 0,
        zIndex: 10,
      },
      pointerEvents: "box-none",
    },
    renderStickyCell(sticky.cell),
  );
  return React.createElement(
    ViewType,
    { style: { flex: 1, position: "relative" } },
    scrollViewElement,
    overlay,
  );
}

module.exports = {
  withStickyOverlay,
  useListScroll,
  listScrollViewProps,
  renderComponentProp,
  withItemLayout,
  forwardRefCompat,
  buildDataCells,
  buildSectionCells,
  renderWindowedCells,
  separatorElement,
  headerElement,
  footerElement,
};
