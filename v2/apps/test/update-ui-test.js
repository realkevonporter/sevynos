"use strict";
// Unit tests for the Software Update pane logic (v2/apps/src/
// update-ui.ts — pure parse/derive/format over the daemon's
// `sevyn update status` line, PR #519 contract). Bundled with
// esbuild into a temp CommonJS file, same pattern as theme-test.js.
//
// Run: node test/update-ui-test.js   (from v2/apps, after install)
const assert = require("node:assert/strict");
const esbuild = require("esbuild");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-update-ui-test-"));
const bundle = path.join(tmpDir, "bundle.cjs");
esbuild.buildSync({
  entryPoints: [path.join(__dirname, "..", "src", "update-ui.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: bundle,
});
const U = require(bundle);

const NOW = 1765480000; // fixed epoch for stall/date math
const local = (over = {}) => ({
  checking: false,
  checkFailed: false,
  stallAckedAt: 0,
  ...over,
});
const status = (over = {}) => ({
  ...U.EMPTY_UPDATE_STATUS,
  version: "5e875cf",
  channel: "nightly",
  active: "A",
  good: "A",
  ...over,
});

check("parse: full #519 status line", () => {
  const s = U.parseUpdateStatus(
    "version=5e875cf channel=nightly active=A good=A attempts=0 applying=yes " +
      "available=9f31ab2 url=https://example.invalid/feed phase=downloading " +
      "bytes_done=327155712 bytes_total=697303040 percent=47 speed_bps=8808038 " +
      "last_movement=1765479990 last_checked=1765479000 restart_pending=no failure=none\n",
  );
  assert.equal(s.version, "5e875cf");
  assert.equal(s.channel, "nightly");
  assert.equal(s.applying, true);
  assert.equal(s.available, "9f31ab2");
  assert.equal(s.phase, "downloading");
  assert.equal(s.percent, 47);
  assert.equal(s.bytesTotal, 697303040);
  assert.equal(s.failure, "");
  assert.equal(s.restartPending, false);
});

check("parse: failure reason with spaces is last and cannot spoof fields", () => {
  const s = U.parseUpdateStatus(
    "version=5e875cf channel=stable active=B good=B attempts=0 applying=no " +
      "available=9f31ab2 phase=failed percent=12 restart_pending=no " +
      "failure=sha256 mismatch on initramfs phase=downloading\n",
  );
  assert.equal(s.phase, "failed");
  assert.equal(s.failure, "sha256 mismatch on initramfs phase=downloading");
  assert.equal(U.deriveUpdateView(s, local(), NOW), "failed");
});

check("parse: pre-#519 daemon line degrades to defaults", () => {
  const s = U.parseUpdateStatus("version=1 channel=nightly active=A\n");
  assert.equal(s.version, "1");
  assert.equal(s.available, "unknown");
  assert.equal(s.phase, "idle");
  assert.equal(U.deriveUpdateView(s, local(), NOW), "up-to-date");
});

check("parse: forward-compatible published/size/notes", () => {
  const s = U.parseUpdateStatus(
    "version=5e875cf channel=nightly available=9f31ab2 phase=idle " +
      "published_at=1765479000 download_bytes=697303040 notes=SevynOS nightly 9f31ab2.\n",
  );
  assert.equal(s.downloadBytes, 697303040);
  assert.equal(s.notes, "SevynOS nightly 9f31ab2.");
  assert.equal(U.formatMB(s.downloadBytes), "665 MB");
});

check("derive: every mockup pane state", () => {
  assert.equal(
    U.deriveUpdateView(status({ available: "none" }), local(), NOW),
    "up-to-date",
  );
  assert.equal(U.deriveUpdateView(status(), local({ checking: true }), NOW), "checking");
  assert.equal(
    U.deriveUpdateView(status({ phase: "checking" }), local(), NOW),
    "checking",
  );
  assert.equal(
    U.deriveUpdateView(status({ available: "9f31ab2" }), local(), NOW),
    "available",
  );
  assert.equal(
    U.deriveUpdateView(
      status({ phase: "downloading", applying: true, lastMovement: NOW - 5 }),
      local(),
      NOW,
    ),
    "downloading",
  );
  assert.equal(
    U.deriveUpdateView(
      status({ phase: "downloading", applying: true, lastMovement: NOW - 90 }),
      local(),
      NOW,
    ),
    "stalled",
  );
  // Keep Waiting acks that stall; movement re-arms it.
  assert.equal(
    U.deriveUpdateView(
      status({ phase: "downloading", applying: true, lastMovement: NOW - 120 }),
      local({ stallAckedAt: NOW - 120 }),
      NOW,
    ),
    "downloading",
  );
  assert.equal(
    U.deriveUpdateView(status({ phase: "verifying" }), local(), NOW),
    "verifying",
  );
  assert.equal(
    U.deriveUpdateView(status({ phase: "installing" }), local(), NOW),
    "installing",
  );
  assert.equal(
    U.deriveUpdateView(status({ phase: "esp-sync" }), local(), NOW),
    "installing",
  );
  assert.equal(
    U.deriveUpdateView(
      status({ phase: "restart-pending", restartPending: true }),
      local(),
      NOW,
    ),
    "restart-needed",
  );
  assert.equal(
    U.deriveUpdateView(
      status({ restartPending: true, available: "9f31ab2" }),
      local(),
      NOW,
    ),
    "restart-needed",
  );
  assert.equal(
    U.deriveUpdateView(status({ phase: "failed", failure: "boom" }), local(), NOW),
    "failed",
  );
  assert.equal(
    U.deriveUpdateView(status(), local({ checkFailed: true }), NOW),
    "offline",
  );
  // Fallback: active slot failed, booted back on good.
  assert.equal(
    U.deriveUpdateView(
      status({ active: "B", good: "A", available: "none" }),
      local(),
      NOW,
    ),
    "fallback",
  );
});

check("parse: daemon metadata order notes-before-failure", () => {
  const s = U.parseUpdateStatus(
    "version=res-1 channel=nightly active=A good=A attempts=0 applying=no " +
      "available=res-2 url=http://x/feed phase=idle bytes_done=0 " +
      "bytes_total=0 percent=0 speed_bps=0 last_movement=0 " +
      "last_checked=1765479000 restart_pending=no download_bytes=589824 " +
      "published_at=2026-11-07T05:00:00.000Z notes=SevynOS nightly res-2. " +
      "failure=none\n",
  );
  assert.equal(s.downloadBytes, 589824);
  assert.equal(s.publishedAt, "2026-11-07T05:00:00.000Z");
  assert.equal(s.notes, "SevynOS nightly res-2.");
  assert.equal(s.failure, "");
  assert.equal(U.deriveUpdateView(s, local(), NOW), "available");
});

check("parse: changelog list + version gating", () => {
  const us = "\u001f";
  const s = U.parseUpdateStatus(
    "version=res-1 channel=nightly active=A good=A attempts=0 applying=no " +
      "available=res-2 phase=idle restart_pending=no download_bytes=589824 " +
      "published_at=2026-11-07T05:00:00.000Z changes_version=res-2 " +
      "changes=Browser: YouTube plays with sound" + us +
      "Music: volume slider" + us + "+3 more changes " +
      "notes=SevynOS nightly res-2. failure=none\n",
  );
  assert.deepEqual(s.changes, [
    "Browser: YouTube plays with sound",
    "Music: volume slider",
    "+3 more changes",
  ]);
  assert.equal(s.changesVersion, "res-2");
  assert.equal(s.notes, "SevynOS nightly res-2.");
  assert.deepEqual(U.changesFor(s, "res-2"), s.changes);
  assert.deepEqual(U.changesFor(s, "res-1"), []);
  assert.deepEqual(U.changesFor(s, ""), []);
});

check("derive: superseding apply beats restart-needed", () => {
  // Restart-pending slot being replaced by a newer nightly:
  // progress + Cancel, never "Restart Now" into the old pending slot.
  assert.equal(
    U.deriveUpdateView(
      status({
        phase: "downloading",
        applying: true,
        restartPending: true,
        available: "9f31ab2",
        lastMovement: NOW,
      }),
      local(),
      NOW,
    ),
    "downloading",
  );
  assert.equal(
    U.deriveUpdateView(
      status({ phase: "failed", restartPending: true, failure: "boom" }),
      local(),
      NOW,
    ),
    "failed",
  );
});

check("derive: restart-needed and in-flight phases beat offline/available", () => {
  assert.equal(
    U.deriveUpdateView(
      status({ phase: "downloading", available: "9f31ab2", lastMovement: NOW }),
      local({ checkFailed: true }),
      NOW,
    ),
    "downloading",
  );
});

check("poll: only while checking/applying", () => {
  assert.equal(U.updateNeedsPoll(status({ phase: "downloading" }), local()), true);
  assert.equal(U.updateNeedsPoll(status(), local({ checking: true })), true);
  assert.equal(U.updateNeedsPoll(status({ available: "9f31ab2" }), local()), false);
  assert.equal(U.updateNeedsPoll(status({ restartPending: true }), local()), false);
});

check("format: MB, speed, ETA", () => {
  assert.equal(U.formatMB(327155712), "312 MB");
  assert.equal(U.formatMB(0), "0 MB");
  assert.equal(U.formatSpeed(8808038), "8.4 MB/s");
  assert.equal(U.formatSpeed(0), "0 MB/s");
  assert.equal(U.formatEta(327155712, 697303040, 8808038), "about 42 sec left");
  assert.equal(U.formatEta(0, 697303040, 1048576), "about 11 mins left");
  assert.equal(U.formatEta(10, 10, 1048576), "");
  assert.equal(U.formatEta(0, 100, 0), "");
});

check("format: epoch today / earlier / never, published ISO", () => {
  const now = new Date("2026-12-11T15:00:00");
  const today = Math.floor(new Date("2026-12-11T14:21:00").getTime() / 1000);
  const earlier = Math.floor(new Date("2026-12-09T09:04:00").getTime() / 1000);
  assert.equal(U.formatEpoch(today, now), "today at 2:21 PM");
  assert.equal(U.formatEpoch(earlier, now), "Dec 9 at 9:04 AM");
  assert.equal(U.formatEpoch(0, now), "");
  assert.equal(U.formatPublished(String(today), now), "today at 2:21 PM");
  assert.equal(U.formatPublished("", now), "");
  assert.equal(U.formatPublished("not-a-date", now), "");
});

check("parse: booted/esp_device/restart_reason + detail", () => {
  const s = U.parseUpdateStatus(
    "version=17153db channel=nightly active=A good=B attempts=0 applying=no " +
      "available=a6f8eba phase=restart-pending restart_pending=yes booted=B " +
      "esp_device=none restart_reason=booted-old-slot failure=none\n",
  );
  assert.equal(s.booted, "B");
  assert.equal(s.espDevice, "none");
  assert.equal(s.restartReason, "booted-old-slot");
  assert.equal(U.deriveUpdateView(s, local(), NOW), "restart-needed");
  const detail = U.restartPendingDetail(s);
  assert.ok(detail.includes("already restarted"), detail);
  assert.ok(detail.includes("Boot attempts: 0"), detail);
  assert.ok(detail.includes("running slot B"), detail);
  assert.ok(detail.includes("update slot A"), detail);
  assert.ok(detail.includes("boot partition: not found"), detail);
  const awaiting = U.restartPendingDetail(
    status({
      restartPending: true,
      restartReason: "awaiting-restart",
      booted: "A",
      active: "B",
      good: "A",
      attempts: 0,
      espDevice: "/dev/nvme0n1p1",
    }),
  );
  assert.ok(!awaiting.includes("already restarted"), awaiting);
  assert.ok(awaiting.includes("boot partition: /dev/nvme0n1p1"), awaiting);
});

check("plainFailure: plain language per reason class", () => {
  assert.ok(U.plainFailure("sha256 mismatch on initramfs").includes("fingerprint"));
  assert.ok(U.plainFailure("signature verification failed").includes("genuine"));
  assert.ok(U.plainFailure("no space left on ESP").includes("free space"));
  assert.ok(
    U.plainFailure(
      "no ESP found: the data disk is partitioned (/dev/nvme0n1p2) but no SEVYNESP boot partition could be found",
    ).includes("boot partition"),
  );
  assert.ok(U.plainFailure("cannot resolve host updates.example").includes("connection"));
  assert.ok(U.plainFailure("no-data-disk").includes("data disk"));
  assert.ok(U.plainFailure("something odd").includes("couldn't finish"));
  for (const r of ["sha256 mismatch", "download truncated", "boom"]) {
    assert.ok(U.plainFailure(r).includes("unchanged"), r);
  }
});

console.log(`\n${passed} update-ui checks passed`);
