"use strict";
// Tokrah media-picker contract tests:
// node v2/tokrah/shim/test-stub-media-picker.js
//
// The fake host speaks the REAL sevyn CLI formats — `sevyn files
// list` prints "<type> <name>" lines (cmd_files_list) and `sevyn
// files stat` prints "<size>\t<mtime>\t<type>\t<path>" — with
// the exec exit-code prefix. The old Wave-E test mocked bare
// filenames and encoded the wrong contract; that is how the
// "f photo.jpg" uri bug shipped.
const assert = require("node:assert/strict");

const DIRS = {
  "/data/photos": [
    ["f", "old.jpg"],
    ["d", "album"],
    ["f", ".hidden.jpg"],
    ["f", "notes.txt"],
  ],
  "/data/photos/album": [["f", "nested pic.png"]],
  "/data/Pictures": [["f", "shot.webp"]],
  "/data/camera": [],
  "/data/videos": [["f", "clip.mp4"]],
  "/data/Downloads": [["f", "song.mp3"]],
  "/data/Desktop": [["f", "desktop.png"]],
  "/data/Documents": [["f", "document-video.mov"]],
  "/data/Music": [["f", "track.m4a"]],
  "/media": [["d", "USB Stick"]],
  "/media/USB Stick": [["f", "stick-photo.jpg"]],
  "/data": [
    ["f", "top.jpg"],
    ["d", "photos"],
    ["f", "loose.mp4"],
  ],
};
const STATS = {
  "/data/photos/old.jpg": [100, 1700000000],
  "/data/photos/album/nested pic.png": [200, 1700003000],
  "/data/Pictures/shot.webp": [300, 1700002000],
  "/data/videos/clip.mp4": [4000, 1700004000],
  "/data/Downloads/song.mp3": [500, 1700001000],
  "/data/Desktop/desktop.png": [900, 1700007000],
  "/data/Documents/document-video.mov": [1000, 1700008000],
  "/data/Music/track.m4a": [600, 1700005000],
  "/media/USB Stick/stick-photo.jpg": [1100, 1700009000],
  "/data/top.jpg": [700, 1700006000],
  "/data/loose.mp4": [800, 1700000500],
};
const calls = [];
let menuPickHandler = null;
let menuDismissHandler = null;
let menuItems = null;
let nextPick = null; // item id to pick, or "dismiss"
const copied = [];

global.Sevyn = {
  execAsync: async (cmd) => {
    calls.push(cmd);
    const unquote = (s) => s.replace(/^"|"$/g, "").replace(/\\(.)/g, "$1");
    let m = cmd.match(/^sevyn files list "([^"]*)"$/);
    if (m) {
      const entries = DIRS[unquote(m[1])];
      if (!entries) return "1\n";
      return "0\n" + entries.map(([t, n]) => t + " " + n).join("\n") + "\n";
    }
    m = cmd.match(/^sevyn files stat (.+)$/);
    if (m) {
      const paths = [...m[1].matchAll(/"([^"]*)"/g)].map((x) => unquote(x[1]));
      const lines = paths.map((p) => {
        const st = STATS[p];
        return st ? st[0] + "\t" + st[1] + "\tf\t" + p : "-1\t0\t?\t" + p;
      });
      return "0\n" + lines.join("\n") + "\n";
    }
    if (cmd.startsWith("sevyn files mkdir")) return "0\ncreated\n";
    if (cmd.startsWith("sevyn files copy")) return "0\ncopied\n";
    if (cmd.startsWith("sevyn camera capture")) {
      const path = unquote(cmd.match(/"([^"]*)"$/)[1]);
      STATS[path] = [12345, 1700009000];
      return "0\ncaptured " + path + "\n";
    }
    return "1\n";
  },
  openMenu: (opts) => {
    menuItems = opts.items;
    setTimeout(() => {
      if (nextPick === "dismiss") menuDismissHandler({ menu: "inline" });
      else if (nextPick) menuPickHandler({ menu: "inline", item: nextPick });
    }, 0);
    return true;
  },
  onMenuPick: (fn) => {
    menuPickHandler = fn;
  },
  onMenuDismiss: (fn) => {
    menuDismissHandler = fn;
  },
  appFileCopyFrom: (src, rel) => {
    copied.push([src, rel]);
    if (src.includes("..")) throw new Error("refused");
    return { size: 4242 };
  },
};

(async () => {
  const scan = require("./media-scan.js");
  // Real list format: type prefix stripped, spaces in names kept.
  assert.deepEqual(scan.parseListOutput("f a b.jpg\nd album\nl link\n"), [
    { type: "f", name: "a b.jpg" },
    { type: "d", name: "album" },
    { type: "l", name: "link" },
  ]);
  assert.equal(scan.execBody("0\nf a.jpg\n"), "f a.jpg\n");
  assert.equal(scan.execBody("1\n"), null);
  assert.equal(scan.execBody("ERR nope"), null);

  const ML = require("./stub-expo-media-library.js");
  // The exact TokrahMediaPicker gate that used to throw.
  assert.equal(await ML.isAvailableAsync(), true);
  const perm = await ML.requestPermissionsAsync();
  assert.equal(perm.status, "granted");
  assert.equal(perm.granted, true);
  assert.equal(typeof ML.addListener, "function");
  assert.equal((await ML.presentPermissionsPickerAsync()).granted, true);

  const page = await ML.getAssetsAsync({
    first: 60,
    mediaType: [ML.MediaType.photo, ML.MediaType.video],
    sortBy: [[ML.SortBy.creationTime, false]],
    resolveWithFullInfo: false,
  });
  const names = page.assets.map((a) => a.filename);
  // Newest-first by real mtime; hidden/non-media excluded; nested,
  // Desktop/Documents, mounted-volume, and /data top-level media
  // are all part of device Recents.
  assert.deepEqual(names, [
    "stick-photo.jpg",
    "document-video.mov",
    "desktop.png",
    "top.jpg",
    "clip.mp4",
    "nested pic.png",
    "shot.webp",
    "loose.mp4",
    "old.jpg",
  ]);
  for (const a of page.assets) {
    assert.ok(!a.uri.includes("/f "), "uri must not carry the type prefix: " + a.uri);
    assert.ok(a.uri.startsWith("file:///"));
    assert.ok(a.creationTime > 0, "creationTime from stat");
  }
  const nested = page.assets.find((a) => a.filename === "nested pic.png");
  assert.equal(nested.uri, "file:///data/photos/album/nested pic.png");
  assert.equal(page.totalCount, 9);
  assert.equal(page.hasNextPage, false);
  assert.equal(perm.expires, "never");

  const ascending = await ML.getAssetsAsync({
    first: 2,
    mediaType: ["photo", "video"],
    sortBy: [[ML.SortBy.creationTime, true]],
  });
  assert.deepEqual(
    ascending.assets.map((a) => a.filename),
    ["old.jpg", "loose.mp4"],
  );
  const staleCursor = await ML.getAssetsAsync({
    first: 60,
    mediaType: ["photo", "video"],
    after: "/data/photos/deleted-between-pages.jpg",
  });
  assert.deepEqual(staleCursor.assets, []);
  assert.equal(staleCursor.hasNextPage, false);

  // Pagination by cursor.
  const p1 = await ML.getAssetsAsync({ mediaType: ["photo"], first: 2 });
  assert.equal(p1.assets.length, 2);
  assert.equal(p1.hasNextPage, true);
  const p2 = await ML.getAssetsAsync({
    mediaType: ["photo"],
    first: 2,
    after: p1.endCursor,
  });
  assert.ok(p2.assets.length >= 1);
  assert.notEqual(p2.assets[0].id, p1.assets[0].id);

  // finish() path: getAssetInfoAsync must not return null.
  const info = await ML.getAssetInfoAsync(page.assets[0]);
  assert.equal(info.localUri, page.assets[0].uri);
  assert.equal(info.fileSize, 1100);

  const albums = await ML.getAlbumsAsync();
  assert.ok(albums.some((a) => a.id === "/data/photos" && a.assetCount >= 1));

  const saved = await ML.createAssetAsync("file:///data/Downloads/song.mp3");
  assert.equal(saved.localUri, "file:///data/photos/song.mp3");
  assert.ok(calls.some((c) => c.startsWith("sevyn files copy")));

  const IP = require("./stub-expo-image-picker.js");
  assert.equal((await IP.requestMediaLibraryPermissionsAsync()).granted, true);
  assert.equal((await IP.getCameraPermissionsAsync()).granted, true);
  nextPick = "media-pick-0";
  const picked = await IP.launchImageLibraryAsync({ mediaTypes: ["images"] });
  assert.equal(picked.canceled, false);
  assert.equal(picked.assets[0].fileName, "stick-photo.jpg");
  assert.equal(picked.assets[0].type, "image");
  assert.equal(picked.assets[0].mimeType, "image/jpeg");
  assert.equal(picked.assets[0].fileSize, 1100);
  assert.ok(menuItems.length >= 1 && menuItems[0].label === "stick-photo.jpg");
  nextPick = "dismiss";
  const cancelled = await IP.launchImageLibraryAsync({});
  assert.equal(cancelled.canceled, true);
  const shot = await IP.launchCameraAsync({});
  assert.equal(shot.canceled, false);
  assert.ok(shot.assets[0].uri.startsWith("file:///data/camera/tokrah-"));
  assert.equal(shot.assets[0].fileSize, 12345);

  const DP = require("./stub-expo-document-picker.js");
  nextPick = "media-pick-0";
  const doc = await DP.getDocumentAsync({ type: "audio/*" });
  assert.equal(doc.canceled, false);
  // Newest audio across Music/Downloads: track.m4a.
  assert.equal(doc.assets[0].name, "track.m4a");
  assert.equal(doc.assets[0].mimeType, "audio/mp4");
  assert.equal(doc.assets[0].size, 600);

  const FS = require("./stub-expo-file-system.js");
  await FS.copyAsync({
    from: "file:///data/photos/old.jpg",
    to: FS.cacheDirectory + "picked-old.jpg",
  });
  assert.deepEqual(copied[copied.length - 1], [
    "/data/photos/old.jpg",
    ".cache/picked-old.jpg",
  ]);
  const finfo = await FS.getInfoAsync("file:///data/photos/old.jpg");
  assert.equal(finfo.exists, true);
  assert.equal(finfo.size, 100);

  // Tokrah Recents is a four-column LegendList. The shim must group
  // tiles into rows (not one vertical stack) and drive pagination
  // from scroll position.
  const Module = require("node:module");
  const ReactStub = {
    Fragment: "Fragment",
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat() };
    },
    useRef(initial) {
      if (!this._legendRef) this._legendRef = { current: initial };
      return this._legendRef;
    },
  };
  const RNStub = {
    ScrollView: function ScrollView() {},
    View: function View() {},
  };
  const originalLoad = Module._load;
  Module._load = function (request, ...args) {
    if (request === "react") return ReactStub;
    if (request === "react-native") return RNStub;
    return originalLoad.call(this, request, ...args);
  };
  delete require.cache[require.resolve("./stub-legend-list.js")];
  const { LegendList } = require("./stub-legend-list.js");
  Module._load = originalLoad;
  let endReached = 0;
  const grid = LegendList({
    data: ["camera", "a", "b", "c", "d"],
    numColumns: 4,
    columnWrapperStyle: { columnGap: 2, rowGap: 2 },
    keyExtractor: (item) => item,
    onEndReached: () => {
      endReached += 1;
    },
    onEndReachedThreshold: 0.5,
    renderItem: ({ item }) => item,
  });
  assert.equal(grid.type, RNStub.ScrollView);
  const rows = grid.children.filter((child) => child && child.type === RNStub.View);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].children.length, 4);
  assert.equal(rows[1].children.length, 1);
  assert.deepEqual(rows[0].props.style[1], { columnGap: 2, rowGap: 2 });
  grid.props.onScroll({
    nativeEvent: {
      contentOffset: { y: 900 },
      layoutMeasurement: { height: 400 },
      contentSize: { height: 1400 },
    },
  });
  grid.props.onScroll({
    nativeEvent: {
      contentOffset: { y: 950 },
      layoutMeasurement: { height: 400 },
      contentSize: { height: 1400 },
    },
  });
  assert.equal(endReached, 1);

  console.log("MEDIA PICKER PASS");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
