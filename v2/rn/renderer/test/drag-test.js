"use strict";
// Node test for the file-drag pure helpers (drag.ts): the
// server-drag text/uri-list body (Genesis drag-start) must
// mirror the host's fileUriForPath encoding exactly — one
// file:// URI per CRLF line, only unreserved + "/" unencoded.
//
// Run: node test/drag-test.js (from v2/rn/renderer, after the
// drag bundle is built — see package.json "test")

const assert = require("node:assert/strict");
global.Sevyn = require("./mock-sevyn");
const {
  uriListForPaths,
  entriesForDroppedPaths,
  FILE_DRAG_MIME,
} = require("../drag.test.cjs");

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

check("uri list: plain paths, CRLF + trailing CRLF", () => {
  assert.equal(
    uriListForPaths(["/data/a.txt", "/data/b.png"]),
    "file:///data/a.txt\r\nfile:///data/b.png\r\n",
  );
});

check("uri list: spaces, #, ? percent-encoded", () => {
  assert.equal(
    uriListForPaths(["/data/my file #1?.txt"]),
    "file:///data/my%20file%20%231%3F.txt\r\n",
  );
});

check("uri list: UTF-8 bytes percent-encoded", () => {
  assert.equal(uriListForPaths(["/data/café.txt"]), "file:///data/caf%C3%A9.txt\r\n");
});

check("uri list: unreserved set rides unencoded", () => {
  assert.equal(uriListForPaths(["/data/a-b_c.d~e"]), "file:///data/a-b_c.d~e\r\n");
});

check("uri list: empty is empty", () => {
  assert.equal(uriListForPaths([]), "");
});

check("mime + dropped entries round-trip shape", () => {
  assert.equal(FILE_DRAG_MIME, "text/uri-list");
  assert.deepEqual(entriesForDroppedPaths(["/data/a.txt"]), [
    { name: "a.txt", kind: "file", sourceDir: "/data" },
  ]);
});

console.log(`drag-test: ${passed} checks passed`);
