// SevynOS W7 — react-native-pager-view, SevynOS-side.
// Real pager behavior in JS over Fabric Views: only the selected
// page (plus the incoming page mid-drag) is mounted in layout,
// drag/touch swipe with onPageScroll {position, offset},
// onPageScrollStateChanged, onPageSelected, orientation
// horizontal/vertical, scrollEnabled, overdrag resistance at the
// ends, setPage / setPageWithoutAnimation / setScrollEnabled on
// the ref, controlled `page` prop, initialPage. Pages are sized
// from onLayout (fallback: window dimensions).
const React = require("react");
const RN = require("react-native");
const { View } = RN;

const PagerView = React.forwardRef(function PagerView(props, ref) {
  const children = React.Children.toArray((props && props.children) || []);
  const count = children.length;
  const vertical = props && props.orientation === "vertical";
  const clamp = (index) => {
    if (count === 0) return 0;
    if (typeof index !== "number" || Number.isNaN(index)) return 0;
    return Math.max(0, Math.min(count - 1, Math.floor(index)));
  };
  const initial = props && props.initialPage != null ? clamp(props.initialPage) : 0;
  const [selected, setSelected] = React.useState(initial);
  const [drag, setDrag] = React.useState(0); // px, + = toward previous
  const [size, setSize] = React.useState(null);
  const selectedRef = React.useRef(initial);
  const scrollEnabledRef = React.useRef(true);
  const touchRef = React.useRef(null);
  if (props && props.scrollEnabled !== undefined) {
    scrollEnabledRef.current = props.scrollEnabled !== false;
  }

  const pageSize =
    size ||
    (() => {
      try {
        const d = RN.Dimensions.get("window");
        return vertical ? d.height : d.width;
      } catch (e) {
        return vertical ? 500 : 800;
      }
    })();

  function fire(name, payload) {
    if (props && typeof props[name] === "function") props[name](payload);
  }
  function select(index, animated) {
    const next = clamp(index);
    setDrag(0);
    if (selectedRef.current === next) return;
    if (animated)
      fire("onPageScrollStateChanged", { nativeEvent: { pageScrollState: "settling" } });
    selectedRef.current = next;
    setSelected(next);
    fire("onPageSelected", { nativeEvent: { position: next } });
    if (animated)
      fire("onPageScrollStateChanged", { nativeEvent: { pageScrollState: "idle" } });
  }

  React.useImperativeHandle(ref, () => ({
    setPage: (i) => select(i, true),
    setPageWithoutAnimation: (i) => select(i, false),
    setScrollEnabled: (enabled) => {
      scrollEnabledRef.current = enabled !== false;
    },
  }));

  React.useEffect(() => {
    if (props && typeof props.page === "number") select(props.page, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props && props.page]);

  const pos = (e) => {
    const n = (e && e.nativeEvent) || {};
    return vertical
      ? n.pageY != null
        ? n.pageY
        : n.locationY || 0
      : n.pageX != null
        ? n.pageX
        : n.locationX || 0;
  };
  const onTouchStart = (e) => {
    if (!scrollEnabledRef.current || count < 2) return;
    touchRef.current = { start: pos(e), last: pos(e) };
    fire("onPageScrollStateChanged", { nativeEvent: { pageScrollState: "dragging" } });
  };
  const onTouchMove = (e) => {
    const t = touchRef.current;
    if (!t) return;
    t.last = pos(e);
    let delta = t.last - t.start;
    // Overdrag resistance past either end.
    if (
      (selectedRef.current === 0 && delta > 0) ||
      (selectedRef.current === count - 1 && delta < 0)
    ) {
      delta = delta / 3;
    }
    setDrag(delta);
    const offset = pageSize > 0 ? Math.abs(delta) / pageSize : 0;
    fire("onPageScroll", {
      nativeEvent: {
        position: delta < 0 ? selectedRef.current : Math.max(0, selectedRef.current - 1),
        offset: Math.min(1, offset),
      },
    });
  };
  const onTouchEnd = () => {
    const t = touchRef.current;
    touchRef.current = null;
    if (!t) return;
    const delta = t.last - t.start;
    const threshold = Math.max(40, pageSize * 0.2);
    if (delta <= -threshold) select(selectedRef.current + 1, true);
    else if (delta >= threshold) select(selectedRef.current - 1, true);
    else {
      setDrag(0);
      fire("onPageScrollStateChanged", { nativeEvent: { pageScrollState: "idle" } });
    }
  };

  const visible = count === 0 ? 0 : Math.min(selected, count - 1);
  const incoming =
    drag < -1 && visible + 1 < count
      ? visible + 1
      : drag > 1 && visible - 1 >= 0
        ? visible - 1
        : null;
  const axis = vertical ? "top" : "left";
  const pageStyle = (offsetPx) => {
    const s = {
      position: "absolute",
      left: 0,
      right: 0,
      top: 0,
      bottom: 0,
    };
    s[axis] = offsetPx;
    if (vertical) s.bottom = -offsetPx;
    else s.right = -offsetPx;
    return s;
  };
  const pages = [];
  if (count > 0) {
    pages.push(
      React.createElement(
        View,
        { key: "page-" + visible, style: pageStyle(drag) },
        children[visible],
      ),
    );
    if (incoming != null) {
      const off = drag < 0 ? drag + pageSize : drag - pageSize;
      pages.push(
        React.createElement(
          View,
          { key: "page-" + incoming, style: pageStyle(off) },
          children[incoming],
        ),
      );
    }
  }
  return React.createElement(
    View,
    {
      style: [{ flex: 1, overflow: "hidden" }, props && props.style],
      onLayout: (e) => {
        const l = e && e.nativeEvent && e.nativeEvent.layout;
        if (l) setSize(vertical ? l.height : l.width);
        if (props && typeof props.onLayout === "function") props.onLayout(e);
      },
      onTouchStart,
      onTouchMove,
      onTouchEnd,
      onTouchCancel: onTouchEnd,
    },
    pages,
  );
});

module.exports = { PagerView, default: PagerView };
Object.defineProperty(module.exports, "__esModule", { value: true });
