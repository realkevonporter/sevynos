// Unit tests for the Messages pure library
// (v2/apps/src/messages/messages-lib.ts): room ordering/filtering,
// thread row flattening (day separators, clusters, meta), honest
// decryption bodies, unread/composer/scroll arithmetic.
// Run with node 24 from v2/apps:
//   node test/messages-lib-test.mjs

import assert from "node:assert/strict";
import {
  avatarColorFor,
  buildThreadRows,
  canSend,
  composerHeight,
  composerLines,
  dayLabel,
  decryptionBody,
  filterRooms,
  formatMessageTime,
  isNearBottom,
  shortSender,
  sortRooms,
  totalUnread,
  unreadLabel,
} from "../src/messages/messages-lib.ts";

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

console.log("messages-lib: " + passed + " checks passed");
