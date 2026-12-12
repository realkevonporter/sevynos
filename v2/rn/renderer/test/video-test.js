"use strict";
// Node test for the Sevyn video adapter (mock Sevyn host).
// Run: node test/video-test.js   (from v2/rn/renderer; no react
// needed — the adapter only talks to the Sevyn.video* host
// functions, which the mock implements as a fake in-memory videod
// speaking the daemon's real reply shapes: the short OPEN reply,
// the full status fields on PLAY/PAUSE/SEEK/SETMUTE/STATUS, {id} on STOP,
// and {ok:false, code, message} errors — videod spells the human
// field "message", the host's synthesized lines spell it "error",
// and the adapter must read both.)
const assert = require("node:assert/strict");

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

async function checkAsync(name, fn) {
  await fn();
  passed++;
  console.log("ok - " + name);
}

// --- fake videod -------------------------------------------------
// One video slot is enough to prove the adapter; the daemon's own
// harness (v2/video/test-videod.mjs) proves the real daemon.
function makeFakeVideod() {
  const calls = [];
  let video = null;
  const err = (code, message) =>
    Promise.resolve(JSON.stringify({ ok: false, code, message }));
  const statusLine = () =>
    Promise.resolve(
      JSON.stringify({
        ok: true,
        id: video.id,
        state: video.state,
        currentTime: video.currentTime,
        duration: video.duration,
        width: video.width,
        height: video.height,
        fps: video.state === "playing" ? 30 : 0,
        frames: video.frames,
        audioFrames: video.audioFrames,
        hasAudio: true,
        muted: video.muted,
        codec: "h264",
        shm: "/sevyn-video-" + video.id,
      }),
    );
  const needVideo = (id) => video !== null && video.id === id;
  return {
    calls,
    videoOpen(uri) {
      calls.push(["videoOpen", uri]);
      if (uri === "/data/missing.mp4") return err("open-failed", "cannot open");
      if (uri === "/data/hevc.mov")
        return err("unsupported-codec", "codec hevc is not supported in v1");
      if (uri === "/data/audio-only.mp4")
        return err("no-video-stream", "no video stream");
      video = {
        id: 1,
        state: "opened",
        currentTime: 0,
        duration: 4,
        width: 320,
        height: 180,
        frames: 0,
        audioFrames: 0,
        muted: false,
      };
      // The daemon's short OPEN reply — no state/currentTime/fps.
      return Promise.resolve(
        JSON.stringify({
          ok: true,
          id: 1,
          shm: "/sevyn-video-1",
          width: 320,
          height: 180,
          duration: 4,
          hasAudio: true,
          muted: false,
          codec: "h264",
        }),
      );
    },
    videoPlay(id) {
      calls.push(["videoPlay", id]);
      if (!needVideo(id)) return err("no-such-video", "no such video");
      if (video.state === "ended") video.currentTime = 0;
      video.state = "playing";
      return statusLine();
    },
    videoPause(id) {
      calls.push(["videoPause", id]);
      if (!needVideo(id)) return err("no-such-video", "no such video");
      video.state = "paused";
      return statusLine();
    },
    videoSeek(id, seconds) {
      calls.push(["videoSeek", id, seconds]);
      if (!needVideo(id)) return err("no-such-video", "no such video");
      if (seconds > video.duration) return err("bad-argument", "seek past end");
      video.currentTime = seconds;
      if (video.state === "ended") video.state = "paused";
      return statusLine();
    },
    videoSetMuted(id, muted) {
      calls.push(["videoSetMuted", id, muted]);
      if (!needVideo(id)) return err("no-such-video", "no such video");
      video.muted = muted;
      return statusLine();
    },
    videoStop(id) {
      calls.push(["videoStop", id]);
      if (!needVideo(id)) return err("no-such-video", "no such video");
      video = null;
      return Promise.resolve(JSON.stringify({ ok: true, id }));
    },
    videoStatus(id) {
      calls.push(["videoStatus", id]);
      if (!needVideo(id)) return err("no-such-video", "no such video");
      return statusLine();
    },
  };
}

global.Sevyn = makeFakeVideod();
const { VideodError, SevynVideo } = require("../sevyn-video");

async function rejectsWithCode(promise, code) {
  let err = null;
  try {
    await promise;
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof VideodError, "rejected with a VideodError");
  assert.ok(err instanceof Error, "VideodError is an Error");
  assert.equal(err.code, code, "code is " + code);
  return err;
}

(async () => {
  await checkAsync(
    "open reports the daemon's geometry, duration, live source",
    async () => {
      const opened = await SevynVideo.open("/data/clip.mp4");
      assert.equal(opened.id, 1);
      assert.equal(opened.state, "opened");
      assert.equal(opened.paused, true);
      assert.equal(opened.playing, false);
      assert.equal(opened.currentTimeSec, 0);
      assert.equal(opened.durationSec, 4);
      assert.equal(opened.width, 320);
      assert.equal(opened.height, 180);
      assert.equal(opened.hasAudio, true);
      assert.equal(opened.muted, false, "a freshly opened video is unmuted");
      assert.equal(opened.codec, "h264");
      assert.equal(opened.shm, "/sevyn-video-1");
      assert.equal(opened.liveSource, "video:live:1");
      assert.equal(SevynVideo.liveSource(opened.id), "video:live:1");
    },
  );

  await checkAsync("play/pause/seek/status flow with daemon positions", async () => {
    const playing = await SevynVideo.play(1);
    assert.equal(playing.state, "playing");
    assert.equal(playing.playing, true);
    assert.equal(playing.fps, 30);
    const sought = await SevynVideo.seek(1, 1.5);
    assert.equal(sought.currentTimeSec, 1.5);
    // Position comes from the daemon, not a client clock: two
    // status calls with no seek in between report the same value.
    const first = await SevynVideo.status(1);
    const second = await SevynVideo.status(1);
    assert.equal(first.currentTimeSec, 1.5);
    assert.equal(second.currentTimeSec, 1.5);
    const paused = await SevynVideo.pause(1);
    assert.equal(paused.state, "paused");
    assert.equal(paused.paused, true);
    assert.equal(paused.currentTimeSec, 1.5);
  });

  await checkAsync("setMuted round-trips through the daemon status", async () => {
    const muted = await SevynVideo.setMuted(1, true);
    assert.equal(muted.muted, true);
    assert.equal(muted.state, "paused", "mute does not disturb playback state");
    const status = await SevynVideo.status(1);
    assert.equal(status.muted, true, "STATUS reports the applied mute");
    const unmuted = await SevynVideo.setMuted(1, false);
    assert.equal(unmuted.muted, false);
    assert.deepEqual(
      Sevyn.calls.filter((c) => c[0] === "videoSetMuted"),
      [
        ["videoSetMuted", 1, true],
        ["videoSetMuted", 1, false],
      ],
    );
  });

  await checkAsync("seek past the end carries the daemon's code", async () => {
    await rejectsWithCode(SevynVideo.seek(1, 99), "bad-argument");
  });

  await checkAsync("stop frees the id; later verbs reject no-such-video", async () => {
    const stopped = await SevynVideo.stop(1);
    assert.equal(stopped.state, "stopped");
    assert.equal(stopped.id, 1);
    await rejectsWithCode(SevynVideo.status(1), "no-such-video");
    await rejectsWithCode(SevynVideo.play(1), "no-such-video");
    await rejectsWithCode(SevynVideo.stop(1), "no-such-video");
    await rejectsWithCode(SevynVideo.setMuted(1, true), "no-such-video");
  });

  await checkAsync("daemon open failures carry their stable codes", async () => {
    const missing = await rejectsWithCode(
      SevynVideo.open("/data/missing.mp4"),
      "open-failed",
    );
    assert.equal(missing.message, "cannot open");
    await rejectsWithCode(SevynVideo.open("/data/hevc.mov"), "unsupported-codec");
    await rejectsWithCode(SevynVideo.open("/data/audio-only.mp4"), "no-video-stream");
  });

  await checkAsync("bad URIs are rejected before any I/O", async () => {
    const before = Sevyn.calls.length;
    for (const bad of [
      "",
      "   ",
      "relative/clip.mp4",
      "ftp://example.com/clip.mp4",
      "/data/clip.mp4\nSHUTDOWN",
      "/data/clip\r.mp4",
      null,
      undefined,
      42,
      {},
    ]) {
      await rejectsWithCode(SevynVideo.open(bad), "bad-argument");
    }
    assert.equal(Sevyn.calls.length, before, "no host call was made");
  });

  await checkAsync("file:// and https:// URIs reach the daemon", async () => {
    const before = Sevyn.calls.length;
    await SevynVideo.open("file:///data/clip.mp4");
    await SevynVideo.stop(1);
    await SevynVideo.open("https://example.com/stream.m3u8");
    await SevynVideo.stop(1);
    assert.equal(Sevyn.calls.length, before + 4);
  });

  await checkAsync("bad ids and seeks are rejected before any I/O", async () => {
    const before = Sevyn.calls.length;
    for (const bad of [0, -1, 1.5, Number.NaN, "1", null, undefined]) {
      await rejectsWithCode(SevynVideo.play(bad), "bad-argument");
      await rejectsWithCode(SevynVideo.pause(bad), "bad-argument");
      await rejectsWithCode(SevynVideo.stop(bad), "bad-argument");
      await rejectsWithCode(SevynVideo.status(bad), "bad-argument");
      await rejectsWithCode(SevynVideo.seek(bad, 1), "bad-argument");
      await rejectsWithCode(SevynVideo.setMuted(bad, true), "bad-argument");
    }
    for (const bad of ["true", 1, 0, null, undefined, {}]) {
      await rejectsWithCode(SevynVideo.setMuted(1, bad), "bad-argument");
    }
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, "60", null]) {
      await rejectsWithCode(SevynVideo.seek(1, bad), "bad-argument");
    }
    assert.equal(Sevyn.calls.length, before, "no host call was made");
  });

  check("liveSource throws a VideodError for a bad id", () => {
    for (const bad of [0, -2, 2.5, "3", null]) {
      assert.throws(
        () => SevynVideo.liveSource(bad),
        (e) => e instanceof VideodError && e.code === "bad-argument",
      );
    }
    assert.equal(SevynVideo.liveSource(4), "video:live:4");
  });

  await checkAsync("a missing host is video-unavailable, never a TypeError", async () => {
    const real = global.Sevyn;
    global.Sevyn = {};
    try {
      await rejectsWithCode(SevynVideo.open("/data/clip.mp4"), "video-unavailable");
      await rejectsWithCode(SevynVideo.status(1), "video-unavailable");
    } finally {
      global.Sevyn = real;
    }
  });

  await checkAsync("malformed replies are video-unavailable", async () => {
    const real = global.Sevyn;
    const replies = [
      "not json",
      "[1,2]",
      "null",
      JSON.stringify({ ok: true }), // no id
      JSON.stringify({ ok: true, id: 1 }), // open with no geometry
    ];
    try {
      for (const reply of replies) {
        global.Sevyn = { videoOpen: () => Promise.resolve(reply) };
        await rejectsWithCode(SevynVideo.open("/data/clip.mp4"), "video-unavailable");
      }
      // A host function that throws synchronously is mapped too.
      global.Sevyn = {
        videoOpen: () => {
          throw new Error("boom");
        },
      };
      const err = await rejectsWithCode(
        SevynVideo.open("/data/clip.mp4"),
        "video-unavailable",
      );
      assert.match(err.message, /boom/);
      // The host's synthesized error line spells the field "error".
      global.Sevyn = {
        videoStatus: () =>
          Promise.resolve(
            JSON.stringify({
              ok: false,
              code: "video-unavailable",
              error: "Cannot reach the video service.",
            }),
          ),
      };
      const synth = await rejectsWithCode(SevynVideo.status(1), "video-unavailable");
      assert.equal(synth.message, "Cannot reach the video service.");
    } finally {
      global.Sevyn = real;
    }
  });

  console.log(passed + " video adapter checks passed");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
