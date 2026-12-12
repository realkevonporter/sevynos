"use strict";
// Node test for the Tokrah crash-fix shims (2026-12-12 GF65):
// stub-reanimated (Fabric components, not host strings),
// PermissionStatus in stub-expo-location / stub-expo-media-library
// (Events + Add Media crashes), and stub-swiper-list (Discover
// blank card). Run: node v2/tokrah/shim/test-stub-shims.js
//
// react / react-native are stubbed through Module._load: react is
// a minimal hooks dispatcher, react-native exports sentinel
// components so identity (===) proves the shims render the RN
// components Fabric knows, not raw "View"/"Text" strings.
const assert = require("node:assert/strict");
const Module = require("node:module");

let currentInstance = null;
const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat() };
  },
  forwardRef(render) {
    return (props) => render(props, props && props.ref);
  },
  useRef(initial) {
    const inst = currentInstance;
    const index = inst.index++;
    if (!inst.slots[index]) inst.slots[index] = { current: initial };
    return inst.slots[index];
  },
  useState(initial) {
    const inst = currentInstance;
    const index = inst.index++;
    if (!inst.slots[index]) {
      const slot = { value: initial };
      slot.setter = (next) => {
        slot.value = typeof next === "function" ? next(slot.value) : next;
      };
      inst.slots[index] = slot;
    }
    return [inst.slots[index].value, inst.slots[index].setter];
  },
  useCallback(fn) {
    currentInstance.index++;
    return fn;
  },
  useImperativeHandle(ref, create) {
    currentInstance.index++;
    if (ref) ref.current = create();
  },
  useEffect() {
    currentInstance.index++;
  },
};
function makeInstance() {
  return { slots: [], index: 0 };
}
function render(inst, fn) {
  currentInstance = inst;
  inst.index = 0;
  const out = fn();
  currentInstance = null;
  return out;
}

const RNStub = {
  View: function View() {},
  Text: function Text() {},
  Image: function Image() {},
  ScrollView: function ScrollView() {},
  FlatList: function FlatList() {},
};
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "react") return ReactStub;
  if (request === "react-native") return RNStub;
  return originalLoad.call(this, request, ...args);
};
const Reanimated = require("./stub-reanimated");
const Location = require("./stub-expo-location");
const MediaLibrary = require("./stub-expo-media-library");
const { Swiper } = require("./stub-swiper-list");
Module._load = originalLoad;

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log("ok - " + name);
}

// -- Reanimated: Animated.* are the RN components (Fabric-safe).
check("Animated.View is RN View", Reanimated.default.View === RNStub.View);
check("Animated.Text is RN Text", Reanimated.default.Text === RNStub.Text);
check("Animated.Image is RN Image", Reanimated.default.Image === RNStub.Image);
check(
  "Animated.ScrollView is RN ScrollView",
  Reanimated.default.ScrollView === RNStub.ScrollView,
);
check(
  "Animated.FlatList is RN FlatList",
  Reanimated.default.FlatList === RNStub.FlatList,
);

// -- PermissionStatus enums match expo-modules-core values, and
//    the denied permission results compare equal to DENIED (the
//    exact Events/Add-Media crash path).
for (const [name, mod] of [
  ["expo-location", Location],
  ["expo-media-library", MediaLibrary],
]) {
  check(
    name + " PermissionStatus values",
    mod.PermissionStatus.GRANTED === "granted" &&
      mod.PermissionStatus.DENIED === "denied" &&
      mod.PermissionStatus.UNDETERMINED === "undetermined",
  );
}
(async () => {
  const loc = await Location.requestForegroundPermissionsAsync();
  check(
    "location denied === PermissionStatus.DENIED",
    loc.status === Location.PermissionStatus.DENIED,
  );
  const media = await MediaLibrary.requestPermissionsAsync();
  check(
    "media denied === PermissionStatus.DENIED",
    media.status === MediaLibrary.PermissionStatus.DENIED,
  );

  // -- Swiper: renders top card, ref verbs advance + fire
  //    callbacks, drag past threshold swipes, deck end fires
  //    onSwipedAll, swipeBack returns.
  const events = [];
  const ref = { current: null };
  const inst = makeInstance();
  const data = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const renderDeck = () =>
    render(inst, () =>
      Swiper({
        ref,
        data,
        renderCard: (item) => ReactStub.createElement("Card", { itemId: item.id }),
        onSwipeRight: (index, item) => events.push(["right", index, item.id]),
        onSwipeLeft: (index, item) => events.push(["left", index, item.id]),
        onSwipedAll: () => events.push(["all"]),
      }),
    );
  const topCardId = (tree) => {
    const cards = tree.children.filter(Boolean);
    const top = cards[cards.length - 1];
    return top && top.children[0] && top.children[0].props.itemId;
  };

  let tree = renderDeck();
  check("swiper renders top card a", topCardId(tree) === "a");
  check(
    "swiper ref installed",
    ref.current && typeof ref.current.swipeRight === "function",
  );
  ref.current.swipeRight();
  tree = renderDeck();
  check(
    "swipeRight advances to b + callback",
    topCardId(tree) === "b" && events[0].join() === "right,0,a",
  );
  ref.current.swipeBack();
  tree = renderDeck();
  check("swipeBack returns to a", topCardId(tree) === "a");
  ref.current.swipeLeft();
  tree = renderDeck();
  check(
    "swipeLeft advances to b + callback",
    topCardId(tree) === "b" && events[1].join() === "left,0,a",
  );

  // Drag left past threshold on the top card.
  let cards = tree.children.filter(Boolean);
  let top = cards[cards.length - 1];
  top.props.onTouchStart({ nativeEvent: { pageX: 200, pageY: 100 } });
  top.props.onTouchMove({ nativeEvent: { pageX: 80, pageY: 100 } });
  tree = renderDeck();
  cards = tree.children.filter(Boolean);
  top = cards[cards.length - 1];
  top.props.onTouchEnd();
  tree = renderDeck();
  check(
    "drag left swipes to c",
    topCardId(tree) === "c" && events[2].join() === "left,1,b",
  );

  ref.current.swipeRight();
  tree = renderDeck();
  check(
    "deck exhausted renders empty + onSwipedAll",
    topCardId(tree) === undefined && events.some(([name]) => name === "all"),
  );

  console.log("SHIM CRASH-FIX TEST PASSED (" + passed + " checks)");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
