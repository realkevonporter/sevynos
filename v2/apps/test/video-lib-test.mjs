// Unit tests for the Video pure library (v2/apps/src/video-lib.ts).
//
// Mirrors the repo's test style (node:assert/strict, "ok - name"
// lines). Run with node 24 from v2/apps (native TS type-stripping —
// the lib uses erasable syntax only, no enums):
//   node test/video-lib-test.mjs
// No Sevyn host, no repo imports: the lib is pure data shaping.
// The .mjs suffix matters: v2/apps/package.json has no
// "type": "module", so a .js test would load as CommonJS and the
// ESM imports below would fail.

import assert from "node:assert/strict";
import {
  baseOf,
  clampSeek,
  dirOf,
  emptyVideoState,
  errorCopy,
  extensionOf,
  formatTime,
  isVideoName,
  parseVideoState,
  progressFraction,
  quoteArg,
  recordPosition,
  resumePosition,
  searchVideos,
  serializeVideoState,
  sortVideos,
  stepVideo,
  titleOf,
} from "../src/video-lib.ts";

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

const video = (name, dir = "/data/videos") => ({ name, path: dir + "/" + name });

check("isVideoName covers mp4/mov/webm only, case-insensitively", () => {
  assert.equal(isVideoName("clip.mp4"), true);
  assert.equal(isVideoName("clip.MOV"), true);
  assert.equal(isVideoName("clip.webm"), true);
  assert.equal(isVideoName("clip.mkv"), false);
  assert.equal(isVideoName("photo.jpg"), false);
  assert.equal(isVideoName("noext"), false);
  assert.equal(isVideoName(".mp4"), false);
});

check("extensionOf/dirOf/baseOf split paths the Files way", () => {
  assert.equal(extensionOf("/data/videos/a.b.MP4"), "mp4");
  assert.equal(extensionOf("/data/videos/noext"), "");
  assert.equal(dirOf("/data/videos/clip.mp4"), "/data/videos");
  assert.equal(dirOf("/clip.mp4"), "/");
  assert.equal(baseOf("/data/videos/clip.mp4"), "clip.mp4");
});

check("titleOf prettifies file names and never renders blank", () => {
  assert.equal(titleOf("birthday-clip.mp4"), "birthday clip");
  assert.equal(titleOf("2026_12_11__recital.mov"), "2026 12 11 recital");
  assert.equal(titleOf("plain.webm"), "plain");
  assert.equal(titleOf("---.mp4"), "---.mp4");
  assert.equal(titleOf("/data/videos/my clip.mp4"), "my clip");
});

check("sortVideos orders by title, then path", () => {
  const sorted = sortVideos([
    video("zebra.mp4"),
    video("apple.mp4", "/data/photos"),
    video("apple.mp4"),
    video("Banana.mp4"),
  ]);
  assert.deepEqual(
    sorted.map((v) => v.path),
    [
      "/data/photos/apple.mp4",
      "/data/videos/apple.mp4",
      "/data/videos/Banana.mp4",
      "/data/videos/zebra.mp4",
    ],
  );
});

check("searchVideos matches title, name, and directory", () => {
  const lib = [video("birthday-clip.mp4"), video("recital.mov", "/data/photos")];
  assert.equal(searchVideos(lib, "").length, 2);
  assert.equal(searchVideos(lib, "  ").length, 2);
  assert.deepEqual(
    searchVideos(lib, "BIRTHDAY").map((v) => v.name),
    ["birthday-clip.mp4"],
  );
  assert.deepEqual(
    searchVideos(lib, "photos").map((v) => v.name),
    ["recital.mov"],
  );
  assert.equal(searchVideos(lib, "zzz").length, 0);
});

check("stepVideo wraps the library and handles outsiders", () => {
  const lib = [video("a.mp4"), video("b.mp4"), video("c.mp4")];
  assert.equal(stepVideo(lib, "/data/videos/a.mp4", 1).name, "b.mp4");
  assert.equal(stepVideo(lib, "/data/videos/c.mp4", 1).name, "a.mp4");
  assert.equal(stepVideo(lib, "/data/videos/a.mp4", -1).name, "c.mp4");
  assert.equal(stepVideo(lib, "/elsewhere/x.mp4", 1).name, "a.mp4");
  assert.equal(stepVideo(lib, "/elsewhere/x.mp4", -1).name, "c.mp4");
  assert.equal(stepVideo(lib, null, 1).name, "a.mp4");
  assert.equal(stepVideo([], null, 1), null);
});

check("formatTime reads m:ss and h:mm:ss, never NaN", () => {
  assert.equal(formatTime(0), "0:00");
  assert.equal(formatTime(7), "0:07");
  assert.equal(formatTime(65), "1:05");
  assert.equal(formatTime(754), "12:34");
  assert.equal(formatTime(3723), "1:02:03");
  assert.equal(formatTime(Number.NaN), "0:00");
  assert.equal(formatTime(-5), "0:00");
  assert.equal(formatTime(Number.POSITIVE_INFINITY), "0:00");
});

check("progressFraction clamps to 0..1 and survives unknown duration", () => {
  assert.equal(progressFraction(0, 100), 0);
  assert.equal(progressFraction(25, 100), 0.25);
  assert.equal(progressFraction(100, 100), 1);
  assert.equal(progressFraction(150, 100), 1);
  assert.equal(progressFraction(10, 0), 0);
  assert.equal(progressFraction(Number.NaN, 100), 0);
});

check("clampSeek floors at 0 and caps at a known duration", () => {
  assert.equal(clampSeek(-10, 100), 0);
  assert.equal(clampSeek(50, 100), 50);
  assert.equal(clampSeek(150, 100), 100);
  assert.equal(clampSeek(150, 0), 150);
  assert.equal(clampSeek(Number.NaN, 100), 0);
});

check("errorCopy explains every daemon code in plain words", () => {
  assert.match(errorCopy("unsupported-codec", "x"), /codec/);
  assert.match(errorCopy("no-video-stream", "x"), /no video stream/);
  assert.match(errorCopy("open-failed", "x"), /couldn't be opened/);
  assert.match(errorCopy("too-many-videos", "x"), /Four videos/);
  assert.match(errorCopy("no-such-video", "x"), /no longer has/);
  assert.match(errorCopy("video-unavailable", "x"), /isn't answering/);
  assert.equal(errorCopy("bad-argument", "Seek too far."), "Seek too far.");
  assert.equal(errorCopy("mystery", "Daemon said so."), "Daemon said so.");
  assert.equal(errorCopy("mystery", ""), "Playback failed.");
});

check("resume positions round-trip and only resume mid-video", () => {
  let state = emptyVideoState();
  state = recordPosition(state, "/data/videos/a.mp4", 42, 120);
  const parsed = parseVideoState(serializeVideoState(state));
  assert.equal(resumePosition(parsed, "/data/videos/a.mp4", 120), 42);
  assert.equal(resumePosition(parsed, "/data/videos/other.mp4", 120), 0);
  // Past the end margin the same save no longer resumes.
  assert.equal(resumePosition(parsed, "/data/videos/a.mp4", 45), 0);
});

check("recordPosition clears finished and barely-started videos", () => {
  let state = recordPosition(emptyVideoState(), "/a.mp4", 60, 120);
  assert.equal(resumePosition(state, "/a.mp4", 120), 60);
  state = recordPosition(state, "/a.mp4", 119, 120);
  assert.equal(resumePosition(state, "/a.mp4", 120), 0);
  state = recordPosition(state, "/a.mp4", 60, 120);
  state = recordPosition(state, "/a.mp4", 2, 120);
  assert.equal(resumePosition(state, "/a.mp4", 120), 0);
});

check("parseVideoState survives garbage and drops bad entries", () => {
  assert.deepEqual(parseVideoState("not json"), emptyVideoState());
  assert.deepEqual(parseVideoState("[1]"), emptyVideoState());
  assert.deepEqual(parseVideoState('{"positions":42}'), emptyVideoState());
  const state = parseVideoState(
    '{"positions":{"/a.mp4":30,"/b.mp4":"soon","/c.mp4":-4}}',
  );
  assert.deepEqual(state.positions, { "/a.mp4": 30 });
});

check("the resume store caps its entries, oldest first", () => {
  let state = emptyVideoState();
  for (let i = 0; i < 105; i++) state = recordPosition(state, "/v" + i + ".mp4", 30, 120);
  assert.equal(Object.keys(state.positions).length, 100);
  assert.equal(state.positions["/v0.mp4"], undefined);
  assert.equal(state.positions["/v104.mp4"], 30);
});

check("quoteArg rides paths with spaces through the CLI split", () => {
  assert.equal(quoteArg("/data/videos/my clip.mp4"), '"/data/videos/my clip.mp4"');
  assert.equal(quoteArg('/data/a"b.mp4'), '"/data/a\\"b.mp4"');
});

console.log(passed + " video-lib checks passed");
