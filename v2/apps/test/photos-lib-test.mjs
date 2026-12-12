// Unit tests for the Photos pure library (v2/apps/src/photos-lib.ts).
//
// Mirrors the repo's test style (node:assert/strict, "ok - name"
// lines). Run with node 24 from v2/apps (native TS type-stripping —
// the lib uses erasable syntax only, no enums):
//   node test/photos-lib-test.mjs
// No Sevyn host, no repo imports: the lib is pure data shaping.
// The .mjs suffix matters: v2/apps/package.json has no
// "type": "module", so a .js test would load as CommonJS and the
// ESM imports below would fail.

import assert from "node:assert/strict";
import {
  albumCover,
  albumPhotos,
  createAlbum,
  emptyLibraryState,
  extensionOf,
  gridCellRect,
  gridColumns,
  gridGeometry,
  gridRows,
  gridWrapperHeight,
  groupPhotosByDay,
  isDecodableName,
  isImageName,
  isVideoName,
  matchesQuery,
  memoriesFor,
  PICTURES_DIR,
  parseLibraryState,
  parsePhotoDate,
  quoteArg,
  searchCellWidth,
  searchPhotos,
  serializeLibraryState,
  smartAlbums,
  sortPhotosNewestFirst,
  toggleFavourite,
} from "../src/photos-lib.ts";

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

const photo = (name, dir = "/data/photos") => ({
  name,
  path: dir + "/" + name,
});

check("isImageName covers png/jpg/jpeg/webp/gif, not mp4/txt", () => {
  assert.equal(isImageName("a.png"), true);
  assert.equal(isImageName("A.JPG"), true);
  assert.equal(isImageName("a.jpeg"), true);
  assert.equal(isImageName("a.webp"), true);
  assert.equal(isImageName("a.gif"), true);
  assert.equal(isImageName("a.mp4"), false);
  assert.equal(isImageName("notes.txt"), false);
  assert.equal(isImageName("noext"), false);
});

check("isVideoName covers mp4/mov/webm only", () => {
  assert.equal(isVideoName("clip.mp4"), true);
  assert.equal(isVideoName("clip.MOV"), true);
  assert.equal(isVideoName("clip.webm"), true);
  assert.equal(isVideoName("clip.png"), false);
});

check(
  "isDecodableName covers png/jpg/jpeg/webp (shared image-decode.h, B1d #392 + M2)",
  () => {
    assert.equal(isDecodableName("a.png"), true);
    assert.equal(isDecodableName("a.jpg"), true);
    assert.equal(isDecodableName("a.JPEG"), true);
    assert.equal(isDecodableName("a.webp"), true);
    assert.equal(isDecodableName("a.WEBP"), true);
    assert.equal(isDecodableName("a.gif"), false);
  },
);

check("parsePhotoDate reads camera-<ms> names", () => {
  // Noon UTC: the same calendar day from UTC-12 through UTC+11,
  // so the expectation holds on any CI/dev timezone.
  const ms = 1796644800000; // 2026-12-07T12:00:00Z
  const d = new Date(ms);
  assert.deepEqual(parsePhotoDate("camera-" + ms + ".jpg"), {
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
  });
});

check("parsePhotoDate reads dashed and 8-digit names", () => {
  assert.deepEqual(parsePhotoDate("IMG_20261207_123456.jpg"), {
    year: 2026,
    month: 12,
    day: 7,
  });
  assert.deepEqual(parsePhotoDate("Screenshot 2026-11-30 at 9.41.02.png"), {
    year: 2026,
    month: 11,
    day: 30,
  });
  assert.deepEqual(parsePhotoDate("PXL_20260115_083000.jpg"), {
    year: 2026,
    month: 1,
    day: 15,
  });
  assert.deepEqual(parsePhotoDate("2026_02_28-trip.png"), {
    year: 2026,
    month: 2,
    day: 28,
  });
});

check("parsePhotoDate rejects bad months/days and dateless names", () => {
  assert.equal(parsePhotoDate("IMG_20261340_1.jpg"), null);
  assert.equal(parsePhotoDate("IMG_20260015.jpg"), null);
  assert.equal(parsePhotoDate("IMG_20261200.jpg"), null);
  assert.equal(parsePhotoDate("IMG_20261232.jpg"), null);
  assert.equal(parsePhotoDate("holiday.png"), null);
  assert.equal(parsePhotoDate("camera-abc.jpg"), null);
});

check("sortPhotosNewestFirst orders by date desc, name desc, undated last", () => {
  const photos = [
    photo("IMG_20261201_a.jpg"),
    photo("holiday.png"),
    photo("IMG_20261207_b.jpg"),
    photo("IMG_20261207_a.jpg"),
    photo("camera-1796644800000.jpg"),
  ];
  const names = sortPhotosNewestFirst(photos).map((p) => p.name);
  assert.deepEqual(names, [
    "camera-1796644800000.jpg",
    "IMG_20261207_b.jpg",
    "IMG_20261207_a.jpg",
    "IMG_20261201_a.jpg",
    "holiday.png",
  ]);
});

check("groupPhotosByDay groups newest first with counts, undated last", () => {
  const groups = groupPhotosByDay([
    photo("IMG_20261201_a.jpg"),
    photo("holiday.png"),
    photo("IMG_20261207_b.jpg"),
    photo("IMG_20261207_a.jpg"),
  ]);
  assert.deepEqual(
    groups.map((g) => [g.key, g.label, g.sublabel, g.photos.length]),
    [
      ["2026-12-07", "December 7, 2026", "2 photos", 2],
      ["2026-12-01", "December 1, 2026", "1 photo", 1],
      ["undated", "Undated", "1 photo", 1],
    ],
  );
});

check("memoriesFor makes one memory per month with a day range", () => {
  const memories = memoriesFor([
    photo("IMG_20261203_a.jpg"),
    photo("IMG_20261209_a.jpg"),
    photo("IMG_20261130_a.jpg"),
    photo("holiday.png"),
  ]);
  assert.equal(memories.length, 2);
  assert.equal(memories[0].id, "memory-2026-12");
  assert.equal(memories[0].title, "December 2026");
  assert.equal(memories[0].subtitle, "December 3 – 9, 2026 · 2 photos");
  assert.equal(memories[0].cover, "/data/photos/IMG_20261209_a.jpg");
  assert.equal(memories[1].title, "November 2026");
  assert.equal(memories[1].subtitle, "November 30, 2026 · 1 photo");
});

check("smartAlbums: favourites intersect, recents capped, screenshots, videos", () => {
  const photos = [
    photo("IMG_20261207_a.jpg"),
    photo("Screenshot 2026-12-06.png"),
    photo("clip.mp4"),
    photo("gone.png"),
  ];
  const albums = smartAlbums(photos, [
    "/data/photos/IMG_20261207_a.jpg",
    "/data/photos/no-longer-there.jpg",
  ]);
  const byId = Object.fromEntries(albums.map((a) => [a.id, a]));
  assert.deepEqual(
    byId.favourites.photos.map((p) => p.name),
    ["IMG_20261207_a.jpg"],
  );
  assert.equal(byId.recents.photos.length, 4);
  assert.deepEqual(
    byId.screenshots.photos.map((p) => p.name),
    ["Screenshot 2026-12-06.png"],
  );
  assert.deepEqual(
    byId.videos.photos.map((p) => p.name),
    ["clip.mp4"],
  );
  assert.equal(byId.videos.cover, "/data/photos/clip.mp4");
});

check("PICTURES_DIR is the screenshot landing spot Photos scans", () => {
  // Gap unit 23: `sevyn screenshot` saves to /data/Pictures (the
  // Files sidebar's Pictures); Photos scans it as a library root so
  // the shot lands in the Screenshots album above.
  assert.equal(PICTURES_DIR, "/data/Pictures");
  const shot = photo("Screenshot 2026-12-12 at 6.39.00.png", PICTURES_DIR);
  const albums = smartAlbums([shot], []);
  const screenshots = albums.find((a) => a.id === "screenshots");
  assert.deepEqual(
    screenshots.photos.map((p) => p.path),
    ["/data/Pictures/Screenshot 2026-12-12 at 6.39.00.png"],
  );
});

check("matchesQuery matches names and media-type keywords, not people", () => {
  const shot = photo("Screenshot 2026-12-06.png");
  const clip = photo("clip.mp4");
  assert.equal(matchesQuery(shot, "screen"), true);
  assert.equal(matchesQuery(shot, "SCREENSHOT"), true);
  assert.equal(matchesQuery(shot, "video"), false);
  assert.equal(matchesQuery(clip, "video"), true);
  assert.equal(matchesQuery(clip, "mp4"), true); // via the file name
  assert.equal(matchesQuery(shot, "png"), true);
  assert.equal(matchesQuery(shot, "kevon"), false);
  assert.equal(matchesQuery(shot, ""), true);
});

check("searchPhotos returns newest-first matches", () => {
  const out = searchPhotos(
    [photo("IMG_20261201_a.jpg"), photo("IMG_20261207_a.jpg")],
    "img",
  ).map((p) => p.name);
  assert.deepEqual(out, ["IMG_20261207_a.jpg", "IMG_20261201_a.jpg"]);
});

check("grid geometry: comfortable matches Files tokens, compact is smaller", () => {
  const c = gridGeometry("comfortable");
  assert.deepEqual(
    [c.cellWidth, c.cellHeight, c.pitch, c.thumbHeight],
    [96, 108, 12, 84],
  );
  const k = gridGeometry("compact");
  assert.deepEqual([k.cellWidth, k.cellHeight, k.pitch], [72, 84, 8]);
  // 960px surface, comfortable: floor((960-24+12)/108) = 8 columns.
  assert.equal(gridColumns(960, c), 8);
  assert.equal(gridRows(17, 8), 3);
  assert.equal(gridWrapperHeight(3, c), 3 * 120 - 12);
  assert.deepEqual(gridCellRect(9, 8, c), {
    x: 12 + 108,
    y: 8 + 120,
    width: 96,
    height: 108,
  });
});

check("searchCellWidth is 4 columns with 12px pitch", () => {
  // (960 - 32 - 36) / 4 = 223.
  assert.equal(searchCellWidth(960), 223);
});

check("toggleFavourite adds then removes", () => {
  const added = toggleFavourite([], "/data/photos/a.png");
  assert.deepEqual(added, ["/data/photos/a.png"]);
  assert.deepEqual(toggleFavourite(added, "/data/photos/a.png"), []);
});

check("album helpers: create, cover fallback, on-disk filter", () => {
  const album = createAlbum("Trip", "album-1", "2026-12-07T00:00:00.000Z");
  assert.equal(albumCover(album), null);
  album.photos = ["/data/photos/a.png", "/data/photos/missing.png"];
  assert.equal(albumCover(album), "/data/photos/a.png");
  const byPath = new Map([[photo("a.png").path, photo("a.png")]]);
  assert.deepEqual(
    albumPhotos(album, byPath).map((p) => p.name),
    ["a.png"],
  );
});

check("parseLibraryState repairs bad shapes, round-trips good ones", () => {
  assert.deepEqual(parseLibraryState("not json"), emptyLibraryState());
  assert.deepEqual(parseLibraryState('{"favourites": "x"}'), emptyLibraryState());
  const state = {
    favourites: ["/data/photos/a.png"],
    albums: [
      {
        id: "album-1",
        name: "Trip",
        photos: ["/data/photos/a.png"],
        cover: null,
        created: "2026-12-07T00:00:00.000Z",
      },
    ],
  };
  assert.deepEqual(parseLibraryState(serializeLibraryState(state)), state);
  const repaired = parseLibraryState(
    '{"favourites": [1, "/data/photos/a.png"], "albums": [{"id": "a", "name": 5, "photos": "nope"}]}',
  );
  assert.deepEqual(repaired, {
    favourites: ["/data/photos/a.png"],
    albums: [{ id: "a", name: "Untitled", photos: [], cover: null, created: "" }],
  });
});

check("quoteArg mirrors App.tsx quotePath", () => {
  assert.equal(quoteArg("/data/photos/a b.png"), '"/data/photos/a b.png"');
  assert.equal(quoteArg('a"b'), '"a\\"b"');
});

check("extensionOf ignores dotfiles and trailing dots", () => {
  assert.equal(extensionOf(".photos-library.json"), "json");
  assert.equal(extensionOf("noext"), "");
  assert.equal(extensionOf("a."), "");
});

console.log("photos-lib: " + passed + " checks passed");
