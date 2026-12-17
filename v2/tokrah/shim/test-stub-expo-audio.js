"use strict";
// Node test for stub-expo-audio.js (the real expo-audio shim over
// audiod). Run: node v2/tokrah/shim/test-stub-expo-audio.js
//
// React is stubbed through Module._load (minimal hooks dispatcher,
// same shape as test-stub-expo-video.js). The fake Sevyn host speaks
// audiod's reply shape (status line / {ok:false, code, error}) with
// a manually advanced clock, so position/finish/loop are
// deterministic. The shim polls at updateInterval; tests pass a
// short interval and wait real milliseconds for polls to land.
const assert = require("node:assert/strict");
const Module = require("node:module");

// --- minimal React ------------------------------------------------
let currentInstance = null;
const ReactStub = {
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

// --- fake audiod --------------------------------------------------
function makeFakeAudiod() {
  const calls = [];
  const durations = {
    "https://cdn.example.com/song.m4a": 180,
    "https://cdn.example.com/voice.m4a": 12,
    "/data/Music/local.mp3": 60,
    "https://cdn.example.com/short.mp3": 2,
  };
  let track = null; // {path, position, duration, playing, paused}
  let volume = 100;
  const line = (obj) => Promise.resolve(JSON.stringify(obj));
  const status = () =>
    line({
      ok: true,
      available: true,
      playing: track ? track.playing : false,
      paused: track ? track.paused : false,
      positionSec: track ? track.position : 0,
      durationSec: track ? track.duration : 0,
      volume,
      mixerVolume: 100,
      mixerMuted: false,
      track: track
        ? { path: track.path, format: "m4a", durationSec: track.duration }
        : null,
      error: "",
    });
  const err = (code, error) => line({ ok: false, code, error });
  return {
    calls,
    advance(seconds) {
      if (!track || !track.playing || track.paused) return;
      track.position += seconds;
      if (track.duration > 0 && track.position >= track.duration) {
        track.position = track.duration;
        track.playing = false;
        track.paused = false;
      }
    },
    host: {
      hasPermission: (name) => name === "microphone",
      audioPlay(path) {
        calls.push(["play", path]);
        if (!(path in durations))
          return err("stream-error", "stream server returned HTTP 404");
        track = {
          path,
          position: 0,
          duration: durations[path],
          playing: true,
          paused: false,
        };
        return status();
      },
      audioPause() {
        calls.push(["pause"]);
        if (!track || !track.playing) return err("idle", "nothing is playing");
        track.paused = true;
        return status();
      },
      audioResume() {
        calls.push(["resume"]);
        if (!track || !track.playing) return err("idle", "nothing is playing");
        track.paused = false;
        return status();
      },
      audioStop() {
        calls.push(["stop"]);
        track = null;
        return status();
      },
      audioSeek(seconds) {
        calls.push(["seek", seconds]);
        if (!track || !track.playing) return err("idle", "nothing is playing");
        if (seconds > track.duration) return err("out-of-range", "seek outside track");
        track.position = seconds;
        return status();
      },
      audioVolume(v) {
        calls.push(["volume", v]);
        volume = v;
        return status();
      },
      audioMixerVolume(v) {
        calls.push(["mixerVolume", v]);
        return status();
      },
      audioStatus() {
        return status();
      },
      audioScan() {
        return line({ ok: true, tracks: [] });
      },
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) {
  for (let i = 0; i < 100; i++) {
    if (fn()) return;
    await sleep(10);
  }
  assert.fail("timed out waiting for " + what);
}

async function main() {
  const fake = makeFakeAudiod();
  globalThis.Sevyn = fake.host;
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "react") return ReactStub;
    return originalLoad.call(this, request, parent, isMain);
  };
  let audio;
  try {
    audio = require("./stub-expo-audio");
  } finally {
    Module._load = originalLoad;
  }
  const { createAudioPlayer, useAudioPlayer, useAudioPlayerStatus } = audio;

  // isLoaded arrives asynchronously; play() reaches the daemon with
  // the remote URL; status reflects daemon duration/position.
  {
    const player = createAudioPlayer("https://cdn.example.com/song.m4a", {
      updateInterval: 20,
    });
    assert.equal(player.isLoaded, false, "not loaded synchronously");
    await until(() => player.isLoaded, "isLoaded flip");
    player.play();
    await until(() => player.playing, "playing after play()");
    assert.deepEqual(fake.calls[0], ["play", "https://cdn.example.com/song.m4a"]);
    assert.equal(player.duration, 180, "duration from daemon");
    fake.advance(5);
    await until(() => player.currentTime >= 5, "position poll");
    // pause freezes via daemon PAUSE; play resumes via RESUME.
    player.pause();
    await until(() => !player.playing, "paused");
    assert.ok(
      fake.calls.some((c) => c[0] === "pause"),
      "daemon PAUSE sent",
    );
    player.play();
    await until(() => player.playing, "resumed");
    assert.ok(
      fake.calls.some((c) => c[0] === "resume"),
      "daemon RESUME sent",
    );
    // seek while owner.
    await player.seekTo(42);
    assert.equal(player.currentTime, 42, "seek lands");
    // volume/muted map to daemon software level.
    player.volume = 0.5;
    await until(
      () => fake.calls.some((c) => c[0] === "volume" && c[1] === 50),
      "volume 50 sent",
    );
    player.muted = true;
    await until(
      () => fake.calls.some((c) => c[0] === "volume" && c[1] === 0),
      "mute sends volume 0",
    );
    player.remove();
    await until(() => fake.calls.some((c) => c[0] === "stop"), "remove stops");
  }

  // Seek-before-play (soundtrack clip start) is applied after PLAY.
  {
    fake.calls.length = 0;
    const player = createAudioPlayer("https://cdn.example.com/song.m4a", {
      updateInterval: 20,
    });
    await until(() => player.isLoaded, "loaded");
    await player.seekTo(30);
    player.play();
    await until(() => player.playing && player.currentTime >= 30, "clip start");
    const order = fake.calls.map((c) => c[0]);
    assert.ok(order.indexOf("play") < order.indexOf("seek"), "PLAY before pending seek");
    player.remove();
  }

  // didJustFinish latches at end of track.
  {
    const player = createAudioPlayer("https://cdn.example.com/short.mp3", {
      updateInterval: 20,
    });
    await until(() => player.isLoaded, "loaded");
    player.play();
    await until(() => player.playing, "playing short track");
    fake.advance(3);
    await until(() => player._snapshot().didJustFinish, "didJustFinish");
    assert.equal(player.playing, false);
    assert.equal(player.currentTime, 2, "position pinned at duration");
    player.remove();
  }

  // Loop restarts instead of finishing.
  {
    fake.calls.length = 0;
    const player = createAudioPlayer("https://cdn.example.com/short.mp3", {
      updateInterval: 20,
    });
    player.loop = true;
    await until(() => player.isLoaded, "loaded");
    player.play();
    await until(() => player.playing, "playing loop track");
    fake.advance(3);
    await until(
      () => fake.calls.filter((c) => c[0] === "play").length >= 2,
      "loop replay",
    );
    assert.equal(player._snapshot().didJustFinish, false);
    player.remove();
  }

  // Daemon failure: isLoaded back to false, error in status, no throw.
  {
    const player = createAudioPlayer("https://cdn.example.com/missing.m4a", {
      updateInterval: 20,
    });
    await until(() => player.isLoaded, "loaded (optimistic)");
    player.play();
    await until(() => player._snapshot().error !== null, "error status");
    assert.equal(player.isLoaded, false);
    assert.equal(player._snapshot().error.code, "stream-error");
    player.remove();
  }

  // Ownership: second player steals the daemon; first keeps position
  // and restarts+seeks back on its next play().
  {
    const a = createAudioPlayer("/data/Music/local.mp3", { updateInterval: 20 });
    const b = createAudioPlayer("https://cdn.example.com/voice.m4a", {
      updateInterval: 20,
    });
    await until(() => a.isLoaded && b.isLoaded, "both loaded");
    a.play();
    await until(() => a.playing, "a playing");
    fake.advance(10);
    await until(() => a.currentTime >= 10, "a position");
    b.play();
    await until(() => b.playing, "b playing");
    assert.equal(a.playing, false, "a lost ownership");
    a.play();
    await until(() => a.playing && a.currentTime >= 10, "a resumes at position");
    a.remove();
    b.remove();
  }

  // Null source is idle; replace swaps source; hooks wire status.
  {
    const inst = makeInstance();
    let player;
    let status;
    const renderAll = (src) => {
      render(inst, () => {
        player = useAudioPlayer(src, { updateInterval: 20 });
        status = useAudioPlayerStatus(player);
      });
    };
    renderAll(null);
    assert.equal(status.isLoaded, false, "null source idle");
    renderAll("https://cdn.example.com/voice.m4a");
    await until(() => {
      renderAll("https://cdn.example.com/voice.m4a");
      return status.isLoaded;
    }, "hook status isLoaded");
    player.play();
    await until(() => {
      renderAll("https://cdn.example.com/voice.m4a");
      return status.playing;
    }, "hook status playing");
    unmount(inst);
    await until(() => fake.calls.some((c) => c[0] === "stop"), "unmount stops");
  }

  // Recording permission reflects the microphone manifest grant.
  {
    assert.equal(audio.RecordingPresets.HIGH_QUALITY.extension, ".m4a");
    const perm = await audio.requestRecordingPermissionsAsync();
    assert.equal(perm.status, "granted");
    assert.equal(perm.granted, true);
    await audio.setAudioModeAsync({ playsInSilentMode: true });
  }

  console.log("test-stub-expo-audio: all assertions passed");
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
