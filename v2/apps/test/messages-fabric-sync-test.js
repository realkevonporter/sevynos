// SevynOS v2 — Messages Fabric sync test.
//
// v2/apps/src/messages/ is self-contained (Metro's watchFolders are
// [SRC_DIR, TOOLCHAIN, VENDOR], so a Fabric app cannot import shared
// modules from elsewhere in the repo tree). It therefore carries
// local copies of the small shared modules it needs. This test pins
// each copy to its canonical file and fails loudly on drift —
// edit the canonical, then re-sync the copy, never the reverse.
//
// theme.ts is the one deliberate exception: its two tokens import
// lines point at ./tokens (the local copy) instead of
// ../../rn/renderer/tokens, and it carries a copy notice at the top.
// The test normalises those two lines plus the notice before
// comparing.
const fs = require("node:fs");
const path = require("node:path");

const apps = path.resolve(__dirname, "..", "src");
const repo = path.resolve(__dirname, "..", "..");

function read(p) {
  return fs.readFileSync(p, "utf8");
}

function assertEqual(actual, expected, what) {
  if (actual !== expected) {
    throw new Error(
      "messages-fabric sync: " +
        what +
        " drifted from its canonical " +
        "— edit the canonical file and re-sync the copy in " +
        "v2/apps/src/messages/ (see src/README.md).",
    );
  }
}

const msg = path.join(apps, "messages");

const byteIdentical = [
  ["cli.ts", path.join(apps, "cli.ts")],
  ["icons.ts", path.join(apps, "icons.ts")],
  ["tokens.js", path.join(repo, "rn", "renderer", "tokens.js")],
  ["tokens.d.ts", path.join(repo, "rn", "renderer", "tokens.d.ts")],
  ["sevyn-id-flow.ts", path.join(repo, "shell", "src", "sevyn-id-flow.ts")],
];

for (const [copyName, canonical] of byteIdentical) {
  assertEqual(read(path.join(msg, copyName)), read(canonical), copyName);
}

// theme.ts: identical except the two tokens import lines and the
// copy notice at the top (the leading // comment block that names
// this file as a copy, up to the first blank line).
function normaliseTheme(s) {
  const lines = s.split("\n");
  if (lines[0] && lines[0].startsWith("// FABRIC MESSAGES COPY")) {
    let i = 0;
    while (i < lines.length && lines[i].trim() !== "") i++;
    s = lines.slice(i + 1).join("\n");
  }
  return s.replace(/from "\.\.\/\.\.\/rn\/renderer\/tokens"/g, 'from "./tokens"');
}
assertEqual(
  normaliseTheme(read(path.join(msg, "theme.ts"))),
  normaliseTheme(read(path.join(apps, "theme.ts"))),
  "theme.ts",
);

console.log("messages-fabric sync: all copies match their canonicals");
