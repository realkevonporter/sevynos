// Unit tests for the Messages pure library
// (v2/apps/src/messages/messages-lib.ts): room ordering/filtering,
// thread row flattening (day separators, clusters, meta), honest
// decryption bodies, unread/composer/scroll arithmetic.
// Run with node 24 from v2/apps:
//   node test/messages-lib-test.mjs

import assert from "node:assert/strict";
import {
  EMOJI_CATEGORIES,
  VOICE_MAX_MS,
  attachmentKind,
  attachmentKindFallbackApp,
  avatarColorFor,
  buildThreadRows,
  canSend,
  composerHeight,
  composerLines,
  dayLabel,
  decryptionBody,
  filterRooms,
  formatBytes,
  formatDuration,
  formatMessageTime,
  isAttachment,
  isNearBottom,
  isVoice,
  joinPath,
  messageDurationMs,
  parentPath,
  parseFilesList,
  pinDecision,
  shortSender,
  sortRooms,
  totalUnread,
  unreadLabel,
  waveformBars,
} from "../src/messages/messages-lib.ts";
import { appForPath } from "../src/messages/file-associations.ts";

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

const now = new Date(2026, 11, 22, 15, 0, 0); // Dec 22 2026 15:00 local
const today = (h, m) => new Date(2026, 11, 22, h, m, 0).getTime();
const yesterday = (h, m) => new Date(2026, 11, 21, h, m, 0).getTime();

function room(roomId, name, ts, extra = {}) {
  return {
    roomId,
    name,
    encrypted: true,
    members: ["@me:sevynid.com", "@them:sevynid.com"],
    lastMessage:
      ts === null ? null : { sender: "@them:sevynid.com", body: "hi " + name, ts },
    ...extra,
  };
}

function msg(eventId, sender, ts, extra = {}) {
  return {
    eventId,
    sender,
    type: "m.room.message",
    encrypted: true,
    decrypted: true,
    body: "body " + eventId,
    ts,
    ...extra,
  };
}

check("formatMessageTime: today HH:MM, older M/D HH:MM, invalid empty", () => {
  assert.equal(formatMessageTime(today(9, 5), now), "09:05");
  assert.equal(formatMessageTime(yesterday(23, 59), now), "12/21 23:59");
  assert.equal(formatMessageTime(Number.NaN, now), "");
});

check("dayLabel: Today / Yesterday / M/D", () => {
  assert.equal(dayLabel(today(0, 1), now), "Today");
  assert.equal(dayLabel(yesterday(23, 59), now), "Yesterday");
  assert.equal(dayLabel(new Date(2026, 10, 3, 12, 0).getTime(), now), "11/3");
});

check("shortSender strips the homeserver, keeps bare ids", () => {
  assert.equal(shortSender("@bob:sevynid.com"), "bob");
  assert.equal(shortSender("@bob"), "bob");
  assert.equal(shortSender("bob"), "bob");
});

check("avatarColorFor is deterministic per room", () => {
  assert.equal(avatarColorFor("!abc:sevynid.com"), avatarColorFor("!abc:sevynid.com"));
  assert.ok(avatarColorFor("!xyz:sevynid.com").startsWith("#"));
});

check("decryptionBody: honest states, never perpetual decrypting on failure", () => {
  assert.equal(decryptionBody(msg("1", "@a:x", today(1, 0))), "body 1");
  assert.equal(
    decryptionBody(msg("2", "@a:x", today(1, 0), { body: null, isBeingDecrypted: true })),
    "Encrypted — still decrypting…",
  );
  assert.equal(
    decryptionBody(
      msg("3", "@a:x", today(1, 0), {
        body: null,
        isBeingDecrypted: false,
        decryptionFailureReason: "missing_keys",
      }),
    ),
    "Couldn't decrypt — key unavailable",
  );
  // Old daemon (fields absent): fall back to the old string.
  assert.equal(
    decryptionBody(msg("4", "@a:x", today(1, 0), { body: null })),
    "Encrypted — still decrypting…",
  );
  // Decrypted event with no text: empty, no invented claim.
  assert.equal(
    decryptionBody(
      msg("5", "@a:x", today(1, 0), { body: null, isBeingDecrypted: false }),
    ),
    "",
  );
  assert.equal(
    decryptionBody(msg("6", "@a:x", today(1, 0), { body: null, encrypted: false })),
    "",
  );
});

check(
  "sortRooms: newest first, no-message rooms sink, name tiebreak, no mutation",
  () => {
    const rooms = [
      room("a", "Alpha", today(9, 0)),
      room("b", "Beta", today(12, 0)),
      room("c", "Gamma", null),
    ];
    const sorted = sortRooms(rooms);
    assert.deepEqual(
      sorted.map((r) => r.roomId),
      ["b", "a", "c"],
    );
    assert.deepEqual(
      rooms.map((r) => r.roomId),
      ["a", "b", "c"],
    );
    const tied = sortRooms([
      room("z", "Zed", today(9, 0)),
      room("y", "Yara", today(9, 0)),
    ]);
    assert.deepEqual(
      tied.map((r) => r.roomId),
      ["y", "z"],
    );
  },
);

check("filterRooms: name + preview match, sorted, blank query = all", () => {
  const rooms = [room("a", "Alpha", today(9, 0)), room("b", "Beta", today(12, 0))];
  assert.deepEqual(
    filterRooms(rooms, "  ").map((r) => r.roomId),
    ["b", "a"],
  );
  assert.deepEqual(
    filterRooms(rooms, "ALPH").map((r) => r.roomId),
    ["a"],
  );
  assert.deepEqual(
    filterRooms(rooms, "hi beta").map((r) => r.roomId),
    ["b"],
  );
  assert.deepEqual(filterRooms(rooms, "nope"), []);
});

check("unread: total only counts reported counts; label caps at 99+", () => {
  const rooms = [
    room("a", "Alpha", today(9, 0), { unreadCount: 3 }),
    room("b", "Beta", today(9, 0)),
    room("c", "Gamma", today(9, 0), { unreadCount: 0 }),
  ];
  assert.equal(totalUnread(rooms), 3);
  assert.equal(unreadLabel(0), "");
  assert.equal(unreadLabel(7), "7");
  assert.equal(unreadLabel(150), "99+");
});

check("buildThreadRows: day separators, sender labels, clusters, meta once", () => {
  const me = "@me:sevynid.com";
  const rows = buildThreadRows(
    [
      msg("1", "@them:sevynid.com", yesterday(22, 0)),
      msg("2", "@them:sevynid.com", yesterday(22, 2)),
      msg("3", me, today(9, 0)),
      msg("4", me, today(9, 1)),
      msg("5", "@them:sevynid.com", today(9, 30)),
    ],
    me,
    now,
  );
  assert.deepEqual(
    rows.map((r) => r.kind),
    ["day", "sender", "bubble", "bubble", "day", "bubble", "bubble", "sender", "bubble"],
  );
  assert.equal(rows[0].label, "Yesterday");
  assert.equal(rows[1].label, "them");
  assert.equal(rows[4].label, "Today");
  // Cluster of theirs: meta only on the last bubble.
  assert.equal(rows[2].firstInCluster, true);
  assert.equal(rows[2].lastInCluster, false);
  assert.equal(rows[2].meta, "");
  assert.equal(rows[3].lastInCluster, true);
  assert.ok(rows[3].meta.includes("22:02"));
  assert.ok(rows[3].meta.includes("Encrypted"));
  assert.ok(!rows[3].meta.includes("Sent"));
  // Own cluster: "Sent", never "Read"; no sender label row.
  assert.equal(rows[5].mine, true);
  assert.equal(rows[6].meta, "09:01 · Sent · Encrypted");
});

check("buildThreadRows: long pause breaks the cluster; empty thread = no rows", () => {
  const rows = buildThreadRows(
    [msg("1", "@them:x", today(9, 0)), msg("2", "@them:x", today(9, 11))],
    "@me:x",
    now,
  );
  assert.deepEqual(
    rows.map((r) => r.kind),
    ["day", "sender", "bubble", "sender", "bubble"],
  );
  assert.deepEqual(buildThreadRows([], "@me:x", now), []);
  // Unknown own id: nothing is "mine", nothing claims Sent.
  const anon = buildThreadRows([msg("1", "@them:x", today(9, 0))], null, now);
  assert.equal(anon[2].mine, false);
  assert.ok(!anon[2].meta.includes("Sent"));
});

check("isNearBottom: threshold + degenerate metrics pin", () => {
  assert.equal(isNearBottom(900, 1000, 100), true);
  assert.equal(isNearBottom(700, 1000, 100), false);
  assert.equal(isNearBottom(0, 0, 0), true);
  assert.equal(isNearBottom(0, 500, 600), true); // content shorter than viewport
});

check("composer: lines/height cap, canSend trims", () => {
  assert.equal(composerLines("hello"), 1);
  assert.equal(composerLines("a\nb\nc"), 3);
  assert.equal(composerLines("1\n2\n3\n4\n5\n6\n7"), 5);
  assert.equal(composerHeight("hello"), 36);
  assert.equal(composerHeight("a\nb"), 56);
  assert.equal(canSend(" hi "), true);
  assert.equal(canSend("   \n "), false);
  assert.equal(canSend(""), false);
});

check("pinDecision: open always pins; growth/size/layout only while pinned", () => {
  assert.deepEqual(pinDecision(false, "open"), { pinned: true, scrollToEnd: true });
  assert.deepEqual(pinDecision(true, "open"), { pinned: true, scrollToEnd: true });
  for (const trigger of ["growth", "contentSize", "layout"]) {
    assert.deepEqual(pinDecision(true, trigger), { pinned: true, scrollToEnd: true });
    assert.deepEqual(pinDecision(false, trigger), {
      pinned: false,
      scrollToEnd: false,
    });
  }
});

check("pinDecision: scroll unpins on scroll-up, re-pins at bottom, never scrolls", () => {
  assert.deepEqual(pinDecision(true, "scroll", false, true), {
    pinned: false,
    scrollToEnd: false,
  });
  // Programmatic pin landing short / content growing under a
  // pinned viewport: not near bottom, offset did not move up —
  // must NOT unpin (the 1.3.0 pin race).
  assert.deepEqual(pinDecision(true, "scroll", false, false), {
    pinned: true,
    scrollToEnd: false,
  });
  assert.deepEqual(pinDecision(false, "scroll", false, false), {
    pinned: false,
    scrollToEnd: false,
  });
  assert.deepEqual(pinDecision(false, "scroll", true), {
    pinned: true,
    scrollToEnd: false,
  });
  assert.deepEqual(pinDecision(true, "scroll", true), {
    pinned: true,
    scrollToEnd: false,
  });
  assert.deepEqual(pinDecision(false, "scroll"), {
    pinned: false,
    scrollToEnd: false,
  });
});

check("attachmentKind/isAttachment/isVoice: msgtypes, voice flag, text/null", () => {
  const at = (extra) => msg("a", "@them:x", today(9, 0), extra);
  assert.equal(attachmentKind(at({ msgtype: "m.image" })), "image");
  assert.equal(attachmentKind(at({ msgtype: "m.video" })), "video");
  assert.equal(attachmentKind(at({ msgtype: "m.file" })), "file");
  assert.equal(attachmentKind(at({ msgtype: "m.audio" })), "audio");
  assert.equal(attachmentKind(at({ msgtype: "m.audio", voice: true })), "voice");
  assert.equal(attachmentKind(at({ msgtype: "m.text" })), null);
  assert.equal(attachmentKind(at({})), null); // pre-1.3.0 daemon
  assert.equal(attachmentKind(at({ msgtype: null })), null);
  assert.equal(isAttachment(at({ msgtype: "m.image" })), true);
  assert.equal(isAttachment(at({ msgtype: "m.text" })), false);
  assert.equal(isVoice(at({ msgtype: "m.audio", voice: true })), true);
  assert.equal(isVoice(at({ msgtype: "m.audio" })), false);
  assert.equal(isVoice(at({ msgtype: "m.text", voice: true })), false);
});

check(
  "attachment open: association by extension, kind fallback, unmapped file null",
  () => {
    // The composition Messages.tsx uses: extension first (the
    // Files resolution, case-insensitive), then the kind fallback.
    const openApp = (kind, path) => appForPath(path) ?? attachmentKindFallbackApp(kind);
    assert.equal(openApp("video", "/cache/clip.MP4"), "video");
    assert.equal(openApp("image", "/cache/photo.jpg"), "photos");
    assert.equal(openApp("image", "/cache/anim.gif"), "browser");
    assert.equal(openApp("file", "/cache/report.pdf"), "browser");
    assert.equal(openApp("file", "/cache/notes.txt"), "notes");
    assert.equal(openApp("file", "/cache/song.flac"), "music");
    // Extensionless / .bin cache file: the kind decides.
    assert.equal(openApp("video", "/cache/blob.bin"), "video");
    assert.equal(openApp("video", "/cache/blob"), "video");
    assert.equal(openApp("image", "/cache/blob.bin"), "photos");
    assert.equal(openApp("audio", "/cache/blob.bin"), "music");
    assert.equal(openApp("voice", "/cache/blob"), "music");
    // A plain file with no mapped type: no app, never a guess.
    assert.equal(openApp("file", "/cache/archive.zip"), null);
    assert.equal(openApp("file", "/cache/blob.bin"), null);
    assert.equal(openApp(null, "/cache/blob.bin"), null);
  },
);

check("messageDurationMs: durationMs first, info.duration fallback, else null", () => {
  const at = (extra) => msg("a", "@them:x", today(9, 0), extra);
  assert.equal(messageDurationMs(at({ durationMs: 4200 })), 4200);
  assert.equal(messageDurationMs(at({ info: { duration: 3000 } })), 3000);
  assert.equal(
    messageDurationMs(at({ durationMs: 4200, info: { duration: 3000 } })),
    4200,
  );
  assert.equal(messageDurationMs(at({ durationMs: null, info: null })), null);
  assert.equal(messageDurationMs(at({})), null);
});

check("formatBytes: B/KB/MB, trimmed decimals, unknown is empty", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1024), "1 KB");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(5 * 1024 * 1024), "5 MB");
  assert.equal(formatBytes(2.25 * 1024 * 1024 * 1024), "2.3 GB");
  assert.equal(formatBytes(null), "");
  assert.equal(formatBytes(undefined), "");
  assert.equal(formatBytes(-1), "");
  assert.equal(formatBytes(Number.NaN), "");
});

check("formatDuration: m:ss, hours, rounding, invalid is 0:00", () => {
  assert.equal(formatDuration(0), "0:00");
  assert.equal(formatDuration(4200), "0:04");
  assert.equal(formatDuration(65000), "1:05");
  assert.equal(formatDuration(VOICE_MAX_MS), "5:00");
  assert.equal(formatDuration(3661000), "1:01:01");
  assert.equal(formatDuration(null), "0:00");
  assert.equal(formatDuration(-5), "0:00");
});

check("waveformBars: deterministic per event, bounded heights", () => {
  const a = waveformBars("$event1:x");
  assert.deepEqual(a, waveformBars("$event1:x"));
  assert.equal(a.length, 24);
  assert.ok(a.every((h) => h >= 4 && h <= 20));
  assert.notDeepEqual(a, waveformBars("$event2:x"));
  assert.equal(waveformBars("$e:x", 8).length, 8);
});

check("parseFilesList: types, dotfiles/malformed skipped, dirs first sorted", () => {
  const out = [
    "f zebra.txt",
    "d Pictures",
    "f apple pie.png",
    "d Documents",
    "l link-to-thing",
    "f .hidden",
    "garbage line",
    "x unknown-type",
    "",
  ].join("\n");
  assert.deepEqual(parseFilesList(out), [
    { type: "d", name: "Documents" },
    { type: "d", name: "Pictures" },
    { type: "f", name: "apple pie.png" },
    { type: "l", name: "link-to-thing" },
    { type: "f", name: "zebra.txt" },
  ]);
  assert.deepEqual(parseFilesList(""), []);
});

check("joinPath/parentPath: root and trailing-slash edges", () => {
  assert.equal(joinPath("/data", "Pictures"), "/data/Pictures");
  assert.equal(joinPath("/data/", "Pictures"), "/data/Pictures");
  assert.equal(joinPath("/", "data"), "/data");
  assert.equal(parentPath("/data/Pictures"), "/data");
  assert.equal(parentPath("/data"), "/");
  assert.equal(parentPath("/"), "/");
  assert.equal(parentPath("/data/Pictures/"), "/data");
});

check("EMOJI_CATEGORIES: named, non-empty, unique, ~120 total", () => {
  const names = EMOJI_CATEGORIES.map((c) => c.name);
  assert.deepEqual(names, [
    "Smileys",
    "Gestures",
    "Hearts",
    "Animals",
    "Food",
    "Objects",
  ]);
  const all = EMOJI_CATEGORIES.flatMap((c) => c.emojis);
  for (const cat of EMOJI_CATEGORIES) assert.ok(cat.emojis.length >= 10, cat.name);
  assert.equal(new Set(all).size, all.length);
  assert.ok(all.length >= 110 && all.length <= 150, "total " + all.length);
});

console.log("messages-lib: " + passed + " checks passed");
