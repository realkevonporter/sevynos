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
  applyLibraryPrep,
  camelotCompatible,
  camelotForKey,
  djAgcCommand,
  djAgcTargetCommand,
  djAutomixCommand,
  djAutomixCrossfadeCommand,
  djAutomixFadeCommand,
  djAutomixJingleCommand,
  djAutomixJinglePathCommand,
  djAutomixModeCommand,
  djAutomixNextCommand,
  djAutomixQueueAddCommand,
  djAutomixQueueClearCommand,
  djAutomixQueueRemoveCommand,
  djBeatJumpCommand,
  djBeatgridDoubleCommand,
  djBeatgridHalveCommand,
  djBeatgridSetCommand,
  djBeatgridShiftCommand,
  djCartAssignCommand,
  djCartClearCommand,
  djCartGainCommand,
  djCartModeCommand,
  djCartPlayCommand,
  djCartStopCommand,
  djCompCommand,
  djFx2Command,
  djFxAssignCommand,
  djFxDivisionCommand,
  djHistoryClearCommand,
  djHistoryCommand,
  djJogCommand,
  djKeyLockCommand,
  djKeyShiftCommand,
  djLimiterCeilingCommand,
  djLimiterCommand,
  djMicCommand,
  djMicDuckCommand,
  djMicLevelCommand,
  djMicTalkoverCommand,
  parseHistoryReply,
  djNudgeCommand,
  djPflCommand,
  djQuantizeCommand,
  djRecordCommand,
  djReverseCommand,
  djSlipCommand,
  parseMeter,
  prepLabel,
  sortCrate,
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
  assert.equal(quoteArg("a'b"), '"a\'b"');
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
    djLoadCommand(
      "a",
      { kind: "station", source: "station:42", title: "T", artist: "", bytes: 0 },
      "tok123",
    ),
    'sevyn music dj load a "https://music.sevynos.org/api/tracks/42/file" "tok123"',
  );
  assert.equal(
    djLoadCommand(
      "b",
      {
        kind: "local",
        source: "/data/Music/my song.mp3",
        title: "my song",
        artist: "",
        bytes: 0,
      },
      "tok123",
    ),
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
          loaded: true,
          playing: true,
          ended: false,
          path: "https://music.sevynos.org/api/tracks/42/file",
          format: "mp3",
          positionSec: 61,
          durationSec: 200,
          cueSec: 2.5,
          pitchPct: 4,
          channel: 80,
          eqDb: [-24, 0, 99],
          filter: -40,
          bpm: 124.5,
          bpmConfidence: 0.82,
          beatOffsetSec: 0.31,
          synced: true,
          hotCues: [2.5, -1, 30, -1, -1, -1, -1, -1],
          loop: { active: true, beats: 4, startSec: 60, endSec: 61.93 },
        },
        {
          loaded: true,
          playing: false,
          ended: false,
          path: "/data/Music/my song.mp3",
          format: "mp3",
          positionSec: 0,
          durationSec: 180,
          cueSec: 0,
          pitchPct: 0,
          channel: 100,
          eqDb: [0, 0, 0],
          filter: 0,
        },
      ],
      xfader: -50,
      xfaderCurve: "smooth",
      fx: { type: "echo", assign: "BOTH", wet: 40, param: 375 },
      padsActive: 0,
      broadcast: {
        active: true,
        state: "live",
        url: "https://music.sevynos.org/api/live/chunk?session=s1",
        session: "s1",
        seq: 9,
        chunksSent: 9,
        drops: 0,
        errors: 0,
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
  assert.deepEqual(st.padNames, [
    "Airhorn",
    "Siren",
    "Rewind",
    "Scratch",
    "Shot",
    "Echo Out",
  ]);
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
    ...prev.decks.a,
    loaded: true,
    source: "station:42",
    title: "Song",
    artist: "Artist",
    peaks: [10, 90, 40],
  };
  const next = parseDjStatus({
    ok: true,
    dj: {
      master: 100,
      xfader: 0,
      fx: { type: "off", assign: "BOTH", wet: 50 },
      broadcast: { active: false, state: "off", session: "", error: "" },
      decks: [
        {
          loaded: true,
          playing: true,
          path: "https://music.sevynos.org/api/tracks/42/file",
          positionSec: 5,
          durationSec: 200,
          cueSec: 0,
          pitchPct: 0,
          channel: 100,
          eqDb: [0, 0, 0],
          filter: 0,
        },
        {
          loaded: false,
          playing: false,
          path: "",
          positionSec: 0,
          durationSec: 0,
          cueSec: 0,
          pitchPct: 0,
          channel: 100,
          eqDb: [0, 0, 0],
          filter: 0,
        },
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
    master: 100,
    xfader: 0,
    fx: { type: "off", assign: "BOTH", wet: 50 },
    broadcast: { active: false, state: "off", session: "", error: "" },
    decks: [
      {
        loaded: false,
        playing: false,
        path: "",
        positionSec: 0,
        durationSec: 0,
        cueSec: 0,
        pitchPct: 0,
        channel: 100,
        eqDb: [0, 0, 0],
        filter: 0,
      },
      {
        loaded: false,
        playing: false,
        path: "",
        positionSec: 0,
        durationSec: 0,
        cueSec: 0,
        pitchPct: 0,
        channel: 100,
        eqDb: [0, 0, 0],
        filter: 0,
      },
    ],
  };
  const okReply = parseDjReply(0, JSON.stringify({ ok: true, dj }));
  assert.equal(okReply.ok, true);
  assert.equal(okReply.state.crossfader, 0.5);
  const noState = parseDjReply(0, '{"ok":true}');
  assert.equal(noState.ok, true);
  assert.equal(noState.state, null);
  const refused = parseDjReply(
    1,
    '{"ok":false,"code":"unsupported","error":"SYNC needs BPM analysis"}',
  );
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
  const noisy = parseDjReply(
    0,
    "audiod: deck a loaded\n" + JSON.stringify({ ok: true, dj }),
  );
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
  const good = parseWaveReply(
    0,
    JSON.stringify({
      ok: true,
      wave: { deck: "A", durationSec: 200, bpm: 124.5, peaks: [0, 55, 130, -4, "x"] },
    }),
  );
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

ok("1.4.0 premium DJ command builders (engine forms)", () => {
  assert.equal(djMicCommand(true), "sevyn music dj mic on");
  assert.equal(djMicLevelCommand(999), "sevyn music dj mic level 150");
  assert.equal(djMicTalkoverCommand(true), "sevyn music dj mic talkover on");
  assert.equal(djMicDuckCommand(140), "sevyn music dj mic duck 100");
  assert.equal(
    djFxCommand("phaser", true, 40, "a", "1/2"),
    "sevyn music dj fx phaser on 40 a beat 1/2",
  );
  assert.equal(djFxCommand("gate", true, 40), "sevyn music dj fx gate on 40");
  assert.equal(
    djFx2Command("crush", true, 60, "both"),
    "sevyn music dj fx2 crush on 60 both",
  );
  assert.equal(djFxAssignCommand("both"), "sevyn music dj fx-assign both");
  assert.equal(djFxDivisionCommand("3/4"), "sevyn music dj fx-division 3/4");
  assert.equal(djKeyLockCommand("a", true), "sevyn music dj keylock a on");
  assert.equal(djKeyShiftCommand("b", 99), "sevyn music dj keyshift b 12");
  assert.equal(djJogCommand("a", 0.25), "sevyn music dj jog a 0.25");
  assert.equal(djNudgeCommand("a", -6, 5000), "sevyn music dj nudge a -6 5000");
  assert.equal(djNudgeCommand("a", 0, 10), "sevyn music dj nudge a 0 10");
  assert.equal(djSlipCommand("b", true), "sevyn music dj slip b on");
  assert.equal(djReverseCommand("b", false), "sevyn music dj reverse b off");
  assert.equal(djQuantizeCommand("a", true), "sevyn music dj quantize a on");
  assert.equal(djPflCommand("a"), "sevyn music dj pfl a");
  assert.equal(djPflCommand(null), "sevyn music dj pfl off");
  assert.equal(djBeatJumpCommand("a", -4), "sevyn music dj beatjump a -4");
  assert.equal(
    djBeatgridSetCommand("a", 124.04, 1.2345),
    "sevyn music dj beatgrid a set 124 1.235",
  );
  assert.equal(djBeatgridHalveCommand("a"), "sevyn music dj beatgrid a halve");
  assert.equal(djBeatgridDoubleCommand("b"), "sevyn music dj beatgrid b double");
  assert.equal(
    djBeatgridShiftCommand("b", -0.01),
    "sevyn music dj beatgrid b shift -0.01",
  );
  assert.equal(djAutomixCommand(true), "sevyn music dj automix on");
  assert.equal(djAutomixNextCommand(), "sevyn music dj automix next");
  assert.equal(djAutomixModeCommand("fade"), "sevyn music dj automix mode fade");
  assert.equal(djAutomixCrossfadeCommand(99), "sevyn music dj automix crossfade 60");
  assert.equal(djAutomixFadeCommand(4), "sevyn music dj automix fade 4");
  assert.equal(
    djAutomixJinglePathCommand("/data/Music/sting.wav"),
    'sevyn music dj automix jingle "/data/Music/sting.wav"',
  );
  assert.equal(djAutomixJinglePathCommand(""), "sevyn music dj automix jingle off");
  assert.equal(djAutomixJingleCommand(0), "sevyn music dj automix jingle-every 0");
  assert.equal(djAutomixJingleCommand(4), "sevyn music dj automix jingle-every 4");
  assert.equal(
    djAutomixQueueAddCommand(
      { kind: "station", source: "station:9", title: "T", artist: "", bytes: 0 },
      "tok",
    ),
    'sevyn music dj autoqueue add "https://music.sevynos.org/api/tracks/9/file" "tok"',
  );
  assert.equal(
    djAutomixQueueAddCommand({
      kind: "local",
      source: "/data/Music/a b.mp3",
      title: "a b",
      artist: "",
      bytes: 0,
    }),
    'sevyn music dj autoqueue add "/data/Music/a b.mp3"',
  );
  assert.equal(djAutomixQueueRemoveCommand(2), "sevyn music dj autoqueue remove 2");
  assert.equal(djAutomixQueueClearCommand(), "sevyn music dj autoqueue clear");
  assert.equal(
    djCartAssignCommand(3, "/data/Music/liner 1.wav"),
    'sevyn music dj sampler load 3 "/data/Music/liner 1.wav"',
  );
  assert.equal(djCartPlayCommand(99), "sevyn music dj sampler play 8");
  assert.equal(djCartStopCommand(1), "sevyn music dj sampler stop 1");
  assert.equal(djCartClearCommand(1), "sevyn music dj sampler clear 1");
  assert.equal(djCartModeCommand(2, "loop"), "sevyn music dj sampler mode 2 loop");
  assert.equal(djCartGainCommand(2, 999), "sevyn music dj sampler gain 2 150");
  assert.equal(djLimiterCommand(true), "sevyn music dj limiter on");
  assert.equal(djLimiterCeilingCommand(true, 3), "sevyn music dj limiter on 0");
  assert.equal(djLimiterCeilingCommand(false, -3), "sevyn music dj limiter off -3");
  assert.equal(djCompCommand(true, -18, 3), "sevyn music dj comp on -18 3");
  assert.equal(djAgcCommand(true), "sevyn music dj agc on");
  assert.equal(djAgcTargetCommand(true, -30), "sevyn music dj agc on -24");
  assert.equal(
    djRecordCommand("/data/Music/SevynMix-x.wav"),
    'sevyn music dj record-mix "/data/Music/SevynMix-x.wav"',
  );
  assert.equal(djRecordCommand(null), "sevyn music dj record-mix off");
  assert.equal(djHistoryClearCommand(), "sevyn music dj history clear");
  assert.equal(djHistoryCommand(), "sevyn music dj history");
});

ok("camelot mapping and harmonic compatibility", () => {
  assert.equal(camelotForKey("A minor"), "8A");
  assert.equal(camelotForKey("F# minor"), "11A");
  assert.equal(camelotForKey("Am"), "8A");
  assert.equal(camelotForKey("C"), "8B");
  assert.equal(camelotForKey("8a"), "8A");
  assert.equal(camelotForKey(""), "");
  assert.equal(camelotForKey("H major"), "");
  assert.ok(camelotCompatible("8A", "8A"));
  assert.ok(camelotCompatible("8A", "9A"));
  assert.ok(camelotCompatible("8A", "8B"));
  assert.ok(camelotCompatible("12A", "1A"));
  assert.ok(!camelotCompatible("8A", "10A"));
  assert.ok(!camelotCompatible("8A", "9B"));
  assert.ok(!camelotCompatible("", "8A"));
});

ok("parseMeter dB, linear, and absent", () => {
  assert.deepEqual(parseMeter({ peakDb: -3, rmsDb: -12 }), { peakDb: -3, rmsDb: -12 });
  const lin = parseMeter({ peak: 0.5, rms: 0.25 });
  assert.ok(Math.abs(lin.peakDb - -6.02) < 0.1);
  assert.deepEqual(parseMeter(undefined), { peakDb: null, rmsDb: null });
  assert.deepEqual(parseMeter({}), { peakDb: null, rmsDb: null });
});

const proStatus = {
  ok: true,
  dj: {
    master: 90,
    xfader: 0,
    peak: 0.8,
    rms: 0.4,
    fx: { type: "phaser", assign: "A", wet: 40, param: 0.5, beatDiv: 0.5, insert: true },
    fx2: { type: "crush", assign: "BOTH", wet: 60, param: 6, beatDiv: 0, insert: true },
    broadcast: { active: true, state: "live", session: "s", error: "" },
    decks: [
      {
        loaded: true,
        playing: true,
        path: "/data/Music/x.mp3",
        positionSec: 5,
        durationSec: 200,
        cueSec: 0,
        pitchPct: 2,
        channel: 100,
        eqDb: [0, 0, 0],
        filter: 0,
        bpm: 124,
        bpmConfidence: 0.8,
        key: "A minor",
        camelot: "8A",
        keyConfidence: 0.7,
        effectiveKey: "A# minor",
        effectiveCamelot: "3A",
        keyLock: true,
        keyShift: 1,
        slip: true,
        reverse: false,
        quantize: true,
        peak: 0.63,
        rms: 0.22,
      },
      {
        loaded: false,
        playing: false,
        path: "",
        positionSec: 0,
        durationSec: 0,
        cueSec: 0,
        pitchPct: 0,
        channel: 100,
        eqDb: [0, 0, 0],
        filter: 0,
        peak: 0,
        rms: 0,
      },
    ],
    mic: {
      on: true,
      level: 110,
      duck: 70,
      talkover: true,
      ducking: 0.4,
      peak: 0.5,
      error: "",
    },
    meters: {
      masterPeak: 0.84,
      masterRms: 0.32,
      monitorPeak: 0.5,
      deckPeak: [0.63, 0],
      deckRms: [0.22, 0],
      micPeak: 0.5,
      gainReductionDb: -2.5,
    },
    dynamics: {
      limiter: { on: true, ceilingDb: -1, gainReductionDb: -1 },
      compressor: { on: true, thresholdDb: -18, ratio: 3, gainReductionDb: -1.5 },
      agc: { on: true, targetDb: -14, gainDb: 2 },
    },
    automix: {
      on: true,
      mode: "fade",
      state: "playing",
      crossfadeSec: 12,
      fadeSec: 5,
      jinglePath: "/data/Music/sting.wav",
      jingleEvery: 4,
      error: "",
      queue: [
        { path: "https://music.sevynos.org/api/tracks/9/file", jingle: false },
        { path: "/data/Music/y.mp3", jingle: false },
        { path: "/data/Music/sting.wav", jingle: true },
      ],
    },
    sampler: {
      slots: [
        {
          loaded: false,
          playing: false,
          loop: false,
          path: "",
          gain: 100,
          durationSec: 0,
          positionSec: 0,
        },
        {
          loaded: true,
          playing: true,
          loop: true,
          path: "/data/Music/liner.wav",
          gain: 120,
          durationSec: 3,
          positionSec: 1,
        },
      ],
    },
    record: {
      active: true,
      path: "/data/Music/SevynMix-x.wav",
      frames: 48000,
      durationSec: 61,
      error: "",
    },
    history: [
      {
        path: "/data/Music/First.mp3",
        deck: "A",
        startedAt: 1700000000,
        bpm: 124,
        key: "A minor",
        camelot: "8A",
      },
    ],
    pfl: { deck: "A", active: true, monitorOnly: true, broadcastUnaffected: true },
  },
};

ok("parseDjStatus engine 1.4.0 sections", () => {
  const st = parseDjStatus(proStatus);
  assert.equal(st.fx.phaser, true);
  assert.equal(st.fxAssign, "a");
  assert.equal(st.fxDivision, "1/2");
  assert.equal(st.fx2.crush, true);
  assert.equal(st.fx2Amount, 60);
  assert.equal(st.decks.a.camelot, "8A");
  assert.equal(st.decks.a.effectiveCamelot, "3A");
  assert.equal(st.decks.a.keyLock, true);
  assert.equal(st.decks.a.keyShift, 1);
  assert.equal(st.decks.a.slip, true);
  assert.equal(st.decks.a.quantize, true);
  assert.equal(st.decks.a.pfl, true);
  assert.equal(st.pflDeck, "a");
  assert.ok(Math.abs(st.meters.a.peakDb - -4.01) < 0.1);
  assert.ok(Math.abs(st.meters.master.peakDb - -1.51) < 0.1);
  assert.equal(st.meters.broadcast.peakDb, st.meters.master.peakDb);
  assert.ok(Math.abs(st.meters.mic.peakDb - -6.02) < 0.1);
  assert.equal(st.mic.on, true);
  assert.equal(st.mic.level, 110);
  assert.equal(st.mic.duck, 70);
  assert.equal(st.masterChain.limiter, true);
  assert.equal(st.masterChain.comp, true);
  assert.equal(st.masterChain.compThresholdDb, -18);
  assert.equal(st.masterChain.agc, true);
  assert.equal(st.masterChain.gainReductionDb, -2.5);
  assert.equal(st.automix.mode, "fade");
  assert.equal(st.automix.fadeSec, 5);
  assert.equal(st.automix.jinglePath, "/data/Music/sting.wav");
  assert.equal(st.automix.queue[0].source, "station:9");
  assert.equal(st.automix.queue[1].title, "y");
  assert.equal(st.automix.queue[2].jingle, true);
  assert.equal(st.carts[1].name, "liner");
  assert.equal(st.carts[1].mode, "loop");
  assert.equal(st.carts[1].gain, 120);
  assert.equal(st.carts[0].source, "");
  assert.equal(st.record.active, true);
  assert.equal(st.record.elapsedSec, 61);
  assert.equal(st.history[0].title, "First");
  assert.equal(st.history[0].bpm, 124);
  assert.equal(st.history[0].camelot, "8A");
  assert.ok(st.reported.includes("mic"));
  assert.ok(st.reported.includes("fx2"));
  const full = parseHistoryReply(
    0,
    JSON.stringify({
      ok: true,
      history: [
        {
          path: "https://music.sevynos.org/api/tracks/9/file",
          deck: "B",
          startedAt: 1700000000,
          bpm: 126,
          key: "E minor",
          camelot: "9A",
        },
      ],
    }),
  );
  assert.equal(full[0].title, "Station track 9");
  assert.equal(parseHistoryReply(1, '{"ok":false,"error":"no"}'), null);
});

ok("mergeDjState keeps unreported pro sections (older engine)", () => {
  const prev = parseDjStatus(proStatus);
  const bare = parseDjStatus({
    ok: true,
    dj: {
      master: 90,
      xfader: 0,
      fx: { type: "off", assign: "BOTH", wet: 50 },
      broadcast: { active: false, state: "off", session: "", error: "" },
      decks: [
        {
          loaded: true,
          playing: true,
          path: "/data/Music/x.mp3",
          positionSec: 9,
          durationSec: 200,
          cueSec: 0,
          pitchPct: 2,
          channel: 100,
          eqDb: [0, 0, 0],
          filter: 0,
        },
        {
          loaded: false,
          playing: false,
          path: "",
          positionSec: 0,
          durationSec: 0,
          cueSec: 0,
          pitchPct: 0,
          channel: 100,
          eqDb: [0, 0, 0],
          filter: 0,
        },
      ],
    },
  });
  // fx.assign BOTH is reported (lowercased) so fx section counts;
  // mic/automix/carts/record/history/fx2/pfl are not.
  const merged = mergeDjState(prev, bare);
  assert.equal(merged.mic.on, true);
  assert.equal(merged.automix.queue.length, 3);
  assert.equal(merged.carts[1].name, "liner");
  assert.equal(merged.record.active, true);
  assert.equal(merged.history.length, 1);
  assert.equal(merged.fx2.crush, true);
  assert.equal(merged.pflDeck, "a");
  assert.equal(merged.decks.a.positionSec, 9);
  // Deck-load analysis is remembered per source for the crate.
  assert.equal(merged.libraryPrep["/data/Music/x.mp3"].bpm, 124);
  assert.equal(merged.libraryPrep["/data/Music/x.mp3"].camelot, "8A");
});

ok("crate analysis merge, sort, key/analysed filter", () => {
  const merged = mergeDjState(emptyDjState(), parseDjStatus(proStatus));
  const crate = applyLibraryPrep(
    crateTracks([{ id: 9, title: "Next", artist: "A", bytes: 1 }], ["x.mp3", "zzz.mp3"]),
    merged.libraryPrep,
  );
  assert.equal(crate[1].bpm, 124);
  assert.equal(crate[1].camelot, "8A");
  assert.ok(prepLabel(crate[1]).includes("124.0 BPM"));
  assert.equal(prepLabel(crate[2]), "BPM/key analysed on deck load");
  const byBpm = sortCrate(crate, "bpm");
  assert.equal(byBpm[0].title, "x");
  assert.equal(byBpm[byBpm.length - 1].title, "zzz");
  const byKey = sortCrate(crate, "key");
  assert.equal(byKey[0].camelot, "8A");
  assert.equal(filterCrate(crate, "all", "", { key: "8A" }).length, 1);
  assert.equal(filterCrate(crate, "all", "", { prepOnly: true }).length, 1);
  assert.equal(filterCrate(crate, "all", "", { bpmMin: 125 }).length, 0);
});

console.log(n + " radio-lib tests passed");
