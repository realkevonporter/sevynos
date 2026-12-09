"use strict";
// End-to-end Node test for the built app bundles (dist/app.js,
// dist/terminal.js, dist/settings.js, dist/files.js, dist/browser.js,
// dist/comms.js, dist/camera.js, dist/music.js, dist/mini-player.js,
// dist/store.js, dist/photos.js)
// (dist/crash.js). Loads the app bundle with the mock Sevyn host as
// several apps — files (status.read granted, the fallback screen)
// and notes/calculator/calendar (the M9 real screens; the store id
// no longer runs the template — P7 gives it its own store.js, and
// the template's Store screen is unreachable) — and drives the
// close X. The crash bundle
// must throw during evaluation. The M4 apps load with cli.exec and a
// canned exec handler, and drive their real flows (terminal typing,
// settings channel switch + AI selection, files navigation). The Store
// bundle (P7, dist/store.js) loads with cli.exec and a canned
// `sevyn net fetch` handler answering the hosted catalog: featured /
// browse / search, the app page with its verified badge, and the
// install flow (verify dialog, then `sevyn app install`) and the
// uninstall flow (`sevyn app uninstall` after confirm). The catalog
// fetch is async (runCliAsync), so the Store checks live in the
// async section at the end and wait for the fetch like the music
// scan does. A failed fetch (or a malformed catalog) shows the
// honest "couldn't reach the store" state and no catalog content.
// Browser loads with cli.exec and a canned CDP-backed exec handler,
// and drives its real flow (tabs on mount, address-bar navigation).
// The M10 comms bundle loads as messages / calls
// with a canned `sevyn comms` handler: login form, room list, thread
// + send, and the call screens (the async login/send run in the
// async section at the end — the mock's execAsync resolves on a
// microtask, so those checks await a setImmediate flush). The Calls
// preview (P5) loads with the camera permission and a canned
// `sevyn camera` stream handler: the stream starts when Calls opens
// (logged in, not on a call, consent granted) and stops when a call
// starts, the 2 s lease beat renews while active, and no stream
// starts without consent, while on a call, or without the permission
// — Messages never starts one. Each preview check ends by stopping
// the stream through a call starting, so no renew timer outlives
// its check (unmount alone does not flush the effect cleanup in
// this harness — see the P4 note below). The FaceTime UI (P5)
// checks load Calls without the camera permission (except the Allow
// check) and drive favourites/recents redial, the incoming view,
// and the in-call layout.
// Camera bundle loads with cli.exec + the camera permission and a
// canned `sevyn camera` handler: first-use Allow screen, no-device
// state, and the live flow (preview image op, shutter, gallery,
// viewer decode). The camera preview polls on a 1s interval — the
// async camera check unmounts at the end so the interval cannot
// keep the process alive; the sync camera checks never start it
// (no consent, or no device). The Music bundle loads with cli.exec
// and talks to the mock's fake in-memory audiod (Sevyn._audio)
// through the SevynAudio adapter — no `sevyn music` CLI anywhere:
// the scan lists the fake's 2 tracks, play/pause/resume/stop/seek/
// volume drive the fake's state, and the 1 s position poll reads it
// back. A scan failure is scripted by stubbing Sevyn.audioScan per
// check (restored after), and the files-list fallback answers
// through a canned `sevyn files` handler. The async music checks
// unmount at the end so the interval cannot keep the process alive.
// The Music mini player (P6, dist/mini-player.js) loads as its own
// app id with no permissions: it polls the same fake audiod for its
// now-playing state (the sharing proof is that a track the fake
// plays shows here, and a play/pause/next/volume here drives the
// fake), asks the host for always-on-top + its compact size on
// mount, and re-opens Music on a title tap. Its 1 s poll is unref'd
// and stops itself when the app id changes (the Files precedent —
// unmount alone does not flush the effect cleanup in this harness),
// so no check needs a Stop first.
//
// The Photos bundle (redesign, REPORT.md §7) loads with cli.exec and
// a canned `sevyn files` handler: the mount scan lists /data/photos
// (recursive) plus /data top-level files, favourites + user albums
// persist in /data/photos/.photos-library.json, and the checks drive
// the library grid, Albums, the viewer (tap + Right/Esc keys),
// search filtering, selection + delete, and favourite/share. The
// viewer keyboard goes through the renderer's setAppKeyHandler slot
// (the Browser's app-shortcut slot, offered after the focused
// TextInput — in the viewer no input is focused, so the handler owns
// every key; the pointer flush after the tap runs the registering
// effect before the key is fired, like every other effect in this
// harness).
// Run: node test/app-e2e-test.js   (from v2/apps, after npm run build)
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const Sevyn = require("../../rn/renderer/test/mock-sevyn");
const renderer = require("../../rn/renderer/sevyn-renderer");
global.Sevyn = Sevyn;
// Hermes has no setTimeout-driven microtask queue issues here; the
// bundle only needs the globals the host provides.
global.queueMicrotask = global.queueMicrotask || ((fn) => Promise.resolve().then(fn));

const appBundle = fs.readFileSync(path.join(__dirname, "..", "dist", "app.js"), "utf8");
const terminalBundle = fs.readFileSync(
  path.join(__dirname, "..", "dist", "terminal.js"),
  "utf8",
);
const settingsBundle = fs.readFileSync(
  path.join(__dirname, "..", "dist", "settings.js"),
  "utf8",
);
const filesBundle = fs.readFileSync(
  path.join(__dirname, "..", "dist", "files.js"),
  "utf8",
);
const browserBundle = fs.readFileSync(
  path.join(__dirname, "..", "dist", "browser.js"),
  "utf8",
);
const commsBundle = fs.readFileSync(
  path.join(__dirname, "..", "dist", "comms.js"),
  "utf8",
);
const cameraBundle = fs.readFileSync(
  path.join(__dirname, "..", "dist", "camera.js"),
  "utf8",
);
const musicBundle = fs.readFileSync(
  path.join(__dirname, "..", "dist", "music.js"),
  "utf8",
);
const miniPlayerBundle = fs.readFileSync(
  path.join(__dirname, "..", "dist", "mini-player.js"),
  "utf8",
);
const storeBundle = fs.readFileSync(
  path.join(__dirname, "..", "dist", "store.js"),
  "utf8",
);
const photosBundle = fs.readFileSync(
  path.join(__dirname, "..", "dist", "photos.js"),
  "utf8",
);
const solitaireBundle = fs.readFileSync(
  path.join(__dirname, "..", "dist", "solitaire.js"),
  "utf8",
);
const mapsBundle = fs.readFileSync(path.join(__dirname, "..", "dist", "maps.js"), "utf8");
const crashBundle = fs.readFileSync(
  path.join(__dirname, "..", "dist", "crash.js"),
  "utf8",
);

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

function textsOf(present) {
  return present.ops.filter((o) => o.type === "text").map((o) => o.text);
}

// Load the app bundle as one app identity (host-provided globals).
// execHandler answers Sevyn.exec calls (set BEFORE the bundle runs:
// Settings/Files exec during mount).
function loadAs(app, bundleSrc, execHandler) {
  renderer.unmount();
  Sevyn._reset();
  Sevyn.appId = app.id;
  Sevyn.appName = app.name;
  Sevyn.appColor = app.color;
  Sevyn.appGlyph = app.glyph;
  Sevyn.hasPermission = (name) => app.permissions.includes(name);
  if (execHandler) Sevyn._execHandler = execHandler;
  vm.runInThisContext(bundleSrc || appBundle, { filename: "app.js" });
  return Sevyn._presents[Sevyn._presents.length - 1];
}

// Key helpers (evdev codes; the renderer's US keymap).
const KEY_FOR = {
  a: [30, false],
  b: [48, false],
  c: [46, false],
  d: [32, false],
  e: [18, false],
  f: [33, false],
  g: [34, false],
  h: [35, false],
  i: [23, false],
  j: [36, false],
  k: [37, false],
  l: [38, false],
  m: [50, false],
  n: [49, false],
  o: [24, false],
  p: [25, false],
  q: [16, false],
  r: [19, false],
  s: [31, false],
  t: [20, false],
  u: [22, false],
  v: [47, false],
  w: [17, false],
  x: [45, false],
  y: [21, false],
  z: [44, false],
  " ": [57, false],
  "/": [53, false],
  ".": [52, false],
  "-": [12, false],
  ":": [39, true],
  "@": [3, true], // US keymap: Shift+2 (renderer keymap 3: ["2", "@"])
  _: [12, true],
  0: [11, false],
  1: [2, false],
  2: [3, false],
  3: [4, false],
  4: [5, false],
  5: [6, false],
  6: [7, false],
  7: [8, false],
  8: [9, false],
  9: [10, false],
};
function type(text) {
  for (const ch of text) {
    if (ch >= "A" && ch <= "Z") {
      const [code] = KEY_FOR[ch.toLowerCase()];
      Sevyn._handlers.key({ key: code, pressed: true, shift: true });
    } else {
      const [code, shift] = KEY_FOR[ch];
      Sevyn._handlers.key({ key: code, pressed: true, shift });
    }
  }
}
function pressEnter() {
  Sevyn._handlers.key({ key: 28, pressed: true });
}
function pressCtrlC() {
  Sevyn._handlers.key({ key: 46, pressed: true, ctrl: true });
}
function pressCtrlShiftC() {
  Sevyn._handlers.key({ key: 46, pressed: true, ctrl: true, shift: true });
}
function pressTab(n) {
  for (let i = 0; i < n; i++) Sevyn._handlers.key({ key: 15, pressed: true });
}
function pressUp() {
  Sevyn._handlers.key({ key: 103, pressed: true });
}
function pressDown() {
  Sevyn._handlers.key({ key: 108, pressed: true });
}

check("files (status.read): name, glyph, live status line", () => {
  const last = loadAs({
    id: "files",
    name: "Files",
    color: "#3b82f6",
    glyph: "F",
    permissions: ["status.read"],
  });
  const texts = textsOf(last);
  assert.ok(texts.includes("F"), "glyph shown");
  assert.ok(
    texts.some((t) => t.includes("87%")),
    "live battery in status line",
  );
  assert.ok(
    texts.some((t) => t.includes("Wi-Fi")),
    "live wifi in status line",
  );
});

// M9: the template apps have real screens now. The permission gate
// is proven by the music empty state (which still shows the status
// line) and the fallback screen; notes shows its real UI instead.
// Redesign: the list is a persistent sidebar ("Notes" header, "+"
// new-note button) and the empty state is the illustrated "No
// Notes" card — the old full-screen "New note" button and "No
// notes yet." line are gone.
check("notes: real notes screen, no status leak", () => {
  const last = loadAs({
    id: "notes",
    name: "Notes",
    color: "#eab308",
    glyph: "N",
    permissions: [],
  });
  const texts = textsOf(last);
  assert.ok(texts.includes("Notes"), "sidebar header shown");
  assert.ok(texts.includes("New Note"), "new-note button shown");
  assert.ok(
    texts.some((t) => t.includes("No Notes")),
    "empty notes state shown",
  );
  assert.ok(
    !texts.some((t) => t.includes("87%")),
    "no live status leaks without the permission",
  );
});

// Find in note (gap unit 5, audit #6): Ctrl+F opens the find bar,
// typing selects the first match, Enter cycles (wrapping),
// Shift+Enter goes back, a query with no match changes nothing,
// an empty query clears the match, Esc closes and returns focus to
// the note, and the Find button reopens the bar. The note body is
// "buy milk and bread\nbuy milk again\n": "milk" matches [4,8) and
// [23,27).
function pressCtrl(code) {
  Sevyn._handlers.key({ key: code, pressed: true, ctrl: true });
}
function pressShiftEnter() {
  Sevyn._handlers.key({ key: 28, pressed: true, shift: true });
}
function pressEscape() {
  Sevyn._handlers.key({ key: 1, pressed: true });
}
function pressBackspace() {
  Sevyn._handlers.key({ key: 14, pressed: true });
}
function findHighlights() {
  const last = Sevyn._presents[Sevyn._presents.length - 1];
  return last.ops.filter((o) => o.type === "rect" && o.color === "#3b82f680");
}
// The note's match highlight is one rect on the match's row: match 1
// sits on row 0, match 2 on row 1 (line height 15 x the 1.23 body
// ratio = 18.45), so the highlight's y tells the matches apart —
// the test asserts the row, not the instance state (the bundle's
// renderer is its own module copy, so the test cannot read instance
// fields).
function highlightRowY() {
  const hs = findHighlights();
  assert.equal(hs.length, 1, "exactly one highlight rect");
  return hs[0].y;
}

check("notes find: Ctrl+F, type, Enter cycles, Shift+Enter, Esc", () => {
  const handler = (cmd) => {
    if (cmd === "sevyn files list /data/notes") return "0\nf Shopping\n";
    if (cmd === 'sevyn files cat "/data/notes/Shopping"')
      return "0\nbuy milk and bread\nbuy milk again\n";
    return "0\n";
  };
  loadAs(
    {
      id: "notes",
      name: "Notes",
      color: "#eab308",
      glyph: "N",
      permissions: ["cli.exec"],
    },
    appBundle,
    handler,
  );
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Shopping"), "seeded note listed");
  tapText("Shopping", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("buy milk and bread")),
    "note body loaded from /data/notes",
  );

  // Ctrl+F opens the find bar and focuses its field.
  pressCtrl(33); // Ctrl+F
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Find in note"), "find field opened");

  // Typing selects the first match (row 0).
  type("milk");
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("1 of 2"), "match count shown");
  const row0 = highlightRowY();
  assert.ok(findHighlights().length >= 1, "match highlighted while find has focus");

  // Enter cycles to the next match (row 1), then wraps to the first.
  pressEnter();
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("2 of 2"), "count advanced");
  assert.equal(
    Math.round(highlightRowY()),
    Math.round(row0 + 13 * 1.23),
    "second match selected, one row down",
  );
  pressEnter();
  assert.equal(highlightRowY(), row0, "Enter wrapped to the first match");

  // Shift+Enter goes back to the previous match.
  pressShiftEnter();
  assert.equal(
    Math.round(highlightRowY()),
    Math.round(row0 + 13 * 1.23),
    "Shift+Enter went back",
  );

  // A query with no match is reported honestly: the count says so
  // and the selection does not move.
  pressCtrl(30); // Ctrl+A in the find field, then replace the query
  type("zzz");
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("No matches"), "no-match reported");
  assert.equal(
    Math.round(highlightRowY()),
    Math.round(row0 + 13 * 1.23),
    "no match leaves the selection untouched",
  );

  // An empty query clears the match: no highlight at all.
  pressCtrl(30); // Ctrl+A in the find field
  pressBackspace();
  assert.equal(findHighlights().length, 0, "empty query cleared the highlight");

  // Esc closes the bar and returns focus to the note: typing lands
  // in the note again, at the end.
  pressEscape();
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(!texts.includes("Find in note"), "find field closed");
  type("x");
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("buy milk again\nx")),
    "typing after Esc went back into the note",
  );

  // The Find button reopens the bar.
  tapText("Find", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Find in note"), "Find button reopened the bar");

  // Flush the pending autosave: typing "x" into the note scheduled
  // one, and the harness does not run the unmount cleanup — an
  // unflushed timer would fire into a later check's exec handler.
  pressEscape();
  pressCtrl(31); // Ctrl+S — flushes and cancels the autosave timer
});

// Save in note (gap unit 6, audit #7, now autosave): Ctrl+S flushes
// the current note to its backing file immediately; the chip reads
// "✓ Autosaved" while disk matches the screen and "● Unsaved" after
// an edit, with a "Saved … ago · N words" caption. A no-change save
// still rewrites (idempotent, no corruption).
check("notes save: Ctrl+S writes, Autosaved chip, edit flips to Unsaved", () => {
  const writes = [];
  const handler = (cmd) => {
    if (cmd === "sevyn files list /data/notes") return "0\nf Shopping\n";
    if (cmd === 'sevyn files cat "/data/notes/Shopping"')
      return "0\nbuy milk and bread\nbuy milk again\n";
    if (cmd === 'sevyn files mkdir "/data/notes"') return "0\n";
    if (cmd.startsWith('sevyn files write "/data/notes/')) {
      writes.push(cmd);
      return "0\n";
    }
    return "0\n";
  };
  loadAs(
    {
      id: "notes",
      name: "Notes",
      color: "#eab308",
      glyph: "N",
      permissions: ["cli.exec"],
    },
    appBundle,
    handler,
  );
  tapText("Shopping", 13);
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("buy milk and bread")),
    "note body loaded from /data/notes",
  );
  assert.ok(texts.includes("✓ Autosaved"), "chip shows Autosaved on open");
  assert.ok(
    texts.some((t) => t.includes("7 words")),
    "word count shown",
  );

  // Ctrl+S with no changes: writes the note, chip stays Autosaved.
  pressCtrl(31); // Ctrl+S
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("✓ Autosaved"), "Autosaved chip shown");
  assert.ok(
    texts.some((t) => t.includes("Saved just now")),
    "saved label shown",
  );
  assert.equal(writes.length, 1, "one write for the first save");
  assert.ok(
    writes[0].includes("buy milk and bread"),
    "first save wrote the current note content",
  );

  // Ctrl+S again with no changes: still reports saved, same
  // content rewritten — no crash, no duplicate-write corruption.
  pressCtrl(31); // Ctrl+S
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("✓ Autosaved"), "no-change save still Autosaved");
  assert.equal(writes.length, 2, "no-change save rewrote the note");
  assert.equal(writes[1], writes[0], "no-change save wrote identical content");

  // Editing flips the chip to Unsaved and updates the word count;
  // a save after the edit writes the new content and flips back.
  // The Ctrl+S also cancels the autosave the edit scheduled, so no
  // timer outlives this check.
  pressCtrl(30); // Ctrl+A — select all, so the edit is caret-independent
  type("fresh words");
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("● Unsaved"), "editing flipped the chip to Unsaved");
  assert.ok(!texts.includes("✓ Autosaved"), "Autosaved chip cleared by the edit");
  assert.ok(
    texts.some((t) => t.includes("2 words")),
    "word count follows the edit",
  );
  pressCtrl(31); // Ctrl+S
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("✓ Autosaved"), "Autosaved chip shown after the edit");
  assert.equal(writes.length, 3, "save after edit wrote again");
  assert.ok(writes[2].includes("fresh words"), "save after edit wrote the new content");
  assert.ok(!writes[2].includes("buy milk"), "old content replaced, not appended");
});

// Redesign: a failed read is never an empty note — the editor shows
// an explicit banner naming the file, with a Retry button, and
// autosave stays off so the empty body can never be written back
// over the unreadable file.
check("notes redesign: failed read shows banner + Retry, never an empty note", () => {
  let failCat = true;
  const handler = (cmd) => {
    if (cmd === "sevyn files list /data/notes") return "0\nf Shopping\n";
    if (cmd === 'sevyn files cat "/data/notes/Shopping"')
      return failCat ? "1\ncli.exec: permission denied" : "0\nbuy milk and bread\n";
    return "0\n";
  };
  loadAs(
    {
      id: "notes",
      name: "Notes",
      color: "#eab308",
      glyph: "N",
      permissions: ["cli.exec"],
    },
    appBundle,
    handler,
  );
  tapText("Shopping", 13);
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Could not read file stream")),
    "read-failure banner shown",
  );
  assert.ok(
    texts.some((t) => t.includes("could not be opened")),
    "banner names the failure, not an empty note",
  );
  assert.ok(texts.includes("Retry"), "Retry button shown");
  assert.ok(
    !texts.includes("Start writing..."),
    "no editor body while the read has failed",
  );
  assert.ok(
    !texts.some((t) => t.includes("buy milk")),
    "no content shown for the unreadable file",
  );

  // Retry after the failure clears: the note loads, the banner goes.
  failCat = false;
  tapText("Retry", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("buy milk and bread")),
    "retry loads the note",
  );
  assert.ok(
    !texts.some((t) => t.includes("Could not read file stream")),
    "banner gone after a successful retry",
  );
  // No save was attempted while the read had failed: the empty body
  // was never written back. Ctrl+S now flushes the loaded note.
  pressCtrl(31); // Ctrl+S — flushes, cancels any pending autosave
});

// Redesign: the title field renames the note on save (a move under
// the title), and a rename onto a taken name is refused — the note
// keeps its name and the error is shown, never an overwrite.
check("notes redesign: rename via the title field, collision refused", () => {
  const names = ["Shopping", "Todo"];
  const moves = [];
  const writes = [];
  const handler = (cmd) => {
    if (cmd === "sevyn files list /data/notes")
      return "0\n" + names.map((n) => "f " + n).join("\n") + "\n";
    if (cmd === 'sevyn files cat "/data/notes/Shopping"')
      return "0\nbuy milk and bread\n";
    if (cmd === 'sevyn files cat "/data/notes/Todo"') return "0\ncall mom tomorrow\n";
    if (cmd === 'sevyn files mkdir "/data/notes"') return "0\n";
    if (cmd.startsWith("sevyn files move ")) {
      moves.push(cmd);
      const m = cmd.match(/^sevyn files move "([^"]+)" "([^"]+)"$/);
      if (m) {
        const from = m[1].slice("/data/notes/".length);
        const to = m[2].slice("/data/notes/".length);
        names.splice(names.indexOf(from), 1, to);
      }
      return "0\n";
    }
    if (cmd.startsWith('sevyn files write "/data/notes/')) {
      writes.push(cmd);
      return "0\n";
    }
    return "0\n";
  };
  loadAs(
    {
      id: "notes",
      name: "Notes",
      color: "#eab308",
      glyph: "N",
      permissions: ["cli.exec"],
    },
    appBundle,
    handler,
  );
  tapText("Shopping", 13);
  // Tap the title field (title1, 22), select all, retype.
  tapText("Shopping", 22);
  pressCtrl(30); // Ctrl+A
  type("Groceries");
  // The rename rides on save: the file is moved, then written.
  // The Ctrl+S also cancels the autosave the retype scheduled.
  pressCtrl(31); // Ctrl+S
  assert.equal(moves.length, 1, "one move for the rename");
  assert.ok(
    moves[0] === 'sevyn files move "/data/notes/Shopping" "/data/notes/Groceries"',
    "rename moved the file, moves=" + JSON.stringify(moves),
  );
  assert.ok(
    writes.some((w) => w.includes('"/data/notes/Groceries"')),
    "save wrote to the new path",
  );
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Groceries"), "renamed note listed");
  assert.ok(!texts.includes("Shopping"), "old name gone from the list");
  assert.ok(texts.includes("✓ Autosaved"), "chip Autosaved after the rename");

  // A rename onto a taken name is refused: no move, error shown,
  // the title reverts to the note's real name.
  tapText("Groceries", 22);
  pressCtrl(30); // Ctrl+A
  type("Todo");
  pressCtrl(31); // Ctrl+S
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.equal(moves.length, 1, "no move for the refused rename");
  assert.ok(
    texts.some((t) => t.includes('A note named "Todo" already exists.')),
    "collision reported",
  );
  assert.ok(texts.includes("Groceries"), "title reverted to the real name");
});

check("music (no permission): status line says not permitted", () => {
  const last = loadAs({
    id: "music",
    name: "Music",
    color: "#ec4899",
    glyph: "M",
    permissions: [],
  });
  const texts = textsOf(last);
  assert.ok(
    texts.some((t) => t.includes("not permitted")),
    "status line says not permitted",
  );
  assert.ok(
    !texts.some((t) => t.includes("87%")),
    "no live status leaks without the permission",
  );
});

check("music (status.read): live status line", () => {
  const last = loadAs({
    id: "music",
    name: "Music",
    color: "#ec4899",
    glyph: "M",
    permissions: ["status.read"],
  });
  const texts = textsOf(last);
  assert.ok(
    texts.some((t) => t.includes("87%")),
    "live battery in status line",
  );
  assert.ok(
    texts.some((t) => t.includes("Wi-Fi")),
    "live wifi in status line",
  );
});

// Tap a key by its label: find the text op, then the pressable rect
// containing its centre (keys are fontSize 20; the calculator
// display is 32, so the two never collide).
function tapText(label, fontSize) {
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  const text = present.ops.find(
    (o) => o.type === "text" && o.text === label && o.fontSize === fontSize,
  );
  assert.ok(text, `text ${JSON.stringify(label)} found`);
  const cx = text.x + text.w / 2;
  const cy = text.y + text.h / 2;
  const rect = present.ops.find(
    (o) =>
      o.type === "rect" &&
      o.nodeId != null &&
      o.nodeId >= 0 &&
      cx >= o.x &&
      cx < o.x + o.w &&
      cy >= o.y &&
      cy < o.y + o.h,
  );
  assert.ok(rect, `pressable for ${JSON.stringify(label)} found`);
  Sevyn._handlers.pointer({
    type: "button",
    x: cx,
    y: cy,
    button: 1,
    pressed: true,
    nodeId: rect.nodeId,
  });
}

// Tap an icon-only button by its staged asset: find the image op,
// then the pressable rect containing its centre (the same hit-test
// as tapText). The Music transport is icon-only, per the mockup,
// so its buttons are tapped this way.
function tapImage(asset) {
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  const image = present.ops.find((o) => o.type === "image" && o.asset === asset);
  assert.ok(image, `image ${JSON.stringify(asset)} found`);
  const cx = image.x + image.w / 2;
  const cy = image.y + image.h / 2;
  const rect = present.ops.find(
    (o) =>
      o.type === "rect" &&
      o.nodeId != null &&
      o.nodeId >= 0 &&
      cx >= o.x &&
      cx < o.x + o.w &&
      cy >= o.y &&
      cy < o.y + o.h,
  );
  assert.ok(rect, `pressable for image ${JSON.stringify(asset)} found`);
  Sevyn._handlers.pointer({
    type: "button",
    x: cx,
    y: cy,
    button: 1,
    pressed: true,
    nodeId: rect.nodeId,
  });
}

// Press the Browser's "+" new-tab button: the 28x28 rect in the
// toolbar band (the toolbar is the FIRST 44px row now — S2 removed
// the 40px title bar, and the 2026-12-07 redesign put the toolbar
// above the 36px tab strip, so the band is y 0..44 in e2e coords).
// Scoped to the toolbar band ONLY: the tab strip has its own "+"
// at the end (y ~48), and the toolbar's back/forward/share buttons
// are the same size, so the "+" is pinned as the RIGHTMOST 28x28
// rect in the band — it sits at the row's right end.
function tapPlus() {
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  const plus = present.ops
    .filter((o) => o.type === "rect" && o.w === 28 && o.h === 28 && o.y >= 0 && o.y < 44)
    .sort((a, b) => b.x - a.x)[0];
  assert.ok(plus, "the + button is rendered");
  Sevyn._handlers.pointer({
    type: "button",
    x: plus.x + plus.w / 2,
    y: plus.y + plus.h / 2,
    button: 1,
    pressed: true,
    nodeId: plus.nodeId,
  });
}

// Press a tab chip's close X: the 20x20 rect right of the tab's
// title text, in the same row.
function tapTabClose(title) {
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  const text = present.ops.find(
    (o) => o.type === "text" && o.text === title && o.fontSize === 13,
  );
  assert.ok(text, `tab ${JSON.stringify(title)} found`);
  const close = present.ops.find(
    (o) =>
      o.type === "rect" &&
      o.w === 20 &&
      o.h === 20 &&
      o.x > text.x + text.w &&
      Math.abs(o.y - text.y) < 20,
  );
  assert.ok(close, `close button for ${JSON.stringify(title)} found`);
  Sevyn._handlers.pointer({
    type: "button",
    x: close.x + close.w / 2,
    y: close.y + close.h / 2,
    button: 1,
    pressed: true,
    nodeId: close.nodeId,
  });
}

check("calculator: 2 + 3 = 5", () => {
  loadAs({
    id: "calculator",
    name: "Calculator",
    color: "#8b5cf6",
    glyph: "=",
    permissions: [],
  });
  tapText("2", 20);
  tapText("+", 20);
  tapText("3", 20);
  tapText("=", 20);
  const last = Sevyn._presents[Sevyn._presents.length - 1];
  assert.ok(
    last.ops.some((o) => o.type === "text" && o.text === "5" && o.fontSize === 32),
    "display reads 5",
  );
});

check("solitaire: table renders", () => {
  const last = loadAs(
    {
      id: "solitaire",
      name: "Solitaire",
      color: "#16a34a",
      glyph: "S",
      permissions: [],
    },
    solitaireBundle,
  );
  const texts = textsOf(last);
  assert.ok(texts.includes("Solitaire"), "title shown");
  assert.ok(texts.includes("New game"), "new game button shown");
  assert.ok(texts.includes("Draw"), "stock draw shown");
  assert.ok(texts.includes("Moves: 0"), "fresh game has 0 moves");
  for (const suit of ["♠", "♥", "♦", "♣"]) {
    assert.ok(texts.includes(suit), "foundation slot shows " + suit);
  }
});

check("solitaire: draw from stock, select a card, new game resets", () => {
  loadAs(
    {
      id: "solitaire",
      name: "Solitaire",
      color: "#16a34a",
      glyph: "S",
      permissions: [],
    },
    solitaireBundle,
  );
  const cardLabel = /^(A|K|Q|J|10|[2-9])[♠♥♦♣]$/;
  const countCards = () =>
    textsOf(Sevyn._presents[Sevyn._presents.length - 1]).filter((t) => cardLabel.test(t))
      .length;
  const before = countCards();
  tapText("Draw", 13);
  assert.equal(countCards(), before + 1, "one card appears in the waste");
  // Tap a face-up tableau card by its label: the status line names
  // the selection.
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  const card = present.ops.find(
    (o) => o.type === "text" && o.fontSize === 15 && cardLabel.test(o.text),
  );
  assert.ok(card, "a face-up card label is present");
  tapText(card.text, 15);
  const afterTap = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    afterTap.some((t) => t.includes("Selected: " + card.text)),
    "status names the selection",
  );
  tapText("New game", 15);
  const afterReset = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    afterReset.some((t) => t.includes("Moves: 0")),
    "new game resets the move count",
  );
});

check("calendar: current month shown", () => {
  const last = loadAs({
    id: "calendar",
    name: "Calendar",
    color: "#ef4444",
    glyph: "C",
    permissions: [],
  });
  const now = new Date();
  const month = now.toLocaleString("en-US", { month: "long" });
  const texts = textsOf(last);
  assert.ok(
    texts.some((t) => t.includes(month) && t.includes(String(now.getFullYear()))),
    `month title shows ${month} ${now.getFullYear()}`,
  );
  assert.ok(
    texts.some((t) => t === String(now.getDate())),
    "today is on the grid",
  );
});

// The template's Store screen is unreachable since P7 (the store
// id runs its own store.js); the installed-apps listing it used to
// serve is covered by the async Store checks at the end of this
// file, which drive the real Store against a canned catalog.

check("crash bundle throws during evaluation", () => {
  assert.throws(
    () => vm.runInThisContext(crashBundle, { filename: "crash.js" }),
    /intentional startup failure/,
  );
});

// --- M4 system apps ------------------------------------------------------
const SETTINGS_JSON =
  '{\n  "terminal.integrated.defaultProfile.linux": "sevyn",\n' +
  '  "terminal.integrated.profiles.linux": {\n' +
  '    "sevyn": { "path": "/usr/local/bin/sevyn" }\n  }\n}\n';

check("terminal: help on mount, typing runs sevyn commands", () => {
  const handler = (cmd) => {
    if (cmd === "sevyn shell status") return "0\nshell: running (pid 123)\n";
    if (cmd === "sevyn update status") return "0\nversion=1 channel=nightly active=A\n";
    if (cmd === "sevyn code status")
      return (
        "0\nrunning: yes\nserving: yes\nurl: http://127.0.0.1:8080\n" +
        "version: 4.105.0\nterminal-profile: sevyn\n" +
        "terminal-shell: /usr/local/bin/sevyn\n"
      );
    if (cmd === "sevyn files cat /root/.local/share/code-server/User/settings.json")
      return "0\n" + SETTINGS_JSON;
    if (cmd === "sevyn ai status")
      return "0\nselected=echo-ai backends=echo-ai,plan-ai god_mode=off\n";
    if (cmd === "sevyn ai ask launch files")
      return "0\nbackend=echo-ai allowed=1 denied=0 failed=0\n";
    return "0\n";
  };
  loadAs(
    {
      id: "terminal",
      name: "Terminal",
      color: "#111827",
      glyph: ">",
      permissions: ["cli.exec"],
    },
    terminalBundle,
    handler,
  );
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("No bash")),
    "static help shown on mount",
  );
  type("shell status");
  pressEnter();
  assert.ok(
    Sevyn._logs.includes("EXEC sevyn shell status"),
    "exec called, logs=" + JSON.stringify(Sevyn._logs),
  );
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("sevyn> shell status"), "command echoed");
  assert.ok(texts.includes("shell: running (pid 123)"), "command output shown");
  type("update status");
  pressEnter();
  assert.ok(
    Sevyn._logs.includes("TERMINAL update-status channel=nightly"),
    "update-status marker logged",
  );
  type("code status");
  pressEnter();
  assert.ok(
    Sevyn._logs.includes(
      "TERMINAL code-status running=yes serving=yes terminal-shell=/usr/local/bin/sevyn",
    ),
    "code-status marker logged",
  );
  type("files cat /root/.local/share/code-server/User/settings.json");
  pressEnter();
  assert.ok(
    Sevyn._logs.includes("TERMINAL settings-json defaultProfile=sevyn"),
    "settings-json marker logged",
  );
  type("ai status");
  pressEnter();
  assert.ok(
    Sevyn._logs.includes("TERMINAL ai-status selected=echo-ai god_mode=off"),
    "ai-status marker logged",
  );
  type("ai ask launch files");
  pressEnter();
  assert.ok(
    Sevyn._logs.includes("TERMINAL ai-ask allowed=1 denied=0"),
    "ai-ask marker logged",
  );
  // P2: the audit marker — the harness has no audit log, so the
  // count is 0, but the marker path is proven.
  type("ai audit");
  pressEnter();
  assert.ok(Sevyn._logs.includes("TERMINAL ai-audit lines=0"), "ai-audit marker logged");
});

check("terminal: without cli.exec the command is refused", () => {
  loadAs(
    {
      id: "notes",
      name: "Notes",
      color: "#eab308",
      glyph: "N",
      permissions: [],
    },
    terminalBundle,
    () => {
      throw new Error("exec must not reach the handler without cli.exec");
    },
  );
  type("shell status");
  pressEnter();
  const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("permission denied")),
    "refusal shown in the scrollback",
  );
});

check("terminal: Ctrl+C cancels the typed line, empty-prompt Ctrl+C is harmless", () => {
  loadAs(
    {
      id: "terminal",
      name: "Terminal",
      color: "#111827",
      glyph: ">",
      permissions: ["cli.exec"],
    },
    terminalBundle,
    (cmd) => {
      if (cmd === "sevyn shell status") return "0\nshell: running (pid 123)\n";
      return "0\n";
    },
  );
  // Clipboard sentinel: Ctrl+C in Terminal is interrupt, never copy.
  Sevyn.clipboardWrite("sentinel");
  type("shell status");
  pressCtrlC();
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.includes("sevyn> shell status^C"),
    "interrupted line echoed with ^C, texts=" + JSON.stringify(texts),
  );
  assert.ok(!texts.includes("shell status"), "input cleared by the interrupt");
  assert.equal(Sevyn.clipboardRead(), "sentinel", "Ctrl+C copied nothing");
  assert.ok(
    !Sevyn._logs.some((l) => l.startsWith("EXEC ")),
    "no command ran for the cancelled line",
  );
  // The prompt is fresh: a normal command still runs to completion.
  type("shell status");
  pressEnter();
  assert.ok(
    Sevyn._logs.includes("EXEC sevyn shell status"),
    "fresh command runs after the interrupt",
  );
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("shell: running (pid 123)"), "command output shown");
  // Ctrl+Shift+C copies the typed line; plain Ctrl+C stays interrupt.
  type("shell status");
  pressCtrlShiftC();
  assert.equal(
    Sevyn.clipboardRead(),
    "shell status",
    "Ctrl+Shift+C copied the typed line",
  );
  pressCtrlC(); // clear the line so the empty-prompt check below starts clean
  // Ctrl+C at an empty prompt: harmless — echoes ^C, runs nothing.
  const execsBefore = Sevyn._logs.filter((l) => l.startsWith("EXEC ")).length;
  pressCtrlC();
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("sevyn> ^C"), "empty-prompt interrupt echoed");
  assert.equal(
    Sevyn._logs.filter((l) => l.startsWith("EXEC ")).length,
    execsBefore,
    "empty-prompt Ctrl+C ran no command",
  );
  assert.equal(
    Sevyn.clipboardRead(),
    "shell status",
    "empty-prompt Ctrl+C copied nothing (clipboard still holds the copy)",
  );
});

// Passcode prompt (P4): `lock set-passcode` with no args cannot
// prompt through the exec bridge (stdin is /dev/null), so the
// Terminal drives the prompts itself — the CLI's prompts, the
// typed lines as secret input, then the argv form. The codes are
// fake test strings; they must never appear in the scrollback or
// the history file.
check("terminal: lock set-passcode prompts for the code, never echoes it", () => {
  let passcodeSet = false;
  const seen = [];
  const handler = (cmd) => {
    seen.push(cmd);
    if (cmd === "sevyn shell status") return "0\nshell: running (pid 123)\n";
    if (cmd === "sevyn lock status")
      return passcodeSet
        ? "0\npasscode: yes\nlocked: no\n"
        : "0\npasscode: no\nlocked: no\n";
    if (cmd.startsWith("sevyn lock set-passcode")) {
      passcodeSet = true;
      return "0\npasscode set\n";
    }
    if (cmd === "sevyn lock clear-passcode") {
      passcodeSet = false;
      return "0\npasscode cleared\n";
    }
    return "0\n";
  };
  loadAs(
    {
      id: "terminal",
      name: "Terminal",
      color: "#111827",
      glyph: ">",
      permissions: ["cli.exec"],
    },
    terminalBundle,
    handler,
  );
  // Fresh set: new + confirm, no current asked.
  type("lock set-passcode");
  pressEnter();
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("sevyn> lock set-passcode"), "command echoed");
  assert.ok(
    texts.some((t) => t.includes("Enter new passcode:")),
    "new-code prompt shown, texts=" + JSON.stringify(texts),
  );
  type("123456");
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t === "•".repeat(6)),
    "typed code masked in the input, texts=" + JSON.stringify(texts),
  );
  assert.ok(!texts.some((t) => t.includes("123456")), "typed code never echoed");
  pressEnter();
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Confirm new passcode:")),
    "confirm prompt shown, texts=" + JSON.stringify(texts),
  );
  assert.ok(
    !texts.some((t) => t.includes("123456")),
    "typed code never echoed at confirm",
  );
  type("123456");
  pressEnter();
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("passcode set"), "passcode set shown");
  assert.ok(
    seen.includes('sevyn lock set-passcode "123456" "123456"'),
    "prompt flow calls the argv form, seen=" + JSON.stringify(seen),
  );
  assert.ok(
    !seen.some((c) => c.startsWith("sevyn files write /data/terminal/.history")),
    "prompt flow leaves no history trace, seen=" + JSON.stringify(seen),
  );
  // Change: the current code is asked first, then new + confirm.
  type("lock set-passcode");
  pressEnter();
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Enter current passcode:")),
    "current-code prompt shown once set, texts=" + JSON.stringify(texts),
  );
  type("123456");
  pressEnter();
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Enter new passcode:")),
    "new-code prompt follows the current code",
  );
  type("654321");
  pressEnter();
  type("654321");
  pressEnter();
  assert.ok(
    seen.includes('sevyn lock set-passcode "123456" "654321" "654321"'),
    "change calls the 3-arg form, seen=" + JSON.stringify(seen),
  );
  assert.ok(
    !Sevyn._presents
      .flatMap((p) => textsOf(p))
      .some((t) => t.includes("123456") || t.includes("654321")),
    "no code in any scrollback",
  );
  // Ctrl+C aborts the prompt: the partial code is dropped, never
  // echoed, and the next line is a command again.
  type("lock set-passcode");
  pressEnter();
  type("999999");
  pressCtrlC();
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("sevyn> ^C"), "aborted prompt echoed as ^C");
  assert.ok(!texts.some((t) => t.includes("999999")), "aborted code never echoed");
  type("shell status");
  pressEnter();
  assert.ok(
    Sevyn._logs.includes("EXEC sevyn shell status"),
    "fresh command runs after the aborted prompt",
  );
  // The argv form typed directly runs — and is never history.
  type("lock set-passcode 111111 111111");
  pressEnter();
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("passcode set"), "direct argv form runs");
  const historyWrites = seen.filter((c) =>
    c.startsWith("sevyn files write /data/terminal/.history"),
  );
  assert.ok(
    historyWrites.length > 0,
    "history written for the plain command, seen=" + JSON.stringify(seen),
  );
  assert.ok(
    historyWrites.every((c) => !c.includes("111111") && !c.includes("123456")),
    "no code in the history file, writes=" + JSON.stringify(historyWrites),
  );
  assert.ok(
    historyWrites.some((c) => c.includes("shell status")),
    "the plain command is history, writes=" + JSON.stringify(historyWrites),
  );
});

check("terminal: scrollback line drag-selects and Ctrl+C copies it", () => {
  loadAs(
    {
      id: "terminal",
      name: "Terminal",
      color: "#111827",
      glyph: ">",
      permissions: ["cli.exec"],
    },
    terminalBundle,
    (cmd) => {
      if (cmd === "sevyn shell status") return "0\nshell: running (pid 123)\n";
      return "0\n";
    },
  );
  type("shell status");
  pressEnter();
  // The output line renders as selectable Text (fix 4d): its hit
  // rect is the transparent rect at the line's box. Char width comes
  // from the mock's measure at the body face (13pt, -0.08 tracking).
  const last = Sevyn._presents[Sevyn._presents.length - 1];
  const lineOp = last.ops.find(
    (o) => o.type === "text" && o.text === "shell: running (pid 123)",
  );
  assert.ok(lineOp, "output line rendered");
  const hit = last.ops.find(
    (o) =>
      o.type === "rect" &&
      o.color === "#00000000" &&
      o.x === lineOp.x &&
      o.y === lineOp.y,
  );
  assert.ok(hit, "scrollback line hit rect exists");
  const charW = Sevyn.measureText("x", 13, false, 0, 16, -0.08, false).width;
  const charX = (i) => lineOp.x + i * charW;
  const midY = lineOp.y + 8;
  // Drag over "running" ([7,14) of "shell: running (pid 123)").
  Sevyn.clipboardWrite("");
  Sevyn._handlers.pointer({
    type: "button",
    x: charX(7),
    y: midY,
    button: 0x110,
    pressed: true,
    nodeId: hit.nodeId,
  });
  Sevyn._handlers.pointer({ type: "motion", x: charX(14), y: midY, button: 0 });
  Sevyn._handlers.pointer({
    type: "button",
    x: charX(14),
    y: midY,
    button: 0x110,
    pressed: false,
  });
  const afterDrag = Sevyn._presents[Sevyn._presents.length - 1];
  assert.equal(
    afterDrag.ops.filter((o) => o.type === "rect" && o.color === "#3b82f680").length,
    1,
    "one highlight rect for the drag selection",
  );
  pressCtrlC();
  assert.equal(Sevyn.clipboardRead(), "running", "Ctrl+C copied the selection");
  // Right-click the same line outside the selection: whole-line
  // select + Copy menu, and the pick copies the whole line through
  // the renderer's menu chain.
  const opensBefore = Sevyn._openMenuCalls.length;
  Sevyn._handlers.pointer({
    type: "button",
    x: charX(20),
    y: midY,
    button: 0x111,
    pressed: true,
    nodeId: hit.nodeId,
  });
  assert.equal(Sevyn._openMenuCalls.length, opensBefore + 1, "Copy menu opened");
  assert.deepEqual(Sevyn._openMenuCalls[Sevyn._openMenuCalls.length - 1].items, [
    { id: "copy", label: "Copy" },
  ]);
  Sevyn.clipboardWrite("");
  Sevyn._handlers.menuPick({ menu: "inline", item: "copy" });
  assert.equal(
    Sevyn.clipboardRead(),
    "shell: running (pid 123)",
    "menu Copy copied the whole line",
  );
  // The interrupt sentinel still holds with no selection: Tab back to
  // the prompt (which also retires the selection), type, Ctrl+C.
  pressTab(1);
  type("shell status");
  pressCtrlC();
  const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("sevyn> shell status^C"), "interrupted line echoed with ^C");
  assert.equal(
    Sevyn.clipboardRead(),
    "shell: running (pid 123)",
    "plain Ctrl+C with no selection copied nothing",
  );
});

check("terminal: Up/Down recall history, persisted on disk across a restart", () => {
  // A fake /data filesystem for the history file: `files cat`
  // answers with the stored content (or fails when missing),
  // `files write` stores the payload, `files mkdir` always
  // succeeds. The payload is one double-quoted token; unquote it
  // the way the host's tokenizer does (\" -> ", \\ -> \).
  const fs = {};
  const handler = (cmd) => {
    if (cmd === "sevyn files cat /data/terminal/.history") {
      if (fs["/data/terminal/.history"] === undefined)
        return "1\nerror: cannot read /data/terminal/.history: No such file or directory\n";
      return "0\n" + fs["/data/terminal/.history"];
    }
    if (cmd === "sevyn files mkdir /data/terminal") return "0\ncreated /data/terminal\n";
    if (cmd.startsWith("sevyn files write /data/terminal/.history ")) {
      const quoted = cmd.slice("sevyn files write /data/terminal/.history ".length);
      const inner = quoted.replace(/^"/, "").replace(/"$/, "");
      fs["/data/terminal/.history"] =
        inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\") + "\n";
      return "0\nwrote " + fs["/data/terminal/.history"].length + " bytes\n";
    }
    if (cmd === "sevyn shell status") return "0\nshell: running (pid 123)\n";
    return "0\n";
  };
  const terminalApp = {
    id: "terminal",
    name: "Terminal",
    color: "#111827",
    glyph: ">",
    permissions: ["cli.exec"],
  };
  loadAs(terminalApp, terminalBundle, handler);
  // No history yet: Up does nothing, the prompt stays empty.
  pressUp();
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(!texts.includes("shell status"), "Up with no history recalls nothing");
  // Two commands, then Up/Up/Down walks them.
  type("shell status");
  pressEnter();
  type("update status");
  pressEnter();
  // Both saves reached the file, oldest first, separator-joined.
  assert.equal(
    fs["/data/terminal/.history"],
    "shell status\u001fupdate status\n",
    "history file holds both commands, oldest first",
  );
  pressUp();
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("update status"), "first Up recalls the newest command");
  pressUp();
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("shell status"), "second Up recalls the older command");
  pressUp(); // already at the oldest: stays
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("shell status"), "Up past the oldest stays there");
  pressDown();
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("update status"), "Down moves back toward the newest");
  pressDown(); // past the newest: the fresh line comes back (empty)
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    !texts.includes("update status") && !texts.includes("shell status"),
    "Down past the newest restores the fresh line",
  );
  // Submitting a recalled command keeps it in history (no duplicate).
  pressUp();
  pressEnter();
  assert.equal(
    fs["/data/terminal/.history"],
    "shell status\u001fupdate status\n",
    "re-submitting the recalled command adds no duplicate",
  );
  // Restart: a fresh mount loads the on-disk history, and Up recalls it.
  loadAs(terminalApp, terminalBundle, handler);
  pressUp();
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.includes("update status"),
    "after a restart, Up recalls the saved history",
  );
});

// Text drag (gap unit 16, audit #19): a press inside a selection and
// a drag within the window moves the text — here, "world" from the end
// of the typed line to the front of the same prompt. The Terminal's
// input is a controlled input (value + onChangeText), so this proves
// the drag integrates with the app's own state, not just the
// renderer's test fixtures.
check("terminal: dragging a selected word to the front of the prompt moves it", () => {
  loadAs(
    {
      id: "terminal",
      name: "Terminal",
      color: "#111827",
      glyph: ">",
      permissions: ["cli.exec"],
    },
    terminalBundle,
    () => "0\n",
  );
  type("hello world");
  // Shift+Left x5 — select "world" ([6,11]).
  for (let i = 0; i < 5; i++) {
    Sevyn._handlers.key({ key: 105, pressed: true, shift: true });
  }
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  const hit = present.ops.find(
    (o) => o.type === "rect" && o.color === "#1F2937" && o.h === 28,
  );
  assert.ok(hit, "terminal input rect found");
  const midY = hit.y + 14;
  // Press in the middle of "world" (chars are ~8.25px at fontSize 15,
  // so x+70 is inside [6,11] with either padding), drag past the
  // threshold, then to the front of the input, and release.
  Sevyn._handlers.pointer({
    type: "button",
    x: hit.x + 70,
    y: midY,
    button: 1,
    pressed: true,
    nodeId: hit.nodeId,
  });
  Sevyn._handlers.pointer({
    type: "motion",
    x: hit.x + 90,
    y: midY,
    button: 0,
    pressed: false,
  });
  Sevyn._handlers.pointer({
    type: "motion",
    x: hit.x + 2,
    y: midY,
    button: 0,
    pressed: false,
  });
  Sevyn._handlers.pointer({
    type: "button",
    x: hit.x + 2,
    y: midY,
    button: 1,
    pressed: false,
    nodeId: hit.nodeId,
  });
  const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.includes("worldhello "),
    "word moved to the front of the prompt, texts=" + JSON.stringify(texts),
  );
  assert.ok(!texts.includes("hello world"), "source word is gone from its old position");
  assert.deepEqual(
    Sevyn._startTextDragCalls,
    [],
    "the move stayed inside the window — no compositor handoff",
  );
});

// Two-pane redesign: the sections live in sidebar panes now, so
// this check tours the panes (tap the nav row, assert the pane)
// before driving the channel switch and the AI swap. The default
// pane is Wi-Fi.
check("settings: channel switch applies and logs", () => {
  let channel = "nightly";
  let aiSelected = "echo-ai";
  const handler = (cmd) => {
    if (cmd === "sevyn update status")
      return `0\nversion=1 channel=${channel} active=A\n`;
    if (cmd === "sevyn update channel stable") {
      channel = "stable";
      return "0\n";
    }
    if (cmd === "sevyn update channel nightly") {
      channel = "nightly";
      return "0\n";
    }
    if (cmd === "sevyn ai list")
      return `0\nselected=${aiSelected} backends=echo-ai,plan-ai\n`;
    if (cmd === "sevyn ai select plan-ai") {
      aiSelected = "plan-ai";
      return "0\nselected plan-ai\n";
    }
    if (cmd === "sevyn ai select echo-ai") {
      aiSelected = "echo-ai";
      return "0\nselected echo-ai\n";
    }
    if (cmd === "sevyn code status")
      return "0\nrunning: yes\nserving: yes\nversion: 4.105.0\nterminal-shell: /usr/local/bin/sevyn\n";
    if (cmd === "sevyn ai relay status")
      return "0\nrelay agent: disabled\nagent: not running\npaired: unpaired\ndaemon relay: off\n";
    return "0\n";
  };
  loadAs(
    {
      id: "settings",
      name: "Settings",
      color: "#6b7280",
      glyph: "S",
      permissions: ["cli.exec"],
    },
    settingsBundle,
    handler,
  );
  // Default pane is Wi-Fi.
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Wi-Fi"), "wifi pane shown by default");
  assert.ok(texts.includes("Scan"), "wifi scan button shown");
  assert.ok(texts.includes("Not connected"), "wifi status shown");
  // About: the harness handler returns nothing for the DMI/proc
  // reads, so every field degrades to Unknown — never blank.
  tapText("About This SevynOS", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("About This SevynOS"), "about pane shown");
  assert.ok(texts.includes("Unknown"), "about fields degrade to Unknown");
  // Update channel.
  tapText("Update Channel", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Channel: nightly"), "current channel shown");
  // Sevyn Code diagnostics sub-pane.
  tapText("Sevyn Code", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("running: yes")),
    "code status shown",
  );
  // AI assistant.
  tapText("AI Assistant", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("AI: echo-ai"), "current AI shown");
  assert.ok(texts.includes("echo-ai"), "echo-ai button shown");
  assert.ok(texts.includes("plan-ai"), "plan-ai button shown");
  // AI relay (off in the harness — the e2e handler does not cover
  // `tailscale status`, so it returns "0\n" and the relay reads off),
  // with the join form.
  tapText("AI Relay", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("AI Relay"), "relay pane shown");
  assert.ok(texts.includes("Relay: off"), "relay off shown");
  assert.ok(texts.includes("Join tailnet"), "relay join button shown");
  // Relay agent (disabled in the harness — the stub above returns
  // agent disabled / unpaired / session off), with its toggle and
  // Forget button.
  tapText("Relay Agent", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Relay Agent"), "relay agent pane shown");
  assert.ok(texts.includes("Relay agent: disabled"), "relay agent status shown");
  assert.ok(texts.includes("Forget this pairing"), "relay agent forget shown");
  // Power.
  tapText("Power", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Power"), "power pane shown");
  assert.ok(texts.includes("Shut Down"), "power shut down button shown");
  assert.ok(texts.includes("Restart"), "power restart button shown");
  // Date & Time.
  tapText("Date & Time", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Date & Time"), "date & time pane shown");
  assert.ok(texts.includes("Sync Now"), "time sync button shown");
  // Sound (the volume read is async, so the harness shows the
  // reading state) and the honest placeholders.
  tapText("Sound", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Sound"), "sound pane shown");
  assert.ok(texts.includes("Reading volume…"), "sound reading state shown");
  tapText("Notifications", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.includes("Notifications are not available yet."),
    "notifications placeholder shown",
  );
  tapText("Privacy & Security", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  // P4 passcode: the pane has backing now (the stub answers
  // nothing for `sevyn lock status`, so the state reads unknown).
  assert.ok(texts.includes("Passcode: could not be read"), "passcode pane shown");
  assert.ok(texts.includes("Set passcode"), "set passcode button shown");
  tapText("Accessibility", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.includes("Accessibility is not available yet."),
    "accessibility placeholder shown",
  );
  // Focus order (two-pane: the sidebar search + 16 nav rows sit
  // before the content pane): from the Update Channel row — Sevyn
  // Code, Wi-Fi, AI Relay, AI Assistant, Relay Agent, AI Activity,
  // Appearance, Displays, Power, Sound, Notifications, Privacy &
  // Security, Accessibility, Nightly, Stable — 15 Tabs to Stable.
  // The tap focuses the row, so the count starts there.
  tapText("Update Channel", 13);
  pressTab(15); // Sevyn Code … Stable
  pressEnter();
  assert.ok(
    Sevyn._logs.includes("SETTINGS channel=stable"),
    "channel apply logged, logs=" + JSON.stringify(Sevyn._logs),
  );
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Channel: stable"), "new channel shown");
  assert.ok(
    texts.some((t) => t.includes("Channel set to stable.")),
    "confirmation shown",
  );
  // Back to Nightly: click the Nightly segment directly instead of
  // Tab-wrapping (M4.5 — counting Tabs across the wrap is fragile).
  // The tap focuses Nightly.
  tapText("Nightly", 15);
  assert.ok(Sevyn._logs.includes("SETTINGS channel=nightly"), "channel switched back");
  // Swap the AI through the same Settings surface: tap the AI
  // Assistant row, then Tab from it — Relay Agent, AI Activity,
  // Appearance, Displays, Power, Sound, Notifications, Privacy &
  // Security, Accessibility, echo-ai, plan-ai — 11 Tabs.
  tapText("AI Assistant", 13);
  pressTab(11);
  pressEnter();
  assert.ok(
    Sevyn._logs.includes("SETTINGS ai=plan-ai"),
    "AI select logged, logs=" + JSON.stringify(Sevyn._logs),
  );
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("AI: plan-ai"), "new AI shown");
  assert.ok(
    texts.some((t) => t.includes("AI set to plan-ai.")),
    "AI confirmation shown",
  );
});

// Clipboard (gap unit 2): the known hit from the audit — the masked
// Muse API key field accepts a pasted key. The mock clipboard stands
// in for another app's copy: the key arrives through the host
// clipboard (Sevyn.clipboardRead), not the keyboard, and the save
// path proves the pasted value — not a typed one — reaches the
// backend. (The key itself is a fake test string.)
check("settings: paste a Muse API key with Ctrl+V, save it", () => {
  const seen = [];
  const handler = (cmd) => {
    seen.push(cmd);
    if (cmd === "sevyn update status") return "0\nversion=1 channel=nightly active=A\n";
    // muse-ai is installed here so its P9f key entry renders — the
    // harness doubles echo-ai/plan-ai have no key entry.
    if (cmd === "sevyn ai list")
      return "0\nselected=echo-ai backends=echo-ai,plan-ai,muse-ai\n";
    if (cmd === "sevyn code status")
      return "0\nrunning: yes\nserving: yes\nversion: 4.105.0\nterminal-shell: /usr/local/bin/sevyn\n";
    if (cmd === "sevyn ai relay status")
      return "0\nrelay agent: disabled\nagent: not running\npaired: unpaired\ndaemon relay: off\n";
    return "0\n";
  };
  loadAs(
    {
      id: "settings",
      name: "Settings",
      color: "#6b7280",
      glyph: "S",
      permissions: ["cli.exec"],
    },
    settingsBundle,
    handler,
  );
  Sevyn.clipboardWrite("<redacted>");
  // The key entry lives in the AI Assistant pane now: tap the nav
  // row first, then tap the Muse key input by its placeholder (M4.5
  // — counting Tabs is fragile; P9f moved keys to one entry per
  // provider backend, and the harness doubles have no key entry, so
  // the old 9-Tab walk lands on the God toggle instead). The
  // placeholder renders at body 13, the input's own size.
  tapText("AI Assistant", 13);
  tapText("Muse API key", 13);
  Sevyn._handlers.key({ key: 47, pressed: true, ctrl: true }); // Ctrl+V
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t === "•".repeat(10)),
    "pasted key shown masked (10 bullets), texts=" + JSON.stringify(texts),
  );
  pressTab(1); // Save key
  pressEnter();
  assert.ok(
    seen.includes('sevyn files write /tmp/muse-key.tmp "<redacted>"'),
    "pasted key written to the temp file, seen=" + JSON.stringify(seen),
  );
  assert.ok(
    seen.includes("sevyn ai key --backend muse --file /tmp/muse-key.tmp"),
    "key handed to sevyn ai key --backend muse --file",
  );
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Muse API key saved.")),
    "save confirmed",
  );
});

// Passcode (P4): set, change and clear through the argv form —
// the same backend the Terminal app calls. The codes are fake
// test strings; the pane never shows them (secureTextEntry) and
// the audit line carries only set/changed/cleared.
check("settings: passcode set, change and clear through the argv form", () => {
  let passcodeSet = false;
  const seen = [];
  const handler = (cmd) => {
    seen.push(cmd);
    if (cmd === "sevyn update status") return "0\nversion=1 channel=nightly active=A\n";
    if (cmd === "sevyn ai list")
      return "0\nselected=echo-ai backends=echo-ai,plan-ai,muse-ai\n";
    if (cmd === "sevyn code status")
      return "0\nrunning: yes\nserving: yes\nversion: 4.105.0\nterminal-shell: /usr/local/bin/sevyn\n";
    if (cmd === "sevyn ai relay status")
      return "0\nrelay agent: disabled\nagent: not running\npaired: unpaired\ndaemon relay: off\n";
    if (cmd === "sevyn lock status")
      return passcodeSet
        ? "0\npasscode: yes\nlocked: no\n"
        : "0\npasscode: no\nlocked: no\n";
    if (cmd.startsWith("sevyn lock set-passcode")) {
      passcodeSet = true;
      return "0\npasscode set\n";
    }
    if (cmd === "sevyn lock clear-passcode") {
      passcodeSet = false;
      return "0\npasscode cleared\n";
    }
    return "0\n";
  };
  loadAs(
    {
      id: "settings",
      name: "Settings",
      color: "#6b7280",
      glyph: "S",
      permissions: ["cli.exec"],
    },
    settingsBundle,
    handler,
  );
  tapText("Privacy & Security", 13);
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Passcode: not set"), "unset status shown");
  // Mismatch first: the local check catches it before any exec.
  tapText("New passcode", 13);
  type("123456");
  tapText("Confirm passcode", 13);
  type("654321");
  tapText("Set passcode", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("The new passcodes do not match.")),
    "mismatch error shown, texts=" + JSON.stringify(texts),
  );
  assert.ok(
    !seen.some((c) => c.includes("lock set-passcode")),
    "mismatch never reaches the CLI, seen=" + JSON.stringify(seen),
  );
  // The real set: masked in the field, argv form on the wire.
  tapText("New passcode", 13);
  type("123456");
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t === "•".repeat(6)),
    "typed code shown masked, texts=" + JSON.stringify(texts),
  );
  tapText("Confirm passcode", 13);
  type("123456");
  tapText("Set passcode", 13);
  assert.ok(
    seen.includes('sevyn lock set-passcode "123456" "123456"'),
    "set calls the argv form, seen=" + JSON.stringify(seen),
  );
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Passcode set.")),
    "set confirmed, texts=" + JSON.stringify(texts),
  );
  assert.ok(texts.includes("Passcode: set"), "status re-read after set");
  assert.ok(
    Sevyn._logs.includes("SETTINGS passcode=set"),
    "set logged without the code, logs=" + JSON.stringify(Sevyn._logs),
  );
  // Change flow: the current field appears once a code is set.
  assert.ok(texts.includes("Current passcode"), "current field shown once set");
  tapText("Current passcode", 13);
  type("123456");
  tapText("New passcode", 13);
  type("654321");
  tapText("Confirm passcode", 13);
  type("654321");
  tapText("Change passcode", 13);
  assert.ok(
    seen.includes('sevyn lock set-passcode "123456" "654321" "654321"'),
    "change calls the 3-arg form, seen=" + JSON.stringify(seen),
  );
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Passcode changed.")),
    "change confirmed, texts=" + JSON.stringify(texts),
  );
  assert.ok(
    Sevyn._logs.includes("SETTINGS passcode=changed"),
    "change logged without the code",
  );
  // Clear flow: two-step confirm, then the record is gone.
  tapText("Turn Off Passcode", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Turning off the passcode means")),
    "clear confirm dialog shown, texts=" + JSON.stringify(texts),
  );
  tapText("Turn Off", 13);
  assert.ok(
    seen.includes("sevyn lock clear-passcode"),
    "clear called, seen=" + JSON.stringify(seen),
  );
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Passcode turned off.")),
    "clear confirmed, texts=" + JSON.stringify(texts),
  );
  assert.ok(texts.includes("Passcode: not set"), "status re-read after clear");
  assert.ok(
    Sevyn._logs.includes("SETTINGS passcode=cleared"),
    "clear logged without the code",
  );
});

check("settings: wallpaper style + color apply and log", () => {
  let channel = "nightly";
  let aiSelected = "echo-ai";
  let wallpaperStyle = "default";
  let wallpaperColor = "#090b11";
  const handler = (cmd) => {
    if (cmd === "sevyn update status")
      return `0\nversion=1 channel=${channel} active=A\n`;
    if (cmd === "sevyn ai list")
      return `0\nselected=${aiSelected} backends=echo-ai,plan-ai\n`;
    if (cmd === "sevyn code status")
      return "0\nrunning: yes\nserving: yes\nversion: 4.105.0\\nterminal-shell: /usr/local/bin/sevyn\\n";
    if (cmd === "sevyn settings get wallpaperStyle")
      return `0\nwallpaperStyle=${wallpaperStyle}\n`;
    if (cmd === "sevyn settings get wallpaperColor")
      return `0\nwallpaperColor=${wallpaperColor}\n`;
    if (cmd.startsWith("sevyn settings set wallpaperStyle ")) {
      wallpaperStyle = cmd.slice("sevyn settings set wallpaperStyle ".length);
      return "0\n";
    }
    if (cmd.startsWith("sevyn settings set wallpaperColor ")) {
      wallpaperColor = cmd.slice("sevyn settings set wallpaperColor ".length);
      return "0\n";
    }
    return "0\n";
  };
  loadAs(
    {
      id: "settings",
      name: "Settings",
      color: "#6b7280",
      glyph: "S",
      permissions: ["cli.exec"],
    },
    settingsBundle,
    handler,
  );
  // The wallpaper styles live in the Appearance pane now.
  tapText("Appearance", 13);
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Appearance"), "appearance pane shown");
  assert.ok(texts.includes("Default"), "default style button shown");
  assert.ok(texts.includes("Solid"), "solid style button shown");
  assert.ok(texts.includes("Cosmic"), "cosmic style button shown");
  assert.ok(texts.includes("Minimal"), "minimal style button shown");
  assert.ok(texts.includes("macOS"), "macos style button shown");
  assert.ok(texts.includes("macOS Light"), "macos-light style button shown");
  assert.ok(texts.includes("Frost"), "frost style button shown");
  assert.ok(texts.includes("Glow"), "glow style button shown");
  assert.ok(
    texts.some((t) => t.includes("Uploading your own photo is not supported yet")),
    "no-custom-image note shown under the Appearance intro",
  );
  // Focus order (harness, backends=echo-ai,plan-ai): the style
  // cards are consecutive focusables — Default, Solid, Cosmic,
  // Minimal, macOS, macOS Light, Frost, Glow — and the colour
  // swatches join only once solid is picked, after Glow and before
  // the accent swatches. Click Default directly (M4.5 robust
  // locator): the style label is title3 (15pt). The tap focuses
  // Default, so the Tab below still reaches Solid.
  tapText("Default", 15);
  assert.ok(
    Sevyn._logs.includes("SETTINGS wallpaperStyle=default"),
    "style apply logged, logs=" + JSON.stringify(Sevyn._logs),
  );
  pressTab(1); // Solid
  pressEnter();
  assert.ok(Sevyn._logs.includes("SETTINGS wallpaperStyle=solid"), "solid style logged");
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Color: Sevyn Night")),
    "current color shown once solid is picked",
  );
  // Swatches join the focus order after Glow: Solid -> Cosmic ->
  // Minimal -> macOS -> macOS Light -> Frost -> Glow -> Sevyn Night -> Slate.
  pressTab(8);
  pressEnter();
  assert.ok(
    Sevyn._logs.includes("SETTINGS wallpaperColor=#1E293B"),
    "color apply logged, logs=" + JSON.stringify(Sevyn._logs),
  );
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Color: Slate")),
    "new color shown",
  );
  assert.ok(
    texts.some((t) => t.includes("Applies when Settings closes.")),
    "applies-on-close note shown",
  );
});

// P2 facelift foundation: Settings → Appearance has a Light/Dark
// mode switch onto the one `mode` setting (the same setting the
// shell reads and the Control Center writes). Tapping Light writes
// `sevyn settings set mode light` and the pane shows the mode
// in effect; tapping Dark writes it back.
check("settings: appearance mode switch writes the mode setting", () => {
  let mode = "dark";
  const handler = (cmd) => {
    if (cmd === "sevyn update status") return "0\nversion=1 channel=nightly active=A\n";
    if (cmd === "sevyn ai list") return "0\nselected=echo-ai backends=echo-ai,plan-ai\n";
    if (cmd === "sevyn code status")
      return "0\nrunning: yes\nserving: yes\nversion: 4.105.0\\nterminal-shell: /usr/local/bin/sevyn\\n";
    if (cmd === "sevyn settings get mode") return `0\nmode=${mode}\n`;
    if (cmd.startsWith("sevyn settings set mode ")) {
      mode = cmd.slice("sevyn settings set mode ".length);
      return "0\n";
    }
    return "0\n";
  };
  loadAs(
    {
      id: "settings",
      name: "Settings",
      color: "#6b7280",
      glyph: "S",
      permissions: ["cli.exec"],
    },
    settingsBundle,
    handler,
  );
  // The mode switch lives in the Appearance pane now.
  tapText("Appearance", 13);
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Mode: Dark"), "current mode shown");
  assert.ok(texts.includes("Light"), "Light pill shown");
  assert.ok(texts.includes("Dark"), "Dark pill shown");
  // Click Light directly (M4.5 robust locator): the segment label
  // is title3 (15pt). The tap focuses Light, so the Tab below
  // still reaches Dark.
  tapText("Light", 15);
  assert.ok(
    Sevyn._logs.includes("SETTINGS mode=light"),
    "mode apply logged, logs=" + JSON.stringify(Sevyn._logs),
  );
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Mode: Light"), "new mode shown");
  assert.ok(
    texts.some((t) => t.includes("Mode set to light.")),
    "confirmation shown",
  );
  pressTab(1); // Dark
  pressEnter();
  assert.ok(
    Sevyn._logs.includes("SETTINGS mode=dark"),
    "mode switched back, logs=" + JSON.stringify(Sevyn._logs),
  );
});

// Displays (HDMI P5): the pane lists the arrangement buttons
// (Mirror / Extend) and both outputs with their modes; tapping
// Extend arms extend mode live and persists the pref, and tapping
// a secondary's mode applies it live and remembers it. The mock's
// display status starts mirrored with SEVYN-1 (built-in) and
// SEVYN-2 (external, 1920x1080 + 1280x720).
check("settings: displays mirror/extend + per-output mode", () => {
  // Reset the mock's display status (the mock is shared across the
  // file, so an earlier check could have left it extended).
  const secondary = Sevyn._displayStatus.outputs.find((o) => o.name === "SEVYN-2");
  Sevyn._displayStatus.mode = "mirror";
  Sevyn._displayStatus.side = "right";
  if (secondary) {
    secondary.mode_w = 1920;
    secondary.mode_h = 1080;
  }
  Sevyn._setDisplayModeCalls = [];
  Sevyn._setDisplayOutputCalls = [];
  let displayMode = "mirror";
  let displaySide = "right";
  let displayOutputs = "";
  const handler = (cmd) => {
    if (cmd === "sevyn update status") return "0\nversion=1 channel=nightly active=A\n";
    if (cmd === "sevyn ai list") return "0\nselected=echo-ai backends=echo-ai,plan-ai\n";
    if (cmd === "sevyn code status")
      return "0\nrunning: yes\nserving: yes\nversion: 4.105.0\\nterminal-shell: /usr/local/bin/sevyn\\n";
    if (cmd === "sevyn settings get displayMode")
      return `0\ndisplayMode=${displayMode}\n`;
    if (cmd === "sevyn settings get displaySide")
      return `0\ndisplaySide=${displaySide}\n`;
    if (cmd === "sevyn settings get displayOutputs")
      return `0\ndisplayOutputs=${displayOutputs}\n`;
    if (cmd.startsWith("sevyn settings set displayMode ")) {
      displayMode = cmd.slice("sevyn settings set displayMode ".length);
      return "0\n";
    }
    if (cmd.startsWith("sevyn settings set displaySide ")) {
      displaySide = cmd.slice("sevyn settings set displaySide ".length);
      return "0\n";
    }
    if (cmd.startsWith("sevyn settings set displayOutputs ")) {
      displayOutputs = cmd.slice("sevyn settings set displayOutputs ".length);
      return "0\n";
    }
    return "0\n";
  };
  loadAs(
    {
      id: "settings",
      name: "Settings",
      color: "#6b7280",
      glyph: "S",
      permissions: ["cli.exec"],
    },
    settingsBundle,
    handler,
  );
  // The displays live in their own pane now.
  tapText("Displays", 13);
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Displays"), "displays pane shown");
  assert.ok(texts.includes("Mirror"), "mirror button shown");
  assert.ok(texts.includes("Extend"), "extend button shown");
  assert.ok(
    texts.some((t) => t.includes("SEVYN-1")),
    "primary output shown",
  );
  assert.ok(
    texts.some((t) => t.includes("SEVYN-2")),
    "secondary output shown",
  );
  assert.ok(texts.includes("1920x1080 ★"), "secondary preferred mode shown");
  assert.ok(texts.includes("1280x720"), "secondary lower mode shown");
  assert.ok(
    texts.some((t) => t.includes("mode is fixed")),
    "primary read-only note shown",
  );
  // Extend: the live mode flips, the pref persists, and the side
  // picker appears.
  tapText("Extend", 15);
  assert.ok(
    Sevyn._setDisplayModeCalls.some((c) => c[0] === "extend" && c[1] === "right"),
    "extend applied live with the remembered side",
  );
  assert.strictEqual(displayMode, "extend", "extend pref persisted");
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Left"), "side picker appears in extend");
  assert.ok(texts.includes("Right"), "right side button shown");
  // A secondary mode: applied live and remembered.
  tapText("1280x720", 15);
  assert.ok(
    Sevyn._setDisplayOutputCalls.some(
      (c) => c[0] === "SEVYN-2" && c[1] === 1280 && c[2] === 720,
    ),
    "1280x720 applied live to SEVYN-2",
  );
  assert.strictEqual(displayOutputs, "SEVYN-2=1280x720", "per-output mode remembered");
  assert.ok(
    Sevyn._logs.includes("SETTINGS displayOutput SEVYN-2=1280x720"),
    "output apply logged",
  );
});

// Phase 2: the relay-agent pairing dialog renders while a pending
// pairing exists (peer fingerprint short form + pairing code +
// Confirm / Dismiss), the agent banner names the enabled agent, and
// an audit line carrying via=relay shows the "remote" badge. The
// audit lines live in the AI Activity pane now, so the badge is
// asserted there. No Tab presses here — the dialog buttons exist
// only while open, so they never shift the focus count proven above.
check("settings: relay agent pairing dialog + remote audit badge", () => {
  const handler = (cmd) => {
    if (cmd === "sevyn update status") return "0\nversion=1 channel=nightly active=A\n";
    if (cmd === "sevyn ai list") return "0\nselected=echo-ai backends=echo-ai,plan-ai\n";
    if (cmd === "sevyn ai status")
      return "0\nselected=echo-ai backends=echo-ai,plan-ai god_mode=off\n";
    if (cmd === "sevyn code status")
      return "0\nrunning: yes\nserving: yes\nversion: 4.105.0\nterminal-shell: /usr/local/bin/sevyn\n";
    if (cmd === "sevyn ai relay status")
      return (
        "0\nrelay agent: enabled\nagent: running (pid 1234)\n" +
        "fingerprint: abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789\n" +
        "paired: unpaired\npairing: pending abcdef0123456789 code 1a2b3c\ndaemon relay: idle\n"
      );
    if (cmd === "sevyn ai audit 5")
      return "0\n2026-11-25T10:00:00Z muse-ai -> SESSION god_mode=off via=relay task=read\n";
    return "0\n";
  };
  loadAs(
    {
      id: "settings",
      name: "Settings",
      color: "#6b7280",
      glyph: "S",
      permissions: ["cli.exec"],
    },
    settingsBundle,
    handler,
  );
  tapText("Relay Agent", 13);
  const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Relay Agent"), "relay agent pane shown");
  assert.ok(
    texts.includes("Relay agent: enabled — unpaired — session idle"),
    "relay agent status shown",
  );
  assert.ok(
    texts.some((t) => t.includes("Relay agent is ON")),
    "relay agent banner shown",
  );
  assert.ok(texts.includes("Peer: abcdef0123456789"), "pending peer shown");
  assert.ok(texts.includes("Pairing code: 1a2b3c"), "pairing code shown");
  assert.ok(texts.includes("Confirm"), "pairing confirm shown");
  assert.ok(texts.includes("Dismiss"), "pairing dismiss shown");
  tapText("AI Activity", 13);
  const activityTexts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    activityTexts.some((t) => t.includes("via=relay") && t.includes("remote")),
    "remote badge shown on relay audit line",
  );
});

check("files: lists a real directory, navigates into it", () => {
  const handler = (cmd) => {
    // P2 facelift: Files reads the mode on mount — the checks
    // stage light, so the light-mode pins below (body #f9fafb,
    // selection tint) hold. Dark renders the same tree from the
    // dark pair.
    if (cmd === "sevyn settings get mode") return "0\nmode=light\n";
    if (cmd === 'sevyn files list "/data"')
      return "0\nd m4-files-test\nf slot-state.json\n";
    if (cmd === 'sevyn files list "/data/m4-files-test"') return "0\nf hello.txt\n";
    if (cmd === "sevyn files volumes")
      return "0\n/\tInternal Drive\t0\t1000000\t500000\n";
    if (cmd === "sevyn files clipboard") return "0\nempty\n";
    return "1\nerror: no such directory\n";
  };
  loadAs(
    {
      id: "files",
      name: "Files",
      color: "#3b82f6",
      glyph: "F",
      permissions: ["cli.exec"],
    },
    filesBundle,
    handler,
  );
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("/"), "root breadcrumb shown");
  assert.ok(texts.includes("data"), "current-folder breadcrumb shown");
  assert.ok(
    texts.some((t) => t.includes("m4-files-test")),
    "directory entry shown",
  );
  assert.ok(texts.includes("slot-state.json"), "file entry shown");
  assert.ok(Sevyn._logs.includes("FILES listed /data (2)"), "initial listing logged");
  // Focus order: [/, data, Search, View toggle, Info, Home,
  // Internal Drive, .., m4-files-test, slot-state.json] — the
  // breadcrumbs + search + toggles and the Favorites/Devices
  // sidebar sit before the listing, so m4-files-test is the ninth
  // Tab from no-focus (files are pressable now, so slot-state.json
  // is tenth). The first Enter selects the directory; the second
  // opens it (tap-to-select, tap-again-to-open).
  pressTab(9);
  pressEnter();
  pressEnter();
  assert.ok(
    Sevyn._logs.includes("FILES listed /data/m4-files-test (1)"),
    "navigation listing logged, logs=" + JSON.stringify(Sevyn._logs),
  );
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("m4-files-test"), "breadcrumb shows the current folder");
  assert.ok(texts.includes("hello.txt"), "file inside shown");
});

// The rect of a grid cell, found from its label text (the cell is
// the smallest hit rect over the label's centre — the icon tile
// sits above the label, the wrapper emits no rect).
function gridCellRect(name) {
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  // The selection header titles the selection with the same name and
  // renders before the grid, so the bare find() returned the header
  // title (no hit rect there) once a cell was selected — the cell
  // label is the last match (the rename dialog's button below uses
  // the same last-match rule for duplicate labels). Pre-existing
  // failure on main.
  const matches = present.ops.filter((o) => o.type === "text" && o.text === name);
  const text = matches[matches.length - 1];
  assert.ok(text, `grid cell text ${JSON.stringify(name)} found`);
  const cx = text.x + text.w / 2;
  const cy = text.y + text.h / 2;
  const rect = smallestRectAt(cx, cy);
  return { rect, cx, cy };
}

// Files grid view (macOS-look program): the toolbar toggle flips
// list → grid, the choice persists through `sevyn settings set
// filesView`, and a fresh mount reads it back as grid — same entries
// as 96×108 icon cells, the ".." cell first, same
// select-again-to-open navigation, selection in the accent tint.
check("files: grid toggle switches to icon cells and persists", () => {
  let view = "list";
  const sets = [];
  const handler = (cmd) => {
    // P2 facelift: Files reads the mode on mount — the checks
    // stage light, so the light-mode pins below (body #f9fafb,
    // selection tint) hold. Dark renders the same tree from the
    // dark pair.
    if (cmd === "sevyn settings get mode") return "0\nmode=light\n";
    if (cmd === "sevyn settings get filesView") return "0\nfilesView=" + view + "\n";
    if (cmd === "sevyn settings get accent") return "0\naccent=violet\n";
    if (cmd.startsWith("sevyn settings set filesView ")) {
      view = cmd.slice("sevyn settings set filesView ".length);
      sets.push(cmd);
      return "0\nfilesView=" + view + "\n";
    }
    if (cmd === 'sevyn files list "/data"')
      return "0\nd m4-files-test\nf slot-state.json\n";
    if (cmd === 'sevyn files list "/data/m4-files-test"') return "0\nf hello.txt\n";
    if (cmd === "sevyn files volumes")
      return "0\n/\tInternal Drive\t0\t1000000\t500000\n";
    if (cmd === "sevyn files clipboard") return "0\nempty\n";
    return "1\nerror: no such directory\n";
  };
  const app = {
    id: "files",
    name: "Files",
    color: "#3b82f6",
    glyph: "F",
    permissions: ["cli.exec"],
  };
  loadAs(app, filesBundle, handler);
  // List first: rows are 36 tall.
  let row = fileRowRect("m4-files-test");
  assert.equal(row.rect.h, 36, "list row is 36 tall");
  // The view toggle is the fourth Tab from no-focus (two
  // breadcrumb pills, Search, View toggle).
  pressTab(4);
  pressEnter(); // flip to grid
  assert.deepEqual(
    sets,
    ["sevyn settings set filesView grid"],
    "toggle persists the view, sets=" + JSON.stringify(sets),
  );
  // The same entries are icon cells now: 96×108, the ".." cell first.
  let cell = gridCellRect("m4-files-test");
  assert.equal(cell.rect.w, 96, "grid cell is 96 wide");
  assert.equal(cell.rect.h, 108, "grid cell is 108 tall");
  const parent = gridCellRect("..");
  assert.equal(parent.rect.w, 96, "parent cell is 96 wide");
  assert.equal(parent.rect.h, 108, "parent cell is 108 tall");
  // The folder icon is the staged 64px Yaru PNG (folders are wider
  // than files at the same height — the accent-coloured icon, not a
  // coloured rect: the glyph underneath is only the fallback).
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  // The sidebar's Home favorite draws the same folder PNG at 24px
  // and comes first in op order, so the bare find() returned it (29
  // wide) instead of the grid cell's staged 64px icon — restrict the
  // find to the 64px-tall icon (pre-existing failure on main).
  const tile = present.ops.find(
    (o) =>
      o.type === "image" &&
      typeof o.asset === "string" &&
      o.asset.endsWith("/file-icons/folder-violet.png") &&
      o.h === 64,
  );
  assert.ok(tile, "folder icon presented");
  assert.equal(tile.w, 76, "folder icon is 76 wide at 64 tall");
  assert.equal(tile.h, 64, "folder icon is 64 tall");
  // Focus stayed on the toggle across the switch; five Tabs on is
  // the directory cell (Info, Home, Internal Drive, .., m4-files-test).
  pressTab(5);
  pressEnter(); // first tap selects the cell
  cell = gridCellRect("m4-files-test");
  assert.equal(
    cell.rect.color,
    "#5B5BD61F",
    "grid selection is the violet accent at 12%",
  );
  pressEnter(); // second tap opens it
  assert.ok(
    Sevyn._logs.includes("FILES listed /data/m4-files-test (1)"),
    "grid navigation listing logged, logs=" + JSON.stringify(Sevyn._logs),
  );
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("m4-files-test"), "breadcrumb shows the folder in grid");
  assert.ok(texts.includes("hello.txt"), "file inside shown in grid");
  // A fresh mount reads the persisted view back: grid from the start.
  loadAs(app, filesBundle, handler);
  cell = gridCellRect("m4-files-test");
  assert.equal(cell.rect.w, 96, "reloaded in grid: cell is 96 wide");
  assert.equal(cell.rect.h, 108, "reloaded in grid: cell is 108 tall");
  // And back to list through the toggle.
  pressTab(4);
  pressEnter();
  assert.deepEqual(
    sets,
    ["sevyn settings set filesView grid", "sevyn settings set filesView list"],
    "toggle persists list, sets=" + JSON.stringify(sets),
  );
  row = fileRowRect("m4-files-test");
  assert.equal(row.rect.h, 36, "back in list: row is 36 tall");
});

// --- Files multi-select (gap unit 13, audit #22) ------------------------
// Plain click selects one; Ctrl-click toggles; Shift-click ranges
// from the anchor; clicking empty list space clears; the selection
// header's Cut/Copy/Delete act on the whole selection (one `sevyn files`
// command per file through the existing clipboard path).
check("files: multi-select toggle, range, clear, multi-copy, multi-delete", () => {
  const deleted = [];
  const clipboardSets = [];
  const handler = (cmd) => {
    // P2 facelift: Files reads the mode on mount — the checks
    // stage light, so the light-mode pins below (body #f9fafb,
    // selection tint) hold. Dark renders the same tree from the
    // dark pair.
    if (cmd === "sevyn settings get mode") return "0\nmode=light\n";
    if (cmd === 'sevyn files list "/data"')
      return "0\nd alpha\nf beta.txt\nf gamma.txt\nf delta.txt\n";
    if (cmd === "sevyn files volumes")
      return "0\n/\tInternal Drive\t0\t1000000\t500000\n";
    if (cmd === "sevyn files clipboard") return "0\nempty\n";
    if (cmd.startsWith("sevyn files delete ")) {
      deleted.push(cmd.slice("sevyn files delete ".length));
      return "0\n";
    }
    if (cmd.startsWith("sevyn files clipboard set ")) {
      clipboardSets.push(cmd);
      return "0\nclipboard set\n";
    }
    return "1\nerror: no such directory\n";
  };
  loadAs(
    {
      id: "files",
      name: "Files",
      color: "#3b82f6",
      glyph: "F",
      permissions: ["cli.exec"],
    },
    filesBundle,
    handler,
  );
  function lastOps() {
    return Sevyn._presents[Sevyn._presents.length - 1].ops;
  }
  // The status bar line: it always starts with "N items" (the
  // redesign), then the selection / clipboard / status tail.
  function statusText() {
    const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    const line = texts.find((t) => /^\d+ items?/.test(t));
    assert.ok(line, "status line present");
    return line;
  }
  // Listing rows are the 36px pressables, top to bottom: "..",
  // alpha, beta.txt, gamma.txt, delta.txt.
  function rowRects() {
    const rows = lastOps()
      .filter((o) => o.type === "rect" && o.h === 36 && o.nodeId >= 0)
      .sort((a, b) => a.y - b.y);
    assert.equal(rows.length, 5, "five listing rows");
    return rows;
  }
  function selectedRowCount() {
    return lastOps().filter(
      (o) => o.type === "rect" && o.h === 36 && o.color === "#5B5BD61F",
    ).length;
  }
  // A row click commits at release time now (gap unit 15: a press
  // on a row may become a file drag, so the click only commits when
  // the press is released without dragging) — press + release.
  function pressRect(rect, mods) {
    Sevyn._handlers.pointer({
      type: "button",
      x: rect.x + 2,
      y: rect.y + 2,
      button: 1,
      pressed: true,
      nodeId: rect.nodeId,
      ...(mods || {}),
    });
    Sevyn._handlers.pointer({
      type: "button",
      x: rect.x + 2,
      y: rect.y + 2,
      button: 1,
      pressed: false,
      nodeId: rect.nodeId,
    });
  }
  // Plain click on beta.txt selects exactly it.
  pressRect(rowRects()[2]);
  assert.ok(statusText().includes("Selected beta.txt"), "plain click selects one");
  assert.equal(selectedRowCount(), 1, "one row highlighted");
  // Ctrl-click on delta.txt toggles it in (anchor moves to it).
  pressRect(rowRects()[4], { ctrl: true });
  assert.ok(statusText().includes("Selected 2 items"), "Ctrl-click adds a second");
  assert.equal(selectedRowCount(), 2, "two rows highlighted");
  // Shift-click on gamma.txt ranges from the anchor (delta) — the
  // range joins the existing selection.
  pressRect(rowRects()[3], { shift: true });
  assert.ok(statusText().includes("Selected 3 items"), "Shift-click ranges");
  assert.equal(selectedRowCount(), 3, "three rows highlighted");
  // Clicking empty list space (below the rows, inside the surface)
  // clears the selection — at release time, not press time (gap
  // unit 14: a press on empty space may become a marquee, so the
  // click only commits when the press is released without dragging).
  const surface = lastOps().find(
    (o) => o.type === "rect" && o.color === "#F9FAFB" && o.h > 200 && o.nodeId >= 0,
  );
  assert.ok(surface, "list surface hit rect exists");
  Sevyn._handlers.pointer({
    type: "button",
    x: surface.x + 2,
    y: surface.y + surface.h - 10,
    button: 1,
    pressed: true,
    nodeId: surface.nodeId,
  });
  Sevyn._handlers.pointer({
    type: "button",
    x: surface.x + 2,
    y: surface.y + surface.h - 10,
    button: 1,
    pressed: false,
    nodeId: surface.nodeId,
  });
  assert.ok(statusText().includes("Selection cleared."), "empty-space click clears");
  assert.equal(selectedRowCount(), 0, "no rows highlighted after clear");
  // Multi-copy: select beta.txt + delta.txt, Copy stages one
  // `clipboard set` per file through the existing protocol.
  pressRect(rowRects()[2]);
  pressRect(rowRects()[4], { ctrl: true });
  pressRect(actionButtonRect("Copy")); // Copy
  assert.deepEqual(clipboardSets, [
    'sevyn files clipboard set copy "/data/beta.txt" "beta.txt" file',
    'sevyn files clipboard set copy "/data/delta.txt" "delta.txt" file',
  ]);
  assert.ok(statusText().includes("Copied 2 items"), "multi-copy status");
  assert.ok(
    statusText().includes("Clipboard: copy 2 items"),
    "clipboard label counts the items",
  );
  // Multi-delete: Delete removes every selected file.
  pressRect(actionButtonRect("Delete")); // Delete
  assert.deepEqual(deleted, ['"/data/beta.txt"', '"/data/delta.txt"']);
  assert.ok(statusText().includes("Deleted 2 items"), "multi-delete status");
  assert.equal(selectedRowCount(), 0, "selection cleared after delete");
});

// --- Files marquee select (gap unit 14, audit #23) -----------------------
// Drag a rectangle over empty list space to multi-select the rows it
// touches: the selection live-previews during the drag, the rubber
// band draws while dragging and clears on release, Shift adds to the
// selection, and a press released without dragging is a click that
// clears — as before, at release time now.
check("files: marquee select drags a rectangle, Shift adds, click still clears", () => {
  const handler = (cmd) => {
    // P2 facelift: Files reads the mode on mount — the checks
    // stage light, so the light-mode pins below (body #f9fafb,
    // selection tint) hold. Dark renders the same tree from the
    // dark pair.
    if (cmd === "sevyn settings get mode") return "0\nmode=light\n";
    if (cmd === 'sevyn files list "/data"')
      return "0\nd alpha\nf beta.txt\nf gamma.txt\nf delta.txt\n";
    if (cmd === "sevyn files volumes")
      return "0\n/\tInternal Drive\t0\t1000000\t500000\n";
    if (cmd === "sevyn files clipboard") return "0\nempty\n";
    return "1\nerror: no such directory\n";
  };
  loadAs(
    {
      id: "files",
      name: "Files",
      color: "#3b82f6",
      glyph: "F",
      permissions: ["cli.exec"],
    },
    filesBundle,
    handler,
  );
  function lastOps() {
    return Sevyn._presents[Sevyn._presents.length - 1].ops;
  }
  function statusText() {
    const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    const line = texts.find((t) => /^\d+ items?/.test(t));
    assert.ok(line, "status line present");
    return line;
  }
  // Listing rows are the 36px pressables, top to bottom: "..",
  // alpha, beta.txt, gamma.txt, delta.txt.
  function rowRects() {
    const rows = lastOps()
      .filter((o) => o.type === "rect" && o.h === 36 && o.nodeId >= 0)
      .sort((a, b) => a.y - b.y);
    assert.equal(rows.length, 5, "five listing rows");
    return rows;
  }
  function selectedRowCount() {
    return lastOps().filter(
      (o) => o.type === "rect" && o.h === 36 && o.color === "#5B5BD61F",
    ).length;
  }
  function surfaceRect() {
    const surface = lastOps().find(
      (o) => o.type === "rect" && o.color === "#F9FAFB" && o.h > 200 && o.nodeId >= 0,
    );
    assert.ok(surface, "list surface hit rect exists");
    return surface;
  }
  // A row click commits at release time now (gap unit 15: a press
  // on a row may become a file drag, so the click only commits when
  // the press is released without dragging) — press + release.
  function pressRect(rect, mods) {
    Sevyn._handlers.pointer({
      type: "button",
      x: rect.x + 2,
      y: rect.y + 2,
      button: 1,
      pressed: true,
      nodeId: rect.nodeId,
      ...(mods || {}),
    });
    Sevyn._handlers.pointer({
      type: "button",
      x: rect.x + 2,
      y: rect.y + 2,
      button: 1,
      pressed: false,
      nodeId: rect.nodeId,
    });
  }
  function bandPresent() {
    return lastOps().some((o) => o.type === "rect" && o.color === "#5B5BD626");
  }
  // Press on empty space, move in steps, release: a drag. The
  // release carries the same nodeId as the press (the host reports
  // the release against the surface it started on).
  function drag(x0, y0, x1, y1, mods) {
    const surface = surfaceRect();
    Sevyn._handlers.pointer({
      type: "button",
      x: x0,
      y: y0,
      button: 1,
      pressed: true,
      nodeId: surface.nodeId,
      ...(mods || {}),
    });
    Sevyn._handlers.pointer({ type: "move", x: (x0 + x1) / 2, y: (y0 + y1) / 2 });
    Sevyn._handlers.pointer({ type: "move", x: x1, y: y1 });
    Sevyn._handlers.pointer({
      type: "button",
      x: x1,
      y: y1,
      button: 1,
      pressed: false,
      nodeId: surface.nodeId,
    });
  }

  const rows = rowRects();
  const surface = surfaceRect();
  // From empty space below delta, up into gamma: the band covers
  // gamma + delta and nothing else (beta ends above the band top).
  const x = surface.x + 50;
  const yStart = rows[4].y + rows[4].h + 40;
  const yEnd = rows[3].y + 10;
  Sevyn._handlers.pointer({
    type: "button",
    x,
    y: yStart,
    button: 1,
    pressed: true,
    nodeId: surface.nodeId,
  });
  Sevyn._handlers.pointer({ type: "move", x, y: (yStart + yEnd) / 2 });
  assert.ok(bandPresent(), "rubber band draws during the drag");
  assert.ok(
    statusText().includes("Selected delta.txt"),
    "selection live-previews mid-drag",
  );
  Sevyn._handlers.pointer({ type: "move", x, y: yEnd });
  assert.ok(statusText().includes("Selected 2 items"), "preview grows to gamma+delta");
  Sevyn._handlers.pointer({
    type: "button",
    x,
    y: yEnd,
    button: 1,
    pressed: false,
    nodeId: surface.nodeId,
  });
  assert.ok(statusText().includes("Selected 2 items"), "marquee commits on release");
  assert.equal(selectedRowCount(), 2, "gamma + delta highlighted");
  assert.ok(!bandPresent(), "rubber band clears on release");
  // Shift-marquee adds: plain-click alpha first, then drag the
  // same band with Shift held — alpha stays selected.
  pressRect(rows[1]);
  assert.ok(statusText().includes("Selected alpha"), "plain click selects alpha");
  // The selection header shifts the list down 40px, so the band
  // coordinates cached above are stale — re-read the rows (the
  // first drag's band was right only because no header was up yet).
  // Pre-existing failure on main.
  const rows2 = rowRects();
  const yStart2 = rows2[4].y + rows2[4].h + 40;
  const yEnd2 = rows2[3].y + 10;
  drag(x, yStart2, x, yEnd2, { shift: true });
  assert.ok(statusText().includes("Selected 3 items"), "Shift-marquee adds");
  assert.equal(selectedRowCount(), 3, "alpha + gamma + delta highlighted");
  // A press released without dragging is a click on empty space and
  // clears the selection.
  drag(x, yStart2, x, yStart2 + 2);
  assert.ok(statusText().includes("Selection cleared."), "click without drag clears");
  assert.equal(selectedRowCount(), 0, "no rows highlighted after clear");
});

// The #122 port: selection + Cut/Copy/Paste/Delete through the selection
// header (no right-click in v2). The handler is a fake filesystem: the paste
// lands on the collision-suffixed name and the listing grows.
// --- Files file drag (gap unit 15, audit #18) ---------------------------
// Drag a row onto a folder row to move it there (the renderer-local
// path): the chip follows the pointer, the target highlights, and
// release commits one `sevyn files move`. A press released without
// dragging is a click (selects, at release time). Leaving the surface
// mid-drag hands the drag to the compositor (Sevyn.startFileDrag).
// An incoming drop from another client moves through the same commit;
// a drop onto a file row (not a folder) cancels without moving.
check(
  "files: file drag moves onto a folder, click still selects, leave hands off",
  () => {
    const moved = [];
    const handler = (cmd) => {
      // P2 facelift: Files reads the mode on mount — the checks
      // stage light, so the light-mode pins below (body #f9fafb,
      // selection tint) hold. Dark renders the same tree from the
      // dark pair.
      if (cmd === "sevyn settings get mode") return "0\nmode=light\n";
      if (cmd === 'sevyn files list "/data"')
        return "0\nd alpha\nf beta.txt\nf gamma.txt\nf delta.txt\n";
      if (cmd === 'sevyn files list "/data/alpha"') return "0\n";
      if (cmd === "sevyn files volumes")
        return "0\n/\tInternal Drive\t0\t1000000\t500000\n";
      if (cmd === "sevyn files clipboard") return "0\nempty\n";
      if (cmd.startsWith("sevyn files move ")) {
        moved.push(cmd);
        return "0\nmoved\n";
      }
      return "1\nerror: no such directory\n";
    };
    loadAs(
      {
        id: "files",
        name: "Files",
        color: "#3b82f6",
        glyph: "F",
        permissions: ["cli.exec"],
      },
      filesBundle,
      handler,
    );
    function lastOps() {
      return Sevyn._presents[Sevyn._presents.length - 1].ops;
    }
    // The status line always starts with "N items" (the redesign):
    // "N items — Dragging …" / "N items — Drop to move …" while a
    // drag is active, "N items …" at rest.
    function statusText() {
      const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      const line = texts.find((t) => /^\d+ items?/.test(t));
      assert.ok(line, "status line present, texts=" + JSON.stringify(texts));
      return line;
    }
    // Listing rows are the 36px pressables, top to bottom: "..",
    // alpha, beta.txt, gamma.txt, delta.txt.
    function rowRects() {
      const rows = lastOps()
        .filter((o) => o.type === "rect" && o.h === 36 && o.nodeId >= 0)
        .sort((a, b) => a.y - b.y);
      assert.equal(rows.length, 5, "five listing rows");
      return rows;
    }
    function hoverRowCount() {
      return lastOps().filter(
        (o) => o.type === "rect" && o.h === 36 && o.color === "#5B5BD626",
      ).length;
    }
    function chipPresent() {
      // The drag chip is the #14141A pill at the pointer; the view
      // toggle's active-segment bars are #14141A too, but only 2px
      // tall (7px squares) — the chip is a full-height pill.
      return lastOps().some(
        (o) => o.type === "rect" && o.color === "#14141A" && o.h > 10,
      );
    }
    function pressRect(rect) {
      Sevyn._handlers.pointer({
        type: "button",
        x: rect.x + 2,
        y: rect.y + 2,
        button: 1,
        pressed: true,
        nodeId: rect.nodeId,
      });
    }
    function moveTo(x, y) {
      Sevyn._handlers.pointer({ type: "move", x, y });
    }
    function releaseAt(x, y) {
      Sevyn._handlers.pointer({ type: "button", x, y, button: 1, pressed: false });
    }
    function centre(rect) {
      return { x: rect.x + Math.round(rect.w / 2), y: rect.y + 18 };
    }

    const rows = rowRects();
    const alpha = centre(rows[1]);
    const beta = centre(rows[2]);
    const gamma = centre(rows[3]);
    const delta = centre(rows[4]);
    // Drag beta.txt onto the alpha folder: the chip shows, alpha
    // highlights, release moves it.
    pressRect(rows[2]);
    moveTo(beta.x, beta.y + 10);
    assert.ok(chipPresent(), "drag chip shows past the threshold");
    moveTo(alpha.x, alpha.y);
    assert.equal(hoverRowCount(), 1, "alpha row highlights as the drop target");
    assert.ok(
      statusText().includes("Drop to move into alpha"),
      "status names the target, got: " + statusText(),
    );
    releaseAt(alpha.x, alpha.y);
    assert.ok(!chipPresent(), "chip clears on release");
    assert.deepEqual(moved, ['sevyn files move "/data/beta.txt" "/data/alpha/beta.txt"']);
    assert.ok(
      statusText().includes("Moved beta.txt"),
      "move status, got: " + statusText(),
    );
    // A drop onto a file row is not a target: no move, no status.
    const movedBefore = moved.length;
    pressRect(rows[3]);
    moveTo(gamma.x, gamma.y - 10);
    assert.ok(chipPresent(), "chip shows for the second drag");
    moveTo(gamma.x, gamma.y);
    assert.equal(hoverRowCount(), 0, "a file row never highlights");
    releaseAt(gamma.x, gamma.y);
    assert.equal(moved.length, movedBefore, "no move onto a file row");
    // A press released without dragging is a click: gamma.txt selects
    // at release time, as before.
    pressRect(rows[3]);
    releaseAt(gamma.x, gamma.y);
    assert.ok(
      statusText().includes("Selected gamma.txt"),
      "click selects at release, got: " + statusText(),
    );
    // An incoming drop from another client lands on alpha through the
    // same commit: the paths arrive with the drop event.
    // The click above selected gamma, so the selection header shifted
    // the list down 40px — the alpha centre cached at the top now
    // points at the ".." row (a drop there lands in /data, where the
    // file already lives, so nothing moved). Re-read the rows for the
    // incoming drop; the drop's navigate clears the selection, so the
    // cached rows are valid again for the handoff steps below.
    // Pre-existing failure on main.
    const alphaNow = centre(rowRects()[1]);
    const before = moved.length;
    Sevyn._handlers.dragDrop({
      type: "enter",
      x: alphaNow.x,
      y: alphaNow.y,
      mimes: ["text/uri-list"],
    });
    assert.equal(hoverRowCount(), 1, "incoming drag highlights alpha");
    Sevyn._handlers.dragDrop({
      type: "drop",
      x: alphaNow.x,
      y: alphaNow.y,
      paths: ["/data/other.txt"],
    });
    assert.equal(moved.length, before + 1, "incoming drop moves one file");
    assert.equal(
      moved[before],
      'sevyn files move "/data/other.txt" "/data/alpha/other.txt"',
    );
    assert.ok(statusText().includes("Moved other.txt"), "incoming move status");
    // An incoming drag offering no files is ignored entirely.
    Sevyn._handlers.dragDrop({
      type: "enter",
      x: alpha.x,
      y: alpha.y,
      mimes: ["text/plain"],
    });
    assert.equal(hoverRowCount(), 0, "non-file offer highlights nothing");
    // Leaving the surface mid-drag hands off to the compositor: the
    // chip clears and startFileDrag carries the paths. (No dragend is
    // fired here — the delayed refresh belongs to the live drag, and
    // the m9 test proves it end to end.)
    assert.deepEqual(Sevyn._startFileDragCalls, [], "no handoff yet");
    pressRect(rows[4]);
    moveTo(delta.x, delta.y + 20);
    assert.ok(chipPresent(), "chip shows for the handoff drag");
    Sevyn._handlers.pointer({ type: "leave", x: delta.x, y: delta.y + 40 });
    assert.deepEqual(Sevyn._startFileDragCalls, [["/data/delta.txt"]]);
    assert.ok(!chipPresent(), "chip clears on handoff");
    // Moving out of the surface bounds mid-drag hands off the same
    // way — Weston never delivers a leave while a button is held
    // (implicit grab), so the leave above cannot be the only
    // trigger: the drag would end at release with no drop (m9, five
    // runs). The surface here is 800x500, so x=-10 is outside it.
    pressRect(rows[3]);
    moveTo(gamma.x, gamma.y - 10);
    assert.ok(chipPresent(), "chip shows for the bounds handoff drag");
    moveTo(-10, gamma.y - 10);
    assert.deepEqual(Sevyn._startFileDragCalls, [
      ["/data/delta.txt"],
      ["/data/gamma.txt"],
    ]);
    assert.ok(!chipPresent(), "chip clears on bounds handoff");
  },
);

check("files: select, copy, paste, delete via the selection header", () => {
  let pasted = false;
  let clipboard = null;
  const handler = (cmd) => {
    // P2 facelift: Files reads the mode on mount — the checks
    // stage light, so the light-mode pins below (body #f9fafb,
    // selection tint) hold. Dark renders the same tree from the
    // dark pair.
    if (cmd === "sevyn settings get mode") return "0\nmode=light\n";
    if (cmd === "sevyn files volumes")
      return "0\n/\tInternal Drive\t0\t1000000\t500000\n";
    if (cmd === "sevyn files clipboard")
      return "0\n" + (clipboard === null ? "empty\n" : clipboard + "\n");
    if (cmd === 'sevyn files list "/data"')
      return pasted
        ? "0\nd m4-files-test\nd m4-files-test (1)\nf slot-state.json\n"
        : "0\nd m4-files-test\nf slot-state.json\n";
    if (
      cmd ===
      'sevyn files clipboard set copy "/data/m4-files-test" "m4-files-test" directory'
    ) {
      clipboard =
        '{"kind":"copy","sourcePath":"/data/m4-files-test",' +
        '"sourceName":"m4-files-test","sourceKind":"directory"}';
      return "0\nclipboard set: copy m4-files-test\n";
    }
    if (cmd === 'sevyn files copy "/data/m4-files-test" "/data/m4-files-test (1)"') {
      pasted = true;
      return "0\ncopied /data/m4-files-test to /data/m4-files-test (1)\n";
    }
    if (cmd === 'sevyn files delete "/data/m4-files-test (1)"') {
      return "0\ndeleted /data/m4-files-test (1)\n";
    }
    return "1\nerror: no such directory\n";
  };
  loadAs(
    {
      id: "files",
      name: "Files",
      color: "#3b82f6",
      glyph: "F",
      permissions: ["cli.exec"],
    },
    filesBundle,
    handler,
  );
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Devices"), "Devices sidebar shown");
  assert.ok(texts.includes("Internal Drive"), "internal drive row shown");
  assert.ok(
    texts.some((t) => t.startsWith("2 items")),
    "status bar counts the items",
  );
  assert.ok(texts.includes("data"), "breadcrumb shows the current folder");
  // The redesign: Cut / Copy / Paste / Delete leave the persistent
  // toolbar — with no selection there is no action header at all.
  assert.ok(!texts.includes("Cut"), "no Cut without a selection");
  assert.ok(!texts.includes("Copy"), "no Copy without a selection");
  assert.ok(!texts.includes("Paste"), "no Paste without a selection");
  assert.ok(!texts.includes("Delete"), "no Delete without a selection");
  pressTab(9); // /, data, Search, View toggle, Info, Home, Internal Drive, .., m4-files-test
  pressEnter(); // first tap selects the directory (second tap would open it)
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Selected m4-files-test")),
    "selection shown in the status bar",
  );
  // Selecting shows the action header with the four actions.
  assert.ok(texts.includes("Cut"), "Cut in the selection header");
  assert.ok(texts.includes("Copy"), "Copy in the selection header");
  assert.ok(texts.includes("Paste"), "Paste in the selection header");
  assert.ok(texts.includes("Delete"), "Delete in the selection header");
  // A row click commits at release time (gap unit 15) — press +
  // release on the header button's rect.
  function pressRect(rect) {
    Sevyn._handlers.pointer({
      type: "button",
      x: rect.x + 2,
      y: rect.y + 2,
      button: 1,
      pressed: true,
      nodeId: rect.nodeId,
    });
    Sevyn._handlers.pointer({
      type: "button",
      x: rect.x + 2,
      y: rect.y + 2,
      button: 1,
      pressed: false,
      nodeId: rect.nodeId,
    });
  }
  pressRect(actionButtonRect("Copy")); // Copy
  assert.ok(
    Sevyn._logs.includes(
      'EXEC sevyn files clipboard set copy "/data/m4-files-test" "m4-files-test" directory',
    ),
    "copy sets the clipboard, logs=" + JSON.stringify(Sevyn._logs),
  );
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Copied m4-files-test")),
    "copy status shown",
  );
  assert.ok(
    texts.some((t) => t.includes("Clipboard: copy m4-files-test")),
    "clipboard indicator updated",
  );
  pressRect(actionButtonRect("Paste")); // Paste
  assert.ok(
    Sevyn._logs.includes(
      'EXEC sevyn files copy "/data/m4-files-test" "/data/m4-files-test (1)"',
    ),
    "paste copies with the collision suffix, logs=" + JSON.stringify(Sevyn._logs),
  );
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Pasted m4-files-test (1)")),
    "paste status shown",
  );
  assert.ok(texts.includes("m4-files-test (1)"), "pasted entry listed");
  // The paste cleared the selection (navigate refreshes); select
  // the pasted copy, then Delete it from the header.
  pressRect(fileRowRect("m4-files-test (1)").rect); // select the pasted copy
  pressRect(actionButtonRect("Delete")); // Delete
  assert.ok(
    Sevyn._logs.includes('EXEC sevyn files delete "/data/m4-files-test (1)"'),
    "delete runs for the selected entry, logs=" + JSON.stringify(Sevyn._logs),
  );
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Deleted m4-files-test (1)")),
    "delete status shown",
  );
});

// Keyboard copy/cut/paste (2A): Ctrl+C / Ctrl+X / Ctrl+V go through
// the renderer's app key handler slot — the same cutOrCopy / paste
// the header buttons and the context menu call. With the search
// field focused the TextInput owns the chord instead (text copy,
// not file copy): the slot only runs after the input had its
// chance.
check("files: keyboard copy/cut/paste via Ctrl+C / Ctrl+X / Ctrl+V", () => {
  let pasted = false;
  let clipboard = null;
  const handler = (cmd) => {
    if (cmd === "sevyn settings get mode") return "0\nmode=light\n";
    if (cmd === "sevyn files volumes")
      return "0\n/\tInternal Drive\t0\t1000000\t500000\n";
    if (cmd === "sevyn files clipboard")
      return "0\n" + (clipboard === null ? "empty\n" : clipboard + "\n");
    if (cmd === 'sevyn files list "/data"')
      return pasted
        ? "0\nd m4-files-test\nd m4-files-test (1)\nf slot-state.json\n"
        : "0\nd m4-files-test\nf slot-state.json\n";
    if (
      cmd ===
      'sevyn files clipboard set copy "/data/m4-files-test" "m4-files-test" directory'
    ) {
      clipboard =
        '{"kind":"copy","sourcePath":"/data/m4-files-test",' +
        '"sourceName":"m4-files-test","sourceKind":"directory"}';
      return "0\nclipboard set: copy m4-files-test\n";
    }
    if (
      cmd ===
      'sevyn files clipboard set cut "/data/m4-files-test (1)" "m4-files-test (1)" directory'
    ) {
      clipboard =
        '{"kind":"cut","sourcePath":"/data/m4-files-test (1)",' +
        '"sourceName":"m4-files-test (1)","sourceKind":"directory"}';
      return "0\nclipboard set: cut m4-files-test (1)\n";
    }
    if (cmd === 'sevyn files copy "/data/m4-files-test" "/data/m4-files-test (1)"') {
      pasted = true;
      return "0\ncopied /data/m4-files-test to /data/m4-files-test (1)\n";
    }
    return "1\nerror: no such directory\n";
  };
  const loadFiles = () =>
    loadAs(
      {
        id: "files",
        name: "Files",
        color: "#3b82f6",
        glyph: "F",
        permissions: ["cli.exec"],
      },
      filesBundle,
      handler,
    );
  // A row click commits at release time (gap unit 15) — press +
  // release on the row's rect (same shape as the check above).
  function pressRect(rect) {
    Sevyn._handlers.pointer({
      type: "button",
      x: rect.x + 2,
      y: rect.y + 2,
      button: 1,
      pressed: true,
      nodeId: rect.nodeId,
    });
    Sevyn._handlers.pointer({
      type: "button",
      x: rect.x + 2,
      y: rect.y + 2,
      button: 1,
      pressed: false,
      nodeId: rect.nodeId,
    });
  }
  // Routing first: with the search field focused, Ctrl+C copies the
  // query text, not the file — the TextInput owns the chord.
  loadFiles();
  pressTab(3); // /, data, Search
  type("m4");
  pressCtrlC();
  assert.equal(
    Sevyn.clipboardRead(),
    "m4",
    "Ctrl+C in the search field copies the query text",
  );
  assert.ok(
    !Sevyn._logs.some((l) => l.includes("sevyn files clipboard set")),
    "Ctrl+C in the search field sets no file clipboard, logs=" +
      JSON.stringify(Sevyn._logs),
  );
  // Then the file chords: select the directory, Ctrl+C copies it,
  // Ctrl+V pastes it, Ctrl+X cuts the pasted copy.
  loadFiles();
  pressTab(9); // /, data, Search, View toggle, Info, Home, Internal Drive, .., m4-files-test
  pressEnter(); // first tap selects the directory (second tap would open it)
  pressCtrlC();
  assert.ok(
    Sevyn._logs.includes(
      'EXEC sevyn files clipboard set copy "/data/m4-files-test" "m4-files-test" directory',
    ),
    "Ctrl+C sets the file clipboard, logs=" + JSON.stringify(Sevyn._logs),
  );
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Copied m4-files-test")),
    "Ctrl+C copy status shown",
  );
  pressCtrl(47); // Ctrl+V — paste into the current folder.
  assert.ok(
    Sevyn._logs.includes(
      'EXEC sevyn files copy "/data/m4-files-test" "/data/m4-files-test (1)"',
    ),
    "Ctrl+V pastes with the collision suffix, logs=" + JSON.stringify(Sevyn._logs),
  );
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Pasted m4-files-test (1)")),
    "Ctrl+V paste status shown",
  );
  assert.ok(texts.includes("m4-files-test (1)"), "pasted entry listed");
  // The paste cleared the selection (navigate refreshes); select the
  // pasted copy and Ctrl+X cuts it.
  pressRect(fileRowRect("m4-files-test (1)").rect); // select the pasted copy
  pressCtrl(45); // Ctrl+X — cut.
  assert.ok(
    Sevyn._logs.includes(
      'EXEC sevyn files clipboard set cut "/data/m4-files-test (1)" "m4-files-test (1)" directory',
    ),
    "Ctrl+X sets the file clipboard to cut, logs=" + JSON.stringify(Sevyn._logs),
  );
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Cut m4-files-test (1)")),
    "Ctrl+X cut status shown",
  );
});

// Spaced names (fix 2): a file whose name contains a space used to break
// copy/paste — the unquoted `sevyn files copy` split into the wrong arg
// count and the CLI fell through to usage(). Quoting keeps the name
// intact: the copy carries exactly src + dst, spaces included. The
// collision suffix goes before the extension ("my notes (1).txt").
check("files: spaced names copy/paste sends quoted commands", () => {
  const seen = [];
  let pasted = false;
  const handler = (cmd) => {
    if (cmd === "sevyn settings get mode") return "0\nmode=light\n";
    if (cmd === "sevyn settings get accent") return "0\naccent=violet\n";
    if (cmd === "sevyn settings get filesView") return "0\nfilesView=list\n";
    if (cmd === 'sevyn files list "/data"')
      return pasted
        ? "0\nd alpha\nf my notes.txt\nf my notes (1).txt\n"
        : "0\nd alpha\nf my notes.txt\n";
    if (cmd === "sevyn files volumes")
      return "0\n/\tInternal Drive\t0\t1000000\t500000\n";
    if (cmd === "sevyn files clipboard") return "0\nempty\n";
    if (cmd.startsWith("sevyn files clipboard set ")) {
      seen.push(cmd);
      return "0\nclipboard set\n";
    }
    if (cmd.startsWith("sevyn files copy ")) {
      seen.push(cmd);
      // Quote-aware tokenize, like the host exec tokenizer: the copy
      // takes exactly src + dst, so an unquoted spaced name (which
      // splits into 8 args) fails here instead of silently passing.
      const args = tokenize(cmd);
      assert.equal(args.length, 5, "copy is sevyn/files/copy + src + dst");
      assert.equal(args[3], "/data/my notes.txt", "copy src keeps its space");
      assert.equal(args[4], "/data/my notes (1).txt", "copy dst keeps its space");
      pasted = true;
      return "0\ncopied\n";
    }
    return "1\nerror: no such directory\n";
  };
  loadAs(
    {
      id: "files",
      name: "Files",
      color: "#3b82f6",
      glyph: "F",
      permissions: ["cli.exec"],
    },
    filesBundle,
    handler,
  );
  function lastOps() {
    return Sevyn._presents[Sevyn._presents.length - 1].ops;
  }
  // Rows are the 36px pressables, top to bottom: "..", alpha, my notes.txt.
  function rowRects() {
    const rows = lastOps()
      .filter((o) => o.type === "rect" && o.h === 36 && o.nodeId >= 0)
      .sort((a, b) => a.y - b.y);
    assert.equal(rows.length, 3, "three listing rows");
    return rows;
  }
  function pressRect(rect) {
    Sevyn._handlers.pointer({
      type: "button",
      x: rect.x + 2,
      y: rect.y + 2,
      button: 1,
      pressed: true,
      nodeId: rect.nodeId,
    });
    Sevyn._handlers.pointer({
      type: "button",
      x: rect.x + 2,
      y: rect.y + 2,
      button: 1,
      pressed: false,
      nodeId: rect.nodeId,
    });
  }
  // Quote-aware tokenize, like the host exec tokenizer: double-quoted
  // spans stay one arg, backslash escapes \" and \\.
  function tokenize(cmd) {
    const args = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < cmd.length; i++) {
      const ch = cmd[i];
      if (inQuotes) {
        if (ch === "\\" && i + 1 < cmd.length) {
          cur += cmd[i + 1];
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === " ") {
        if (cur !== "") {
          args.push(cur);
          cur = "";
        }
      } else {
        cur += ch;
      }
    }
    if (cur !== "") args.push(cur);
    return args;
  }
  pressRect(rowRects()[2]); // select "my notes.txt"
  pressRect(actionButtonRect("Copy")); // Copy
  pressRect(actionButtonRect("Paste")); // Paste (same dir → collision suffix)
  assert.deepEqual(seen, [
    'sevyn files clipboard set copy "/data/my notes.txt" "my notes.txt" file',
    'sevyn files copy "/data/my notes.txt" "/data/my notes (1).txt"',
  ]);
  const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Pasted my notes (1).txt")),
    "paste status shown",
  );
  assert.ok(texts.includes("my notes (1).txt"), "pasted entry listed");
});

// Rename (fix 2, part 2): the desktop Rename button from #398 was a
// dead end until `sevyn files rename` landed. The menu offers Rename
// for a single selection; the dialog pre-fills the current name and
// its Rename button sends `sevyn files rename <path> <new-name>`.
check("files: rename via the dialog sends `sevyn files rename`", () => {
  const seen = [];
  let renamed = false;
  const handler = (cmd) => {
    if (cmd === "sevyn settings get mode") return "0\nmode=light\n";
    if (cmd === "sevyn settings get accent") return "0\naccent=violet\n";
    if (cmd === "sevyn settings get filesView") return "0\nfilesView=list\n";
    if (cmd === 'sevyn files list "/data"')
      return renamed ? "0\nd alpha\nf renamed.txt\n" : "0\nd alpha\nf beta.txt\n";
    if (cmd === "sevyn files volumes")
      return "0\n/\tInternal Drive\t0\t1000000\t500000\n";
    if (cmd === "sevyn files clipboard") return "0\nempty\n";
    if (cmd.startsWith("sevyn files rename ")) {
      seen.push(cmd);
      renamed = true;
      return "0\nrenamed /data/beta.txt to /data/renamed.txt\n";
    }
    return "1\nerror: no such directory\n";
  };
  loadAs(
    {
      id: "files",
      name: "Files",
      color: "#3b82f6",
      glyph: "F",
      permissions: ["cli.exec"],
    },
    filesBundle,
    handler,
  );
  function lastOps() {
    return Sevyn._presents[Sevyn._presents.length - 1].ops;
  }
  // Rows are the 36px pressables, top to bottom: "..", alpha, beta.txt.
  function rowRects() {
    const rows = lastOps()
      .filter((o) => o.type === "rect" && o.h === 36 && o.nodeId >= 0)
      .sort((a, b) => a.y - b.y);
    assert.equal(rows.length, 3, "three listing rows");
    return rows;
  }
  function pressRect(rect) {
    Sevyn._handlers.pointer({
      type: "button",
      x: rect.x + 2,
      y: rect.y + 2,
      button: 1,
      pressed: true,
      nodeId: rect.nodeId,
    });
    Sevyn._handlers.pointer({
      type: "button",
      x: rect.x + 2,
      y: rect.y + 2,
      button: 1,
      pressed: false,
      nodeId: rect.nodeId,
    });
  }
  // The dialog's Rename button is the LAST "Rename" text op — the
  // header's Rename button renders first, the dialog's after it.
  function lastActionButtonRect(label) {
    const present = Sevyn._presents[Sevyn._presents.length - 1];
    const matches = present.ops.filter((o) => o.type === "text" && o.text === label);
    assert.ok(matches.length >= 2, `two ${JSON.stringify(label)} buttons present`);
    const text = matches[matches.length - 1];
    const cx = text.x + text.w / 2;
    const cy = text.y + text.h / 2;
    return smallestRectAt(cx, cy);
  }
  pressRect(rowRects()[2]); // select "beta.txt"
  pressRect(actionButtonRect("Rename")); // open the rename dialog
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Rename beta.txt"), "dialog title shows the entry");
  // The dialog pre-fills the current name: select all, type the new one.
  pressCtrl(30); // Ctrl+A
  type("renamed.txt");
  pressRect(lastActionButtonRect("Rename")); // confirm in the dialog
  assert.deepEqual(seen, ['sevyn files rename "/data/beta.txt" "renamed.txt"']);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Renamed beta.txt to renamed.txt")),
    "rename status shown",
  );
  assert.ok(texts.includes("renamed.txt"), "renamed entry listed");
});

// --- Files redesign (app-redesign program, REPORT.md §2) -----------------
// The 48px toolbar's breadcrumb pills navigate, the live search
// filters the listing, an empty folder shows the illustrated empty
// state, and the info drawer toggle opens the details column.
check("files: redesign — breadcrumbs, search, empty state, info drawer", () => {
  const handler = (cmd) => {
    // P2 facelift: Files reads the mode on mount — the checks
    // stage light, so the light-mode pins below hold.
    if (cmd === "sevyn settings get mode") return "0\nmode=light\n";
    if (cmd === "sevyn settings get accent") return "0\naccent=violet\n";
    if (cmd === "sevyn settings get filesView") return "0\nfilesView=list\n";
    if (cmd === 'sevyn files list "/data"')
      return "0\nd alpha\nd empty\nf beta.txt\nf gamma.txt\n";
    if (cmd === 'sevyn files list "/data/alpha"') return "0\nf hello.txt\n";
    if (cmd === 'sevyn files list "/data/empty"') return "0\n";
    if (cmd === "sevyn files volumes")
      return "0\n/\tInternal Drive\t0\t1000000\t500000\n";
    if (cmd === "sevyn files clipboard") return "0\nempty\n";
    return "1\nerror: no such directory\n";
  };
  loadAs(
    {
      id: "files",
      name: "Files",
      color: "#3b82f6",
      glyph: "F",
      permissions: ["cli.exec"],
    },
    filesBundle,
    handler,
  );
  // A click commits at release time (gap unit 15) — press +
  // release on the given rect.
  function pressRect(rect) {
    Sevyn._handlers.pointer({
      type: "button",
      x: rect.x + 2,
      y: rect.y + 2,
      button: 1,
      pressed: true,
      nodeId: rect.nodeId,
    });
    Sevyn._handlers.pointer({
      type: "button",
      x: rect.x + 2,
      y: rect.y + 2,
      button: 1,
      pressed: false,
      nodeId: rect.nodeId,
    });
  }
  // The rect of a breadcrumb pill, found from its label text.
  function crumbRect(label) {
    const present = Sevyn._presents[Sevyn._presents.length - 1];
    const text = present.ops.find((o) => o.type === "text" && o.text === label);
    assert.ok(text, `breadcrumb text ${JSON.stringify(label)} found`);
    return smallestRectAt(text.x + text.w / 2, text.y + text.h / 2);
  }
  // The info drawer toggle: the only 28×28 rect on screen (the
  // view toggle is 64×28, its segments 30×24, pills and search
  // 32 tall, favorite rows 28 tall but sidebar-wide).
  function infoToggleRect() {
    const present = Sevyn._presents[Sevyn._presents.length - 1];
    const rect = present.ops.find(
      (o) => o.type === "rect" && o.h === 28 && o.w === 28 && o.nodeId >= 0,
    );
    assert.ok(rect, "info toggle rect found");
    return rect;
  }

  // At rest: breadcrumbs, the three sidebar sections, the item
  // count — and no action header without a selection.
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("/"), "root breadcrumb shown");
  assert.ok(texts.includes("data"), "current-folder breadcrumb shown");
  assert.ok(texts.includes("Favorites"), "Favorites section shown");
  assert.ok(texts.includes("Devices"), "Devices section shown");
  assert.ok(texts.includes("Network"), "Network section shown");
  assert.ok(texts.includes("No network locations"), "Network empty state shown");
  assert.ok(
    texts.some((t) => t.startsWith("4 items")),
    "status bar counts the items",
  );
  assert.ok(!texts.includes("Cut"), "no Cut without a selection");
  // Into alpha (ninth Tab: /, data, Search, View toggle, Info,
  // Home, Internal Drive, .., alpha), then back via the "data"
  // breadcrumb pill.
  pressTab(9);
  pressEnter(); // first tap selects the directory
  pressEnter(); // second tap opens it
  assert.ok(
    Sevyn._logs.includes("FILES listed /data/alpha (1)"),
    "breadcrumb navigation listing logged, logs=" + JSON.stringify(Sevyn._logs),
  );
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("alpha"), "breadcrumb shows the current folder");
  assert.ok(texts.includes("hello.txt"), "file inside shown");
  pressRect(crumbRect("data"));
  assert.ok(
    Sevyn._logs.includes("FILES listed /data (4)"),
    "breadcrumb pill navigates back, logs=" + JSON.stringify(Sevyn._logs),
  );
  // Live search: Tab to the field (Esc first — the crumb press may
  // have left keyboard focus on the pill), type to filter, then
  // clear with backspaces.
  pressEscape();
  pressTab(3); // /, data, Search
  type("beta");
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("beta.txt"), "search shows the match");
  assert.ok(!texts.includes("gamma.txt"), "search hides the non-match");
  assert.ok(
    texts.some((t) => t.startsWith("1 item")),
    "status bar counts the filtered items",
  );
  pressBackspace();
  pressBackspace();
  pressBackspace();
  pressBackspace();
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("gamma.txt"), "clearing the search restores the listing");
  assert.ok(
    texts.some((t) => t.startsWith("4 items")),
    "count restored",
  );
  // Into the empty folder: the illustrated empty state, not the
  // bare "Empty directory." string.
  pressEscape();
  pressTab(10); // /, data, Search, View toggle, Info, Home, Internal Drive, .., alpha, empty
  pressEnter(); // first tap selects the directory
  pressEnter(); // second tap opens it
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("This folder is empty"), "empty state title shown");
  assert.ok(texts.includes("Drag files here or use Paste"), "empty state hint shown");
  assert.ok(
    texts.some((t) => t.startsWith("0 items")),
    "empty folder counts zero",
  );
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  assert.ok(
    present.ops.some(
      (o) =>
        o.type === "image" &&
        typeof o.asset === "string" &&
        o.asset.endsWith("/file-icons/folder-violet.png"),
    ),
    "empty state draws the folder illustration",
  );
  // The info drawer: opens on the toggle, shows the current folder,
  // closes on the toggle again.
  pressRect(infoToggleRect());
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Info"), "info drawer opens");
  assert.ok(
    texts.some((t) => t.includes("/data/empty")),
    "drawer shows the current folder",
  );
  pressRect(infoToggleRect());
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(!texts.includes("Info"), "info drawer closes");
});

// Files right-click (M6: Genesis-drawn menus): drive a right-button
// press (0x111) at a presented rect, and read the menu back from
// the mock's recorded openMenu call — the menu itself is
// Genesis-drawn, so no panel is presented here (the 220-wide
// #1F2937 rect below is the negative assertion: nothing
// shell-drawn). A pick is fired through the mock's menuPick handler
// (as the real host would on a bridge menu-picked event), a dismiss
// through menuDismiss.
function rightClickRect(rect, x, y) {
  Sevyn._handlers.pointer({
    type: "button",
    x,
    y,
    button: 0x111,
    pressed: true,
    nodeId: rect.nodeId,
  });
}
function smallestRectAt(x, y) {
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  let best = null;
  for (const o of present.ops) {
    if (o.type !== "rect" || o.nodeId == null || o.nodeId < 0) continue;
    if (x < o.x || x >= o.x + o.w || y < o.y || y >= o.y + o.h) continue;
    if (!best || o.w * o.h < best.w * best.h) best = o;
  }
  assert.ok(best, `hit rect at (${x},${y}) found`);
  return best;
}
// The rect of a file row, found from its name text.
function fileRowRect(name) {
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  // Same selection-header duplication as gridCellRect above: the
  // header titles the selection with the same name and renders before
  // the rows, so take the last match (the row label). Pre-existing
  // failure on main.
  const matches = present.ops.filter((o) => o.type === "text" && o.text === name);
  const text = matches[matches.length - 1];
  assert.ok(text, `file row text ${JSON.stringify(name)} found`);
  const cx = text.x + text.w / 2;
  const cy = text.y + text.h / 2;
  const rect = smallestRectAt(cx, cy);
  assert.equal(rect.h, 36, `row for ${name} is 36 tall`);
  return { rect, cx, cy };
}
// The rect of a selection-header action button, found from its label
// text (Cut / Copy / Paste / Delete — the header only exists while a
// selection is shown, so the label is unique on screen).
function actionButtonRect(label) {
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  const text = present.ops.find((o) => o.type === "text" && o.text === label);
  assert.ok(text, `action button text ${JSON.stringify(label)} found`);
  const cx = text.x + text.w / 2;
  const cy = text.y + text.h / 2;
  return smallestRectAt(cx, cy);
}
// The Files list surface (the ScrollView's background rect): the only
// #f9fafb hit rect taller than a row.
function listSurfaceRect() {
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  const rect = present.ops.find(
    (o) =>
      o.type === "rect" &&
      o.nodeId != null &&
      o.nodeId >= 0 &&
      o.color === "#F9FAFB" &&
      o.h > 100,
  );
  assert.ok(rect, "list surface hit rect found");
  return rect;
}
function findMenuPanel() {
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  return present.ops.find(
    (o) => o.type === "rect" && o.color === "#1F2937" && o.w === 220,
  );
}
// The last Genesis menu open (the mock records every openMenu call
// across loadAs calls — _reset does not clear them — so the checks
// assert the last call, not a count).
const lastOpenMenuCall = () => Sevyn._openMenuCalls[Sevyn._openMenuCalls.length - 1];
// Fire a Genesis menu-picked / menu-dismissed event for an inline
// context menu, as the real host would on a bridge event.
const fireMenuPick = (item) => Sevyn._handlers.menuPick({ menu: "inline", item });
const fireMenuDismiss = () => Sevyn._handlers.menuDismiss({ menu: "inline" });
// A synchronous flush after a direct menuPick/menuDismiss fire:
// those handlers are app-registered (not the renderer's own), so
// their React work only flushes on the next tick — an Esc key event
// goes through the renderer's own handleKey, which flushes +
// presents synchronously. Esc is a no-op here: no app menu owns
// keys any more (Genesis owns menu keys), and it only clears the
// focus ring.
const flushSync = () => {
  Sevyn._handlers.key({ key: 1, pressed: true });
};

check(
  "files: right-click a row selects it and opens the Genesis menu; Copy and Delete act on it",
  () => {
    const handler = (cmd) => {
      // P2 facelift: Files reads the mode on mount — the checks
      // stage light, so the light-mode pins below (body #f9fafb,
      // selection tint) hold. Dark renders the same tree from the
      // dark pair.
      if (cmd === "sevyn settings get mode") return "0\nmode=light\n";
      if (cmd === 'sevyn files list "/data"')
        return "0\nd m4-files-test\nf slot-state.json\n";
      if (cmd === "sevyn files volumes")
        return "0\n/\tInternal Drive\t0\t1000000\t500000\n";
      if (cmd === "sevyn files clipboard") return "0\nempty\n";
      if (
        cmd ===
        'sevyn files clipboard set copy "/data/m4-files-test" "m4-files-test" directory'
      )
        return "0\nclipboard set: copy m4-files-test\n";
      if (cmd === 'sevyn files delete "/data/slot-state.json"')
        return "0\ndeleted /data/slot-state.json\n";
      return "1\nerror: no such directory\n";
    };
    loadAs(
      {
        id: "files",
        name: "Files",
        color: "#3b82f6",
        glyph: "F",
        permissions: ["cli.exec"],
      },
      filesBundle,
      handler,
    );
    // Right-click the directory row: selects it, opens the menu with
    // the selection's actions — and does NOT navigate into it (no onPress
    // from a right-click, so the select-again-to-open rule cannot fire).
    const dir = fileRowRect("m4-files-test");
    rightClickRect(dir.rect, dir.cx, dir.cy);
    let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(
      texts.some((t) => t.includes("Selected m4-files-test")),
      "right-click selected the row",
    );
    assert.ok(
      !Sevyn._logs.includes("FILES listed /data/m4-files-test (1)"),
      "right-click did not navigate into the directory",
    );
    // The menu is Genesis-drawn: the open call carries the items
    // (Paste disabled with an empty file clipboard), and no panel
    // is presented here.
    assert.deepEqual(
      lastOpenMenuCall(),
      {
        items: [
          { id: "cut", label: "Cut" },
          { id: "copy", label: "Copy" },
          { id: "paste", label: "Paste", disabled: true },
          { id: "delete", label: "Delete" },
          { id: "rename", label: "Rename" },
        ],
        x: dir.cx,
        y: dir.cy,
      },
      "menu offers the selection's actions",
    );
    assert.equal(findMenuPanel(), undefined, "no shell-drawn panel");
    // A pick runs the action: Copy copies the directory.
    fireMenuPick("copy");
    flushSync();
    assert.ok(
      Sevyn._logs.includes(
        'EXEC sevyn files clipboard set copy "/data/m4-files-test" "m4-files-test" directory',
      ),
      "menu Copy copies the right-clicked entry, logs=" + JSON.stringify(Sevyn._logs),
    );
    texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(
      texts.some((t) => t.includes("Copied m4-files-test")),
      "copy status shown",
    );
    // Reopen: Paste is enabled now that the clipboard holds the copy,
    // and a dismiss clears the pending dispatch.
    const dir2 = fileRowRect("m4-files-test");
    rightClickRect(dir2.rect, dir2.cx, dir2.cy);
    assert.deepEqual(
      lastOpenMenuCall().items,
      [
        { id: "cut", label: "Cut" },
        { id: "copy", label: "Copy" },
        { id: "paste", label: "Paste", disabled: false },
        { id: "delete", label: "Delete" },
        { id: "rename", label: "Rename" },
      ],
      "menu reopened with Paste enabled",
    );
    fireMenuDismiss();
    flushSync();
    const deletesBefore = Sevyn._logs.filter((l) =>
      l.startsWith("EXEC sevyn files delete "),
    ).length;
    fireMenuPick("delete");
    flushSync();
    assert.equal(
      Sevyn._logs.filter((l) => l.startsWith("EXEC sevyn files delete ")).length,
      deletesBefore,
      "stale pick after dismiss runs nothing",
    );
    // Right-click the file row, pick Delete in the menu.
    const file = fileRowRect("slot-state.json");
    rightClickRect(file.rect, file.cx, file.cy);
    assert.deepEqual(
      lastOpenMenuCall().items.map((i) => i.id),
      ["cut", "copy", "paste", "delete", "rename"],
      "menu offers the actions for the file",
    );
    fireMenuPick("delete");
    flushSync();
    assert.ok(
      Sevyn._logs.includes('EXEC sevyn files delete "/data/slot-state.json"'),
      "menu Delete deletes the right-clicked file, logs=" + JSON.stringify(Sevyn._logs),
    );
    texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(
      texts.some((t) => t.includes("Deleted slot-state.json")),
      "delete status shown",
    );
  },
);

check(
  "files: right-click on empty list space opens nothing with an empty clipboard",
  () => {
    const handler = (cmd) => {
      // P2 facelift: Files reads the mode on mount — the checks
      // stage light, so the light-mode pins below (body #f9fafb,
      // selection tint) hold. Dark renders the same tree from the
      // dark pair.
      if (cmd === "sevyn settings get mode") return "0\nmode=light\n";
      if (cmd === 'sevyn files list "/data"')
        return "0\nd m4-files-test\nf slot-state.json\n";
      if (cmd === "sevyn files volumes")
        return "0\n/\tInternal Drive\t0\t1000000\t500000\n";
      if (cmd === "sevyn files clipboard") return "0\nempty\n";
      return "1\nerror: no such directory\n";
    };
    loadAs(
      {
        id: "files",
        name: "Files",
        color: "#3b82f6",
        glyph: "F",
        permissions: ["cli.exec"],
      },
      filesBundle,
      handler,
    );
    const surface = listSurfaceRect();
    const opensBefore = Sevyn._openMenuCalls.length;
    // Below the last row, inside the list surface.
    rightClickRect(surface, surface.x + 100, surface.y + surface.h - 20);
    assert.equal(
      Sevyn._openMenuCalls.length,
      opensBefore,
      "no menu on empty space with an empty clipboard",
    );
  },
);

check("files: right-click on empty list space offers Paste alone and pastes", () => {
  let pasted = false;
  const handler = (cmd) => {
    // P2 facelift: Files reads the mode on mount — the checks
    // stage light, so the light-mode pins below (body #f9fafb,
    // selection tint) hold. Dark renders the same tree from the
    // dark pair.
    if (cmd === "sevyn settings get mode") return "0\nmode=light\n";
    if (cmd === 'sevyn files list "/data"')
      return pasted
        ? "0\nd m4-files-test\nd m4-files-test (1)\nf slot-state.json\n"
        : "0\nd m4-files-test\nf slot-state.json\n";
    if (cmd === "sevyn files volumes")
      return "0\n/\tInternal Drive\t0\t1000000\t500000\n";
    if (cmd === "sevyn files clipboard")
      return (
        '0\n{"kind":"copy","sourcePath":"/data/m4-files-test",' +
        '"sourceName":"m4-files-test","sourceKind":"directory"}\n'
      );
    if (cmd === 'sevyn files copy "/data/m4-files-test" "/data/m4-files-test (1)"') {
      pasted = true;
      return "0\ncopied /data/m4-files-test to /data/m4-files-test (1)\n";
    }
    return "1\nerror: no such directory\n";
  };
  loadAs(
    {
      id: "files",
      name: "Files",
      color: "#3b82f6",
      glyph: "F",
      permissions: ["cli.exec"],
    },
    filesBundle,
    handler,
  );
  const surface = listSurfaceRect();
  const x = surface.x + 100;
  const y = surface.y + surface.h - 20;
  rightClickRect(surface, x, y);
  assert.deepEqual(
    lastOpenMenuCall(),
    { items: [{ id: "paste", label: "Paste" }], x, y },
    "empty-space menu offers Paste alone",
  );
  assert.equal(findMenuPanel(), undefined, "no shell-drawn panel");
  fireMenuPick("paste");
  flushSync();
  assert.ok(
    Sevyn._logs.includes(
      'EXEC sevyn files copy "/data/m4-files-test" "/data/m4-files-test (1)"',
    ),
    "empty-space Paste pastes into the current directory, logs=" +
      JSON.stringify(Sevyn._logs),
  );
  const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Pasted m4-files-test (1)")),
    "paste status shown",
  );
  assert.ok(texts.includes("m4-files-test (1)"), "pasted entry listed");
});

check("browser: tabs on mount, address-bar navigation opens a page", () => {
  let tabCalls = 0;
  const seen = [];
  const handler = (cmd) => {
    seen.push(cmd);
    if (cmd === "sevyn browser tabs") {
      tabCalls++;
      if (tabCalls === 1) {
        return (
          "0\nTAB AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\tSevynOS M5 Test Page\t" +
          "http://10.0.2.2:18080/m5-page.html\n"
        );
      }
      return (
        "0\nTAB AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\tSevynOS M5 Test Page\t" +
        "http://10.0.2.2:18080/m5-page.html\n" +
        "TAB BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB\tSecond Page\t" +
        "http://10.0.2.2:18080/m5-page2.html\n"
      );
    }
    if (cmd === "sevyn browser status")
      return "0\nrunning: yes\ncdp: yes\ntabs: 1\nversion: Chrome/159.0.8150.0\n";
    if (cmd === "sevyn browser open http://10.0.2.2:18080/m5-page2.html")
      return (
        "0\nopened: http://10.0.2.2:18080/m5-page2.html\n" +
        "tab: BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB\tSecond Page\t" +
        "http://10.0.2.2:18080/m5-page2.html\n"
      );
    if (cmd.startsWith("sevyn browser embed")) return "0\nembedded: yes 0,96,800x376\n";
    return "0\n";
  };
  loadAs(
    {
      id: "browser",
      name: "Browser",
      color: "#0ea5e9",
      glyph: "B",
      // The stock Browser's manifest (v2/apps/make-bundles.py)
      // declares cli.exec + browser; the WebView gates on the
      // browser permission, so the harness must impersonate both.
      permissions: ["cli.exec", "browser"],
    },
    browserBundle,
    handler,
  );
  const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("SevynOS M5 Test Page")),
    "the open tab's title is shown",
  );
  assert.ok(
    texts.some((t) => t.includes("http://10.0.2.2:18080/m5-page.html")),
    "the active tab's URL is shown",
  );
  assert.ok(Sevyn._logs.includes("BROWSER tabs 1"), "mount refresh logged");
  type("http://10.0.2.2:18080/m5-page2.html");
  pressEnter();
  assert.ok(
    Sevyn._logs.includes(
      "BROWSER open title=Second Page url=http://10.0.2.2:18080/m5-page2.html",
    ),
    "open marker logged, logs=" + JSON.stringify(Sevyn._logs),
  );
  assert.ok(Sevyn._logs.includes("BROWSER tabs 2"), "refresh after open logged");
  // The first embed carries the WebView's measured rect: 0,96
  // here — the tab was already active at mount, so its title IS
  // showing above the WebView when it mounts (toolbar 44 + tab
  // strip 36 + the 16px title block, status bar 28 below). The
  // re-embed at the title-free rect (0,80,800x392) is async (it
  // arrives with the settle poll ~500 ms later), so no
  // synchronous check pins it — see the redirect test, where the
  // title never renders in the embedding commit and the first
  // embed is already 0,80,800x392.
  const embedCmds = seen.filter((c) => c.startsWith("sevyn browser embed-app"));
  assert.deepEqual(
    embedCmds,
    ["sevyn browser embed-app browser 0 96 800 376"],
    "first embed measures 0,96,800x376 (title shown), saw=" + JSON.stringify(embedCmds),
  );
});

check("browser: a redirected tab still triggers the embed", () => {
  // The server redirects the requested URL (google.com ->
  // www.google.com/): the tab's URL is not the requested one, so a
  // URL match never finds it — the app must track the tab by the
  // CDP id `browser open` just reported and still call
  // `sevyn browser embed`. Without the id tracking, go() polls for
  // the requested URL, never finds the tab, and the embed is never
  // attempted — the page stays detached with "embedded: no" and no
  // failure detail, exactly the 2026-11-29 GF65 report.
  const seen = [];
  let opened = false;
  const handler = (cmd) => {
    seen.push(cmd);
    if (cmd === "sevyn browser tabs") {
      if (!opened) return "0\n";
      return "0\nTAB " + "G".repeat(32) + "\tGoogle\thttps://www.google.com/\n";
    }
    if (cmd === "sevyn browser status")
      return "0\nrunning: yes\ncdp: yes\ntabs: 1\nversion: Chrome/159.0.8150.0\nembedded: no\n";
    if (cmd === "sevyn browser open https://google.com") {
      opened = true;
      return (
        "0\nopened: https://google.com\n" +
        "tab: " +
        "G".repeat(32) +
        "\tGoogle\thttps://www.google.com/\n"
      );
    }
    if (cmd.startsWith("sevyn browser embed")) return "0\nembedded: yes 0,96,800x376\n";
    return "0\n";
  };
  loadAs(
    {
      id: "browser",
      name: "Browser",
      color: "#0ea5e9",
      glyph: "B",
      // The stock Browser's manifest (v2/apps/make-bundles.py)
      // declares cli.exec + browser; the WebView gates on the
      // browser permission, so the harness must impersonate both —
      // with cli.exec alone the source-change effect never opens.
      permissions: ["cli.exec", "browser"],
    },
    browserBundle,
    handler,
  );
  type("google.com");
  pressEnter();
  assert.ok(
    seen.some((c) => c.startsWith("sevyn browser embed")),
    "the embed was attempted after a redirecting open, saw=" + JSON.stringify(seen),
  );
  assert.ok(
    Sevyn._logs.includes("BROWSER embedded yes 0,96,800x376"),
    "embed confirmation logged, logs=" + JSON.stringify(Sevyn._logs),
  );
  // The embed rect is MEASURED, not canned: the first embed-app
  // call carries the WebView's own rect. It is 0,80,800x392 here —
  // the title-free rect — because the title never renders in the
  // commit that first embeds: the active tab lands (setActiveId
  // in handleNav) only after the settle, by which time the embed
  // has already confirmed and the title stays hidden. (With a tab
  // already active at mount — the first browser test — the title
  // IS showing when the WebView mounts and the first embed is
  // 0,96,800x376.) The re-embed at the freed rect after the title
  // hides is async (it arrives with the settle poll ~500 ms
  // later), so no synchronous check pins it.
  const embedCmds = seen.filter((c) => c.startsWith("sevyn browser embed-app"));
  assert.deepEqual(
    embedCmds,
    ["sevyn browser embed-app browser 0 80 800 392"],
    "first embed measures 0,80,800x392 (title-free), saw=" + JSON.stringify(embedCmds),
  );
});

// --- browser multi-tab (bug 4) -----------------------------------------
// "+" opens a real second tab (a fresh --app instance) without
// replacing the first; switching tabs shows the first tab's URL
// again; closing the second leaves one tab. The canned handler is
// the CLI's multi-tab contract: open-tab adds a tab and makes it
// active, activate switches the active id, close removes the tab.
check(
  "browser: + opens a second tab, switching keeps both, closing one keeps the other",
  () => {
    const idA = "A".repeat(32);
    const idB = "B".repeat(32);
    let tabs = [
      {
        id: idA,
        title: "SevynOS M5 Test Page",
        url: "http://10.0.2.2:18080/m5-page.html",
      },
    ];
    const seen = [];
    const handler = (cmd) => {
      seen.push(cmd);
      if (cmd === "sevyn browser tabs") {
        let out = "0\n";
        for (const t of tabs) out += "TAB " + t.id + "\t" + t.title + "\t" + t.url + "\n";
        return out;
      }
      if (cmd === "sevyn browser status")
        return (
          "0\nrunning: yes\ncdp: yes\ntabs: " +
          tabs.length +
          "\nversion: Chrome/159.0.8150.0\n"
        );
      if (cmd === "sevyn browser open-tab about:blank") {
        tabs.push({ id: idB, title: "New Tab", url: "chrome://newtab/" });
        return "0\nopened: about:blank\ntab: " + idB + "\tNew Tab\tchrome://newtab/\n";
      }
      if (cmd === "sevyn browser activate " + idA) return "0\nactivated: " + idA + "\n";
      if (cmd === "sevyn browser activate " + idB) return "0\nactivated: " + idB + "\n";
      if (cmd === "sevyn browser close " + idB) {
        tabs = tabs.filter((t) => t.id !== idB);
        return "0\nclosed: " + idB + "\n";
      }
      if (cmd.startsWith("sevyn browser embed")) return "0\nembedded: yes 0,96,800x376\n";
      return "0\n";
    };
    loadAs(
      {
        id: "browser",
        name: "Browser",
        color: "#0ea5e9",
        glyph: "B",
        permissions: ["cli.exec", "browser"],
      },
      browserBundle,
      handler,
    );
    let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(
      texts.some((t) => t.includes("SevynOS M5 Test Page")),
      "the first tab is shown on mount",
    );
    // "+" opens a second (blank) tab — the first tab stays.
    tapPlus();
    assert.ok(
      seen.some((c) => c === "sevyn browser open-tab about:blank"),
      "+ calls open-tab, saw=" + JSON.stringify(seen),
    );
    texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(
      texts.some((t) => t.includes("SevynOS M5 Test P")),
      "the first tab is still shown after + (truncated in the strip)",
    );
    assert.ok(
      texts.some((t) => t.includes("New Tab")),
      "the second tab is shown after +",
    );
    assert.ok(Sevyn._logs.includes("BROWSER tabs 2"), "refresh after + logged tabs 2");
    // Switch back to the first tab: the strip still shows both, and
    // the active tab's URL is the first tab's again. (The chip shows
    // the title truncated to 18 chars by shortTitle, so tap that.)
    tapText("SevynOS M5 Test P…", 13);
    assert.ok(
      Sevyn._logs.includes("BROWSER activate id=" + idA),
      "activate logged, logs=" + JSON.stringify(Sevyn._logs),
    );
    texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(
      texts.some((t) => t.includes("http://10.0.2.2:18080/m5-page.html")),
      "the first tab's URL is shown after switching back",
    );
    assert.ok(
      texts.some((t) => t.includes("New Tab")),
      "the second tab is still in the strip after switching back",
    );
    // Close the second tab: one tab left, the first.
    tapTabClose("New Tab");
    assert.ok(
      seen.some((c) => c === "sevyn browser close " + idB),
      "close calls the CLI, saw=" + JSON.stringify(seen),
    );
    texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(
      texts.some((t) => t.includes("SevynOS M5 Test P")),
      "the first tab survives closing the second",
    );
    assert.ok(
      !texts.some((t) => t.includes("New Tab")),
      "the closed tab leaves the strip",
    );
    assert.ok(
      Sevyn._logs.includes("BROWSER tabs 1"),
      "refresh after close logged tabs 1",
    );
  },
);

// --- browser start page (Safari look) ------------------------------------
// A blank tab shows the Safari Start Page (Favorites, Suggestions,
// Privacy Report) instead of the WebView's blank placeholder; a
// favorite tap navigates through the normal path.
check("browser: blank tab shows the start page, a favorite navigates", () => {
  const seen = [];
  let tabs = [];
  const handler = (cmd) => {
    seen.push(cmd);
    if (cmd === "sevyn browser tabs") {
      let out = "0\n";
      for (const t of tabs) out += "TAB " + t.id + "\t" + t.title + "\t" + t.url + "\n";
      return out;
    }
    if (cmd === "sevyn browser status")
      return (
        "0\nrunning: yes\ncdp: yes\ntabs: " +
        tabs.length +
        "\nversion: Chrome/159.0.8150.0\n"
      );
    if (cmd === "sevyn browser open-tab about:blank") {
      tabs.push({ id: "B".repeat(32), title: "New Tab", url: "chrome://newtab/" });
      return (
        "0\nopened: about:blank\ntab: " + "B".repeat(32) + "\tNew Tab\tchrome://newtab/\n"
      );
    }
    if (cmd === "sevyn browser open https://www.google.com") {
      tabs = [{ id: "B".repeat(32), title: "Google", url: "https://www.google.com/" }];
      return (
        "0\nopened: https://www.google.com\ntab: " +
        "B".repeat(32) +
        "\tGoogle\thttps://www.google.com/\n"
      );
    }
    if (cmd.startsWith("sevyn browser embed")) return "0\nembedded: yes 0,96,800x376\n";
    return "0\n";
  };
  loadAs(
    {
      id: "browser",
      name: "Browser",
      color: "#0ea5e9",
      glyph: "B",
      permissions: ["cli.exec", "browser"],
    },
    browserBundle,
    handler,
  );
  // No tabs on mount: the start page shows, not a blank WebView.
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("FAVORITES")),
    "Favorites heading shown",
  );
  assert.ok(
    texts.some((t) => t.includes("SUGGESTIONS")),
    "Suggestions heading shown",
  );
  assert.ok(
    texts.some((t) => t.includes("Privacy Report")),
    "Privacy Report shown",
  );
  assert.ok(
    texts.some((t) => t.includes("93")),
    "illustrative tracker count shown",
  );
  // "+" opens a blank tab — the start page stays, with the tab in the strip.
  tapPlus();
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("New Tab")),
    "the new tab is in the strip",
  );
  assert.ok(
    texts.some((t) => t.includes("FAVORITES")),
    "start page still shown on a blank tab",
  );
  // Tapping the Google favorite navigates the tab to google.com.
  tapText("Google", 13);
  assert.ok(
    seen.some((c) => c === "sevyn browser open https://www.google.com"),
    "favorite opens its site, saw=" + JSON.stringify(seen),
  );
  assert.ok(
    Sevyn._logs.includes("BROWSER open title=Google url=https://www.google.com/"),
    "open marker logged, logs=" + JSON.stringify(Sevyn._logs),
  );
  // Seeded history is proven at the WebView level
  // (renderer-test.js: "blank-tab navigation seeds history, Back
  // returns to it") — a Back tap cannot run in this synchronous
  // check: the canGoBack state lands on the next macrotask tick,
  // so the tap would hit a stale closure with canGoBack=false and
  // do nothing. The navigation above is the half this harness
  // can prove synchronously.
});

// --- browser redesign (toolbar above the tab strip) --------------------
// The toolbar is the FIRST 44px row and the tab strip sits below
// it (36px); the address pill is centred in the toolbar band and
// a second "+" sits at the end of the tab strip.
check("browser: toolbar above the tab strip, pill centred, second + in the strip", () => {
  const idA = "A".repeat(32);
  const handler = (cmd) => {
    if (cmd === "sevyn browser tabs")
      return (
        "0\nTAB " + idA + "\tSevynOS M5 Test Page\thttp://10.0.2.2:18080/m5-page.html\n"
      );
    if (cmd === "sevyn browser status")
      return "0\nrunning: yes\ncdp: yes\ntabs: 1\nversion: Chrome/159.0.8150.0\n";
    if (cmd.startsWith("sevyn browser embed")) return "0\nembedded: yes 0,96,800x376\n";
    return "0\n";
  };
  loadAs(
    {
      id: "browser",
      name: "Browser",
      color: "#0ea5e9",
      glyph: "B",
      permissions: ["cli.exec", "browser"],
    },
    browserBundle,
    handler,
  );
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  // The tab title sits in the strip BELOW the toolbar band.
  const title = present.ops.find(
    (o) => o.type === "text" && o.text === "SevynOS M5 Test P…" && o.fontSize === 13,
  );
  assert.ok(title, "tab title shown");
  assert.ok(title.y >= 44, "tab strip is below the 44px toolbar, title y=" + title.y);
  // A 28x28 control in the toolbar band (the toolbar "+") and one
  // in the tab-strip band (the strip "+").
  assert.ok(
    present.ops.some(
      (o) => o.type === "rect" && o.w === 28 && o.h === 28 && o.y >= 0 && o.y < 44,
    ),
    "toolbar band has a 28x28 control",
  );
  assert.ok(
    present.ops.some(
      (o) => o.type === "rect" && o.w === 28 && o.h === 28 && o.y >= 44 && o.y < 80,
    ),
    "tab strip has its own 28x28 +",
  );
});

// --- browser keyboard shortcuts (Ctrl+T / Ctrl+L / Ctrl+W / Ctrl+C) -----
// Shortcuts go through the renderer's app-key-handler slot (an app
// calling Sevyn.onKey would replace the renderer's own key handler
// and break focus + TextInput keys). Ctrl+C in the focused address
// field copies the field's value — the URL after navigation —
// through the input's own copy path; the app handler's Ctrl+C
// branch is the fallback for when no input is focused.
check(
  "browser: Ctrl+T opens a tab, Ctrl+W closes it, Ctrl+L selects the address, Ctrl+C copies it",
  () => {
    const idA = "A".repeat(32);
    const idB = "B".repeat(32);
    let tabs = [
      {
        id: idA,
        title: "SevynOS M5 Test Page",
        url: "http://10.0.2.2:18080/m5-page.html",
      },
    ];
    const seen = [];
    const handler = (cmd) => {
      seen.push(cmd);
      if (cmd === "sevyn browser tabs") {
        let out = "0\n";
        for (const t of tabs) out += "TAB " + t.id + "\t" + t.title + "\t" + t.url + "\n";
        return out;
      }
      if (cmd === "sevyn browser status")
        return (
          "0\nrunning: yes\ncdp: yes\ntabs: " +
          tabs.length +
          "\nversion: Chrome/159.0.8150.0\n"
        );
      if (cmd === "sevyn browser open-tab about:blank") {
        tabs.push({ id: idB, title: "New Tab", url: "chrome://newtab/" });
        return "0\nopened: about:blank\ntab: " + idB + "\tNew Tab\tchrome://newtab/\n";
      }
      if (cmd === "sevyn browser close " + idB) {
        tabs = tabs.filter((t) => t.id !== idB);
        return "0\nclosed: " + idB + "\n";
      }
      if (cmd === "sevyn browser open http://10.0.2.2:18080/m5-page2.html") {
        tabs = [
          {
            id: idB,
            title: "SevynOS M5 Test Page 2",
            url: "http://10.0.2.2:18080/m5-page2.html",
          },
        ];
        return (
          "0\nopened: http://10.0.2.2:18080/m5-page2.html\ntab: " +
          idB +
          "\tSevynOS M5 Test Page 2\thttp://10.0.2.2:18080/m5-page2.html\n"
        );
      }
      if (cmd.startsWith("sevyn browser embed")) return "0\nembedded: yes 0,96,800x376\n";
      return "0\n";
    };
    loadAs(
      {
        id: "browser",
        name: "Browser",
        color: "#0ea5e9",
        glyph: "B",
        permissions: ["cli.exec", "browser"],
      },
      browserBundle,
      handler,
    );
    // Ctrl+T opens a second tab.
    Sevyn._handlers.key({ key: 20, pressed: true, ctrl: true });
    assert.ok(
      seen.some((c) => c === "sevyn browser open-tab about:blank"),
      "Ctrl+T opens a tab, saw=" + JSON.stringify(seen),
    );
    // Ctrl+W closes it again.
    Sevyn._handlers.key({ key: 17, pressed: true, ctrl: true });
    assert.ok(
      seen.some((c) => c === "sevyn browser close " + idB),
      "Ctrl+W closes the tab, saw=" + JSON.stringify(seen),
    );
    // Navigate, so the address field holds the URL: Ctrl+L first
    // (closing the tab re-activated the first tab and filled the
    // address with its URL, caret at the start — typing without
    // the select-all would prepend instead of replacing).
    Sevyn._handlers.key({ key: 38, pressed: true, ctrl: true });
    type("http://10.0.2.2:18080/m5-page2.html");
    pressEnter();
    assert.ok(
      seen.some((c) => c === "sevyn browser open http://10.0.2.2:18080/m5-page2.html"),
      "navigation ran, saw=" + JSON.stringify(seen),
    );
    // Ctrl+C in the focused address field copies the URL.
    pressCtrlC();
    assert.ok(
      Sevyn._clipboard === "http://10.0.2.2:18080/m5-page2.html",
      "Ctrl+C copies the address URL, clipboard=" + JSON.stringify(Sevyn._clipboard),
    );
    // Ctrl+L focuses the address and selects it all: typing
    // replaces the whole address instead of appending.
    Sevyn._handlers.key({ key: 38, pressed: true, ctrl: true });
    type("z");
    const inputTexts = Sevyn._presents[Sevyn._presents.length - 1].ops
      .filter((o) => o.type === "text" && o.y < 44)
      .map((o) => o.text);
    assert.ok(
      inputTexts.includes("z"),
      "Ctrl+L + type replaces the address, input=" + JSON.stringify(inputTexts),
    );
    assert.ok(
      !inputTexts.some((t) => t.includes("m5-page2")),
      "the old address is gone after Ctrl+L select-all, input=" +
        JSON.stringify(inputTexts),
    );
  },
);

// --- browser crash recovery --------------------------------------------
// Chromium dies mid-session: the next status read reports
// embedded:no, the refresh path logs BROWSER embedded died, and
// the WebView raises the crash flag. Recovery runs through
// Reload here (it shares reopenCurrent() with the fallback's
// Retry — the fallback UI itself renders on the next macrotask
// tick, so it is proven at the WebView level instead).
check("browser: embed death logs the crash, Reload re-opens the page", () => {
  const idA = "A".repeat(32);
  const idB = "B".repeat(32);
  const idC = "C".repeat(32);
  const page2 = "http://10.0.2.2:18080/m5-page2.html";
  const page3 = "http://10.0.2.2:18080/m5-page3.html";
  let tabs = [
    { id: idA, title: "SevynOS M5 Test Page", url: "http://10.0.2.2:18080/m5-page.html" },
  ];
  const seen = [];
  let dead = false;
  const handler = (cmd) => {
    seen.push(cmd);
    if (cmd === "sevyn browser tabs") {
      let out = "0\n";
      for (const t of tabs) out += "TAB " + t.id + "\t" + t.title + "\t" + t.url + "\n";
      return out;
    }
    if (cmd === "sevyn browser status")
      return dead
        ? "0\nrunning: no\ncdp: no\ntabs: 1\nversion: Chrome/159.0.8150.0\nembedded: no\n"
        : "0\nrunning: yes\ncdp: yes\ntabs: 1\nversion: Chrome/159.0.8150.0\nembedded: yes 0,96,800x376\n";
    if (cmd === "sevyn browser embedded-app browser")
      return dead ? "0\nembedded: no\n" : "0\nembedded: yes 0,96,800x376\n";
    if (cmd.startsWith("sevyn browser embed-app "))
      return dead ? "0\nembedded: no\n" : "0\nembedded: yes 0,96,800x376\n";
    if (cmd === "sevyn browser open " + page2) {
      tabs = [{ id: idB, title: "SevynOS M5 Test Page 2", url: page2 }];
      return (
        "0\nopened: " +
        page2 +
        "\ntab: " +
        idB +
        "\tSevynOS M5 Test Page 2\t" +
        page2 +
        "\n"
      );
    }
    if (cmd === "sevyn browser open " + page3) {
      tabs = [{ id: idC, title: "SevynOS M5 Test Page 3", url: page3 }];
      return (
        "0\nopened: " +
        page3 +
        "\ntab: " +
        idC +
        "\tSevynOS M5 Test Page 3\t" +
        page3 +
        "\n"
      );
    }
    if (cmd === "sevyn browser close " + idC) return "0\nclosed: " + idC + "\n";
    return "0\n";
  };
  loadAs(
    {
      id: "browser",
      name: "Browser",
      color: "#0ea5e9",
      glyph: "B",
      permissions: ["cli.exec", "browser"],
    },
    browserBundle,
    handler,
  );
  // Navigate to page2 — embeds fine.
  type(page2);
  pressEnter();
  assert.ok(
    Sevyn._logs.includes("BROWSER embedded yes 0,96,800x376"),
    "page2 embedded, logs=" + JSON.stringify(Sevyn._logs),
  );
  // Chromium dies: the next status read reports embedded:no. A
  // second navigation drives refresh() through the died
  // transition, and the synchronous death poll raises the crash.
  // The died marker is the synchronously observable half: the
  // fallback UI itself (icon + diagnostic + Retry) renders on
  // the next macrotask tick, so it cannot be read in this
  // synchronous check — it is proven at the WebView level
  // (renderer-test.js: "embed death raises the crash fallback").
  // Type the next URL while Chromium is still alive (typing
  // while dead re-attempts the embed once per keystroke), then
  // flip the death right before Enter so the navigation drives
  // the died transition. Ctrl+L first: the address still holds
  // the page2 URL, and typing without the select-all would
  // append to it.
  Sevyn._handlers.key({ key: 38, pressed: true, ctrl: true });
  type(page3);
  dead = true;
  pressEnter();
  assert.ok(
    Sevyn._logs.some((l) => l.startsWith("BROWSER embedded died")),
    "death logged, logs=" + JSON.stringify(Sevyn._logs),
  );
  // Recovery through Reload: it shares reopenCurrent() with the
  // fallback's Retry (close first, then re-open the dead URL).
  // Reload's gate (active !== null) was already true in the
  // stale render, so the tap fires synchronously — unlike Retry,
  // whose fallback text is not in the stale present yet.
  // Chromium revives on the retry's relaunch.
  dead = false;
  tapText("↻", 22);
  const opens = seen.filter((c) => c === "sevyn browser open " + page3);
  assert.ok(
    opens.length === 2,
    "Reload re-opens the dead page, opens=" + JSON.stringify(opens),
  );
});

// --- maps ----------------------------------------------------------------
// The Maps shell renders the title + Reload over a <WebView> pointed
// at the hosted map page. The mount effect opens the page (the
// source is set at mount, so the open only runs once the harness
// flushes — flushSync() fires the no-op key the renderer's
// handleKey flushes + presents on). MAP_URL must match
// buildMapUrl({}) (pinned by test/maps-test.js).
const MAP_URL = "https://store.sevynOS.org/maps/index.html?center=0,0&zoom=2";

function mapsHandler(seen) {
  const id = "M".repeat(32);
  let opened = false;
  return (cmd) => {
    seen.push(cmd);
    if (cmd === "sevyn browser tabs") {
      if (!opened) return "0\n";
      return "0\nTAB " + id + "\tSevynOS Maps\t" + MAP_URL + "\n";
    }
    if (cmd === "sevyn browser open " + MAP_URL) {
      opened = true;
      return (
        "0\nopened: " + MAP_URL + "\ntab: " + id + "\tSevynOS Maps\t" + MAP_URL + "\n"
      );
    }
    if (cmd.startsWith("sevyn browser embed")) return "0\nembedded: yes 0,44,800x428\n";
    return "0\n";
  };
}

function loadMapsAs(seen) {
  return loadAs(
    {
      id: "maps",
      name: "Maps",
      color: "#15803d",
      glyph: "M",
      // The Maps manifest (v2/apps/make-bundles.py standalone
      // block) declares cli.exec + browser; the WebView gates on
      // the browser permission, so the harness must impersonate
      // both — with cli.exec alone the source-change effect never
      // opens.
      permissions: ["cli.exec", "browser"],
    },
    mapsBundle,
    mapsHandler(seen),
  );
}

check("maps: shell renders, WebView opens the map page", () => {
  const seen = [];
  loadMapsAs(seen);
  flushSync();
  const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Maps"), "title shown");
  assert.ok(texts.includes("Reload"), "reload button shown");
  // The settled status-bar text is NOT asserted here: the mount
  // effect opens + settles synchronously (the logs below prove it),
  // but the re-render from the settle-driven state update presents
  // on the next tick — the async maps check at the end of this file
  // pins the settled status text after a macrotask flush (same
  // pattern as the music scan / store catalog waits).
  assert.ok(
    seen.some((c) => c === "sevyn browser open " + MAP_URL),
    "the map page was opened, saw=" + JSON.stringify(seen),
  );
  assert.ok(
    Sevyn._logs.includes("MAPS open title=SevynOS Maps url=" + MAP_URL),
    "open marker logged, logs=" + JSON.stringify(Sevyn._logs),
  );
  assert.ok(
    Sevyn._logs.includes("MAPS embedded yes 0,44,800x428"),
    "embed confirmation logged, logs=" + JSON.stringify(Sevyn._logs),
  );
  // The embed rect is MEASURED, not canned: header 44 + status
  // bar 28 at 800x500 leaves the WebView 0,44,800x428 (the mock
  // value — on-device the same chrome gives the same arithmetic).
  const embedCmds = seen.filter((c) => c.startsWith("sevyn browser embed-app"));
  assert.deepEqual(
    embedCmds,
    ["sevyn browser embed-app maps 0 44 800 428"],
    "first embed measures 0,44,800x428, saw=" + JSON.stringify(embedCmds),
  );
});

check("maps: reload re-opens the map page", () => {
  const seen = [];
  loadMapsAs(seen);
  flushSync();
  tapText("Reload", 14);
  const opens = seen.filter((c) => c === "sevyn browser open " + MAP_URL);
  assert.ok(
    opens.length === 2,
    "Reload re-opens the map page, opens=" + JSON.stringify(opens),
  );
});

// --- M10 comms -----------------------------------------------------------
// Canned `sevyn comms` answers. `loggedIn` flips the mount between
// the login form and the room/call screens.
function commsHandler(loggedIn, calls) {
  return (cmd) => {
    if (cmd === "sevyn comms status")
      return loggedIn
        ? '0\n{"loggedIn":true,"userId":"@alice:test.local","homeserver":"https://matrix.sevynid.com","deviceId":"SEVYNTEST","rooms":2,"calls":[],"bridge":"chromium"}'
        : '0\n{"loggedIn":false,"userId":null,"homeserver":"https://matrix.sevynid.com","deviceId":null,"rooms":0,"calls":[],"bridge":"chromium"}';
    if (cmd === "sevyn comms rooms")
      return loggedIn
        ? '0\n{"rooms":[{"roomId":"!general:test.local","name":"General","encrypted":true,"members":["@alice:test.local","@bob:test.local"],"lastMessage":{"sender":"@bob:test.local","body":"Hello from bob","ts":1794355200000}},{"roomId":"!plain:test.local","name":"Plain room","encrypted":false,"members":["@alice:test.local"],"lastMessage":null}]}'
        : '0\n{"rooms":[]}';
    if (cmd === "sevyn comms calls")
      return "0\n" + JSON.stringify({ calls: calls || [] });
    if (cmd === "sevyn comms rcs status")
      return '0\n{"staged":true,"state":"no carrier backend","detail":"RCS is staged in M10: SIP/MSRP skeleton only."}';
    if (cmd.startsWith('sevyn comms messages "!general:test.local"'))
      return '0\n{"messages":[{"eventId":"$1","sender":"@bob:test.local","type":"m.room.message","encrypted":true,"decrypted":true,"body":"Hello from bob","ts":1794355200000},{"eventId":"$2","sender":"@alice:test.local","type":"m.room.message","encrypted":true,"decrypted":true,"body":"Hi bob","ts":1794355201000}]}';
    if (cmd.startsWith("sevyn comms login"))
      return '0\n{"userId":"@alice:test.local","deviceId":"SEVYNTEST"}';
    if (cmd.startsWith("sevyn comms send")) return '0\n{"eventId":"$sent1"}';
    return "0\n";
  };
}

function loadCommsAs(appId, name, loggedIn, calls) {
  return loadAs(
    { id: appId, name, color: "#22c55e", glyph: "M", permissions: ["cli.exec"] },
    commsBundle,
    commsHandler(loggedIn, calls),
  );
}

check("comms messages (logged out): login form renders", () => {
  loadCommsAs("messages", "Messages", false);
  const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Messages"), "app title shown");
  assert.ok(texts.includes("SIGN IN WITH SEVYN ID"), "Sevyn ID sign-in section shown");
  assert.ok(texts.includes("Sign in with Sevyn ID"), "Sevyn ID sign-in button shown");
  assert.ok(texts.includes("OR LOG IN WITH MATRIX"), "Matrix fallback section shown");
  assert.ok(
    texts.some((t) => t.includes("@you:sevynid.com")),
    "Matrix ID placeholder shown",
  );
  assert.ok(
    Sevyn._logs.includes("COMMS app=messages loggedIn=no"),
    "mount logged, logs=" + JSON.stringify(Sevyn._logs),
  );
});

check("comms messages (logged in): room list + staged RCS card", () => {
  loadCommsAs("messages", "Messages", true);
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("General")),
    "room name shown",
  );
  assert.ok(texts.includes("Plain room"), "second room shown");
  assert.ok(
    texts.some((t) => t.includes("Hello from bob")),
    "last message shown",
  );
  assert.ok(
    texts.some((t) => t.includes("RCS — carrier setup required")),
    "RCS staged honestly, not as working",
  );
  tapText("Refresh", 15);
  assert.ok(
    Sevyn._logs.includes("COMMS rooms=2"),
    "rooms refresh logged, logs=" + JSON.stringify(Sevyn._logs),
  );
});

// P4 two-pane: the thread opens beside the list instead of
// replacing it, and the thread pane shows its empty state until a
// room is picked.
check("comms messages (logged in): two-pane list + thread", () => {
  loadCommsAs("messages", "Messages", true);
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.includes("Select a conversation"),
    "thread empty state shown before a room is picked",
  );
  assert.ok(texts.includes("General · encrypted"), "room row shown");
  // Redesign: dense edge-to-edge 64px rows with hairline
  // separators, and no permanent DM input — "New message" lives
  // behind the plus button.
  assert.ok(!texts.includes("CONVERSATIONS"), "no section heading over the rows");
  assert.ok(
    !texts.some((t) => t.includes("@friend:sevynid.com")),
    "DM input hidden behind the plus on mount",
  );
  const ops = Sevyn._presents[Sevyn._presents.length - 1].ops;
  const rowText = ops.find(
    (o) => o.type === "text" && o.text === "General · encrypted" && o.fontSize === 13,
  );
  assert.ok(rowText, "room name at headline 13");
  const rowRect = ops.find(
    (o) =>
      o.type === "rect" &&
      o.nodeId != null &&
      o.nodeId >= 0 &&
      rowText.x + rowText.w / 2 >= o.x &&
      rowText.x + rowText.w / 2 < o.x + o.w &&
      rowText.y + rowText.h / 2 >= o.y &&
      rowText.y + rowText.h / 2 < o.y + o.h,
  );
  assert.ok(rowRect, "room row hit rect found");
  assert.equal(rowRect.h, 64, "row is 64px tall");
  assert.equal(rowRect.w, 300, "row runs edge-to-edge across the 300px sidebar");
  assert.ok(
    ops.filter((o) => o.type === "rect" && o.h === 1 && o.color === "#FFFFFF14").length >=
      2,
    "hairline separators under the rows",
  );
  tapText("General · encrypted", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Hello from bob")),
    "thread message shown",
  );
  assert.ok(
    texts.includes("Plain room"),
    "room list stays visible beside the open thread",
  );
  assert.ok(
    texts.some((t) => t.includes("End-to-end encrypted")),
    "thread encryption state shown",
  );
  assert.ok(
    texts.some((t) => t.includes("Write a message")),
    "composer shown beside the list",
  );
});

// Redesign: consecutive messages from one sender group into one
// cluster — the sender name and the meta render once per cluster,
// not once per bubble.
check("comms messages (logged in): redesign — bubbles group by sender", () => {
  const handler = (cmd) => {
    if (cmd.startsWith('sevyn comms messages "!general:test.local"'))
      return (
        "0\n" +
        JSON.stringify({
          messages: [
            {
              eventId: "$1",
              sender: "@bob:test.local",
              type: "m.room.message",
              encrypted: true,
              decrypted: true,
              body: "First",
              ts: 1794355200000,
            },
            {
              eventId: "$2",
              sender: "@bob:test.local",
              type: "m.room.message",
              encrypted: true,
              decrypted: true,
              body: "Second",
              ts: 1794355201000,
            },
            {
              eventId: "$3",
              sender: "@alice:test.local",
              type: "m.room.message",
              encrypted: true,
              decrypted: true,
              body: "Reply",
              ts: 1794355202000,
            },
          ],
        })
      );
    return commsHandler(true)(cmd);
  };
  loadAs(
    {
      id: "messages",
      name: "Messages",
      color: "#22c55e",
      glyph: "M",
      permissions: ["cli.exec"],
    },
    commsBundle,
    handler,
  );
  tapText("General · encrypted", 13);
  const ops = Sevyn._presents[Sevyn._presents.length - 1].ops;
  const texts = ops.filter((o) => o.type === "text").map((o) => o.text);
  assert.ok(
    texts.includes("First") && texts.includes("Second") && texts.includes("Reply"),
    "all three grouped messages shown",
  );
  assert.equal(
    texts.filter((t) => t === "bob").length,
    1,
    "sender name once per cluster",
  );
  const meta10 = ops.filter((o) => o.type === "text" && o.fontSize === 10);
  assert.equal(
    meta10.filter((o) => o.text.includes("Encrypted")).length,
    1,
    "one encrypted meta per cluster",
  );
  assert.equal(
    meta10.filter((o) => o.text.includes("Sent")).length,
    1,
    "one sent meta per cluster",
  );
});

check("comms calls (logged in): start-call screen + audio/video call buttons", () => {
  loadCommsAs("calls", "Calls", true);
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Calls"), "app title shown");
  assert.ok(texts.includes("+ New Call"), "new-call button shown");
  assert.ok(
    texts.some((t) => t.includes("Enter Sevyn ID or handle")),
    "call-target placeholder shown",
  );
  assert.ok(texts.includes("Video Call"), "video call button shown");
  assert.ok(texts.includes("Audio Call"), "audio call button shown");
  assert.ok(!texts.includes("Legacy"), "no legacy toggle in the UI");
  assert.ok(!texts.includes("MatrixRTC"), "no transport toggle in the UI");
  // Each button starts the call with its kind: with no target the
  // audio button reports the missing target instead of dialling.
  tapText("Audio Call", 15);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.includes("Enter a Matrix ID or room ID to call."),
    "audio button needs a target first",
  );
});

check("comms calls (logged in): incoming call banner", () => {
  loadCommsAs("calls", "Calls", true, [
    {
      callId: "sevyn-incoming1",
      roomId: "!general:test.local",
      peer: "@bob:test.local",
      video: false,
      direction: "incoming",
      state: "incoming",
      media: "none",
    },
  ]);
  const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Calls"), "app title shown");
  assert.ok(
    texts.some((t) => t.includes("Incoming voice call")),
    "incoming banner shown",
  );
  assert.ok(texts.includes("Accept"), "accept button shown");
  assert.ok(texts.includes("Decline"), "decline button shown");
});

// --- Camera --------------------------------------------------------------
// Canned `sevyn camera` + `sevyn files` answers. `consent` flips the
// mount between the first-use Allow screen and the camera view;
// `available` flips between the live view and the no-device state.
function cameraHandler({ consent, available, photos }) {
  const listed = photos.slice();
  return (cmd) => {
    if (cmd === "sevyn camera status")
      return available
        ? '0\n{"ok":true,"available":true,"device":"/dev/video0","driver":"uvcvideo"}'
        : '0\n{"ok":true,"available":false,"device":null}';
    if (cmd === "sevyn files list /data/camera")
      return consent ? "0\nf .consent\n" : "0\n";
    if (cmd === "sevyn files list /data/photos")
      return "0\n" + listed.map((p) => "f " + p + "\n").join("");
    if (cmd === "sevyn camera preview")
      return '0\n{"ok":true,"available":true,"device":"/dev/video0","width":640,"height":360,"png":"/data/camera/preview-1.png","rgba":"/data/camera/preview-1.rgba","frame":1}';
    if (cmd.startsWith("sevyn camera capture ")) {
      const name = cmd.slice("sevyn camera capture /data/photos/".length);
      listed.push(name);
      return (
        '0\n{"ok":true,"path":"/data/photos/' +
        name +
        '","width":1280,"height":720,"size":12345}'
      );
    }
    if (cmd.startsWith("sevyn camera decode ")) {
      const parts = cmd.split(" ");
      return (
        '0\n{"ok":true,"available":true,"width":1280,"height":720,"png":"/data/camera/view-1.png","rgba":"' +
        parts[parts.length - 1] +
        '"}'
      );
    }
    return "0\n";
  };
}

function loadCameraAs(handler) {
  return loadAs(
    {
      id: "camera",
      name: "Camera",
      color: "#14b8a6",
      glyph: "O",
      permissions: ["camera", "cli.exec"],
    },
    cameraBundle,
    handler,
  );
}

check("camera (no consent): first-use Allow screen", () => {
  loadCameraAs(cameraHandler({ consent: false, available: true, photos: [] }));
  const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.some((t) => t.includes("Allow Camera to use your camera?")),
    "consent prompt shown",
  );
  assert.ok(texts.includes("Allow camera"), "allow button shown");
  assert.ok(texts.includes("Not now"), "decline button shown");
});

check("camera (no device): honest no-camera state + Retry", () => {
  loadCameraAs(
    cameraHandler({
      consent: true,
      available: false,
      photos: ["01-mountain-golden-hour.jpg"],
    }),
  );
  const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("No camera yet"), "no-device title shown");
  assert.ok(
    texts.some((t) => t.includes("No usable Video4Linux")),
    "honest reason shown",
  );
  tapText("Retry", 15);
  assert.ok(
    Sevyn._logs.includes("CAMERA status available=no"),
    "retry re-reads status, logs=" + JSON.stringify(Sevyn._logs),
  );
});

// Regression: GF65 Camera rendered fully blank (white) and never
// asked camd for a frame. A throw during the first render — any of
// the mount-time reads throwing — made the reconciler swallow the
// whole tree (render error, 0 ops) so the poll effect never ran.
// The reads now degrade to safe defaults and log the throw, so the
// app must still paint a screen instead of blanking.
check("camera (exec throws at mount): still paints, no blank window", () => {
  loadCameraAs(() => {
    throw new Error("exec exploded");
  });
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  assert.ok(present.ops.length > 0, "mount still paints ops");
  const texts = textsOf(present);
  assert.ok(
    texts.some((t) => t.includes("Allow Camera to use your camera?")),
    "consent screen shown (safe degradation), texts=" + JSON.stringify(texts),
  );
  assert.ok(
    Sevyn._logs.some((l) => l.startsWith("CAMERA status read failed")),
    "throw logged, logs=" + JSON.stringify(Sevyn._logs),
  );
});

// --- Photos (redesign, REPORT.md §7) ------------------------------------
// The mount scan reads /data/photos (recursive to depth 3) plus /data
// top-level files; dates come from file names, so the fixture mixes
// dated and dateless names. The library JSON is absent by default
// (the cat answers 1), so favourites + albums start empty.
const PHOTOS_FILES = {
  "/data/photos": [
    "IMG_20261207_b.png",
    "IMG_20261207_a.jpg",
    "IMG_20261201_a.jpg",
    "holiday.png",
    "clip.mp4",
  ],
  "/data": ["IMG_20261205_top.jpg"],
};

function photosHandler(opts) {
  const library = (opts && opts.library) || null;
  const writes = (opts && opts.writes) || [];
  const deletes = (opts && opts.deletes) || [];
  return (cmd) => {
    if (cmd === "sevyn settings get mode") return "0\nmode=light\n";
    if (cmd === "sevyn settings get accent") return "0\naccent=violet\n";
    if (cmd === "sevyn files list /data/photos")
      return "0\n" + PHOTOS_FILES["/data/photos"].map((f) => "f " + f + "\n").join("");
    if (cmd === "sevyn files list /data")
      return "0\n" + PHOTOS_FILES["/data"].map((f) => "f " + f + "\n").join("");
    if (cmd === 'sevyn files cat "/data/photos/.photos-library.json"')
      return library === null ? "1\n" : "0\n" + library;
    if (cmd === "sevyn files mkdir /data/photos") return "0\n";
    if (cmd.startsWith('sevyn files write "/data/photos/.photos-library.json" ')) {
      writes.push(cmd);
      return "0\n";
    }
    if (cmd.startsWith("sevyn files delete ")) {
      deletes.push(cmd);
      return "0\n";
    }
    if (cmd.startsWith("sevyn files clipboard set copy ")) return "0\n";
    return "0\n";
  };
}

function loadPhotosAs(handler) {
  return loadAs(
    {
      id: "photos",
      name: "Photos",
      color: "#f59e0b",
      glyph: "P",
      permissions: ["cli.exec"],
    },
    photosBundle,
    handler,
  );
}

// Tap a library cell by its file-name label: the cell is the
// smallest hit rect containing the label centre (the ScrollView
// behind it owns onPress too, so tapText's first-rect search would
// hit the ScrollView instead).
function tapPhotoCell(name) {
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  const text = present.ops.find((o) => o.type === "text" && o.text === name);
  assert.ok(text, `photo cell text ${JSON.stringify(name)} found`);
  const rect = smallestRectAt(text.x + text.w / 2, text.y + text.h / 2);
  Sevyn._handlers.pointer({
    type: "button",
    x: text.x + text.w / 2,
    y: text.y + text.h / 2,
    button: 1,
    pressed: true,
    nodeId: rect.nodeId,
  });
}

// Tap a viewer control by its label: the viewer canvas is a
// whole-window Pressable emitted before the toolbar, so tapText's
// first-rect search would hit the canvas — use the smallest hit
// rect containing the label centre, like tapPhotoCell.
function tapViewerText(label, fontSize) {
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  const text = present.ops.find(
    (o) => o.type === "text" && o.text === label && o.fontSize === fontSize,
  );
  assert.ok(text, `viewer text ${JSON.stringify(label)} found`);
  const rect = smallestRectAt(text.x + text.w / 2, text.y + text.h / 2);
  Sevyn._handlers.pointer({
    type: "button",
    x: text.x + text.w / 2,
    y: text.y + text.h / 2,
    button: 1,
    pressed: true,
    nodeId: rect.nodeId,
  });
}

check("photos: library groups by day, PNG paints, JPG is an honest tile", () => {
  loadPhotosAs(photosHandler());
  const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("December 7, 2026"), "Dec 7 group shown");
  assert.ok(texts.includes("2 photos"), "Dec 7 count shown");
  assert.ok(texts.includes("December 5, 2026"), "top-level /data photo grouped");
  assert.ok(texts.includes("December 1, 2026"), "Dec 1 group shown");
  assert.ok(texts.includes("Undated"), "dateless group shown");
  assert.ok(texts.includes("Library"), "Library segment shown");
  assert.ok(texts.includes("Albums"), "Albums segment shown");
  assert.ok(texts.includes("Memories"), "Memories segment shown");
  assert.ok(texts.includes("6 photos"), "status bar counts the library");
  // The PNG is a real image op; the JPG has no decoder yet, so it
  // renders its honest type tile instead of a fake thumbnail.
  const present = Sevyn._presents[Sevyn._presents.length - 1];
  const png = present.ops.find(
    (o) => o.type === "image" && o.asset === "/data/photos/IMG_20261207_b.png",
  );
  assert.ok(png, "PNG tile is a real image op");
  assert.ok(texts.includes("JPG"), "JPG tile says JPG");
});

check("photos: empty library shows the honest empty state", () => {
  const emptyHandler = (cmd) => {
    if (cmd === "sevyn settings get mode") return "0\nmode=light\n";
    if (cmd === "sevyn settings get accent") return "0\naccent=violet\n";
    if (cmd === "sevyn files list /data/photos") return "0\n";
    if (cmd === "sevyn files list /data") return "0\n";
    if (cmd === 'sevyn files cat "/data/photos/.photos-library.json"') return "1\n";
    return "0\n";
  };
  loadPhotosAs(emptyHandler);
  const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("No photos yet"), "empty title shown");
  assert.ok(texts.includes("Import from Files…"), "import action shown");
  tapText("Import from Files…", 13);
  assert.ok(
    Sevyn._logs.includes("LAUNCH files"),
    "import launches Files, logs=" + JSON.stringify(Sevyn._logs),
  );
});

check("photos: Albums shows smart albums; Videos opens its detail", () => {
  loadPhotosAs(photosHandler());
  tapText("Albums", 13);
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Smart Albums"), "smart shelf shown");
  assert.ok(texts.includes("Favourites"), "Favourites smart album shown");
  assert.ok(texts.includes("Recents"), "Recents smart album shown");
  assert.ok(texts.includes("Screenshots"), "Screenshots smart album shown");
  assert.ok(texts.includes("Videos"), "Videos smart album shown");
  assert.ok(texts.includes("Your Albums"), "user albums section shown");
  assert.ok(
    texts.includes("No albums yet — tap + New Album to make one."),
    "no user albums yet",
  );
  tapText("Videos", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("clip.mp4"), "Videos detail lists the clip");
  assert.ok(!texts.includes("IMG_20261207_a.jpg"), "Videos detail excludes photos");
});

check("photos: viewer opens on tap, Right steps, Esc closes", () => {
  loadPhotosAs(photosHandler());
  tapPhotoCell("IMG_20261207_b.png");
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("‹ Library"), "viewer top bar shown");
  assert.ok(texts.includes("Info"), "viewer Info button shown");
  assert.ok(texts.includes("Edit"), "viewer toolbar shown");
  // Newest first: b.png, then a.jpg.
  Sevyn._handlers.key({ key: 106, pressed: true }); // Right
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("IMG_20261207_a.jpg"), "Right steps to the next photo");
  assert.ok(!texts.includes("IMG_20261207_b.png"), "previous photo left the viewer");
  pressEscape();
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("December 7, 2026"), "Esc closes back to the library");
});

check("photos: search Media Types filter narrows to videos", () => {
  loadPhotosAs(photosHandler());
  tapText("Search", 13);
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("6 results"), "all photos match an empty query");
  tapText("Media Types", 13);
  tapText("Videos", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("1 result"), "one video in the fixture");
  assert.ok(texts.includes("clip.mp4"), "the video is shown");
  assert.ok(!texts.includes("IMG_20261207_a.jpg"), "photos are filtered out");
});

check("photos: Select mode + Delete asks, then deletes one photo", () => {
  const deletes = [];
  loadPhotosAs(photosHandler({ deletes }));
  tapText("Select", 13);
  tapPhotoCell("IMG_20261207_b.png");
  let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("1 selected"), "selection counted");
  assert.ok(texts.includes("Add to Album"), "floating bar shown");
  assert.ok(texts.includes("Share"), "Share action shown");
  tapText("Delete", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(texts.includes("Delete 1?"), "delete confirm shown");
  tapText("Delete", 13);
  texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(!texts.includes("IMG_20261207_b.png"), "deleted photo left the library");
  assert.ok(texts.includes("Deleted 1 photo."), "delete status shown");
  assert.ok(
    deletes.some((c) => c === 'sevyn files delete "/data/photos/IMG_20261207_b.png"'),
    "delete CLI issued, deletes=" + JSON.stringify(deletes),
  );
});

check("photos: viewer Favourite persists, Share stages the clipboard", () => {
  const writes = [];
  loadPhotosAs(photosHandler({ writes }));
  tapPhotoCell("IMG_20261207_b.png");
  tapViewerText("♥", 20);
  assert.ok(
    writes.some((c) =>
      c.startsWith('sevyn files write "/data/photos/.photos-library.json" '),
    ),
    "favourite persisted, writes=" + JSON.stringify(writes),
  );
  tapViewerText("Share", 13);
  assert.ok(
    Sevyn._logs.includes(
      'EXEC sevyn files clipboard set copy "/data/photos" "IMG_20261207_b.png" file',
    ),
    "share staged the clipboard, logs=" + JSON.stringify(Sevyn._logs),
  );
  // Close the viewer so the chrome auto-hide timer (Photos.tsx,
  // CHROME_HIDE_MS) does not outlive this check: unmount alone
  // does not flush effect cleanup in this harness, so a pending
  // timer would fire during a later check, re-present the stale
  // Photos tree, and clobber that check's present (the calls
  // preview's Refresh tap). Esc runs closeViewer, which clears
  // the timer.
  pressEscape();
  const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  assert.ok(
    texts.includes("December 7, 2026"),
    "Esc closes back to the library, viewer timer cleared",
  );
});

// --- Music ---------------------------------------------------------------
// The library comes from the mock's fake audiod (Sevyn._audio): the
// scan returns 2 tracks (01-sunrise-acoustic.wav 21.5 s, song.mp3
// 200 s). The files-list fallback answers through the exec handler
// below; MUSIC_TRACKS is the /data fixture it lists. Stubbing
// Sevyn.audioScan per check scripts a scan failure (fallback) or an
// extra track (failed play) — the stub is restored at the end of
// the check, because loadAs/_reset does not restore host functions.
const MUSIC_TRACKS = [
  "01-sunrise-acoustic.wav",
  "02-midnight-jazz.wav",
  "03-ocean-breeze.wav",
  "04-city-lights.wav",
  "05-forest-dawn.wav",
  "06-desert-drive.wav",
  "07-starlight-lullaby.wav",
];

function musicFilesHandler(files) {
  const listed = files || MUSIC_TRACKS;
  return (cmd) => {
    if (cmd === "sevyn files list /data")
      return "0\n" + listed.map((f) => "f " + f + "\n").join("");
    return "0\n";
  };
}

function loadMusicAs(handler, permissions) {
  return loadAs(
    {
      id: "music",
      name: "Music",
      color: "#ec4899",
      glyph: "M",
      permissions: permissions || ["cli.exec"],
    },
    musicBundle,
    handler,
  );
}

// The Music transport is icon-only (mockup): the staged symbol
// assets the transport taps use. The transport glyphs are
// mode-aware (the symbolDarkPath pattern): under musicFilesHandler
// the mode read finds no `mode` setting, so the mode is the dark
// default and every transport glyph renders the white variant —
// Previous / Next on the bar, Play / Pause on the violet button
// alike. (The dark variants apply only in light mode.)
const MUSIC_ICON_DIR = "/usr/share/sevyn/shell/icons";
const MUSIC_PREV = MUSIC_ICON_DIR + "/symbols/previous.png";
const MUSIC_NEXT = MUSIC_ICON_DIR + "/symbols/next.png";
const MUSIC_PAUSE = MUSIC_ICON_DIR + "/symbols/pause.png";
const MUSIC_PLAY = MUSIC_ICON_DIR + "/symbols/play.png";

// Async flows (login + open room + send): the mock's execAsync
// resolves on a microtask, so flush with setImmediate after each tap.
const flush = () => new Promise((r) => setImmediate(r));
async function checkAsync(name, fn) {
  await fn();
  passed++;
  console.log("ok - " + name);
}

// The mount scan is async: give the passive effect a macrotask to
// fire, then flush the adapter promise's microtasks (same pattern
// as the camera preview check below).
async function waitForMusicScan() {
  await new Promise((r) => setTimeout(r, 100));
  await flush();
  await flush();
}

(async () => {
  // --- maps (async) ------------------------------------------------------
  // The settled status-bar text lands only after a macrotask flush:
  // the mount effect opens + settles synchronously (the sync maps
  // check pins the mount, open, embed, and reload from the logs),
  // but the re-render from the settle-driven state update presents
  // on the next tick (same pattern as the music scan / store
  // catalog waits below). Only the settled URL is pinned here: the
  // "embedded: yes …" suffix depends on the mock's visible-rect
  // measurement, which flips to "no" when a re-render measures
  // before the window size lands — the embed itself is pinned
  // synchronously by the logs + exec calls in the sync check, and
  // the URL text is what proves the settle re-render presented.
  await checkAsync("maps: settled status bar shows the map URL", async () => {
    const seen = [];
    loadMapsAs(seen);
    flushSync();
    await new Promise((r) => setTimeout(r, 100));
    await flush();
    await flush();
    const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(
      texts.some((t) => t.includes(MAP_URL)),
      "status bar shows the map URL",
    );
    renderer.unmount();
    Sevyn._reset();
  });

  // --- Notes redesign (async) ---------------------------------------
  // Sidebar search filters by title AND body: the bodies come from
  // the mount effect that cats every listed note, so this check
  // gives the passive effect a macrotask first (the music scan's
  // pattern). A new note gets a collision-free "Note YYYY-MM-DD-NN"
  // name — the old names.length + 1 naming overwrote a note after
  // a deletion.
  await checkAsync(
    "notes redesign: sidebar search across titles+bodies, dated new-note name",
    async () => {
      const d = new Date();
      const pad = (n) => (n < 10 ? "0" + n : String(n));
      const stem =
        "Note " +
        d.getFullYear() +
        "-" +
        pad(d.getMonth() + 1) +
        "-" +
        pad(d.getDate()) +
        "-";
      const handler = (cmd) => {
        if (cmd === "sevyn files list /data/notes")
          return "0\nf Shopping\nf Todo\nf " + stem + "01\n";
        if (cmd === 'sevyn files cat "/data/notes/Shopping"')
          return "0\nbuy milk and bread\n";
        if (cmd === 'sevyn files cat "/data/notes/Todo"') return "0\ncall mom tomorrow\n";
        if (cmd === 'sevyn files cat "/data/notes/' + stem + '01"')
          return "0\nseeded dated note\n";
        return "0\n";
      };
      loadAs(
        {
          id: "notes",
          name: "Notes",
          color: "#eab308",
          glyph: "N",
          permissions: ["cli.exec"],
        },
        appBundle,
        handler,
      );
      // Let the mount effect cat the notes for snippets + search.
      await new Promise((r) => setTimeout(r, 100));
      await flush();
      await flush();
      let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Shopping"), "seeded note listed");
      assert.ok(texts.includes("Todo"), "second note listed");

      // Search by body text: "milk" matches Shopping only.
      tapText("Search notes", 11);
      type("milk");
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Shopping"), "body match kept");
      assert.ok(!texts.includes("Todo"), "body search hides the non-match");
      assert.ok(!texts.includes(stem + "01"), "body search hides the other note");

      // Search by title: "Todo" matches the title only.
      pressCtrl(30); // Ctrl+A in the search field, then replace the query
      type("Todo");
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Todo"), "title match kept");
      assert.ok(!texts.includes("Shopping"), "title search hides the non-match");

      // No match reports honestly.
      pressCtrl(30);
      type("zzz");
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(
        texts.some((t) => t.includes('No results for "zzz"')),
        "no-results state shown",
      );

      // Esc clears the search; the full list returns.
      pressEscape();
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Shopping"), "clearing the search restores the list");
      assert.ok(texts.includes("Todo"), "second note restored");

      // New note: the dated name skips the taken -01 and lands on -02.
      tapText("+", 20);
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(
        texts.some((t) => t === stem + "02"),
        "new note named " + stem + "02, texts=" + JSON.stringify(texts),
      );
      assert.ok(texts.includes("● Unsaved"), "new note opens unsaved");
      renderer.unmount();
      Sevyn._reset();
    },
  );

  // Autosave: an edit flips the chip to Unsaved and schedules a
  // 1000ms debounced write; the write lands once, the chip flips
  // back to Autosaved, and nothing is written before the debounce
  // fires.
  await checkAsync(
    "notes redesign: autosave writes after the 1s debounce, chip + word count",
    async () => {
      const writes = [];
      const handler = (cmd) => {
        if (cmd === "sevyn files list /data/notes") return "0\nf Shopping\n";
        if (cmd === 'sevyn files cat "/data/notes/Shopping"')
          return "0\nbuy milk and bread\nbuy milk again\n";
        if (cmd === 'sevyn files mkdir "/data/notes"') return "0\n";
        if (cmd.startsWith('sevyn files write "/data/notes/')) {
          writes.push(cmd);
          return "0\n";
        }
        return "0\n";
      };
      loadAs(
        {
          id: "notes",
          name: "Notes",
          color: "#eab308",
          glyph: "N",
          permissions: ["cli.exec"],
        },
        appBundle,
        handler,
      );
      tapText("Shopping", 13);
      let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("✓ Autosaved"), "chip shows Autosaved on open");
      assert.ok(
        texts.some((t) => t.includes("7 words")),
        "word count shown",
      );

      // Edit: Ctrl+A + type replaces the body.
      pressCtrl(30);
      type("fresh words");
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("● Unsaved"), "chip flips to Unsaved on edit");
      assert.ok(
        texts.some((t) => t.includes("2 words")),
        "word count follows the edit",
      );
      assert.equal(writes.length, 0, "no write before the debounce fires");

      // Past the 1000ms debounce the autosave fires exactly once.
      await new Promise((r) => setTimeout(r, 1200));
      await flush();
      await flush();
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.equal(writes.length, 1, "debounced autosave wrote once");
      assert.ok(writes[0].includes("fresh words"), "autosave wrote the new content");
      assert.ok(texts.includes("✓ Autosaved"), "chip back to Autosaved after the write");
      renderer.unmount();
      Sevyn._reset();
    },
  );

  await checkAsync("comms messages: login flow reaches the room list", async () => {
    loadCommsAs("messages", "Messages", false);
    // Focus order after the close X: Sevyn ID button, user, password,
    // homeserver, Log in. The first Tab lands on the Sevyn ID button
    // (P3), so two Tabs reach the user input.
    pressTab(2);
    type("alice");
    pressTab(1);
    type("testpass");
    pressTab(1); // homeserver (default https://matrix.sevynid.com — leave it)
    pressTab(1); // Log in button
    pressEnter();
    await flush();
    await flush();
    assert.ok(
      Sevyn._logs.some((l) => l.startsWith("EXEC sevyn comms login")),
      "login CLI issued, logs=" + JSON.stringify(Sevyn._logs),
    );
    assert.ok(
      Sevyn._logs.includes("COMMS login=@alice:test.local"),
      "login marker logged",
    );
    // The canned handler answers logged-out status on mount, so the
    // post-login refresh re-reads status — the login marker is the
    // flow proof; the room list renders from the logged-in mount
    // (proven by the sync check above).
  });

  await checkAsync("comms messages: open room shows thread, send works", async () => {
    loadCommsAs("messages", "Messages", true);
    tapText("General · encrypted", 13);
    let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(
      texts.some((t) => t.includes("Hello from bob")),
      "thread message shown",
    );
    assert.ok(
      texts.some((t) => t.includes("Write a message")),
      "composer shown",
    );
    // Redesign: the composer bar is pinned to the thread bottom
    // (60px, full thread width) and the two canned messages form
    // two clusters — one sender label, one meta each.
    const ops = Sevyn._presents[Sevyn._presents.length - 1].ops;
    const composerBar = ops.find((o) => o.type === "rect" && o.h === 60 && o.x === 300);
    assert.ok(composerBar, "60px composer bar pinned at the thread bottom");
    assert.equal(
      ops.filter((o) => o.type === "text" && o.text === "bob").length,
      1,
      "sender name once per cluster",
    );
    const meta10 = ops.filter((o) => o.type === "text" && o.fontSize === 10);
    assert.equal(
      meta10.filter((o) => o.text.includes("Encrypted")).length,
      1,
      "one encrypted meta per cluster",
    );
    assert.equal(
      meta10.filter((o) => o.text.includes("Sent")).length,
      1,
      "one sent meta per cluster",
    );
    tapText("Write a message…", 13);
    type("hi there");
    tapText("Send", 13);
    await flush();
    await flush();
    assert.ok(
      Sevyn._logs.some((l) =>
        l.startsWith('EXEC sevyn comms send "!general:test.local" "hi there"'),
      ),
      "send CLI issued, logs=" + JSON.stringify(Sevyn._logs),
    );
    assert.ok(
      Sevyn._logs.includes("COMMS sent room=!general:test.local"),
      "send marker logged",
    );
  });

  // P4 push: the app subscribes on mount, re-reads only the changed
  // room on an event, and unsubscribes on unmount — with no polling
  // loop in between. The stub stands in for the socket piece's host
  // API; the sync checks above prove the guard path (no host API, no
  // crash).
  await checkAsync("comms messages: push event re-reads only that room", async () => {
    let listener = null;
    let unsubscribed = false;
    Sevyn.subscribeComms = (fn) => {
      listener = fn;
      return () => {
        unsubscribed = true;
      };
    };
    // The thread gains a third message only after the event fires.
    const extra = [];
    const handler = (cmd) => {
      if (cmd.startsWith('sevyn comms messages "!general:test.local"')) {
        const base = [
          {
            eventId: "$1",
            sender: "@bob:test.local",
            type: "m.room.message",
            encrypted: true,
            decrypted: true,
            body: "Hello from bob",
            ts: 1794355200000,
          },
          {
            eventId: "$2",
            sender: "@alice:test.local",
            type: "m.room.message",
            encrypted: true,
            decrypted: true,
            body: "Hi bob",
            ts: 1794355201000,
          },
        ];
        return "0\n" + JSON.stringify({ messages: base.concat(extra) });
      }
      return commsHandler(true)(cmd);
    };
    loadAs(
      {
        id: "messages",
        name: "Messages",
        color: "#22c55e",
        glyph: "M",
        permissions: ["cli.exec"],
      },
      commsBundle,
      handler,
    );
    // The subscribe is a passive effect: give it a macrotask to fire
    // (same pattern as the camera preview check below).
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(listener, "subscribed on mount");
    tapText("General · encrypted", 13);
    const messageReads = () =>
      Sevyn._logs.filter((l) =>
        l.startsWith('EXEC sevyn comms messages "!general:test.local"'),
      ).length;
    const roomReads = () =>
      Sevyn._logs.filter((l) => l.startsWith("EXEC sevyn comms rooms")).length;
    assert.equal(messageReads(), 1, "thread read once on open");
    // No polling loop: silence leaves the read counts alone.
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(messageReads(), 1, "no poll re-read without an event");
    extra.push({
      eventId: "$3",
      sender: "@bob:test.local",
      type: "m.room.message",
      encrypted: true,
      decrypted: true,
      body: "Hello again",
      ts: 1794355202000,
    });
    listener({
      roomId: "!general:test.local",
      eventId: "$3",
      type: "m.room.message",
      sender: "@bob:test.local",
      body: "Hello again",
      ts: 1794355202000,
    });
    await flush();
    await flush();
    assert.equal(messageReads(), 2, "open room re-read once on its event");
    let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(texts.includes("Hello again"), "pushed message renders");
    // An event in another room re-reads the list, not this thread.
    const roomsBefore = roomReads();
    listener({
      roomId: "!plain:test.local",
      eventId: "$9",
      type: "m.room.message",
      sender: "@alice:test.local",
      body: "Elsewhere",
      ts: 1794355203000,
    });
    await flush();
    await flush();
    assert.equal(messageReads(), 2, "other room's event leaves this thread alone");
    assert.equal(roomReads(), roomsBefore + 1, "list re-read on the event");
    // Unsubscribe on unmount is NOT asserted here: unmount alone
    // does not flush the effect cleanup in this harness (the
    // bundle carries its own renderer copy — see the music check's
    // note at the end of this file), so the destroy is unobservable
    // from the test. The effect returns the host's unsubscribe
    // verbatim (`return () => { unsub(); };`) and the renderer
    // itself runs effect destroys synchronously on unmount (proven
    // with a minimal probe against the same renderer).
    renderer.unmount();
    delete Sevyn.subscribeComms;
  });

  // Redesign: "New message" lives behind the plus button — the
  // DM input is absent on mount, the plus opens the popover, and
  // starting the DM issues `sevyn comms dm`, opens the new room,
  // and closes the popover.
  await checkAsync(
    "comms messages: redesign — new-message popover opens a DM",
    async () => {
      let dmRoom = null;
      const handler = (cmd) => {
        if (cmd.startsWith("sevyn comms dm ")) {
          dmRoom = "!dm:test.local";
          return '0\n{"roomId":"!dm:test.local"}';
        }
        if (cmd === "sevyn comms rooms") {
          const rooms = [
            {
              roomId: "!general:test.local",
              name: "General",
              encrypted: true,
              members: ["@alice:test.local", "@bob:test.local"],
              lastMessage: {
                sender: "@bob:test.local",
                body: "Hello from bob",
                ts: 1794355200000,
              },
            },
            {
              roomId: "!plain:test.local",
              name: "Plain room",
              encrypted: false,
              members: ["@alice:test.local"],
              lastMessage: null,
            },
          ];
          if (dmRoom)
            rooms.push({
              roomId: "!dm:test.local",
              name: "@bob:test.local",
              encrypted: true,
              members: ["@alice:test.local", "@bob:test.local"],
              lastMessage: null,
            });
          return "0\n" + JSON.stringify({ rooms });
        }
        if (cmd.startsWith('sevyn comms messages "!dm:test.local"'))
          return '0\n{"messages":[]}';
        return commsHandler(true)(cmd);
      };
      loadAs(
        {
          id: "messages",
          name: "Messages",
          color: "#22c55e",
          glyph: "M",
          permissions: ["cli.exec"],
        },
        commsBundle,
        handler,
      );
      let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(
        !texts.some((t) => t.includes("@friend:sevynid.com")),
        "DM input behind the plus on mount",
      );
      assert.ok(!texts.includes("New message"), "no permanent New message button");
      tapImage("/usr/share/sevyn/shell/icons/symbols/plus.png");
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(
        texts.some((t) => t.includes("@friend:sevynid.com")),
        "plus opens the new-message popover",
      );
      assert.ok(texts.includes("New message"), "popover start button shown");
      tapText("@friend:sevynid.com", 13);
      type("@bob:test.local");
      tapText("New message", 13);
      await flush();
      await flush();
      assert.ok(
        Sevyn._logs.some((l) => l.startsWith('EXEC sevyn comms dm "@bob:test.local"')),
        "dm CLI issued, logs=" + JSON.stringify(Sevyn._logs),
      );
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(
        !texts.some((t) => t.includes("@friend:sevynid.com")),
        "popover closes on success",
      );
      assert.ok(texts.includes("@bob:test.local"), "DM room opens");
      assert.ok(texts.includes("No messages yet."), "empty DM thread shown");
    },
  );

  // --- Calls preview (P5) --------------------------------------------------
  // Canned `sevyn camera` stream answers + the consent file, layered
  // on the comms handler: `consent` flips the /data/camera listing,
  // and `stream` is a mutable cell — a check flips `stream.calls` to
  // a connected call and Refreshes into it, to prove the stream stops
  // when a call starts. Every stream verb is recorded in `seen`, so
  // the checks assert on the calls the app made. The stream verbs
  // answer camd's real shapes (streaming:true/false); the app reads
  // them through cliJsonAsync, the same as Camera's stream effect.
  function callsPreviewHandler({ consent, stream, seen }) {
    const comms = commsHandler(true, stream.calls);
    return (cmd) => {
      if (cmd === "sevyn files list /data/camera")
        return consent ? "0\nf .consent\n" : "0\n";
      if (cmd === "sevyn camera stream start") {
        seen.push("start");
        return stream.on
          ? '0\n{"ok":true,"streaming":true,"shm":"/sevyn-camd-frame","width":640,"height":360}'
          : '0\n{"ok":false,"error":"no camera"}';
      }
      if (cmd === "sevyn camera stream status") {
        seen.push("status");
        return stream.on
          ? '0\n{"ok":true,"streaming":true,"fps":30,"frame":7}'
          : '0\n{"ok":true,"streaming":false}';
      }
      if (cmd === "sevyn camera stream stop") {
        seen.push("stop");
        stream.on = false;
        return '0\n{"ok":true,"streaming":false}';
      }
      return comms(cmd);
    };
  }

  function loadCallsPreviewAs({ appId, consent, calls, permissions }) {
    const stream = { on: true, calls: calls || [] };
    const seen = [];
    loadAs(
      {
        id: appId,
        name: appId === "calls" ? "Calls" : "Messages",
        color: "#7c3aed",
        glyph: "V",
        permissions: permissions || ["camera", "cli.exec", "browser"],
      },
      commsBundle,
      callsPreviewHandler({ consent, stream, seen }),
    );
    return { stream, seen };
  }

  // The preview effect is passive: give it a macrotask to fire, then
  // flush the async exec's microtasks (the camera check's pattern).
  async function waitForPreviewEffect() {
    await new Promise((r) => setTimeout(r, 100));
    await flush();
    await flush();
  }

  await checkAsync(
    "calls preview: stream starts when open and not on a call, live image is the framed preview card, lease renews, stream stops when a call starts",
    async () => {
      const { stream, seen } = loadCallsPreviewAs({
        appId: "calls",
        consent: true,
      });
      await waitForPreviewEffect();
      assert.ok(
        seen.includes("start"),
        "stream started on open, seen=" + JSON.stringify(seen),
      );
      let present = Sevyn._presents[Sevyn._presents.length - 1];
      // The renderer translates <Image source="camera:live"> into a
      // liveImage op on camd's SHM frame (asset /sevyn-camera-frame,
      // cover-fit) — that op is the framed preview card.
      assert.ok(
        present.ops.some(
          (o) =>
            o.type === "liveImage" &&
            o.asset === "/sevyn-camera-frame" &&
            o.cover === true,
        ),
        "live image is the preview card, ops=" +
          JSON.stringify(
            present.ops.map((o) => o.type + ":" + (o.asset || o.text || "")),
          ),
      );
      assert.ok(
        Sevyn._logs.includes("CALLS preview stream started"),
        "start logged, logs=" + JSON.stringify(Sevyn._logs),
      );
      // Lease renewal: the 2 s status beat fires while the preview
      // is active (the 5 s lease never lapses).
      await new Promise((r) => setTimeout(r, 2500));
      await flush();
      await flush();
      assert.ok(
        seen.includes("status"),
        "lease renewed by a status poll, seen=" + JSON.stringify(seen),
      );
      // A call starting stops the preview: the call's own media
      // path takes over, and the renew timer is cleared with it.
      // This is also the check's cleanup — it leaves no renew
      // timer behind for the next check.
      stream.calls.push({
        callId: "sevyn-live1",
        roomId: "!general:test.local",
        peer: "@bob:test.local",
        video: true,
        direction: "incoming",
        state: "connected",
        media: "connected",
      });
      tapText("Refresh", 15);
      await waitForPreviewEffect();
      assert.ok(
        seen.includes("stop"),
        "stream stopped when the call started, seen=" + JSON.stringify(seen),
      );
      present = Sevyn._presents[Sevyn._presents.length - 1];
      // The framed preview card is gone — the in-call self-view
      // PiP (a 180x135 liveImage in the FaceTime layout) is a
      // different element, asserted in the FaceTime UI check below,
      // so this scopes to the preview card's surface size.
      assert.ok(
        !present.ops.some(
          (o) =>
            o.type === "liveImage" &&
            o.asset === "/sevyn-camera-frame" &&
            o.cover === true &&
            o.w === 1024 &&
            o.h === 768,
        ),
        "live preview gone once on a call",
      );
      renderer.unmount();
      Sevyn._reset();
    },
  );

  await checkAsync(
    "calls preview: no stream without consent, while on a call, or without the camera permission",
    async () => {
      // No consent: the gate holds the stream off even with the
      // permission and no call.
      let t = loadCallsPreviewAs({ appId: "calls", consent: false });
      await waitForPreviewEffect();
      assert.ok(
        !t.seen.includes("start"),
        "no stream without consent, seen=" + JSON.stringify(t.seen),
      );
      let present = Sevyn._presents[Sevyn._presents.length - 1];
      assert.ok(
        !present.ops.some(
          (o) =>
            o.type === "liveImage" &&
            o.asset === "/sevyn-camera-frame" &&
            o.cover === true,
        ),
        "no live preview without consent",
      );
      // Already on a call at mount: the call's media owns the camera.
      t = loadCallsPreviewAs({
        appId: "calls",
        consent: true,
        calls: [
          {
            callId: "sevyn-live2",
            roomId: "!general:test.local",
            peer: "@bob:test.local",
            video: true,
            direction: "outgoing",
            state: "connected",
            media: "connected",
          },
        ],
      });
      await waitForPreviewEffect();
      assert.ok(
        !t.seen.includes("start"),
        "no stream while on a call, seen=" + JSON.stringify(t.seen),
      );
      // No camera permission in the bundle: the manifest gate holds
      // (this is the make-bundles.py permission in test form).
      t = loadCallsPreviewAs({
        appId: "calls",
        consent: true,
        permissions: ["cli.exec", "browser"],
      });
      await waitForPreviewEffect();
      assert.ok(
        !t.seen.includes("start"),
        "no stream without the camera permission, seen=" + JSON.stringify(t.seen),
      );
      renderer.unmount();
      Sevyn._reset();
    },
  );

  await checkAsync("calls preview: Messages never starts the stream", async () => {
    const { seen } = loadCallsPreviewAs({ appId: "messages", consent: true });
    await waitForPreviewEffect();
    assert.ok(
      !seen.includes("start"),
      "Messages mounts without starting the stream, seen=" + JSON.stringify(seen),
    );
    renderer.unmount();
    Sevyn._reset();
  });

  // --- Calls FaceTime UI (P5) -------------------------------------------
  // The FaceTime layout with the framed preview card: favourites
  // (most-called peers), recents (tap to redial), the audio/video
  // call-button row, the full-window incoming view, and the in-call
  // layout (remote view + self-view PiP + control bar pill). These
  // checks load Calls WITHOUT the camera permission (the preview
  // hook stays off, so no stream verbs fire) except the Allow
  // check, which loads WITH it and no consent. The dial checks
  // await a flush: startCallWith reads through cliJsonAsync, which
  // resolves on a microtask.
  function callsUiHandler({ calls, seen }) {
    const comms = commsHandler(true, calls);
    return (cmd) => {
      seen.push(cmd);
      return comms(cmd);
    };
  }

  function loadCallsUiAs({ calls, permissions }) {
    const seen = [];
    loadAs(
      {
        id: "calls",
        name: "Calls",
        color: "#7c3aed",
        glyph: "V",
        permissions: permissions || ["cli.exec"],
      },
      commsBundle,
      callsUiHandler({ calls: calls || [], seen }),
    );
    return { seen };
  }

  function endedCall(id, peer, video, direction) {
    return {
      callId: id,
      roomId: "!general:test.local",
      peer,
      video,
      direction,
      state: "ended",
      media: "none",
    };
  }

  // Oldest first (the fixture reads chronologically): erin and dave
  // have one call each, so the recency tiebreak keeps dave in the
  // top 3 and leaves erin recents-only.
  const FACETIME_CALLS = [
    endedCall("c-erin", "@erin:test.local", true, "incoming"),
    endedCall("c-dave", "@dave:test.local", false, "outgoing"),
    endedCall("c-carol1", "@carol:test.local", true, "incoming"),
    endedCall("c-carol2", "@carol:test.local", false, "outgoing"),
    endedCall("c-bob1", "@bob:test.local", true, "outgoing"),
    endedCall("c-bob2", "@bob:test.local", false, "incoming"),
    endedCall("c-bob3", "@bob:test.local", true, "outgoing"),
  ];

  await checkAsync(
    "calls facetime: idle screen — favourites, recents, call buttons, no transport toggle",
    async () => {
      loadCallsUiAs({ calls: FACETIME_CALLS });
      const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Calls"), "app title shown");
      assert.ok(texts.includes("+ New Call"), "new-call button shown");
      assert.ok(texts.includes("Video Call"), "video call button shown");
      assert.ok(texts.includes("Audio Call"), "audio call button shown");
      assert.ok(!texts.includes("Legacy"), "no legacy toggle in the UI");
      assert.ok(!texts.includes("MatrixRTC"), "no transport toggle in the UI");
      assert.ok(texts.includes("FAVOURITES"), "favourites section shown");
      assert.ok(
        texts.some((t) => t.includes("Your most-called contacts")),
        "favourites derivation stated honestly",
      );
      assert.ok(texts.includes("bob"), "most-called peer is a favourite");
      assert.ok(texts.includes("3 calls"), "favourite call count shown");
      assert.ok(texts.includes("carol"), "second favourite shown");
      assert.ok(texts.includes("dave"), "third favourite shown");
      assert.ok(texts.includes("RECENT CALLS"), "recents section shown");
      assert.ok(texts.includes("erin"), "fourth peer is recents-only");
      assert.ok(
        texts.some((t) => t.includes("Video · outgoing · ended")),
        "recent row shows kind + direction + state",
      );
      renderer.unmount();
      Sevyn._reset();
    },
  );

  await checkAsync(
    "calls facetime: favourite Video button dials that peer on video",
    async () => {
      const { seen } = loadCallsUiAs({ calls: FACETIME_CALLS });
      tapText("Video", 12);
      await flush();
      await flush();
      assert.ok(
        seen.some((c) => c === 'sevyn comms call "@bob:test.local" --video'),
        "favourite video button calls the top favourite on video, seen=" +
          JSON.stringify(seen),
      );
      renderer.unmount();
      Sevyn._reset();
    },
  );

  await checkAsync(
    "calls facetime: recent row tap redials that peer with that call's kind",
    async () => {
      const { seen } = loadCallsUiAs({ calls: FACETIME_CALLS });
      tapText("erin", 17);
      await flush();
      await flush();
      assert.ok(
        seen.some((c) => c === 'sevyn comms call "@erin:test.local" --video'),
        "recent row redials on video, seen=" + JSON.stringify(seen),
      );
      renderer.unmount();
      Sevyn._reset();
    },
  );

  await checkAsync(
    "calls facetime: incoming call takes over the window — accept/decline",
    async () => {
      const { seen } = loadCallsUiAs({
        calls: [
          {
            callId: "sevyn-incoming1",
            roomId: "!general:test.local",
            peer: "@bob:test.local",
            video: false,
            direction: "incoming",
            state: "incoming",
            media: "none",
          },
        ],
      });
      const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Calls"), "app label shown");
      assert.ok(texts.includes("bob"), "caller shown");
      assert.ok(
        texts.some((t) => t.includes("Incoming voice call")),
        "incoming call shown",
      );
      assert.ok(texts.includes("Accept"), "accept button shown");
      assert.ok(texts.includes("Decline"), "decline button shown");
      assert.ok(
        !texts.includes("+ New Call"),
        "idle screen replaced by the incoming view",
      );
      tapText("Accept", 15);
      await flush();
      await flush();
      assert.ok(
        seen.some((c) => c === 'sevyn comms answer "sevyn-incoming1"'),
        "answer calls the daemon, seen=" + JSON.stringify(seen),
      );
      tapText("Decline", 15);
      await flush();
      await flush();
      assert.ok(
        seen.some((c) => c === 'sevyn comms hangup "sevyn-incoming1"'),
        "decline hangs up, seen=" + JSON.stringify(seen),
      );
      renderer.unmount();
      Sevyn._reset();
    },
  );

  await checkAsync(
    "calls facetime: in-call layout — remote view, self-view, control bar",
    async () => {
      const { seen } = loadCallsUiAs({
        calls: [
          {
            callId: "sevyn-live1",
            roomId: "!general:test.local",
            peer: "@bob:test.local",
            video: true,
            direction: "outgoing",
            state: "connected",
            media: "connected",
          },
        ],
      });
      const present = Sevyn._presents[Sevyn._presents.length - 1];
      const texts = textsOf(present);
      assert.ok(texts.includes("bob"), "peer shown");
      assert.ok(texts.includes("Video call"), "video call kind shown");
      assert.ok(texts.includes("Media connected"), "media state shown");
      assert.ok(texts.includes("You"), "self-view labelled");
      assert.ok(texts.includes("Mute"), "mute control shown");
      assert.ok(texts.includes("Camera off"), "camera control shown");
      assert.ok(texts.includes("Audio device"), "audio device control shown");
      assert.ok(texts.includes("Hang up"), "hang-up button shown");
      assert.ok(
        !texts.includes("+ New Call"),
        "idle screen replaced by the in-call view",
      );
      assert.ok(
        present.ops.some(
          (o) =>
            o.type === "liveVideoImage" &&
            o.asset === "/sevyn-remote-video" &&
            o.cover === true,
        ),
        "remote video is the full-window view, ops=" +
          JSON.stringify(
            present.ops.map((o) => o.type + ":" + (o.asset || o.text || "")),
          ),
      );
      assert.ok(
        present.ops.some(
          (o) =>
            o.type === "liveImage" &&
            o.asset === "/sevyn-camera-frame" &&
            o.cover === true &&
            o.w === 180 &&
            o.h === 135,
        ),
        "self-view is the live camera PiP",
      );
      tapText("Hang up", 15);
      await flush();
      await flush();
      assert.ok(
        seen.some((c) => c === 'sevyn comms hangup "sevyn-live1"'),
        "hang up calls the daemon, seen=" + JSON.stringify(seen),
      );
      renderer.unmount();
      Sevyn._reset();
    },
  );

  await checkAsync(
    "calls facetime: in-call before media connects — honest placeholder, no video ops",
    async () => {
      loadCallsUiAs({
        calls: [
          {
            callId: "sevyn-live2",
            roomId: "!general:test.local",
            peer: "@bob:test.local",
            video: true,
            direction: "outgoing",
            state: "connected",
            media: "connecting",
          },
        ],
      });
      const present = Sevyn._presents[Sevyn._presents.length - 1];
      const texts = textsOf(present);
      assert.ok(texts.includes("Connecting media…"), "media state shown");
      assert.ok(
        texts.some((t) => t.includes("Remote video appears here when media connects")),
        "placeholder says what it shows",
      );
      assert.ok(
        !present.ops.some((o) => o.type === "liveVideoImage"),
        "no remote video before media connects",
      );
      assert.ok(
        !present.ops.some((o) => o.type === "liveImage"),
        "no self-view before media connects",
      );
      renderer.unmount();
      Sevyn._reset();
    },
  );

  await checkAsync(
    "calls facetime: voice call — no video tiles, peer + state only",
    async () => {
      loadCallsUiAs({
        calls: [
          {
            callId: "sevyn-live3",
            roomId: "!general:test.local",
            peer: "@bob:test.local",
            video: false,
            direction: "incoming",
            state: "connected",
            media: "connected",
          },
        ],
      });
      const present = Sevyn._presents[Sevyn._presents.length - 1];
      const texts = textsOf(present);
      assert.ok(texts.includes("Voice call"), "voice call kind shown");
      assert.ok(texts.includes("Media connected"), "media state shown");
      assert.ok(
        !present.ops.some((o) => o.type === "liveVideoImage" || o.type === "liveImage"),
        "no video tiles on a voice call",
      );
      renderer.unmount();
      Sevyn._reset();
    },
  );

  // The Allow prompt: no consent + the camera permission. The
  // loader's consent cell flips when the grant is written, so
  // Allow starts the stream the same way the preview check does;
  // the check ends by stopping the stream through a call starting,
  // so no renew timer outlives it.
  function loadCallsAllowAs() {
    const seen = [];
    const cell = { calls: [], consent: false };
    const comms = commsHandler(true, []);
    loadAs(
      {
        id: "calls",
        name: "Calls",
        color: "#7c3aed",
        glyph: "V",
        permissions: ["camera", "cli.exec", "browser"],
      },
      commsBundle,
      (cmd) => {
        if (cmd === "sevyn files list /data/camera")
          return cell.consent ? "0\nf .consent\n" : "0\n";
        if (cmd === "sevyn files write /data/camera/.consent granted") {
          seen.push("grant");
          cell.consent = true;
          return "0\n";
        }
        if (cmd === "sevyn camera stream start") {
          seen.push("start");
          return '0\n{"ok":true,"streaming":true,"shm":"/sevyn-camd-frame","width":640,"height":360}';
        }
        if (cmd === "sevyn camera stream status") {
          seen.push("status");
          return '0\n{"ok":true,"streaming":true,"fps":30,"frame":7}';
        }
        if (cmd === "sevyn camera stream stop") {
          seen.push("stop");
          return '0\n{"ok":true,"streaming":false}';
        }
        if (cmd === "sevyn comms calls")
          return "0\n" + JSON.stringify({ calls: cell.calls });
        return comms(cmd);
      },
    );
    return { seen, cell };
  }

  await checkAsync(
    "calls facetime: Allow prompt shows without consent; Allow starts the preview, Not now dismisses it",
    async () => {
      let t = loadCallsAllowAs();
      await waitForPreviewEffect();
      let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(
        texts.includes("Allow Calls to use your camera?"),
        "Allow prompt shown without consent",
      );
      assert.ok(texts.includes("Allow Camera"), "allow button shown");
      assert.ok(texts.includes("Not now"), "decline button shown");
      assert.ok(!t.seen.includes("start"), "no stream before the grant");
      tapText("Not now", 15);
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(
        !texts.includes("Allow Calls to use your camera?"),
        "Not now dismisses the prompt",
      );
      renderer.unmount();
      Sevyn._reset();
      // Fresh mount: Allow records the grant and the preview starts.
      t = loadCallsAllowAs();
      await waitForPreviewEffect();
      tapText("Allow Camera", 15);
      assert.ok(
        t.seen.includes("grant"),
        "grant recorded, seen=" + JSON.stringify(t.seen),
      );
      await waitForPreviewEffect();
      assert.ok(
        t.seen.includes("start"),
        "stream started after the grant, seen=" + JSON.stringify(t.seen),
      );
      let present = Sevyn._presents[Sevyn._presents.length - 1];
      assert.ok(
        present.ops.some(
          (o) =>
            o.type === "liveImage" &&
            o.asset === "/sevyn-camera-frame" &&
            o.cover === true,
        ),
        "live preview appears after the grant",
      );
      texts = textsOf(present);
      assert.ok(
        !texts.includes("Allow Calls to use your camera?"),
        "prompt gone after the grant",
      );
      t.cell.calls.push({
        callId: "sevyn-allow1",
        roomId: "!general:test.local",
        peer: "@bob:test.local",
        video: true,
        direction: "incoming",
        state: "connected",
        media: "connected",
      });
      tapText("Refresh", 15);
      await waitForPreviewEffect();
      assert.ok(
        t.seen.includes("stop"),
        "stream stopped when the call started, seen=" + JSON.stringify(t.seen),
      );
      renderer.unmount();
      Sevyn._reset();
    },
  );

  await checkAsync(
    "camera: preview frame, shutter saves a photo, gallery + viewer",
    async () => {
      loadCameraAs(
        cameraHandler({
          consent: true,
          available: true,
          photos: ["01-mountain-golden-hour.jpg"],
        }),
      );
      // The preview poll is a useEffect + setInterval: give the
      // passive effect a macrotask to fire, then flush the async
      // exec's microtasks.
      await new Promise((r) => setTimeout(r, 100));
      await flush();
      await flush();
      let present = Sevyn._presents[Sevyn._presents.length - 1];
      assert.ok(
        present.ops.some(
          (o) => o.type === "image" && o.asset === "/data/camera/preview-1.png",
        ),
        "preview frame drawn, ops=" +
          JSON.stringify(
            present.ops.map((o) => o.type + ":" + (o.asset || o.text || "")),
          ),
      );
      tapText("Take photo", 15);
      await flush();
      await flush();
      await flush();
      const captureLog = Sevyn._logs.find((l) =>
        l.startsWith("CAMERA capture /data/photos/camera-"),
      );
      assert.ok(captureLog, "shutter marker logged, logs=" + JSON.stringify(Sevyn._logs));
      const capturedName = captureLog.slice("CAMERA capture /data/photos/".length);
      let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Saved to Photos"), "save confirmation shown");
      tapText("Photos (2)", 15);
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(
        texts.includes("01-mountain-golden-hour.jpg"),
        "fixture photo listed in gallery",
      );
      assert.ok(texts.includes(capturedName), "captured photo listed in gallery");
      // The gallery renders the photo name in body type (13pt), not the
      // button title3 size (15) used for "Take photo" / "Photos (2)".
      tapText(capturedName, 13);
      await flush();
      await flush();
      await flush();
      present = Sevyn._presents[Sevyn._presents.length - 1];
      assert.ok(
        present.ops.some(
          (o) => o.type === "image" && o.asset === "/data/camera/view-1.png",
        ),
        "viewer draws the decoded photo",
      );
      assert.ok(
        Sevyn._logs.includes("CAMERA view /data/photos/" + capturedName),
        "viewer marker logged, logs=" + JSON.stringify(Sevyn._logs),
      );
      // Unmount: clears the 1s preview interval so the process exits.
      renderer.unmount();
      Sevyn._reset();
    },
  );

  await checkAsync("music: library lists the 2 scanned tracks", async () => {
    loadMusicAs(musicFilesHandler());
    await waitForMusicScan();
    // Default view is the Recently Added album grid (mockup).
    let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(texts.includes("Local Library"), "album tile shown");
    assert.ok(texts.includes("Unknown Artist"), "album artist shown");
    assert.ok(texts.includes("Recently Added"), "sidebar default shown");
    assert.ok(texts.includes("Tap a track to play it."), "now-playing idle line shown");
    assert.ok(texts.includes("Volume 100%"), "volume shown");
    // Tapping the album tile plays its first track.
    tapText("Local Library", 15);
    await flush();
    await flush();
    texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(
      texts.some((t) => t.includes("Playing")),
      "album tile plays the first track, texts=" + JSON.stringify(texts),
    );
    assert.ok(
      Sevyn._logs.includes("MUSIC play /data/01-sunrise-acoustic.wav"),
      "first track played, logs=" + JSON.stringify(Sevyn._logs),
    );
    // Stop so the 1 s position poll clears before the next check.
    tapText("Stop", 15);
    await flush();
    await flush();
    // Songs view: the flat track list.
    tapText("Songs", 15);
    texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(texts.includes("2 tracks"), "count shown");
    assert.ok(texts.includes("01-sunrise-acoustic"), "track 01 listed");
    assert.ok(texts.includes("song"), "mp3 track listed");
    assert.ok(
      texts.some((t) => t.includes("0:21")),
      "01 duration shown",
    );
    assert.ok(
      texts.some((t) => t.includes("3:20")),
      "song duration shown",
    );
    assert.ok(
      !texts.some((t) => t.includes("durations unknown")),
      "scan source, not the fallback",
    );
    assert.ok(
      Sevyn._audio.calls.includes("SCAN /data"),
      "scan reached the host adapter, calls=" + JSON.stringify(Sevyn._audio.calls),
    );
    // Artists + Albums views navigate over the same tracks.
    tapText("Artists", 15);
    texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(texts.includes("Unknown Artist"), "artist group shown");
    assert.ok(texts.includes("01-sunrise-acoustic"), "artist's track shown");
    tapText("Albums", 15);
    texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(texts.includes("Local Library"), "album grid shown");
    tapText("Recently Added", 15);
    texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(texts.includes("Local Library"), "back to the recent grid");
  });

  await checkAsync("music: adapter needs no permission", async () => {
    loadMusicAs(musicFilesHandler(), []);
    await waitForMusicScan();
    tapText("Songs", 15);
    const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(texts.includes("2 tracks"), "library lists without cli.exec");
    assert.ok(!texts.some((t) => t.includes("permission")), "no permission gate shown");
  });

  await checkAsync("music: scan failure falls back to the files list", async () => {
    const realScan = Sevyn.audioScan;
    Sevyn.audioScan = () =>
      Promise.resolve(
        JSON.stringify({ ok: false, error: "cannot list /data", code: "not-found" }),
      );
    loadMusicAs(musicFilesHandler());
    await waitForMusicScan();
    tapText("Songs", 15);
    const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(
      texts.some((t) => t.includes("7 tracks")),
      "count shown",
    );
    assert.ok(
      texts.some((t) => t.includes("durations unknown")),
      "fallback note shown",
    );
    assert.ok(texts.includes("01-sunrise-acoustic"), "track listed");
    assert.ok(
      !texts.some((t) => t.includes("0:21")),
      "no fake durations in the fallback",
    );
    Sevyn.audioScan = realScan;
  });

  await checkAsync("music: search filters the grid", async () => {
    loadMusicAs(musicFilesHandler());
    await waitForMusicScan();
    // The search placeholder renders at body 13, the input's own
    // typeStyle("body") size — the 14 here went stale in the P2 facelift.
    tapText("Search albums, artists, or songs", 13);
    type("zzz");
    await flush();
    let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(
      texts.some((t) => t.includes('No results for "zzz"')),
      "no-results state shown, texts=" + JSON.stringify(texts),
    );
    assert.ok(!texts.includes("Local Library"), "non-matching album filtered out");
    renderer.unmount();
    Sevyn._reset();
  });

  await checkAsync("music: empty library + Retry re-scans", async () => {
    const realScan = Sevyn.audioScan;
    Sevyn.audioScan = () =>
      Promise.resolve(
        JSON.stringify({ ok: false, error: "cannot list /data", code: "not-found" }),
      );
    loadMusicAs(musicFilesHandler([]));
    await waitForMusicScan();
    const texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
    assert.ok(texts.includes("No music yet"), "empty state shown");
    assert.ok(texts.includes("Retry"), "retry button shown");
    tapText("Retry", 15);
    assert.ok(
      Sevyn._logs.includes("MUSIC rescan"),
      "retry re-scans, logs=" + JSON.stringify(Sevyn._logs),
    );
    // Let the re-scan settle before the next check loads.
    await waitForMusicScan();
    Sevyn.audioScan = realScan;
  });

  await checkAsync(
    "music: play, position poll, pause/resume, seek, volume, next/prev wrap, stop",
    async () => {
      loadMusicAs(musicFilesHandler());
      await waitForMusicScan();
      tapText("Songs", 15);
      tapText("01-sunrise-acoustic", 15);
      await flush();
      await flush();
      let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Playing"), "playing state shown");
      assert.ok(
        Sevyn._logs.includes("MUSIC play /data/01-sunrise-acoustic.wav"),
        "play marker logged, logs=" + JSON.stringify(Sevyn._logs),
      );
      // The 1 s position poll fires STATUS; the fake holds the
      // position the test sets, so the poll is observable.
      Sevyn._audio.positionSec = 5;
      await new Promise((r) => setTimeout(r, 1200));
      await flush();
      await flush();
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      // The now-playing bar renders elapsed and total as separate
      // texts (P6 polish: elapsed left, duration right, bar between),
      // so assert both nodes rather than one combined string.
      assert.ok(
        texts.includes("0:05") && texts.includes("0:21"),
        "poll picked up the daemon position, texts=" + JSON.stringify(texts),
      );
      tapImage(MUSIC_PAUSE);
      await flush();
      await flush();
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Paused"), "paused state shown");
      await new Promise((r) => setTimeout(r, 1200));
      await flush();
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(
        texts.includes("0:05") && texts.includes("0:21"),
        "position frozen while paused, texts=" + JSON.stringify(texts),
      );
      tapImage(MUSIC_PLAY);
      await flush();
      await flush();
      tapText("+10s", 15);
      await flush();
      await flush();
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(
        texts.includes("0:15") && texts.includes("0:21"),
        "seek +10s to 0:15, texts=" + JSON.stringify(texts),
      );
      tapText("Volume −", 15);
      await flush();
      await flush();
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Volume 90%"), "volume down to 90%");
      tapImage(MUSIC_NEXT);
      await flush();
      await flush();
      assert.ok(
        Sevyn._logs.includes("MUSIC play /data/song.mp3"),
        "next plays song.mp3, logs=" + JSON.stringify(Sevyn._logs),
      );
      tapImage(MUSIC_PREV);
      await flush();
      await flush();
      assert.ok(
        Sevyn._logs.includes("MUSIC play /data/01-sunrise-acoustic.wav"),
        "previous returns to track 01",
      );
      // Wrap: Next from the last track plays the first.
      tapText("song", 15);
      await flush();
      await flush();
      tapImage(MUSIC_NEXT);
      await flush();
      await flush();
      const playLogs = Sevyn._logs.filter((l) =>
        l.startsWith("MUSIC play /data/01-sunrise-acoustic.wav"),
      );
      assert.ok(playLogs.length >= 2, "next wraps to track 01");
      tapText("Stop", 15);
      await flush();
      await flush();
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Stopped"), "stopped state shown");
      // Unmount: clears the 1 s status interval so the process exits.
      renderer.unmount();
      Sevyn._reset();
    },
  );

  await checkAsync(
    "music: failed play surfaces a clean error and the app recovers",
    async () => {
      const realScan = Sevyn.audioScan;
      Sevyn.audioScan = () =>
        Promise.resolve(
          JSON.stringify({
            ok: true,
            tracks: [
              {
                id: "/data/01-sunrise-acoustic.wav",
                title: "01-sunrise-acoustic",
                artist: "Unknown Artist",
                album: "Local Library",
                durationSec: 21.5,
                path: "/data/01-sunrise-acoustic.wav",
                format: "wav",
              },
              {
                id: "/data/boom.wav",
                title: "boom",
                artist: "Unknown Artist",
                album: "Local Library",
                durationSec: 10,
                path: "/data/boom.wav",
                format: "wav",
              },
            ],
          }),
        );
      loadMusicAs(musicFilesHandler());
      await waitForMusicScan();
      tapText("Songs", 15);
      tapText("boom", 15);
      await flush();
      await flush();
      let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(
        texts.some((t) => t.includes("not a decodable MP3 file")),
        "daemon error shown, texts=" + JSON.stringify(texts),
      );
      assert.ok(
        texts.some((t) => t.includes("decode-error")),
        "stable error code shown",
      );
      assert.ok(
        texts.includes("01-sunrise-acoustic"),
        "library still listed after the bad call",
      );
      tapText("01-sunrise-acoustic", 15);
      await flush();
      await flush();
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Playing"), "a good track plays after the error");
      assert.ok(
        !texts.some((t) => t.includes("not a decodable MP3 file")),
        "error cleared by the next success",
      );
      // Stop first: the 1 s status interval is cleared by the
      // playing->stopped state change (unmount alone does not flush
      // the effect cleanup in this harness, so an active interval
      // would keep the process alive).
      tapText("Stop", 15);
      await flush();
      await flush();
      renderer.unmount();
      Sevyn._reset();
      Sevyn.audioScan = realScan;
    },
  );

  await checkAsync(
    "music: volume with the daemon down surfaces an error, never throws",
    async () => {
      loadMusicAs(musicFilesHandler());
      await waitForMusicScan();
      tapText("Songs", 15);
      tapText("01-sunrise-acoustic", 15);
      await flush();
      await flush();
      const realVolume = Sevyn.audioVolume;
      Sevyn.audioVolume = () =>
        Promise.resolve(
          JSON.stringify({
            ok: false,
            error: "Could not reach the audio service.",
            code: "audio-unavailable",
          }),
        );
      tapText("Volume +", 15);
      await flush();
      await flush();
      let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(
        texts.some((t) => t.includes("Could not reach the audio service")),
        "daemon-down error shown, texts=" + JSON.stringify(texts),
      );
      assert.ok(
        texts.includes("Playing"),
        "app still alive after the failed volume call",
      );
      Sevyn.audioVolume = realVolume;
      tapText("Volume −", 15);
      await flush();
      await flush();
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Volume 90%"), "volume recovers when the daemon does");
      assert.ok(
        !texts.some((t) => t.includes("Could not reach the audio service")),
        "error cleared by the next success",
      );
      // Stop first: the 1 s status interval is cleared by the
      // playing->stopped state change (unmount alone does not flush
      // the effect cleanup in this harness, so an active interval
      // would keep the process alive).
      tapText("Stop", 15);
      await flush();
      await flush();
      renderer.unmount();
      Sevyn._reset();
    },
  );

  // --- Music mini player (P6) -----------------------------------------
  // The mini player is its own app id with no permissions: it
  // polls the same fake audiod the full window drives, so the
  // sharing proof is that a track the fake plays shows here, and
  // a play / pause / next / volume here drives the fake. The
  // toggle check drives the full window's button instead.
  function loadMiniPlayerAs() {
    return loadAs(
      {
        id: "music-mini-player",
        name: "Mini Player",
        color: "#ec4899",
        glyph: "M",
        permissions: [],
      },
      miniPlayerBundle,
      musicFilesHandler(),
    );
  }

  await checkAsync(
    "mini player: compact size + always-on-top on mount, and the playing track shows from STATUS",
    async () => {
      loadMiniPlayerAs();
      await waitForMusicScan();
      // The mount effect asked the host for the C8 flag + the
      // compact size (420x172 of content — the fixed rows added
      // up, nothing squished to fit).
      assert.deepEqual(
        Sevyn._setWindowAlwaysOnTopCalls,
        [true],
        "always-on-top requested on mount",
      );
      assert.deepEqual(
        Sevyn._setWindowSizeCalls,
        [[420, 172]],
        "compact size requested on mount",
      );
      // Nothing playing yet: the idle state, not a blank window.
      let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Nothing playing"), "idle title shown");
      assert.ok(texts.includes("Tap to open Music"), "way back hinted");
      assert.ok(texts.includes("Volume 100%"), "volume shown");
      // The full window (or any client) starts a track: the fake's
      // state flips, and the 1 s poll picks it up — the mini player
      // never polls the full window, only audiod STATUS.
      Sevyn._audio.playing = true;
      Sevyn._audio.paused = false;
      Sevyn._audio.positionSec = 5;
      Sevyn._audio.durationSec = 21.5;
      Sevyn._audio.track = {
        path: "/data/01-sunrise-acoustic.wav",
        format: "wav",
        durationSec: 21.5,
      };
      await new Promise((r) => setTimeout(r, 1200));
      await flush();
      await flush();
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("01-sunrise-acoustic"), "track title shown");
      assert.ok(
        texts.some((t) => t.includes("0:05 / 0:21")),
        "poll picked up the daemon position, texts=" + JSON.stringify(texts),
      );
      assert.ok(
        texts.some((t) => t.includes("Playing")),
        "playing state shown, texts=" + JSON.stringify(texts),
      );
      assert.ok(
        Sevyn._audio.calls.includes("STATUS"),
        "STATUS polled, calls=" + JSON.stringify(Sevyn._audio.calls),
      );
      renderer.unmount();
      Sevyn._reset();
    },
  );

  await checkAsync(
    "mini player: play/pause, next/prev wrap, volume drive the same audiod",
    async () => {
      loadMiniPlayerAs();
      await waitForMusicScan();
      tapImage(MUSIC_PLAY);
      await flush();
      await flush();
      let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(
        texts.some((t) => t.includes("Playing")),
        "play starts the first track, texts=" + JSON.stringify(texts),
      );
      assert.ok(
        Sevyn._logs.includes("MINIPLAYER play /data/01-sunrise-acoustic.wav"),
        "play marker logged, logs=" + JSON.stringify(Sevyn._logs),
      );
      assert.ok(Sevyn._audio.playing, "fake audiod is playing");
      tapImage(MUSIC_PAUSE);
      await flush();
      await flush();
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(
        texts.some((t) => t.includes("Paused")),
        "paused state shown, texts=" + JSON.stringify(texts),
      );
      assert.ok(Sevyn._audio.paused, "fake audiod is paused");
      tapImage(MUSIC_PLAY);
      await flush();
      await flush();
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(
        texts.some((t) => t.includes("Playing")),
        "resume plays again, texts=" + JSON.stringify(texts),
      );
      tapImage(MUSIC_NEXT);
      await flush();
      await flush();
      assert.ok(
        Sevyn._logs.includes("MINIPLAYER play /data/song.mp3"),
        "next plays song.mp3, logs=" + JSON.stringify(Sevyn._logs),
      );
      tapImage(MUSIC_PREV);
      await flush();
      await flush();
      assert.ok(
        Sevyn._logs.includes("MINIPLAYER play /data/01-sunrise-acoustic.wav"),
        "previous returns to track 01",
      );
      // Wrap: Next from the last track plays the first.
      tapImage(MUSIC_NEXT);
      await flush();
      await flush();
      tapImage(MUSIC_NEXT);
      await flush();
      await flush();
      const playLogs = Sevyn._logs.filter((l) =>
        l.startsWith("MINIPLAYER play /data/01-sunrise-acoustic.wav"),
      );
      assert.ok(playLogs.length >= 2, "next wraps to track 01");
      tapText("Vol −", 15);
      await flush();
      await flush();
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Volume 90%"), "volume down to 90%");
      assert.ok(Sevyn._audio.volume === 90, "fake volume is 90");
      tapText("Vol +", 15);
      await flush();
      await flush();
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Volume 100%"), "volume back to 100%");
      renderer.unmount();
      Sevyn._reset();
    },
  );

  await checkAsync(
    "mini player: tapping the title re-opens Music and closes the window",
    async () => {
      loadMiniPlayerAs();
      await waitForMusicScan();
      tapImage(MUSIC_PLAY);
      await flush();
      await flush();
      let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("01-sunrise-acoustic"), "track title shown");
      tapText("01-sunrise-acoustic", 15);
      assert.ok(
        Sevyn._logs.includes("LAUNCH music"),
        "full window re-opened, logs=" + JSON.stringify(Sevyn._logs),
      );
      assert.ok(
        Sevyn._logs.includes("CLOSEAPP"),
        "mini player closed itself, logs=" + JSON.stringify(Sevyn._logs),
      );
      renderer.unmount();
      Sevyn._reset();
    },
  );

  await checkAsync(
    "music: Mini player toggle launches the window and closes it",
    async () => {
      loadMusicAs(musicFilesHandler());
      await waitForMusicScan();
      tapText("Songs", 15);
      let texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Mini player"), "toggle shown in the now-playing bar");
      tapText("Mini player", 15);
      assert.ok(
        Sevyn._logs.includes("LAUNCH music-mini-player"),
        "toggle launches the mini player, logs=" + JSON.stringify(Sevyn._logs),
      );
      assert.ok(Sevyn._logs.includes("MUSIC mini player open"), "open marker logged");
      // The shell publishes the window's state on the
      // `music.miniplayer` key when appd reports it running; the
      // toggle flips to the close label on the broadcast.
      Sevyn.setStatus("music.miniplayer", "open");
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(
        texts.includes("Hide mini player"),
        "toggle flips while the window is open, texts=" + JSON.stringify(texts),
      );
      tapText("Hide mini player", 15);
      assert.ok(
        Sevyn._logs.some((l) => l === "EXEC sevyn app close music-mini-player"),
        "toggle closes the mini player, logs=" + JSON.stringify(Sevyn._logs),
      );
      assert.ok(Sevyn._logs.includes("MUSIC mini player close"), "close marker logged");
      Sevyn.setStatus("music.miniplayer", "closed");
      texts = textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
      assert.ok(texts.includes("Mini player"), "toggle flips back once the window stops");
      renderer.unmount();
      Sevyn._reset();
    },
  );

  // --- P7 App Store ------------------------------------------------------
  // The canned catalog: Music is featured + trusted + newer than the
  // mock's installed 1.0.0 (so Update shows); Terminal is featured +
  // self-signed + protected (so its page shows the badge and no
  // Uninstall); Notes is unfeatured + unsigned.
  const STORE_CATALOG = JSON.stringify({
    version: 1,
    updated: "2026-12-06T00:00:00Z",
    apps: [
      {
        id: "music",
        name: "Music",
        version: "1.1.0",
        description: "Listen to your music library.",
        category: "Media",
        icon: "/icons/music.png",
        permissions: ["cli.exec"],
        signature: "trusted",
        bundle: "/bundles/music.sevyn",
        featured: true,
      },
      {
        id: "terminal",
        name: "Terminal",
        version: "1.0.0",
        description: "Run sevyn commands.",
        category: "Utilities",
        icon: "/icons/terminal.png",
        permissions: ["cli.exec"],
        signature: "self-signed",
        bundle: "/bundles/terminal.sevyn",
        featured: true,
      },
      {
        id: "notes",
        name: "Notes",
        version: "1.0.0",
        description: "Jot notes down.",
        category: "Productivity",
        icon: "/icons/notes.png",
        permissions: [],
        signature: "none",
        bundle: "/bundles/notes.sevyn",
        featured: false,
      },
      {
        id: "solitaire",
        name: "Solitaire",
        version: "1.0.0",
        description: "Play Klondike Solitaire.",
        category: "Games",
        icon: "/icons/solitaire.png",
        permissions: [],
        signature: "none",
        bundle: "/bundles/solitaire.sevyn",
        featured: true,
      },
    ],
  });

  // The canned download receipt hash (any 64 hex chars — the
  // receipt is diagnostic; the loader's verify is the check).
  const SOLITAIRE_SHA =
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

  // The canned exec handler: theme reads, the pristine listing
  // (music + store on this device), the catalog fetch, and the
  // verify/install/uninstall verbs. `fetchMode` scripts the fetch:
  // "ok" answers the catalog, "down" fails the transport, "bad"
  // answers malformed JSON, "dl-down" answers the catalog but
  // fails the solitaire bundle download.
  function storeHandler(fetchMode) {
    return (cmdline) => {
      if (cmdline === "sevyn settings get mode") return "0\nmode=dark\n";
      if (cmdline === "sevyn settings get accent") return "0\naccent=violet\n";
      if (cmdline === "sevyn files list /usr/share/sevyn/pristine")
        return "0\nf music.sevyn\nf store.sevyn\n";
      if (cmdline === "sevyn files list /data/store-icons") return "0\n";
      if (
        cmdline ===
        'sevyn net download --method GET "https://store.sevynOS.org/icons/solitaire.png" --out "/data/store-icons/solitaire.png"'
      )
        return (
          "0\nok bytes=2896 sha256=" +
          SOLITAIRE_SHA +
          " path=/data/store-icons/solitaire.png\n"
        );
      if (
        cmdline ===
        'sevyn net download --method GET "https://store.sevynOS.org/bundles/solitaire.sevyn" --out "/data/store-downloads/solitaire.sevyn"'
      ) {
        if (fetchMode === "dl-down")
          return "1\nerror: net download: cannot connect to store.sevynOS.org:443\n";
        return (
          "0\nok bytes=180733 sha256=" +
          SOLITAIRE_SHA +
          " path=/data/store-downloads/solitaire.sevyn\n"
        );
      }
      if (cmdline === 'sevyn app verify "/data/store-downloads/solitaire.sevyn"')
        return (
          "0\nid=solitaire\nname=Solitaire\nversion=1.0.0\nsystem=0\n" +
          "signature=none\npermissions=\n"
        );
      if (cmdline === 'sevyn app install "/data/store-downloads/solitaire.sevyn"')
        return "0\ninstalled /data/store-downloads/solitaire.sevyn\n";
      if (
        cmdline === "sevyn net fetch --method GET https://store.sevynOS.org/catalog.json"
      ) {
        if (fetchMode === "down")
          return "1\nerror: net fetch: cannot connect to store.sevynOS.org:443\n";
        if (fetchMode === "bad") return "0\n200\n{}\nnot json\n";
        return "0\n200\n{}\n" + STORE_CATALOG;
      }
      if (cmdline === 'sevyn app verify "/usr/share/sevyn/pristine/music.sevyn"')
        return (
          "0\nid=music\nname=Music\nversion=1.1.0\nsystem=0\n" +
          "signature=trusted\npermissions=cli.exec\n"
        );
      if (cmdline === 'sevyn app install "/usr/share/sevyn/pristine/music.sevyn"')
        return "0\ninstalled /usr/share/sevyn/pristine/music.sevyn\n";
      if (cmdline === "sevyn app uninstall music") return "0\nuninstalled music\n";
      return "1\nerror: unknown command\n";
    };
  }

  function loadStoreAs(fetchMode) {
    return loadAs(
      {
        id: "store",
        name: "Store",
        color: "#f97316",
        glyph: "S",
        permissions: ["cli.exec"],
      },
      storeBundle,
      storeHandler(fetchMode),
    );
  }

  // The catalog fetch is async (runCliAsync): give the passive
  // effect a macrotask to fire, then flush the promise's microtasks
  // (the music-scan pattern above).
  async function waitForStoreCatalog() {
    await new Promise((r) => setTimeout(r, 100));
    await flush();
    await flush();
  }

  function storeTexts() {
    return textsOf(Sevyn._presents[Sevyn._presents.length - 1]);
  }

  // Tap the LAST text op with the label: the confirm dialogs render
  // after the page, so a dialog button shares its label with the
  // page button behind it (Uninstall) — the last op is the dialog's.
  function tapLastText(label, fontSize) {
    const present = Sevyn._presents[Sevyn._presents.length - 1];
    const matches = present.ops.filter(
      (o) => o.type === "text" && o.text === label && o.fontSize === fontSize,
    );
    assert.ok(matches.length > 0, `text ${JSON.stringify(label)} found`);
    const text = matches[matches.length - 1];
    const cx = text.x + text.w / 2;
    const cy = text.y + text.h / 2;
    const rect = present.ops.find(
      (o) =>
        o.type === "rect" &&
        o.nodeId != null &&
        o.nodeId >= 0 &&
        cx >= o.x &&
        cx < o.x + o.w &&
        cy >= o.y &&
        cy < o.y + o.h,
    );
    assert.ok(rect, `pressable for ${JSON.stringify(label)} found`);
    Sevyn._handlers.pointer({
      type: "button",
      x: cx,
      y: cy,
      button: 1,
      pressed: true,
      nodeId: rect.nodeId,
    });
  }

  await checkAsync("store: featured/browse/search render from the catalog", async () => {
    loadStoreAs("ok");
    await waitForStoreCatalog();
    let texts = storeTexts();
    assert.ok(texts.includes("Store"), "store title shown");
    assert.ok(texts.includes("Music"), "featured music shown");
    assert.ok(texts.includes("Terminal"), "featured terminal shown");
    assert.ok(!texts.includes("Notes"), "unfeatured notes hidden on Featured");
    assert.ok(texts.includes("✓ Verified"), "trusted badge shown");
    assert.ok(texts.includes("Self-signed"), "self-signed badge shown");
    // Search: the input takes focus on mount, so typing filters.
    type("term");
    texts = storeTexts();
    assert.ok(texts.includes("Terminal"), "search keeps the match");
    assert.ok(!texts.includes("Music"), "search drops the rest");
    // Clear the query, then Browse shows everything + categories.
    pressBackspace();
    pressBackspace();
    pressBackspace();
    pressBackspace();
    texts = storeTexts();
    assert.ok(texts.includes("Music"), "clearing the query restores the list");
    tapText("Browse", 13);
    texts = storeTexts();
    assert.ok(texts.includes("Notes"), "browse shows the unfeatured app");
    assert.ok(texts.includes("Media"), "category chips shown");
    tapText("Media", 13);
    texts = storeTexts();
    assert.ok(texts.includes("Music"), "category filter keeps its apps");
    assert.ok(!texts.includes("Terminal"), "category filter drops the rest");
    assert.ok(!texts.includes("Notes"), "category filter drops the rest");
    renderer.unmount();
    Sevyn._reset();
  });

  await checkAsync("store: app page shows badge, permissions, update", async () => {
    loadStoreAs("ok");
    await waitForStoreCatalog();
    tapText("Music", 13);
    let texts = storeTexts();
    assert.ok(
      texts.includes("Listen to your music library."),
      "app page shows the description",
    );
    assert.ok(texts.includes("✓ Verified"), "app page shows the badge");
    assert.ok(texts.includes("Permissions"), "app page shows permissions");
    assert.ok(
      texts.some((t) => t.includes("cli.exec")),
      "app page lists the permission",
    );
    assert.ok(texts.includes("Update"), "newer catalog version offers Update");
    assert.ok(texts.includes("Uninstall"), "installed app offers Uninstall");
    // Terminal: protected, so no Uninstall — and the page says so.
    tapText("‹ All apps", 13);
    tapText("Terminal", 13);
    texts = storeTexts();
    assert.ok(texts.includes("Self-signed"), "self-signed badge on the page");
    assert.ok(!texts.includes("Uninstall"), "protected app offers no Uninstall");
    assert.ok(
      texts.includes("This app is protected and can't be uninstalled."),
      "protected note shown",
    );
    renderer.unmount();
    Sevyn._reset();
  });

  await checkAsync("store: update verifies, then installs from the dialog", async () => {
    loadStoreAs("ok");
    await waitForStoreCatalog();
    tapText("Music", 13);
    tapText("Update", 13);
    let texts = storeTexts();
    assert.ok(texts.includes("Install Music?"), "verify dialog opens");
    assert.ok(texts.includes("Version 1.1.0"), "dialog shows the version");
    assert.ok(
      texts.includes("Signed with a trusted SevynOS key."),
      "dialog shows the verify signature",
    );
    assert.ok(
      Sevyn._logs.some((l) =>
        l.startsWith('EXEC sevyn app verify "/usr/share/sevyn/pristine/music.sevyn"'),
      ),
      "verify CLI issued, logs=" + JSON.stringify(Sevyn._logs),
    );
    tapText("Install", 13);
    texts = storeTexts();
    assert.ok(
      Sevyn._logs.some((l) =>
        l.startsWith('EXEC sevyn app install "/usr/share/sevyn/pristine/music.sevyn"'),
      ),
      "install CLI issued, logs=" + JSON.stringify(Sevyn._logs),
    );
    assert.ok(texts.includes("Installed Music"), "install status shown");
    renderer.unmount();
    Sevyn._reset();
  });

  await checkAsync("store: get installs a not-installed stock app", async () => {
    // The mock lists Music as installed; hide it so the Store sees
    // a not-installed stock app with a pristine bundle (restored
    // after — the audioScan stub precedent above).
    const realListApps = Sevyn.listApps;
    Sevyn.listApps = () => realListApps().filter((a) => a.id !== "music");
    try {
      loadStoreAs("ok");
      await waitForStoreCatalog();
      tapText("Music", 13);
      let texts = storeTexts();
      assert.ok(texts.includes("Get"), "not-installed stock app offers Get");
      tapText("Get", 13);
      texts = storeTexts();
      assert.ok(texts.includes("Install Music?"), "verify dialog opens for Get");
      tapText("Install", 13);
      texts = storeTexts();
      assert.ok(texts.includes("Installed Music"), "install status shown");
    } finally {
      Sevyn.listApps = realListApps;
    }
    renderer.unmount();
    Sevyn._reset();
  });

  await checkAsync(
    "store: download installs a not-pristine app from the catalog",
    async () => {
      loadStoreAs("ok");
      await waitForStoreCatalog();
      // The icon download is a second async hop after the catalog
      // lands — give it a macrotask to settle before asserting the tile.
      await new Promise((r) => setTimeout(r, 100));
      await flush();
      await flush();
      let texts = storeTexts();
      assert.ok(texts.includes("Solitaire"), "solitaire listed from the catalog");
      const present = Sevyn._presents[Sevyn._presents.length - 1];
      assert.ok(
        present.ops.some(
          (o) => o.type === "image" && o.asset === "/data/store-icons/solitaire.png",
        ),
        "cached catalog icon paints on the tile",
      );
      tapText("Solitaire", 13);
      texts = storeTexts();
      assert.ok(texts.includes("Download"), "not-pristine app offers Download");
      assert.ok(!texts.includes("Not available yet"), "no stale not-available note");
      tapText("Download", 13);
      await new Promise((r) => setTimeout(r, 100));
      await flush();
      await flush();
      texts = storeTexts();
      assert.ok(
        texts.includes("Install Solitaire?"),
        "verify dialog opens for the download",
      );
      assert.ok(texts.includes("Version 1.0.0"), "dialog shows the version");
      assert.ok(
        Sevyn._logs.some((l) =>
          l.startsWith(
            'EXEC sevyn net download --method GET "https://store.sevynOS.org/bundles/solitaire.sevyn"',
          ),
        ),
        "download CLI issued, logs=" + JSON.stringify(Sevyn._logs),
      );
      assert.ok(
        Sevyn._logs.some((l) =>
          l.startsWith('EXEC sevyn app verify "/data/store-downloads/solitaire.sevyn"'),
        ),
        "verify CLI issued for the downloaded bundle",
      );
      tapText("Install", 13);
      texts = storeTexts();
      assert.ok(
        Sevyn._logs.some((l) =>
          l.startsWith('EXEC sevyn app install "/data/store-downloads/solitaire.sevyn"'),
        ),
        "install CLI issued for the downloaded bundle",
      );
      assert.ok(texts.includes("Installed Solitaire"), "install status shown");
      renderer.unmount();
      Sevyn._reset();
    },
  );

  await checkAsync("store: failed download shows the honest error", async () => {
    loadStoreAs("dl-down");
    await waitForStoreCatalog();
    tapText("Solitaire", 13);
    tapText("Download", 13);
    await new Promise((r) => setTimeout(r, 100));
    await flush();
    await flush();
    const texts = storeTexts();
    assert.ok(
      texts.some((t) => t.includes("cannot connect")),
      "download error shown, texts=" + JSON.stringify(texts),
    );
    assert.ok(!texts.includes("Install Solitaire?"), "no dialog on failed download");
    renderer.unmount();
    Sevyn._reset();
  });

  await checkAsync("store: uninstall asks, then runs sevyn app uninstall", async () => {
    loadStoreAs("ok");
    await waitForStoreCatalog();
    tapText("Music", 13);
    tapText("Uninstall", 13);
    let texts = storeTexts();
    assert.ok(texts.includes("Uninstall Music?"), "uninstall dialog opens");
    tapLastText("Uninstall", 13);
    texts = storeTexts();
    assert.ok(
      Sevyn._logs.some((l) => l === "EXEC sevyn app uninstall music"),
      "uninstall CLI issued, logs=" + JSON.stringify(Sevyn._logs),
    );
    assert.ok(texts.includes("Uninstalled Music"), "uninstall status shown");
    renderer.unmount();
    Sevyn._reset();
  });

  await checkAsync(
    "store: failed fetch shows the honest error, nothing faked",
    async () => {
      loadStoreAs("down");
      await waitForStoreCatalog();
      let texts = storeTexts();
      assert.ok(texts.includes("Couldn't reach the store"), "honest error shown");
      assert.ok(!texts.includes("Music"), "no catalog content rendered offline");
      assert.ok(!texts.includes("Terminal"), "no catalog content rendered offline");
      // A malformed catalog is the same honest state, not a partial store.
      loadStoreAs("bad");
      await waitForStoreCatalog();
      texts = storeTexts();
      assert.ok(texts.includes("Couldn't reach the store"), "honest error shown");
      assert.ok(
        texts.includes("the store catalog is not valid JSON"),
        "malformed catalog reported",
      );
      assert.ok(!texts.includes("Music"), "no catalog content rendered");
      renderer.unmount();
      Sevyn._reset();
    },
  );

  console.log(`\n${passed} app e2e checks passed`);
})();
