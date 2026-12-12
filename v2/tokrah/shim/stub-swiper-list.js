"use strict";
// SevynOS — rn-swiper-list stub (Discover card deck).
//
// The generic stub rendered children only; Swiper takes
// data/renderCard, so Discover showed a blank card with dead
// X/heart buttons (2026-12-12 GF65). This dedicated stub renders
// the top card (plus the next one behind it), drives the deck
// from the imperative ref Tokrah's buttons call
// (swipeLeft/Right/Top/Bottom, swipeBack), fires the onSwipe*
// and onSwipedAll callbacks with (index, item) like the real
// package, and supports a basic touch drag past a threshold.
// No spring physics — a swipe advances the deck immediately,
// which is the end state the real animation settles into.
//
// Fabric: render the vendored RN View, not a raw host string
// (same rule as stub-expo-video / stub-reanimated). Bare
// "react-native" resolves per-mode.
const React = require("react");
const { View } = require("react-native");

const SWIPE_THRESHOLD = 80;

const Swiper = React.forwardRef(function Swiper(props, ref) {
  const data = (props && props.data) || [];
  const renderCard = props && props.renderCard;
  const loop = !!(props && props.loop);
  const [index, setIndex] = React.useState(0);
  const [drag, setDrag] = React.useState(null); // {x, y} while touching
  const touchStart = React.useRef(null);
  // Latest props/index for the imperative handle, which is
  // installed once and must not close over a stale deck.
  const latest = React.useRef(null);
  latest.current = { props: props || {}, data, index, loop };

  const swipe = React.useCallback((direction) => {
    const { props: p, data: deck, index: at, loop: looping } = latest.current;
    if (at >= deck.length) return;
    const item = deck[at];
    const callback =
      direction === "right"
        ? p.onSwipeRight
        : direction === "left"
          ? p.onSwipeLeft
          : direction === "top"
            ? p.onSwipeTop
            : p.onSwipeBottom;
    if (typeof callback === "function") callback(at, item);
    if (typeof p.onSwiped === "function") p.onSwiped(at, item);
    const next = at + 1;
    if (next >= deck.length) {
      if (looping && deck.length > 0) {
        setIndex(0);
      } else {
        setIndex(next);
        if (typeof p.onSwipedAll === "function") p.onSwipedAll();
      }
    } else {
      setIndex(next);
    }
    setDrag(null);
  }, []);

  React.useImperativeHandle(
    ref,
    () => ({
      swipeRight: () => swipe("right"),
      swipeLeft: () => swipe("left"),
      swipeTop: () => swipe("top"),
      swipeBottom: () => swipe("bottom"),
      swipeBack: () => {
        setIndex((at) => Math.max(0, at - 1));
        setDrag(null);
      },
    }),
    [swipe],
  );

  if (typeof renderCard !== "function" || index >= data.length) {
    // Deck exhausted (or no renderer): the real package renders
    // nothing once swiped through; onSwipedAll already fired.
    return React.createElement(View, {
      style: props && props.containerStyle,
      testID: props && props.testID,
    });
  }

  const cards = [];
  // Next card behind, then the top card (paint order = array order).
  const prerender =
    props && typeof props.prerenderItems === "number" ? props.prerenderItems : 1;
  for (
    let i = Math.min(data.length - 1, index + Math.max(0, prerender));
    i > index;
    i--
  ) {
    cards.push(
      React.createElement(
        View,
        {
          key: "card-" + i,
          style: [
            { position: "absolute", left: 0, top: 0, right: 0, bottom: 0 },
            props && props.cardStyle,
          ],
          pointerEvents: "none",
        },
        renderCard(data[i], i),
      ),
    );
  }
  cards.push(
    React.createElement(
      View,
      {
        key: "card-" + index,
        style: [
          { position: "absolute", left: 0, top: 0, right: 0, bottom: 0 },
          props && props.cardStyle,
          drag ? { transform: [{ translateX: drag.x }, { translateY: drag.y }] } : null,
        ],
        onTouchStart: (event) => {
          const touch = event && event.nativeEvent;
          if (touch) touchStart.current = { x: touch.pageX || 0, y: touch.pageY || 0 };
        },
        onTouchMove: (event) => {
          const touch = event && event.nativeEvent;
          if (!touch || !touchStart.current) return;
          setDrag({
            x: (touch.pageX || 0) - touchStart.current.x,
            y: (touch.pageY || 0) - touchStart.current.y,
          });
        },
        onTouchEnd: () => {
          const at = drag;
          touchStart.current = null;
          setDrag(null);
          if (!at) return;
          if (Math.abs(at.x) >= SWIPE_THRESHOLD && Math.abs(at.x) >= Math.abs(at.y))
            swipe(at.x > 0 ? "right" : "left");
          else if (Math.abs(at.y) >= SWIPE_THRESHOLD) swipe(at.y < 0 ? "top" : "bottom");
        },
      },
      renderCard(data[index], index),
    ),
  );

  return React.createElement(
    View,
    {
      style: [{ flex: 1 }, props && props.containerStyle],
      testID: props && props.testID,
    },
    cards,
  );
});

module.exports = {
  Swiper,
  default: Swiper,
};

// Mark as an ES module (the real package is ESM): without this,
// Babel wraps the stub as {default: exports} and the named Swiper
// import resolves through the wrapper. Same pattern as the other
// dedicated stubs.
Object.defineProperty(module.exports, "__esModule", { value: true });
