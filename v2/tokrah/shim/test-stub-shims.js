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
const { LegendList } = require("./legend-list");
const MobileAds = require("./stub-google-mobile-ads");
const GenericStub = require("./stub-generic");
const NativeModuleStub = require("./stub-native-module");
const TurboStub = require("./stub-turbo-module-registry");
// Reconciler react-native shim: stub the renderer it requires.
Module._load = function (request, ...args) {
  if (request === "react") return ReactStub;
  if (request.endsWith("sevyn-renderer.js"))
    return {
      render() {},
      // Reconciler ScrollView refs are raw instances; the shim
      // scrolls them through renderer.scrollTo (clamping there).
      scrollTo(inst, x, y) {
        // Clamp like the real renderer (content - viewport).
        inst.scrollX = Math.max(
          0,
          Math.min((inst.contentWidth || 0) - (inst.__layoutWidth || 0), x),
        );
        inst.scrollY = Math.max(
          0,
          Math.min((inst.contentHeight || 0) - (inst.__layoutHeight || 0), y),
        );
        (inst.__scrollCalls = inst.__scrollCalls || []).push({ x, y });
      },
    };
  return originalLoad.call(this, request, ...args);
};
const RNShim = require("./react-native");
Module._load = originalLoad;

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log("ok - " + name);
}

// -- Reanimated (W7): Animated.* wrap the RN components
//    (Fabric-safe — never raw host strings).
for (const name of ["View", "Text", "Image", "ScrollView", "FlatList"]) {
  const inst = makeInstance();
  const tree = render(inst, () => Reanimated.default[name]({ style: { opacity: 1 } }));
  check("Animated." + name + " renders RN " + name, tree.type === RNStub[name]);
}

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
    "AVIF original first (host decodes AVIF since S3)",
    imageSource.normalizeSource({ uri: avif }, 0).uri === avif,
  );
  check(
    "AVIF error fallback is WebP thumbnail",
    imageSource.normalizeSource({ uri: avif }, 1).uri ===
      "https://media.tokrah.com/users/u1/post/2026/12/thumbnails/abc-123.webp",
  );
  const profileAvif = "https://media.tokrah.com/users/u1/profile_photo/2026/12/p1.avif";
  check(
    "profile AVIF original first, 512 variant fallback",
    imageSource.normalizeSource(profileAvif, 0).uri === profileAvif &&
      imageSource.normalizeSource(profileAvif, 1).uri ===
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
    "ExpoImage renders AVIF original candidate",
    imgTree.type === RNStub.Image &&
      imgTree.props.source.uri.endsWith("/abc-123.avif") &&
      imgTree.props.resizeMode === "cover",
  );
  imgTree.props.onError({});
  imgTree = renderImage();
  check(
    "ExpoImage error advances to WebP thumbnail candidate",
    imgTree.props.source.uri.endsWith("/thumbnails/abc-123.webp"),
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
    "tiles are keyless OSM, never a keyed basemap",
    tileUrl("dark-matter", 11, 1, 2) === "https://tile.openstreetmap.org/11/1/2.png" &&
      tileUrl("positron", 11, 1, 2) === "https://tile.openstreetmap.org/11/1/2.png" &&
      MapLibre.__test.fallbackTileUrl(11, 1, 2) ===
        "https://tile.openstreetmap.de/11/1/2.png",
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
        mapStyle: "dark-matter",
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
      /tile\.openstreetmap\.org\/12\//.test(node.props.source.uri),
  );
  check("map renders OSM raster tiles at zoom+1", tileImages.length >= 4);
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

  // -- LegendList pagination: short page (never scrolls) fires
  //    onEndReached from layout/content-size; once per data
  //    length; horizontal axis; scroll near end fires.
  {
    let calls = 0;
    const inst2 = makeInstance();
    const renderLegend = (data) =>
      render(inst2, () =>
        LegendList({
          data,
          renderItem: ({ item }) => ReactStub.createElement(RNStub.View, { item }),
          onEndReached: () => calls++,
          onEndReachedThreshold: 0.5,
        }),
      );
    let legendTree = renderLegend([1, 2, 3]);
    legendTree.props.onLayout({
      nativeEvent: { layout: { width: 400, height: 800 } },
    });
    legendTree.props.onContentSizeChange(400, 300); // fits viewport
    check("legend short page paginates without scroll", calls === 1);
    legendTree.props.onContentSizeChange(400, 300);
    check("legend once per data length", calls === 1);
    legendTree = renderLegend([1, 2, 3, 4, 5, 6]);
    legendTree.props.onContentSizeChange(400, 500); // still short, data grew
    check("legend paginates again after data grows", calls === 2);
    legendTree.props.onScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 0 },
        layoutMeasurement: { width: 400, height: 800 },
        contentSize: { width: 400, height: 5000 },
      },
    });
    check("legend far from end does not paginate", calls === 2);
    legendTree = renderLegend([1, 2, 3, 4, 5, 6, 7]);
    legendTree.props.onScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 4300 },
        layoutMeasurement: { width: 400, height: 800 },
        contentSize: { width: 400, height: 5000 },
      },
    });
    check("legend scroll near end paginates", calls === 3);
  }
  {
    let calls = 0;
    const inst3 = makeInstance();
    const tree = render(inst3, () =>
      LegendList({
        horizontal: true,
        data: ["a", "b"],
        renderItem: ({ item }) => ReactStub.createElement(RNStub.View, { item }),
        onEndReached: () => calls++,
      }),
    );
    tree.props.onLayout({ nativeEvent: { layout: { width: 600, height: 60 } } });
    tree.props.onContentSizeChange(200, 60);
    check("legend horizontal short page paginates", calls === 1);
  }

  // -- Reconciler FlatList: header/footer/empty forwarded,
  //    contentContainerStyle kept, short page paginates.
  {
    let calls = 0;
    const inst4 = makeInstance();
    const renderFlat = (data) =>
      render(inst4, () =>
        RNShim.FlatList({
          data,
          renderItem: ({ item }) => ReactStub.createElement("View", { item }),
          ListHeaderComponent: () => ReactStub.createElement("Header"),
          ListFooterComponent: () => ReactStub.createElement("Footer"),
          ListEmptyComponent: () => ReactStub.createElement("Empty"),
          contentContainerStyle: { paddingTop: 76 },
          onEndReached: () => calls++,
        }),
      );
    let flatTree = renderFlat([1, 2]);
    const types = [];
    const collectTypes = (node) => {
      if (Array.isArray(node)) return node.forEach(collectTypes);
      if (node && typeof node === "object") {
        types.push(node.type);
        (node.children || []).forEach(collectTypes);
      }
    };
    collectTypes(flatTree);
    check(
      "flatlist forwards header/footer, keeps contentContainerStyle",
      types.some((t) => typeof t === "function") &&
        types.filter((t) => typeof t === "function").length >= 2 &&
        flatTree.props.contentContainerStyle.paddingTop === 76,
    );
    flatTree.props.onLayout({
      nativeEvent: { layout: { width: 400, height: 800 } },
    });
    flatTree.props.onContentSizeChange(400, 200);
    check("flatlist short page paginates", calls === 1);
    flatTree = renderFlat([]);
    const emptyTypes = [];
    const collectEmpty = (node) => {
      if (Array.isArray(node)) return node.forEach(collectEmpty);
      if (node && typeof node === "object") {
        emptyTypes.push(node.type);
        (node.children || []).forEach(collectEmpty);
      }
    };
    collectEmpty(flatTree);
    check(
      "flatlist empty component renders",
      emptyTypes.some((t) => typeof t === "function"),
    );
  }
  // -- LegendList chat scroll (2026-12-18): ref forwarded with
  //    scroll verbs, alignItemsAtEnd + maintainVisibleContent
  //    Position pin the bottom on mount/append, prepend preserves
  //    position, scrolled-up append does not yank.
  {
    const fakeNode = () => {
      const calls = [];
      return { calls, scrollTo: (o) => calls.push(o) };
    };
    const itemElements = (tree) => {
      const out = [];
      const walk = (node) => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (node && typeof node === "object") {
          if (node.props && node.props.item !== undefined) out.push(node);
          (node.children || []).forEach(walk);
        }
      };
      walk(tree);
      return out;
    };
    const chatRef = { current: null };
    const chatInst = makeInstance();
    const msg = (id) => ({ id });
    let messages = Array.from({ length: 20 }, (_, i) => msg("m" + (i + 1)));
    const renderChat = () =>
      render(chatInst, () =>
        LegendList({
          ref: chatRef,
          data: messages,
          keyExtractor: (item) => item.id,
          renderItem: ({ item }) =>
            ReactStub.createElement(RNStub.View, { item: item.id }),
          alignItemsAtEnd: true,
          maintainVisibleContentPosition: { autoscrollToBottomThreshold: 0.2 },
        }),
      );
    let chatTree = renderChat();
    check(
      "legend ref exposes scroll verbs",
      chatRef.current &&
        typeof chatRef.current.scrollToEnd === "function" &&
        typeof chatRef.current.scrollToOffset === "function" &&
        typeof chatRef.current.scrollToIndex === "function",
    );
    check(
      "legend alignItemsAtEnd hugs end",
      Array.isArray(chatTree.props.contentContainerStyle) &&
        chatTree.props.contentContainerStyle[1].justifyContent === "flex-end" &&
        chatTree.props.contentContainerStyle[1].flexGrow === 1,
    );
    const chatNode = fakeNode();
    chatTree.props.ref(chatNode);
    chatTree.props.onLayout({ nativeEvent: { layout: { width: 400, height: 800 } } });
    chatTree.props.onContentSizeChange(400, 2000);
    check(
      "legend initial mount pins bottom",
      chatNode.calls.length === 1 && chatNode.calls[0].y === 1200,
    );
    // New message while at the bottom: maintain pins, and the
    // chat screen's own onContentSizeChange scrollToEnd works.
    messages = [...messages, msg("m21")];
    chatTree = renderChat();
    chatTree.props.onContentSizeChange(400, 2100);
    check(
      "legend append pins bottom",
      chatNode.calls[chatNode.calls.length - 1].y === 1300,
    );
    chatRef.current.scrollToEnd({ animated: true });
    check(
      "legend ref scrollToEnd",
      chatNode.calls[chatNode.calls.length - 1].y === 1300 &&
        chatNode.calls[chatNode.calls.length - 1].animated === true,
    );
    // Scrolled up reading history: append must not yank.
    chatTree.props.onScrollBeginDrag({});
    chatTree.props.onScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 200 },
        layoutMeasurement: { width: 400, height: 800 },
        contentSize: { width: 400, height: 2100 },
      },
    });
    const callsBeforeAppend = chatNode.calls.length;
    messages = [...messages, msg("m22")];
    chatTree = renderChat();
    chatTree.props.onContentSizeChange(400, 2200);
    check(
      "legend append while scrolled up does not yank",
      chatNode.calls.length === callsBeforeAppend,
    );
    // History prepend while scrolled up: offset shifts by the
    // content delta so the same messages stay on screen.
    chatTree.props.onScrollBeginDrag({});
    chatTree.props.onScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 500 },
        layoutMeasurement: { width: 400, height: 800 },
        contentSize: { width: 400, height: 2200 },
      },
    });
    messages = [msg("h1"), msg("h2"), ...messages];
    chatTree = renderChat();
    chatTree.props.onContentSizeChange(400, 2400);
    check(
      "legend prepend preserves position",
      chatNode.calls[chatNode.calls.length - 1].y === 700 &&
        chatNode.calls[chatNode.calls.length - 1].animated === false,
    );
    // scrollToIndex from measured item layouts + viewPosition.
    itemElements(chatTree).forEach((el, i) =>
      el.props.onLayout({
        nativeEvent: { layout: { x: 0, y: i * 100, width: 400, height: 100 } },
      }),
    );
    chatRef.current.scrollToIndex({ index: 10, animated: false });
    check(
      "legend scrollToIndex measured",
      chatNode.calls[chatNode.calls.length - 1].y === 1000,
    );
    chatRef.current.scrollToIndex({ index: 10, viewPosition: 1, animated: false });
    check(
      "legend scrollToIndex viewPosition",
      chatNode.calls[chatNode.calls.length - 1].y === 300,
    );
    chatRef.current.scrollToOffset({ offset: 42, animated: false });
    check("legend scrollToOffset", chatNode.calls[chatNode.calls.length - 1].y === 42);

    // initialScrollIndex wins over the end pin.
    const idxRef = { current: null };
    const idxInst = makeInstance();
    const idxTree = render(idxInst, () =>
      LegendList({
        ref: idxRef,
        data: Array.from({ length: 50 }, (_, i) => i),
        renderItem: ({ item }) => ReactStub.createElement(RNStub.View, { item }),
        initialScrollIndex: 5,
        getItemLayout: (_data, index) => ({
          length: 100,
          offset: index * 100,
          index,
        }),
      }),
    );
    const idxNode = fakeNode();
    idxTree.props.ref(idxNode);
    idxTree.props.onLayout({ nativeEvent: { layout: { width: 400, height: 800 } } });
    idxTree.props.onContentSizeChange(400, 5000);
    check(
      "legend initialScrollIndex applied",
      idxNode.calls.length === 1 && idxNode.calls[0].y === 500,
    );

    // Inverted: newest first in data, rendered reversed, opens
    // at the visual bottom; scrollToEnd goes to the data end
    // (visual top); a prepended newest message pins the bottom.
    const invRef = { current: null };
    const invInst = makeInstance();
    let invData = ["n3", "n2", "n1"];
    const renderInv = () =>
      render(invInst, () =>
        LegendList({
          ref: invRef,
          inverted: true,
          maintainVisibleContentPosition: true,
          data: invData,
          keyExtractor: (item) => item,
          renderItem: ({ item }) => ReactStub.createElement(RNStub.View, { item }),
        }),
      );
    let invTree = renderInv();
    check(
      "legend inverted renders reversed",
      itemElements(invTree)
        .map((el) => el.props.item)
        .join() === "n1,n2,n3",
    );
    const invNode = fakeNode();
    invTree.props.ref(invNode);
    invTree.props.onLayout({ nativeEvent: { layout: { width: 400, height: 800 } } });
    invTree.props.onContentSizeChange(400, 2000);
    check(
      "legend inverted opens at visual bottom",
      invNode.calls[invNode.calls.length - 1].y === 1200,
    );
    invRef.current.scrollToEnd({ animated: false });
    check(
      "legend inverted scrollToEnd is data end",
      invNode.calls[invNode.calls.length - 1].y === 0,
    );
    invRef.current.scrollToOffset({ offset: 0, animated: false });
    check(
      "legend inverted scrollToOffset counts from bottom",
      invNode.calls[invNode.calls.length - 1].y === 1200,
    );
    invData = ["n4", ...invData];
    invTree = renderInv();
    invTree.props.onContentSizeChange(400, 2100);
    check(
      "legend inverted new message pins bottom",
      invNode.calls[invNode.calls.length - 1].y === 1300,
    );
  }

  // -- Maintain-only chat (Tokrah DM, 2026-12-21 GF65): no
  //    alignItemsAtEnd, maintainVisibleContentPosition: true.
  //    Opens on newest, stale host onScroll at 0 does not clear
  //    the pin, async content growth re-pins, user drag releases.
  {
    const fakeNode2 = () => {
      const calls = [];
      return { calls, scrollTo: (o) => calls.push(o) };
    };
    const dmRef = { current: null };
    const dmInst = makeInstance();
    let dmData = [];
    const renderDm = () =>
      render(dmInst, () =>
        LegendList({
          ref: dmRef,
          data: dmData,
          keyExtractor: (item) => item,
          renderItem: ({ item }) =>
            ReactStub.createElement(RNStub.View, { item }),
          maintainVisibleContentPosition: true,
        }),
      );
    let dmTree = renderDm();
    const dmNode = fakeNode2();
    dmTree.props.ref(dmNode);
    dmTree.props.onLayout({ nativeEvent: { layout: { width: 400, height: 800 } } });
    dmTree.props.onContentSizeChange(400, 0);
    // History loads async.
    dmData = Array.from({ length: 30 }, (_, i) => "d" + (i + 1));
    dmTree = renderDm();
    dmTree.props.onContentSizeChange(400, 3000);
    check(
      "maintain-only chat opens on newest",
      dmNode.calls.length > 0 && dmNode.calls[dmNode.calls.length - 1].y === 2200,
    );
    // Stale host scroll event at offset 0 must not clear pin.
    dmTree.props.onScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 0 },
        layoutMeasurement: { width: 400, height: 800 },
        contentSize: { width: 400, height: 3000 },
      },
    });
    // Cells measure / more history lands: growth re-pins.
    dmTree.props.onContentSizeChange(400, 3400);
    check(
      "maintain-only growth re-pins after stale onScroll",
      dmNode.calls[dmNode.calls.length - 1].y === 2600,
    );
    // User drags up to read history: append must not yank.
    dmTree.props.onScrollBeginDrag({});
    dmTree.props.onScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 400 },
        layoutMeasurement: { width: 400, height: 800 },
        contentSize: { width: 400, height: 3400 },
      },
    });
    const dmCalls = dmNode.calls.length;
    dmData = [...dmData, "d31"];
    dmTree = renderDm();
    dmTree.props.onContentSizeChange(400, 3500);
    check(
      "maintain-only append after drag does not yank",
      dmNode.calls.length === dmCalls,
    );
    // Prepend while reading history preserves position.
    dmData = ["h1", "h2", ...dmData];
    dmTree = renderDm();
    dmTree.props.onContentSizeChange(400, 3700);
    check(
      "maintain-only prepend preserves position",
      dmNode.calls[dmNode.calls.length - 1].y === 600,
    );
    // Host anchoring contract (2026-12-21): MVCP must reach the
    // host ScrollView normalized to the vendored prop shape —
    // boolean true dropped/normalized, never forwarded raw (the
    // Fabric props parser cannot read a boolean, and the host
    // anchors only when the prop is present).
    check(
      "maintain-only MVCP reaches ScrollView normalized",
      dmTree.props.maintainVisibleContentPosition != null &&
        dmTree.props.maintainVisibleContentPosition.minIndexForVisible === 0,
    );
  }
  {
    const mvcpRef = { current: null };
    const mvcpInst = makeInstance();
    const mvcpTree = render(mvcpInst, () =>
      LegendList({
        ref: mvcpRef,
        data: ["a"],
        keyExtractor: (item) => item,
        renderItem: ({ item }) =>
          ReactStub.createElement(RNStub.View, { item }),
        maintainVisibleContentPosition: {
          minIndexForVisible: 2,
          autoscrollToBottomThreshold: 120,
        },
        contentOffset: { x: 0, y: 42 },
      }),
    );
    check(
      "MVCP object normalized for host",
      mvcpTree.props.maintainVisibleContentPosition.minIndexForVisible === 2 &&
        mvcpTree.props.maintainVisibleContentPosition
          .autoscrollToTopThreshold === 120,
    );
    check(
      "contentOffset forwarded to ScrollView",
      mvcpTree.props.contentOffset.y === 42,
    );
  }

  // -- Reconciler FlatList scroll: same contract, plus the raw
  //    renderer-instance node path (no scrollTo method, no
  //    layout events — renderer.scrollTo does the move).
  {
    const flatRef = { current: null };
    const flatInst = makeInstance();
    let flatData = Array.from({ length: 20 }, (_, i) => "m" + (i + 1));
    const renderFlatChat = () =>
      render(flatInst, () =>
        RNShim.FlatList({
          ref: flatRef,
          data: flatData,
          keyExtractor: (item) => item,
          renderItem: ({ item }) => ReactStub.createElement("View", { item }),
          alignItemsAtEnd: true,
          maintainVisibleContentPosition: true,
          getItemLayout: (_data, index) => ({
            length: 100,
            offset: index * 100,
            index,
          }),
        }),
      );
    let flatChatTree = renderFlatChat();
    check(
      "flatlist ref exposes scroll verbs",
      flatRef.current &&
        typeof flatRef.current.scrollToEnd === "function" &&
        typeof flatRef.current.scrollToIndex === "function" &&
        typeof flatRef.current.scrollToOffset === "function",
    );
    const instanceNode = {
      type: "ScrollView",
      contentWidth: 400,
      contentHeight: 2000,
      scrollX: 0,
      scrollY: 0,
      __layoutWidth: 400,
      __layoutHeight: 800,
    };
    flatChatTree.props.ref(instanceNode);
    flatChatTree.props.onLayout({
      nativeEvent: { layout: { width: 400, height: 800 } },
    });
    flatChatTree.props.onContentSizeChange(400, 2000);
    check("flatlist initial mount pins bottom", instanceNode.scrollY === 1200);
    flatData = [...flatData, "m21"];
    instanceNode.contentHeight = 2100;
    flatChatTree = renderFlatChat();
    flatChatTree.props.onContentSizeChange(400, 2100);
    check("flatlist append pins bottom", instanceNode.scrollY === 1300);
    flatRef.current.scrollToIndex({ index: 3, animated: false });
    check("flatlist scrollToIndex getItemLayout", instanceNode.scrollY === 300);
    flatRef.current.scrollToOffset({ offset: 42, animated: false });
    check("flatlist scrollToOffset", instanceNode.scrollY === 42);
    flatRef.current.scrollToEnd({ animated: false });
    check("flatlist scrollToEnd", instanceNode.scrollY === 1300);
    // Prepend preserves: scrolled to 500, history adds 200px.
    flatChatTree.props.onScrollBeginDrag({});
    flatChatTree.props.onScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 500 },
        layoutMeasurement: { width: 400, height: 800 },
        contentSize: { width: 400, height: 2100 },
      },
    });
    flatData = ["h1", "h2", ...flatData];
    instanceNode.contentHeight = 2300;
    flatChatTree = renderFlatChat();
    flatChatTree.props.onContentSizeChange(400, 2300);
    check("flatlist prepend preserves position", instanceNode.scrollY === 700);
  }

  // -- Virtualization (2026-12-18): 1000 items mount only the
  //    window; spacers preserve total size; scrolling recycles;
  //    onStartReached/viewability; inverted + horizontal windows;
  //    SectionList windows; separator renders.
  {
    const mountedItems = (tree) => {
      const out = [];
      const walk = (node) => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (node && typeof node === "object") {
          if (node.props && node.props.item !== undefined) out.push(node.props.item);
          (node.children || []).forEach(walk);
        }
      };
      walk(tree);
      return out;
    };
    const spacers = (tree) => {
      const out = [];
      const walk = (node) => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (node && typeof node === "object") {
          const st = node.props && node.props.style;
          if (st && (st.height > 0 || st.width > 0) && node.props.item === undefined)
            out.push(st.height || st.width);
          (node.children || []).forEach(walk);
        }
      };
      walk(tree);
      return out;
    };
    const bigData = Array.from({ length: 1000 }, (_, i) => i);
    let endCalls = 0;
    let startCalls = 0;
    const viewableEvents = [];
    const bigInst = makeInstance();
    const bigRef = { current: null };
    const renderBig = () =>
      render(bigInst, () =>
        LegendList({
          ref: bigRef,
          data: bigData,
          keyExtractor: (item) => "k" + item,
          estimatedItemSize: 100,
          renderItem: ({ item }) => ReactStub.createElement(RNStub.View, { item }),
          onEndReached: () => endCalls++,
          onStartReached: () => startCalls++,
          onViewableItemsChanged: (e) => viewableEvents.push(e),
          viewabilityConfig: { itemVisiblePercentThreshold: 50 },
        }),
      );
    let bigTree = renderBig();
    check("virtualized initial mount bounded", mountedItems(bigTree).length === 10);
    check(
      "virtualized bottom spacer preserves total",
      spacers(bigTree).length === 1 && spacers(bigTree)[0] === 99000,
    );
    const bigNode = {
      calls: [],
      scrollTo(o) {
        this.calls.push(o);
      },
    };
    bigTree.props.ref(bigNode);
    bigTree.props.onLayout({ nativeEvent: { layout: { width: 400, height: 800 } } });
    bigTree.props.onContentSizeChange(400, 100000);
    bigTree = renderBig();
    const atTop = mountedItems(bigTree);
    check(
      "virtualized window at top bounded with overscan",
      atTop.length > 10 && atTop.length <= 40 && atTop[0] === 0,
    );
    check("onStartReached fires at top once", startCalls === 1);
    check(
      "viewability reports visible items",
      viewableEvents.length >= 1 &&
        viewableEvents[viewableEvents.length - 1].viewableItems.length === 8,
    );
    // Scroll deep: window recycles to the middle, top items gone.
    bigTree.props.onScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 50000 },
        layoutMeasurement: { width: 400, height: 800 },
        contentSize: { width: 400, height: 100000 },
      },
    });
    bigTree = renderBig();
    const mid = mountedItems(bigTree);
    check(
      "virtualized window recycles on scroll",
      mid.length <= 40 && mid[0] > 400 && mid.indexOf(500) >= 0 && mid.indexOf(0) < 0,
    );
    const midSpacers = spacers(bigTree);
    check(
      "virtualized spacers sum with window to total",
      midSpacers.length === 2 &&
        midSpacers[0] + mid.length * 100 + midSpacers[1] === 100000,
    );
    check("onEndReached not fired mid-list", endCalls === 0);
    // Scroll to the end: end reached once, last item mounted.
    bigTree.props.onScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 99200 },
        layoutMeasurement: { width: 400, height: 800 },
        contentSize: { width: 400, height: 100000 },
      },
    });
    bigTree = renderBig();
    const atEnd = mountedItems(bigTree);
    check(
      "virtualized window at end mounts last item",
      atEnd[atEnd.length - 1] === 999 && atEnd.length <= 40,
    );
    check("onEndReached fires once at end", endCalls === 1);
    // scrollToIndex into unmounted territory mounts destination.
    bigRef.current.scrollToIndex({ index: 250, animated: false });
    bigTree = renderBig();
    check(
      "scrollToIndex mounts destination window",
      mountedItems(bigTree).indexOf(250) >= 0,
    );

    // Inverted big list: initial window is the visual bottom
    // (data head), rendered reversed.
    const invBigInst = makeInstance();
    const invBigTree = render(invBigInst, () =>
      LegendList({
        inverted: true,
        data: bigData,
        keyExtractor: (item) => "k" + item,
        estimatedItemSize: 100,
        renderItem: ({ item }) => ReactStub.createElement(RNStub.View, { item }),
      }),
    );
    const invMounted = mountedItems(invBigTree);
    check(
      "inverted virtualized initial window at data head reversed",
      invMounted.length === 10 && invMounted[0] === 9 && invMounted[9] === 0,
    );

    // Horizontal big list windows on x.
    const horizInst = makeInstance();
    const renderHoriz = () =>
      render(horizInst, () =>
        LegendList({
          horizontal: true,
          data: bigData,
          keyExtractor: (item) => "k" + item,
          estimatedItemSize: 60,
          renderItem: ({ item }) => ReactStub.createElement(RNStub.View, { item }),
        }),
      );
    let horizTree = renderHoriz();
    check(
      "horizontal virtualized initial mount bounded",
      mountedItems(horizTree).length === 10 && spacers(horizTree)[0] === 990 * 60,
    );
    horizTree.props.onLayout({ nativeEvent: { layout: { width: 600, height: 60 } } });
    horizTree.props.onScroll({
      nativeEvent: {
        contentOffset: { x: 30000, y: 0 },
        layoutMeasurement: { width: 600, height: 60 },
        contentSize: { width: 60000, height: 60 },
      },
    });
    horizTree = renderHoriz();
    const horizMounted = mountedItems(horizTree);
    check(
      "horizontal window recycles on x scroll",
      horizMounted.length <= 60 &&
        horizMounted.indexOf(500) >= 0 &&
        horizMounted.indexOf(0) < 0,
    );

    // Reconciler FlatList: getItemLayout fast path + separator.
    const flatBigInst = makeInstance();
    const renderFlatBig = () =>
      render(flatBigInst, () =>
        RNShim.FlatList({
          data: bigData,
          keyExtractor: (item) => "k" + item,
          getItemLayout: (_data, index) => ({
            length: 50,
            offset: index * 50,
            index,
          }),
          ItemSeparatorComponent: () => ReactStub.createElement("Sep"),
          renderItem: ({ item }) => ReactStub.createElement("View", { item }),
        }),
      );
    let flatBigTree = renderFlatBig();
    check(
      "flatlist virtualized initial mount bounded",
      mountedItems(flatBigTree).length === 10,
    );
    flatBigTree.props.onLayout({
      nativeEvent: { layout: { width: 400, height: 800 } },
    });
    flatBigTree.props.onScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 25000 },
        layoutMeasurement: { width: 400, height: 800 },
        contentSize: { width: 400, height: 50000 },
      },
    });
    flatBigTree = renderFlatBig();
    const flatMid = mountedItems(flatBigTree);
    let sepCount = 0;
    const countSep = (node) => {
      if (Array.isArray(node)) return node.forEach(countSep);
      if (node && typeof node === "object") {
        if (
          node.props &&
          typeof node.props.key === "string" &&
          node.props.key.indexOf("sep-") === 0
        )
          sepCount++;
        (node.children || []).forEach(countSep);
      }
    };
    countSep(flatBigTree);
    check(
      "flatlist window recycles with separators",
      flatMid.length <= 90 && flatMid.indexOf(500) >= 0 && sepCount >= flatMid.length - 1,
    );

    // SectionList: 50 sections x 20 items windows too.
    const sections = Array.from({ length: 50 }, (_, si) => ({
      title: "S" + si,
      data: Array.from({ length: 20 }, (_, i) => si * 20 + i),
    }));
    const secInst = makeInstance();
    const renderSec = () =>
      render(secInst, () =>
        RNShim.SectionList({
          sections,
          estimatedItemSize: 50,
          renderSectionHeader: ({ section }) =>
            ReactStub.createElement("Header", { item: "h-" + section.title }),
          renderItem: ({ item }) => ReactStub.createElement("View", { item }),
        }),
      );
    let secTree = renderSec();
    check(
      "sectionlist virtualized initial mount bounded",
      mountedItems(secTree).length <= 12,
    );
    secTree.props.onLayout({ nativeEvent: { layout: { width: 400, height: 800 } } });
    secTree.props.onScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 25000 },
        layoutMeasurement: { width: 400, height: 800 },
        contentSize: { width: 400, height: 52400 },
      },
    });
    secTree = renderSec();
    const secMid = mountedItems(secTree);
    check(
      "sectionlist window recycles on scroll",
      secMid.length <= 90 && secMid.indexOf(0) < 0,
    );
    // Big chat: virtualized, opens pinned to newest, append
    // pins, scrolled-up append does not yank, prepend preserves.
    const chatBigInst = makeInstance();
    let chatMsgs = Array.from({ length: 500 }, (_, i) => "m" + i);
    const renderChatBig = () =>
      render(chatBigInst, () =>
        LegendList({
          data: chatMsgs,
          keyExtractor: (item) => item,
          estimatedItemSize: 60,
          alignItemsAtEnd: true,
          maintainVisibleContentPosition: { autoscrollToBottomThreshold: 0.2 },
          renderItem: ({ item }) => ReactStub.createElement(RNStub.View, { item }),
        }),
      );
    let chatBigTree = renderChatBig();
    const chatBigMounted = mountedItems(chatBigTree);
    check(
      "big chat initial window at newest, bounded",
      chatBigMounted.length === 10 &&
        chatBigMounted[chatBigMounted.length - 1] === "m499",
    );
    const chatBigNode = {
      calls: [],
      scrollTo(o) {
        this.calls.push(o);
      },
    };
    chatBigTree.props.ref(chatBigNode);
    chatBigTree.props.onLayout({
      nativeEvent: { layout: { width: 400, height: 800 } },
    });
    chatBigTree.props.onContentSizeChange(400, 30000);
    check(
      "big chat opens pinned to bottom",
      chatBigNode.calls[chatBigNode.calls.length - 1].y === 29200,
    );
    chatMsgs = [...chatMsgs, "m500"];
    chatBigTree = renderChatBig();
    chatBigTree.props.onContentSizeChange(400, 30060);
    check(
      "big chat append pins bottom",
      chatBigNode.calls[chatBigNode.calls.length - 1].y === 29260,
    );
    chatBigTree.props.onScrollBeginDrag({});
    chatBigTree.props.onScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 10000 },
        layoutMeasurement: { width: 400, height: 800 },
        contentSize: { width: 400, height: 30060 },
      },
    });
    const chatCallsBefore = chatBigNode.calls.length;
    chatMsgs = [...chatMsgs, "m501"];
    chatBigTree = renderChatBig();
    chatBigTree.props.onContentSizeChange(400, 30120);
    check(
      "big chat scrolled-up append does not yank",
      chatBigNode.calls.length === chatCallsBefore,
    );
    chatMsgs = ["h0", "h1", ...chatMsgs];
    chatBigTree = renderChatBig();
    chatBigTree.props.onContentSizeChange(400, 30240);
    check(
      "big chat prepend preserves position",
      chatBigNode.calls[chatBigNode.calls.length - 1].y === 10120,
    );
  }

  // -- NativeAd surface (GF65 Reels/Home ad-slot crashes
  //    2026-12-17): createForAdRequest exists and rejects no-fill
  //    (Tokrah .catch collapses the slot); enums/views/TestIds the
  //    feed/reel components read are all present.
  check(
    "NativeAd.createForAdRequest is a function",
    typeof MobileAds.NativeAd.createForAdRequest === "function",
  );
  let noFill = null;
  await MobileAds.NativeAd.createForAdRequest("unit", {}).catch((e) => {
    noFill = e;
  });
  check(
    "NativeAd request rejects no-fill, never fabricates",
    noFill && /no-fill/.test(noFill.message),
  );
  check(
    "NativeAd enums + views + TestIds present",
    MobileAds.NativeAdEventType.IMPRESSION &&
      MobileAds.NativeAssetType.HEADLINE &&
      MobileAds.NativeMediaAspectRatio.PORTRAIT &&
      MobileAds.NativeAdChoicesPlacement.TOP_RIGHT &&
      MobileAds.TestIds.NATIVE &&
      MobileAds.TestIds.ADAPTIVE_BANNER &&
      typeof MobileAds.NativeAdView === "function" &&
      typeof MobileAds.NativeAsset === "function" &&
      typeof MobileAds.NativeMediaView === "function",
  );

  // -- Modal overlay (GF65 identity switch sheet 2026-12-18):
  //    visible transparent fade modal is a full-window absolute
  //    overlay (not inline flex:1 collapsing in the header),
  //    transparent honoured, opacity animated; hidden = null.
  {
    const inst = makeInstance();
    const tree = render(inst, () =>
      RNShim.Modal({
        visible: true,
        transparent: true,
        animationType: "fade",
        children: ReactStub.createElement("View", { testID: "sheet" }),
      }),
    );
    const style = tree.props.style;
    check(
      "modal overlay absolute full-window topmost",
      style[0].position === "absolute" &&
        style[0].left === 0 &&
        style[0].top === 0 &&
        style[0].width > 0 &&
        style[0].height > 0 &&
        style[0].zIndex === 9999,
    );
    check(
      "modal transparent honoured + fade opacity animated",
      style[0].backgroundColor === "transparent" &&
        style[1] &&
        style[1].opacity !== undefined,
    );
    const inst2 = makeInstance();
    const hidden = render(inst2, () =>
      RNShim.Modal({ visible: false, transparent: true, children: null }),
    );
    check("modal hidden renders null", hidden === null);
  }

  // -- S1 fake-success purge: unknown generic/native/turbo calls
  //    reject loudly (never resolve undefined, never bare undefined
  //    that crashes at .then); stubs themselves are never thenable
  //    (await would hang); listener registration stays a real
  //    subscription so mount cannot crash.
  check("generic stub not thenable", GenericStub.default.then === undefined);
  let genericErr = null;
  await GenericStub.default.someAsyncThing().catch((e) => {
    genericErr = e;
  });
  check(
    "generic stub call rejects unsupported",
    genericErr && genericErr.code === "ERR_SEVYNOS_UNSUPPORTED",
  );
  let nativeErr = null;
  await NativeModuleStub.default.SomeModule.someMethod().catch((e) => {
    nativeErr = e;
  });
  check(
    "native module method rejects + listener remove rides along",
    nativeErr &&
      nativeErr.code === "ERR_SEVYNOS_UNSUPPORTED" &&
      typeof NativeModuleStub.default.SomeModule.addListener().remove === "function",
  );
  let turboErr = null;
  await TurboStub.get("SomeTurbo")
    .someMethod()
    .catch((e) => {
      turboErr = e;
    });
  check(
    "turbo module method rejects unsupported",
    turboErr && turboErr.code === "ERR_SEVYNOS_UNSUPPORTED",
  );
  check(
    "expo-image prefetch resolves true without native prefetch",
    (await ExpoImageFabric.prefetch("https://example.com/a.jpg")) === true,
  );

  console.log("SHIM CRASH-FIX TEST PASSED (" + passed + " checks)");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
