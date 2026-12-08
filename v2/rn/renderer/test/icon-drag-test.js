"use strict";
// Node test for the useReorderDrag throttle (dock-drag throttle,
// m9 dock-drag failure: calendar x=undefined).
//
// The throttle renders at most one motion per ~16ms; a throttled
// motion is recorded, not committed. There is deliberately NO timer
// tail flush: the old setTimeout flush rode the async timer leg
// that #237 proved never presents on the real host, and the host
// now coalesces pointer motion (wayland.cc) so the latest position
// is always delivered. A throttled tail renders on the next motion
// past the window, or on release — the up handler commits the
// latest recorded position synchronously before the drop — so the
// float can never sit a step behind at drop time, and the live
// index is never stale there.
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

// Fake clock for the throttle: Date.now() is the throttle's clock,
// so stubbing it makes burst timing deterministic. The sleep below
// only proves no timer fires — there is no flush timer anymore.
const realNow = Date.now;
let nowMs = 100000;
Date.now = () => nowMs;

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

(async () => {
  let passed = 0;
  try {
    renderer.render(h(DragProbe), { width: 1024, height: 768 });

    // Arm the drag: press at slot 0 (browser, x=456), then move past
    // the 4px threshold. The arming motion always commits.
    assert.equal(handle.beginDrag({ nativeEvent: { x: 456, y: 1021 } }, 0), true);
    moveTo(500, 1021); // dx=44 > threshold: arms + commits
    assert.deepEqual(handle.dragPoint, { x: 500, y: 1021 });
    assert.equal(handle.liveIndex, 0);
    passed++;
    console.log("ok - tail flush: arming motion commits");

    // Burst inside the 16ms window (fake clock at T+5, T+10): both
    // motions are throttled — recorded, not committed.
    nowMs += 5;
    moveTo(560, 1021); // would be index 1
    assert.deepEqual(
      handle.dragPoint,
      { x: 500, y: 1021 },
      "first throttled motion does not commit",
    );
    nowMs += 5;
    moveTo(612, 1021); // would be index 2
    assert.deepEqual(
      handle.dragPoint,
      { x: 500, y: 1021 },
      "tail motion does not commit yet",
    );
    assert.equal(handle.liveIndex, 0, "live index still at last commit");
    passed++;
    console.log("ok - throttle tail: burst tail is recorded, not committed");

    // No timer flush: after a real wait the tail is STILL
    // uncommitted — nothing fires in the background. The tail
    // renders on the next motion past the window, or on release.
    const presentsBefore = presents();
    await sleep(50);
    assert.deepEqual(handle.dragPoint, { x: 500, y: 1021 }, "no timer commits the tail");
    assert.equal(handle.liveIndex, 0, "live index still at last commit");
    assert.equal(presents(), presentsBefore, "no present from a timer");
    passed++;
    console.log("ok - throttle tail: no timer flush, tail stays recorded");

    // A motion past the window commits synchronously with the
    // LATEST recorded position — not the last committed one.
    // x=700 is past the last tile center (672), so the live index
    // is 3.
    nowMs += 20;
    moveTo(700, 1021); // index 3
    assert.deepEqual(handle.dragPoint, { x: 700, y: 1021 });
    assert.equal(handle.liveIndex, 3);
    await sleep(50);
    assert.deepEqual(
      handle.dragPoint,
      { x: 700, y: 1021 },
      "nothing fires after sync commit",
    );
    passed++;
    console.log("ok - throttle tail: past-window motion commits sync, no stale flush");

    // Release: the drop uses the live release coordinates, the drag
    // ends, and no pending flush fires afterwards.
    nowMs += 5;
    moveTo(640, 1021); // throttled tail (index 2)
    releaseAt(640, 1021);
    assert.deepEqual(drops, [[0, 2]], "drop uses the live release position");
    assert.equal(handle.dragPoint, null, "drag ends on release");
    await sleep(50);
    assert.equal(handle.dragPoint, null, "no flush after release");
    assert.deepEqual(drops, [[0, 2]], "no second drop from a stale flush");
    passed++;
    console.log("ok - throttle tail: release drops at live coords, no flush after");

    console.log(`\n${passed} icon-drag checks passed`);
  } finally {
    Date.now = realNow;
  }
})().catch((e) => {
  Date.now = realNow;
  console.error(e);
  process.exit(1);
});
