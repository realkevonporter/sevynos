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
  useMemo(fn) {
    currentInstance.index++;
    return fn();
  },
  Children: {
    forEach(children, fn) {
      const walk = (child) => {
        if (Array.isArray(child)) child.forEach(walk);
        else if (child != null && child !== false) fn(child);
      };
      walk(children);
    },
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
  Pressable: function Pressable() {},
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
const { GestureHandlerRootView } = require("./stub-gesture-handler");
const imageSource = require("./image-source");
const ExpoImageFabric = require("./stub-expo-image-fabric").Image;
const MapLibre = require("./stub-maplibre");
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
    "media granted === PermissionStatus.GRANTED (W7 Wave E)",
    media.status === MediaLibrary.PermissionStatus.GRANTED,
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

  // -- Swiper layout/flip/index/disable (Discover offset card).
  const deckEvents = [];
  const deckRef = { current: null };
  const deckInst = makeInstance();
  const renderDeck2 = () =>
    render(deckInst, () =>
      Swiper({
        ref: deckRef,
        data,
        disableTopSwipe: true,
        renderCard: (item) => ReactStub.createElement("Card", { itemId: item.id }),
        FlippedContent: (item) => ReactStub.createElement("Flipped", { itemId: item.id }),
        onIndexChange: (index) => deckEvents.push(index),
      }),
    );
  let deckTree = renderDeck2();
  check(
    "swiper wrapper fills parent",
    deckTree.props.style[0].width === "100%" &&
      deckTree.props.style[0].height === "100%" &&
      deckTree.props.style[0].alignSelf === "stretch",
  );
  check(
    "swiper ref flipCard",
    deckRef.current && typeof deckRef.current.flipCard === "function",
  );
  deckRef.current.flipCard();
  deckTree = renderDeck2();
  let deckCards = deckTree.children.filter(Boolean);
  check(
    "flipCard shows FlippedContent",
    deckCards[deckCards.length - 1].children[0].type === "Flipped",
  );
  deckRef.current.swipeTop();
  deckTree = renderDeck2();
  deckCards = deckTree.children.filter(Boolean);
  check(
    "disableTopSwipe blocks swipeTop",
    deckCards[deckCards.length - 1].children[0].props.itemId === "a",
  );
  deckRef.current.swipeRight();
  deckTree = renderDeck2();
  deckCards = deckTree.children.filter(Boolean);
  check(
    "swipe fires onIndexChange + unflips",
    deckEvents.join() === "1" &&
      deckCards[deckCards.length - 1].children[0].type === "Card",
  );

  // -- GestureHandlerRootView forwards onLayout (deck viewport).
  const onLayout = () => {};
  const rootTree = GestureHandlerRootView({ onLayout, style: { flex: 1 } });
  check("GestureHandlerRootView forwards onLayout", rootTree.props.onLayout === onLayout);

  // -- Image source normalization (bare strings + AVIF originals).
  check(
    "bare string source normalized",
    imageSource.normalizeSource("https://cdn.example.com/x.jpg", 0).uri ===
      "https://cdn.example.com/x.jpg",
  );
  const avif = "https://media.tokrah.com/users/u1/post/2026/12/abc-123.avif";
  check(
    "AVIF original rewrites to WebP thumbnail",
    imageSource.normalizeSource({ uri: avif }, 0).uri ===
      "https://media.tokrah.com/users/u1/post/2026/12/thumbnails/abc-123.webp",
  );
  const profileAvif = "https://media.tokrah.com/users/u1/profile_photo/2026/12/p1.avif";
  check(
    "profile AVIF rewrites to 512 variant",
    imageSource.normalizeSource(profileAvif, 0).uri ===
      "https://media.tokrah.com/users/u1/profile_photo/2026/12/variants/p1-512.webp",
  );
  check(
    "non-Tokrah AVIF untouched",
    imageSource.normalizeSource("https://elsewhere.example.com/x.avif", 0).uri ===
      "https://elsewhere.example.com/x.avif",
  );
  // ExpoImage walks candidates on error before caller onError.
  const imgInst = makeInstance();
  const renderImage = () =>
    render(imgInst, () =>
      ExpoImageFabric({ source: avif, contentFit: "cover", style: {} }),
    );
  let imgTree = renderImage();
  check(
    "ExpoImage renders thumbnail candidate",
    imgTree.type === RNStub.Image &&
      imgTree.props.source.uri.endsWith("/thumbnails/abc-123.webp") &&
      imgTree.props.resizeMode === "cover",
  );
  imgTree.props.onError({});
  imgTree = renderImage();
  check(
    "ExpoImage error advances candidate",
    imgTree.props.source.uri.endsWith("/variants/abc-123-512.webp"),
  );

  // -- MapLibre raster stub: tiles, markers, circles, refs, press.
  const { lngLatToWorld, worldToLngLat, tileUrl } = MapLibre.__test;
  const roundTrip = worldToLngLat(
    ...Object.values(lngLatToWorld(-74.006, 40.7128, 10.5)),
    10.5,
  );
  check(
    "mercator round-trip",
    Math.abs(roundTrip[0] + 74.006) < 1e-9 && Math.abs(roundTrip[1] - 40.7128) < 1e-9,
  );
  check(
    "dark style uses dark tiles",
    tileUrl(
      "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json",
      11,
      1,
      2,
    ) === "https://basemaps.cartocdn.com/dark_all/11/1/2.png",
  );
  const mapRef = { current: null };
  const cameraRef = { current: null };
  const regionEvents = [];
  const pressEvents = [];
  let markerPresses = 0;
  const mapInst = makeInstance();
  const renderMap = () =>
    render(mapInst, () =>
      MapLibre.Map({
        ref: mapRef,
        mapStyle: "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json",
        style: { position: "absolute", left: 0, top: 0, right: 0, bottom: 0 },
        onRegionDidChange: (event) =>
          regionEvents.push(event.nativeEvent.userInteraction),
        onPress: (event) => pressEvents.push(event.nativeEvent.lngLat),
        children: [
          ReactStub.createElement(MapLibre.Camera, {
            ref: cameraRef,
            initialViewState: { center: [-74.006, 40.7128], zoom: 10.5 },
          }),
          ReactStub.createElement(
            MapLibre.GeoJSONSource,
            {
              id: "search",
              data: {
                type: "Feature",
                geometry: { type: "Point", coordinates: [-74.006, 40.7128] },
                properties: {},
              },
            },
            ReactStub.createElement(MapLibre.Layer, {
              id: "halo",
              type: "circle",
              paint: { "circle-color": "rgba(59,130,246,.16)", "circle-radius": 18 },
            }),
          ),
          ReactStub.createElement(
            MapLibre.Marker,
            {
              id: "event-1",
              lngLat: [-74.006, 40.7128],
              anchor: "bottom",
              onPress: () => markerPresses++,
            },
            ReactStub.createElement(RNStub.View, { style: { width: 40, height: 40 } }),
          ),
        ],
      }),
    );
  let mapTree = renderMap();
  const flat = [];
  const collect = (node) => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (node && typeof node === "object") {
      flat.push(node);
      (node.children || []).forEach(collect);
    }
  };
  collect(mapTree);
  const tileImages = flat.filter(
    (node) =>
      node.type === RNStub.Image &&
      node.props.source &&
      /dark_all\/12\//.test(node.props.source.uri),
  );
  check("map renders dark raster tiles at zoom+1", tileImages.length >= 4);
  const markerNode = flat.find(
    (node) =>
      node.type === RNStub.Pressable && node.props.style && node.props.style.width === 0,
  );
  check(
    "marker projected to viewport center",
    markerNode &&
      markerNode.props.style.left === 240 &&
      markerNode.props.style.top === 250,
  );
  markerNode.props.onPress();
  check("marker press fires", markerPresses === 1);
  const circleNode = flat.find(
    (node) =>
      node.props.style &&
      node.props.style.width === 36 &&
      node.props.style.borderRadius === 18,
  );
  check("geojson circle layer paints", !!circleNode);
  const bounds = await mapRef.current.getBounds();
  check(
    "getBounds brackets center",
    bounds[0] < -74.006 &&
      bounds[2] > -74.006 &&
      bounds[1] < 40.7128 &&
      bounds[3] > 40.7128,
  );
  const mapCenter = await mapRef.current.getCenter();
  check("getCenter", mapCenter[0] === -74.006 && mapCenter[1] === 40.7128);
  cameraRef.current.easeTo({ center: [-73.99, 40.73], zoom: 13.25, duration: 500 });
  await new Promise((resolve) => setTimeout(resolve, 5));
  mapTree = renderMap();
  const easedCenter = await mapRef.current.getCenter();
  check(
    "camera easeTo moves center + region event not user",
    easedCenter[0] === -73.99 && regionEvents.includes(false),
  );
  // Tap press reports lngLat at viewport center ~= map center.
  // (Wait out the marker-press suppression window first.)
  await new Promise((resolve) => setTimeout(resolve, 360));
  mapTree.props.onTouchStart({ nativeEvent: { pageX: 240, pageY: 250 } });
  mapTree.props.onTouchEnd({ nativeEvent: { locationX: 240, locationY: 250 } });
  check(
    "map tap reports lngLat",
    pressEvents.length === 1 && Math.abs(pressEvents[0][0] + 73.99) < 0.01,
  );

  console.log("SHIM CRASH-FIX TEST PASSED (" + passed + " checks)");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
