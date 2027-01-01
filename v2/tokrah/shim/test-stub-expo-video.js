"use strict";
// Node test for stub-expo-video.js (the real expo-video shim over
// videod). Run: node v2/tokrah/shim/test-stub-expo-video.js
//
// No react / react-native in this clone's node_modules, so both
// are stubbed through Module._load before the shim is required:
// react is a minimal hooks dispatcher (useRef/useState/useEffect
// with manual render/unmount, enough for VideoView and
// useVideoPlayer), react-native is {View, Image} host strings so
// the element tree VideoView returns can be asserted directly.
//
// The fake Sevyn host is a multi-slot videod speaking the daemon's
// reply shapes (short OPEN, full status elsewhere, {id} on STOP,
// {ok:false, code, message} errors), with the daemon's 4-video
// max and a manually advanced clock — position only moves when a
// test advances it, so ended/loop behaviour is deterministic. The
// last section swaps in the shared renderer mock
// (v2/rn/renderer/test/mock-sevyn.js) to prove its video mock,
// SETMUTE included, satisfies the same contract.
const assert = require("node:assert/strict");
const Module = require("node:module");

// --- minimal React ------------------------------------------------
let currentInstance = null;
const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat() };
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
  useEffect(fn, deps) {
    const inst = currentInstance;
    const index = inst.index++;
    if (!inst.slots[index]) inst.slots[index] = { deps: null, cleanup: null };
    const slot = inst.slots[index];
    const changed =
      slot.deps === null ||
      deps === undefined ||
      deps.length !== slot.deps.length ||
      deps.some((dep, i) => dep !== slot.deps[i]);
    if (changed) inst.pendingEffects.push({ slot, fn, deps });
  },
};
function makeInstance() {
  return { slots: [], index: 0, pendingEffects: [] };
}
function render(inst, fn) {
  currentInstance = inst;
  inst.index = 0;
  inst.pendingEffects = [];
  const out = fn();
  currentInstance = null;
  for (const { slot, fn: effect, deps } of inst.pendingEffects) {
    if (slot.cleanup) slot.cleanup();
    slot.deps = deps;
    const cleanup = effect();
    slot.cleanup = typeof cleanup === "function" ? cleanup : null;
  }
  return out;
}
function unmount(inst) {
  for (const slot of inst.slots) {
    if (slot && slot.cleanup) slot.cleanup();
  }
}

// --- fake videod --------------------------------------------------
function makeFakeVideod() {
  const videos = new Map();
  const calls = [];
  let nextId = 1;
  const err = (code, message) =>
    Promise.resolve(JSON.stringify({ ok: false, code, message }));
  const statusLine = (v) =>
    Promise.resolve(
      JSON.stringify({
        ok: true,
        id: v.id,
        state: v.state,
        currentTime: v.currentTime,
        duration: v.duration,
        width: 640,
        height: 360,
        fps: v.state === "playing" ? 30 : 0,
        frames: Math.round(v.frames),
        audioFrames: Math.round(v.currentTime * 100),
        hasAudio: true,
        muted: v.muted,
        codec: "h264",
        shm: "/sevyn-video-" + v.id,
      }),
    );
  const need = (id) => videos.get(id) || null;
  let flakyAttempts = 0;
  let failStatusTimes = 0;
  return {
    calls,
    videos,
    advance(id, seconds) {
      const v = need(id);
      if (!v || v.state !== "playing") return;
      v.currentTime += seconds;
      v.frames += seconds * 30;
      if (v.currentTime >= v.duration) {
        v.currentTime = v.duration;
        v.state = "ended";
      }
    },
    get flakyAttempts() {
      return flakyAttempts;
    },
    videoOpen(uri) {
      calls.push("OPEN " + uri);
      const open = () => {
        if (uri.includes("flaky") && ++flakyAttempts < 3)
          return err("open-failed", "daemon still starting");
        if (uri.includes("missing")) return err("open-failed", "cannot open");
        if (uri.includes("hevc"))
          return err("unsupported-codec", "codec hevc is not supported in v1");
        if (videos.size >= 4)
          return err("too-many-videos", "too many videos open (max 4)");
        const v = {
          id: nextId++,
          uri,
          state: "opened",
          currentTime: 0,
          duration: uri.includes("long") ? 120 : 4,
          muted: false,
          // First frame on OPEN (daemon contract), except the
          // noframe fixture, which renders nothing until playing.
          frames: uri.includes("noframe") ? 0 : 1,
        };
        videos.set(v.id, v);
        return Promise.resolve(
          JSON.stringify({
            ok: true,
            id: v.id,
            shm: "/sevyn-video-" + v.id,
            width: 640,
            height: 360,
            duration: v.duration,
            hasAudio: true,
            muted: false,
            codec: "h264",
            frames: v.frames,
          }),
        );
      };
      if (uri.includes("slow"))
        return new Promise((resolve) => setTimeout(() => resolve(open()), 50));
      return open();
    },
    videoPlay(id) {
      calls.push("PLAY " + id);
      const v = need(id);
      if (!v) return err("no-such-video", "no such video");
      if (v.state === "ended") v.currentTime = 0;
      v.state = "playing";
      return statusLine(v);
    },
    videoPause(id) {
      calls.push("PAUSE " + id);
      const v = need(id);
      if (!v) return err("no-such-video", "no such video");
      v.state = "paused";
      return statusLine(v);
    },
    videoSeek(id, seconds) {
      calls.push("SEEK " + id + " " + seconds);
      const v = need(id);
      if (!v) return err("no-such-video", "no such video");
      if (seconds > v.duration) return err("bad-argument", "seek past end");
      v.currentTime = seconds;
      if (v.state === "ended" && seconds < v.duration) v.state = "paused";
      return statusLine(v);
    },
    videoSetMuted(id, muted) {
      calls.push("SETMUTE " + id + " " + (muted ? "1" : "0"));
      const v = need(id);
      if (!v) return err("no-such-video", "no such video");
      v.muted = muted === true;
      return statusLine(v);
    },
    videoStop(id) {
      calls.push("STOP " + id);
      if (!need(id)) return err("no-such-video", "no such video");
      videos.delete(id);
      return Promise.resolve(JSON.stringify({ ok: true, id }));
    },
    set failStatusTimes(n) {
      failStatusTimes = n;
    },
    videoStatus(id) {
      calls.push("STATUS " + id);
      if (failStatusTimes > 0) {
        failStatusTimes--;
        return err("video-unavailable", "daemon busy");
      }
      const v = need(id);
      if (!v) return err("no-such-video", "no such video");
      return statusLine(v);
    },
  };
}

const host = makeFakeVideod();
global.Sevyn = host;

const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "react") return ReactStub;
  if (request === "react-native") return { View: "View", Image: "Image" };
  return originalLoad.call(this, request, ...args);
};
const { VideoView, createVideoPlayer, useVideoPlayer } = require("./stub-expo-video");
Module._load = originalLoad;

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log("ok - " + name);
}
async function waitFor(name, fn) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("timed out waiting for: " + name);
}
function callIndex(prefix, from) {
  return host.calls.findIndex((call, i) => i >= (from || 0) && call.startsWith(prefix));
}

(async () => {
  // -- Muted setter after play(), before open completes: SETMUTE
  //    must reach the daemon before PLAY (TokrahVideo effect order).
  const events = [];
  const player = createVideoPlayer("https://example.com/reel.mp4");
  player.timeUpdateEventInterval = 0.25;
  for (const name of [
    "statusChange",
    "playingChange",
    "sourceLoad",
    "playToEnd",
    "timeUpdate",
  ])
    player.addListener(name, (payload) => events.push([name, payload]));
  check("status is loading right after create", player.status === "loading");
  check("muted defaults false", player.muted === false);

  const viewInst = makeInstance();
  let tree = render(viewInst, () =>
    VideoView({ player, style: { flex: 1 }, contentFit: "cover" }),
  );
  check(
    "VideoView is a black placeholder before open",
    tree.type === "View" &&
      tree.props.style[0].backgroundColor === "#000000" &&
      !tree.children.some((child) => child && child.type === "Image"),
  );

  player.play();
  player.muted = true;
  check("playing reads true while the open is in flight", player.playing === true);
  await waitFor(
    "ready + playing",
    () => player.status === "readyToPlay" && player.playing,
  );
  const openAt = callIndex("OPEN ");
  const muteAt = callIndex("SETMUTE ");
  const playAt = callIndex("PLAY ");
  check(
    "SETMUTE lands after OPEN and before PLAY",
    openAt >= 0 && muteAt > openAt && playAt > muteAt,
  );
  check("duration comes from the daemon", player.duration === 4);
  check(
    "sourceLoad + readyToPlay + playingChange fired",
    events.some(([n, p]) => n === "sourceLoad" && p.duration === 4) &&
      events.some(([n, p]) => n === "statusChange" && p.status === "readyToPlay") &&
      events.some(([n, p]) => n === "playingChange" && p.isPlaying === true),
  );

  tree = render(viewInst, () =>
    VideoView({ player, style: { flex: 1 }, contentFit: "cover" }),
  );
  const image = tree.children.find((child) => child && child.type === "Image");
  check(
    "VideoView paints the live source once open, contentFit cover",
    image &&
      /^video:live:\d+$/.test(image.props.source.uri) &&
      image.props.resizeMode === "cover",
  );
  const id = Number(image.props.source.uri.split(":")[2]);

  // -- Polling drives timeUpdate; seek + pause round-trip.
  host.advance(id, 1.25);
  await waitFor("timeUpdate from the 500ms poll", () =>
    events.some(([n, p]) => n === "timeUpdate" && p.currentTime === 1.25),
  );
  check("currentTime follows the daemon clock", player.currentTime === 1.25);
  await player.seekTo(2);
  check("seekTo lands", player.currentTime === 2);
  player.currentTime = 1;
  await waitFor("currentTime setter seeks", () => host.videos.get(id).currentTime === 1);
  player.pause();
  await waitFor("pause confirmed", () => player.playing === false);
  check(
    "playingChange false fired",
    events.some(([n, p]) => n === "playingChange" && p.isPlaying === false),
  );

  // -- Loop restart, then playToEnd without loop.
  player.loop = true;
  player.play();
  await waitFor("playing again", () => player.playing);
  host.advance(id, 10);
  await waitFor(
    "playToEnd + loop restart",
    () =>
      events.some(([n]) => n === "playToEnd") &&
      player.playing &&
      player.currentTime === 0,
  );
  check("loop restarts at 0 and keeps playing", host.videos.get(id).state === "playing");
  player.loop = false;
  const endsBefore = events.filter(([n]) => n === "playToEnd").length;
  host.advance(id, 10);
  await waitFor(
    "final playToEnd",
    () =>
      events.filter(([n]) => n === "playToEnd").length === endsBefore + 1 &&
      player.playing === false,
  );
  check("without loop, end stops playback at duration", player.currentTime === 4);
  player.replay();
  await waitFor("replay restarts", () => player.playing && player.currentTime === 0);
  check("replay seeks to 0 and plays", true);
  await player.release();
  check("release stops the daemon video", !host.videos.has(id));
  tree = render(viewInst, () => VideoView({ player, contentFit: "contain" }));
  check(
    "VideoView returns to placeholder after release",
    !tree.children.some((child) => child && child.type === "Image"),
  );
  unmount(viewInst);

  // -- Error status + replaceAsync retry + remove.
  const retry = createVideoPlayer("https://example.com/missing.mp4");
  const retryEvents = [];
  retry.addListener("statusChange", (p) => retryEvents.push(p));
  await waitFor("open failure is status error", () => retry.status === "error");
  check(
    "error carries message + daemon code",
    retry.error.code === "open-failed" &&
      retryEvents.some((p) => p.status === "error" && p.error.code === "open-failed"),
  );
  await assert.rejects(
    retry.replaceAsync("https://example.com/hevc.mov"),
    /not supported/,
  );
  check("replaceAsync rejects and stays error", retry.status === "error");
  await retry.replaceAsync({ uri: "https://example.com/good.mp4" });
  check("replaceAsync recovers to readyToPlay", retry.status === "readyToPlay");
  await retry.remove();
  check("remove unloads to idle", retry.status === "idle" && host.videos.size === 0);
  retry.play();
  check("play with no source is a no-op", retry.playing === false);
  await retry.release();

  // -- Slot manager: the 5th/6th players queue FIFO in loading
  //    instead of erroring at the daemon cap, and promote in
  //    order as slots free (feed overflow, 2026-12-12 GF65).
  const crowd = [];
  for (let i = 0; i < 4; i++)
    crowd.push(createVideoPlayer("https://example.com/clip" + i + ".mp4"));
  const fifth = createVideoPlayer("https://example.com/clip4.mp4");
  const sixth = createVideoPlayer("https://example.com/clip5.mp4");
  await waitFor(
    "four open, fifth+sixth queued",
    () =>
      crowd.every((p) => p.status === "readyToPlay") &&
      fifth.status === "loading" &&
      sixth.status === "loading",
  );
  check("overflow queues instead of erroring", fifth.error === null);
  await crowd[0].release();
  await waitFor("fifth promotes first (FIFO)", () => fifth.status === "readyToPlay");
  check("sixth still queued behind fifth", sixth.status === "loading");
  // An errored player frees its slot for the queue head.
  await crowd[1].replaceAsync("https://example.com/hevc.mov").catch(() => {});
  check("errored player lands in error", crowd[1].status === "error");
  await waitFor("sixth promotes on error-free", () => sixth.status === "readyToPlay");
  check("fail() freed the slot", host.videos.size === 4);
  for (const p of crowd.slice(2)) await p.release();
  await crowd[1].release();
  await fifth.release();
  await sixth.release();
  check("all slots freed", host.videos.size === 0);

  // -- Play-priority promotion: a queued player that wants to
  //    play (visible card) promotes ahead of a queued preload.
  const crowd2 = [];
  for (let i = 0; i < 4; i++)
    crowd2.push(createVideoPlayer("https://example.com/prio" + i + ".mp4"));
  const preload = createVideoPlayer("https://example.com/preload.mp4");
  const visible = createVideoPlayer("https://example.com/visible.mp4");
  await waitFor(
    "prio crowd open, preload+visible queued",
    () =>
      crowd2.every((p) => p.status === "readyToPlay") &&
      preload.status === "loading" &&
      visible.status === "loading",
  );
  visible.play();
  await crowd2[0].release();
  await waitFor(
    "visible promotes ahead of preload",
    () => visible.status === "readyToPlay",
  );
  check("preload still queued", preload.status === "loading");
  for (const p of crowd2.slice(1)) await p.release();
  await visible.release();
  await preload.release();
  check("prio slots freed", host.videos.size === 0);

  // -- Idle-holder preemption: four paused preloads squat every
  //    slot and never release (mounted feed cells; Tokrah's
  //    preload set only grows). A fifth player that wants to play
  //    must preempt the oldest idle holder instead of queueing
  //    forever (GF65 2027-01-01: videos don't play). The evicted
  //    preload re-queues in loading and reopens when a slot
  //    frees; playing it preempts another idle holder.
  const squat = [];
  for (let i = 0; i < 4; i++)
    squat.push(createVideoPlayer("https://example.com/squat" + i + ".mp4"));
  await waitFor("squat preloads open", () =>
    squat.every((p) => p.status === "readyToPlay"),
  );
  const starved = createVideoPlayer("https://example.com/starved.mp4");
  await waitFor("starved queued", () => starved.status === "loading");
  starved.play();
  await waitFor(
    "starved preempts idle holder and plays",
    () => starved.status === "readyToPlay" && starved.playing,
  );
  check("oldest idle holder evicted to loading", squat[0].status === "loading");
  check("other preloads keep their slots", squat[1].status === "readyToPlay");
  check("daemon cap still respected", host.videos.size === 4);
  // Playing the evicted preload preempts the next idle holder;
  // the playing starved player is never a victim.
  squat[0].play();
  await waitFor(
    "evicted preload reopens on play",
    () => squat[0].status === "readyToPlay" && squat[0].playing,
  );
  check("playing player never evicted", starved.playing);
  check("next idle holder evicted", squat[1].status === "loading");
  for (const p of squat) await p.release();
  await starved.release();
  await waitFor("preemption slots freed", () => host.videos.size === 0);

  // -- Transient STATUS poll failures do not kill a playing video;
  //    a sustained outage still fails it (and frees the slot).
  const poller = createVideoPlayer("https://example.com/long.mp4");
  await waitFor("poller ready", () => poller.status === "readyToPlay");
  poller.play();
  await waitFor("poller playing", () => poller.playing);
  host.failStatusTimes = 2; // two 500 ms polls fail transiently
  await new Promise((resolve) => setTimeout(resolve, 1400));
  check("transient poll failures tolerated", poller.status === "readyToPlay");
  host.failStatusTimes = 99;
  await waitFor("sustained poll failure errors", () => poller.status === "error");
  check("sustained poll failure frees slot", host.videos.size === 0);
  host.failStatusTimes = 0;
  await poller.release();

  // -- Transient open failure retries in-slot; play() retries a
  //    transiently-errored player.
  const flaky = createVideoPlayer("https://example.com/flaky.mp4");
  await waitFor("flaky open retries to ready", () => flaky.status === "readyToPlay");
  check("open-failed retried with backoff", host.flakyAttempts === 3);
  await flaky.release();
  const transient = createVideoPlayer("https://example.com/missing.mp4");
  await waitFor("missing errors after retries", () => transient.status === "error");
  transient.play();
  check("play() on transient error retries the load", transient.status === "loading");
  await waitFor("retry errors again (still missing)", () => transient.status === "error");
  await transient.release();

  // -- First-frame gating + poster: no live paint and no
  //    onFirstFrameRender until frames>0; poster paints meanwhile.
  const posterPlayer = createVideoPlayer({
    uri: "https://example.com/noframe.mp4",
    metadata: { artwork: "https://example.com/poster.jpg" },
  });
  await waitFor("noframe ready", () => posterPlayer.status === "readyToPlay");
  let firstFrames = 0;
  const posterInst = makeInstance();
  let posterTree = render(posterInst, () =>
    VideoView({
      player: posterPlayer,
      contentFit: "cover",
      onFirstFrameRender: () => firstFrames++,
    }),
  );
  const posterImage = posterTree.children.find(
    (child) => child && child.type === "Image",
  );
  check(
    "poster paints before first frame, no live source",
    posterImage && posterImage.props.source.uri === "https://example.com/poster.jpg",
  );
  check("onFirstFrameRender not fired at frames=0", firstFrames === 0);
  posterPlayer.play();
  await waitFor("noframe playing", () => posterPlayer.playing);
  const posterId = [...host.videos.keys()][0];
  host.advance(posterId, 0.5);
  await waitFor("first frame after frames>0", () => {
    posterTree = render(posterInst, () =>
      VideoView({
        player: posterPlayer,
        contentFit: "cover",
        onFirstFrameRender: () => firstFrames++,
      }),
    );
    const img = posterTree.children.find((child) => child && child.type === "Image");
    return img && /^video:live:\d+$/.test(img.props.source.uri);
  });
  check("live source paints once frames>0", true);
  check("onFirstFrameRender fired exactly once", firstFrames === 1);
  unmount(posterInst);
  await posterPlayer.release();

  // -- useVideoPlayer: setup pending state, source change creates a
  //    new player, unmount releases.
  const hookInst = makeInstance();
  let setupRuns = 0;
  const renderHook = (source) =>
    render(hookInst, () =>
      useVideoPlayer(source, (instance) => {
        setupRuns++;
        instance.loop = true;
        instance.muted = true;
        instance.currentTime = 2.5;
      }),
    );
  const hooked = renderHook("https://example.com/long-a.mp4");
  check(
    "setup ran synchronously",
    setupRuns === 1 && hooked.loop === true && hooked.muted === true,
  );
  check(
    "same source keeps the same player",
    renderHook("https://example.com/long-a.mp4") === hooked,
  );
  await waitFor(
    "hooked ready at setup seek",
    () => hooked.status === "readyToPlay" && hooked.currentTime === 2.5,
  );
  check("setup seek applied after open", true);
  const hookedId = [...host.videos.keys()][0];
  check("setup mute applied to the daemon", host.videos.get(hookedId).muted === true);
  const hooked2 = renderHook("https://example.com/long-b.mp4");
  check(
    "source change creates a new player + setup",
    hooked2 !== hooked && setupRuns === 2,
  );
  await waitFor(
    "old player released, new ready",
    () => !host.videos.has(hookedId) && hooked2.status === "readyToPlay",
  );
  unmount(hookInst);
  await waitFor("unmount releases", () => host.videos.size === 0);
  check("unmount cleanup stops the video", true);

  // -- Null source, volume=0 mute, clamps, listener removal.
  const quiet = createVideoPlayer(null);
  check("null source is idle", quiet.status === "idle");
  const volumeEvents = [];
  quiet.addListener("volumeChange", (p) => volumeEvents.push(p));
  const mutedSub = quiet.addListener("mutedChange", () => volumeEvents.push("muted"));
  mutedSub.remove();
  quiet.volume = 0;
  quiet.muted = true;
  quiet.muted = false;
  check(
    "volume/muted events fire, removed listener does not",
    volumeEvents.length === 1 && volumeEvents[0].volume === 0,
  );
  const callsBefore = host.calls.length;
  quiet.replace("https://example.com/quiet.mp4");
  quiet.play();
  await waitFor("quiet playing", () => quiet.status === "readyToPlay" && quiet.playing);
  check(
    "volume=0 mutes before play",
    callIndex("SETMUTE ", callsBefore) > callIndex("OPEN ", callsBefore) &&
      callIndex("PLAY ", callsBefore) > callIndex("SETMUTE ", callsBefore),
  );
  quiet.volume = 2;
  check("volume clamps to 1", quiet.volume === 1);
  await waitFor("leaving volume 0 unmutes", () =>
    [...host.videos.values()].every((v) => v.muted === false),
  );
  // S1: no daemon rate verb — reported rate stays the real 1x.
  quiet.playbackRate = 99;
  check("playbackRate stays honest 1 (no daemon verb)", quiet.playbackRate === 1);
  quiet.volume = 0.5;
  check("partial volume snaps to real full gain", quiet.volume === 1);
  await assert.rejects(quiet.generateThumbnailsAsync([0]), /not supported/);
  check("thumbnails reject instead of hanging", true);
  await quiet.release();

  // -- Release during a slow open frees the slot when it lands.
  const slow = createVideoPlayer("https://example.com/slow.mp4");
  slow.release();
  await new Promise((resolve) => setTimeout(resolve, 150));
  check("release during open stops the landed video", host.videos.size === 0);

  // -- Unsupported source shape is an honest error.
  const bad = createVideoPlayer(12345);
  await waitFor("asset-id source errors", () => bad.status === "error");
  check("unsupported source code", bad.error.code === "unsupported-source");
  await bad.release();

  // -- Intent churn while loading: latest play/pause wins.
  const churn = createVideoPlayer("https://example.com/slow-churn.mp4");
  churn.play();
  churn.pause();
  churn.play();
  await waitFor(
    "play-pause-play while loading plays",
    () => churn.status === "readyToPlay" && churn.playing,
  );
  check("latest intent wins in the queue", true);
  churn.muted = true;
  await waitFor("mute while playing lands", () =>
    [...host.videos.values()].every((v) => v.muted === true),
  );
  churn.muted = false;
  await waitFor("unmute while playing lands", () =>
    [...host.videos.values()].every((v) => v.muted === false),
  );
  check("muted toggle while playing round-trips", churn.playing === true);
  await churn.seekTo(999);
  check("seek past the end clamps to duration", churn.currentTime === churn.duration);
  // Replace while playing keeps playing (and keeps mute state).
  churn.muted = true;
  await waitFor("mute before replace", () =>
    [...host.videos.values()].every((v) => v.muted === true),
  );
  const replaceFrom = host.calls.length;
  await churn.replaceAsync("https://example.com/replaced.mp4");
  await waitFor("replaced source playing", () => churn.playing);
  check(
    "replace while playing replays muted",
    callIndex("SETMUTE ", replaceFrom) > callIndex("OPEN ", replaceFrom) &&
      callIndex("PLAY ", replaceFrom) > callIndex("SETMUTE ", replaceFrom),
  );
  await churn.release();

  const pausedLoad = createVideoPlayer("https://example.com/slow-paused.mp4");
  pausedLoad.play();
  pausedLoad.pause();
  await waitFor("paused load ready", () => pausedLoad.status === "readyToPlay");
  check("pause while loading wins over queued play", pausedLoad.playing === false);
  await pausedLoad.release();

  // -- Shared renderer mock satisfies the same contract.
  const mockSevyn = require("../../rn/renderer/test/mock-sevyn.js");
  global.Sevyn = mockSevyn;
  mockSevyn._videoReset();
  const mocked = createVideoPlayer("https://example.com/mock.mp4");
  mocked.play();
  mocked.muted = true;
  await waitFor(
    "mock player ready + playing",
    () => mocked.status === "readyToPlay" && mocked.playing,
  );
  const mockCalls = mockSevyn._video.calls;
  check(
    "mock-sevyn: OPEN -> SETMUTE -> PLAY",
    mockCalls[0].startsWith("OPEN ") &&
      mockCalls[1] === "SETMUTE 1 1" &&
      mockCalls[2] === "PLAY 1",
  );
  check("mock-sevyn reports muted", mockSevyn._video.muted === true);
  await mocked.release();
  await waitFor("mock stop", () => mockSevyn._video.id === null);
  check("mock-sevyn release stops", mockCalls.includes("STOP 1"));
  global.Sevyn = host;

  console.log("SHIM VIDEO TEST PASSED (" + passed + " checks)");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
