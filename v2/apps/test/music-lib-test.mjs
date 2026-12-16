// Unit tests for the Music pure library
// (v2/apps/src/music/music-lib.ts): queue order, shuffle / repeat,
// the auto-advance decision, grouped search, and playlist state.
// This is the coverage that replaces the reconciler music e2e
// checks (the Fabric app itself is proven headlessly by
// v2/rn/host/test-fabric-music.sh against a real audiod).
//
// Mirrors the repo's test style (node:assert/strict, "ok - name"
// lines). Run with node 24 from v2/apps (native TS type-stripping —
// the lib uses erasable syntax only, no enums):
//   node test/music-lib-test.mjs

import assert from "node:assert/strict";
import {
  addToPlaylist,
  advanceTarget,
  albumsOf,
  applyShuffle,
  clampVolume,
  createPlaylist,
  cycleRepeat,
  deletePlaylist,
  emptyMusicState,
  formatTime,
  groupTracks,
  isAudioName,
  isFavorite,
  isTrackEnded,
  nextInQueue,
  parseMusicState,
  parseRadioStations,
  prevInQueue,
  radioStationsCommand,
  radioStreamUrl,
  progressFraction,
  queueOf,
  removeFromPlaylist,
  searchGroups,
  seekTargetForFraction,
  serializeMusicState,
  shuffled,
  toggleFavorite,
  trackFromPath,
  tracksForPaths,
  unshuffle,
} from "../src/music/music-lib.ts";

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

const track = (path, artist = "Unknown Artist", album = "Local Library") => ({
  id: path,
  title: path
    .split("/")
    .pop()
    .replace(/\.[^.]+$/, ""),
  artist,
  album,
  durationSec: 100,
  path,
  format: "wav",
  artworkPath: "",
});

const LIB = [
  track("/data/01-sunrise.wav", "Ada", "Local Library"),
  track("/data/02-jazz.wav", "Ben", "Local Library"),
  track("/data/03-ocean.wav", "Ada", "Local Library"),
  track("/data/04-city.wav", "Cid", "Local Library"),
];
const PATHS = LIB.map((t) => t.path);

check("isAudioName covers the six formats, not txt", () => {
  for (const ext of ["wav", "mp3", "flac", "ogg", "m4a", "aac"]) {
    assert.equal(isAudioName("song." + ext), true, ext);
    assert.equal(isAudioName("SONG." + ext.toUpperCase()), true, ext);
  }
  assert.equal(isAudioName("notes.txt"), false);
  assert.equal(isAudioName("song.wav.bak"), false);
});

check("trackFromPath builds the fallback track", () => {
  const t = trackFromPath("/data/My Song.mp3");
  assert.equal(t.title, "My Song");
  assert.equal(t.artist, "Unknown Artist");
  assert.equal(t.album, "Local Library");
  assert.equal(t.durationSec, 0);
  assert.equal(t.format, "mp3");
  assert.equal(t.artworkPath, "");
});

check("albumsOf carries the first embedded cover, empty when none", () => {
  const covered = {
    ...track("/data/covered.mp3", "Ada", "Album A"),
    artworkPath: "/data/.cache/music-art/abc.jpg",
  };
  const albums = albumsOf([
    track("/data/bare.mp3", "Ada", "Album A"),
    covered,
    LIB[1],
  ]);
  const a = albums.find((x) => x.title === "Album A");
  assert.equal(a.artworkPath, "/data/.cache/music-art/abc.jpg");
  const bare = albums.find((x) => x.artist === "Ben");
  assert.equal(bare.artworkPath, "");
});

check("formatTime", () => {
  assert.equal(formatTime(0), "0:00");
  assert.equal(formatTime(65), "1:05");
  assert.equal(formatTime(600), "10:00");
  assert.equal(formatTime(-1), "–:––");
  assert.equal(formatTime(Number.NaN), "–:––");
});

check("queueOf roots at the current track and wraps", () => {
  assert.deepEqual(
    queueOf(LIB, PATHS[2]).map((t) => t.path),
    [PATHS[2], PATHS[3], PATHS[0], PATHS[1]],
  );
  assert.deepEqual(
    queueOf(LIB, null).map((t) => t.path),
    PATHS,
  );
  assert.deepEqual(
    queueOf(LIB, "/data/elsewhere.wav").map((t) => t.path),
    PATHS,
  );
  assert.deepEqual(queueOf([], PATHS[0]), []);
});

check("nextInQueue wraps or stops per repeat", () => {
  assert.equal(nextInQueue(PATHS, PATHS[1], false), PATHS[2]);
  assert.equal(nextInQueue(PATHS, PATHS[3], true), PATHS[0]);
  assert.equal(nextInQueue(PATHS, PATHS[3], false), null);
  assert.equal(nextInQueue(PATHS, null, false), PATHS[0]);
  assert.equal(nextInQueue([PATHS[0]], PATHS[0], true), PATHS[0]);
  assert.equal(nextInQueue([], PATHS[0], true), null);
});

check("prevInQueue wraps", () => {
  assert.equal(prevInQueue(PATHS, PATHS[0]), PATHS[3]);
  assert.equal(prevInQueue(PATHS, PATHS[2]), PATHS[1]);
  assert.equal(prevInQueue(PATHS, null), PATHS[3]);
  assert.equal(prevInQueue([], null), null);
});

check("shuffled is a permutation with a pinned random source", () => {
  const seq = [0.9, 0.1, 0.5];
  let i = 0;
  const out = shuffled(PATHS, () => seq[i++ % seq.length]);
  assert.deepEqual([...out].sort(), [...PATHS].sort());
  assert.notDeepEqual(out, PATHS);
});

check("applyShuffle keeps the current track at the head", () => {
  const out = applyShuffle(PATHS, PATHS[1], () => 0);
  assert.deepEqual(out.slice(0, 2), [PATHS[0], PATHS[1]]);
  assert.deepEqual([...out].sort(), [...PATHS].sort());
  const noCurrent = applyShuffle(PATHS, null, () => 0);
  assert.deepEqual([...noCurrent].sort(), [...PATHS].sort());
});

check("unshuffle restores base order, keeps strangers last", () => {
  const shuffledQueue = [PATHS[2], "/data/open.wav", PATHS[0], PATHS[3], PATHS[1]];
  assert.deepEqual(unshuffle(shuffledQueue, PATHS), [
    PATHS[0],
    PATHS[1],
    PATHS[2],
    PATHS[3],
    "/data/open.wav",
  ]);
});

check("isTrackEnded is exactly playing:false at the duration", () => {
  const ended = { playing: false, paused: false, positionSec: 100, durationSec: 100 };
  assert.equal(isTrackEnded(ended), true);
  // Paused wins: paused:true never advances, even at the end.
  assert.equal(isTrackEnded({ ...ended, paused: true, playing: true }), false);
  // Still playing at the duration: not ended yet.
  assert.equal(isTrackEnded({ ...ended, playing: true }), false);
  // User stop reports position 0.
  assert.equal(isTrackEnded({ ...ended, positionSec: 0 }), false);
  // Mid-track stop is not an end.
  assert.equal(isTrackEnded({ ...ended, positionSec: 50 }), false);
  // Unknown duration can never prove an end.
  assert.equal(isTrackEnded({ ...ended, durationSec: 0, positionSec: 0 }), false);
});

check("advanceTarget: repeat one / all / off", () => {
  assert.equal(advanceTarget(PATHS, PATHS[1], "one"), PATHS[1]);
  assert.equal(advanceTarget(PATHS, PATHS[3], "all"), PATHS[0]);
  assert.equal(advanceTarget(PATHS, PATHS[1], "all"), PATHS[2]);
  assert.equal(advanceTarget(PATHS, PATHS[1], "off"), PATHS[2]);
  assert.equal(advanceTarget(PATHS, PATHS[3], "off"), null);
  assert.equal(advanceTarget(PATHS, null, "all"), null);
});

check("cycleRepeat off -> all -> one -> off", () => {
  assert.equal(cycleRepeat("off"), "all");
  assert.equal(cycleRepeat("all"), "one");
  assert.equal(cycleRepeat("one"), "off");
});

check("progress + scrub seek targets", () => {
  assert.equal(progressFraction(50, 100), 0.5);
  assert.equal(progressFraction(150, 100), 1);
  assert.equal(progressFraction(10, 0), 0);
  assert.equal(seekTargetForFraction(0.5, 100), 50);
  assert.equal(seekTargetForFraction(1, 100), 100);
  assert.equal(seekTargetForFraction(-1, 100), 0);
  assert.equal(seekTargetForFraction(0.5, 0), null);
});

check("clampVolume", () => {
  assert.equal(clampVolume(50), 50);
  assert.equal(clampVolume(150), 100);
  assert.equal(clampVolume(-5), 0);
  assert.equal(clampVolume(Number.NaN), 100);
});

check("albumsOf + groupTracks", () => {
  const albums = albumsOf(LIB);
  assert.equal(albums.length, 3);
  assert.equal(albums[0].rows.length, 2);
  const artists = groupTracks(LIB, "artist");
  assert.deepEqual(
    artists.map((g) => g.key),
    ["Ada", "Ben", "Cid"],
  );
});

check("searchGroups groups songs, albums, artists", () => {
  const groups = searchGroups(LIB, "ada");
  assert.equal(groups.tracks.length, 2);
  assert.equal(groups.artists.length, 1);
  assert.equal(groups.artists[0].key, "Ada");
  const byTitle = searchGroups(LIB, "jazz");
  assert.equal(byTitle.tracks.length, 1);
  assert.deepEqual(searchGroups(LIB, "  "), { tracks: [], albums: [], artists: [] });
  assert.equal(searchGroups(LIB, "zzz").tracks.length, 0);
});

check("state round-trips through serialize/parse", () => {
  let state = emptyMusicState();
  state = toggleFavorite(state, PATHS[0]);
  state = addToPlaylist(state, "chill", PATHS[1]);
  state = { ...state, shuffle: true, repeat: "all" };
  const parsed = parseMusicState(serializeMusicState(state));
  assert.deepEqual(parsed, state);
});

check("parseMusicState survives garbage field by field", () => {
  assert.deepEqual(parseMusicState("not json"), emptyMusicState());
  assert.deepEqual(parseMusicState("[]"), emptyMusicState());
  const parsed = parseMusicState(
    JSON.stringify({
      favorites: [PATHS[0], PATHS[0], 42, ""],
      playlists: [
        { id: "x", name: "X", tracks: [PATHS[1]] },
        { id: "x", name: "Dupe", tracks: [] },
        { name: "No id", tracks: [] },
        "junk",
      ],
      shuffle: "yes",
      repeat: "sometimes",
    }),
  );
  assert.deepEqual(parsed.favorites, [PATHS[0]]);
  assert.equal(parsed.playlists.length, 1);
  assert.equal(parsed.shuffle, false);
  assert.equal(parsed.repeat, "off");
});

check("favorites toggle", () => {
  let state = emptyMusicState();
  assert.equal(isFavorite(state, PATHS[0]), false);
  state = toggleFavorite(state, PATHS[0]);
  assert.equal(isFavorite(state, PATHS[0]), true);
  state = toggleFavorite(state, PATHS[0]);
  assert.equal(isFavorite(state, PATHS[0]), false);
});

check("playlists: create / add / remove / delete", () => {
  let state = emptyMusicState();
  assert.deepEqual(
    state.playlists.map((p) => p.name),
    ["Chill", "Workout"],
  );
  state = createPlaylist(state, "Road Trip");
  const road = state.playlists.find((p) => p.name === "Road Trip");
  assert.ok(road);
  // Same name again: a distinct id, both kept.
  state = createPlaylist(state, "Road Trip");
  assert.equal(state.playlists.filter((p) => p.name === "Road Trip").length, 2);
  // Empty name creates nothing.
  assert.equal(createPlaylist(state, "   ").playlists.length, state.playlists.length);

  state = addToPlaylist(state, road.id, PATHS[0]);
  state = addToPlaylist(state, road.id, PATHS[0]); // no duplicate
  state = addToPlaylist(state, road.id, PATHS[2]);
  assert.deepEqual(state.playlists.find((p) => p.id === road.id).tracks, [
    PATHS[0],
    PATHS[2],
  ]);
  state = removeFromPlaylist(state, road.id, PATHS[0]);
  assert.deepEqual(state.playlists.find((p) => p.id === road.id).tracks, [PATHS[2]]);
  state = deletePlaylist(state, road.id);
  assert.equal(
    state.playlists.some((p) => p.id === road.id),
    false,
  );
});

check("tracksForPaths resolves against the library, drops missing", () => {
  const resolved = tracksForPaths([PATHS[2], "/data/gone.wav", PATHS[0]], LIB);
  assert.deepEqual(
    resolved.map((t) => t.path),
    [PATHS[2], PATHS[0]],
  );
});

check("radio directory parses, sorts live/listeners/tracks, quotes double", () => {
  const body = JSON.stringify({ stations: [
    { slug: "a", name: "A", genre: "", live: false, listeners: 0, trackCount: 1, nowPlaying: null },
    { slug: "sevyn-radio", name: "Sevyn Radio", genre: "Dancehall", live: false, listeners: 2, trackCount: 47, nowPlaying: { title: "Champion", artist: "Buju" } },
    { slug: "live-one", name: "Live", live: true, listeners: 0, trackCount: 0, nowPlaying: null },
    { bad: true },
  ]});
  const { stations, error } = parseRadioStations("200\n{}\n" + body);
  assert.equal(error, "");
  assert.deepEqual(stations.map((x) => x.slug), ["live-one", "sevyn-radio", "a"]);
  assert.equal(stations[1].nowTitle, "Champion");
  assert.equal(radioStreamUrl("sevyn-radio"), "https://music.sevynos.org/stream/sevyn-radio");
  assert.ok(radioStationsCommand().includes('"https://music.sevynos.org/api/stations"'));
  assert.equal(parseRadioStations("error: boom\n").error, "error: boom");
});

console.log(`music-lib-test: ${passed} passed`);
