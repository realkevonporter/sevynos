"use strict";
// Node test for useReorderDrag motion pacing (damage-limited
// present, 2026-12-14).
//
// There is deliberately NO JS throttle anymore: pacing belongs to
// the layers that know the frame clock — Genesis sends
// wl_pointer.frame after each motion group, the host coalesces
// motion to one delivery per frame (latest position wins), and
// the presenter repaints only the drag's damage rect. The old
// unaligned 16ms throttle dropped motions inside its window with
// no tail flush, so the icon trailed the pointer and a burst's
// final position rendered late. Now every delivered motion
// commits synchronously in its own dispatch — that IS the tail
// flush — and the up handler commits the latest recorded position
// before the drop so the visual and the drop agree. No timer is
// involved at any point (the setTimeout flush before the throttle
// never presented on the real host, #237).
//
// Run: node test/icon-drag-test.js   (from v2/rn/renderer, after the
// icon-drag bundle is built — see package.json "test")
const assert = require("node:assert/strict");

global.Sevyn = require("./mock-sevyn");
const React = require("react");
const renderer = require("../sevyn-renderer");
const { useReorderDrag, dockInsertionIndex } = require("../icon-drag.test.cjs");

const { createElement: h } = React;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Dock tile centers, 72px pitch (the m9 dock-drag geometry).
const CENTERS = [456, 528, 600, 672];
let handle = null;
const drops = [];
const clicks = [];

function DragProbe() {
  handle = useReorderDrag({
    canDrag: () => true,
    insertionIndexAt: (x, y) => dockInsertionIndex(x, 0, CENTERS),
    onDrop: (from, to) => drops.push([from, to]),
    onClick: () => clicks.push(true),
  });
  // Render the drag state as text so a present carries it (the
  // hook's return value is also captured in `handle` each render).
  const text = handle.dragPoint
    ? `point ${handle.dragPoint.x},${handle.dragPoint.y} index ${handle.liveIndex}`
    : "idle";
  return h(
    "View",
    { style: { width: 1024, height: 768 } },
    h("Text", { style: { fontSize: 14, color: "#fff" } }, text),
  );
}

function moveTo(x, y) {
  Sevyn._handlers.pointer({ type: "motion", x, y, button: 0, pressed: false });
}
function releaseAt(x, y) {
  Sevyn._handlers.pointer({ type: "button", x, y, button: 1, pressed: false });
}
function presents() {
  return Sevyn._presents.length;
}
function lastPresentText() {
  const last = Sevyn._presents[Sevyn._presents.length - 1];
  const text = last.ops.find((o) => o.type === "text");
  return text ? text.text : null;
}

(async () => {
  let passed = 0;
  renderer.render(h(DragProbe), { width: 1024, height: 768 });

  // Arm the drag: press at slot 0 (browser, x=456), then move past
  // the 4px threshold. The arming motion commits synchronously.
  assert.equal(handle.beginDrag({ nativeEvent: { x: 456, y: 1021 } }, 0), true);
  moveTo(500, 1021); // dx=44 > threshold: arms + commits
  assert.deepEqual(handle.dragPoint, { x: 500, y: 1021 });
  assert.equal(handle.liveIndex, 0);
  passed++;
  console.log("ok - pacing: arming motion commits synchronously");

  // A rapid burst: EVERY motion commits in its own dispatch — no
  // 16ms window drops the intermediate or tail positions.
  moveTo(560, 1021); // index 1
  assert.deepEqual(handle.dragPoint, { x: 560, y: 1021 });
  assert.equal(handle.liveIndex, 1);
  moveTo(612, 1021); // index 2
  assert.deepEqual(handle.dragPoint, { x: 612, y: 1021 });
  assert.equal(handle.liveIndex, 2);
  passed++;
  console.log("ok - pacing: burst motions all commit, none throttled");

  // Tail flush: the burst's final position is already presented —
  // no timer, no wait, no next motion needed.
  assert.equal(lastPresentText(), "point 612,1021 index 2");
  const presentsBefore = presents();
  await sleep(50);
  assert.equal(presents(), presentsBefore, "no timer present after burst");
  assert.deepEqual(handle.dragPoint, { x: 612, y: 1021 });
  passed++;
  console.log("ok - pacing: tail position presented immediately, no timer");

  // A further motion commits synchronously with its own position.
  moveTo(700, 1021); // index 3 (past the last tile center, 672)
  assert.deepEqual(handle.dragPoint, { x: 700, y: 1021 });
  assert.equal(handle.liveIndex, 3);
  assert.equal(lastPresentText(), "point 700,1021 index 3");
  passed++;
  console.log("ok - pacing: motion commits sync with freshest position");

  // Release: the drop uses the live release coordinates, the drag
  // ends, and nothing flushes afterwards.
  moveTo(640, 1021); // index 2
  assert.deepEqual(handle.dragPoint, { x: 640, y: 1021 });
  releaseAt(640, 1021);
  assert.deepEqual(drops, [[0, 2]], "drop uses the live release position");
  assert.equal(handle.dragPoint, null, "drag ends on release");
  await sleep(50);
  assert.equal(handle.dragPoint, null, "no flush after release");
  assert.deepEqual(drops, [[0, 2]], "no second drop from a stale flush");
  passed++;
  console.log("ok - pacing: release drops at live coords, no flush after");

  console.log(`\n${passed} icon-drag checks passed`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
