import assert from "node:assert/strict";
import {
  parseFix,
  parsePeers,
  parseId,
  parseBattery,
  sourceLabel,
  placeLabel,
  ageLabel,
} from "../src/find-my-lib.ts";
let n = 0;
const check = (name, fn) => {
  fn();
  n++;
  console.log("ok - " + name);
};
check("IP fix parses with honest label", () => {
  const r = parseFix(
    '{"ok":true,"latitude":41.76,"longitude":-72.67,"accuracy":25000,"source":"ip","city":"Hartford","region":"Connecticut","country":"US","ts":100}',
  );
  assert.equal(r.fix.city, "Hartford");
  assert.equal(sourceLabel(r.fix), "Approximate (IP) · ±25000 m");
  assert.equal(placeLabel(r.fix), "Hartford, Connecticut, US");
});
check("refusal is named, no fake fix", () => {
  const r = parseFix('{"ok":false,"error":"Location Services is off"}');
  assert.equal(r.fix, null);
  assert.match(r.error, /off/);
});
check("garbage is an error", () => assert.equal(parseFix("nope").fix, null));
check("peers parse", () => {
  const p = parsePeers(
    "status: running\ntailnet: 100.1.2.3\nhostname: gf65\npeers: 1\npeer: 100.4.5.6 phone\n",
  );
  assert.equal(p.hostname, "gf65");
  assert.deepEqual(p.peers, [{ ip: "100.4.5.6", host: "phone" }]);
});
check("id parses without secrets", () =>
  assert.deepEqual(parseId("signed_in=1 handle=kevon verified=1"), {
    signedIn: true,
    handle: "kevon",
  }),
);
check("battery parses", () =>
  assert.equal(parseBattery("battery=87 battery.state=charging"), "87% · charging"),
);
check("age label", () => assert.equal(ageLabel(1000, 1000 * 1000 + 120000), "2 min ago"));
console.log(n + " checks passed");
