// SevynOS v2 — Fabric apps sync test (Messages + Music + Maps +
// Settings).
//
// v2/apps/src/messages/, v2/apps/src/music/, v2/apps/src/maps/,
// and v2/apps/src/settings/ are self-contained
// (Metro's watchFolders are [SRC_DIR, TOOLCHAIN, VENDOR], so a
// Fabric app cannot import shared modules from elsewhere in the
// repo tree). They therefore carry local copies of the small shared
// modules they need. This test pins each copy to its canonical file
// and fails loudly on drift — edit the canonical, then re-sync the
// copy, never the reverse.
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
      "fabric sync: " +
        what +
        " drifted from its canonical " +
        "— edit the canonical file and re-sync the copy (see the " +
        "app dir's README.md).",
    );
  }
}

const msg = path.join(apps, "messages");
const music = path.join(apps, "music");
const maps = path.join(apps, "maps");
const settings = path.join(apps, "settings");
const radio = path.join(apps, "radio");
const browser = path.join(apps, "browser");

const byteIdentical = [
  [msg, "cli.ts", path.join(apps, "cli.ts")],
  // Attachment open (1.3.2): the file-associations table, so a
  // bubble tap resolves the same app Files would.
  [msg, "file-associations.ts", path.join(apps, "file-associations.ts")],
  [msg, "icons.ts", path.join(apps, "icons.ts")],
  [msg, "tokens.js", path.join(repo, "rn", "renderer", "tokens.js")],
  [msg, "tokens.d.ts", path.join(repo, "rn", "renderer", "tokens.d.ts")],
  [msg, "sevyn-id-flow.ts", path.join(repo, "shell", "src", "sevyn-id-flow.ts")],
  // Music (Fabric rebuild, 2026-12-11): same pattern, plus the
  // open-file helper and the audiod adapter it plays through.
  [music, "cli.ts", path.join(apps, "cli.ts")],
  [music, "icons.ts", path.join(apps, "icons.ts")],
  [music, "open-file.ts", path.join(apps, "open-file.ts")],
  [music, "sevyn-audio.js", path.join(repo, "rn", "renderer", "sevyn-audio.js")],
  [music, "sevyn-audio.d.ts", path.join(repo, "rn", "renderer", "sevyn-audio.d.ts")],
  [music, "tokens.js", path.join(repo, "rn", "renderer", "tokens.js")],
  [music, "tokens.d.ts", path.join(repo, "rn", "renderer", "tokens.d.ts")],
  // Maps (Fabric rebuild S6, 2026-12-11): same pattern.
  [maps, "cli.ts", path.join(apps, "cli.ts")],
  [maps, "icons.ts", path.join(apps, "icons.ts")],
  [maps, "tokens.js", path.join(repo, "rn", "renderer", "tokens.js")],
  [maps, "tokens.d.ts", path.join(repo, "rn", "renderer", "tokens.d.ts")],
  // Settings (Fabric rebuild S1, 2026-12-11): same pattern, plus
  // the audiod adapter its Sound pane drives.
  [settings, "cli.ts", path.join(apps, "cli.ts")],
  [settings, "icons.ts", path.join(apps, "icons.ts")],
  [settings, "sevyn-audio.js", path.join(repo, "rn", "renderer", "sevyn-audio.js")],
  [settings, "sevyn-audio.d.ts", path.join(repo, "rn", "renderer", "sevyn-audio.d.ts")],
  [settings, "tokens.js", path.join(repo, "rn", "renderer", "tokens.js")],
  [settings, "tokens.d.ts", path.join(repo, "rn", "renderer", "tokens.d.ts")],
  // Software Update pane logic (2026-12-11): canonical in
  // v2/apps/src/update-ui.ts (the reconciler pane imports it).
  [settings, "update-ui.ts", path.join(apps, "update-ui.ts")],
  // Sevyn Radio (Fabric, 2026-12-11): same pattern, plus the
  // audiod adapter its mixer/player drive.
  [radio, "cli.ts", path.join(apps, "cli.ts")],
  [radio, "icons.ts", path.join(apps, "icons.ts")],
  [radio, "sevyn-audio.js", path.join(repo, "rn", "renderer", "sevyn-audio.js")],
  [radio, "sevyn-audio.d.ts", path.join(repo, "rn", "renderer", "sevyn-audio.d.ts")],
  [radio, "tokens.js", path.join(repo, "rn", "renderer", "tokens.js")],
  [radio, "tokens.d.ts", path.join(repo, "rn", "renderer", "tokens.d.ts")],
  // Expo vector icons (2026-12-22): the shared VectorIcon wrapper
  // + ambient types, canonical in v2/apps/src (shell carries the
  // same file; edit canonical, re-sync every copy).
  [msg, "vector-icon.tsx", path.join(apps, "vector-icon.tsx")],
  [msg, "vector-icons.d.ts", path.join(apps, "vector-icons.d.ts")],
  [music, "vector-icon.tsx", path.join(apps, "vector-icon.tsx")],
  [music, "vector-icons.d.ts", path.join(apps, "vector-icons.d.ts")],
  [maps, "vector-icon.tsx", path.join(apps, "vector-icon.tsx")],
  [maps, "vector-icons.d.ts", path.join(apps, "vector-icons.d.ts")],
  [settings, "vector-icon.tsx", path.join(apps, "vector-icon.tsx")],
  [settings, "vector-icons.d.ts", path.join(apps, "vector-icons.d.ts")],
  [radio, "vector-icon.tsx", path.join(apps, "vector-icon.tsx")],
  [radio, "vector-icons.d.ts", path.join(apps, "vector-icons.d.ts")],
  [browser, "vector-icon.tsx", path.join(apps, "vector-icon.tsx")],
  [browser, "vector-icons.d.ts", path.join(apps, "vector-icons.d.ts")],
];

for (const [dir, copyName, canonical] of byteIdentical) {
  assertEqual(
    read(path.join(dir, copyName)),
    read(canonical),
    path.basename(dir) + "/" + copyName,
  );
}

// theme.ts: identical except the two tokens import lines and the
// copy notice at the top (the leading // comment block that names
// this file as a copy, up to the first blank line).
function normaliseTheme(s) {
  const lines = s.split("\n");
  if (lines[0] && lines[0].startsWith("// FABRIC ")) {
    let i = 0;
    while (i < lines.length && lines[i].trim() !== "") i++;
    s = lines.slice(i + 1).join("\n");
  }
  return s.replace(/from "\.\.\/\.\.\/rn\/renderer\/tokens"/g, 'from "./tokens"');
}
assertEqual(
  normaliseTheme(read(path.join(msg, "theme.ts"))),
  normaliseTheme(read(path.join(apps, "theme.ts"))),
  "messages/theme.ts",
);
assertEqual(
  normaliseTheme(read(path.join(music, "theme.ts"))),
  normaliseTheme(read(path.join(apps, "theme.ts"))),
  "music/theme.ts",
);
assertEqual(
  normaliseTheme(read(path.join(maps, "theme.ts"))),
  normaliseTheme(read(path.join(apps, "theme.ts"))),
  "maps/theme.ts",
);
assertEqual(
  normaliseTheme(read(path.join(settings, "theme.ts"))),
  normaliseTheme(read(path.join(apps, "theme.ts"))),
  "settings/theme.ts",
);

assertEqual(
  normaliseTheme(read(path.join(radio, "theme.ts"))),
  normaliseTheme(read(path.join(apps, "theme.ts"))),
  "radio/theme.ts",
);

console.log("fabric sync: all copies match their canonicals");
