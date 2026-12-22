// SevynOS — @ptomasroos/react-native-multi-slider, SevynOS-side
// (real-not-shims slider slice, 2026-12-20). Byte-identical in
// v2/tokrah/shim and v2/app-build/stubs.
//
// Why this exists: the package was routed to stub-generic.js in
// Tokrah's Metro config, so every Tokrah slider (height, audio mix,
// music clip, filters, editors) rendered inert on SevynOS and never
// fired onValuesChange. Studio/Radio Gesture-Handler sliders had the
// sibling failure: GestureDetector only injects onTouchStart/Move,
// never claims the responder and never refuses termination, so a
// surrounding ScrollView wins the drag (Kevon, GF65: Studio sliders
// would not drag). Upstream MultiSlider is pure JS over PanResponder:
// it claims the responder on start/move and refuses termination, so
// the drag wins inside a ScrollView. This implementation keeps that
// contract directly (the reconciler shim's PanResponder is inert, so
// the responder props are set on the container View itself) and also
// drives from onTouch* as a fallback for hosts that deliver touch
// without responder negotiation; the two paths dedupe through the
// drag state machine (start/finish fire once, unchanged values are
// not re-emitted).
//
// API (upstream 2.2.x): values (1 or 2 markers), min/max/step,
// optionsArray, sliderLength, vertical, onValuesChange /
// onValuesChangeStart / onValuesChangeFinish, containerStyle /
// trackStyle / selectedStyle / unselectedStyle / markerStyle /
// pressedMarkerStyle / markerContainerStyle, customMarker /
// customMarkerLeft / customMarkerRight (+ isMarkersSeparated),
// customLabel / enableLabel, valuePrefix / valueSuffix, enabled /
// enabledOne / enabledTwo, onToggleOne / onToggleTwo, allowOverlap,
// minMarkerOverlapDistance, snapped, markerOffsetX / markerOffsetY,
// touchDimensions, imageBackgroundSource.
//
// Limits, stated plainly: values are always quantised to step (or
// optionsArray) — `snapped` only controls whether the marker rests
// on the quantised value; touchDimensions.slipDisplacement is not
// honoured (refusing termination is the point — a slider drag must
// not be stolen); the component is controlled — if the parent does
// not feed values back, the marker returns to the prop value on
// release. No vendored code is touched; components come from bare
// "react-native" so Fabric gets real host components and the
// reconciler shim gets its own View/Text.
const React = require("react");
const RN = require("react-native");

const View = RN.View;
const Text = RN.Text;
const Image = RN.Image;

// Hook access that tolerates being called outside a React render
// (the shim test harnesses invoke components directly as functions),
// mirroring stub-gesture-handler.js.
function safeUseRef(initial) {
  try {
    return React.useRef(initial);
  } catch (err) {
    return { current: initial, __sevynFallback: true };
  }
}
function safeUseState(initial) {
  try {
    return React.useState(initial);
  } catch (err) {
    let value = initial;
    return [
      value,
      (next) => {
        value = typeof next === "function" ? next(value) : next;
      },
    ];
  }
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}
function isNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}
// Flatten a style prop (object or array) for the numeric fields the
// geometry needs (marker size, track thickness). Later entries win.
function flatStyle(style) {
  const out = {};
  const walk = (s) => {
    if (!s || typeof s !== "object") return;
    if (Array.isArray(s)) {
      s.forEach(walk);
      return;
    }
    Object.assign(out, s);
  };
  walk(style);
  return out;
}

function MultiSlider(props) {
  const p = props || {};
  const vertical = p.vertical === true;
  const options =
    Array.isArray(p.optionsArray) && p.optionsArray.length > 1
      ? p.optionsArray
          .filter(isNum)
          .slice()
          .sort((a, b) => a - b)
      : null;
  const min = options ? options[0] : isNum(p.min) ? p.min : 0;
  const max = options ? options[options.length - 1] : isNum(p.max) ? p.max : 10;
  const step = isNum(p.step) && p.step > 0 ? p.step : 1;
  const length = isNum(p.sliderLength) && p.sliderLength > 0 ? p.sliderLength : 280;
  const touch = p.touchDimensions || {};
  const touchCross = vertical
    ? isNum(touch.width) && touch.width > 0
      ? touch.width
      : 50
    : isNum(touch.height) && touch.height > 0
      ? touch.height
      : 50;

  const quantize = (v) => {
    const clamped = clamp(v, min, max);
    if (options) {
      let best = options[0];
      for (const o of options) {
        if (Math.abs(o - clamped) < Math.abs(best - clamped)) best = o;
      }
      return best;
    }
    const snappedValue = min + Math.round((clamped - min) / step) * step;
    // Kill float dust (0.30000000000000004) without losing real steps.
    const decimals = Math.min(10, Math.max(0, -Math.floor(Math.log10(step)) + 2));
    return clamp(Number(snappedValue.toFixed(decimals)), min, max);
  };
  const normalize = (vals) => {
    const list = Array.isArray(vals) && vals.length > 0 ? vals.slice(0, 2) : [min];
    return list.map((v) => quantize(isNum(v) ? v : min));
  };

  const propValues = normalize(p.values);
  const dragRef = safeUseRef(null);
  const nodeRef = safeUseRef(null);
  const originRef = safeUseRef(null); // {pageX, pageY} of container, if measurable
  const [dragValues, setDragValues] = safeUseState(null);
  const [pressedIndex, setPressedIndex] = safeUseState(-1);
  const propsRef = safeUseRef(p);
  propsRef.current = p;

  const dragging = dragRef.current !== null;
  const values = dragging && dragValues ? dragValues : propValues;
  const fraction = (v) => (max > min ? clamp((v - min) / (max - min), 0, 1) : 0);
  // Position along the track in px from the min end (left / bottom).
  const posOf = (v) => fraction(v) * length;

  const enabledFor = (index) => {
    if (p.enabled === false) return false;
    if (index === 0 && p.enabledOne === false) return false;
    if (index === 1 && p.enabledTwo === false) return false;
    return true;
  };
  const anyEnabled = values.some((_, i) => enabledFor(i));

  // Coordinate along the track (px from the min end), or null when
  // the event carries nothing usable. locationX/Y is relative to the
  // container (children are pointerEvents="none", so the container is
  // always the target); pageX/Y needs the measured container origin;
  // otherwise the caller falls back to drag deltas.
  //
  // Sanity (slider-drag fix): a location far outside the track
  // cannot be container-relative — the host used to send the
  // absolute page point as locationX/Y, so a slider sitting at
  // x=400 reported locationX=450 on a 200px track and the value
  // jumped/clamped to max. Treat out-of-range location as bogus:
  // try page-minus-measured-origin, else return null so begin()
  // starts in delta mode (no jump) and move() drags by page delta.
  // The slop allows a real drag to overshoot the ends a little and
  // still clamp. An in-range location is trusted even if the
  // measured origin disagrees — the origin goes stale when an
  // enclosing ScrollView scrolls, the location does not. The
  // page-origin coord gets the same range check for that reason:
  // a stale origin yields null (delta) instead of a wrong jump.
  const coordFromEvent = (event) => {
    const e = (event && event.nativeEvent) || {};
    const t =
      (Array.isArray(e.changedTouches) && e.changedTouches[0]) ||
      (Array.isArray(e.touches) && e.touches[0]) ||
      e;
    const SLOP = 40;
    const inRange = (coord) => coord >= -SLOP && coord <= length + SLOP;
    const pageCoord = () => {
      const page = vertical ? t.pageY : t.pageX;
      const origin = originRef.current;
      if (!isNum(page) || !origin) return null;
      const rel = page - (vertical ? origin.pageY : origin.pageX);
      const coord = vertical ? length - rel : rel;
      return inRange(coord) ? coord : null;
    };
    const loc = vertical ? t.locationY : t.locationX;
    if (isNum(loc)) {
      const coord = vertical ? length - loc : loc;
      if (inRange(coord)) return coord;
      return pageCoord();
    }
    return pageCoord();
  };
  const pageFromEvent = (event) => {
    const e = (event && event.nativeEvent) || {};
    const t =
      (Array.isArray(e.changedTouches) && e.changedTouches[0]) ||
      (Array.isArray(e.touches) && e.touches[0]) ||
      e;
    const page = vertical ? t.pageY : t.pageX;
    return isNum(page) ? page : null;
  };
  const measureOrigin = () => {
    const node = nodeRef.current;
    if (node && typeof node.measure === "function") {
      try {
        node.measure((x, y, w, h, pageX, pageY) => {
          if (isNum(pageX) && isNum(pageY)) originRef.current = { pageX, pageY };
        });
      } catch (err) {
        /* origin stays unknown; location/delta paths still work */
      }
    }
  };

  const valueAtCoord = (coord) => {
    const f = length > 0 ? clamp(coord / length, 0, 1) : 0;
    return quantize(min + f * (max - min));
  };

  const applyCoord = (coord, drag) => {
    const next = drag.values.slice();
    let v = valueAtCoord(coord);
    if (next.length === 2 && p.allowOverlap !== true) {
      const gap = isNum(p.minMarkerOverlapDistance)
        ? Math.max(0, p.minMarkerOverlapDistance)
        : 0;
      if (drag.index === 0) v = Math.min(v, quantize(next[1] - gap));
      else v = Math.max(v, quantize(next[0] + gap));
      v = clamp(v, min, max);
    }
    next[drag.index] = v;
    const changed = next.some((nv, i) => nv !== drag.values[i]);
    drag.values = next;
    if (changed) {
      setDragValues(next.slice());
      const cb = propsRef.current.onValuesChange;
      if (typeof cb === "function") cb(next.slice());
    }
    return next;
  };

  const begin = (event) => {
    if (!anyEnabled) return;
    measureOrigin();
    const coord = coordFromEvent(event);
    if (dragRef.current) {
      // Second delivery of the same press (touch + responder): only
      // use it to fill in a coord the first delivery lacked.
      if (dragRef.current.startCoord === null && coord !== null) {
        dragRef.current.startCoord = coord;
        applyCoord(coord, dragRef.current);
      }
      return;
    }
    // Nearest enabled marker wins; with no absolute coord (page-only
    // event, unmeasured origin) fall back to the first enabled marker
    // and drag by delta from the start value.
    let index = -1;
    let bestDist = Infinity;
    propValues.forEach((v, i) => {
      if (!enabledFor(i)) return;
      const d = coord === null ? i : Math.abs(posOf(v) - coord);
      if (d < bestDist) {
        bestDist = d;
        index = i;
      }
    });
    if (index < 0) return;
    const drag = {
      index,
      values: propValues.slice(),
      startCoord: coord,
      startPage: pageFromEvent(event),
      startValue: propValues[index],
    };
    dragRef.current = drag;
    setDragValues(drag.values.slice());
    setPressedIndex(index);
    const start = propsRef.current.onValuesChangeStart;
    if (typeof start === "function") start();
    const toggle = index === 0 ? p.onToggleOne : p.onToggleTwo;
    if (typeof toggle === "function") toggle();
    if (coord !== null) applyCoord(coord, drag);
  };

  const move = (event) => {
    const drag = dragRef.current;
    if (!drag) return;
    let coord = coordFromEvent(event);
    if (coord === null) {
      const page = pageFromEvent(event);
      if (page === null || drag.startPage === null) return;
      const delta = vertical ? drag.startPage - page : page - drag.startPage;
      coord = posOf(drag.startValue) + delta;
    }
    applyCoord(coord, drag);
  };

  const end = (event) => {
    const drag = dragRef.current;
    if (!drag) return;
    if (event) move(event);
    dragRef.current = null;
    setPressedIndex(-1);
    setDragValues(null);
    const finish = propsRef.current.onValuesChangeFinish;
    if (typeof finish === "function") finish(drag.values.slice());
  };

  // --- rendering ---------------------------------------------------
  const markerFlat = flatStyle(p.markerStyle);
  const markerW = isNum(markerFlat.width) ? markerFlat.width : 30;
  const markerH = isNum(markerFlat.height) ? markerFlat.height : 30;
  const trackFlat = flatStyle(p.trackStyle);
  const trackThickness = vertical
    ? isNum(trackFlat.width)
      ? trackFlat.width
      : 2
    : isNum(trackFlat.height)
      ? trackFlat.height
      : 2;
  const cross = Math.max(touchCross, vertical ? markerW : markerH);
  const offsetX = isNum(p.markerOffsetX) ? p.markerOffsetX : 0;
  const offsetY = isNum(p.markerOffsetY) ? p.markerOffsetY : 0;

  const firstPos = posOf(values[0]);
  const secondPos = values.length === 2 ? posOf(values[1]) : null;
  const selStart = secondPos === null ? 0 : Math.min(firstPos, secondPos);
  const selEnd = secondPos === null ? firstPos : Math.max(firstPos, secondPos);

  const trackBase = vertical
    ? {
        position: "absolute",
        left: (cross - trackThickness) / 2,
        width: trackThickness,
        bottom: 0,
        height: length,
        borderRadius: trackThickness / 2,
        backgroundColor: "#CECECE",
        pointerEvents: "none",
      }
    : {
        position: "absolute",
        top: (cross - trackThickness) / 2,
        height: trackThickness,
        left: 0,
        width: length,
        borderRadius: trackThickness / 2,
        backgroundColor: "#CECECE",
        pointerEvents: "none",
      };
  const selectedBase = vertical
    ? {
        position: "absolute",
        left: (cross - trackThickness) / 2,
        width: trackThickness,
        bottom: selStart,
        height: Math.max(0, selEnd - selStart),
        borderRadius: trackThickness / 2,
        backgroundColor: "#000000",
        pointerEvents: "none",
      }
    : {
        position: "absolute",
        top: (cross - trackThickness) / 2,
        height: trackThickness,
        left: selStart,
        width: Math.max(0, selEnd - selStart),
        borderRadius: trackThickness / 2,
        backgroundColor: "#000000",
        pointerEvents: "none",
      };

  const children = [];
  if (p.imageBackgroundSource && Image) {
    children.push(
      React.createElement(Image, {
        key: "bg",
        source:
          typeof p.imageBackgroundSource === "string"
            ? { uri: p.imageBackgroundSource }
            : p.imageBackgroundSource,
        style: vertical
          ? {
              position: "absolute",
              left: 0,
              bottom: 0,
              width: cross,
              height: length,
              pointerEvents: "none",
            }
          : {
              position: "absolute",
              left: 0,
              top: 0,
              width: length,
              height: cross,
              pointerEvents: "none",
            },
      }),
    );
  }
  children.push(
    React.createElement(View, {
      key: "unselected",
      style: [trackBase, p.trackStyle, p.unselectedStyle, { pointerEvents: "none" }],
    }),
  );
  children.push(
    React.createElement(View, {
      key: "selected",
      style: [selectedBase, p.trackStyle, p.selectedStyle, { pointerEvents: "none" }],
    }),
  );

  values.forEach((v, i) => {
    const pos = posOf(v);
    const pressed = pressedIndex === i;
    const markerPos = vertical
      ? {
          position: "absolute",
          left: (cross - markerW) / 2 + offsetX,
          bottom: pos - markerH / 2 - offsetY,
          pointerEvents: "none",
        }
      : {
          position: "absolute",
          top: (cross - markerH) / 2 + offsetY,
          left: pos - markerW / 2 + offsetX,
          pointerEvents: "none",
        };
    const Custom =
      p.isMarkersSeparated && i === 0
        ? p.customMarkerLeft || p.customMarker
        : p.isMarkersSeparated && i === 1
          ? p.customMarkerRight || p.customMarker
          : p.customMarker;
    let marker;
    if (typeof Custom === "function") {
      marker = React.createElement(Custom, {
        pressed,
        pressedMarkerStyle: p.pressedMarkerStyle,
        markerStyle: p.markerStyle,
        enabled: enabledFor(i),
        currentValue: v,
        valuePrefix: p.valuePrefix || "",
        valueSuffix: p.valueSuffix || "",
      });
    } else {
      marker = React.createElement(View, {
        style: [
          {
            width: markerW,
            height: markerH,
            borderRadius: Math.min(markerW, markerH) / 2,
            backgroundColor: "#FFFFFF",
            borderWidth: 1,
            borderColor: "#CECECE",
            opacity: enabledFor(i) ? 1 : 0.4,
            pointerEvents: "none",
          },
          p.markerStyle,
          pressed ? p.pressedMarkerStyle : null,
          { pointerEvents: "none" },
        ],
      });
    }
    children.push(
      React.createElement(
        View,
        {
          key: "marker-" + i,
          style: [markerPos, p.markerContainerStyle, { pointerEvents: "none" }],
        },
        marker,
      ),
    );
  });

  if (p.enableLabel || typeof p.customLabel === "function") {
    const labelProps = {
      oneMarkerValue: (p.valuePrefix || "") + values[0] + (p.valueSuffix || ""),
      twoMarkerValue:
        values.length === 2
          ? (p.valuePrefix || "") + values[1] + (p.valueSuffix || "")
          : "",
      oneMarkerLeftPosition: firstPos,
      twoMarkerLeftPosition: secondPos === null ? 0 : secondPos,
      oneMarkerPressed: pressedIndex === 0,
      twoMarkerPressed: pressedIndex === 1,
    };
    children.push(
      typeof p.customLabel === "function"
        ? React.createElement(p.customLabel, Object.assign({ key: "label" }, labelProps))
        : React.createElement(
            Text,
            {
              key: "label",
              style: vertical
                ? {
                    position: "absolute",
                    left: 0,
                    bottom: length + 4,
                    pointerEvents: "none",
                  }
                : { position: "absolute", left: 0, top: -18, pointerEvents: "none" },
            },
            labelProps.twoMarkerValue
              ? labelProps.oneMarkerValue + " - " + labelProps.twoMarkerValue
              : String(labelProps.oneMarkerValue),
          ),
    );
  }

  const containerStyle = vertical
    ? { width: cross, height: length, position: "relative" }
    : { width: length, height: cross, position: "relative" };

  return React.createElement(
    View,
    {
      ref: (node) => {
        nodeRef.current = node;
      },
      accessibilityLabel: p.accessibilityLabel,
      accessibilityRole: "adjustable",
      style: [containerStyle, p.containerStyle],
      onLayout: measureOrigin,
      // The whole point: claim the responder and refuse to give it
      // up, so a surrounding ScrollView cannot steal the drag.
      onStartShouldSetResponder: () => anyEnabled,
      onMoveShouldSetResponder: () => anyEnabled,
      onResponderTerminationRequest: () => false,
      onResponderGrant: begin,
      onResponderMove: move,
      onResponderRelease: end,
      onResponderTerminate: end,
      // Touch fallback (hosts without responder negotiation); the
      // drag state machine dedupes against the responder path.
      onTouchStart: begin,
      onTouchMove: move,
      onTouchEnd: end,
      onTouchCancel: end,
    },
    children,
  );
}

MultiSlider.defaultProps = {
  values: [0],
  min: 0,
  max: 10,
  step: 1,
  sliderLength: 280,
};

module.exports = MultiSlider;
module.exports.default = MultiSlider;
