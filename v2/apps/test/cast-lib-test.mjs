// Unit tests for the Music cast picker library
// (v2/apps/src/music/cast-lib.ts): CLI command building, castd
// reply parsing, and the per-target capability notes. The daemon
// side is proven in v2/cast/test-cast.mjs; this is the UI half.
//
// Run with node 24 from v2/apps: node test/cast-lib-test.mjs

import assert from "node:assert/strict";
import {
  capabilityNote,
  castListCommand,
  castMuteCommand,
  castPairCommand,
  castPauseCommand,
  castPlayCommand,
  castSeekCommand,
  castVolumeCommand,
  isCastable,
  isPinRequiredError,
  kindLabel,
  needsPinPairing,
  normalizePin,
  parseCastReply,
  toggleGroupSelection,
} from "../src/music/cast-lib.ts";

let passed = 0;
function ok(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

const homepod = {
  id: "airplay:kitchen@192.168.1.40",
  name: "Kitchen",
  kind: "airplay",
  host: "192.168.1.40",
  port: 7000,
  protocols: ["airplay", "raop"],
  txt: { model: "AudioAccessory5,1", features: "0x445F8A00,0x1C340" },
};
const tv = {
  id: "dlna:living-room-tv@192.168.1.50",
  name: "Living Room TV",
  kind: "dlna",
  host: "192.168.1.50",
  port: 8080,
  protocols: ["dlna"],
  txt: {},
};

ok("commands match the sevyn cast contract", () => {
  assert.equal(castListCommand(), "sevyn cast list");
  assert.equal(
    castPlayCommand(tv.id, "/data/My Song.mp3"),
    'sevyn cast play "dlna:living-room-tv@192.168.1.50" "/data/My Song.mp3"',
  );
  assert.equal(
    castPlayCommand(tv.id, "https://music.example/stream/jazz"),
    'sevyn cast play "dlna:living-room-tv@192.168.1.50" ' +
      '"https://music.example/stream/jazz"',
  );
  assert.equal(
    castPlayCommand(tv.id, null),
    'sevyn cast play "dlna:living-room-tv@192.168.1.50"',
  );
  assert.equal(castVolumeCommand(150), "sevyn cast volume 100");
  assert.equal(castVolumeCommand(-5), "sevyn cast volume 0");
  assert.equal(
    castPlayCommand([tv.id, homepod.id], null),
    'sevyn cast play "dlna:living-room-tv@192.168.1.50,airplay:kitchen@192.168.1.40"',
  );
  assert.equal(
    castVolumeCommand(25, tv.id),
    'sevyn cast volume "dlna:living-room-tv@192.168.1.50" 25',
  );
  assert.equal(
    castPauseCommand(tv.id),
    'sevyn cast pause "dlna:living-room-tv@192.168.1.50"',
  );
  assert.equal(castMuteCommand(true), "sevyn cast mute on");
  assert.equal(castSeekCommand(42.6), "sevyn cast seek 43");
  assert.deepEqual(toggleGroupSelection([tv.id], homepod.id), [tv.id, homepod.id]);
  assert.deepEqual(toggleGroupSelection([tv.id, homepod.id], tv.id), [homepod.id]);
});

ok("list reply parses targets", () => {
  const reply = parseCastReply(JSON.stringify({ ok: true, targets: [homepod, tv] }));
  assert.equal(reply.ok, true);
  assert.equal(reply.targets.length, 2);
  assert.equal(reply.targets[0].name, "Kitchen");
});

ok("status reply parses casting state", () => {
  const reply = parseCastReply(
    '{"ok":true,"casting":{"targetId":"x","name":"TV","kind":"dlna",' +
      '"source":"/data/a.mp3"},"targetCount":2}',
  );
  assert.equal(reply.ok, true);
  assert.equal(reply.casting.name, "TV");
  const idle = parseCastReply('{"ok":true,"casting":null,"targetCount":0}');
  assert.equal(idle.casting, null);
});

ok("daemon errors surface verbatim with their code", () => {
  const reply = parseCastReply(
    '{"ok":false,"error":"Kitchen needs AirPlay 2 pairing",' + '"code":"pairing"}',
  );
  assert.equal(reply.ok, false);
  assert.equal(reply.code, "pairing");
  assert.ok(reply.error.includes("AirPlay 2"));
});

ok("down daemon / garbage becomes an honest error, never a throw", () => {
  assert.equal(parseCastReply("").ok, false);
  assert.equal(parseCastReply("").code, "unreachable");
  assert.equal(parseCastReply("segfault").code, "protocol");
  // CLI stderr for a down daemon is unreachable, not protocol.
  const down = parseCastReply("error: cannot reach the cast daemon");
  assert.equal(down.code, "unreachable");
  assert.ok(!down.error.includes("unreadable"));
  assert.equal(parseCastReply('{"nope":1}').ok, false);
});

ok("capability notes: HomePod castable, FairPlay-only refused", () => {
  assert.ok(capabilityNote(homepod).includes("AirPlay 2"));
  assert.equal(isCastable(homepod), true);
  assert.equal(isCastable(tv), true);
  assert.equal(
    isCastable({ ...tv, kind: "chromecast", protocols: ["chromecast"] }),
    true,
  );
  const appleTv = {
    ...homepod,
    name: "Apple TV",
    txt: { model: "AppleTV6,2" },
  };
  assert.equal(isCastable(appleTv), true);
  assert.equal(capabilityNote(appleTv), "AirPlay");
  const raopOnly = {
    ...homepod,
    protocols: ["raop"],
    txt: { et: "1" },
  };
  assert.ok(capabilityNote(raopOnly).includes("legacy RAOP"));
  assert.equal(isCastable(raopOnly), true);
  const fairplayOnly = { ...homepod, protocols: ["raop"], txt: { et: "3,5" } };
  assert.equal(isCastable(fairplayOnly), false);
  assert.ok(capabilityNote(fairplayOnly).includes("FairPlay"));
  assert.equal(kindLabel("dlna"), "DLNA");
});

ok("PIN pairing: command, pinRequired reply, helpers", () => {
  assert.equal(
    castPairCommand("airplay:tv@192.168.1.60"),
    'sevyn cast pair "airplay:tv@192.168.1.60"',
  );
  assert.equal(
    castPairCommand("airplay:tv@192.168.1.60", "1234"),
    'sevyn cast pair "airplay:tv@192.168.1.60" "1234"',
  );
  const pinReply = parseCastReply(
    '{"ok":true,"pinRequired":true,"paired":null,"name":"Living Room TV","stored":false}',
  );
  assert.equal(pinReply.ok, true);
  assert.equal(pinReply.pinRequired, true);
  const paired = parseCastReply(
    '{"ok":true,"pinRequired":false,"paired":"airplay:tv@192.168.1.60","name":"Living Room TV","stored":true}',
  );
  assert.equal(paired.stored, true);
  // HomeKit pairing bit 46 set, transient bit 48 clear.
  const pinTv = {
    ...homepod,
    name: "Living Room TV",
    txt: { model: "AppleTV6,2", features: "0x0,0x4000" },
  };
  assert.equal(needsPinPairing(pinTv), true);
  assert.equal(needsPinPairing(homepod), false);
  assert.equal(needsPinPairing(tv), false);
  assert.equal(normalizePin("1234"), "1234");
  assert.equal(normalizePin("123-45-678"), "12345678");
  assert.equal(normalizePin("12"), null);
  assert.equal(normalizePin("abcd"), null);
  assert.equal(isPinRequiredError("pin-required", "x"), true);
  assert.equal(isPinRequiredError("pairing", "TV needs PIN pairing"), true);
  assert.equal(isPinRequiredError("pairing", "wrong PIN"), false);
});

console.log(passed + "/7 cast-lib tests passed");
