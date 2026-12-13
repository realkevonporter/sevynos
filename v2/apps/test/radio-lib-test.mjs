// Unit tests for the SevynMusic Radio pure library
// (v2/apps/src/radio/radio-lib.ts): API command building, reply
// parsing, station/now-playing/stats normalization, formatting.
// Run with node 24 from v2/apps:
//   node test/radio-lib-test.mjs

import assert from "node:assert/strict";
import {
  apiCommand,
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

console.log(n + " radio-lib tests passed");
