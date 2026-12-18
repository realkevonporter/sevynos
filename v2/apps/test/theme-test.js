"use strict";
// Unit tests for the P2 facelift foundation theme module
// (v2/apps/src/theme.ts) and the app-icon registry
// (v2/apps/src/icons.ts).
//
// The modules are bundled with esbuild (zero new deps) into a temp
// CommonJS file and driven with node:assert — the same pattern as
// test/files-units-test.js. The mode/accent reads go through the
// stubbed Sevyn.exec below (the real read is `sevyn settings get
// mode` / `sevyn settings get accent`); the pure helpers are
// checked against the manifest values in layout-manifest/
// tokens.json. The icon-file checks pin the staged PNGs: every
// registry id must have its base icon plus all four variants on
// disk (the image build fails the same way — this is the cheap,
// early copy of that check).
//
// Run: node test/theme-test.js   (from v2/apps, after install)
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-theme-test-"));
const entry = path.join(tmpDir, "entry.mjs");
const bundle = path.join(tmpDir, "bundle.cjs");
fs.writeFileSync(
  entry,
  "export * as theme from " +
    JSON.stringify(path.join(__dirname, "..", "src", "theme.ts")) +
    ";\n" +
    "export * as iconPaths from " +
    JSON.stringify(path.join(__dirname, "..", "src", "icons.ts")) +
    ";\n",
);

esbuild.buildSync({
  entryPoints: [entry],
  bundle: true,
  format: "cjs",
  platform: "node",
  outfile: bundle,
  logLevel: "silent",
});
const { theme, iconPaths } = require(bundle);

// The mode read goes through Sevyn.exec — stub it per check.
function execReturning(reply) {
  global.Sevyn = { exec: () => reply };
}

check("normalizeThemeMode repairs unknown values to dark", () => {
  assert.equal(theme.normalizeThemeMode("light"), "light");
  assert.equal(theme.normalizeThemeMode("dark"), "dark");
  assert.equal(theme.normalizeThemeMode(null), "dark");
  assert.equal(theme.normalizeThemeMode(undefined), "dark");
  assert.equal(theme.normalizeThemeMode("bogus"), "dark");
  assert.equal(theme.DEFAULT_THEME_MODE, "dark");
});

check("readThemeMode reads the mode setting, dark on failure", () => {
  execReturning("0\nmode=light\n");
  assert.equal(theme.readThemeMode(), "light");
  execReturning("0\nmode=dark\n");
  assert.equal(theme.readThemeMode(), "dark");
  execReturning("0\nmode=bogus\n");
  assert.equal(theme.readThemeMode(), "dark");
  execReturning("1\nmode=light\n");
  assert.equal(theme.readThemeMode(), "dark");
  execReturning("ERR refused");
  assert.equal(theme.readThemeMode(), "dark");
});

check("resolveAccent returns hex fills, never the accent name", () => {
  const light = theme.resolveAccent("violet", "light");
  assert.equal(light.fill, "#5B5BD6");
  assert.equal(light.onFill, "#FFFFFF");
  assert.equal(light.text, "#5B5BD6");
  const dark = theme.resolveAccent("violet", "dark");
  assert.equal(dark.fill, "#8B8BFF");
  assert.equal(dark.onFill, "#14141A");
  assert.equal(dark.text, "#8B8BFF");
  assert.equal(theme.resolveAccent("coral", "dark").fill, "#FF8563");
  assert.equal(theme.resolveAccent("bogus", "light").name, "violet");
  assert.equal(theme.resolveAccent(null, "light").name, "violet");
  assert.equal(theme.accentFill("teal", "light"), "#0EA5A5");
  for (const name of ["neutral", "violet", "coral", "teal", "rose", "sky"]) {
    for (const mode of ["light", "dark"]) {
      assert.match(theme.accentFill(name, mode), /^#[0-9A-Fa-f]{6}$/);
    }
  }
});

check("selectionTint appends the surface alpha as hex", () => {
  assert.equal(theme.selectionTint("violet", "light", 0.12), "#5B5BD61F");
  assert.equal(theme.selectionTint("violet", "dark", 0.2), "#8B8BFF33");
  assert.equal(theme.selectionTint("violet", "light", 2), "#5B5BD6FF");
  assert.equal(theme.selectionTint("violet", "light", -1), "#5B5BD600");
});

check("typeStyleFor turns token styles into RN styles", () => {
  const body = theme.typeStyleFor(theme.tokens.type.body);
  assert.equal(body.fontSize, 13);
  assert.equal(body.lineHeight, 16);
  assert.equal(body.letterSpacing, -0.08);
  assert.equal(body.fontWeight, "normal");
  const title1 = theme.typeStyle("title1");
  assert.equal(title1.fontSize, 22);
  assert.equal(title1.lineHeight, 26);
  assert.equal(title1.fontWeight, "normal");
  assert.equal(theme.typeStyle("dialogTitle").fontWeight, "bold");
  assert.equal(theme.typeStyle("windowTitle").fontWeight, "semibold");
  assert.equal(theme.typeStyle("headline").fontWeight, "bold");
});

check("stateStyle covers every manifest state", () => {
  assert.deepEqual(theme.stateStyle("dark", "hover"), {
    backgroundColor: "#374151",
  });
  assert.deepEqual(theme.stateStyle("dark", "pressed"), {
    backgroundColor: "#374151",
  });
  assert.deepEqual(theme.stateStyle("light", "disabled"), { opacity: 0.5 });
  assert.deepEqual(theme.stateStyle("light", "focused"), {
    borderColor: "#5B5BD6",
    borderWidth: 2,
  });
  assert.deepEqual(theme.stateStyle("light", "active"), {
    backgroundColor: "#5B5BD61F",
  });
  assert.deepEqual(theme.stateStyle("dark", "default"), {});
});

check("colorsFor picks the light/dark pair", () => {
  assert.equal(theme.colorsFor("light").appBody, "#F9FAFB");
  assert.equal(theme.colorsFor("dark").appBody, "#111827");
  assert.equal(theme.colorsFor("light").textPrimary, "#14141A");
  assert.equal(theme.colorsFor("dark").textPrimary, "#FAFAFA");
});

check("appIconSizeFor buckets tiles to the desktop-icon sizes", () => {
  assert.equal(theme.appIconSizeFor(36).size, "small");
  assert.equal(theme.appIconSizeFor(36).iconRadius, 6);
  assert.equal(theme.appIconSizeFor(40).size, "small");
  assert.equal(theme.appIconSizeFor(48).size, "medium");
  assert.equal(theme.appIconSizeFor(48).iconRadius, 8);
  assert.equal(theme.appIconSizeFor(56).size, "medium");
  assert.equal(theme.appIconSizeFor(64).size, "large");
  assert.equal(theme.appIconSizeFor(64).iconRadius, 10);
  assert.equal(theme.appIconSizeFor(64).icon, 64);
});

check("tokens are the manifest values (spot pins)", () => {
  assert.equal(theme.tokens.radii.dock, 24);
  assert.equal(theme.tokens.radii.window, 10);
  assert.equal(theme.tokens.dialog.alertWidth, 360);
  assert.equal(theme.tokens.dialog.alertRadius, 12);
  assert.equal(theme.tokens.dialog.buttonHeight, 36);
  assert.equal(theme.tokens.dialog.buttonMinWidth, 96);
  assert.equal(theme.tokens.topbar.height, 32);
  assert.equal(theme.tokens.controlCenter.width, 320);
  assert.equal(theme.tokens.window.titleBarHeight, 40);
  assert.equal(theme.tokens.accent.default, "violet");
  assert.deepEqual(theme.tokens.accent.neverAppliesTo, [
    "window chrome",
    "body text",
    "app icon colors",
    "wallpaper",
  ]);
});

check("every registry app has a staged icon in every variant", () => {
  const ids = iconPaths.APP_ICON_IDS;
  assert.equal(ids.length, 15);
  for (const id of [
    "files",
    "terminal",
    "browser",
    "settings",
    "music",
    "photos",
    "calendar",
    "notes",
    "calculator",
    "camera",
    "video",
    "messages",
    "calls",
    "store",
    "installer",
  ]) {
    assert.ok(iconPaths.isStockAppIcon(id), id + " is a stock icon");
  }
  assert.equal(iconPaths.isStockAppIcon("tokrah"), false);
  assert.equal(iconPaths.isStockAppIcon("nope"), false);
  assert.equal(
    iconPaths.appIconVariantPath("files", "hero"),
    "/usr/share/sevyn/shell/icons/dark/hero/files.png",
  );
  assert.equal(
    iconPaths.appIconVariantPath("music", "title"),
    "/usr/share/sevyn/shell/icons/dark/title/music.png",
  );
  const iconsDir = path.join(__dirname, "..", "..", "shell", "icons");
  for (const id of ids) {
    for (const rel of [
      "dark/" + id + ".png",
      "light/" + id + ".png",
      "dark/hero/" + id + ".png",
      "dark/large/" + id + ".png",
      "dark/small/" + id + ".png",
      "dark/title/" + id + ".png",
    ]) {
      assert.ok(fs.existsSync(path.join(iconsDir, rel)), "staged icon missing: " + rel);
    }
  }
});

console.log("theme-test: " + passed + " checks passed");
