"use strict";
// Unit tests for the Files port's pure modules (v2/rn/renderer/file-ops.ts
// — moved from v2/apps/src/clipboard.ts by gap unit 15 — volumes.ts,
// file-icons.ts) and the shared selection/marquee modules
// (v2/rn/renderer/selection.ts, marquee.ts — gap units 13/14) — the
// #122 rules ported 1:1, plus the v2 additions (volumes/clipboard
// output parsing, byte formatting, glyphs).
//
// The modules are bundled with esbuild (zero new deps) into a temp
// CommonJS file and driven with node:assert.
//
// Run: node test/files-units-test.js   (from v2/apps, after install)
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-files-units-test-"));
const entry = path.join(tmpDir, "entry.mjs");
const bundle = path.join(tmpDir, "bundle.cjs");
fs.writeFileSync(
  entry,
  "export * as clipboard from " +
    JSON.stringify(path.join(__dirname, "..", "..", "rn", "renderer", "file-ops.ts")) +
    ";\n" +
    "export * as volumes from " +
    JSON.stringify(path.join(__dirname, "..", "src", "volumes.ts")) +
    ";\n" +
    "export * as icons from " +
    JSON.stringify(path.join(__dirname, "..", "src", "file-icons.ts")) +
    ";\n" +
    "export * as iconPaths from " +
    JSON.stringify(path.join(__dirname, "..", "src", "icons.ts")) +
    ";\n" +
    "export * as selection from " +
    JSON.stringify(path.join(__dirname, "..", "..", "rn", "renderer", "selection.ts")) +
    ";\n" +
    "export * as marquee from " +
    JSON.stringify(path.join(__dirname, "..", "..", "rn", "renderer", "marquee.ts")) +
    ";\n" +
    "export * as drag from " +
    JSON.stringify(path.join(__dirname, "..", "..", "rn", "renderer", "drag.ts")) +
    ";\n" +
    "export * as iconDrag from " +
    JSON.stringify(path.join(__dirname, "..", "..", "rn", "renderer", "icon-drag.ts")) +
    ";\n" +
    "export * as fileAssociations from " +
    JSON.stringify(path.join(__dirname, "..", "src", "file-associations.ts")) +
    ";\n" +
    "export * as openFile from " +
    JSON.stringify(path.join(__dirname, "..", "src", "open-file.ts")) +
    ";\n" +
    "export * as grid from " +
    JSON.stringify(path.join(__dirname, "..", "src", "files-grid.ts")) +
    ";\n" +
    "export * as appInstall from " +
    JSON.stringify(path.join(__dirname, "..", "..", "rn", "renderer", "app-install.ts")) +
    ";\n" +
    "export * as archive from " +
    JSON.stringify(path.join(__dirname, "..", "src", "archive.ts")) +
    ";\n" +
    "export * as meta from " +
    JSON.stringify(path.join(__dirname, "..", "src", "files-meta.ts")) +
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
const {
  clipboard,
  volumes,
  icons,
  iconPaths,
  selection,
  marquee,
  drag,
  iconDrag,
  fileAssociations,
  openFile,
  grid,
  appInstall,
  archive,
  meta,
} = require(bundle);

const cutDir = {
  kind: "cut",
  sourcePath: "/Documents/Photos",
  sourceName: "Photos",
  sourceKind: "directory",
};
const copyFile = {
  kind: "copy",
  sourcePath: "/Documents/photo.png",
  sourceName: "photo.png",
  sourceKind: "file",
};

// --- clipboard ---------------------------------------------------------
check("clipboard: joinPath joins without doubling slashes", () => {
  assert.equal(clipboard.joinPath("/", "a"), "/a");
  assert.equal(clipboard.joinPath("/Documents", "a"), "/Documents/a");
  assert.equal(clipboard.joinPath("/Documents/", "a"), "/Documents/a");
});

check("clipboard: splitName splits base and extension", () => {
  assert.deepEqual(clipboard.splitName("photo.png"), {
    base: "photo",
    extension: ".png",
  });
  assert.deepEqual(clipboard.splitName("Docs"), { base: "Docs", extension: "" });
  assert.deepEqual(clipboard.splitName(".gitignore"), {
    base: ".gitignore",
    extension: "",
  });
});

check("clipboard: isPasteIntoSelfOrDescendant refuses self and descendants", () => {
  assert.equal(
    clipboard.isPasteIntoSelfOrDescendant("/Documents/Photos", "/Documents/Photos"),
    true,
  );
  assert.equal(
    clipboard.isPasteIntoSelfOrDescendant("/Documents/Photos", "/Documents/Photos/Trip"),
    true,
  );
  assert.equal(
    clipboard.isPasteIntoSelfOrDescendant("/Documents/Photos", "/Documents"),
    false,
  );
  assert.equal(
    clipboard.isPasteIntoSelfOrDescendant("/Documents/Photos", "/Downloads"),
    false,
  );
  assert.equal(
    clipboard.isPasteIntoSelfOrDescendant("/Documents/Photos", "/Documents/Photos2"),
    false,
  );
});

check("clipboard: isCutPasteNoop is a no-op only for a cut into its own parent", () => {
  assert.equal(clipboard.isCutPasteNoop(cutDir, "/Documents"), true);
  assert.equal(clipboard.isCutPasteNoop(cutDir, "/Downloads"), false);
  assert.equal(
    clipboard.isCutPasteNoop({ ...cutDir, kind: "copy" }, "/Documents"),
    false,
  );
});

check("clipboard: resolvePasteTarget returns the plain name with no collision", () => {
  assert.deepEqual(clipboard.resolvePasteTarget(copyFile, "/Downloads", new Set()), {
    targetPath: "/Downloads/photo.png",
    targetName: "photo.png",
  });
});

check("clipboard: resolvePasteTarget suffixes before the extension on collision", () => {
  const existing = new Set(["photo.png", "photo (1).png"]);
  assert.deepEqual(clipboard.resolvePasteTarget(copyFile, "/Downloads", existing), {
    targetPath: "/Downloads/photo (2).png",
    targetName: "photo (2).png",
  });
});

check("clipboard: resolvePasteTarget suffixes folders without an extension", () => {
  const existing = new Set(["Photos"]);
  assert.deepEqual(
    clipboard.resolvePasteTarget(
      {
        kind: "copy",
        sourcePath: "/Documents/Photos",
        sourceName: "Photos",
        sourceKind: "directory",
      },
      "/Downloads",
      existing,
    ),
    { targetPath: "/Downloads/Photos (1)", targetName: "Photos (1)" },
  );
});

check("clipboard: resolvePasteTarget refuses a folder pasted into itself", () => {
  assert.equal(
    clipboard.resolvePasteTarget(cutDir, "/Documents/Photos/Trip", new Set()),
    undefined,
  );
});

check("clipboard: isCrossVolumeMove detects moves between volumes", () => {
  const vols = [{ mountPoint: "/media/usb" }, { mountPoint: "/" }];
  assert.equal(clipboard.isCrossVolumeMove("/Documents/a.txt", "/media/usb", vols), true);
  assert.equal(clipboard.isCrossVolumeMove("/media/usb/a.txt", "/Documents", vols), true);
  assert.equal(
    clipboard.isCrossVolumeMove("/Documents/a.txt", "/Downloads", vols),
    false,
  );
  assert.equal(
    clipboard.isCrossVolumeMove("/media/usb/a.txt", "/media/usb/Photos", vols),
    false,
  );
});

check("clipboard: isCrossDeviceError recognises EXDEV", () => {
  const err = new Error("rename: EXDEV (cross-device link)");
  assert.equal(clipboard.isCrossDeviceError(err), true);
  assert.equal(clipboard.isCrossDeviceError(new Error("boom")), false);
  assert.equal(clipboard.isCrossDeviceError(null), false);
});

// --- volumes -----------------------------------------------------------
check("volumes: isPathOnVolume matches the mount point and its subfolders only", () => {
  assert.equal(volumes.isPathOnVolume("/media/usb", "/media/usb"), true);
  assert.equal(volumes.isPathOnVolume("/media/usb/photos", "/media/usb"), true);
  assert.equal(volumes.isPathOnVolume("/media/usb2", "/media/usb"), false);
  assert.equal(volumes.isPathOnVolume("/", "/media/usb"), false);
  assert.equal(volumes.isPathOnVolume("/Documents", "/media/usb"), false);
});

check("volumes: detectUnpluggedBrowsePath returns the vanished mount point", () => {
  const seen = new Set(["/media/usb", "/media/backup"]);
  assert.equal(volumes.detectUnpluggedBrowsePath("/", seen, []), undefined);
  assert.equal(
    volumes.detectUnpluggedBrowsePath("/media/usb/photos", seen, [
      { mountPoint: "/media/usb" },
    ]),
    undefined,
  );
  assert.equal(
    volumes.detectUnpluggedBrowsePath("/media/usb/photos", seen, [
      { mountPoint: "/media/backup" },
    ]),
    "/media/usb",
  );
  assert.equal(volumes.detectUnpluggedBrowsePath("/media/usb", seen, []), "/media/usb");
  assert.equal(volumes.detectUnpluggedBrowsePath("/media/newstick", seen, []), undefined);
  assert.equal(volumes.detectUnpluggedBrowsePath("/Documents", seen, []), undefined);
});

check("volumes: formatVolumeCapacity renders a free-of-total line", () => {
  assert.equal(
    volumes.formatVolumeCapacity(1000, 250, (bytes) => `${String(bytes)}B`),
    "250B free of 1000B",
  );
  assert.equal(
    volumes.formatVolumeCapacity(0, 0, (bytes) => `${String(bytes)}B`),
    "Size unknown",
  );
});

check("volumes: sortVolumesForSidebar puts / first, then USB alphabetically", () => {
  const sorted = volumes.sortVolumesForSidebar([
    { mountPoint: "/media/zeta", removable: true, label: "Zeta" },
    { mountPoint: "/data", removable: false, label: "data" },
    { mountPoint: "/", removable: false, label: "Internal Drive" },
    { mountPoint: "/media/alpha", removable: true, label: "Alpha" },
  ]);
  assert.deepEqual(
    sorted.map((v) => v.mountPoint),
    ["/", "/data", "/media/alpha", "/media/zeta"],
  );
});

check("volumes: parseVolumesOutput parses the CLI lines and skips malformed ones", () => {
  const parsed = volumes.parseVolumesOutput(
    "/\tInternal Drive\t0\t8000000000\t5000000000\n" +
      "/media/usb\tMYUSB\t1\t16000000000\t9000000000\n" +
      "garbage line\n" +
      "/media/bad\tBAD\t0\tnot-a-number\t0\n",
  );
  assert.deepEqual(parsed, [
    {
      mountPoint: "/",
      label: "Internal Drive",
      removable: false,
      sizeBytes: 8000000000,
      availableBytes: 5000000000,
    },
    {
      mountPoint: "/media/usb",
      label: "MYUSB",
      removable: true,
      sizeBytes: 16000000000,
      availableBytes: 9000000000,
    },
  ]);
});

check("volumes: parseClipboardOutput reads the CLI JSON and treats empty as null", () => {
  assert.equal(volumes.parseClipboardOutput("empty\n"), null);
  assert.equal(volumes.parseClipboardOutput(""), null);
  assert.deepEqual(
    volumes.parseClipboardOutput(
      '{"kind":"copy","sourcePath":"/data/photo.png","sourceName":"photo.png","sourceKind":"file"}\n',
    ),
    {
      kind: "copy",
      sourcePath: "/data/photo.png",
      sourceName: "photo.png",
      sourceKind: "file",
    },
  );
  assert.equal(volumes.parseClipboardOutput("not json"), null);
  assert.equal(
    volumes.parseClipboardOutput('{"kind":"explode","sourcePath":"/x"}'),
    null,
  );
});

// The parser lives in the shared renderer layer now (clipboard fix
// 3 — moved from volumes.ts to file-ops.ts so the shell's desktop
// can read the same file clipboard); volumes.ts only re-exports it,
// so the moved copy must parse identically.
check("clipboard: parseClipboardOutput (moved from volumes) parses the same", () => {
  assert.equal(clipboard.parseClipboardOutput("empty\n"), null);
  assert.equal(clipboard.parseClipboardOutput(""), null);
  assert.deepEqual(
    clipboard.parseClipboardOutput(
      '{"kind":"cut","sourcePath":"/data/Docs","sourceName":"Docs","sourceKind":"directory"}\n',
    ),
    {
      kind: "cut",
      sourcePath: "/data/Docs",
      sourceName: "Docs",
      sourceKind: "directory",
    },
  );
  assert.equal(clipboard.parseClipboardOutput("not json"), null);
});

check("volumes: formatBytes renders short human-readable sizes", () => {
  assert.equal(volumes.formatBytes(512), "512 B");
  assert.equal(volumes.formatBytes(2048), "2 KB");
  assert.equal(volumes.formatBytes(5 * 1024 * 1024), "5 MB");
  assert.equal(volumes.formatBytes(Math.round(1.5 * 1024 * 1024 * 1024)), "1.5 GB");
});

// --- file icons ----------------------------------------------------------
check("file-icons: getFileIcon keeps the extension mapping", () => {
  assert.equal(icons.getFileIcon("Photos", "directory"), "folder");
  assert.equal(icons.getFileIcon("photo.png", "file"), "image");
  assert.equal(icons.getFileIcon("song.mp3", "file"), "music-note");
  assert.equal(icons.getFileIcon("voice.m4a", "file"), "music-note");
  assert.equal(icons.getFileIcon("voice.aac", "file"), "music-note");
  assert.equal(icons.getFileIcon("clip.mp4", "file"), "film");
  assert.equal(icons.getFileIcon("app.ts", "file"), "gear");
  assert.equal(icons.getFileIcon("notes.txt", "file"), "file-text");
  assert.equal(icons.getFileIcon("unknown.xyz", "file"), "file-text");
});

check("file-icons: fileTileForEntry varies the tile color by type", () => {
  assert.deepEqual(icons.fileTileForEntry("Photos", "directory"), {
    icon: "folder",
    tileColor: "#F5A623",
    kind: "folder",
    special: null,
  });
  assert.equal(icons.fileTileForEntry("photo.png", "file").kind, "image");
  assert.equal(icons.fileTileForEntry("clip.mp4", "file").kind, "video");
  assert.equal(icons.fileTileForEntry("song.mp3", "file").kind, "audio");
  assert.equal(icons.fileTileForEntry("voice.m4a", "file").kind, "audio");
  assert.equal(icons.fileTileForEntry("app.ts", "file").kind, "code");
  assert.equal(icons.fileTileForEntry("notes.txt", "file").kind, "document");
  assert.equal(icons.fileTileForEntry("backup.zip", "file").kind, "archive");
  assert.equal(icons.fileTileForEntry("unknown.xyz", "file").kind, "file");
});

check("file-icons: standard folders carry their emblem, others none", () => {
  assert.equal(icons.fileTileForEntry("Documents", "directory").special, "documents");
  assert.equal(icons.fileTileForEntry("Downloads", "directory").special, "downloads");
  assert.equal(icons.fileTileForEntry("Music", "directory").special, "music");
  assert.equal(icons.fileTileForEntry("Pictures", "directory").special, "pictures");
  assert.equal(icons.fileTileForEntry("Videos", "directory").special, "videos");
  assert.equal(icons.fileTileForEntry("Public", "directory").special, "public");
  assert.equal(icons.fileTileForEntry("Templates", "directory").special, "templates");
  assert.equal(icons.fileTileForEntry("Desktop", "directory").special, "desktop");
  assert.equal(icons.fileTileForEntry("Photos", "directory").special, null);
  assert.equal(icons.fileTileForEntry("notes.txt", "file").special, null);
});

check("file-icons: normalizeAccent defaults unknown or empty to violet", () => {
  assert.equal(iconPaths.normalizeAccent("coral"), "coral");
  assert.equal(iconPaths.normalizeAccent("neutral"), "neutral");
  assert.equal(iconPaths.normalizeAccent(""), "violet");
  assert.equal(iconPaths.normalizeAccent("orange"), "violet");
  assert.equal(iconPaths.normalizeAccent("Violet"), "violet");
});

check("file-icons: specialFolderFor matches the exact XDG names", () => {
  assert.equal(iconPaths.specialFolderFor("Documents"), "documents");
  assert.equal(iconPaths.specialFolderFor("Desktop"), "desktop");
  assert.equal(iconPaths.specialFolderFor("documents"), null);
  assert.equal(iconPaths.specialFolderFor("Photos"), null);
});

check("file-icons: fileIconPath resolves the staged PNG by kind and accent", () => {
  const dir = "/usr/share/sevyn/shell/file-icons/";
  assert.equal(iconPaths.fileIconPath("folder", "violet"), dir + "folder-violet.png");
  assert.equal(iconPaths.fileIconPath("document", "coral"), dir + "document-coral.png");
  assert.equal(
    iconPaths.fileIconPath("folder", "neutral", "light"),
    dir + "folder-neutral-onlight.png",
  );
  assert.equal(
    iconPaths.fileIconPath("folder", "neutral", "dark"),
    dir + "folder-neutral-ondark.png",
  );
  assert.equal(
    iconPaths.fileIconPath("folder", "neutral"),
    dir + "folder-neutral-onlight.png",
  );
  assert.equal(
    iconPaths.fileIconPath("folder", "violet", "light", "documents"),
    dir + "folder-documents-violet.png",
  );
  assert.equal(iconPaths.fileIconPath("image", "teal"), dir + "image-teal.png");
});

check("file-icons: fileIconWidth keeps folders and files at the same height", () => {
  assert.equal(iconPaths.fileIconWidth("folder", 48), 57);
  assert.equal(iconPaths.fileIconWidth("document", 48), 40);
  assert.equal(iconPaths.fileIconWidth("folder", 24), 29);
  assert.equal(iconPaths.fileIconWidth("document", 24), 20);
});

check("file-icons: every type gets a distinct tile color", () => {
  const colors = new Set(
    [
      icons.fileTileForEntry("d", "directory"),
      icons.fileTileForEntry("a.png", "file"),
      icons.fileTileForEntry("a.mp4", "file"),
      icons.fileTileForEntry("a.mp3", "file"),
      icons.fileTileForEntry("a.ts", "file"),
      icons.fileTileForEntry("a.txt", "file"),
      icons.fileTileForEntry("a.zip", "file"),
      icons.fileTileForEntry("a.xyz", "file"),
    ].map((tile) => tile.tileColor),
  );
  assert.equal(colors.size, 8);
});

check("file-icons: driveTile is a hard-drive glyph on the drive color", () => {
  assert.deepEqual(icons.driveTile(), {
    icon: "hard-drive",
    tileColor: "#1D9BF0",
    kind: "drive",
    special: null,
  });
});

check("file-icons: glyphForIcon gives every icon a glyph", () => {
  for (const icon of [
    "folder",
    "image",
    "music-note",
    "film",
    "gear",
    "file-text",
    "hard-drive",
  ]) {
    assert.equal(typeof icons.glyphForIcon(icon), "string");
    assert.ok(icons.glyphForIcon(icon).length > 0, icon + " has a glyph");
  }
});

// --- multi-selection (gap unit 13) --------------------------------------
const PLAIN = { shiftKey: false, ctrlKey: false, metaKey: false };
const CTRL = { shiftKey: false, ctrlKey: true, metaKey: false };
const META = { shiftKey: false, ctrlKey: false, metaKey: true };
const SHIFT = { shiftKey: true, ctrlKey: false, metaKey: false };
const NAMES = ["alpha", "beta.txt", "gamma.txt", "delta.txt"];

check("selection: plain click selects one item and moves the anchor", () => {
  const next = selection.applyPressSelection(NAMES, selection.EMPTY_SELECTION, 1, PLAIN);
  assert.deepEqual(next, { selected: ["beta.txt"], anchor: 1 });
  const again = selection.applyPressSelection(NAMES, next, 3, PLAIN);
  assert.deepEqual(again, { selected: ["delta.txt"], anchor: 3 });
});

check("selection: Ctrl-click toggles in and out, anchor moves to it", () => {
  let s = selection.applyPressSelection(NAMES, selection.EMPTY_SELECTION, 0, PLAIN);
  s = selection.applyPressSelection(NAMES, s, 2, CTRL);
  assert.deepEqual(s, { selected: ["alpha", "gamma.txt"], anchor: 2 });
  s = selection.applyPressSelection(NAMES, s, 0, CTRL);
  assert.deepEqual(s, { selected: ["gamma.txt"], anchor: 0 });
  s = selection.applyPressSelection(NAMES, s, 2, META);
  assert.deepEqual(s, { selected: [], anchor: 2 });
});

check("selection: Cmd-click (meta) toggles like Ctrl-click", () => {
  const s = selection.applyPressSelection(NAMES, selection.EMPTY_SELECTION, 1, META);
  assert.deepEqual(s, { selected: ["beta.txt"], anchor: 1 });
});

check("selection: Shift-click adds the range from the anchor, anchor stays", () => {
  let s = selection.applyPressSelection(NAMES, selection.EMPTY_SELECTION, 0, PLAIN);
  s = selection.applyPressSelection(NAMES, s, 2, SHIFT);
  assert.deepEqual(s, { selected: ["alpha", "beta.txt", "gamma.txt"], anchor: 0 });
  // A second Shift-click re-ranges from the same anchor.
  s = selection.applyPressSelection(NAMES, s, 1, SHIFT);
  assert.deepEqual(s, { selected: ["alpha", "beta.txt", "gamma.txt"], anchor: 0 });
  // Upwards works too.
  s = selection.applyPressSelection(NAMES, selection.EMPTY_SELECTION, 3, PLAIN);
  s = selection.applyPressSelection(NAMES, s, 1, SHIFT);
  assert.deepEqual(s, { selected: ["beta.txt", "gamma.txt", "delta.txt"], anchor: 3 });
});

check("selection: Shift-click keeps Ctrl-picked items outside the range", () => {
  let s = selection.applyPressSelection(NAMES, selection.EMPTY_SELECTION, 0, PLAIN);
  s = selection.applyPressSelection(NAMES, s, 3, CTRL);
  s = selection.applyPressSelection(NAMES, s, 2, SHIFT);
  assert.deepEqual(s, {
    selected: ["alpha", "gamma.txt", "delta.txt"],
    anchor: 3,
  });
});

check("selection: Shift-click with no anchor behaves like a plain click", () => {
  const s = selection.applyPressSelection(NAMES, selection.EMPTY_SELECTION, 2, SHIFT);
  assert.deepEqual(s, { selected: ["gamma.txt"], anchor: 2 });
});

check("selection: clearSelection empties the selection and the anchor", () => {
  let s = selection.applyPressSelection(NAMES, selection.EMPTY_SELECTION, 0, PLAIN);
  s = selection.applyPressSelection(NAMES, s, 2, CTRL);
  assert.deepEqual(selection.clearSelection(), selection.EMPTY_SELECTION);
  assert.deepEqual(s.selected, ["alpha", "gamma.txt"]);
});

check("selection: press outside the listing leaves the selection alone", () => {
  const s = selection.applyPressSelection(NAMES, selection.EMPTY_SELECTION, 0, PLAIN);
  assert.deepEqual(selection.applyPressSelection(NAMES, s, 9, PLAIN), s);
  assert.deepEqual(selection.applyPressSelection(NAMES, s, -1, CTRL), s);
});

check("clipboard: resolveMultiPasteTargets suffixes same-named files apart", () => {
  const entries = [
    {
      kind: "copy",
      sourcePath: "/data/photo.png",
      sourceName: "photo.png",
      sourceKind: "file",
    },
    {
      kind: "copy",
      sourcePath: "/other/photo.png",
      sourceName: "photo.png",
      sourceKind: "file",
    },
  ];
  assert.deepEqual(clipboard.resolveMultiPasteTargets(entries, "/Downloads", new Set()), [
    {
      entry: entries[0],
      targetPath: "/Downloads/photo.png",
      targetName: "photo.png",
    },
    {
      entry: entries[1],
      targetPath: "/Downloads/photo (1).png",
      targetName: "photo (1).png",
    },
  ]);
});

check(
  "clipboard: resolveMultiPasteTargets refuses the whole paste on a self-paste",
  () => {
    const entries = [
      {
        kind: "copy",
        sourcePath: "/data/a.txt",
        sourceName: "a.txt",
        sourceKind: "file",
      },
      {
        kind: "cut",
        sourcePath: "/data/Photos",
        sourceName: "Photos",
        sourceKind: "directory",
      },
    ];
    assert.equal(
      clipboard.resolveMultiPasteTargets(entries, "/data/Photos/Trip", new Set()),
      undefined,
    );
  },
);

check("marquee: normalizeRect spans any drag direction", () => {
  assert.deepEqual(marquee.normalizeRect(10, 20, 30, 40), {
    x: 10,
    y: 20,
    width: 20,
    height: 20,
  });
  assert.deepEqual(marquee.normalizeRect(30, 40, 10, 20), {
    x: 10,
    y: 20,
    width: 20,
    height: 20,
  });
  assert.deepEqual(marquee.normalizeRect(30, 20, 10, 40), {
    x: 10,
    y: 20,
    width: 20,
    height: 20,
  });
  assert.deepEqual(marquee.normalizeRect(10, 10, 10, 10), {
    x: 10,
    y: 10,
    width: 0,
    height: 0,
  });
});

check("marquee: rectsIntersect needs real overlap, not an edge touch", () => {
  const a = { x: 0, y: 0, width: 10, height: 10 };
  assert.equal(marquee.rectsIntersect(a, { x: 5, y: 5, width: 10, height: 10 }), true);
  assert.equal(marquee.rectsIntersect(a, { x: 10, y: 0, width: 10, height: 10 }), false);
  assert.equal(marquee.rectsIntersect(a, { x: 0, y: 10, width: 10, height: 10 }), false);
  assert.equal(marquee.rectsIntersect(a, { x: 20, y: 20, width: 10, height: 10 }), false);
  assert.equal(marquee.rectsIntersect(a, { x: 2, y: 2, width: 2, height: 2 }), true);
});

check("marquee: indicesInRect returns touched indices in order", () => {
  const rows = [
    { x: 0, y: 8, width: 100, height: 36 },
    { x: 0, y: 44, width: 100, height: 36 },
    { x: 0, y: 80, width: 100, height: 36 },
  ];
  assert.deepEqual(
    marquee.indicesInRect(rows, { x: 0, y: 0, width: 100, height: 60 }),
    [0, 1],
  );
  assert.deepEqual(
    marquee.indicesInRect(rows, { x: 0, y: 50, width: 100, height: 10 }),
    [1],
  );
  assert.deepEqual(
    marquee.indicesInRect(rows, { x: 200, y: 0, width: 10, height: 200 }),
    [],
  );
});

check("marquee: plain marquee replaces the selection, anchor is the first index", () => {
  const prev = selection.applyPressSelection(NAMES, selection.EMPTY_SELECTION, 0, PLAIN);
  const s = selection.applyMarqueeSelection(NAMES, prev, [3, 2], PLAIN);
  assert.deepEqual(s, { selected: ["gamma.txt", "delta.txt"], anchor: 2 });
});

check("marquee: Shift marquee adds, anchor unchanged", () => {
  let s = selection.applyPressSelection(NAMES, selection.EMPTY_SELECTION, 0, PLAIN);
  s = selection.applyMarqueeSelection(NAMES, s, [2, 3], SHIFT);
  assert.deepEqual(s, { selected: ["alpha", "gamma.txt", "delta.txt"], anchor: 0 });
});

check("marquee: Ctrl marquee toggles each, anchor is the first index", () => {
  let s = selection.applyPressSelection(NAMES, selection.EMPTY_SELECTION, 1, PLAIN);
  s = selection.applyMarqueeSelection(NAMES, s, [1, 2], CTRL);
  assert.deepEqual(s, { selected: ["gamma.txt"], anchor: 1 });
});

check(
  "marquee: a marquee over nothing clears on plain, changes nothing on Shift/Ctrl",
  () => {
    const s = selection.applyPressSelection(NAMES, selection.EMPTY_SELECTION, 1, PLAIN);
    assert.deepEqual(
      selection.applyMarqueeSelection(NAMES, s, [], PLAIN),
      selection.EMPTY_SELECTION,
    );
    assert.deepEqual(selection.applyMarqueeSelection(NAMES, s, [], SHIFT), s);
    assert.deepEqual(selection.applyMarqueeSelection(NAMES, s, [], CTRL), s);
  },
);

check("marquee: out-of-range indices are ignored", () => {
  const s = selection.applyMarqueeSelection(
    NAMES,
    selection.EMPTY_SELECTION,
    [-1, 1, 9],
    PLAIN,
  );
  assert.deepEqual(s, { selected: ["beta.txt"], anchor: 1 });
});

// --- File drag (gap unit 15, audit #18) ----------------------------------
// The pure drag helpers: the MIME, the threshold, the hover fill, the
// dropped-paths session, and the path helpers the session uses.
check("drag: FILE_DRAG_MIME is the standard URI list", () => {
  assert.equal(drag.FILE_DRAG_MIME, "text/uri-list");
});

check("drag: threshold is 4px, hover fill is the violet accent tint", () => {
  assert.equal(drag.DRAG_THRESHOLD_PX, 4);
  assert.equal(drag.DRAG_HOVER_FILL, "#5B5BD626");
});

check("clipboard: baseName takes the last path component", () => {
  assert.equal(clipboard.baseName("/data/Photos/photo.png"), "photo.png");
  assert.equal(clipboard.baseName("/data/Photos/"), "Photos");
  assert.equal(clipboard.baseName("/"), "");
  assert.equal(clipboard.baseName("photo.png"), "photo.png");
});

check("clipboard: dirName takes the parent directory", () => {
  assert.equal(clipboard.dirName("/data/Photos/photo.png"), "/data/Photos");
  assert.equal(clipboard.dirName("/data/Photos/"), "/data");
  assert.equal(clipboard.dirName("/photo.png"), "/");
  assert.equal(clipboard.dirName("/"), "/");
});

check("drag: entriesForDroppedPaths splits paths into entries", () => {
  assert.deepEqual(drag.entriesForDroppedPaths(["/data/a.txt", "/data/Photos/b.png"]), [
    { name: "a.txt", kind: "file", sourceDir: "/data" },
    { name: "b.png", kind: "file", sourceDir: "/data/Photos" },
  ]);
  assert.deepEqual(drag.entriesForDroppedPaths([]), []);
});

check("icon-drag: moveItem moves an item within the list", () => {
  assert.deepEqual(iconDrag.moveItem(["a", "b", "c", "d"], 0, 2), ["b", "c", "a", "d"]);
  assert.deepEqual(iconDrag.moveItem(["a", "b", "c", "d"], 3, 1), ["a", "d", "b", "c"]);
  assert.deepEqual(iconDrag.moveItem(["a", "b", "c"], 1, 1), ["a", "b", "c"]);
  assert.deepEqual(iconDrag.moveItem(["a", "b", "c"], 5, 0), ["a", "b", "c"]);
  assert.deepEqual(iconDrag.moveItem(["a", "b", "c"], 0, 9), ["b", "c", "a"]);
  assert.deepEqual(iconDrag.moveItem(["a", "b", "c"], 2, -4), ["c", "a", "b"]);
});

check("icon-drag: applyOrder puts stored ids first, appends new, drops stale", () => {
  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const key = (it) => it.id;
  assert.deepEqual(iconDrag.applyOrder(items, null, key), items);
  assert.deepEqual(
    iconDrag.applyOrder(items, ["c", "a"], key).map((it) => it.id),
    ["c", "a", "b"],
  );
  assert.deepEqual(
    iconDrag.applyOrder(items, ["z", "b"], key).map((it) => it.id),
    ["b", "a", "c"],
  );
  assert.deepEqual(
    iconDrag.applyOrder(items, [], key).map((it) => it.id),
    ["a", "b", "c"],
  );
});

check("icon-drag: dockInsertionIndex counts other centres left of the pointer", () => {
  const centers = [100, 200, 300];
  assert.equal(iconDrag.dockInsertionIndex(50, 0, centers), 0);
  assert.equal(iconDrag.dockInsertionIndex(150, 0, centers), 0);
  assert.equal(iconDrag.dockInsertionIndex(250, 0, centers), 1);
  assert.equal(iconDrag.dockInsertionIndex(350, 0, centers), 2);
  // The dragged tile's own centre never counts.
  assert.equal(iconDrag.dockInsertionIndex(150, 1, centers), 1);
  assert.equal(iconDrag.dockInsertionIndex(250, 1, centers), 1);
  assert.equal(iconDrag.dockInsertionIndex(250, 2, centers), 2);
});

check("icon-drag: desktopTargetIndex maps a pointer to a row-major cell, clamped", () => {
  const grid = { left: 0, top: 0, cellWidth: 100, cellHeight: 100 };
  assert.equal(iconDrag.desktopTargetIndex(50, 50, 3, 5, grid), 0);
  assert.equal(iconDrag.desktopTargetIndex(150, 50, 3, 5, grid), 1);
  assert.equal(iconDrag.desktopTargetIndex(50, 150, 3, 5, grid), 3);
  assert.equal(iconDrag.desktopTargetIndex(999, 999, 3, 5, grid), 4);
  assert.equal(iconDrag.desktopTargetIndex(-10, -10, 3, 5, grid), 0);
  assert.equal(iconDrag.desktopTargetIndex(50, 50, 3, 0, grid), 0);
});

// --- file associations (open-with) ---------------------------------------
check("associations: txt/md/log/csv/json open in Notes (the notepad)", () => {
  assert.equal(fileAssociations.appForPath("/data/notes/Note.txt"), "notes");
  assert.equal(fileAssociations.appForPath("/data/readme.MD"), "notes");
  assert.equal(fileAssociations.appForPath("/data/app.log"), "notes");
  assert.equal(fileAssociations.appForPath("/data/data.csv"), "notes");
  assert.equal(fileAssociations.appForPath("/data/cfg.json"), "notes");
});

check("associations: mp3/wav/flac/ogg/m4a/aac open in Music", () => {
  assert.equal(fileAssociations.appForPath("/data/song.mp3"), "music");
  assert.equal(fileAssociations.appForPath("/data/song.WAV"), "music");
  assert.equal(fileAssociations.appForPath("/data/song.flac"), "music");
  assert.equal(fileAssociations.appForPath("/data/song.ogg"), "music");
  assert.equal(fileAssociations.appForPath("/data/song.m4a"), "music");
  assert.equal(fileAssociations.appForPath("/data/song.M4A"), "music");
  assert.equal(fileAssociations.appForPath("/data/song.aac"), "music");
});

check(
  "associations: png/jpg/jpeg/webp open in Photos; mp4/webm/mov open in Video; gif/pdf/html open in the browser",
  () => {
    assert.equal(fileAssociations.appForPath("/data/photo.png"), "photos");
    assert.equal(fileAssociations.appForPath("/data/photo.jpg"), "photos");
    assert.equal(fileAssociations.appForPath("/data/photo.jpeg"), "photos");
    assert.equal(fileAssociations.appForPath("/data/anim.webp"), "photos");
    assert.equal(fileAssociations.appForPath("/data/anim.gif"), "browser");
    assert.equal(fileAssociations.appForPath("/data/doc.pdf"), "browser");
    assert.equal(fileAssociations.appForPath("/data/page.html"), "browser");
    assert.equal(fileAssociations.appForPath("/data/clip.mp4"), "video");
    assert.equal(fileAssociations.appForPath("/data/clip.webm"), "video");
    assert.equal(fileAssociations.appForPath("/data/clip.mov"), "video");
    assert.equal(fileAssociations.appForPath("/data/CLIP.MP4"), "video");
  },
);

check("associations: extension lookup is case-insensitive and dot-prefixed", () => {
  assert.equal(fileAssociations.appForExtension("TXT"), "notes");
  assert.equal(fileAssociations.appForExtension(".jpg"), "photos");
  assert.equal(fileAssociations.appForExtension(".PNG"), "photos");
});

check(
  "associations: unmapped types (zip, exe) and extensionless files return null",
  () => {
    assert.equal(fileAssociations.appForPath("/data/archive.zip"), null);
    assert.equal(fileAssociations.appForPath("/data/setup.exe"), null);
    assert.equal(fileAssociations.appForPath("/data/Makefile"), null);
    assert.equal(fileAssociations.appForPath("/data/.hidden"), null);
  },
);

check(
  "associations: extensionOf takes the last dot; a leading dot is not an extension",
  () => {
    assert.equal(fileAssociations.extensionOf("/data/my.note.txt"), "txt");
    assert.equal(fileAssociations.extensionOf("/data/noext"), "");
    assert.equal(fileAssociations.extensionOf("/data/.hidden"), "");
    assert.equal(fileAssociations.extensionOf("archive.tar.gz"), "gz");
  },
);

check("associations: every entry in the table names a real app id", () => {
  // Adding a type is one line in ASSOCIATIONS; this guards the
  // table against a typo without freezing its size.
  const known = new Set(["notes", "music", "photos", "video", "browser"]);
  for (const app of Object.values(fileAssociations.ASSOCIATIONS)) {
    assert.ok(known.has(app), "unknown app id: " + app);
  }
});

check("open-file: parseOpenEvent accepts a matching EVENT OPEN line", () => {
  assert.equal(
    openFile.parseOpenEvent("EVENT OPEN notes /data/notes/Note.txt", "notes"),
    "/data/notes/Note.txt",
  );
  // A path with spaces survives (the whole remainder is the path).
  assert.equal(
    openFile.parseOpenEvent("EVENT OPEN music /data/My Song.mp3", "music"),
    "/data/My Song.mp3",
  );
});

check(
  "open-file: parseOpenEvent rejects other apps, other events, and non-absolute paths",
  () => {
    assert.equal(
      openFile.parseOpenEvent("EVENT OPEN notes /data/notes/Note.txt", "music"),
      null,
    );
    assert.equal(openFile.parseOpenEvent("EVENT LAUNCHED notes", "notes"), null);
    assert.equal(openFile.parseOpenEvent("EVENT FOCUS notes 1234", "notes"), null);
    assert.equal(
      openFile.parseOpenEvent("EVENT OPEN notes relative/path.txt", "notes"),
      null,
    );
    assert.equal(openFile.parseOpenEvent("", "notes"), null);
  },
);

check(
  "open-file: getOpenFile reads Sevyn.openFile; subscribeOpenFile delivers EVENT OPEN",
  () => {
    let hostHandler = null;
    const delivered = [];
    globalThis.Sevyn = {
      appId: "notes",
      openFile: "/data/notes/Note.txt",
      onAppEvent: (fn) => {
        hostHandler = fn;
      },
    };
    assert.equal(openFile.getOpenFile(), "/data/notes/Note.txt");
    openFile.subscribeOpenFile((p) => delivered.push(p));
    assert.ok(typeof hostHandler === "function");
    hostHandler("EVENT OPEN notes /data/notes/Other.txt");
    assert.deepEqual(delivered, ["/data/notes/Other.txt"]);
    // Another app's event is ignored.
    hostHandler("EVENT OPEN music /data/song.mp3");
    assert.deepEqual(delivered, ["/data/notes/Other.txt"]);
    delete globalThis.Sevyn;
  },
);

// --- grid view (macOS-look program: Files grid/list toggle) --------------
check("grid: normalizeFilesView keeps grid, repairs anything else to list", () => {
  assert.equal(grid.normalizeFilesView("grid"), "grid");
  assert.equal(grid.normalizeFilesView("list"), "list");
  assert.equal(grid.normalizeFilesView(null), "list");
  assert.equal(grid.normalizeFilesView("icons"), "list");
  assert.equal(grid.normalizeFilesView(""), "list");
});

check("grid: filesGridColumns fits the exact row, never below one", () => {
  // The e2e surface is 800 wide: list 632, content 608 — five cells.
  assert.equal(grid.filesGridColumns(632), 5);
  // 96–107px of remainder fits one more cell (no trailing pitch
  // on the last cell): content 636 → six, content 635 → five.
  assert.equal(grid.filesGridColumns(660), 6);
  assert.equal(grid.filesGridColumns(659), 5);
  // A narrow list still shows one column.
  assert.equal(grid.filesGridColumns(100), 1);
  assert.equal(grid.filesGridColumns(0), 1);
});

check("grid: filesGridCellRect lays slots row-major from the content origin", () => {
  assert.deepEqual(grid.filesGridCellRect(0, 5), {
    x: 12,
    y: 8,
    width: 96,
    height: 108,
  });
  assert.deepEqual(grid.filesGridCellRect(4, 5), {
    x: 444,
    y: 8,
    width: 96,
    height: 108,
  });
  assert.deepEqual(grid.filesGridCellRect(5, 5), {
    x: 12,
    y: 128,
    width: 96,
    height: 108,
  });
  assert.deepEqual(grid.filesGridCellRect(6, 5), {
    x: 120,
    y: 128,
    width: 96,
    height: 108,
  });
});

check("grid: filesGridSlotAt hits cells, not the pitch gutters", () => {
  // Centre of slot 0 and slot 6 (columns 5).
  assert.equal(grid.filesGridSlotAt(60, 62, 5, 7), 0);
  assert.equal(grid.filesGridSlotAt(168, 182, 5, 7), 6);
  // The 12px gutters between cells belong to no slot.
  assert.equal(grid.filesGridSlotAt(114, 62, 5, 7), null);
  assert.equal(grid.filesGridSlotAt(60, 122, 5, 7), null);
  // Past the last column, past the last slot, outside the grid.
  assert.equal(grid.filesGridSlotAt(560, 62, 5, 7), null);
  assert.equal(grid.filesGridSlotAt(228, 182, 5, 7), null);
  assert.equal(grid.filesGridSlotAt(0, 62, 5, 7), null);
  assert.equal(grid.filesGridSlotAt(60, 0, 5, 7), null);
});

check("grid: rows and wrapper height follow the slot count", () => {
  assert.equal(grid.filesGridRows(0, 5), 0);
  assert.equal(grid.filesGridRows(1, 5), 1);
  assert.equal(grid.filesGridRows(5, 5), 1);
  assert.equal(grid.filesGridRows(6, 5), 2);
  assert.equal(grid.filesGridWrapperHeight(0), 0);
  assert.equal(grid.filesGridWrapperHeight(1), 108);
  assert.equal(grid.filesGridWrapperHeight(2), 228);
});

check("grid: accentTint renders an accent fill as rgba()", () => {
  assert.equal(grid.accentTint("#5B5BD6", 0.12), "rgba(91, 91, 214, 0.12)");
  assert.equal(grid.accentTint("#FF6B4A", 0.2), "rgba(255, 107, 74, 0.2)");
});

// --- .sevyn double-click install (Option B) ----------------------------
// The shared helper (v2/rn/renderer/app-install.ts): the verify
// output parser, the verify/install CLI calls over an injected exec,
// the .sevyn test, and the shell quoting.
const VALID_VERIFY_OUT =
  "id=myapp\n" +
  "name=My Cool App\n" +
  "version=1.2.3\n" +
  "system=1\n" +
  "signature=self-signed\n" +
  "permissions=status.read,camera\n";

check("app-install: parseVerifyOutput parses the six verify lines", () => {
  assert.deepEqual(appInstall.parseVerifyOutput(VALID_VERIFY_OUT), {
    ok: true,
    id: "myapp",
    name: "My Cool App",
    version: "1.2.3",
    system: true,
    signature: "self-signed",
    permissions: ["status.read", "camera"],
  });
});

check("app-install: parseVerifyOutput turns an error line into a failure", () => {
  assert.deepEqual(
    appInstall.parseVerifyOutput("error=unknown permission: camera.record\n"),
    { ok: false, error: "unknown permission: camera.record" },
  );
});

check("app-install: parseVerifyOutput keeps an = inside the app name", () => {
  const parsed = appInstall.parseVerifyOutput(
    "id=pro\nname=App = Pro\nversion=2.0.0\nsystem=0\nsignature=none\npermissions=\n",
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.name, "App = Pro");
});

check("app-install: parseVerifyOutput reads empty permissions as none", () => {
  const parsed = appInstall.parseVerifyOutput(
    "id=plain\nname=Plain\nversion=1.0.0\nsystem=0\nsignature=trusted\npermissions=\n",
  );
  assert.deepEqual(parsed, {
    ok: true,
    id: "plain",
    name: "Plain",
    version: "1.0.0",
    system: false,
    signature: "trusted",
    permissions: [],
  });
});

check("app-install: parseVerifyOutput refuses missing or invalid fields", () => {
  // Missing the version line.
  assert.equal(
    appInstall.parseVerifyOutput("id=x\nname=X\nsystem=0\nsignature=none\npermissions=\n")
      .ok,
    false,
  );
  // system is not 0/1.
  assert.equal(
    appInstall.parseVerifyOutput(
      "id=x\nname=X\nversion=1.0.0\nsystem=2\nsignature=none\npermissions=\n",
    ).ok,
    false,
  );
  // signature is not one of none/self-signed/trusted.
  assert.equal(
    appInstall.parseVerifyOutput(
      "id=x\nname=X\nversion=1.0.0\nsystem=0\nsignature=signed\npermissions=\n",
    ).ok,
    false,
  );
  // A line with no = is not verify output.
  assert.equal(appInstall.parseVerifyOutput("garbage line\n").ok, false);
});

check("app-install: verifyBundle runs sevyn app verify and parses the reply", () => {
  const seen = [];
  const exec = (cmdline) => {
    seen.push(cmdline);
    return { code: 0, out: VALID_VERIFY_OUT };
  };
  const result = appInstall.verifyBundle(exec, "/data/My Cool App.sevyn");
  assert.deepEqual(seen, ['sevyn app verify "/data/My Cool App.sevyn"']);
  assert.equal(result.ok, true);
  assert.equal(result.id, "myapp");
  assert.equal(result.name, "My Cool App");
});

check("app-install: verifyBundle carries the loader's error on a bad bundle", () => {
  const exec = () => ({ code: 2, out: "error=unknown permission: nope\n" });
  assert.deepEqual(appInstall.verifyBundle(exec, "/data/bad.sevyn"), {
    ok: false,
    error: "unknown permission: nope",
  });
  // No output at all: the fallback names the file.
  const silent = () => ({ code: 2, out: "" });
  assert.deepEqual(appInstall.verifyBundle(silent, "/data/bad.sevyn"), {
    ok: false,
    error: "could not verify bad.sevyn",
  });
});

check("app-install: installBundle runs sevyn app install and returns the id", () => {
  const seen = [];
  const exec = (cmdline) => {
    seen.push(cmdline);
    return { code: 0, out: "installed /data/My Cool App.sevyn\n" };
  };
  const result = appInstall.installBundle(exec, "/data/My Cool App.sevyn", "myapp");
  assert.deepEqual(seen, ['sevyn app install "/data/My Cool App.sevyn"']);
  assert.deepEqual(result, { ok: true, id: "myapp" });
});

check("app-install: installBundle reports a failed install", () => {
  // appd's ERR line reaches stderr, so stdout is empty: the fallback
  // names the file.
  const silent = () => ({ code: 1, out: "" });
  assert.deepEqual(appInstall.installBundle(silent, "/data/My Cool App.sevyn", "myapp"), {
    ok: false,
    error: "could not install My Cool App.sevyn",
  });
  // A raw ERR line in the output is unwrapped to the reason.
  const errLine = () => ({ code: 1, out: "ERR loader rc=2\n" });
  assert.deepEqual(appInstall.installBundle(errLine, "/data/bad.sevyn", "bad"), {
    ok: false,
    error: "loader rc=2",
  });
});

check("app-install: isSevynBundle matches .sevyn case-insensitively", () => {
  assert.equal(appInstall.isSevynBundle("/data/app.sevyn"), true);
  assert.equal(appInstall.isSevynBundle("/data/app.SEVYN"), true);
  assert.equal(appInstall.isSevynBundle("/data/My App.Sevyn"), true);
  assert.equal(appInstall.isSevynBundle("/data/app.sevyn.txt"), false);
  assert.equal(appInstall.isSevynBundle("/data/app.zip"), false);
  assert.equal(appInstall.isSevynBundle("/data/sevyn"), false);
  assert.equal(appInstall.isSevynBundle("/data/.sevyn"), false);
});

check("app-install: quoteShellArg double-quotes with backslash escaping", () => {
  assert.equal(appInstall.quoteShellArg("/data/My App.sevyn"), '"/data/My App.sevyn"');
  assert.equal(appInstall.quoteShellArg('a"b\\c'), '"a\\"b\\\\c"');
});

check("file-icons: a .sevyn bundle is an archive tile", () => {
  assert.equal(icons.fileTileForEntry("myapp.sevyn", "file").kind, "archive");
  assert.equal(icons.fileTileForEntry("myapp.SEVYN", "file").kind, "archive");
});

check("archive: isArchiveName matches zip/tar/tar.gz/tgz case-insensitively", () => {
  assert.equal(archive.isArchiveName("foo.zip"), true);
  assert.equal(archive.isArchiveName("foo.ZIP"), true);
  assert.equal(archive.isArchiveName("foo.tar"), true);
  assert.equal(archive.isArchiveName("foo.tar.gz"), true);
  assert.equal(archive.isArchiveName("foo.TAR.GZ"), true);
  assert.equal(archive.isArchiveName("foo.tgz"), true);
  assert.equal(archive.isArchiveName("my archive.zip"), true);
  assert.equal(archive.isArchiveName("foo.zip.txt"), false);
  assert.equal(archive.isArchiveName("foo.gz"), false);
  assert.equal(archive.isArchiveName("foo.rar"), false);
  assert.equal(archive.isArchiveName("zip"), false);
  assert.equal(archive.isArchiveName(".zip"), false);
});

// --- Files update (2026-12-27): metadata, sorting, preview, clipboard --
check("meta: quoteCliArg keeps spaces, quotes and backslashes in one token", () => {
  assert.equal(meta.quoteCliArg("/data/My Song.mp3"), '"/data/My Song.mp3"');
  assert.equal(meta.quoteCliArg('/data/a"b\\c.txt'), '"/data/a\\"b\\\\c.txt"');
  assert.equal(meta.quoteCliArg("/data/plain.txt"), '"/data/plain.txt"');
});

check("meta: parseFilesStatOutput maps size/mtime by path, skips bad lines", () => {
  const parsed = meta.parseFilesStatOutput(
    "123\t1700000000\tf\t/data/My Song.mp3\n" +
      "0\t1700000100\td\t/data/Photos\n" +
      "-1\t0\t?\t/data/gone.txt\n" +
      "garbage\n" +
      "5\t1700000200\tf\t/data/with\ttab.txt\n",
  );
  assert.deepEqual(parsed["/data/My Song.mp3"], { size: 123, mtime: 1700000000 });
  assert.deepEqual(parsed["/data/Photos"], { size: 0, mtime: 1700000100 });
  assert.equal(parsed["/data/gone.txt"], undefined);
  assert.deepEqual(parsed["/data/with\ttab.txt"], { size: 5, mtime: 1700000200 });
});

check("meta: sortFileEntries groups folders first under every sort", () => {
  const entries = [
    { type: "f", name: "big.bin", size: 900, mtime: 100 },
    { type: "d", name: "zeta", size: 0, mtime: 300 },
    { type: "f", name: "small.txt", size: 10, mtime: 200 },
    { type: "d", name: "alpha", size: 0, mtime: 50 },
  ];
  const names = (sort) => meta.sortFileEntries(entries, sort).map((e) => e.name);
  assert.deepEqual(names({ key: "name", dir: 1 }), [
    "alpha",
    "zeta",
    "big.bin",
    "small.txt",
  ]);
  assert.deepEqual(names({ key: "size", dir: -1 }), [
    "zeta",
    "alpha",
    "big.bin",
    "small.txt",
  ]);
  assert.deepEqual(names({ key: "size", dir: 1 }), [
    "alpha",
    "zeta",
    "small.txt",
    "big.bin",
  ]);
  assert.deepEqual(names({ key: "date", dir: -1 }), [
    "zeta",
    "alpha",
    "small.txt",
    "big.bin",
  ]);
  // The input order is not mutated.
  assert.equal(entries[0].name, "big.bin");
});

check("meta: nextFilesSort cycles name/size/date both ways and wraps", () => {
  let sort = meta.DEFAULT_FILES_SORT;
  const seen = [meta.filesSortLabel(sort)];
  for (let i = 0; i < 6; i++) {
    sort = meta.nextFilesSort(sort);
    seen.push(meta.filesSortLabel(sort));
  }
  assert.deepEqual(seen, [
    "Name ↑",
    "Name ↓",
    "Size ↓",
    "Size ↑",
    "Date ↓",
    "Date ↑",
    "Name ↑",
  ]);
});

check("meta: formatModified renders local date+time, blank when unknown", () => {
  const epoch = Math.floor(new Date(2026, 11, 27, 21, 41).getTime() / 1000);
  assert.equal(meta.formatModified(epoch), "2026-12-27 21:41");
  assert.equal(meta.formatModified(0), "");
  assert.equal(meta.formatModified(undefined), "");
});

check("meta: previewKindForName picks image/text, nothing else", () => {
  assert.equal(meta.previewKindForName("photo.JPG"), "image");
  assert.equal(meta.previewKindForName("notes.md"), "text");
  assert.equal(meta.previewKindForName("app.tsx"), "text");
  assert.equal(meta.previewKindForName("clip.mp4"), null);
  assert.equal(meta.previewKindForName("Makefile"), null);
  assert.equal(meta.previewKindForName(".hidden"), null);
});

check("meta: freeFolderName suffixes past collisions", () => {
  assert.equal(meta.freeFolderName(new Set()), "untitled folder");
  assert.equal(
    meta.freeFolderName(new Set(["untitled folder", "untitled folder 2"])),
    "untitled folder 3",
  );
});

check("meta: remainingAfterPartial keeps only the un-pasted remainder", () => {
  assert.deepEqual(meta.remainingAfterPartial(["a", "b", "c"], 0), ["a", "b", "c"]);
  assert.deepEqual(meta.remainingAfterPartial(["a", "b", "c"], 2), ["c"]);
  assert.deepEqual(meta.remainingAfterPartial(["a", "b", "c"], 3), []);
  assert.deepEqual(meta.remainingAfterPartial(["a"], 9), []);
});

check("volumes: volumesForSidebar hides ESP/boot and protects / + /data", () => {
  const vol = (mountPoint, removable) => ({
    mountPoint,
    label: mountPoint,
    removable,
    sizeBytes: 1000,
    availableBytes: 500,
  });
  const shaped = volumes.volumesForSidebar([
    vol("/", true), // booted from a stick: still not ejectable
    vol("/data", true),
    vol("/esp", true),
    vol("/boot/efi", false),
    vol("/media/SEVYNESP", true),
    vol("/media/ESP", true),
    vol("/media/MYUSB", true),
    vol("/media/Photos", false),
  ]);
  assert.deepEqual(
    shaped.map((v) => [v.mountPoint, v.removable]),
    [
      ["/", false],
      ["/data", false],
      ["/media/MYUSB", true],
      ["/media/Photos", false],
    ],
  );
  assert.equal(volumes.isSystemMount("/efi"), true);
  assert.equal(volumes.isSystemMount("/media/usb"), false);
  assert.equal(volumes.isSystemMount("/data"), false);
});

console.log(`\nfiles units: ${passed} checks passed`);
