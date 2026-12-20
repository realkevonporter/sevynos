// Unit tests for the Sevyn Radio pure library
// (v2/apps/src/radio/radio-lib.ts): API command building, reply
// parsing, station/now-playing/stats normalization, formatting.
// Run with node 24 from v2/apps:
//   node test/radio-lib-test.mjs

import assert from "node:assert/strict";
import {
  apiCommand,
  crateTracks,
  djBroadcastCommand,
  djBroadcastOffCommand,
  djChannelCommand,
  djCrossfaderCommand,
  djCuePlayCommand,
  djCueSetCommand,
  djFxParamCommand,
  djHotCueCommand,
  djWaveCommand,
  djEqCommand,
  djFilterCommand,
  djFxAmountCommand,
  djFxCommand,
  djLoadCommand,
  djLoopCommand,
  djMasterCommand,
  djPadCommand,
  djPitchCommand,
  djSeekCommand,
  djStatusCommand,
  djStopCommand,
  djSyncCommand,
  djTransportCommand,
  effectiveBpm,
  emptyDjState,
  liveChunkUrl,
  liveStartRequest,
  liveStopRequest,
  mergeDjState,
  parseLiveSession,
  stationTrackId,
  trackFileUrl,
  filledSegments,
  filterCrate,
  formatSigned,
  formatTime,
  parseDjReply,
  parseDjStatus,
  parseWaveReply,
  sliderFraction,
  sliderValueFromX,
  snapSliderValue,
  LOOP_BEATS,
  HOT_CUE_COUNT,
  segmentValue,
  crossfadeGains,
  daypartLabel,
  formatBytes,
  isValidEmail,
  parseApiReply,
  parseNowPlaying,
  parseRadioState,
  parseStation,
  parseStats,
  playerUrl,
  quoteArg,
  serializeRadioState,
  stationHost,
  streamUrl,
} from "../src/radio/radio-lib.ts";

let n = 0;
function ok(name, fn) {
  fn();
  n++;
  console.log("ok - " + name);
}

ok("quoteArg double-quotes (host bridge strips only double quotes)", () => {
  assert.equal(quoteArg('a"b'), '"a\\"b"');
  assert.equal(quoteArg("plain"), '"plain"');
  assert.equal(quoteArg("a'b"), "\"a'b\"");
});

ok("apiCommand GET with token", () => {
  const cmd = apiCommand({ method: "GET", path: "/api/station", token: "tok123" });
  assert.ok(
    cmd.startsWith(
      'sevyn net fetch --method GET "https://music.sevynos.org/api/station"',
    ),
  );
  assert.ok(cmd.includes("Authorization:" + encodeURIComponent("Bearer tok123")));
  assert.ok(!cmd.includes("--data"));
});

ok("apiCommand POST percent-encodes JSON body", () => {
  const cmd = apiCommand({
    method: "POST",
    path: "/api/login",
    json: { email: "a@b.c", password: "p w'rd" },
  });
  assert.ok(
    cmd.includes(
      "--data " +
        quoteArg(
          encodeURIComponent(JSON.stringify({ email: "a@b.c", password: "p w'rd" })),
        ),
    ),
  );
  assert.ok(!cmd.includes("p w"));
});

ok("parseApiReply success", () => {
  const r = parseApiReply('200\n{"content-type":"application/json"}\n{"token":"abc"}');
  assert.equal(r.status, 200);
  assert.equal(r.json.token, "abc");
  assert.equal(r.error, "");
});

ok("parseApiReply error surfaces server message", () => {
  const r = parseApiReply('401\n{}\n{"error":"bad credentials"}');
  assert.equal(r.status, 401);
  assert.equal(r.error, "bad credentials");
});

ok("parseApiReply garbage never throws", () => {
  assert.equal(parseApiReply("").status, 0);
  assert.equal(parseApiReply("ERR refused").status, 0);
  assert.equal(parseApiReply("200\n{}\nnot json").json, null);
});

ok("radio state round-trips and repairs", () => {
  const s = { token: "t", email: "e@x.y", slug: "sevyn-radio" };
  assert.deepEqual(parseRadioState(serializeRadioState(s)), s);
  assert.deepEqual(parseRadioState("junk"), { token: "", email: "", slug: "" });
  assert.deepEqual(parseRadioState('{"token":5}'), { token: "", email: "", slug: "" });
});

ok("parseStation normalizes tracks and playlists", () => {
  const st = parseStation({
    slug: "sevyn-radio",
    name: "Sevyn Radio",
    genre: "Dancehall",
    live_key: "k",
    live: true,
    listeners: 3,
    peak: 9,
    storageUsed: 1234,
    tracks: [{ id: 1, title: "Song", artist: "Artist", bytes: 100 }, null],
    playlists: [{ id: 2, name: "Morning", daypart_start: 6, daypart_end: 12, weight: 2 }],
  });
  assert.equal(st.slug, "sevyn-radio");
  assert.equal(st.live, true);
  assert.equal(st.tracks.length, 1);
  assert.equal(st.playlists[0].daypartStart, 6);
  assert.equal(parseStation(null), null);
  assert.equal(parseStation({ error: "no station yet" }), null);
});

ok("parseNowPlaying and parseStats", () => {
  const np = parseNowPlaying({
    station: "Sevyn Radio",
    live: false,
    listeners: 2,
    nowPlaying: { title: "T", artist: "A" },
    history: [{ title: "A - T" }, { title: "" }],
  });
  assert.equal(np.title, "T");
  assert.deepEqual(np.history, ["A - T"]);
  const stats = parseStats({
    listeners: 2,
    peak: 5,
    sessions30d: 40,
    topTracks: [{ title: "A - T", plays: 7 }],
  });
  assert.equal(stats.topTracks[0].plays, 7);
  assert.equal(parseStats(null), null);
});

ok("urls and host", () => {
  assert.equal(streamUrl("x"), "https://music.sevynos.org/stream/x");
  assert.equal(playerUrl("x"), "https://music.sevynos.org/player/x");
  assert.equal(stationHost("x"), "x.music.sevynos.org");
});

ok("formatBytes and daypartLabel", () => {
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(5 * 1024 * 1024 * 1024), "5.00 GB");
  assert.equal(daypartLabel(0, 24), "All day");
  assert.equal(daypartLabel(6, 12), "6 AM – 12 PM");
  assert.equal(daypartLabel(18, 24), "6 PM – 12 AM");
});

ok("crossfadeGains equal-power ends and center", () => {
  const left = crossfadeGains(0);
  assert.ok(Math.abs(left.a - 1) < 1e-9 && Math.abs(left.b) < 1e-9);
  const right = crossfadeGains(1);
  assert.ok(Math.abs(right.b - 1) < 1e-9 && Math.abs(right.a) < 1e-9);
  const mid = crossfadeGains(0.5);
  assert.ok(Math.abs(mid.a - mid.b) < 1e-9);
  assert.ok(Math.abs(mid.a * mid.a + mid.b * mid.b - 1) < 1e-9);
});

ok("isValidEmail", () => {
  assert.ok(isValidEmail("kevon@example.com"));
  assert.ok(!isValidEmail("nope"));
  assert.ok(!isValidEmail("a@b"));
});

ok("dj command builders", () => {
  assert.equal(djStatusCommand(), "sevyn music dj status");
  assert.equal(djStopCommand(), "sevyn music dj stop");
  // Station tracks resolve to the authenticated track-file URL with
  // the login token as the trailing argument.
  assert.equal(
    djLoadCommand("a", { kind: "station", source: "station:42", title: "T", artist: "", bytes: 0 }, "tok123"),
    'sevyn music dj load a "https://music.sevynos.org/api/tracks/42/file" "tok123"',
  );
  assert.equal(
    djLoadCommand("b", { kind: "local", source: "/data/Music/my song.mp3", title: "my song", artist: "", bytes: 0 }, "tok123"),
    'sevyn music dj load b "/data/Music/my song.mp3"',
  );
  assert.equal(trackFileUrl("7"), "https://music.sevynos.org/api/tracks/7/file");
  assert.equal(stationTrackId("station:42"), "42");
  assert.equal(stationTrackId("https://music.sevynos.org/api/tracks/42/file"), "42");
  assert.equal(stationTrackId("/data/Music/x.mp3"), "");
  assert.equal(djTransportCommand("a", "play"), "sevyn music dj play a");
  assert.equal(djTransportCommand("b", "cue"), "sevyn music dj cue b");
  assert.equal(djTransportCommand("b", "eject"), "sevyn music dj eject b");
  assert.equal(djSeekCommand("a", 83.26), "sevyn music dj seek a 83.3");
  assert.equal(djSeekCommand("a", -5), "sevyn music dj seek a 0");
  assert.equal(djSyncCommand("b"), "sevyn music dj sync b");
  assert.equal(djLoopCommand("a", 4), "sevyn music dj loop a 4");
  assert.equal(djLoopCommand("a", 0), "sevyn music dj loop a off");
  assert.equal(djFxCommand("echo", true, 50), "sevyn music dj fx echo on 50");
  assert.equal(djFxCommand("crush", false, 50), "sevyn music dj fx crush off 50");
  assert.equal(djPadCommand(1), "sevyn music dj pad 1");
  assert.equal(djPadCommand(99), "sevyn music dj pad 6");
  // ON AIR: live/start declares audiod's PCM format; broadcast
  // points the chunk poster at the session's chunk URL.
  assert.deepEqual(liveStartRequest("tok"), {
    method: "POST",
    path: "/api/live/start",
    token: "tok",
    json: { format: "pcm_s16le", sampleRate: 48000, channels: 2 },
  });
  assert.equal(parseLiveSession({ session: "abc" }), "abc");
  assert.equal(parseLiveSession({}), "");
  assert.equal(parseLiveSession(null), "");
  assert.equal(
    liveChunkUrl("a b"),
    "https://music.sevynos.org/api/live/chunk?session=a%20b",
  );
  assert.equal(
    djBroadcastCommand("sess1", "tok123"),
    'sevyn music dj broadcast "https://music.sevynos.org/api/live/chunk?session=sess1" "sess1" "tok123"',
  );
  assert.equal(djBroadcastOffCommand(), "sevyn music dj broadcast off");
  assert.deepEqual(liveStopRequest("tok", "sess1"), {
    method: "POST",
    path: "/api/live/stop?session=sess1",
    token: "tok",
  });
});

ok("dj builders clamp to the contract ranges", () => {
  assert.equal(djPitchCommand("a", 20), "sevyn music dj pitch a 20");
  assert.equal(djPitchCommand("a", 99), "sevyn music dj pitch a 50");
  assert.equal(djPitchCommand("a", -99), "sevyn music dj pitch a -50");
  assert.equal(djChannelCommand("b", 140), "sevyn music dj channel b 100");
  assert.equal(djChannelCommand("b", -5), "sevyn music dj channel b 0");
  // EQ always sends all three bands (audiod DJEQ is all-three).
  assert.equal(
    djEqCommand("a", { low: -99, mid: 0, high: 3.26 }),
    "sevyn music dj eq a -24 0 3.3",
  );
  assert.equal(djFilterCommand("b", -250), "sevyn music dj filter b -100");
  assert.equal(djCrossfaderCommand(0), "sevyn music dj crossfader 0");
  assert.equal(djCrossfaderCommand(0.5), "sevyn music dj crossfader 50");
  assert.equal(djCrossfaderCommand(2), "sevyn music dj crossfader 100");
  assert.equal(djMasterCommand(140), "sevyn music dj master 100");
  assert.equal(djFxAmountCommand(-1), "sevyn music dj fx-amount 0");
});

ok("parseDjStatus parses the audiod dj shape", () => {
  const st = parseDjStatus({
    ok: true,
    dj: {
      active: true,
      masterAvailable: true,
      master: 90,
      peak: 0.5,
      error: "",
      decks: [
        {
          loaded: true, playing: true, ended: false,
          path: "https://music.sevynos.org/api/tracks/42/file",
          format: "mp3", positionSec: 61, durationSec: 200,
          cueSec: 2.5, pitchPct: 4, channel: 80,
          eqDb: [-24, 0, 99], filter: -40,
          bpm: 124.5, bpmConfidence: 0.82, beatOffsetSec: 0.31,
          synced: true,
          hotCues: [2.5, -1, 30, -1, -1, -1, -1, -1],
          loop: { active: true, beats: 4, startSec: 60, endSec: 61.93 },
        },
        {
          loaded: true, playing: false, ended: false,
          path: "/data/Music/my song.mp3", format: "mp3",
          positionSec: 0, durationSec: 180, cueSec: 0, pitchPct: 0,
          channel: 100, eqDb: [0, 0, 0], filter: 0,
        },
      ],
      xfader: -50,
      xfaderCurve: "smooth",
      fx: { type: "echo", assign: "BOTH", wet: 40, param: 375 },
      padsActive: 0,
      broadcast: {
        active: true, state: "live",
        url: "https://music.sevynos.org/api/live/chunk?session=s1",
        session: "s1", seq: 9, chunksSent: 9, drops: 0, errors: 0,
        error: "",
      },
    },
  });
  assert.equal(st.onAir, true);
  assert.equal(st.broadcastState, "live");
  assert.equal(st.broadcastSession, "s1");
  assert.equal(st.broadcastError, "");
  // xfader -50 (audiod) = 0.25 (UI); center 0 = 0.5.
  assert.equal(st.crossfader, 0.25);
  assert.equal(st.master, 90);
  assert.equal(st.fx.echo, true);
  assert.equal(st.fx.reverb, false);
  assert.equal(st.fx.crush, false);
  assert.equal(st.fxAmount, 40);
  assert.deepEqual(st.padNames, ["Airhorn", "Siren", "Rewind", "Scratch", "Shot", "Echo Out"]);
  // Station URL normalizes back to the crate source; audiod has no
  // title/artist/BPM to report.
  assert.equal(st.decks.a.source, "station:42");
  assert.equal(st.decks.a.title, "");
  assert.equal(st.decks.a.bpm, 124.5);
  assert.equal(st.decks.a.bpmConfidence, 0.82);
  assert.equal(st.decks.a.beatOffsetSec, 0.31);
  assert.equal(st.decks.a.synced, true);
  assert.deepEqual(st.decks.a.hotCues, [2.5, -1, 30, -1, -1, -1, -1, -1]);
  assert.equal(st.decks.a.loop, 4);
  assert.equal(st.decks.a.loopStartSec, 60);
  assert.equal(st.crossfaderCurve, "smooth");
  assert.equal(st.fxParam, 375);
  assert.equal(st.decks.a.cueSec, 2.5);
  assert.equal(st.decks.a.pitch, 4);
  assert.equal(st.decks.a.channel, 80);
  assert.equal(st.decks.a.eq.low, -24);
  assert.equal(st.decks.a.eq.high, 6);
  assert.equal(st.decks.a.filter, -40);
  assert.equal(st.decks.b.source, "/data/Music/my song.mp3");
  assert.equal(st.decks.b.title, "my song");
  assert.equal(parseDjStatus(null), null);
  assert.equal(parseDjStatus({ ok: true }), null);
  assert.equal(parseDjStatus({ ok: true, dj: { decks: { a: {}, b: {} } } }), null);
  const empty = emptyDjState();
  assert.equal(empty.crossfader, 0.5);
  assert.equal(empty.master, 100);
  assert.equal(empty.padNames.length, 6);
  assert.equal(empty.decks.a.channel, 100);
});

ok("mergeDjState keeps crate metadata for the same track", () => {
  const prev = emptyDjState();
  prev.decks.a = {
    ...prev.decks.a, loaded: true, source: "station:42",
    title: "Song", artist: "Artist", peaks: [10, 90, 40],
  };
  const next = parseDjStatus({
    ok: true,
    dj: {
      master: 100, xfader: 0,
      fx: { type: "off", assign: "BOTH", wet: 50 },
      broadcast: { active: false, state: "off", session: "", error: "" },
      decks: [
        { loaded: true, playing: true, path: "https://music.sevynos.org/api/tracks/42/file", positionSec: 5, durationSec: 200, cueSec: 0, pitchPct: 0, channel: 100, eqDb: [0, 0, 0], filter: 0 },
        { loaded: false, playing: false, path: "", positionSec: 0, durationSec: 0, cueSec: 0, pitchPct: 0, channel: 100, eqDb: [0, 0, 0], filter: 0 },
      ],
    },
  });
  const merged = mergeDjState(prev, next);
  assert.equal(merged.decks.a.title, "Song");
  assert.deepEqual(merged.decks.a.peaks, [10, 90, 40]);
  assert.equal(merged.decks.a.artist, "Artist");
  assert.equal(merged.decks.a.positionSec, 5);
  assert.equal(merged.onAir, false);
  // A different track does not inherit the old metadata.
  const other = mergeDjState(prev, {
    ...next,
    decks: {
      ...next.decks,
      a: { ...next.decks.a, source: "station:99", title: "" },
    },
  });
  assert.equal(other.decks.a.title, "");
  assert.deepEqual(other.decks.a.peaks, []);
});

ok("parseDjReply success, refusal, and missing engine", () => {
  const dj = {
    master: 100, xfader: 0,
    fx: { type: "off", assign: "BOTH", wet: 50 },
    broadcast: { active: false, state: "off", session: "", error: "" },
    decks: [
      { loaded: false, playing: false, path: "", positionSec: 0, durationSec: 0, cueSec: 0, pitchPct: 0, channel: 100, eqDb: [0, 0, 0], filter: 0 },
      { loaded: false, playing: false, path: "", positionSec: 0, durationSec: 0, cueSec: 0, pitchPct: 0, channel: 100, eqDb: [0, 0, 0], filter: 0 },
    ],
  };
  const okReply = parseDjReply(0, JSON.stringify({ ok: true, dj }));
  assert.equal(okReply.ok, true);
  assert.equal(okReply.state.crossfader, 0.5);
  const noState = parseDjReply(0, '{"ok":true}');
  assert.equal(noState.ok, true);
  assert.equal(noState.state, null);
  const refused = parseDjReply(1, '{"ok":false,"code":"unsupported","error":"SYNC needs BPM analysis"}');
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "SYNC needs BPM analysis");
  const missing = parseDjReply(1, "error: unknown music verb: dj");
  assert.equal(missing.ok, false);
  assert.ok(missing.error.includes("isn't in this OS build"));
  const silent = parseDjReply(1, "");
  assert.equal(silent.ok, false);
  assert.ok(silent.error.includes("exit 1"));
  // Host exec deadline (124): named as a timeout, not a bare code.
  const timedOut = parseDjReply(124, "");
  assert.equal(timedOut.ok, false);
  assert.ok(timedOut.error.includes("too long"));
  // Log noise before the JSON line is tolerated.
  const noisy = parseDjReply(0, "audiod: deck a loaded\n" + JSON.stringify({ ok: true, dj }));
  assert.equal(noisy.ok, true);
});

ok("crateTracks merges station + local, filterCrate searches", () => {
  const crate = crateTracks(
    [{ id: 7, title: "Station Song", artist: "Singer", bytes: 100 }],
    ["local tune.mp3", "local tune.mp3"],
  );
  // Local duplicates share a source, so the crate dedupes them.
  assert.equal(crate.length, 2);
  assert.equal(crate[0].source, "station:7");
  assert.equal(crate[1].source, "/data/Music/local tune.mp3");
  assert.equal(crate[1].title, "local tune");
  assert.equal(filterCrate(crate, "station", "").length, 1);
  assert.equal(filterCrate(crate, "local", "").length, 1);
  assert.equal(filterCrate(crate, "all", "singer").length, 1);
  assert.equal(filterCrate(crate, "all", "zzz").length, 0);
});

ok("segmentValue centers, detents, filledSegments", () => {
  assert.equal(segmentValue(0, 10, 0, 100), 5);
  assert.equal(segmentValue(9, 10, 0, 100), 95);
  assert.equal(segmentValue(99, 10, 0, 100), 95);
  // Pitch -8..+8 over 17 segments: the middle segment is exactly 0.
  assert.equal(segmentValue(8, 17, -8, 8, 0), 0);
  // EQ -24..+6 is asymmetric: segments near 0 dB snap to the detent.
  assert.equal(segmentValue(23, 30, -24, 6, 0), 0);
  assert.equal(segmentValue(24, 30, -24, 6, 0), 0);
  assert.ok(segmentValue(0, 30, -24, 6, 0) < -22);
  assert.equal(filledSegments(50, 10, 0, 100), 5);
  assert.equal(filledSegments(-99, 10, 0, 100), 0);
  assert.equal(filledSegments(999, 10, 0, 100), 10);
});

ok("formatTime, formatSigned, effectiveBpm", () => {
  assert.equal(formatTime(0), "0:00");
  assert.equal(formatTime(187), "3:07");
  assert.equal(formatTime(3723), "1:02:03");
  assert.equal(formatTime(-1), "–:––");
  assert.equal(formatSigned(2, "%", 1), "+2.0%");
  assert.equal(formatSigned(-12, " dB", 0), "-12 dB");
  assert.equal(formatSigned(0, " dB", 0), "0 dB");
  const deck = { ...emptyDjState().decks.a, bpm: 120, pitch: 8 };
  assert.ok(Math.abs(effectiveBpm(deck) - 129.6) < 1e-9);
  assert.equal(effectiveBpm(emptyDjState().decks.a), 0);
});

ok("slider math: fraction, snap, detent, x mapping", () => {
  assert.equal(sliderFraction(50, 0, 100), 0.5);
  assert.equal(sliderFraction(-5, 0, 100), 0);
  assert.equal(sliderFraction(5, 5, 5), 0);
  assert.equal(snapSliderValue(49.6, 0, 100, 1), 50);
  // Detent: near 0 dB snaps exactly; outside the window it does not.
  assert.equal(snapSliderValue(0.4, -24, 6, 1, 0), 0);
  assert.equal(snapSliderValue(-0.4, -24, 6, 1, 0), 0);
  assert.equal(snapSliderValue(2.4, -24, 6, 1, 0), 2);
  // Crossfader centre detent.
  assert.equal(snapSliderValue(0.505, 0, 1, 0.01, 0.5), 0.5);
  assert.equal(sliderValueFromX(0, 200, 0, 100, 1), 0);
  assert.equal(sliderValueFromX(200, 200, 0, 100, 1), 100);
  assert.equal(sliderValueFromX(100, 200, -8, 8, 0.1, 0), 0);
  assert.equal(sliderValueFromX(50, 0, 0, 100, 1), 0);
});

ok("hot cue / cue / wave / fx-param / curve command builders", () => {
  assert.equal(HOT_CUE_COUNT, 8);
  assert.deepEqual(LOOP_BEATS, [0.5, 1, 2, 4, 8, 16]);
  assert.equal(djLoopCommand("b", 0.5), "sevyn music dj loop b 0.5");
  assert.equal(djHotCueCommand("a", 3), "sevyn music dj hotcue a 3");
  assert.equal(djHotCueCommand("a", 3, "clear"), "sevyn music dj hotcue a 3 clear");
  assert.equal(djHotCueCommand("b", 99), "sevyn music dj hotcue b 8");
  assert.equal(djCueSetCommand("a"), "sevyn music dj cue-set a");
  assert.equal(djCueSetCommand("a", 12.34), "sevyn music dj cue-set a 12.3");
  assert.equal(djCuePlayCommand("b"), "sevyn music dj cue-play b");
  assert.equal(djWaveCommand("a"), "sevyn music dj wave a");
  assert.equal(djFxParamCommand(375), "sevyn music dj fx-param 375");
  assert.equal(djCrossfaderCommand(0.5, "sharp"), "sevyn music dj crossfader 50 sharp");
});

ok("parseWaveReply peaks, clamps, honest failures", () => {
  const good = parseWaveReply(0, JSON.stringify({
    ok: true,
    wave: { deck: "A", durationSec: 200, bpm: 124.5, peaks: [0, 55, 130, -4, "x"] },
  }));
  assert.equal(good.ok, true);
  assert.deepEqual(good.peaks, [0, 55, 100, 0, 0]);
  assert.equal(good.bpm, 124.5);
  const idle = parseWaveReply(1, '{"ok":false,"code":"idle","error":"deck A is empty"}');
  assert.equal(idle.ok, false);
  assert.deepEqual(idle.peaks, []);
  assert.ok(idle.error.includes("empty"));
  const timeout = parseWaveReply(124, "");
  assert.equal(timeout.ok, false);
  assert.ok(timeout.error.includes("too long"));
  const junk = parseWaveReply(0, '{"ok":true}');
  assert.equal(junk.ok, false);
});

console.log(n + " radio-lib tests passed");
