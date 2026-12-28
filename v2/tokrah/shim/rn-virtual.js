"use strict";
// RN unstable virtual-collection exports (Track 4, 2026-12-28):
// unstable_VirtualArray, unstable_createVirtualCollectionView,
// unstable_VirtualColumn, unstable_VirtualColumnGenerator,
// unstable_VirtualRow, unstable_getScrollParent and
// unstable_DEFAULT_INITIAL_NUM_TO_RENDER. Real SevynOS-side
// implementations of the vendored semantics
// (src/private/components/virtualcollection), adapted to the
// reconciler: there is no native VirtualView intersection signal
// yet, so the spacer polls its own window rect against the
// nearest scroll parent's viewport (expanded one viewport in the
// scroll direction, the prerender threshold) and fires the same
// ModeChangeEvent the vendored generator consumes. Byte-identical
// copies in app-build/stubs + tokrah/shim (parity-tested).
function createRnVirtual(React, hooks) {
  const h = hooks || {};
  const DEFAULT_INITIAL_NUM_TO_RENDER = 7;
  // VirtualViewMode.Visible in the vendored enum (Prerender=1,
  // Hidden=2); the spacer only ever reports Visible, matching the
  // vendored VirtualCollectionView, which ignores Hidden.
  const MODE_VISIBLE = 0;

  function windowSize() {
    let size = null;
    try {
      size = typeof h.getWindowSize === "function" ? h.getWindowSize() : null;
    } catch (e) {
      size = null;
    }
    const width = size && Number(size.width) > 0 ? Number(size.width) : 800;
    const height = size && Number(size.height) > 0 ? Number(size.height) : 500;
    return { width, height };
  }
  function fallbackEstimated(axis) {
    const size = windowSize();
    return (axis === "row" ? size.width : size.height) / DEFAULT_INITIAL_NUM_TO_RENDER;
  }

  // VirtualArray: a VirtualCollection ({size, at}) over a copied
  // array. The copy is the point — later mutation of the input
  // must not change the collection (vendored semantics).
  function VirtualArray(input) {
    if (!(this instanceof VirtualArray)) return new VirtualArray(input);
    if (input == null) {
      throw new TypeError("VirtualArray: expected an array or array-like input");
    }
    let array;
    if (typeof input !== "string" && typeof input[Symbol.iterator] === "function") {
      array = [];
      const iterator = input[Symbol.iterator]();
      let step = iterator.next();
      while (!step.done) {
        array.push(step.value);
        step = iterator.next();
      }
    } else if (typeof input.length === "number") {
      array = Array.prototype.slice.call(input);
    } else {
      throw new TypeError("VirtualArray: expected an array or array-like input");
    }
    this.size = array.length;
    this.at = (index) => {
      if (
        typeof index !== "number" ||
        index % 1 !== 0 ||
        index < 0 ||
        index >= this.size
      ) {
        throw new RangeError(
          "Cannot get index " + index + " from a collection of size " + this.size,
        );
      }
      return array[index];
    };
  }

  // getScrollParent: nearest scrollable ancestor, including the
  // node itself; null when there is none (the root is not
  // implicitly scrollable). Accepts reconciler instances
  // ({type, parent}), DOM-shaped nodes ({nodeName, parentElement},
  // the vendored ReactNativeElement shape) and ref objects.
  function isScrollableNode(node) {
    if (!node || typeof node !== "object") return false;
    if (node.type === "ScrollView") return true;
    return node.nodeName === "RN:ScrollView" || node.nodeName === "ScrollView";
  }
  function getScrollParent(node) {
    let element =
      node &&
      typeof node === "object" &&
      "current" in node &&
      !node.type &&
      !node.nodeName
        ? node.current
        : node;
    const seen = new Set();
    while (element != null) {
      if (typeof element !== "object") {
        console.error(
          "Expected `element.parentElement` to be `?ReactNativeElement`, got: %s",
          element,
        );
        return null;
      }
      if (seen.has(element)) return null;
      seen.add(element);
      if (isScrollableNode(element)) return element;
      element =
        element.parentElement !== undefined ? element.parentElement : element.parent;
    }
    return null;
  }

  // Generators: initial batch + pagination estimate. next(event)
  // consumes a ModeChangeEvent ({target, targetRect,
  // thresholdRect}, optionally wrapped in nativeEvent) and returns
  // how many more items fill the threshold plus the refined spacer
  // style. Item size is estimated from up to the 3 previous items:
  // the vendored DOM sibling walk when the target carries it, else
  // measured sizes the collection view recorded from item layout,
  // else the window/7 fallback estimate.
  function makeGenerator(axis) {
    const posKey = axis === "row" ? "x" : "y";
    const sizeKey = axis === "row" ? "width" : "height";
    const edgeKey = axis === "row" ? "left" : "top";
    function spacerStyle(itemSize) {
      return (itemCount) => {
        const style = {};
        style[sizeKey] = Math.max(0, itemCount) * itemSize;
        return style;
      };
    }
    function estimateItemSize(event, target) {
      const explicit = axis === "row" ? event.itemWidth : event.itemHeight;
      if (Number(explicit) > 0) return Number(explicit);
      const measured = event.previousItemSizes;
      if (Array.isArray(measured) && measured.length > 0) {
        const last = measured
          .slice(-3)
          .map((entry) =>
            entry && typeof entry === "object" ? Number(entry[sizeKey]) : Number(entry),
          )
          .filter((s) => s > 0);
        if (last.length > 0) {
          return last.reduce((sum, s) => sum + s, 0) / last.length;
        }
      }
      if (
        target &&
        typeof target.getBoundingClientRect === "function" &&
        target.previousElementSibling !== undefined
      ) {
        let previous = target;
        let count = 0;
        let maybePrevious = previous.previousElementSibling;
        while (
          count < 3 &&
          maybePrevious != null &&
          typeof maybePrevious.nodeName === "string" &&
          maybePrevious.nodeName.indexOf("RN:VirtualView") === 0
        ) {
          previous = maybePrevious;
          count++;
          maybePrevious = previous.previousElementSibling;
        }
        if (count > 0) {
          const size =
            (target.getBoundingClientRect()[edgeKey] -
              previous.getBoundingClientRect()[edgeKey]) /
            count;
          if (size > 0) return size;
        }
      }
      return fallbackEstimated(axis);
    }
    return {
      initial: {
        itemCount: DEFAULT_INITIAL_NUM_TO_RENDER,
        spacerStyle: (itemCount) => spacerStyle(fallbackEstimated(axis))(itemCount),
      },
      next(rawEvent) {
        const event =
          rawEvent && rawEvent.nativeEvent ? rawEvent.nativeEvent : rawEvent || {};
        const targetRect = event.targetRect || {};
        const thresholdRect = event.thresholdRect || targetRect;
        const fill =
          Math.min(
            (targetRect[posKey] || 0) + (targetRect[sizeKey] || 0),
            (thresholdRect[posKey] || 0) + (thresholdRect[sizeKey] || 0),
          ) - Math.max(targetRect[posKey] || 0, thresholdRect[posKey] || 0);
        const itemSize = estimateItemSize(event, event.target);
        return {
          itemCount: Math.max(0, fill) / itemSize,
          spacerStyle: spacerStyle(itemSize),
        };
      },
    };
  }
  const VirtualColumnGenerator = makeGenerator("column");
  const VirtualRowGenerator = makeGenerator("row");

  function defaultItemToKey(item) {
    const key = item && item.key;
    if (typeof key !== "string") {
      throw new TypeError("Expected 'id' of item to be a string, got: " + typeof key);
    }
    return key;
  }

  // createVirtualCollectionView(layout, generator): mounts the
  // initial batch, estimates the rest with a spacer, and renders
  // more as the spacer enters the scroll parent's prerender
  // threshold. The layout component receives {children, spacer,
  // ...layoutProps} and must render both.
  function createVirtualCollectionView(VirtualLayout, generator) {
    if (typeof VirtualLayout !== "function") {
      throw new TypeError(
        "createVirtualCollectionView: layout must be a component function",
      );
    }
    if (
      !generator ||
      !generator.initial ||
      typeof generator.initial.spacerStyle !== "function" ||
      typeof generator.next !== "function"
    ) {
      throw new TypeError(
        "createVirtualCollectionView: generator must provide initial {itemCount, spacerStyle} and next(event)",
      );
    }
    const initial = generator.initial;

    function VirtualCollectionView(props) {
      const p = props || {};
      const children = p.children;
      const items = p.items;
      const itemToKey = p.itemToKey || defaultItemToKey;
      const removeClippedSubviews = !!p.removeClippedSubviews;
      const testID = p.testID;
      if (typeof children !== "function") {
        throw new TypeError(
          "VirtualCollectionView: children must be a function (item, key) => node",
        );
      }
      if (!items || typeof items.size !== "number" || typeof items.at !== "function") {
        throw new TypeError(
          "VirtualCollectionView: items must be a VirtualCollection ({size, at})",
        );
      }
      const layoutProps = Object.assign({}, p);
      delete layoutProps.children;
      delete layoutProps.items;
      delete layoutProps.itemToKey;
      delete layoutProps.removeClippedSubviews;
      delete layoutProps.testID;

      const [desiredItemCount, setDesiredItemCount] = React.useState(() =>
        Math.ceil(initial.itemCount),
      );
      // Wrapper object so useState never treats the style function
      // as an updater (vendored pattern).
      const [spacerState, setSpacerState] = React.useState(() => ({
        spacerStyle: initial.spacerStyle,
      }));
      // Measured item sizes by key, for the generator estimate.
      const itemSizesRef = React.useRef(null);
      if (!itemSizesRef.current) itemSizesRef.current = new Map();
      // Rendered item elements memoized by item identity; a new
      // children/itemToKey identity invalidates the cache.
      const renderCacheRef = React.useRef(null);
      if (
        !renderCacheRef.current ||
        renderCacheRef.current.children !== children ||
        renderCacheRef.current.itemToKey !== itemToKey ||
        renderCacheRef.current.removeClippedSubviews !== removeClippedSubviews
      ) {
        renderCacheRef.current = {
          children,
          itemToKey,
          removeClippedSubviews,
          cache: new WeakMap(),
        };
      }
      const renderItem = (item) => {
        const cache = renderCacheRef.current.cache;
        const cacheable =
          item !== null && (typeof item === "object" || typeof item === "function");
        if (cacheable && cache.has(item)) return cache.get(item);
        const key = itemToKey(item);
        const element = React.createElement(
          "View",
          {
            key,
            nativeID: key,
            removeClippedSubviews,
            onLayout: (event) => {
              const layout =
                (event && event.nativeEvent && event.nativeEvent.layout) || {};
              // Axis is the generator's business; record both
              // extents under the key and let it pick.
              itemSizesRef.current.set(key, {
                width: layout.width || 0,
                height: layout.height || 0,
              });
            },
          },
          children(item, key),
        );
        if (cacheable) cache.set(item, element);
        return element;
      };

      const mountedItemCount = Math.min(desiredItemCount, items.size);
      const mountedItemViews = [];
      const mountedKeys = [];
      for (let index = 0; index < mountedItemCount; index++) {
        const item = items.at(index);
        mountedKeys.push(itemToKey(item));
        mountedItemViews.push(renderItem(item));
      }
      const virtualItemCount = items.size - mountedItemCount;

      const handleModeChange = (event) => {
        if (event.mode === 2) return; // Hidden: never render more.
        const measured = mountedKeys
          .slice(-3)
          .map((key) => itemSizesRef.current.get(key))
          .filter(Boolean);
        const enriched = Object.assign({}, event, {
          previousItemSizes: measured,
        });
        const next = generator.next(enriched);
        setSpacerState({ spacerStyle: next.spacerStyle });
        const add = Math.min(Math.ceil(next.itemCount), virtualItemCount);
        if (add > 0) {
          setDesiredItemCount((prev) => prev + add);
        }
      };

      const spacer =
        virtualItemCount === 0
          ? null
          : React.createElement(VirtualCollectionSpacer, {
              nativeID: (testID == null ? "" : testID) + ":Spacer",
              virtualItemCount,
              spacerStyle: spacerState.spacerStyle,
              onModeChange: handleModeChange,
            });

      return React.createElement(
        VirtualLayout,
        Object.assign({}, layoutProps, { spacer, children: mountedItemViews }),
      );
    }
    VirtualCollectionView.displayName = "VirtualCollectionView";
    return VirtualCollectionView;
  }

  // The spacer estimates the unmounted tail and reports
  // ModeChangeEvent when it enters the prerender threshold: the
  // scroll parent's viewport expanded one viewport in the scroll
  // direction (or the window when there is no scroll parent).
  // Polling the window rect is the reconciler's intersection
  // signal until the host grows one; onLayout triggers an
  // immediate check and is the fallback when no instance measure
  // is available (Fabric / test harnesses).
  function VirtualCollectionSpacer(props) {
    const p = props || {};
    const instanceRef = React.useRef(null);
    const lastFiredRef = React.useRef(null);
    const layoutRef = React.useRef(null);

    const check = () => {
      const fire = (targetRect, thresholdRect, target) => {
        const fireKey =
          targetRect.x +
          ":" +
          targetRect.y +
          ":" +
          targetRect.width +
          ":" +
          targetRect.height +
          ":" +
          p.virtualItemCount;
        if (lastFiredRef.current === fireKey) return;
        const overlaps =
          targetRect.x < thresholdRect.x + thresholdRect.width &&
          targetRect.x + targetRect.width > thresholdRect.x &&
          targetRect.y < thresholdRect.y + thresholdRect.height &&
          targetRect.y + targetRect.height > thresholdRect.y;
        if (!overlaps) return;
        lastFiredRef.current = fireKey;
        if (typeof p.onModeChange === "function") {
          p.onModeChange({
            mode: MODE_VISIBLE,
            target: target || instanceRef.current,
            targetRect,
            thresholdRect,
          });
        }
      };
      const thresholdFor = (viewport) => {
        const threshold = Object.assign({}, viewport);
        // Prerender one viewport past the visible edge, both axes
        // (the generator owns which axis actually paginates).
        threshold.width = viewport.width * 2;
        threshold.height = viewport.height * 2;
        return threshold;
      };
      const inst = instanceRef.current;
      const measureWindow = (node, cb) => {
        if (!node) return false;
        if (typeof node.measureInWindow === "function") {
          node.measureInWindow((x, y, width, height) => cb({ x, y, width, height }));
          return true;
        }
        if (typeof node.getBoundingClientRect === "function") {
          const r = node.getBoundingClientRect();
          cb({
            x: r.x !== undefined ? r.x : r.left || 0,
            y: r.y !== undefined ? r.y : r.top || 0,
            width: r.width || 0,
            height: r.height || 0,
          });
          return true;
        }
        return false;
      };
      if (
        measureWindow(inst, (targetRect) => {
          const scrollParent = getScrollParent(inst);
          if (
            scrollParent &&
            scrollParent !== inst &&
            measureWindow(scrollParent, (viewport) =>
              fire(targetRect, thresholdFor(viewport), inst),
            )
          ) {
            return;
          }
          const size = windowSize();
          fire(
            targetRect,
            thresholdFor({ x: 0, y: 0, width: size.width, height: size.height }),
            inst,
          );
        })
      ) {
        return;
      }
      if (layoutRef.current) {
        const size = windowSize();
        fire(
          layoutRef.current,
          thresholdFor({ x: 0, y: 0, width: size.width, height: size.height }),
          inst,
        );
      }
    };
    // Latest check for the interval, without re-arming it.
    const checkRef = React.useRef(null);
    checkRef.current = check;

    React.useEffect(() => {
      // A new batch moved the spacer; the old layout rect is stale
      // until onLayout / measure reports the new one.
      layoutRef.current = null;
      checkRef.current();
      const timer = setInterval(() => checkRef.current(), 100);
      return () => clearInterval(timer);
    }, [p.virtualItemCount]);

    return React.createElement("View", {
      nativeID: p.nativeID,
      ref: (node) => {
        instanceRef.current = node;
      },
      style: p.spacerStyle(p.virtualItemCount),
      onLayout: (event) => {
        const layout = (event && event.nativeEvent && event.nativeEvent.layout) || {};
        layoutRef.current = {
          x: layout.x || 0,
          y: layout.y || 0,
          width: layout.width || 0,
          height: layout.height || 0,
        };
        checkRef.current();
      },
    });
  }

  function VirtualColumnLayout(props) {
    const p = props || {};
    return React.createElement(React.Fragment, null, p.children, p.spacer);
  }
  function VirtualRowLayout(props) {
    const p = props || {};
    return React.createElement(React.Fragment, null, p.children, p.spacer);
  }
  const VirtualColumn = createVirtualCollectionView(
    VirtualColumnLayout,
    VirtualColumnGenerator,
  );
  VirtualColumn.displayName = "VirtualColumn";
  const VirtualRow = createVirtualCollectionView(VirtualRowLayout, VirtualRowGenerator);
  VirtualRow.displayName = "VirtualRow";

  return {
    DEFAULT_INITIAL_NUM_TO_RENDER,
    VirtualArray,
    VirtualColumn,
    VirtualColumnGenerator,
    VirtualRow,
    createVirtualCollectionView,
    getScrollParent,
    // Not a public RN export; exposed for conformance tests.
    _VirtualRowGenerator: VirtualRowGenerator,
    _isScrollableNode: isScrollableNode,
  };
}

module.exports = { createRnVirtual };
