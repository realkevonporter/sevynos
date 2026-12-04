"use strict";
// Music error-boundary test.
//
// A render error in the post-play commit must show the fallback,
// never a blank window (2026-12-04: pressing play threw and the
// app "just went blank" — the root unmounted and the renderer
// presented an empty ops list, while the process stayed alive).
// The mock cannot reproduce the device-only throw, so the test
// FORCES one: after driving the real music bundle to the playing
// state, Sevyn.width is replaced with a throwing getter (Music
// reads it on every render), and the 1 s position poll triggers
// the next commit. Assertions:
//   1. the last present still carries non-empty ops (no blank),
//   2. the fallback renders ("Something went wrong" + the error),
//   3. the boundary logged the error to the host log,
//   4. "Try again" (with the width restored) re-mounts Music and
//      the library comes back.
// Without the fix the same injection presents an empty ops list
// (verified by stashing the fix and re-running — see the PR body).
//
// Run: node test/music-error-boundary-test.js (from v2/apps, after npm run build)
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const Sevyn = require("../../rn/renderer/test/mock-sevyn");
const renderer = require("../../rn/renderer/sevyn-renderer");
global.Sevyn = Sevyn;
global.queueMicrotask = global.queueMicrotask || ((fn) => Promise.resolve().then(fn));

const musicBundle = fs.readFileSync(
  path.join(__dirname, "..", "dist", "music.js"),
  "utf8",
);

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

const flush = () => new Promise((r) => setImmediate(r));
async function checkAsync(name, fn) {
  await fn();
  passed++;
  console.log("ok - " + name);
}

// The mount scan is async: give the passive effect a macrotask to
// fire, then flush the adapter promise's microtasks (same pattern
// as the camera preview check in app-e2e-test.js).
async function waitForMusicScan() {
  await new Promise((r) => setTimeout(r, 100));
  await flush();
  await flush();
}

function textsOf(present) {
  return present.ops.filter((o) => o.type === "text").map((o) => o.text);
}

// Load the music bundle as the Music app identity (host-provided
// globals). The exec handler only answers the files-list fallback
// (the fake audiod answers the scan here).
function loadMusicAs() {
  renderer.unmount();
  Sevyn._reset();
  Sevyn.appId = "music";
  Sevyn.appName = "Music";
  Sevyn.appColor = "#ec4899";
  Sevyn.appGlyph = "M";
  Sevyn.hasPermission = (name) => name === "cli.exec";
  Sevyn._execHandler = () => "0\n";
  vm.runInThisContext(musicBundle, { filename: "music.js" });
  return Sevyn._presents[Sevyn._presents.length - 1];
}

function tapText(label, fontSize) {
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  const text = present.ops.find(
    (o) => o.type === "text" && o.text === label && o.fontSize === fontSize,
  );
  assert.ok(text, `text ${JSON.stringify(label)} found`);
  const cx = text.x + text.w / 2;
  const cy = text.y + text.h / 2;
  const rect = present.ops.find(
    (o) =>
      o.type === "rect" &&
      o.nodeId != null &&
      o.nodeId >= 0 &&
      cx >= o.x &&
      cx < o.x + o.w &&
      cy >= o.y &&
      cy < o.y + o.h,
  );
  assert.ok(rect, `pressable for ${JSON.stringify(label)} found`);
  Sevyn._handlers.pointer({
    type: "button",
    x: cx,
    y: cy,
    button: 1,
    pressed: true,
    nodeId: rect.nodeId,
  });
}

(async () => {
  await checkAsync(
    "music: render error while playing shows the fallback, never a blank window",
    async () => {
      loadMusicAs();
      await waitForMusicScan();
      let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Local Library"), "library shown before play");
      tapText("Songs", 15);
      tapText("01-sunrise-acoustic", 15);
      await flush();
      await flush();
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Playing"), "playing state shown");

      // Force a render error in the post-play commit: Music reads
      // Sevyn.width on every render, so a throwing getter throws
      // from the next commit (the 1 s position poll drives it).
      Object.defineProperty(Sevyn, "width", {
        configurable: true,
        get() {
          throw new Error("boom: width read failed");
        },
      });
      Sevyn._audio.positionSec = 5;
      await new Promise((r) => setTimeout(r, 1200));
      await flush();
      await flush();

      const present = Sevyn._presents[Sevyn._presents.length - 1];
      texts = textsOf(present);
      assert.ok(
        present.ops.length > 0,
        "ops stay non-empty after the render error (no blank window)",
      );
      assert.ok(
        texts.includes("Something went wrong"),
        "fallback shown, texts=" + JSON.stringify(texts),
      );
      assert.ok(
        texts.some((t) => t.includes("boom: width read failed")),
        "fallback names the error, texts=" + JSON.stringify(texts),
      );
      assert.ok(
        Sevyn._logs.some((l) =>
          l.startsWith("render error (caught): boom: width read failed"),
        ),
        "renderer logged the caught error, logs=" + JSON.stringify(Sevyn._logs),
      );
      assert.ok(
        !texts.includes("Playing"),
        "the crashed Music tree is gone, only the fallback remains",
      );
    },
  );

  await checkAsync(
    "music: Try again re-mounts Music and the library comes back",
    async () => {
      // The width is healthy again, so the retry re-mounts Music
      // and the mount scan re-runs.
      Object.defineProperty(Sevyn, "width", {
        configurable: true,
        writable: true,
        value: 800,
      });
      tapText("Try again", 15);
      await waitForMusicScan();
      const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Local Library"), "library shown after retry");
      // After retry the default view is Recently Added (not Songs),
      // so the state shows in the now-playing line, not as a
      // standalone "Playing" row label.
      assert.ok(
        texts.some((t) => t.includes("Playing")),
        "playback state picked back up, texts=" + JSON.stringify(texts),
      );
      // Stop first: the 1 s status interval is cleared by the
      // playing->stopped state change (unmount alone does not flush
      // the effect cleanup in this harness, so an active interval
      // would keep the process alive).
      tapText("Stop", 15);
      await flush();
      await flush();
      renderer.unmount();
      Sevyn._reset();
    },
  );

  console.log(`music-error-boundary-test: ${passed} passed`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
