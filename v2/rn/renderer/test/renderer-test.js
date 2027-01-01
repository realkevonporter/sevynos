"use strict";
// Node smoke test for the Sevyn renderer (mock Sevyn host).
// Run: node test/renderer-test.js   (from v2/rn/renderer, with
// react + react-reconciler resolvable — see v2/rn/renderer/package.json)
const assert = require("node:assert/strict");

global.Sevyn = require("./mock-sevyn");
const React = require("react");
const renderer = require("../sevyn-renderer");
const {
  WebView,
  _runCli,
  _parseTabs,
  _parseTabLine,
  _parseEmbedded,
  _visibleRect,
  _normalizeUrl,
  _urlsEqual,
} = require("../webview");

const { createElement: h } = React;

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

// --- a small shell-like tree -------------------------------------------
const clicks = [];
function App() {
  return h(
    "View",
    {
      style: {
        width: 1024,
        height: 768,
        flexDirection: "column",
        backgroundColor: "#0b0b0f",
      },
    },
    h(
      "View",
      { style: { flexDirection: "row", height: 48, backgroundColor: "#15151c" } },
      h("Text", { style: { fontSize: 16, color: "#ffffff" } }, "SevynOS"),
      h("Text", { style: { fontSize: 14, color: "#9ca3af" } }, "wifi on"),
    ),
    h(
      "ScrollView",
      { style: { flexDirection: "row", height: 64, backgroundColor: "#101014" } },
      h(
        "Pressable",
        {
          onPress: () => clicks.push("files"),
          style: { width: 56, height: 56, backgroundColor: "#1f2937" },
        },
        h("Text", { style: { fontSize: 12, color: "#fff" } }, "Files"),
      ),
      h(
        "Pressable",
        {
          onPress: () => clicks.push("terminal"),
          style: { width: 56, height: 56, backgroundColor: "#1f2937" },
        },
        h("Text", { style: { fontSize: 12, color: "#fff" } }, "Terminal"),
      ),
    ),
    h(
      "View",
      { style: { flex: 1, backgroundColor: "#0b0b0f" } },
      h("Text", { style: { fontSize: 20, color: "#fff" } }, "Welcome to SevynOS"),
    ),
  );
}

renderer.render(h(App), { width: 1024, height: 768 });

check("present called with ops after mount", () => {
  assert.ok(Sevyn._presents.length >= 1);
  const last = Sevyn._presents[Sevyn._presents.length - 1];
  assert.ok(Array.isArray(last.ops));
  assert.ok(last.ops.length > 0);
});

check("ops include dock rect + title text + welcome text", () => {
  const last = Sevyn._presents[Sevyn._presents.length - 1];
  const rects = last.ops.filter((o) => o.type === "rect");
  const texts = last.ops.filter((o) => o.type === "text");
  assert.ok(
    rects.some((o) => o.color === "#15151c"),
    "top bar rect",
  );
  assert.ok(
    rects.some((o) => o.color === "#101014"),
    "dock rect",
  );
  assert.ok(
    texts.some((o) => o.text === "SevynOS"),
    "title text",
  );
  assert.ok(
    texts.some((o) => o.text === "Welcome to SevynOS"),
    "welcome text",
  );
  assert.ok(
    texts.some((o) => o.text === "Files"),
    "dock label",
  );
});

check("pressable rects carry nodeId for hit-testing", () => {
  const last = Sevyn._presents[Sevyn._presents.length - 1];
  const hits = last.ops.filter((o) => o.nodeId != null && o.nodeId >= 0);
  assert.equal(hits.length, 2, "two pressables");
});

check("pointer press on a dock icon fires onPress", () => {
  const last = Sevyn._presents[Sevyn._presents.length - 1];
  const hit = last.ops.find((o) => o.nodeId != null && o.nodeId >= 0);
  assert.ok(hit, "hit op exists");
  Sevyn._handlers.pointer({
    type: "button",
    x: hit.x + 1,
    y: hit.y + 1,
    button: 1,
    pressed: true,
    nodeId: hit.nodeId,
  });
  assert.equal(clicks.length, 1);
});

check("keyboard: Tab moves focus, Enter activates", () => {
  clicks.length = 0;
  Sevyn._handlers.key({ key: 15, pressed: true }); // Tab
  Sevyn._handlers.key({ key: 28, pressed: true }); // Enter
  assert.equal(clicks.length, 1, "focused pressable activated");
  // Focus ring drawn on the next present.
  const last = Sevyn._presents[Sevyn._presents.length - 1];
  assert.ok(
    last.ops.some((o) => o.type === "rect" && o.color === "#f5c518"),
    "focus ring",
  );
});

check("keyboard: a View with onPress is not a Tab stop", () => {
  // Gap unit 14: the desktop surface is a plain View whose onPress
  // starts the marquee — a pointer affordance, not a keyboard
  // control. Tab must skip it, or the shell's first Tab would land
  // on the surface instead of the first dock tile and Enter would
  // do nothing (M3 proved it: Tab + Enter launches the first app).
  const seen = [];
  function FocusOrderApp() {
    return h(
      "View",
      { style: { width: 1024, height: 768, backgroundColor: "#0b0b0f" } },
      h("View", {
        onPress: () => seen.push("surface"),
        style: { width: 1024, height: 700, backgroundColor: "#111111" },
      }),
      h(
        "Pressable",
        {
          onPress: () => seen.push("tile"),
          style: { width: 56, height: 56, backgroundColor: "#1f2937" },
        },
        h("Text", { style: { fontSize: 12, color: "#fff" } }, "Files"),
      ),
    );
  }
  renderer.update(h(FocusOrderApp));
  Sevyn._handlers.key({ key: 15, pressed: true }); // Tab
  Sevyn._handlers.key({ key: 28, pressed: true }); // Enter
  assert.deepEqual(seen, ["tile"], "Tab skipped the View, Enter hit the tile");
  renderer.update(h(App));
});

check("text measure flows through Sevyn.measureText", () => {
  const m = Sevyn.measureText("hello", 14, false, 0);
  assert.ok(m.width > 0 && m.height > 0);
});

check("style update re-presents with the new colour", () => {
  const before = Sevyn._presents.length;
  function App2() {
    return h(
      "View",
      { style: { width: 1024, height: 768, backgroundColor: "#111111" } },
      h("Text", { style: { fontSize: 16, color: "#ffffff" } }, "Updated"),
    );
  }
  renderer.update(h(App2));
  assert.ok(Sevyn._presents.length > before, "re-presented after update");
  const last = Sevyn._presents[Sevyn._presents.length - 1];
  assert.ok(last.ops.some((o) => o.type === "text" && o.text === "Updated"));
  assert.ok(
    !last.ops.some((o) => o.type === "text" && o.text === "SevynOS"),
    "old tree gone",
  );
  // Restore the shell tree for the remaining checks.
  renderer.update(h(App));
});

check("unmount frees yoga nodes", () => {
  const before = Sevyn._nodes.size;
  assert.ok(before > 0, "nodes exist before unmount");
  renderer.unmount();
  assert.equal(Sevyn._nodes.size, 0, "all yoga nodes freed");
  // Re-mount for a clean end state.
  renderer.render(h(App), { width: 1024, height: 768 });
  assert.ok(Sevyn._nodes.size > 0, "nodes recreated on remount");
});

// --- TextInput (M4) -----------------------------------------------------
const submitted = [];
const inputClicks = [];
const selections = [];
let inputValue = "";
let noteValue = "";
function InputApp() {
  const [value, setValue] = React.useState("");
  inputValue = value;
  const [note, setNote] = React.useState("");
  noteValue = note;
  return h(
    "View",
    { style: { width: 800, height: 500, backgroundColor: "#111827" } },
    h("TextInput", {
      value,
      onChangeText: setValue,
      onSubmitEditing: () => submitted.push(value),
      onSelectionChange: (e) => selections.push(e.nativeEvent.selection),
      placeholder: "type a command",
      autoFocus: true,
      style: {
        height: 32,
        backgroundColor: "#1f2937",
        fontSize: 16,
        color: "#ffffff",
      },
    }),
    h(
      "Pressable",
      {
        onPress: () => inputClicks.push("go"),
        style: { width: 80, height: 32, backgroundColor: "#3b82f6" },
      },
      h("Text", { style: { fontSize: 14, color: "#fff" } }, "Go"),
    ),
    h("TextInput", {
      value: note,
      onChangeText: setNote,
      placeholder: "type a note",
      multiline: true,
      style: {
        width: 120,
        height: 64,
        backgroundColor: "#312e81",
        fontSize: 16,
        color: "#ffffff",
      },
    }),
  );
}

function lastPresent() {
  return Sevyn._presents[Sevyn._presents.length - 1];
}
function lastTexts() {
  return lastPresent()
    .ops.filter((o) => o.type === "text")
    .map((o) => o.text);
}
function key(code, shift) {
  Sevyn._handlers.key({ key: code, pressed: true, shift: !!shift });
}
function keyCtrl(code) {
  Sevyn._handlers.key({ key: code, pressed: true, ctrl: true });
}
function caret() {
  // The caret is the only 2-wide WHITE rect; the focus ring is gold.
  return lastPresent().ops.find(
    (o) => o.type === "rect" && o.w === 2 && o.color === "#ffffff",
  );
}

renderer.update(h(InputApp));

check("TextInput: autoFocus + placeholder + caret on mount", () => {
  const texts = lastPresent().ops.filter((o) => o.type === "text");
  const ph = texts.find((o) => o.text === "type a command");
  assert.ok(ph, "placeholder shown");
  assert.equal(ph.color, "#6b7280", "placeholder is dimmed");
  assert.ok(caret(), "caret drawn for the focused input");
  assert.equal(
    caret().x,
    ph.x + 1,
    "caret at the left edge of the empty input, not after the placeholder",
  );
});

check("TextInput: focus changes report text-input-active to the host", () => {
  // Gap unit 18: focusing a TextInput reports true, leaving it
  // reports false, so the compositor forwards Ctrl+arrows as word
  // jumps instead of snapping the window. The autoFocus mount
  // already focused the command input; clear that call, then Tab
  // to the Go button (not a TextInput), Tab to the note input, and
  // Escape to blur — the blur reports false, and the next present
  // re-focuses the autoFocus command input (the Terminal's home
  // state), which reports true again.
  Sevyn._textInputActiveCalls.length = 0;
  key(15); // Tab — focus moves to the Go button
  assert.deepEqual(
    Sevyn._textInputActiveCalls,
    [false],
    "leaving the input clears the flag",
  );
  key(15); // Tab — focus moves to the note input
  assert.deepEqual(
    Sevyn._textInputActiveCalls,
    [false, true],
    "focusing the second input sets the flag",
  );
  key(1); // Escape — blur, then autoFocus re-takes the command input
  assert.deepEqual(
    Sevyn._textInputActiveCalls,
    [false, true, false, true],
    "Escape blur clears the flag, autoFocus re-focus reports it again",
  );
  assert.ok(caret(), "autoFocus re-takes the command input after Escape");
  key(15); // Tab — focus moves to the Go button again
  assert.deepEqual(
    Sevyn._textInputActiveCalls,
    [false, true, false, true, false],
    "leaving the input clears the flag again",
  );
  assert.equal(caret(), undefined, "caret gone once focus leaves");
  // Click the command input to focus it again (the click-focus
  // path reports too) — the same hit shape as the click-focus
  // check below.
  const hit = lastPresent().ops.find(
    (o) =>
      o.type === "rect" &&
      o.nodeId != null &&
      o.nodeId >= 0 &&
      o.h === 32 &&
      o.color === "#1f2937",
  );
  assert.ok(hit, "input hit rect exists");
  Sevyn._handlers.pointer({
    type: "button",
    x: hit.x + 1,
    y: hit.y + 1,
    button: 1,
    pressed: true,
    nodeId: hit.nodeId,
  });
  assert.deepEqual(
    Sevyn._textInputActiveCalls,
    [false, true, false, true, false, true],
    "click-focus sets the flag again",
  );
  assert.ok(caret(), "caret back after click-focus");
});

check("TextInput: typing appends, Shift uppercases", () => {
  key(30); // a
  assert.equal(inputValue, "a");
  key(30, true); // A
  assert.equal(inputValue, "aA");
  key(53); // /
  key(32); // d
  assert.equal(inputValue, "aA/d");
  assert.ok(lastTexts().includes("aA/d"), "typed text is presented");
  assert.ok(caret(), "caret still drawn after typing");
});

check("TextInput: Space types a space, Backspace deletes", () => {
  key(57); // space
  assert.equal(inputValue, "aA/d ");
  key(14); // Backspace
  assert.equal(inputValue, "aA/d");
  key(14);
  assert.equal(inputValue, "aA/");
});

check("TextInput: caret moves with arrows, Home/End, insert/delete in the middle", () => {
  // Value is "aA/" from the earlier checks; caret starts at the end.
  const endX = caret().x;
  key(105); // Left
  assert.ok(caret().x < endX, "Left moves the caret back");
  const midX = caret().x;
  key(45, true); // X — inserts at the caret, not at the end
  assert.equal(inputValue, "aAX/", "typed char inserted mid-value");
  assert.ok(caret().x > midX, "caret advances past the insert");
  key(14); // Backspace — deletes the char before the caret (the X)
  assert.equal(inputValue, "aA/", "Backspace deleted the inserted char");
  key(102); // Home — caret to the start
  const hit = lastPresent().ops.find(
    (o) => o.type === "rect" && o.h === 32 && o.color === "#1f2937",
  );
  assert.ok(hit, "input hit rect exists");
  assert.equal(caret().x, hit.x + 1, "Home puts the caret at the left edge");
  key(107); // End — caret back to the end
  assert.equal(caret().x, endX, "End restores the caret to the end");
  key(111); // Delete at the end — no-op
  assert.equal(inputValue, "aA/", "Delete at the end changes nothing");
  key(106); // Right at the end — clamped, no move
  assert.equal(caret().x, endX, "Right at the end is clamped");
  key(28); // Enter
  assert.deepEqual(submitted, ["aA/"], "submitted the current value");
  assert.ok(caret(), "still focused after submit");
});

check("TextInput: Tab moves focus to the button, Enter activates it", () => {
  key(15); // Tab
  assert.equal(caret(), undefined, "caret gone once focus leaves");
  key(28); // Enter
  assert.deepEqual(inputClicks, ["go"], "button activated");
});

check("TextInput: clicking the input focuses it again", () => {
  const hit = lastPresent().ops.find(
    (o) =>
      o.type === "rect" &&
      o.nodeId != null &&
      o.nodeId >= 0 &&
      o.h === 32 &&
      o.color === "#1f2937",
  );
  assert.ok(hit, "input hit rect exists");
  Sevyn._handlers.pointer({
    type: "button",
    x: hit.x + 1,
    y: hit.y + 1,
    button: 1,
    pressed: true,
    nodeId: hit.nodeId,
  });
  assert.ok(caret(), "caret back after click-focus");
  assert.equal(inputClicks.length, 1, "click did not fire the button");
});

// --- TextInput clipboard (gap unit 2) ----------------------------------
// The mock clipboard stands in for the host's Wayland selection:
// copy writes it, paste reads it, and the round-trip proves the
// renderer's Ctrl+C/X/V wiring end to end.
check(
  "TextInput clipboard: Ctrl+C copies, Ctrl+V pastes at the caret, Ctrl+X cuts",
  () => {
    // Value is "aA/" from the earlier checks; the input is focused.
    assert.equal(inputValue, "aA/");
    keyCtrl(46); // Ctrl+C — copy
    assert.equal(Sevyn.clipboardRead(), "aA/", "copy wrote the whole value");
    assert.equal(inputValue, "aA/", "copy did not change the value");
    key(102); // Home — caret to the start
    keyCtrl(47); // Ctrl+V — paste at the caret
    assert.equal(inputValue, "aA/aA/", "paste inserted at the caret, not the end");
    keyCtrl(45); // Ctrl+X — cut
    assert.equal(Sevyn.clipboardRead(), "aA/aA/", "cut copied before deleting");
    assert.equal(inputValue, "", "cut cleared the value");
    keyCtrl(47); // Ctrl+V — paste it back
    assert.equal(inputValue, "aA/aA/", "paste restored the cut text");
  },
);

check(
  "TextInput clipboard: Ctrl+C types no 'c', other Ctrl+letters fall through to the app handler, empty paste is a no-op",
  () => {
    assert.equal(inputValue, "aA/aA/");
    keyCtrl(46); // Ctrl+C again — copy, not a typed 'c'
    assert.equal(inputValue, "aA/aA/", "Ctrl+C typed nothing");
    assert.equal(Sevyn.clipboardRead(), "aA/aA/", "Ctrl+C still copied");
    keyCtrl(30); // Ctrl+A — select-all (gap unit 4): selects the
    // whole value, it is not typed and not swallowed
    assert.deepEqual(commandSelection(), { start: 0, end: 6, caret: 6 });
    assert.equal(inputValue, "aA/aA/", "Ctrl+A typed nothing");
    key(107); // End — collapse the selection so the paste below appends
    assert.deepEqual(commandSelection(), { start: 6, end: 6, caret: 6 });
    Sevyn.clipboardWrite("");
    keyCtrl(47); // Ctrl+V with an empty clipboard
    assert.equal(inputValue, "aA/aA/", "empty paste changed nothing");
  },
);

check("TextInput clipboard: paste strips newlines in a single-line input", () => {
  // Caret is at the end of "aA/aA/".
  Sevyn.clipboardWrite("ab\ncd\r\nef");
  keyCtrl(47); // Ctrl+V
  assert.equal(inputValue, "aA/aA/abcdef", "newlines stripped on single-line paste");
});

// --- App key handler (Browser shortcuts) -------------------------------
// An app cannot call Sevyn.onKey (it would replace the renderer's
// own key handler and break focus + TextInput keys), so the
// renderer offers a slot: setAppKeyHandler(fn) is consulted after
// the focused TextInput branch, before the focus-key switch. The
// handler claims a key by returning true. Unhandled Ctrl+letters
// in a focused TextInput fall through to it instead of being
// swallowed — Ctrl+C/X/V/A/Z/Y/F/S keep their input meaning, and
// Ctrl+Tab still moves focus / Ctrl+Enter still submits.
check(
  "App key handler: claims an unhandled Ctrl+letter, unclaimed keys fall through, null unregisters",
  () => {
    const claimed = [];
    renderer.setAppKeyHandler((ev) => {
      claimed.push(ev.key);
      return ev.key === 20; // claim only Ctrl+T
    });
    // The command input is focused with "aA/aA/abcdef".
    const before = inputValue;
    keyCtrl(20); // Ctrl+T — unhandled by the input, claimed by the app
    assert.deepEqual(claimed, [20], "the app handler saw Ctrl+T");
    assert.equal(inputValue, before, "Ctrl+T typed nothing");
    keyCtrl(38); // Ctrl+L — unhandled by the input, NOT claimed
    assert.deepEqual(claimed, [20, 38], "the app handler saw Ctrl+L too");
    assert.equal(inputValue, before, "an unclaimed Ctrl+letter still types nothing");
    keyCtrl(46); // Ctrl+C — handled by the input, never reaches the app
    assert.deepEqual(claimed, [20, 38], "Ctrl+C stays in the input");
    assert.equal(Sevyn.clipboardRead(), before, "Ctrl+C still copied");
    renderer.setAppKeyHandler(null);
    keyCtrl(20);
    assert.deepEqual(claimed, [20, 38], "unregistered handler is no longer called");
    assert.equal(inputValue, before, "Ctrl+T with no handler types nothing");
  },
);

check("App key handler: Ctrl+Tab still moves focus, Ctrl+Enter still submits", () => {
  // A non-keymap Ctrl key falls through the input to the app
  // handler (which declines it), then to the focus switch below —
  // the app is offered the key, but focus still moves.
  const seen = [];
  renderer.setAppKeyHandler((ev) => {
    seen.push(ev.key);
    return false;
  });
  keyCtrl(15); // Ctrl+Tab
  assert.deepEqual(seen, [15], "Ctrl+Tab is offered to the app handler");
  assert.equal(caret(), undefined, "Ctrl+Tab moved focus off the input");
  // Click the input to focus it again, then Ctrl+Enter submits.
  const hit = lastPresent().ops.find(
    (o) =>
      o.type === "rect" &&
      o.nodeId != null &&
      o.nodeId >= 0 &&
      o.h === 32 &&
      o.color === "#1f2937",
  );
  assert.ok(hit, "input hit rect exists");
  Sevyn._handlers.pointer({
    type: "button",
    x: hit.x + 1,
    y: hit.y + 1,
    button: 1,
    pressed: true,
    nodeId: hit.nodeId,
  });
  assert.ok(caret(), "input focused again");
  const submittedBefore = submitted.length;
  keyCtrl(28); // Ctrl+Enter — consumed by the input's submit, never offered
  assert.deepEqual(seen, [15], "Ctrl+Enter is consumed by the input, not the app");
  assert.equal(submitted.length, submittedBefore + 1, "Ctrl+Enter submitted");
  assert.equal(
    submitted[submitted.length - 1],
    inputValue,
    "submitted the current value",
  );
  renderer.setAppKeyHandler(null);
  // Restore the caret to the end: the selection tests below
  // assume it there ("caret at the end from here on") — the
  // click above left it at the start.
  key(107); // End
  assert.deepEqual(commandSelection(), { start: 12, end: 12, caret: 12 });
});

// --- TextInput selection (gap unit 3, audit #9/#24) -------------------
// The mock measures 0.55 * size per char, so at fontSize 16 a char
// boundary sits at hit.x + i * 8.8. The command input holds
// "aA/aA/abcdef" (12 chars) with the caret at the end from here on.
function keyShiftCtrl(code) {
  Sevyn._handlers.key({ key: code, pressed: true, ctrl: true, shift: true });
}
function inputInstByPlaceholder(ph) {
  for (const inst of renderer._instancesByYogaId.values()) {
    if (inst.type === "TextInput" && inst.props && inst.props.placeholder === ph)
      return inst;
  }
  return null;
}
function selectionOf(inst) {
  assert.ok(inst, "input instance exists");
  return {
    start: inst.selectionStart,
    end: inst.selectionEnd,
    caret: inst.caretOffset,
  };
}
function commandSelection() {
  return selectionOf(inputInstByPlaceholder("type a command"));
}
function hitRect(h, color) {
  const hit = lastPresent().ops.find(
    (o) => o.type === "rect" && o.h === h && o.color === color,
  );
  assert.ok(hit, "hit rect exists");
  return hit;
}
function pressAt(x, y, button, nodeId) {
  Sevyn._handlers.pointer({
    type: "button",
    x,
    y,
    button,
    pressed: true,
    nodeId,
  });
}
function releaseAt(x, y, button) {
  Sevyn._handlers.pointer({ type: "button", x, y, button, pressed: false });
}
function moveTo(x, y) {
  Sevyn._handlers.pointer({ type: "motion", x, y, button: 0, pressed: false });
}
function highlights() {
  return lastPresent().ops.filter((o) => o.type === "rect" && o.color === "#3b82f680");
}

check(
  "TextInput selection: Shift+Left/Right extends and shrinks, Backspace deletes the range",
  () => {
    assert.equal(inputValue, "aA/aA/abcdef");
    key(105, true);
    key(105, true);
    key(105, true); // Shift+Left x3 — caret 12 -> 9, anchor 12
    assert.deepEqual(commandSelection(), { start: 9, end: 12, caret: 9 });
    assert.equal(highlights().length, 1, "one highlight rect for the range");
    const hit = hitRect(32, "#1f2937");
    assert.equal(caret().x, hit.x + 9 * 8.49 + 1, "caret at the selection's focus end");
    key(106, true); // Shift+Right — shrink from the focus end
    assert.deepEqual(commandSelection(), { start: 10, end: 12, caret: 10 });
    key(14); // Backspace — deletes the "ef" selection
    assert.equal(inputValue, "aA/aA/abcd");
    assert.deepEqual(commandSelection(), { start: 10, end: 10, caret: 10 });
    assert.equal(highlights().length, 0, "no highlight once collapsed");
    key(18);
    key(33); // type "ef" back
    assert.equal(inputValue, "aA/aA/abcdef");
  },
);

check("TextInput selection: Ctrl+C/X copy and cut the selected range", () => {
  key(105, true);
  key(105, true);
  key(105, true); // Shift+Left x3 — select "def" [9,12]
  keyCtrl(46); // Ctrl+C
  assert.equal(
    Sevyn.clipboardRead(),
    "def",
    "copy wrote the selection, not the whole value",
  );
  assert.equal(inputValue, "aA/aA/abcdef", "copy did not change the value");
  keyCtrl(45); // Ctrl+X
  assert.equal(Sevyn.clipboardRead(), "def", "cut copied before deleting");
  assert.equal(inputValue, "aA/aA/abc", "cut deleted only the selection");
  assert.deepEqual(commandSelection(), { start: 9, end: 9, caret: 9 });
  keyCtrl(47); // Ctrl+V — paste it back
  assert.equal(inputValue, "aA/aA/abcdef", "paste restored the cut text");
  assert.deepEqual(commandSelection(), { start: 12, end: 12, caret: 12 });
});

check("TextInput selection: Shift+Home/End select to the line ends", () => {
  key(102, true); // Shift+Home
  assert.deepEqual(commandSelection(), { start: 0, end: 12, caret: 0 });
  key(107, true); // Shift+End — back to the end, collapsed
  assert.deepEqual(commandSelection(), { start: 12, end: 12, caret: 12 });
  key(102); // Home
  key(106);
  key(106);
  key(106);
  key(106); // Right x4 — caret 4
  key(107, true); // Shift+End
  assert.deepEqual(commandSelection(), { start: 4, end: 12, caret: 12 });
  key(107); // End — collapse
  assert.deepEqual(commandSelection(), { start: 12, end: 12, caret: 12 });
});

check(
  "TextInput selection: Ctrl+Left/Right jump by word, Shift+Ctrl extends by word",
  () => {
    // Value "aA/aA/abcdef": word runs are aA | / | aA | / | abcdef.
    keyCtrl(105); // Ctrl+Left: 12 -> 6
    assert.equal(commandSelection().caret, 6);
    keyCtrl(105); // 6 -> 5 (past the "/")
    assert.equal(commandSelection().caret, 5);
    keyCtrl(105); // 5 -> 3
    assert.equal(commandSelection().caret, 3);
    keyCtrl(106); // Ctrl+Right: 3 -> 5
    assert.equal(commandSelection().caret, 5);
    keyCtrl(106); // 5 -> 6
    assert.equal(commandSelection().caret, 6);
    keyShiftCtrl(106); // Ctrl+Shift+Right: [6,12]
    assert.deepEqual(commandSelection(), { start: 6, end: 12, caret: 12 });
    keyShiftCtrl(105); // Ctrl+Shift+Left: back to 6, collapsed
    assert.deepEqual(commandSelection(), { start: 6, end: 6, caret: 6 });
    keyShiftCtrl(106); // Ctrl+Shift+Right: [6,12] again
    assert.deepEqual(commandSelection(), { start: 6, end: 12, caret: 12 });
    key(106); // plain Right collapses to the caret
    assert.deepEqual(commandSelection(), { start: 12, end: 12, caret: 12 });
  },
);

check("TextInput selection: pointer drag selects the range, release ends it", () => {
  const hit = hitRect(32, "#1f2937");
  const charX = (i) => hit.x + i * 8.8;
  const midY = hit.y + 16;
  // 0x110 is the real host's left-button code (wayland.h).
  pressAt(charX(2), midY, 0x110, hit.nodeId);
  assert.deepEqual(commandSelection(), { start: 2, end: 2, caret: 2 });
  moveTo(charX(8), midY);
  assert.deepEqual(commandSelection(), { start: 2, end: 8, caret: 8 });
  moveTo(charX(5), midY);
  assert.deepEqual(commandSelection(), { start: 2, end: 5, caret: 5 });
  moveTo(charX(0), midY);
  assert.deepEqual(commandSelection(), { start: 0, end: 2, caret: 0 });
  releaseAt(charX(0), midY, 0x110);
  assert.deepEqual(commandSelection(), { start: 0, end: 2, caret: 0 });
  moveTo(charX(10), midY); // motion after release selects nothing
  assert.deepEqual(commandSelection(), { start: 0, end: 2, caret: 0 });
  keyCtrl(46); // copy the drag selection
  assert.equal(Sevyn.clipboardRead(), "aA", "copy wrote the drag selection");
});

check(
  "TextInput selection: click places the caret, right-button does not drag, onSelectionChange fires",
  () => {
    const hit = hitRect(32, "#1f2937");
    const charX = (i) => hit.x + i * 8.8;
    const midY = hit.y + 16;
    // Button 1 is the headless driver's left-button value.
    pressAt(charX(4), midY, 1, hit.nodeId);
    releaseAt(charX(4), midY, 1);
    assert.deepEqual(commandSelection(), { start: 4, end: 4, caret: 4 });
    // Right button (0x111): focuses (caret to the end) but starts
    // no drag — the motion after it selects nothing.
    pressAt(charX(8), midY, 0x111, hit.nodeId);
    moveTo(charX(2), midY);
    releaseAt(charX(2), midY, 0x111);
    assert.deepEqual(commandSelection(), { start: 12, end: 12, caret: 12 });
    // onSelectionChange: the last report matches the last change.
    const before = selections.length;
    key(105, true);
    key(105, true); // Shift+Left x2 from 12 -> [10,12]
    assert.deepEqual(commandSelection(), { start: 10, end: 12, caret: 10 });
    assert.ok(selections.length > before, "onSelectionChange fired");
    assert.deepEqual(selections[selections.length - 1], { start: 10, end: 12 });
  },
);

check("TextInput selection: typing replaces the selection", () => {
  // Selection [10,12] ("ef") from the check above.
  key(44, true); // Shift+Z — replaces "ef" with "Z"
  assert.equal(inputValue, "aA/aA/abcdZ", "typing replaced the selection");
  assert.deepEqual(commandSelection(), { start: 11, end: 11, caret: 11 });
  key(14); // Backspace removes the Z
  key(18);
  key(33); // type "ef" back
  assert.equal(inputValue, "aA/aA/abcdef", "value restored for the checks below");
});

// --- TextInput accelerators (gap unit 4, audit #4/#5) -----------------
// The command input holds "aA/aA/abcdef" (12 chars) with the caret
// at the end from here on; every check restores that state.

check("TextInput accelerators: Ctrl+A selects all and fires onSelectionChange", () => {
  const before = selections.length;
  keyCtrl(30); // Ctrl+A
  assert.deepEqual(commandSelection(), { start: 0, end: 12, caret: 12 });
  assert.equal(highlights().length, 1, "whole value highlighted");
  assert.ok(selections.length > before, "onSelectionChange fired");
  assert.deepEqual(selections[selections.length - 1], { start: 0, end: 12 });
  key(107); // End — collapse the selection for the checks below
  assert.deepEqual(commandSelection(), { start: 12, end: 12, caret: 12 });
});

check(
  "TextInput accelerators: typing then Ctrl+Z undoes, Ctrl+Y / Ctrl+Shift+Z redo",
  () => {
    key(45, true); // Shift+X — type "X" at the end
    assert.equal(inputValue, "aA/aA/abcdefX", "typed X");
    assert.deepEqual(commandSelection(), { start: 13, end: 13, caret: 13 });
    keyCtrl(44); // Ctrl+Z
    assert.equal(inputValue, "aA/aA/abcdef", "undo restored the prior value");
    assert.deepEqual(commandSelection(), { start: 12, end: 12, caret: 12 });
    keyCtrl(21); // Ctrl+Y
    assert.equal(inputValue, "aA/aA/abcdefX", "redo re-applied the typing");
    assert.deepEqual(commandSelection(), { start: 13, end: 13, caret: 13 });
    keyCtrl(44); // Ctrl+Z again
    assert.equal(inputValue, "aA/aA/abcdef", "undo restored the prior value again");
    keyShiftCtrl(44); // Ctrl+Shift+Z — redo through the Shift form
    assert.equal(inputValue, "aA/aA/abcdefX", "Ctrl+Shift+Z redid the typing");
    assert.deepEqual(commandSelection(), { start: 13, end: 13, caret: 13 });
    keyCtrl(44); // Ctrl+Z — back to the shared start state
    assert.equal(inputValue, "aA/aA/abcdef");
    assert.deepEqual(commandSelection(), { start: 12, end: 12, caret: 12 });
  },
);

check("TextInput accelerators: undo of a paste restores the prior value", () => {
  Sevyn.clipboardWrite("QQ");
  keyCtrl(47); // Ctrl+V — paste at the end
  assert.equal(inputValue, "aA/aA/abcdefQQ", "pasted QQ");
  assert.deepEqual(commandSelection(), { start: 14, end: 14, caret: 14 });
  keyCtrl(44); // Ctrl+Z — undo the paste
  assert.equal(inputValue, "aA/aA/abcdef", "undo removed the pasted text");
  assert.deepEqual(commandSelection(), { start: 12, end: 12, caret: 12 });
  keyCtrl(21); // Ctrl+Y — redo the paste
  assert.equal(inputValue, "aA/aA/abcdefQQ", "redo re-applied the paste");
  keyCtrl(44); // Ctrl+Z — back to the shared start state
  assert.equal(inputValue, "aA/aA/abcdef");
  assert.deepEqual(commandSelection(), { start: 12, end: 12, caret: 12 });
});

check(
  "TextInput accelerators: undo of a cut restores the prior value and selection",
  () => {
    key(105, true);
    key(105, true);
    key(105, true); // Shift+Left x3 — select "def" [9,12], caret 9
    assert.deepEqual(commandSelection(), { start: 9, end: 12, caret: 9 });
    keyCtrl(45); // Ctrl+X — cut the selection
    assert.equal(inputValue, "aA/aA/abc", "cut deleted only the selection");
    assert.deepEqual(commandSelection(), { start: 9, end: 9, caret: 9 });
    keyCtrl(44); // Ctrl+Z — undo the cut
    assert.equal(inputValue, "aA/aA/abcdef", "undo restored the cut text");
    assert.deepEqual(commandSelection(), { start: 9, end: 12, caret: 9 });
    keyCtrl(21); // Ctrl+Y — redo the cut
    assert.equal(inputValue, "aA/aA/abc", "redo re-applied the cut");
    assert.deepEqual(commandSelection(), { start: 9, end: 9, caret: 9 });
    keyCtrl(44); // Ctrl+Z — back to the shared start state
    assert.equal(inputValue, "aA/aA/abcdef");
    assert.deepEqual(commandSelection(), { start: 9, end: 12, caret: 9 });
    key(107); // End — collapse the selection for the checks below
    assert.deepEqual(commandSelection(), { start: 12, end: 12, caret: 12 });
  },
);

check("TextInput accelerators: a new edit after undo clears the redo stack", () => {
  key(45, true); // Shift+X — type "X"
  assert.equal(inputValue, "aA/aA/abcdefX");
  keyCtrl(44); // Ctrl+Z — undo it; "X" now sits on the redo stack
  assert.equal(inputValue, "aA/aA/abcdef");
  key(53, true); // Shift+/ — type "?" instead: a new edit
  assert.equal(inputValue, "aA/aA/abcdef?");
  assert.deepEqual(commandSelection(), { start: 13, end: 13, caret: 13 });
  keyCtrl(21); // Ctrl+Y — redo is cleared, so this is a no-op
  assert.equal(inputValue, "aA/aA/abcdef?", "redo after a new edit changes nothing");
  assert.deepEqual(commandSelection(), { start: 13, end: 13, caret: 13 });
  keyCtrl(44); // Ctrl+Z — undo the "?" for the checks below
  assert.equal(inputValue, "aA/aA/abcdef");
  assert.deepEqual(commandSelection(), { start: 12, end: 12, caret: 12 });
});

// --- TextInput multiline (GF65 fix) ------------------------------------
check("TextInput multiline: Tab reaches the note input", () => {
  key(15); // Tab — input -> button
  key(15); // Tab — button -> multiline note input
  assert.ok(caret(), "caret drawn for the multiline input");
  assert.equal(noteValue, "", "note starts empty");
});

check("TextInput multiline: typing wraps, Up/Down move between rows", () => {
  // "aaaa bbbb cccc dddd" at 8.49px/char (16px, SF tracking -0.31)
  // in a 120px box: "aaaa bbbb cccc" (118.86px) fits row 0,
  // "dddd" wraps to row 1.
  const codes = [
    30, 30, 30, 30, 57, 48, 48, 48, 48, 57, 46, 46, 46, 46, 57, 32, 32, 32, 32,
  ];
  for (const c of codes) key(c);
  assert.equal(noteValue, "aaaa bbbb cccc dddd", "typed the full note");
  const hit = lastPresent().ops.find(
    (o) => o.type === "rect" && o.h === 64 && o.color === "#312e81",
  );
  assert.ok(hit, "note hit rect exists");
  // Caret is on row 1 (after "dddd"): y = input y + one line
  // (16px x the 1.23 body ratio) + 1.
  assert.equal(caret().y, hit.y + 16 * 1.23 + 1, "caret on the wrapped second row");
  key(103); // Up — same column (9) on row 0
  assert.equal(caret().y, hit.y + 1, "Up moves the caret to row 0");
  key(108); // Down — back to row 1
  assert.equal(caret().y, hit.y + 16 * 1.23 + 1, "Down moves the caret back to row 1");
});

check("TextInput multiline: Enter inserts a newline instead of submitting", () => {
  const before = submitted.length;
  key(28); // Enter
  assert.equal(noteValue, "aaaa bbbb cccc dddd\n", "newline inserted at the caret");
  assert.equal(submitted.length, before, "Enter did not submit a multiline input");
  assert.ok(
    lastTexts().some((t) => t.includes("dddd\n")),
    "wrapped display shows the newline",
  );
});

check("TextInput multiline clipboard: paste keeps newlines", () => {
  // Focus is on the note input; caret at the end of the note.
  Sevyn.clipboardWrite("pasted\nline");
  keyCtrl(47); // Ctrl+V
  assert.equal(
    noteValue,
    "aaaa bbbb cccc dddd\npasted\nline",
    "multiline paste kept the newline",
  );
});

check("TextInput selection: drag-select across wrapped rows in a multiline input", () => {
  // Note value "aaaa bbbb cccc dddd\npasted\nline", wrapped at
  // 120px (8.49px/char): row 0 "aaaa bbbb cccc" [0,14), row 1
  // "dddd" [15,19), row 2 "pasted" [20,26), row 3 "line" [27,31).
  // Line height 16 x 1.23 = 19.68px. The paste above revealed the
  // caret at the end, so the 64px field is scrolled by
  // 4*19.68-64 = 14.72px: row 0's visible strip is the top ~5px
  // and row 1 sits at y+5..y+25. The press/move points below are
  // in that scrolled space — the click must map through scrollY.
  const hit = hitRect(64, "#312e81");
  const note = inputInstByPlaceholder("type a note");
  const noteSelection = () => selectionOf(note);
  pressAt(hit.x + 2 * 8.49, hit.y + 2, 0x110, hit.nodeId);
  assert.deepEqual(noteSelection(), { start: 2, end: 2, caret: 2 });
  moveTo(hit.x + 2 * 8.49, hit.y + 22); // row 1, char 17
  assert.deepEqual(noteSelection(), { start: 2, end: 17, caret: 17 });
  releaseAt(hit.x + 2 * 8.49, hit.y + 22, 0x110);
  assert.deepEqual(noteSelection(), { start: 2, end: 17, caret: 17 });
  assert.equal(highlights().length, 2, "one highlight rect per covered row");
});

// --- Find in app (gap unit 5, audit #6) --------------------------------
// A note-like multiline input with onFindRequest + a controlled
// selection prop, and a find field that mounts with autoFocus when
// Ctrl+F opens it — the renderer primitives Notes' find bar is built
// on. The full flow (type a query, Enter cycles, Esc closes) is
// proven in the app e2e test; these checks prove the primitives.
const findRequests = [];
const findEscapes = [];
const findSubmits = [];
const saveRequests = []; // gap unit 6: Ctrl+S on the note input
let findNoteValue = "";
let findQueryValue = "";
let findSelProp = null; // selection prop the test drives via re-render
function FindApp() {
  const [note, setNote] = React.useState("buy milk and bread buy milk again");
  const [query, setQuery] = React.useState("");
  const [open, setOpen] = React.useState(false);
  findNoteValue = note;
  findQueryValue = query;
  return h(
    "View",
    { style: { width: 800, height: 500, backgroundColor: "#111827" } },
    h("TextInput", {
      value: note,
      onChangeText: setNote,
      placeholder: "find note",
      multiline: true,
      autoFocus: true,
      selection: findSelProp ?? undefined,
      onFindRequest: () => {
        findRequests.push("find");
        setOpen(true);
      },
      onSaveRequest: () => saveRequests.push("save"),
      onEscape: () => findEscapes.push("note-esc"),
      style: {
        width: 800,
        height: 64,
        backgroundColor: "#312e81",
        fontSize: 16,
        color: "#ffffff",
      },
    }),
    open
      ? h("TextInput", {
          value: query,
          onChangeText: setQuery,
          onSubmitEditing: (e) =>
            findSubmits.push(!!(e && e.nativeEvent && e.nativeEvent.shiftKey)),
          onEscape: () => findEscapes.push("find-esc"),
          placeholder: "find query",
          autoFocus: true,
          style: {
            width: 800,
            height: 32,
            backgroundColor: "#1f2937",
            fontSize: 16,
            color: "#ffffff",
          },
        })
      : null,
    h("TextInput", {
      value: "",
      onChangeText: () => {},
      placeholder: "plain input",
      style: {
        width: 800,
        height: 32,
        backgroundColor: "#14532d",
        fontSize: 16,
        color: "#ffffff",
      },
    }),
  );
}

renderer.update(h(FindApp));
// resetAfterCommit presents after the mutation phase but before the
// layout phase where commitMount focuses, so the flush's own present
// predates the focus — a second present (what every key/pointer
// handler does after flushing) shows the caret.
renderer._presentRoot();

check("Find in app: Ctrl+F calls onFindRequest and focuses the find field", () => {
  assert.ok(caret(), "note input focused on mount (autoFocus)");
  keyCtrl(33); // Ctrl+F
  assert.deepEqual(findRequests, ["find"], "onFindRequest fired");
  const find = inputInstByPlaceholder("find query");
  assert.ok(find, "find field mounted");
  key(16); // q — must land in the find field, not the note
  assert.equal(findQueryValue, "q", "typing went to the find field");
  assert.equal(
    findNoteValue,
    "buy milk and bread buy milk again",
    "note untouched by find typing",
  );
});

check("Find in app: Ctrl+F without onFindRequest types nothing", () => {
  // Focus is in the find field, which has no onFindRequest.
  keyCtrl(33); // Ctrl+F
  assert.deepEqual(findRequests, ["find"], "no second find request");
  assert.equal(findQueryValue, "q", "no 'f' typed into the find field");
});

check("Find in app: Enter submits with shiftKey false, Shift+Enter true", () => {
  key(28); // Enter
  key(28, true); // Shift+Enter
  assert.deepEqual(findSubmits, [false, true], "submit told Enter from Shift+Enter");
});

check(
  "Find in app: selection prop selects the match, stale prop is not re-applied",
  () => {
    // "buy milk and bread buy milk again": "milk" is [4,8).
    findSelProp = { start: 4, end: 8 };
    renderer.update(h(FindApp));
    const note = inputInstByPlaceholder("find note");
    assert.deepEqual(selectionOf(note), { start: 4, end: 8, caret: 8 });
    assert.equal(highlights().length, 1, "match highlighted");
    // The user clicks into the note at char 2, then an unrelated
    // re-render happens: the stale prop must not drag the selection
    // back to the old match.
    const hit = hitRect(64, "#312e81");
    pressAt(hit.x + 2 * 8.8, hit.y + 10, 0x110, hit.nodeId);
    releaseAt(hit.x + 2 * 8.8, hit.y + 10, 0x110);
    assert.deepEqual(selectionOf(note), { start: 2, end: 2, caret: 2 });
    renderer.update(h(FindApp));
    assert.deepEqual(
      selectionOf(note),
      { start: 2, end: 2, caret: 2 },
      "stale selection prop not re-applied after a user caret move",
    );
    assert.equal(highlights().length, 0, "no highlight once the match is gone");
    findSelProp = null;
    renderer.update(h(FindApp));
  },
);

check("Find in app: Escape in the find field calls onEscape and keeps focus", () => {
  const findHit = hitRect(32, "#1f2937");
  pressAt(findHit.x + 2, findHit.y + 16, 1, findHit.nodeId);
  releaseAt(findHit.x + 2, findHit.y + 16, 1);
  key(1); // Escape
  assert.deepEqual(findEscapes, ["find-esc"], "onEscape fired");
  // The click placed the caret at 0, so 'w' inserts before the 'q' —
  // the point is the keystroke landed in the find field at all.
  key(17); // w — focus must still be in the find field
  assert.equal(findQueryValue, "wq", "typing still lands in the find field");
});

check("Find in app: Escape without onEscape blurs, autoFocus refocuses the note", () => {
  const plainHit = hitRect(32, "#14532d");
  pressAt(plainHit.x + 2, plainHit.y + 16, 1, plainHit.nodeId);
  releaseAt(plainHit.x + 2, plainHit.y + 16, 1);
  key(1); // Escape — the plain input has no onEscape
  assert.deepEqual(findEscapes, ["find-esc"], "no onEscape fired for the plain input");
  // The blur drops focus; presentRoot re-focuses the first autoFocus
  // input (the note), so the caret is back in the note, not the plain
  // input.
  const noteHit = hitRect(64, "#312e81");
  assert.ok(caret(), "caret drawn again after the autoFocus refocus");
  assert.equal(caret().y, noteHit.y + 1, "caret back in the note input");
});

// --- Save (gap unit 6, audit #7) ------------------------------------
// Ctrl+S on an input with onSaveRequest calls it; without the prop
// the key is swallowed and types nothing.
check("Save: Ctrl+S calls onSaveRequest and types nothing into the note", () => {
  // Focus is back in the note (autoFocus refocus after the blur).
  keyCtrl(31); // Ctrl+S
  assert.deepEqual(saveRequests, ["save"], "onSaveRequest fired");
  assert.equal(
    findNoteValue,
    "buy milk and bread buy milk again",
    "no 's' typed into the note",
  );
});

check("Save: Ctrl+S without onSaveRequest types nothing", () => {
  // Focus is in the find field, which has no onSaveRequest.
  const findHit = hitRect(32, "#1f2937");
  pressAt(findHit.x + 2, findHit.y + 16, 1, findHit.nodeId);
  releaseAt(findHit.x + 2, findHit.y + 16, 1);
  keyCtrl(31); // Ctrl+S
  assert.deepEqual(saveRequests, ["save"], "no second save request");
  assert.equal(findQueryValue, "wq", "no 's' typed into the find field");
});

// --- Terminal interrupt (gap unit 8, audit #10) ---------------------
// A prompt-like input with onInterruptRequest: Ctrl+C fires the
// callback instead of copying, and types nothing. Without the prop
// Ctrl+C still copies (proven by the clipboard checks above).
const interruptRequests = [];
let interruptValue = "";
function InterruptApp() {
  const [value, setValue] = React.useState("shell status");
  interruptValue = value;
  return h(
    "View",
    { style: { width: 800, height: 500, backgroundColor: "#111827" } },
    h("TextInput", {
      value,
      onChangeText: setValue,
      onInterruptRequest: () => interruptRequests.push("interrupt"),
      placeholder: "type a sevyn command",
      autoFocus: true,
      style: {
        height: 32,
        backgroundColor: "#1f2937",
        fontSize: 16,
        color: "#ffffff",
      },
    }),
  );
}

renderer.update(h(InterruptApp));
// Same present-after-mount dance as the find checks: the flush's
// own present predates the commitMount focus.
renderer._presentRoot();

check(
  "Terminal interrupt: Ctrl+C calls onInterruptRequest, copies nothing, types nothing",
  () => {
    assert.ok(caret(), "interrupt input focused on mount (autoFocus)");
    Sevyn.clipboardWrite("sentinel");
    keyCtrl(46); // Ctrl+C
    assert.deepEqual(interruptRequests, ["interrupt"], "onInterruptRequest fired");
    assert.equal(
      Sevyn.clipboardRead(),
      "sentinel",
      "Ctrl+C copied nothing to the clipboard",
    );
    assert.equal(interruptValue, "shell status", "no 'c' typed into the input");
    keyCtrl(46); // Ctrl+C again — still interrupt, still no copy
    assert.deepEqual(
      interruptRequests,
      ["interrupt", "interrupt"],
      "a second Ctrl+C fires again",
    );
    assert.equal(Sevyn.clipboardRead(), "sentinel", "still nothing copied");
    assert.equal(interruptValue, "shell status", "still nothing typed");
  },
);

check(
  "Terminal interrupt: Ctrl+Shift+C copies the line, plain Ctrl+C still interrupts",
  () => {
    // State from the interrupt check: two interrupts, value
    // "shell status", clipboard "sentinel", input still focused.
    assert.ok(caret(), "interrupt input still focused");
    keyShiftCtrl(46); // Ctrl+Shift+C — copy, not interrupt
    assert.deepEqual(
      interruptRequests,
      ["interrupt", "interrupt"],
      "Ctrl+Shift+C did not fire onInterruptRequest",
    );
    assert.equal(
      Sevyn.clipboardRead(),
      "shell status",
      "Ctrl+Shift+C copied the whole line (no selection)",
    );
    assert.equal(interruptValue, "shell status", "copy changed nothing");
    // A selection copies the selection, not the whole line.
    key(102); // Home — caret to the start
    const keyShift = (code) =>
      Sevyn._handlers.key({ key: code, pressed: true, shift: true });
    for (let i = 0; i < 5; i++) keyShift(106); // Shift+Right x5: "shell"
    keyShiftCtrl(46); // Ctrl+Shift+C — copy the selection
    assert.equal(Sevyn.clipboardRead(), "shell", "Ctrl+Shift+C copied the selection");
    // Cut the selection, then paste it back with Ctrl+Shift+V.
    keyCtrl(45); // Ctrl+X — cut
    assert.equal(interruptValue, " status", "cut removed the selection");
    assert.equal(Sevyn.clipboardRead(), "shell", "cut copied the selection");
    keyShiftCtrl(47); // Ctrl+Shift+V — paste at the caret
    assert.equal(interruptValue, "shell status", "paste restored the line");
    // Plain Ctrl+C still interrupts and copies nothing.
    keyCtrl(46); // Ctrl+C
    assert.deepEqual(
      interruptRequests,
      ["interrupt", "interrupt", "interrupt"],
      "plain Ctrl+C still interrupts",
    );
    assert.equal(
      Sevyn.clipboardRead(),
      "shell",
      "plain Ctrl+C copied nothing (clipboard still holds the copy)",
    );
    assert.equal(interruptValue, "shell status", "interrupt typed nothing");
  },
);

check(
  "Terminal history: Up/Down without the props are swallowed, value unchanged",
  () => {
    // State from the interrupt checks: the InterruptApp input is
    // still focused with value "shell status" and no arrow props.
    assert.ok(caret(), "interrupt input still focused");
    key(103); // Up
    key(108); // Down
    assert.equal(
      interruptValue,
      "shell status",
      "Up/Down typed nothing without the props",
    );
    assert.deepEqual(
      interruptRequests,
      ["interrupt", "interrupt", "interrupt"],
      "Up/Down fired no interrupt",
    );
  },
);

// --- Terminal history arrows (P1) --------------------------------------
// A single-line input with onArrowUp/onArrowDown: Up/Down call the
// callbacks instead of being swallowed. Without the props the keys
// are swallowed exactly as before (proven by the check above).
const arrowCalls = [];
let arrowValue = "";
function ArrowApp() {
  const [value, setValue] = React.useState("shell status");
  arrowValue = value;
  return h(
    "View",
    { style: { width: 800, height: 500, backgroundColor: "#111827" } },
    h("TextInput", {
      value,
      onChangeText: setValue,
      onArrowUp: () => arrowCalls.push("up"),
      onArrowDown: () => arrowCalls.push("down"),
      placeholder: "type a sevyn command",
      autoFocus: true,
      style: {
        height: 32,
        backgroundColor: "#1f2937",
        fontSize: 16,
        color: "#ffffff",
      },
    }),
  );
}

renderer.update(h(ArrowApp));
// Same present-after-mount dance as the find checks: the flush's
// own present predates the commitMount focus.
renderer._presentRoot();

check(
  "Terminal history: Up/Down call onArrowUp/onArrowDown on a single-line input",
  () => {
    assert.ok(caret(), "arrow input focused on mount (autoFocus)");
    key(103); // Up
    assert.deepEqual(arrowCalls, ["up"], "onArrowUp fired");
    assert.equal(arrowValue, "shell status", "Up typed nothing");
    key(108); // Down
    assert.deepEqual(arrowCalls, ["up", "down"], "onArrowDown fired");
    assert.equal(arrowValue, "shell status", "Down typed nothing");
    key(103); // Up again — still recalls, still types nothing
    assert.deepEqual(arrowCalls, ["up", "down", "up"], "a second Up fires again");
    assert.equal(arrowValue, "shell status", "still nothing typed");
  },
);

// --- Window state store (polish surface (b)) -------------------------
// The host reports the window-state 4-tuple (state + fullscreen +
// active + topEdge) via Sevyn.onWindowState; the store snapshot is
// {maximized, fullscreen, active, topEdge} and a subscribed title bar
// re-renders from it.
function WindowStateApp() {
  const snap = React.useSyncExternalStore(
    renderer.subscribeWindowState,
    renderer.getWindowStateSnapshot,
  );
  return h(
    "View",
    { style: { flexDirection: "column", backgroundColor: "#0b0b0f" } },
    h(
      "Text",
      { style: { fontSize: 16, color: "#ffffff" } },
      `maximized=${snap.maximized} fullscreen=${snap.fullscreen} active=${snap.active}`,
    ),
  );
}

check("window state: initial snapshot is windowed, active", () => {
  renderer.render(h(WindowStateApp), { width: 1024, height: 768 });
  assert.deepEqual(renderer.getWindowStateSnapshot(), {
    maximized: false,
    fullscreen: false,
    active: true,
    topEdge: false,
  });
  assert.ok(
    lastTexts().some((t) => t === "maximized=false fullscreen=false active=true"),
    "title bar reads the initial snapshot",
  );
});

check("window state: maximize event flips maximized and re-renders", () => {
  Sevyn._handlers.windowState({
    state: "maximized",
    fullscreen: false,
    active: true,
  });
  assert.deepEqual(renderer.getWindowStateSnapshot(), {
    maximized: true,
    fullscreen: false,
    active: true,
    topEdge: false,
  });
  assert.ok(
    lastTexts().some((t) => t === "maximized=true fullscreen=false active=true"),
    "title bar re-rendered maximized",
  );
});

check("window state: fullscreen event flips fullscreen, maximize clears", () => {
  Sevyn._handlers.windowState({
    state: "normal",
    fullscreen: true,
    active: true,
  });
  assert.deepEqual(renderer.getWindowStateSnapshot(), {
    maximized: false,
    fullscreen: true,
    active: true,
    topEdge: false,
  });
  assert.ok(
    lastTexts().some((t) => t === "maximized=false fullscreen=true active=true"),
    "title bar re-rendered fullscreen",
  );
});

check("window state: focus leave dims (active=false) and re-renders", () => {
  Sevyn._handlers.windowState({
    state: "normal",
    fullscreen: false,
    active: false,
  });
  assert.deepEqual(renderer.getWindowStateSnapshot(), {
    maximized: false,
    fullscreen: false,
    active: false,
    topEdge: false,
  });
  assert.ok(
    lastTexts().some((t) => t === "maximized=false fullscreen=false active=false"),
    "title bar re-rendered inactive",
  );
});

check("window state: an event without active stays active (older host)", () => {
  Sevyn._handlers.windowState({ state: "normal", fullscreen: false });
  assert.deepEqual(renderer.getWindowStateSnapshot(), {
    maximized: false,
    fullscreen: false,
    active: true,
    topEdge: false,
  });
});

check("window state: a duplicate event does not re-present", () => {
  const presentsBefore = Sevyn._presents.length;
  Sevyn._handlers.windowState({ state: "normal", fullscreen: false });
  assert.equal(
    Sevyn._presents.length,
    presentsBefore,
    "no re-render for an unchanged 4-tuple",
  );
});

check(
  "window state: topEdge event reveals controls, missing topEdge stays hidden",
  () => {
    Sevyn._handlers.windowState({
      state: "normal",
      fullscreen: true,
      active: true,
      topEdge: true,
    });
    assert.deepEqual(renderer.getWindowStateSnapshot(), {
      maximized: false,
      fullscreen: true,
      active: true,
      topEdge: true,
    });
    // No topEdge field (an older host) means not revealed.
    Sevyn._handlers.windowState({
      state: "normal",
      fullscreen: true,
      active: true,
    });
    assert.deepEqual(renderer.getWindowStateSnapshot(), {
      maximized: false,
      fullscreen: true,
      active: true,
      topEdge: false,
    });
    // Restore the windowed, unrevealed snapshot for the sections below.
    Sevyn._handlers.windowState({
      state: "normal",
      fullscreen: false,
      active: true,
    });
    assert.deepEqual(renderer.getWindowStateSnapshot(), {
      maximized: false,
      fullscreen: false,
      active: true,
      topEdge: false,
    });
  },
);

check(
  "window state: an app onWindowState registration does not starve the store",
  () => {
    // Falcon registers its own handler (fullscreen-exit sync)
    // after subscribing. The host holds one slot; the chain must
    // feed the store AND the app handler, or the headerless
    // traffic lights read a frozen snapshot and green can
    // maximize but never restore (Kevon GF65 2027-01-01).
    const appEvents = [];
    Sevyn.onWindowState((ev) => appEvents.push(ev.state));
    Sevyn._handlers.windowState({
      state: "maximized",
      fullscreen: false,
      active: true,
    });
    assert.equal(renderer.getWindowStateSnapshot().maximized, true);
    assert.deepEqual(appEvents, ["maximized"]);
    Sevyn._handlers.windowState({
      state: "normal",
      fullscreen: false,
      active: true,
    });
    assert.equal(renderer.getWindowStateSnapshot().maximized, false);
    assert.deepEqual(appEvents, ["maximized", "normal"]);
  },
);

// Restore the shell tree for a clean end state.
renderer.update(h(App));

// --- ScrollView wheel scrolling (GF65 fix) ---------------------------
// A vertical ScrollView whose content (20 rows x 40px = 800) is taller
// than its 500px viewport. Wheel events arrive as onScroll({x, y, dx,
// dy}) — the same shape the host's dispatchScroll produces from
// Wayland axis events — with the sign convention the host relies on:
// positive dy scrolls DOWN (content moves up, scrollY grows).
const scrollEvents = [];
function ScrollApp() {
  const rows = [];
  for (let i = 0; i < 20; i++) {
    rows.push(
      h(
        "View",
        { key: i, style: { height: 40, backgroundColor: "#ffffff" } },
        h("Text", { style: { fontSize: 14, color: "#111827" } }, "Row " + i),
      ),
    );
  }
  return h(
    "View",
    { style: { width: 800, height: 500, backgroundColor: "#f9fafb" } },
    h(
      "ScrollView",
      { style: { flex: 1 }, onScroll: (e) => scrollEvents.push(e.nativeEvent) },
      ...rows,
    ),
  );
}

function scrollViewInstance() {
  for (const inst of renderer._instancesByYogaId.values()) {
    if (inst.type === "ScrollView") return inst;
  }
  return null;
}

function wheel(dx, dy) {
  Sevyn._handlers.scroll({ x: 400, y: 250, dx, dy });
  // Momentum/refresh physics settle on timers in production;
  // flush the same steps synchronously for deterministic tests.
  renderer._flushScrollPhysics();
}

renderer.update(h(ScrollApp));

check("ScrollView: content taller than viewport, starts at top", () => {
  const sv = scrollViewInstance();
  assert.ok(sv, "ScrollView instance exists");
  assert.equal(sv.scrollY, 0);
  assert.equal(sv.contentHeight, 800, "20 rows x 40px");
});

check("ScrollView: wheel down (positive dy) scrolls down", () => {
  wheel(0, 120);
  assert.equal(scrollViewInstance().scrollY, 120);
});

check("ScrollView: wheel dispatches RN onScroll with metrics", () => {
  const last = scrollEvents[scrollEvents.length - 1];
  assert.ok(last, "onScroll fired");
  assert.equal(last.contentOffset.y, 120);
  assert.equal(last.contentSize.height, 800);
  assert.equal(last.layoutMeasurement.height, 500);
});

check("ScrollView: wheel down clamps at the content edge", () => {
  wheel(0, 10000);
  const sv = scrollViewInstance();
  assert.equal(sv.scrollY, sv.contentHeight - 500, "max scroll");
});

check("ScrollView: wheel up (negative dy) scrolls back, clamps at 0", () => {
  wheel(0, -10000);
  assert.equal(scrollViewInstance().scrollY, 0);
});

check("ScrollView: scrolled content shifts in the presented ops", () => {
  const before = lastPresent().ops.find((o) => o.type === "text" && o.text === "Row 19");
  assert.ok(before, "Row 19 drawn");
  wheel(0, 120);
  const after = lastPresent().ops.find((o) => o.type === "text" && o.text === "Row 19");
  assert.ok(after, "Row 19 drawn after scroll");
  assert.equal(after.y, before.y - 120, "row moved up by the scroll delta");
  assert.equal(scrollViewInstance().scrollY, 120);
});

check("ScrollView: a point outside it does not scroll it", () => {
  // (799, 499) is inside the 800x500 root but the ScrollView spans
  // the whole root here — so scroll a point on the (nonexistent)
  // outside by rendering the shell tree back and scrolling it: the
  // dock is horizontal, so a vertical wheel there scrolls nothing.
  renderer.update(h(App));
  const dock = scrollViewInstance();
  assert.ok(dock, "dock ScrollView exists");
  const beforeY = dock.scrollY;
  wheel(0, 120);
  assert.equal(
    dock.scrollY,
    beforeY,
    "vertical wheel on a horizontal scroller is a no-op",
  );
  renderer.update(h(ScrollApp));
});

// Restore the shell tree for a clean end state.
renderer.update(h(App));

// --- ScrollView paging / snap / indicators / lifecycle -----------------
// Pure snap math first: nearest snap point, RN precedence
// (snapToOffsets > snapToInterval > pagingEnabled), alignment, and
// the free-scroll edges snapToStart/snapToEnd=false leave behind.
const snapOffset = renderer._snapScrollOffset;
check("snap: no snap props clamps only", () => {
  assert.equal(snapOffset(120, { maxOffset: 1000 }), 120);
  assert.equal(snapOffset(1200, { maxOffset: 1000 }), 1000);
  assert.equal(snapOffset(-5, { maxOffset: 1000 }), 0);
  assert.equal(snapOffset(120, { maxOffset: 0 }), 0);
});
check("snap: pagingEnabled stops at viewport multiples", () => {
  const opts = { pagingEnabled: true, viewport: 500, maxOffset: 1500 };
  assert.equal(snapOffset(240, opts), 0, "nearest page below half");
  assert.equal(snapOffset(260, opts), 500, "nearest page past half");
  assert.equal(snapOffset(1400, opts), 1500, "content end is reachable");
  // A gesture smaller than half a page still turns the page.
  assert.equal(
    snapOffset(120, { ...opts, fromOffset: 0, delta: 120 }),
    500,
    "small wheel down advances one page",
  );
  assert.equal(
    snapOffset(880, { ...opts, fromOffset: 1000, delta: -120 }),
    500,
    "small wheel up goes back one page",
  );
});
check("snap: snapToInterval honours snapToAlignment", () => {
  const base = { snapToInterval: 200, viewport: 500, maxOffset: 1500 };
  assert.equal(snapOffset(240, base), 200, "start alignment (default)");
  assert.equal(
    snapOffset(240, { ...base, snapToAlignment: "center" }),
    250,
    "center alignment shifts points by (viewport-interval)/2",
  );
  assert.equal(
    snapOffset(240, { ...base, snapToAlignment: "end" }),
    300,
    "end alignment shifts points by viewport-interval",
  );
  assert.equal(snapOffset(1490, base), 1500, "content end is reachable");
});
check("snap: snapToOffsets wins, edges snap by default", () => {
  const opts = {
    snapToOffsets: [0, 700],
    snapToInterval: 200,
    pagingEnabled: true,
    viewport: 500,
    maxOffset: 1500,
  };
  assert.equal(snapOffset(600, opts), 700, "offsets override interval/paging");
  assert.equal(
    snapOffset(50, { snapToOffsets: [200, 400], maxOffset: 1000 }),
    0,
    "snapToStart defaults true: the start counts as a snap offset",
  );
  assert.equal(
    snapOffset(900, { snapToOffsets: [200, 400], maxOffset: 1000 }),
    1000,
    "snapToEnd defaults true: the end counts as a snap offset",
  );
  assert.equal(
    snapOffset(50, {
      snapToOffsets: [200, 400],
      snapToStart: false,
      maxOffset: 1000,
    }),
    50,
    "snapToStart=false scrolls freely before the first offset",
  );
  assert.equal(
    snapOffset(900, {
      snapToOffsets: [200, 400],
      snapToEnd: false,
      maxOffset: 1000,
    }),
    900,
    "snapToEnd=false scrolls freely after the last offset",
  );
});
check("momentum: decelerationRate shapes projected resting offset", () => {
  const project = renderer._momentumProjectedOffset;
  const normal = project(0, 1, "normal");
  const fast = project(0, 1, "fast");
  const numeric = project(0, 1, 0.995);
  assert.ok(normal > numeric && numeric > fast, "normal glides furthest");
  assert.ok(Math.abs(fast - 99.5) < 1, "fast: v/-ln(0.99) ~= 99.5px");
});
check("refresh: rubber-band resistance past the threshold", () => {
  const shown = renderer._refreshDisplayedPull;
  assert.equal(shown(32), 32, "linear below threshold");
  assert.equal(shown(64), 64);
  assert.ok(shown(128) > 64 && shown(128) < 128, "resisted past threshold");
  assert.ok(shown(10000) <= 110, "capped");
});
check("scroll indicator thumb geometry", () => {
  assert.deepEqual(renderer._scrollIndicatorThumb(500, 2000, 750), {
    length: 125,
    position: 187.5,
  });
  assert.equal(renderer._scrollIndicatorThumb(500, 400, 0), null, "fits");
  assert.equal(
    renderer._scrollIndicatorThumb(100, 100000, 0).length,
    24,
    "minimum thumb length",
  );
});

// Integration: 50 rows x 40px = 2000 of content in a 500 viewport
// (maxOffset 1500). Each scenario remounts via a fresh key.
let pagingProps = {};
const pagingEvents = [];
function recordPaging(name) {
  return (e) => pagingEvents.push(name + ":" + e.nativeEvent.contentOffset.y);
}
function PagingApp() {
  const rows = [];
  for (let i = 0; i < 50; i++) {
    rows.push(h("View", { key: i, style: { height: 40, backgroundColor: "#ffffff" } }));
  }
  return h(
    "View",
    { style: { width: 800, height: 500, backgroundColor: "#f9fafb" } },
    h(
      "ScrollView",
      {
        style: { flex: 1 },
        ...pagingProps,
        onScroll: recordPaging("scroll"),
        onScrollBeginDrag: recordPaging("beginDrag"),
        onScrollEndDrag: recordPaging("endDrag"),
        onMomentumScrollBegin: recordPaging("momentumBegin"),
        onMomentumScrollEnd: recordPaging("momentumEnd"),
      },
      ...rows,
    ),
  );
}
function indicatorThumb() {
  return lastPresent().ops.find((o) => o.type === "rect" && o.color === "#8e8e9388");
}

pagingProps = { key: "paging", pagingEnabled: true };
pagingEvents.length = 0;
renderer.update(h(PagingApp));
check("paging: vertical indicator thumb paints by default", () => {
  const sv = scrollViewInstance();
  assert.equal(sv.contentHeight, 2000);
  assert.equal(sv.scrollY, 0);
  const thumb = indicatorThumb();
  assert.ok(thumb, "thumb painted (showsVerticalScrollIndicator default)");
  assert.equal(thumb.x, 794);
  assert.equal(thumb.y, 0);
  assert.equal(thumb.w, 4);
  assert.equal(thumb.h, 125);
  assert.equal(thumb.nodeId, -1, "thumb is not hit-testable");
});
check("paging: wheel tick turns one page, lifecycle fires in order", () => {
  wheel(0, 120);
  assert.equal(scrollViewInstance().scrollY, 500);
  // Burst scroll at the raw offset, drag ends, momentum glides
  // to the page and ends there.
  assert.equal(pagingEvents[0], "beginDrag:0");
  assert.equal(pagingEvents[1], "scroll:120");
  assert.ok(pagingEvents.includes("endDrag:120"));
  assert.ok(pagingEvents.includes("momentumBegin:120"));
  assert.equal(pagingEvents[pagingEvents.length - 1], "momentumEnd:500");
  assert.ok(
    pagingEvents.indexOf("endDrag:120") < pagingEvents.indexOf("momentumBegin:120"),
    "endDrag before momentumBegin",
  );
  wheel(0, 120);
  assert.equal(scrollViewInstance().scrollY, 1000);
  wheel(0, -120);
  assert.equal(scrollViewInstance().scrollY, 500);
  wheel(0, 10000);
  assert.equal(scrollViewInstance().scrollY, 1500, "clamps at content end");
  assert.equal(indicatorThumb().y, 375, "thumb tracks to the bottom");
});
check("paging: wheel at the edge bounces back to the edge", () => {
  pagingEvents.length = 0;
  wheel(0, 120);
  assert.equal(scrollViewInstance().scrollY, 1500, "bounce returns to edge");
  assert.equal(pagingEvents[pagingEvents.length - 1], "momentumEnd:1500");
});
check("paging: scrollTo is exact, scrollBy snaps, neither drags", () => {
  const sv = scrollViewInstance();
  pagingEvents.length = 0;
  renderer.scrollTo(sv, 0, 123);
  assert.equal(sv.scrollY, 123, "programmatic scrollTo is never snapped");
  assert.deepEqual(pagingEvents, ["scroll:123"]);
  pagingEvents.length = 0;
  renderer.scrollBy(sv, 0, 120);
  assert.equal(sv.scrollY, 500, "scrollBy ends snapped to the next page");
  assert.deepEqual(pagingEvents, ["scroll:500"], "no drag/momentum lifecycle");
});

pagingProps = {
  key: "interval",
  snapToInterval: 200,
  decelerationRate: "fast",
};
renderer.update(h(PagingApp));
check("snapToInterval: wheel stops at interval multiples", () => {
  wheel(0, 120);
  assert.equal(scrollViewInstance().scrollY, 200);
  wheel(0, 30);
  assert.equal(scrollViewInstance().scrollY, 400, "small tick advances");
  wheel(0, -30);
  assert.equal(scrollViewInstance().scrollY, 200, "small tick back");
});

pagingProps = {
  key: "offsets",
  snapToOffsets: [0, 250, 700],
  snapToEnd: false,
};
renderer.update(h(PagingApp));
check("snapToOffsets: stops at offsets, free past the last", () => {
  wheel(0, 120);
  assert.equal(scrollViewInstance().scrollY, 250);
  wheel(0, 10000);
  assert.equal(
    scrollViewInstance().scrollY,
    1500,
    "snapToEnd=false: the end does not snap back to 700",
  );
  wheel(0, -120);
  assert.equal(scrollViewInstance().scrollY, 1380, "still free-scrolling");
});

pagingProps = {
  key: "offsets-free-start",
  snapToOffsets: [250, 700],
  snapToStart: false,
  snapToEnd: false,
};
renderer.update(h(PagingApp));
check("snapToOffsets: snapToStart=false scrolls freely at the start", () => {
  wheel(0, 50);
  assert.equal(scrollViewInstance().scrollY, 50);
  wheel(0, 300);
  assert.equal(scrollViewInstance().scrollY, 250, "snaps once past the zone");
  wheel(0, -100);
  assert.equal(scrollViewInstance().scrollY, 150, "back into the free zone");
});

pagingProps = { key: "no-indicator", showsVerticalScrollIndicator: false };
renderer.update(h(PagingApp));
check("showsVerticalScrollIndicator=false paints no thumb", () => {
  assert.equal(indicatorThumb(), undefined);
});

// Horizontal paging via the RN `horizontal` prop (children in a
// row, 6 pages-worth of 400px panels = 2400 in an 800 viewport).
let horizontalProps = {};
function HorizontalPagingApp() {
  const pages = [];
  for (let i = 0; i < 6; i++) {
    pages.push(
      h("View", {
        key: i,
        style: { width: 400, height: 100, backgroundColor: "#ffffff" },
      }),
    );
  }
  return h(
    "View",
    { style: { width: 800, height: 500, backgroundColor: "#f9fafb" } },
    h(
      "ScrollView",
      { style: { flex: 1 }, horizontal: true, pagingEnabled: true, ...horizontalProps },
      ...pages,
    ),
  );
}
renderer.update(h(HorizontalPagingApp));
check("horizontal paging: wheel turns a page, horizontal thumb paints", () => {
  const sv = scrollViewInstance();
  assert.equal(sv.contentWidth, 2400);
  assert.equal(sv.scrollX, 0);
  let thumb = indicatorThumb();
  assert.ok(thumb, "thumb painted (showsHorizontalScrollIndicator default)");
  assert.equal(thumb.y, 494);
  assert.equal(thumb.h, 4);
  assert.ok(Math.abs(thumb.w - (800 * 800) / 2400) < 0.01, "thumb length");
  assert.equal(thumb.x, 0);
  wheel(120, 0);
  assert.equal(sv.scrollX, 800, "one viewport page");
  thumb = indicatorThumb();
  assert.ok(Math.abs(thumb.x - (800 * 800) / 2400) < 0.01, "thumb tracked");
});
horizontalProps = { key: "h-no-indicator", showsHorizontalScrollIndicator: false };
renderer.update(h(HorizontalPagingApp));
check("showsHorizontalScrollIndicator=false paints no thumb", () => {
  assert.equal(indicatorThumb(), undefined);
});

// contentOffset: starting offset only, clamped to the content.
pagingProps = { key: "offset", contentOffset: { y: 240 } };
renderer.update(h(PagingApp));
check("contentOffset sets the starting offset", () => {
  assert.equal(scrollViewInstance().scrollY, 240);
});
pagingProps = { key: "offset", contentOffset: { y: 0 } };
renderer.update(h(PagingApp));
check("contentOffset changes after mount do not move the scroll", () => {
  assert.equal(scrollViewInstance().scrollY, 240);
});
pagingProps = { key: "offset-clamp", contentOffset: { y: 10000 } };
renderer.update(h(PagingApp));
check("contentOffset past the end clamps to the content", () => {
  assert.equal(scrollViewInstance().scrollY, 1500);
});

// Restore the shell tree for a clean end state.
renderer.update(h(App));

// --- Multiline TextInput scroll (Notes scroll layer 2) -----------------
// Notes is a reconciler app (App.tsx imports sevyn-renderer), so the
// Fabric host multiline fix (#816, fixed-height probe) never ran for
// it: scrollAt only knew ScrollViews and the paint had no vertical
// offset. This is the flex-sized probe #816 missed — the exact Notes
// editor shape: bounded parent, header, flex:1 multiline TextInput
// with padding 16 and NO fixed height, holding a 30-line note.
const NOTE_LINES = Array.from({ length: 30 }, (_, i) => "note line " + (i + 1)).join(
  "\n",
);
const noteScrollEvents = [];
let flexNoteValue = "";
function FlexNoteApp() {
  const [note, setNote] = React.useState(NOTE_LINES);
  flexNoteValue = note;
  return h(
    "View",
    { style: { width: 800, height: 500, backgroundColor: "#111827" } },
    h("View", { style: { height: 72, backgroundColor: "#1f2937" } }),
    h("TextInput", {
      value: note,
      onChangeText: setNote,
      placeholder: "Start writing...",
      multiline: true,
      autoFocus: true,
      onScroll: (e) => noteScrollEvents.push(e.nativeEvent),
      style: {
        flex: 1,
        minHeight: 0,
        padding: 16,
        backgroundColor: "#030712",
        fontSize: 16,
        color: "#ffffff",
      },
    }),
  );
}
function flexNoteInst() {
  return inputInstByPlaceholder("Start writing...");
}
function flexNoteTextOp() {
  return lastPresent().ops.find(
    (o) => o.type === "text" && String(o.text).includes("note"),
  );
}
function noteWheel(dy) {
  Sevyn._handlers.scroll({ x: 50, y: 300, dx: 0, dy });
}

renderer.update(h(FlexNoteApp));

check("Notes flex editor: frame stays bounded, starts at top, thumb shows", () => {
  const inst = flexNoteInst();
  assert.ok(inst, "editor instance exists");
  const l = Sevyn.yogaGetLayout(inst.yogaId);
  assert.equal(l.height, 428, "flex frame is the space under the header");
  assert.ok(
    inst.contentHeight > l.height,
    "content is taller than the frame (there is something to scroll)",
  );
  assert.equal(inst.scrollY, 0, "a long note opens at the top");
  const text = flexNoteTextOp();
  assert.ok(text, "note text painted");
  assert.equal(text.y, 72 + 16, "text starts inside the top padding");
  assert.ok(
    lastPresent().ops.some((o) => o.type === "rect" && o.color === "#8e8e9388"),
    "scrollbar thumb painted",
  );
});

check("Notes flex editor: wheel scrolls the note and fires onScroll", () => {
  const before = flexNoteTextOp().y;
  noteWheel(120);
  noteWheel(120);
  const inst = flexNoteInst();
  assert.equal(inst.scrollY, 240, "two wheel steps moved the offset");
  assert.equal(flexNoteTextOp().y, before - 240, "painted text shifted up");
  const last = noteScrollEvents[noteScrollEvents.length - 1];
  assert.ok(last, "onScroll fired");
  assert.equal(last.contentOffset.y, 240);
  assert.equal(last.layoutMeasurement.height, 428);
  assert.ok(last.contentSize.height > 428, "contentSize taller than frame");
});

check("Notes flex editor: wheel clamps at both edges", () => {
  noteWheel(100000);
  const inst = flexNoteInst();
  const max = inst.contentHeight - 428;
  assert.equal(inst.scrollY, max, "clamped at the content edge");
  noteWheel(-100000);
  assert.equal(inst.scrollY, 0, "clamped back at the top");
});

check("Notes flex editor: typing and Enter reveal the caret", () => {
  // autoFocus put the caret at the end of the note, below the fold;
  // the field opened at the top, so typing must scroll the caret
  // into view instead of editing invisibly.
  const inst = flexNoteInst();
  assert.equal(inst.scrollY, 0);
  key(30); // 'a' at the end of the note
  assert.ok(flexNoteValue.endsWith("a"), "typed at the caret");
  const max = inst.contentHeight - 428;
  assert.ok(inst.scrollY > 0, "typing scrolled toward the caret");
  assert.ok(inst.scrollY <= max, "scroll within bounds");
  let c = caret();
  assert.ok(c, "caret painted");
  assert.ok(c.y >= 72 && c.y < 500, "caret inside the frame, got " + c.y);
  key(28); // Enter inserts a newline at the caret
  assert.ok(flexNoteValue.endsWith("a\n"), "Enter inserted a newline");
  c = caret();
  assert.ok(c && c.y >= 72 && c.y < 500, "caret still visible after Enter");
});

check("Notes flex editor: wheel away from the caret sticks", () => {
  const inst = flexNoteInst();
  noteWheel(-120);
  const after = inst.scrollY;
  renderer._presentRoot();
  assert.equal(inst.scrollY, after, "repaint does not snap back to the caret");
});

check("Notes flex editor: drag-select past the bottom edge autoscrolls", () => {
  const inst = flexNoteInst();
  noteWheel(-100000);
  assert.equal(inst.scrollY, 0);
  const hit = hitRect(428, "#030712");
  pressAt(20, 100, 0x110, hit.nodeId);
  moveTo(20, 520); // below the frame's bottom edge
  moveTo(20, 520);
  assert.ok(inst.scrollY > 0, "drag autoscrolled, scrollY=" + inst.scrollY);
  const sel = selectionOf(inst);
  assert.ok(sel.end > sel.start, "selection extended while autoscrolling");
  releaseAt(20, 520, 0x110);
});

check("multiline fixed-height field still scrolls internally", () => {
  const events = [];
  let fixedNoteValue = NOTE_LINES;
  function FixedNoteApp() {
    return h(
      "View",
      { style: { width: 800, height: 500, backgroundColor: "#111827" } },
      h("TextInput", {
        value: fixedNoteValue,
        onChangeText: (v) => {
          fixedNoteValue = v;
        },
        placeholder: "fixed note",
        multiline: true,
        onScroll: (e) => events.push(e.nativeEvent.contentOffset.y),
        style: {
          width: 300,
          height: 120,
          padding: 12,
          backgroundColor: "#030712",
          fontSize: 16,
          color: "#ffffff",
        },
      }),
    );
  }
  renderer.update(h(FixedNoteApp));
  const inst = inputInstByPlaceholder("fixed note");
  Sevyn._handlers.scroll({ x: 100, y: 60, dx: 0, dy: 120 });
  assert.equal(inst.scrollY, 120, "fixed-height field scrolled");
  assert.deepEqual(events, [120], "onScroll fired with the offset");
  // An external value change (a toolbar edit) keeps the offset,
  // clamped — it must not jump to the top. Apps that swap
  // documents key the field by session to start at the top.
  fixedNoteValue = Array.from({ length: 30 }, (_, i) => "other line " + (i + 1)).join(
    "\n",
  );
  renderer.update(h(FixedNoteApp));
  assert.equal(
    inputInstByPlaceholder("fixed note").scrollY,
    120,
    "external value change keeps the scroll offset",
  );
});

// Restore the shell tree for a clean end state.
renderer.update(h(App));

// --- Context menu (gap unit 9, audit #12; M6: Genesis-drawn) --------
// The shell-drawn ContextMenu popup is deleted (M6): a right-click
// now calls Sevyn.openMenu and Genesis draws the popup, picks, and
// dismisses it. What this file still pins is the event plumbing the
// migration relies on — a right-click dispatches the hit view's
// onContextMenu with the pointer position (never onPress), and a
// view without onContextMenu ignores the gesture. The popup's own
// geometry, highlight, clamp, and keyboard navigation are
// Genesis-side now (M3, proven in Genesis CI), and the open/pick
// dispatch is proven by the shell + app e2e tests (mock openMenu +
// menuPick) and on the GF65.
const ctxEvents = [];
function MenuApp() {
  return h(
    "View",
    { style: { width: 1024, height: 768, backgroundColor: "#0b0b0f" } },
    h(
      "Pressable",
      {
        testID: "menu-target",
        onPress: () => ctxEvents.push("press"),
        onContextMenu: (ev) => {
          ctxEvents.push("context:" + ev.nativeEvent.x + "," + ev.nativeEvent.y);
        },
        style: { width: 200, height: 100, backgroundColor: "#1f2937" },
      },
      h("Text", { style: { fontSize: 14, color: "#fff" } }, "Target"),
    ),
    h(
      "Pressable",
      {
        testID: "plain-target",
        onPress: () => ctxEvents.push("plain-press"),
        style: { width: 200, height: 100, backgroundColor: "#312e81" },
      },
      h("Text", { style: { fontSize: 14, color: "#fff" } }, "Plain"),
    ),
  );
}

function pressButton(x, y, button, nodeId) {
  Sevyn._handlers.pointer({ type: "button", x, y, button, pressed: true, nodeId });
}

renderer.update(h(MenuApp));

check("context menu: right-click fires onContextMenu, not onPress", () => {
  ctxEvents.length = 0;
  const target = lastPresent().ops.find(
    (o) => o.type === "rect" && o.color === "#1f2937" && o.w === 200,
  );
  assert.ok(target, "menu target hit op exists");
  pressButton(1, 1, 0x111, target.nodeId);
  assert.ok(
    ctxEvents.includes("context:1,1"),
    "onContextMenu fired with the pointer position",
  );
  assert.ok(!ctxEvents.includes("press"), "right-click did not fire onPress");
});

check("context menu: left-click still fires onPress", () => {
  ctxEvents.length = 0;
  const target = lastPresent().ops.find(
    (o) => o.type === "rect" && o.color === "#1f2937" && o.w === 200,
  );
  pressButton(1, 1, 1, target.nodeId);
  assert.ok(ctxEvents.includes("press"), "left-click fired onPress");
  assert.ok(
    !ctxEvents.some((e) => e.startsWith("context:")),
    "left-click fired no onContextMenu",
  );
});

check("context menu: right-click on a view without onContextMenu is a no-op", () => {
  ctxEvents.length = 0;
  const plain = lastPresent().ops.find((o) => o.type === "rect" && o.color === "#312e81");
  assert.ok(plain, "plain target hit op exists");
  pressButton(10, 110, 0x111, plain.nodeId);
  assert.ok(!ctxEvents.includes("plain-press"), "no onPress from a right-click");
  assert.ok(
    !ctxEvents.some((e) => e.startsWith("context:")),
    "no onContextMenu without the prop",
  );
});

// --- Text context menu (clipboard fix 4a) ---------------------------
// A right-click on a TextInput with no onContextMenu of its own
// opens the renderer's default Cut/Copy/Paste menu (Sevyn.openMenu
// with inline items); the pick dispatches through the renderer's
// menu-pick chain, which consumes text-menu picks and forwards
// everything else to the app's own onMenuPick handler (the Files /
// Shell shape). The menu runs the same copy/cut/paste helpers as
// Ctrl+C/X/V, so the two paths can never disagree.
let textMenuValue = "";
let termPromptValue = "";
let textMenuInterrupt = 0;
const textMenuEvents = [];
function TextMenuApp() {
  const [value, setValue] = React.useState("hello");
  textMenuValue = value;
  const [prompt, setPrompt] = React.useState("hello");
  termPromptValue = prompt;
  return h(
    "View",
    { style: { width: 1024, height: 768, backgroundColor: "#0b0b0f" } },
    h("TextInput", {
      value,
      onChangeText: setValue,
      placeholder: "type text",
      style: {
        width: 200,
        height: 32,
        backgroundColor: "#1f2937",
        fontSize: 16,
        color: "#ffffff",
      },
    }),
    h("TextInput", {
      value: prompt,
      onChangeText: setPrompt,
      placeholder: "terminal prompt",
      onInterruptRequest: () => {
        textMenuInterrupt++;
      },
      style: {
        width: 200,
        height: 32,
        backgroundColor: "#312e81",
        fontSize: 16,
        color: "#ffffff",
      },
    }),
    h("TextInput", {
      value,
      onChangeText: setValue,
      placeholder: "custom menu",
      onContextMenu: (ev) => {
        textMenuEvents.push("custom:" + ev.nativeEvent.x + "," + ev.nativeEvent.y);
      },
      style: {
        width: 200,
        height: 32,
        backgroundColor: "#111827",
        fontSize: 16,
        color: "#ffffff",
      },
    }),
  );
}

function textMenuHit(color) {
  const hit = lastPresent().ops.find(
    (o) => o.type === "rect" && o.h === 32 && o.color === color,
  );
  assert.ok(hit, "text menu input hit rect exists (" + color + ")");
  return hit;
}
function rightClickInput(color) {
  const hit = textMenuHit(color);
  Sevyn._openMenuCalls.length = 0;
  pressButton(1, 1, 0x111, hit.nodeId);
  return hit;
}
function fireMenuPick(item) {
  Sevyn._handlers.menuPick({ menu: "inline", item });
}
function fireMenuDismiss() {
  Sevyn._handlers.menuDismiss({ menu: "inline" });
}

renderer.update(h(TextMenuApp));

check("text menu: right-click on a TextInput opens Cut/Copy/Paste", () => {
  Sevyn.clipboardWrite("");
  rightClickInput("#1f2937");
  assert.equal(Sevyn._openMenuCalls.length, 1, "one menu opened");
  const call = Sevyn._openMenuCalls[0];
  assert.equal(call.x, 1, "menu anchored at the pointer x");
  assert.equal(call.y, 1, "menu anchored at the pointer y");
  const items = call.items;
  assert.deepEqual(
    items.map((i) => i.id),
    ["cut", "copy", "", "paste"],
    "Cut, Copy, separator, Paste",
  );
  assert.equal(items[0].disabled, false, "Cut enabled: the value is non-empty");
  assert.equal(items[1].disabled, false, "Copy enabled: the value is non-empty");
  assert.equal(items[2].separator, true, "separator between Copy and Paste");
  assert.equal(items[3].disabled, true, "Paste disabled: the clipboard is empty");
  // Settle the menu: a later check's "no text menu pending" pick
  // must forward to the app, not be consumed by this menu.
  fireMenuDismiss();
});

check("text menu: picks are chained — the app handler still gets non-text picks", () => {
  const appPicks = [];
  const appDismisses = [];
  Sevyn.onMenuPick((ev) => appPicks.push(ev));
  Sevyn.onMenuDismiss((ev) => appDismisses.push(ev));
  // No text menu pending: an inline pick for another menu forwards.
  fireMenuPick("files-copy");
  assert.deepEqual(
    appPicks.map((e) => e.item),
    ["files-copy"],
    "inline pick with no text menu pending forwarded to the app",
  );
  // A system-menu pick forwards too.
  Sevyn._handlers.menuPick({ menu: "system", item: "about" });
  assert.deepEqual(
    appPicks.map((e) => e.item),
    ["files-copy", "about"],
    "system pick forwarded to the app",
  );
  // A text-menu pick is consumed by the renderer, not the app.
  Sevyn.clipboardWrite("");
  rightClickInput("#1f2937");
  fireMenuPick("copy");
  assert.equal(Sevyn.clipboardRead(), "hello", "menu Copy copied the value");
  assert.deepEqual(
    appPicks.map((e) => e.item),
    ["files-copy", "about"],
    "text-menu pick not forwarded to the app",
  );
  // A dismiss after the pick still reaches the app handler.
  fireMenuDismiss();
  assert.equal(appDismisses.length, 1, "dismiss forwarded to the app");
});

check("text menu: Copy copies, Paste pastes at the caret, Cut cuts", () => {
  assert.equal(textMenuValue, "hello");
  Sevyn.clipboardWrite("");
  rightClickInput("#1f2937");
  assert.equal(
    Sevyn._openMenuCalls[0].items[3].disabled,
    true,
    "Paste disabled again with an empty clipboard",
  );
  fireMenuPick("copy");
  assert.equal(Sevyn.clipboardRead(), "hello", "menu Copy wrote the whole value");
  assert.equal(textMenuValue, "hello", "menu Copy did not change the value");
  // The clipboard now holds text, so Paste enables on the next open.
  rightClickInput("#1f2937");
  assert.equal(
    Sevyn._openMenuCalls[0].items[3].disabled,
    false,
    "Paste enabled once the clipboard holds text",
  );
  fireMenuPick("paste");
  assert.equal(textMenuValue, "hellohello", "menu Paste appended at the caret");
  rightClickInput("#1f2937");
  fireMenuPick("cut");
  assert.equal(Sevyn.clipboardRead(), "hellohello", "menu Cut copied before deleting");
  assert.equal(textMenuValue, "", "menu Cut cleared the value");
});

check("text menu: empty value disables Cut/Copy, Paste restores", () => {
  assert.equal(textMenuValue, "");
  rightClickInput("#1f2937");
  const items = Sevyn._openMenuCalls[0].items;
  assert.equal(items[0].disabled, true, "Cut disabled: nothing to cut");
  assert.equal(items[1].disabled, true, "Copy disabled: nothing to copy");
  assert.equal(items[3].disabled, false, "Paste enabled: the clipboard holds text");
  fireMenuPick("paste");
  assert.equal(textMenuValue, "hellohello", "menu Paste restored the cut text");
});

check("text menu: a TextInput with onContextMenu keeps its own menu", () => {
  textMenuEvents.length = 0;
  rightClickInput("#111827");
  assert.ok(textMenuEvents.includes("custom:1,1"), "the app's onContextMenu fired");
  assert.equal(
    Sevyn._openMenuCalls.length,
    0,
    "no default menu opened for the app-owned input",
  );
});

check("text menu: Terminal input — menu Copy copies without interrupting", () => {
  assert.equal(termPromptValue, "hello");
  assert.equal(textMenuInterrupt, 0);
  Sevyn.clipboardWrite("");
  rightClickInput("#312e81");
  fireMenuPick("copy");
  assert.equal(Sevyn.clipboardRead(), "hello", "menu Copy copied the prompt");
  assert.equal(termPromptValue, "hello", "menu Copy did not change the prompt");
  assert.equal(textMenuInterrupt, 0, "menu Copy did not fire the interrupt");
});

check("text menu: dismiss clears the pending menu, a later pick forwards", () => {
  const before = Sevyn.clipboardRead();
  rightClickInput("#1f2937");
  fireMenuDismiss();
  fireMenuPick("copy");
  assert.equal(
    Sevyn.clipboardRead(),
    before,
    "pick after dismiss did not run the dead menu's Copy",
  );
});

// Restore the shell tree for a clean end state.
renderer.update(h(App));

// --- Press modifiers (gap unit 13, audit #22) --------------------------
// onPress receives the modifiers held at the moment of the press, so
// a Ctrl/Cmd-click and a Shift-click are distinguishable from a plain
// click; keyboard activation (Tab+Enter) passes the activating key's
// modifiers the same way. A ScrollView with onPress is hit-testable
// through its background rect (the Files list clears the selection
// on an empty-space click), and a child row still wins the hit-test
// where it overlaps the surface.
const pressModsEvents = [];
function PressModsApp() {
  return h(
    "View",
    { style: { width: 1024, height: 768, backgroundColor: "#0b0b0f" } },
    h(
      "ScrollView",
      {
        onPress: (ev) => pressModsEvents.push(["list", ev.nativeEvent]),
        style: { width: 400, height: 200, backgroundColor: "#f9fafb" },
      },
      h(
        "Pressable",
        {
          onPress: (ev) => pressModsEvents.push(["row-a", ev.nativeEvent]),
          style: { width: 400, height: 36, backgroundColor: "#111111" },
        },
        h("Text", { style: { fontSize: 14, color: "#fff" } }, "a"),
      ),
      h(
        "Pressable",
        {
          onPress: (ev) => pressModsEvents.push(["row-b", ev.nativeEvent]),
          style: { width: 400, height: 36, backgroundColor: "#222222" },
        },
        h("Text", { style: { fontSize: 14, color: "#fff" } }, "b"),
      ),
    ),
  );
}
function pressModsRect(color) {
  const rect = lastPresent().ops.find(
    (o) => o.type === "rect" && o.color === color && o.nodeId >= 0,
  );
  assert.ok(rect, "hit rect for " + color + " exists");
  return rect;
}
function pressWithMods(rect, mods) {
  Sevyn._handlers.pointer({
    type: "button",
    x: rect.x + 2,
    y: rect.y + 2,
    button: 1,
    pressed: true,
    nodeId: rect.nodeId,
    ...mods,
  });
}

renderer.update(h(PressModsApp));

check("press: pointer modifiers reach onPress as nativeEvent flags", () => {
  pressModsEvents.length = 0;
  const rowA = pressModsRect("#111111");
  pressWithMods(rowA, {});
  assert.deepEqual(pressModsEvents, [
    [
      "row-a",
      {
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        // A pointer press carries its position (gap unit 14): the
        // press was driven at the rect's corner + 2. Wave A adds
        // the RN target/location/page fields.
        x: rowA.x + 2,
        y: rowA.y + 2,
        target: rowA.nodeId,
        locationX: 2,
        locationY: 2,
        pageX: rowA.x + 2,
        pageY: rowA.y + 2,
      },
    ],
  ]);
  pressModsEvents.length = 0;
  pressWithMods(pressModsRect("#111111"), { shift: true });
  assert.deepEqual(pressModsEvents[0][1].shiftKey, true);
  assert.deepEqual(pressModsEvents[0][1].ctrlKey, false);
  pressModsEvents.length = 0;
  const rowB = pressModsRect("#222222");
  pressWithMods(rowB, { ctrl: true });
  assert.deepEqual(pressModsEvents[0], [
    "row-b",
    {
      shiftKey: false,
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      x: rowB.x + 2,
      y: rowB.y + 2,
      target: rowB.nodeId,
      locationX: 2,
      locationY: 2,
      pageX: rowB.x + 2,
      pageY: rowB.y + 2,
    },
  ]);
  pressModsEvents.length = 0;
  pressWithMods(pressModsRect("#222222"), { meta: true });
  assert.deepEqual(pressModsEvents[0][1].metaKey, true);
  pressModsEvents.length = 0;
  pressWithMods(pressModsRect("#222222"), { super: true, alt: true });
  assert.deepEqual(pressModsEvents[0][1].metaKey, true);
  assert.deepEqual(pressModsEvents[0][1].altKey, true);
});

check("press: keyboard activation carries the activating key's modifiers", () => {
  pressModsEvents.length = 0;
  Sevyn._handlers.key({ key: 15, pressed: true }); // Tab -> row-a
  Sevyn._handlers.key({ key: 28, pressed: true, ctrl: true }); // Ctrl+Enter
  assert.equal(pressModsEvents.length, 1);
  assert.equal(pressModsEvents[0][0], "row-a");
  assert.equal(pressModsEvents[0][1].ctrlKey, true);
  assert.equal(pressModsEvents[0][1].shiftKey, false);
  assert.equal(typeof pressModsEvents[0][1].target, "number");
  pressModsEvents.length = 0;
  Sevyn._handlers.key({ key: 28, pressed: true, shift: true }); // Shift+Enter
  assert.deepEqual(pressModsEvents[0][1].shiftKey, true);
});

check(
  "press: onPress receives the pointer position, keyboard activation has none",
  () => {
    // A pointer press carries where it started (gap unit 14: the
    // marquee starts from an onPress); keyboard activation has no
    // position at all, so the keys are absent, not zero.
    pressModsEvents.length = 0;
    const rowA = pressModsRect("#111111");
    Sevyn._handlers.pointer({
      type: "button",
      x: rowA.x + 5,
      y: rowA.y + 7,
      button: 1,
      pressed: true,
      nodeId: rowA.nodeId,
    });
    assert.deepEqual(pressModsEvents[0][1].x, rowA.x + 5);
    assert.deepEqual(pressModsEvents[0][1].y, rowA.y + 7);
    pressModsEvents.length = 0;
    Sevyn._handlers.key({ key: 15, pressed: true }); // Tab
    Sevyn._handlers.key({ key: 28, pressed: true }); // Enter
    assert.deepEqual("x" in pressModsEvents[0][1], false);
    assert.deepEqual("y" in pressModsEvents[0][1], false);
  },
);

check("pointer-up: subscribers fire on release and on leave", () => {
  // Gap unit 14: a drag started from an onPress ends on release —
  // or on the pointer leaving the surface — and the app must commit
  // then. The renderer fires the up listeners on both, and
  // re-presents only when a listener reports a change.
  const seen = [];
  const unsub = renderer.subscribePointerUp((ev) => {
    seen.push([ev.x, ev.y]);
    return true;
  });
  const surface = pressModsRect("#f9fafb");
  Sevyn._handlers.pointer({
    type: "button",
    x: surface.x + 2,
    y: surface.y + 150,
    button: 1,
    pressed: true,
    nodeId: surface.nodeId,
  });
  assert.deepEqual(seen, [], "no up event on press");
  const presentsBefore = Sevyn._presents.length;
  Sevyn._handlers.pointer({
    type: "button",
    x: surface.x + 2,
    y: surface.y + 150,
    button: 1,
    pressed: false,
    nodeId: surface.nodeId,
  });
  assert.deepEqual(seen, [[surface.x + 2, surface.y + 150]]);
  assert.ok(Sevyn._presents.length > presentsBefore, "a changed up listener re-presents");
  Sevyn._handlers.pointer({ type: "leave", x: -100, y: -100 });
  assert.deepEqual(seen, [
    [surface.x + 2, surface.y + 150],
    [-100, -100],
  ]);
  unsub();
  Sevyn._handlers.pointer({
    type: "button",
    x: 30,
    y: 40,
    button: 1,
    pressed: false,
    nodeId: surface.nodeId,
  });
  assert.deepEqual(seen.length, 2, "unsubscribed listener stops firing");
});
// Drag-and-drop plumbing (gap unit 15, audit #18): the renderer
// subscribes a drag-drop handler through Sevyn.onDragDrop, the
// handler receives the events and returns whether it consumed
// them (the host uses that for the protocol replies), and a
// consuming listener re-presents. startFileDrag reaches the host
// mock and reports its calls.
check("drag-drop: subscribeDragDrop receives events, consumed re-presents", () => {
  const seen = [];
  const presentsBefore = Sevyn._presents.length;
  const unsub = renderer.subscribeDragDrop((ev) => {
    seen.push(ev);
    return ev.type === "enter";
  });
  const consumed = Sevyn._handlers.dragDrop({
    type: "enter",
    x: 10,
    y: 20,
    mimes: ["text/uri-list"],
  });
  assert.equal(consumed, true, "enter consumed");
  assert.equal(seen.length, 1, "listener saw the enter");
  assert.equal(seen[0].type, "enter", "enter type");
  assert.deepEqual(seen[0].mimes, ["text/uri-list"], "enter mimes");
  assert.ok(Sevyn._presents.length > presentsBefore, "consuming listener re-presented");
  const beforeDrop = Sevyn._presents.length;
  const dropConsumed = Sevyn._handlers.dragDrop({
    type: "drop",
    x: 10,
    y: 20,
    paths: ["/data/a.txt"],
  });
  assert.equal(dropConsumed, false, "drop not consumed by the enter-only listener");
  assert.equal(seen.length, 2, "listener saw the drop");
  assert.deepEqual(seen[1].paths, ["/data/a.txt"], "drop paths");
  assert.equal(
    Sevyn._presents.length,
    beforeDrop,
    "non-consuming listener did not re-present",
  );
  unsub();
  Sevyn._handlers.dragDrop({ type: "leave", x: 0, y: 0 });
  assert.equal(seen.length, 2, "unsubscribed listener saw nothing more");
});

check("drag-drop: startFileDrag reaches the host and records its calls", () => {
  assert.deepEqual(Sevyn._startFileDragCalls, [], "no calls yet");
  assert.equal(
    renderer.startFileDrag(["/data/a.txt", "/data/b.txt"]),
    true,
    "host starts the drag",
  );
  assert.deepEqual(Sevyn._startFileDragCalls, [["/data/a.txt", "/data/b.txt"]]);
});

// --- Text drag into inputs (gap unit 16, audit #19) -------------------
// The command input holds whatever the earlier sections left; every
// check below re-establishes its own state (focus, Ctrl+A, type the
// word) so it does not depend on the section before it. The mock
// measures 0.55 * size per char, so at fontSize 16 a char boundary
// sits at hit.x + i * 8.8.
let secureValue = "";
function textDragSetup() {
  renderer.update(h(InputApp));
  Sevyn._startTextDragCalls.length = 0;
  const hit = hitRect(32, "#1f2937");
  const midY = hit.y + 16;
  // Focus the command input (a click — the press is outside any
  // selection, so it places the caret, not a drag).
  pressAt(hit.x + 1, midY, 1, hit.nodeId);
  releaseAt(hit.x + 1, midY, 1);
  keyCtrl(30); // Ctrl+A — select all
  // Type "hello world" over the selection (typing replaces it).
  for (const code of [35, 18, 38, 38, 24, 57, 17, 24, 19, 38, 32]) key(code);
  assert.equal(inputValue, "hello world", "setup word typed");
  key(105, true);
  key(105, true);
  key(105, true);
  key(105, true);
  key(105, true); // Shift+Left x5 — select "world" [6,11]
  assert.deepEqual(commandSelection(), { start: 6, end: 11, caret: 6 });
  return { hit, midY };
}
function noteHit() {
  return hitRect(64, "#312e81");
}
function dropCaret() {
  // The drop caret is the only 2-wide VIOLET rect (the text caret
  // is white, the focus ring gold).
  return lastPresent().ops.find(
    (o) => o.type === "rect" && o.w === 2 && o.color === "#5B5BD6",
  );
}
function clearNote() {
  const note = noteHit();
  const cy = note.y + Math.round(note.h / 2);
  pressAt(note.x + 2, cy, 1, note.nodeId);
  releaseAt(note.x + 2, cy, 1);
  keyCtrl(30); // Ctrl+A — select all in the note
  key(14); // Backspace — clear it
  assert.equal(noteValue, "", "note cleared");
}

check("text drag: startTextDrag reaches the host and records its calls", () => {
  assert.deepEqual(Sevyn._startTextDragCalls, [], "no calls yet");
  assert.equal(renderer.startTextDrag("hello"), true, "host starts the drag");
  assert.deepEqual(Sevyn._startTextDragCalls, ["hello"]);
});

check("text drag: press inside a selection arms, click without motion keeps it", () => {
  const { hit, midY } = textDragSetup();
  const charX = (i) => hit.x + i * 8.8;
  pressAt(charX(8), midY, 1, hit.nodeId);
  releaseAt(charX(8), midY, 1);
  assert.deepEqual(
    commandSelection(),
    { start: 6, end: 11, caret: 6 },
    "click kept the selection instead of collapsing it",
  );
  assert.equal(inputValue, "hello world", "click changed nothing");
  assert.deepEqual(Sevyn._startTextDragCalls, [], "no handoff on a click");
});

check("text drag: drag within the window moves the word to the other input", () => {
  const { hit, midY } = textDragSetup();
  const charX = (i) => hit.x + i * 8.8;
  clearNote();
  const note = noteHit();
  const noteCX = note.x + Math.round(note.w / 2);
  const noteCY = note.y + Math.round(note.h / 2);
  pressAt(charX(8), midY, 1, hit.nodeId);
  moveTo(charX(8) + 20, midY); // past the 4px threshold — dragging
  moveTo(noteCX, noteCY); // hover the note input — drop caret tracks
  assert.ok(dropCaret(), "drop caret paints over the target input");
  releaseAt(noteCX, noteCY);
  assert.equal(inputValue, "hello ", "source lost the word");
  assert.equal(noteValue, "world", "target gained the word");
  assert.deepEqual(
    commandSelection(),
    { start: 6, end: 6, caret: 6 },
    "source caret at the deletion point",
  );
  assert.deepEqual(Sevyn._startTextDragCalls, [], "local drag never handed off");
  assert.ok(
    Sevyn._logs.some((l) => l.includes("TEXT drop inserted 5 chars")),
    "drop logged with the length, not the text",
  );
});

check("text drag: drag past the surface edge hands off to the compositor", () => {
  const { hit, midY } = textDragSetup();
  const charX = (i) => hit.x + i * 8.8;
  pressAt(charX(8), midY, 1, hit.nodeId);
  moveTo(charX(8) + 20, midY);
  moveTo(-10, midY); // past the surface edge — hand off
  assert.deepEqual(Sevyn._startTextDragCalls, ["world"], "handed the selected text off");
  releaseAt(-10, midY); // handed off: no local commit
  assert.equal(inputValue, "hello world", "handed-off drag changed nothing locally");
  // dragend MOVE: the source deletes its selection.
  Sevyn._handlers.dragDrop({
    type: "dragend",
    x: 0,
    y: 0,
    dropped: true,
    action: "move",
  });
  assert.equal(inputValue, "hello ", "MOVE dragend cleared the source selection");
  assert.ok(
    Sevyn._logs.some((l) => l.includes("TEXT drag source cleared 5 chars")),
    "source clear logged",
  );
});

check("text drag: dragend COPY leaves the source text in place", () => {
  const { hit, midY } = textDragSetup();
  const charX = (i) => hit.x + i * 8.8;
  pressAt(charX(8), midY, 1, hit.nodeId);
  moveTo(charX(8) + 20, midY);
  moveTo(-10, midY);
  assert.deepEqual(Sevyn._startTextDragCalls, ["world"]);
  releaseAt(-10, midY);
  Sevyn._handlers.dragDrop({
    type: "dragend",
    x: 0,
    y: 0,
    dropped: true,
    action: "copy",
  });
  assert.equal(inputValue, "hello world", "COPY dragend kept the source text");
});

check("text drag: incoming text drop inserts at the caret, file offers ignored", () => {
  renderer.update(h(InputApp));
  Sevyn._startTextDragCalls.length = 0;
  clearNote();
  const note = noteHit();
  const noteCX = note.x + Math.round(note.w / 2);
  const noteCY = note.y + Math.round(note.h / 2);
  // A file offer: the text handler ignores it (no drop caret, not consumed).
  const fileConsumed = Sevyn._handlers.dragDrop({
    type: "enter",
    x: noteCX,
    y: noteCY,
    mimes: ["text/uri-list"],
  });
  assert.equal(fileConsumed, false, "file offer not consumed by the text handler");
  assert.equal(dropCaret(), undefined, "no drop caret for a file offer");
  // A text offer: accepted, caret tracks, drop inserts.
  const textConsumed = Sevyn._handlers.dragDrop({
    type: "enter",
    x: noteCX,
    y: noteCY,
    mimes: ["text/plain"],
  });
  assert.equal(textConsumed, true, "text offer accepted over an input");
  Sevyn._handlers.dragDrop({ type: "motion", x: noteCX, y: noteCY });
  assert.ok(dropCaret(), "drop caret paints on motion over the target");
  const dropConsumed = Sevyn._handlers.dragDrop({
    type: "drop",
    x: noteCX,
    y: noteCY,
    text: "hi",
  });
  assert.equal(dropConsumed, true, "drop consumed");
  assert.equal(noteValue, "hi", "dropped text inserted");
  assert.ok(
    Sevyn._logs.some((l) => l.includes("TEXT drop inserted 2 chars")),
    "incoming drop logged",
  );
});

check("text drag: dropped newlines are stripped in a single-line input", () => {
  const { hit, midY } = textDragSetup();
  key(107); // End — collapse the selection to the end (caret 11)
  assert.deepEqual(commandSelection(), { start: 11, end: 11, caret: 11 });
  // The test input is content-width, so its box moved when the word
  // was typed: re-find it fresh, and drop 2px inside its right edge
  // (past the 11-char text, so the drop lands at the end).
  const fresh = hitRect(32, "#1f2937");
  const dropX = fresh.x + fresh.w - 2;
  Sevyn._handlers.dragDrop({
    type: "enter",
    x: dropX,
    y: midY,
    mimes: ["text/plain"],
  });
  const consumed = Sevyn._handlers.dragDrop({
    type: "drop",
    x: dropX,
    y: midY,
    text: "ab\ncd",
  });
  assert.equal(consumed, true, "drop consumed");
  assert.equal(inputValue, "hello worldabcd", "newlines stripped on single-line drop");
});

check("text drag: a secure input never arms a drag", () => {
  // A password field: press inside a selection drag-selects instead
  // of arming (its contents are not shown, let alone dragged).
  function SecureApp() {
    const [value, setValue] = React.useState("secret");
    secureValue = value;
    return h(
      "View",
      { style: { width: 800, height: 500, backgroundColor: "#111827" } },
      h("TextInput", {
        value,
        onChangeText: setValue,
        secureTextEntry: true,
        placeholder: "password",
        autoFocus: true,
        style: {
          height: 32,
          backgroundColor: "#1f2937",
          fontSize: 16,
          color: "#ffffff",
        },
      }),
    );
  }
  renderer.update(h(SecureApp));
  Sevyn._startTextDragCalls.length = 0;
  const hit = hitRect(32, "#1f2937");
  const midY = hit.y + 16;
  const charX = (i) => hit.x + i * 8.8;
  pressAt(charX(1), midY, 1, hit.nodeId);
  releaseAt(charX(1), midY, 1);
  keyCtrl(30); // Ctrl+A — select all (masked, still [0,6])
  pressAt(charX(3), midY, 1, hit.nodeId);
  moveTo(charX(5), midY); // past the threshold — a drag-select, not a text drag
  releaseAt(charX(5), midY, 1);
  const inst = inputInstByPlaceholder("password");
  assert.deepEqual(
    selectionOf(inst),
    { start: 3, end: 5, caret: 5 },
    "secure press drag-selected instead of arming",
  );
  assert.equal(secureValue, "secret", "secure value unchanged");
  assert.deepEqual(Sevyn._startTextDragCalls, [], "secure input never handed off");
  // Restore the press-mods tree: the ScrollView check below reads
  // its rects from the current presents.
  renderer.update(h(PressModsApp));
});

// Pointer-up `left` (gap unit 15): a leave is not a release — the
// listener can tell them apart, so a file drag hands off to the
// compositor instead of committing a drop at the last position.
check("pointer-up: leave carries left=true, release carries left=false", () => {
  const seen = [];
  const unsub = renderer.subscribePointerUp((ev) => {
    seen.push(ev);
    return false;
  });
  Sevyn._handlers.pointer({ type: "leave", x: 100, y: 200 });
  Sevyn._handlers.pointer({ type: "button", x: 100, y: 200, button: 1, pressed: false });
  unsub();
  assert.deepEqual(seen, [
    { x: 100, y: 200, left: true },
    { x: 100, y: 200, left: false },
  ]);
});

check("press: ScrollView with onPress is hit-testable, rows win the overlap", () => {
  const surface = pressModsRect("#f9fafb");
  assert.ok(surface.h >= 100, "list surface is tall, h=" + surface.h);
  pressModsEvents.length = 0;
  // Below the two 36px rows, inside the 200px surface: empty space.
  Sevyn._handlers.pointer({
    type: "button",
    x: surface.x + 2,
    y: surface.y + 150,
    button: 1,
    pressed: true,
    nodeId: surface.nodeId,
  });
  assert.deepEqual(
    pressModsEvents.map(([who]) => who),
    ["list"],
    "empty-space press hit the list, not a row",
  );
  pressModsEvents.length = 0;
  pressWithMods(pressModsRect("#111111"), {});
  assert.deepEqual(
    pressModsEvents.map(([who]) => who),
    ["row-a"],
    "row press did not leak to the list",
  );
});

renderer.update(h(App));

// --- View hit rect for onContextMenu (gap unit 11, audit #14) --------
// A plain View has the same no-hit-rect shape as a ScrollView: only
// Pressable / onPress views emit one. A View that declares
// onContextMenu must emit a hit rect — transparent when it has no
// background, carrying its yogaId on the background rect when it has
// one — so a right-click on empty desktop space reaches it; a View
// without onContextMenu must still emit none.
const viewMenuEvents = [];
function ViewMenuApp() {
  return h(
    "View",
    { style: { width: 1024, height: 768, backgroundColor: "#0b0b0f" } },
    h("View", {
      testID: "bare-view",
      onContextMenu: (ev) => {
        viewMenuEvents.push("context:" + ev.nativeEvent.x + "," + ev.nativeEvent.y);
      },
      style: { width: 200, height: 100 },
    }),
    h("View", {
      testID: "plain-view",
      style: { width: 200, height: 100 },
    }),
    h("View", {
      testID: "painted-view",
      onContextMenu: (ev) => {
        viewMenuEvents.push("painted:" + ev.nativeEvent.x + "," + ev.nativeEvent.y);
      },
      style: { width: 200, height: 100, backgroundColor: "#312e81" },
    }),
  );
}

renderer.update(h(ViewMenuApp));

check("context menu: a plain View with onContextMenu emits a hit rect", () => {
  const ops = lastPresent().ops;
  // No background, so the rect is transparent — but it carries a
  // nodeId, which is what makes the right-click dispatch.
  const bare = ops.find(
    (o) =>
      o.type === "rect" &&
      o.color === "#00000000" &&
      o.w === 200 &&
      o.h === 100 &&
      o.y === 0 &&
      o.nodeId != null &&
      o.nodeId >= 0,
  );
  assert.ok(bare, "bare View hit rect exists");
  // The sibling View without onContextMenu emits nothing: no hit op
  // covers its centre (10, 150).
  const plainHit = ops.find(
    (o) =>
      o.type === "rect" &&
      o.nodeId != null &&
      o.nodeId >= 0 &&
      10 >= o.x &&
      10 < o.x + o.w &&
      150 >= o.y &&
      150 < o.y + o.h,
  );
  assert.equal(plainHit, undefined, "plain View emits no hit rect");
  // The root background rect still carries nodeId -1: no
  // onContextMenu, no change.
  const root = ops.find((o) => o.type === "rect" && o.color === "#0b0b0f");
  assert.ok(root, "root rect exists");
  assert.equal(root.nodeId, -1, "root View without onContextMenu stays unhittable");
  // Right-clicking the bare View fires onContextMenu, not onPress.
  viewMenuEvents.length = 0;
  pressButton(10, 10, 0x111, bare.nodeId);
  assert.ok(
    viewMenuEvents.includes("context:10,10"),
    "bare View onContextMenu fired with the pointer position",
  );
  // And a View with a background carries its yogaId on that rect.
  const painted = ops.find(
    (o) =>
      o.type === "rect" &&
      o.color === "#312e81" &&
      o.w === 200 &&
      o.h === 100 &&
      o.nodeId != null &&
      o.nodeId >= 0,
  );
  assert.ok(painted, "painted View hit rect exists");
  pressButton(10, 210, 0x111, painted.nodeId);
  assert.ok(
    viewMenuEvents.includes("painted:10,210"),
    "painted View onContextMenu fired with the pointer position",
  );
});

// Restore the shell tree for a clean end state.
// --- AI sidebar text wrap (2026-11-28) -------------------------------
// Kevon's GF65 photo: the sent text spilled outside the chat pill and
// the input text spilled outside the well. Root cause was the
// renderer, not the sidebar: installTextMeasure passed maxW = 0 for
// an exactly-constrained width, so a stretched Text reported
// single-line height while the painter wrapped it into several lines.
// The mock never passes at-most (2) and never stretches measure
// children, so the installed measure function is tested directly.
check("Text measure: exact width wraps the height, at-most wraps the width", () => {
  function MeasureApp() {
    return h(
      "View",
      { style: { width: 400, height: 100 } },
      h(
        "Text",
        { style: { fontSize: 14 } },
        "do you know the name of this operating system?",
      ),
    );
  }
  renderer.update(h(MeasureApp));
  const inst = [...renderer._instancesByYogaId.values()].find((i) => i.type === "Text");
  assert.ok(inst, "text instance exists");
  const measure = Sevyn._nodes.get(inst.yogaId).measure;
  assert.equal(typeof measure, "function", "measure function installed");
  // Exactly 256 wide: the height must be the wrapped height (2 lines
  // at 17.22px — 14px x the 1.23 body ratio), not the single-line
  // height — the old code returned 17.5 here while the painter drew
  // 35px, spilling below the pill.
  const exact = measure(256, 1, 0, 0);
  assert.equal(exact.width, 256, "exact width wins");
  assert.equal(exact.height, 34.44, "exact width wraps to two lines");
  // At-most 256 wide: the width must be the longest wrapped line
  // (211.4px), not the unwrapped single-line width (347.3px).
  const atMost = measure(256, 2, 0, 0);
  assert.ok(
    atMost.width <= 256 && atMost.width > 200,
    "at-most width is the wrapped width, got " + atMost.width,
  );
  assert.equal(atMost.height, 34.44, "at-most height is the wrapped height");
  // Undefined: the full single-line size, as before.
  const undef = measure(0, 0, 0, 0);
  assert.ok(
    Math.abs(undef.width - 347.3) < 0.01,
    "undefined width is the full line, got " + undef.width,
  );
  assert.equal(undef.height, 17.22, "undefined height is one line");
  renderer.update(h(App));
});

check("Text measure: multi-paragraph prose measures its painted height", () => {
  // The AI rows (sidebar + full-screen): the prose carries \n
  // paragraph breaks. The old code measured one line (17.5px) while
  // the painter drew every paragraph, so rows printed on top of each
  // other. The height must equal the painted lines at the exact width
  // (4 lines at 14px x the 1.23 body ratio = 68.88px).
  const prose =
    "I can build that here — creating an app would need file writes.\nCommon permissions are cli.exec, camera, and status.read.";
  function ProseApp() {
    return h(
      "View",
      { style: { width: 400, height: 200 } },
      h("Text", { style: { width: 256, fontSize: 14 } }, prose),
    );
  }
  renderer.update(h(ProseApp));
  const ops = lastPresent().ops;
  const textOp = ops.find(
    (o) => o.type === "text" && o.text.includes("Common permissions"),
  );
  assert.ok(textOp, "prose presented");
  assert.equal(textOp.text.split("\n").length, 4, "prose paints four lines");
  const inst = [...renderer._instancesByYogaId.values()].find((i) => i.type === "Text");
  const layout = Sevyn.yogaGetLayout(inst.yogaId);
  assert.equal(layout.width, 256, "text node is the exact width");
  assert.equal(layout.height, 68.88, "text node is four lines tall");
  renderer.update(h(App));
});

// --- System typography (macOS-look program, 2026-12-02) ---------------
// The system type scale is Apple's macOS table (HIG Typography):
// body 13pt, minimum 10pt, leading 16/13, SF tracking per size.
// These checks pin the renderer's side of it: the default size,
// the explicit lineHeight, the tracking curve, and the mono face.
check("Typography: unstyled text uses the macOS body size (13pt)", () => {
  function TypeApp() {
    return h(
      "View",
      { style: { width: 400, height: 100 } },
      h("Text", null, "0123456789"),
    );
  }
  renderer.update(h(TypeApp));
  const inst = [...renderer._instancesByYogaId.values()].find((i) => i.type === "Text");
  const measure = Sevyn._nodes.get(inst.yogaId).measure;
  // 10 chars at 13pt: 0.55 * 13 - 0.08 (SF tracking at 13pt) per char.
  const m = measure(0, 0, 0, 0);
  assert.ok(Math.abs(m.width - 70.7) < 0.01, "body width at 13pt, got " + m.width);
  assert.ok(
    Math.abs(m.height - 13 * 1.23) < 0.01,
    "body height is the 16/13 leading, got " + m.height,
  );
  const op = lastPresent().ops.find((o) => o.type === "text");
  assert.equal(op.fontSize, 13, "op carries the body size");
  assert.ok(Math.abs(op.lineHeight - 13 * 1.23) < 0.01, "op carries the body leading");
  assert.ok(Math.abs(op.letterSpacing - -0.08) < 0.01, "op carries SF tracking at 13pt");
  assert.equal(op.mono, false, "proportional face by default");
  renderer.update(h(App));
});

check("Typography: an explicit lineHeight wins over the token ratio", () => {
  function TypeApp() {
    return h(
      "View",
      { style: { width: 400, height: 100 } },
      h("Text", { style: { fontSize: 14, lineHeight: 30 } }, "hello"),
    );
  }
  renderer.update(h(TypeApp));
  const inst = [...renderer._instancesByYogaId.values()].find((i) => i.type === "Text");
  const measure = Sevyn._nodes.get(inst.yogaId).measure;
  assert.equal(measure(0, 0, 0, 0).height, 30, "measure honours the style lineHeight");
  const op = lastPresent().ops.find((o) => o.type === "text");
  assert.equal(op.lineHeight, 30, "op carries the style lineHeight");
  renderer.update(h(App));
});

check("Typography: tracking follows the SF curve by size", () => {
  function TypeApp() {
    return h(
      "View",
      { style: { width: 400, height: 100 } },
      h("Text", { style: { fontSize: 17 } }, "title"),
      h("Text", { style: { fontSize: 26 } }, "large"),
    );
  }
  renderer.update(h(TypeApp));
  const ops = lastPresent().ops.filter((o) => o.type === "text");
  const at17 = ops.find((o) => o.text === "title");
  const at26 = ops.find((o) => o.text === "large");
  assert.ok(Math.abs(at17.letterSpacing - -0.43) < 0.01, "17pt tracks -0.43");
  assert.ok(Math.abs(at26.letterSpacing - 0.22) < 0.01, "26pt tracks +0.22");
  renderer.update(h(App));
});

check("Typography: fontFamily monospace selects the mono face", () => {
  function TypeApp() {
    return h(
      "View",
      { style: { width: 400, height: 100 } },
      h("Text", { style: { fontSize: 14, fontFamily: "monospace" } }, "0123456789"),
      h("Text", { style: { fontSize: 14 } }, "0123456789"),
    );
  }
  renderer.update(h(TypeApp));
  const ops = lastPresent().ops.filter((o) => o.type === "text");
  const mono = ops.find((o) => o.mono === true);
  const prop = ops.find((o) => o.mono === false);
  assert.ok(mono, "mono op exists");
  assert.ok(prop, "proportional op exists");
  // Mono advances 0.6em/char vs 0.55em proportional (same tracking).
  assert.ok(mono.w > prop.w, "mono measures wider than proportional");
  renderer.update(h(App));
});

check("Typography: semibold and 600 render on the bold face", () => {
  function TypeApp() {
    return h(
      "View",
      { style: { width: 400, height: 100 } },
      h("Text", { style: { fontSize: 14, fontWeight: "semibold" } }, "semi"),
      h("Text", { style: { fontSize: 14, fontWeight: "600" } }, "six"),
      h("Text", { style: { fontSize: 14, fontWeight: "medium" } }, "med"),
    );
  }
  renderer.update(h(TypeApp));
  const ops = lastPresent().ops.filter((o) => o.type === "text");
  assert.equal(ops.find((o) => o.text === "semi").bold, true, "semibold is bold");
  assert.equal(ops.find((o) => o.text === "six").bold, true, "600 is bold");
  assert.equal(ops.find((o) => o.text === "med").bold, false, "medium stays regular");
  renderer.update(h(App));
});

// --- TextInput scroll + clip (2026-11-28) ------------------------------
// The AI sidebar's input well: padded, fixed width, long value. The
// old code drew the value un-wrapped from the node's left edge with
// no clip, so it spilled over the well's right border (and ignored
// the well's own padding on the left).
const longInputSelections = [];
function LongInputApp() {
  const [value, setValue] = React.useState(
    "This is a test to show you the broken design",
  );
  return h(
    "View",
    { style: { width: 360, height: 100, backgroundColor: "#0b1220" } },
    h("TextInput", {
      value,
      onChangeText: setValue,
      onSelectionChange: (e) => longInputSelections.push(e.nativeEvent.selection),
      autoFocus: true,
      style: {
        width: 210,
        height: 40,
        paddingLeft: 12,
        paddingRight: 12,
        backgroundColor: "#1f2937",
        fontSize: 14,
        color: "#ffffff",
      },
    }),
  );
}

check("TextInput: long text scrolls inside the well and clips", () => {
  renderer.update(h(LongInputApp));
  const ops = lastPresent().ops;
  const input = ops.find(
    (o) => o.type === "rect" && o.color === "#1f2937" && o.nodeId >= 0,
  );
  assert.ok(input, "input well presented");
  assert.equal(input.w, 210, "well width");
  const clip = ops.find((o) => o.type === "pushClip");
  assert.ok(clip, "input text is clipped");
  assert.equal(clip.x, input.x + 12, "clip starts at the content edge");
  assert.equal(clip.w, input.w - 24, "clip spans the content width");
  const clipIdx = ops.indexOf(clip);
  const popIdx = ops.findIndex((o) => o.type === "popClip");
  assert.ok(popIdx > clipIdx, "clip is popped after the text");
  const textOp = ops.find(
    (o) => o.type === "text" && o.text.startsWith("This is a test"),
  );
  assert.ok(textOp, "input text presented");
  assert.ok(
    textOp.x < input.x + 12,
    "long text scrolls left so the caret stays visible, got " + textOp.x,
  );
  assert.equal(textOp.w, input.w - 24, "text op spans the content width");
  const c = caret();
  assert.ok(c, "caret drawn");
  assert.ok(
    Math.abs(c.x + c.w - (input.x + input.w - 12)) < 0.01,
    "caret sits at the content right edge, got " + c.x,
  );
});

check("TextInput: click at the visible left edge lands mid-text", () => {
  // The value is 44 chars and the caret starts at the end, so the
  // text is scrolled right (scrollX 149.2). A click just inside the
  // content left edge must map through the scroll to the char under
  // it (offset 20) — with the old (unscrolled) math it would land
  // near offset 0 instead.
  const ops = lastPresent().ops;
  const input = ops.find(
    (o) => o.type === "rect" && o.color === "#1f2937" && o.nodeId >= 0,
  );
  assert.ok(input, "input well presented");
  longInputSelections.length = 0;
  pressAt(input.x + 13, input.y + 20, 1, input.nodeId);
  releaseAt(input.x + 13, input.y + 20, 1);
  assert.ok(longInputSelections.length > 0, "click placed the caret");
  const sel = longInputSelections[longInputSelections.length - 1];
  assert.equal(sel.start, 20, "click at the left edge lands mid-text");
  assert.equal(sel.end, 20, "click is a caret, not a range");
  // The caret at offset 20 fits, so the text scrolls back to the
  // start and the caret sits at the content edge + 20 chars.
  const c = caret();
  assert.ok(c, "caret drawn after the click");
  assert.ok(
    Math.abs(c.x - (input.x + 12 + 20 * 7.55 + 1)) < 0.01,
    "caret follows the click, got " + c.x,
  );
  renderer.update(h(App));
});

function ShortInputApp() {
  const [value, setValue] = React.useState("hi");
  return h(
    "View",
    { style: { width: 360, height: 100, backgroundColor: "#0b1220" } },
    h("TextInput", {
      value,
      onChangeText: setValue,
      autoFocus: true,
      style: {
        width: 210,
        height: 40,
        paddingLeft: 12,
        paddingRight: 12,
        backgroundColor: "#1f2937",
        fontSize: 14,
        color: "#ffffff",
      },
    }),
  );
}

check("TextInput: short text starts at the content edge, no scroll", () => {
  renderer.update(h(ShortInputApp));
  const ops = lastPresent().ops;
  const input = ops.find(
    (o) => o.type === "rect" && o.color === "#1f2937" && o.nodeId >= 0,
  );
  assert.ok(input, "input well presented");
  const textOp = ops.find((o) => o.type === "text" && o.text === "hi");
  assert.ok(textOp, "input text presented");
  assert.equal(
    textOp.x,
    input.x + 12,
    "short text starts at the content edge, not the well edge",
  );
  const c = caret();
  assert.ok(c, "caret drawn");
  assert.ok(
    Math.abs(c.x - (input.x + 12 + 2 * 7.55 + 1)) < 0.01,
    "caret follows the short text, got " + c.x,
  );
  renderer.update(h(App));
});

renderer.update(h(App));

// --- Read-only text selection (fix 4d) ---------------------------------
// A Text opts into selection with the `selectable` prop: drag-select
// + Ctrl+C + right-click Copy, reusing the unit-3 selection model.
// The mock measures 0.55 * size per char, so at fontSize 16 a char
// boundary sits at hit.x + i * 8.8.
let selectableValue = "";
function SelectableApp() {
  const [value, setValue] = React.useState("");
  selectableValue = value;
  return h(
    "View",
    { style: { width: 800, height: 500, backgroundColor: "#111827" } },
    h(
      "Text",
      {
        selectable: true,
        style: { fontSize: 16, color: "#ffffff", width: 400, height: 32 },
      },
      "hello world",
    ),
    h(
      "Text",
      { style: { fontSize: 16, color: "#ffffff", width: 400, height: 32 } },
      "plain text",
    ),
    h("TextInput", {
      value,
      onChangeText: setValue,
      placeholder: "type here",
      style: {
        height: 32,
        backgroundColor: "#1f2937",
        fontSize: 16,
        color: "#ffffff",
      },
    }),
  );
}
function selectableInst() {
  for (const inst of renderer._instancesByYogaId.values()) {
    if (inst.type === "Text" && inst.props && inst.props.selectable) return inst;
  }
  return null;
}
function plainTextInst() {
  for (const inst of renderer._instancesByYogaId.values()) {
    if (inst.type === "Text" && inst.props && !inst.props.selectable) return inst;
  }
  return null;
}
function selectableSelection() {
  const inst = selectableInst();
  assert.ok(inst, "selectable Text instance exists");
  return { start: inst.selectionStart, end: inst.selectionEnd };
}
function selectableHit() {
  const inst = selectableInst();
  assert.ok(inst, "selectable Text instance exists");
  const hit = lastPresent().ops.find(
    (o) => o.type === "rect" && o.color === "#00000000" && o.nodeId === inst.yogaId,
  );
  assert.ok(hit, "selectable Text hit rect exists");
  return hit;
}

renderer.update(h(SelectableApp));

check("selectable Text: emits a hit rect, plain Text does not", () => {
  const sel = selectableInst();
  assert.ok(sel, "selectable Text exists");
  const hit = lastPresent().ops.find((o) => o.type === "rect" && o.nodeId === sel.yogaId);
  assert.ok(hit, "selectable Text has a hit op");
  assert.equal(hit.color, "#00000000", "hit rect is transparent");
  const plain = plainTextInst();
  assert.ok(plain, "plain Text exists");
  const plainHit = lastPresent().ops.find(
    (o) => o.nodeId != null && o.nodeId === plain.yogaId,
  );
  assert.equal(plainHit, undefined, "plain Text has no hit op");
});

check("selectable Text: pointer drag selects the range and paints a highlight", () => {
  const hit = selectableHit();
  const charX = (i) => hit.x + i * 8.8;
  const midY = hit.y + 16;
  pressAt(charX(2), midY, 0x110, hit.nodeId);
  assert.deepEqual(selectableSelection(), { start: 2, end: 2 });
  moveTo(charX(8), midY);
  assert.deepEqual(selectableSelection(), { start: 2, end: 8 });
  assert.equal(highlights().length, 1, "one highlight rect for the range");
  moveTo(charX(5), midY);
  assert.deepEqual(selectableSelection(), { start: 2, end: 5 });
  releaseAt(charX(5), midY, 0x110);
  assert.deepEqual(selectableSelection(), { start: 2, end: 5 });
  moveTo(charX(10), midY); // motion after release selects nothing
  assert.deepEqual(selectableSelection(), { start: 2, end: 5 });
});

check("selectable Text: Ctrl+C copies the drag selection", () => {
  Sevyn.clipboardWrite("");
  keyCtrl(46); // Ctrl+C
  assert.equal(Sevyn.clipboardRead(), "llo", "copy wrote the drag selection");
});

check("selectable Text: Ctrl+A selects all, Escape clears", () => {
  keyCtrl(30); // Ctrl+A — the non-collapsed selection owns the chord
  assert.deepEqual(selectableSelection(), { start: 0, end: 11 });
  assert.equal(highlights().length, 1, "whole line highlighted");
  key(1); // Escape — clears the read-only selection
  assert.deepEqual(selectableSelection(), { start: 11, end: 11 });
  assert.equal(highlights().length, 0, "no highlight once cleared");
});

check("selectable Text: pressing the input retires the read-only selection", () => {
  const hit = selectableHit();
  const charX = (i) => hit.x + i * 8.8;
  const midY = hit.y + 16;
  pressAt(charX(2), midY, 0x110, hit.nodeId);
  moveTo(charX(6), midY);
  releaseAt(charX(6), midY, 0x110);
  assert.deepEqual(selectableSelection(), { start: 2, end: 6 });
  // Focus the input: its selection change retires the read-only one.
  const input = lastPresent().ops.find((o) => o.type === "rect" && o.color === "#1f2937");
  assert.ok(input, "input hit rect exists");
  pressAt(input.x + 4, input.y + 16, 1, input.nodeId);
  releaseAt(input.x + 4, input.y + 16, 1);
  assert.deepEqual(selectableSelection(), { start: 6, end: 6 });
  assert.equal(highlights().length, 0, "highlight gone with the selection");
  // And Ctrl+C now falls through to the input (whole-value fallback).
  key(35); // h
  key(23); // i
  assert.equal(selectableValue, "hi");
  keyCtrl(46); // Ctrl+C — copies the input, not the retired selection
  assert.equal(Sevyn.clipboardRead(), "hi");
});

check("selectable Text: collapsed caret falls through to the input's Ctrl+C", () => {
  // A bare click on the Text leaves a collapsed caret; plain Ctrl+C
  // in the Terminal must stay interrupt then — here it copies the
  // focused input's value instead of the Text.
  const hit = selectableHit();
  const charX = (i) => hit.x + i * 8.8;
  const midY = hit.y + 16;
  pressAt(charX(4), midY, 1, hit.nodeId);
  releaseAt(charX(4), midY, 1);
  assert.deepEqual(selectableSelection(), { start: 4, end: 4 });
  Sevyn.clipboardWrite("");
  keyCtrl(46); // Ctrl+C — collapsed: falls through to the input
  assert.equal(Sevyn.clipboardRead(), "hi", "input value copied, not the Text");
});

check("selectable Text: right-click opens the Copy menu and the pick copies", () => {
  const hit = selectableHit();
  const charX = (i) => hit.x + i * 8.8;
  const midY = hit.y + 16;
  // An app handler registered after boot must still receive picks
  // the renderer does not consume (the onMenuPick chain).
  const appPicks = [];
  Sevyn.onMenuPick((ev) => appPicks.push(ev.item));
  const opensBefore = Sevyn._openMenuCalls.length;
  Sevyn.clipboardWrite("");
  pressButton(charX(6), midY, 0x111, hit.nodeId);
  assert.deepEqual(
    selectableSelection(),
    { start: 0, end: 11 },
    "right-click selects the whole line",
  );
  assert.equal(Sevyn._openMenuCalls.length, opensBefore + 1, "one menu opened");
  const opened = Sevyn._openMenuCalls[Sevyn._openMenuCalls.length - 1];
  assert.deepEqual(opened.items, [{ id: "copy", label: "Copy" }]);
  assert.equal(opened.x, charX(6), "menu opens at the pointer x");
  assert.equal(opened.y, midY, "menu opens at the pointer y");
  Sevyn._handlers.menuPick({ menu: "inline", item: "copy" });
  assert.equal(Sevyn.clipboardRead(), "hello world", "pick copied the line");
  assert.deepEqual(appPicks, [], "consumed pick never reached the app handler");
  // A pick with nothing pending falls through to the app handler.
  Sevyn._handlers.menuPick({ menu: "inline", item: "paste" });
  assert.deepEqual(appPicks, ["paste"], "stale pick fell through to the app");
  // A dismiss clears the pending menu: a later pick is not consumed.
  pressButton(charX(6), midY, 0x111, hit.nodeId);
  assert.equal(Sevyn._openMenuCalls.length, opensBefore + 2, "second menu opened");
  Sevyn._handlers.menuDismiss({ menu: "inline" });
  Sevyn.clipboardWrite("");
  Sevyn._handlers.menuPick({ menu: "inline", item: "copy" });
  assert.equal(Sevyn.clipboardRead(), "", "dismissed menu copied nothing");
  assert.deepEqual(appPicks, ["paste", "copy"], "pick after dismiss fell through");
});

check("selectable Text: right-click inside a selection keeps it", () => {
  const hit = selectableHit();
  const charX = (i) => hit.x + i * 8.8;
  const midY = hit.y + 16;
  pressAt(charX(2), midY, 0x110, hit.nodeId);
  moveTo(charX(6), midY);
  releaseAt(charX(6), midY, 0x110);
  assert.deepEqual(selectableSelection(), { start: 2, end: 6 });
  const opensBefore = Sevyn._openMenuCalls.length;
  pressButton(charX(4), midY, 0x111, hit.nodeId);
  assert.deepEqual(
    selectableSelection(),
    { start: 2, end: 6 },
    "right-click inside the selection keeps it",
  );
  assert.equal(Sevyn._openMenuCalls.length, opensBefore + 1, "menu still opened");
  Sevyn.clipboardWrite("");
  Sevyn._handlers.menuPick({ menu: "inline", item: "copy" });
  assert.equal(Sevyn.clipboardRead(), "llo ", "pick copied the kept selection");
});

check(
  "TextInput selection: a selection prop present at mount is applied, typing replaces it",
  () => {
    // Regression: applySelectionProp only ran in commitUpdate, so a
    // TextInput mounting with a selection (the Browser address bar
    // remounting on Ctrl+L with {start: 0, end: value.length})
    // silently dropped it and the caret landed at the end with no
    // selection — typing appended instead of replacing.
    const mountSelections = [];
    let mountValue = "";
    function MountSelectionApp() {
      const [value, setValue] = React.useState("hello");
      mountValue = value;
      return h("TextInput", {
        value,
        onChangeText: setValue,
        onSelectionChange: (e) => mountSelections.push(e.nativeEvent.selection),
        autoFocus: true,
        selection: { start: 0, end: 5 },
        style: {
          width: 120,
          height: 32,
          backgroundColor: "#1f2937",
          fontSize: 16,
          color: "#ffffff",
        },
      });
    }
    renderer.update(h(MountSelectionApp));
    assert.deepEqual(
      mountSelections[mountSelections.length - 1],
      { start: 0, end: 5 },
      "mount-time selection applied",
    );
    key(30); // a — replaces the whole selection
    assert.equal(mountValue, "a", "typing replaces the mount-time selection");
    renderer.update(h(App));
  },
);

// --- App store: first-boot race (M9) -----------------------------------
// appd seeds the registry before its socket listens, so the shell's
// first listApps() can return [] while appd is still seeding. The
// snapshot must not memoize the empty list: it retries on a 1s timer
// until appd answers, and handleAppEvent re-LISTs on any event while
// the snapshot is still empty. These run last and async (the timer
// path needs a real 1s wait); the summary prints after them.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const realListApps = Sevyn.listApps;
  try {
    // Timer path: empty first snapshot, appd answers before any
    // event arrives — the retry refills the snapshot and notifies.
    Sevyn.listApps = () => [];
    const first = renderer.getAppsSnapshot();
    assert.equal(first.apps.length, 0, "empty while appd seeds");
    const presentsBefore = Sevyn._presents.length;
    Sevyn.listApps = realListApps;
    await sleep(1200);
    const refilled = renderer.getAppsSnapshot();
    // 13 stock apps: the 12 + the P6 mini player (a real appd app,
    // filtered out of the dock by the shell, not out of the list).
    assert.equal(refilled.apps.length, 13, "retry refilled the snapshot");
    assert.ok(
      refilled.apps.some((a) => a.id === "terminal"),
      "refilled list holds the stock apps",
    );
    assert.ok(
      Sevyn._presents.length > presentsBefore,
      "listeners notified on refill (re-presented)",
    );
    passed++;
    console.log("ok - apps snapshot: empty listApps retried until appd answers");
  } finally {
    Sevyn.listApps = realListApps;
  }

  // --- WebView -------------------------------------------------------
  // The browser primitive (v2/rn/renderer/webview.js): the "WebView"
  // host type, the permission gate, the embed-call shaping with a
  // mocked Sevyn.exec, and history navigation through the ref.
  // A fake `sevyn browser ...` CLI behind Sevyn.exec: one live tab,
  // an adoption state per app id. Answers like the real CLI (see
  // v2/update/test-browser.py's fake runtime + fake CDP).
  const webviewCli = {
    tabs: [],
    embedded: {},
    nextTab: 1,
    dead: false,
    reset() {
      this.tabs = [];
      this.embedded = {};
      this.nextTab = 1;
      this.dead = false;
    },
    handle(cmdline) {
      const parts = cmdline.split(" ");
      if (parts[0] !== "sevyn" || parts[1] !== "browser") return "0\n";
      const verb = parts[2];
      if (verb === "open") {
        const url = parts[3];
        const id = "TAB" + String(this.nextTab++).padStart(4, "0");
        const title = "Title for " + url;
        this.tabs = [{ id, title, url }];
        return "0\nopened: " + url + "\ntab: " + id + "\t" + title + "\t" + url + "\n";
      }
      if (verb === "open-tab") {
        // Multi-tab: a new tab ADDS to the list (the old tabs
        // survive — the whole point of the feature).
        const url = parts[3];
        const id = "TAB" + String(this.nextTab++).padStart(4, "0");
        const title = "Title for " + url;
        this.tabs.push({ id, title, url });
        return "0\nopened: " + url + "\ntab: " + id + "\t" + title + "\t" + url + "\n";
      }
      if (verb === "activate") {
        const id = parts[3];
        if (!this.tabs.some((t) => t.id === id))
          return "1\nerror: no such tab " + id + "\n";
        return "0\nactivated: " + id + "\n";
      }
      if (verb === "tabs") {
        let out = "0\n";
        for (const t of this.tabs)
          out += "TAB " + t.id + "\t" + t.title + "\t" + t.url + "\n";
        return out;
      }
      if (verb === "embed-app") {
        // A dead Chromium refuses the adoption: the re-embed
        // attempt after a death must fail, or the crash state
        // would clear itself on the next render.
        if (this.dead) return "0\nembedded: no\n";
        const rect = parts[4] + "," + parts[5] + "," + parts[6] + "x" + parts[7];
        this.embedded[parts[3]] = rect;
        return "0\nembedded: yes " + rect + "\n";
      }
      if (verb === "embedded-app") {
        if (this.dead) return "0\nembedded: no\n";
        const rect = this.embedded[parts[3]];
        return "0\n" + (rect ? "embedded: yes " + rect : "embedded: no") + "\n";
      }
      if (verb === "release-app") {
        const was = !!this.embedded[parts[3]];
        delete this.embedded[parts[3]];
        return "0\n" + (was ? "ok released" : "ok not-embedded") + "\n";
      }
      if (verb === "close") {
        const id = parts[3];
        this.tabs = this.tabs.filter((t) => t.id !== id);
        return "0\nclosed: " + id + "\n";
      }
      return "0\n";
    },
  };
  const execLines = () => Sevyn._logs.filter((l) => l.indexOf("EXEC ") === 0);
  const lastPresent = () => Sevyn._presents[Sevyn._presents.length - 1];

  // Helpers: URL normalization, tab/embedded parsing, visible rect.
  assert.equal(_normalizeUrl("example.com"), "https://example.com");
  assert.equal(_normalizeUrl("https://example.com/"), "https://example.com/");
  assert.equal(_normalizeUrl(""), "");
  assert.equal(_normalizeUrl("  "), "");
  // urlsEqual: the CLI's browser_url_equal in JS (trailing slash +
  // www. tolerance, about:blank == chrome://newtab/).
  assert.equal(_urlsEqual("https://example.com", "https://example.com/"), true);
  assert.equal(_urlsEqual("https://www.example.com/", "https://example.com"), true);
  assert.equal(_urlsEqual("about:blank", "chrome://newtab/"), true);
  assert.equal(_urlsEqual("https://example.com/", "https://example.org/"), false);
  assert.equal(_urlsEqual("https://example.com/a", "https://example.com/b"), false);
  assert.deepEqual(_parseTabs("TAB AAA\tExample\thttps://example.com/\n"), [
    { id: "AAA", title: "Example", url: "https://example.com/" },
  ]);
  assert.deepEqual(_parseTabs("no tabs here\n"), []);
  assert.deepEqual(
    _parseTabLine(
      "opened: https://example.com\ntab: AAA\tExample\thttps://example.com/\n",
    ),
    { id: "AAA", title: "Example", url: "https://example.com/" },
  );
  assert.equal(_parseTabLine("opened: https://example.com\n"), null);
  assert.deepEqual(_parseEmbedded("embedded: yes 0,152,800x348\n"), {
    state: "yes",
    rect: "0,152,800x348",
  });
  assert.deepEqual(_parseEmbedded("embedded: no\n"), { state: "no", rect: "" });
  assert.equal(_parseEmbedded("running: yes\n"), null);
  assert.deepEqual(_visibleRect({ x: 10, y: 20, width: 100, height: 50 }, 800, 500), {
    x: 10,
    y: 20,
    width: 100,
    height: 50,
  });
  assert.deepEqual(_visibleRect({ x: -10, y: -5, width: 100, height: 50 }, 800, 500), {
    x: 0,
    y: 0,
    width: 90,
    height: 45,
  });
  assert.deepEqual(_visibleRect({ x: 750, y: 480, width: 100, height: 50 }, 800, 500), {
    x: 750,
    y: 480,
    width: 50,
    height: 20,
  });
  assert.equal(_visibleRect({ x: 900, y: 0, width: 100, height: 50 }, 800, 500), null);
  assert.equal(_visibleRect({ x: 0, y: 0, width: 0, height: 50 }, 800, 500), null);
  passed++;
  console.log("ok - WebView helpers: normalize/parse/visible-rect");

  // The host type paints its background rect (never a hit rect) and
  // its children recurse through the shared path.
  renderer.unmount();
  renderer.render(
    h(
      "View",
      { style: { width: 800, height: 500, backgroundColor: "#0b0b0f" } },
      h(
        "WebView",
        { style: { width: 800, height: 400, backgroundColor: "#ffffff" } },
        h(
          "Text",
          { style: { fontSize: 14, color: "#475569" } },
          "Embedding the page into this window…",
        ),
      ),
    ),
    { width: 800, height: 500 },
  );
  {
    const ops = lastPresent().ops;
    const bg = ops.find((o) => o.type === "rect" && o.color === "#ffffff");
    assert.ok(bg, "WebView background rect emitted");
    assert.equal(bg.x, 0);
    assert.equal(bg.y, 0);
    assert.equal(bg.w, 800);
    assert.equal(bg.h, 400);
    assert.equal(bg.nodeId, -1, "WebView rect is never a hit rect");
    assert.ok(
      ops.some(
        (o) => o.type === "text" && o.text === "Embedding the page into this window…",
      ),
      "WebView children recurse (placeholder text drawn)",
    );
    // measureInWindow: the scroll-corrected absolute box.
    let webviewInst = null;
    for (const inst of renderer._instancesByYogaId.values()) {
      if (inst.type === "WebView") webviewInst = inst;
    }
    assert.ok(webviewInst, "WebView instance exists");
    let box = null;
    webviewInst.measureInWindow((pageX, pageY, width, height) => {
      box = { x: pageX, y: pageY, width, height };
    });
    assert.deepEqual(box, { x: 0, y: 0, width: 800, height: 400 });
  }
  passed++;
  console.log("ok - WebView host type: background rect + children + measureInWindow");

  // No source: the placeholder, no CLI calls.
  renderer.unmount();
  webviewCli.reset();
  Sevyn._execHandler = (cmd) => webviewCli.handle(cmd);
  renderer.render(h(WebView, { style: { flex: 1 } }), { width: 800, height: 500 });
  await sleep(20);
  {
    const ops = lastPresent().ops;
    assert.ok(
      ops.some((o) => o.type === "text" && o.text === "Browse the web."),
      "no-source placeholder shown",
    );
    assert.equal(execLines().length, 0, "no CLI calls without a source");
  }
  passed++;
  console.log("ok - WebView: no source shows the placeholder, no CLI calls");

  // Permission gate: without the browser permission the component
  // shows the permission text and issues no CLI calls.
  renderer.unmount();
  webviewCli.reset();
  const realHasPermission = Sevyn.hasPermission;
  Sevyn.hasPermission = (name) => name !== "browser";
  try {
    renderer.render(
      h(WebView, { source: { uri: "https://example.com" }, style: { flex: 1 } }),
      { width: 800, height: 500 },
    );
    await sleep(20);
    const ops = lastPresent().ops;
    assert.ok(
      ops.some(
        (o) =>
          o.type === "text" &&
          o.text === "This app needs the browser permission to show web pages.",
      ),
      "permission-required text shown",
    );
    assert.equal(execLines().length, 0, "no CLI calls without the permission");
  } finally {
    Sevyn.hasPermission = realHasPermission;
  }
  passed++;
  console.log("ok - WebView: permission gate blocks the open and shows the reason");

  // Mount with a source: open + settle + embed, states reported;
  // history navigation through the ref; unmount releases.
  renderer.unmount();
  webviewCli.reset();
  Sevyn._execHandler = (cmd) => webviewCli.handle(cmd);
  const navStates = [];
  const embedStates = [];
  const ref = React.createRef();
  const webviewEl = (source, tabId) =>
    h(WebView, {
      source,
      tabId: tabId || null,
      style: { flex: 1 },
      onNavigationStateChange: (s) => navStates.push(Object.assign({}, s)),
      onEmbedStateChange: (s) => embedStates.push(Object.assign({}, s)),
      ref,
    });
  renderer.render(webviewEl({ uri: "https://example.com" }), {
    width: 800,
    height: 500,
  });
  await sleep(50);
  {
    const execs = execLines();
    assert.ok(
      execs.indexOf("EXEC sevyn browser open https://example.com") === 0,
      "open is the first CLI call: " + execs.join(" | "),
    );
    assert.ok(
      execs.some((l) => l === "EXEC sevyn browser tabs"),
      "settle polls browser tabs",
    );
    assert.ok(
      execs.some((l) => l === "EXEC sevyn browser embed-app shell 0 0 800 500"),
      "embed-app carries the measured rect: " + execs.join(" | "),
    );
    const lastNav = navStates[navStates.length - 1];
    assert.equal(lastNav.loading, false);
    assert.equal(lastNav.url, "https://example.com");
    assert.equal(lastNav.title, "Title for https://example.com");
    assert.ok(lastNav.tabId, "settled tab id reported");
    assert.equal(lastNav.canGoBack, false);
    assert.equal(lastNav.canGoForward, false);
    assert.equal(lastNav.error, null);
    const lastEmbed = embedStates[embedStates.length - 1];
    assert.equal(lastEmbed.embedded, "yes 0,0,800x500");
    assert.equal(lastEmbed.error, null);
    assert.ok(
      lastPresent().ops.some(
        (o) =>
          o.type === "text" &&
          o.text.indexOf("The page renders in the adopted Chromium window") === 0,
      ),
      "adopted fallback text drawn under the surface",
    );
    assert.ok(
      ref.current &&
        typeof ref.current.goBack === "function" &&
        typeof ref.current.goForward === "function" &&
        typeof ref.current.reload === "function",
      "ref exposes goBack/goForward/reload (useImperativeHandle)",
    );
  }
  passed++;
  console.log("ok - WebView: mount opens, settles, embeds, reports states");

  // A redirecting open still settles and embeds: the tab is tracked
  // by the CDP id `browser open` reported, not by the requested URL
  // (SevynOS PR #215 — the same failure the Browser showed
  // on-device: google.com 301-redirects to www.google.com/, so a
  // URL match never finds the tab and the embed is never attempted).
  renderer.unmount();
  webviewCli.reset();
  const origHandle = webviewCli.handle;
  webviewCli.handle = function (cmdline) {
    const out = origHandle.call(webviewCli, cmdline);
    if (cmdline === "sevyn browser open https://google.com") {
      // The server redirects: the live tab carries the redirected
      // URL, and the open line reports it with the same tab id.
      const tab = webviewCli.tabs[0];
      tab.url = "https://www.google.com/";
      tab.title = "Google";
      return (
        "0\nopened: https://google.com\ntab: " +
        tab.id +
        "\tGoogle\thttps://www.google.com/\n"
      );
    }
    return out;
  };
  try {
    renderer.render(webviewEl({ uri: "https://google.com" }), {
      width: 800,
      height: 500,
    });
    await sleep(50);
    const lastNav = navStates[navStates.length - 1];
    assert.equal(lastNav.url, "https://www.google.com/", "settled on the redirected URL");
    assert.equal(lastNav.title, "Google");
    assert.equal(lastNav.loading, false);
    assert.ok(lastNav.tabId, "settled tab id reported");
    assert.ok(
      execLines().some((l) => l === "EXEC sevyn browser embed-app shell 0 0 800 500"),
      "embed-app attempted after the redirecting open: " + execLines().join(" | "),
    );
    const lastEmbed = embedStates[embedStates.length - 1];
    assert.equal(lastEmbed.embedded, "yes 0,0,800x500");
  } finally {
    webviewCli.handle = origHandle;
  }
  // Restore the mount the next check expects: a fresh session whose
  // history holds only https://example.com, so the second-navigation
  // check's goBack reopens example.com, not the redirected URL.
  renderer.unmount();
  webviewCli.reset();
  renderer.render(webviewEl({ uri: "https://example.com" }), {
    width: 800,
    height: 500,
  });
  await sleep(50);
  passed++;
  console.log("ok - WebView: a redirecting open still settles by tab id and embeds");

  // Second navigation, then back / forward / reload through the ref.
  renderer.update(webviewEl({ uri: "https://example.org" }));
  await sleep(50);
  {
    const lastNav = navStates[navStates.length - 1];
    assert.equal(lastNav.url, "https://example.org");
    assert.equal(lastNav.canGoBack, true, "second page can go back");
    assert.equal(lastNav.canGoForward, false);
  }
  assert.equal(await ref.current.goBack(), true);
  await sleep(50);
  {
    const lastNav = navStates[navStates.length - 1];
    assert.equal(lastNav.url, "https://example.com", "goBack reopens the first URL");
    assert.equal(lastNav.canGoBack, false);
    assert.equal(lastNav.canGoForward, true, "forward is available after back");
    assert.ok(
      execLines().some((l) => l === "EXEC sevyn browser open https://example.com"),
      "goBack opens the previous URL",
    );
  }
  assert.equal(await ref.current.goForward(), true);
  await sleep(50);
  {
    const lastNav = navStates[navStates.length - 1];
    assert.equal(lastNav.url, "https://example.org", "goForward reopens the second URL");
  }
  const tabBeforeReload = navStates[navStates.length - 1].tabId;
  assert.equal(await ref.current.reload(), true);
  await sleep(50);
  {
    const execs = execLines();
    const closeIdx = execs.findIndex(
      (l) => l === "EXEC sevyn browser close " + tabBeforeReload,
    );
    const openIdx = execs.findIndex(
      (l, i) => i > closeIdx && l === "EXEC sevyn browser open https://example.org",
    );
    assert.ok(closeIdx >= 0, "reload closes the tab first");
    assert.ok(openIdx > closeIdx, "reload reopens after the close");
    assert.equal(navStates[navStates.length - 1].url, "https://example.org");
    assert.equal(navStates[navStates.length - 1].canGoBack, true);
  }
  passed++;
  console.log("ok - WebView: goBack/goForward/reload shape the CLI calls");

  // Tab switch via the tabId prop: the component ADOPTS the tab
  // (no `browser open` call — the Browser already opened it), the
  // history resets to the new tab, and switching back adopts the
  // old tab the same way. The reload shape above is unchanged.
  const idOrg = navStates[navStates.length - 1].tabId;
  const openTabOut = webviewCli.handle("sevyn browser open-tab https://example.net");
  const idNet = _parseTabLine(openTabOut).id;
  assert.ok(idNet && idNet !== idOrg, "open-tab made a second tab");
  const execsBeforeSwitch = execLines().length;
  renderer.update(webviewEl({ uri: "https://example.net" }, idNet));
  await sleep(50);
  {
    const fresh = execLines().slice(execsBeforeSwitch);
    assert.ok(
      !fresh.some((l) => l.indexOf("sevyn browser open ") === 5),
      "adopt issues no browser open: " + fresh.join(" | "),
    );
    assert.ok(
      fresh.some((l) => l === "EXEC sevyn browser tabs"),
      "adopt reads the tab list to confirm the switch",
    );
    assert.ok(
      fresh.some((l) => l === "EXEC sevyn browser embed-app shell 0 0 800 500"),
      "adopt re-embeds the new tab: " + fresh.join(" | "),
    );
    const lastNav = navStates[navStates.length - 1];
    assert.equal(lastNav.url, "https://example.net", "adopted the new tab");
    assert.equal(lastNav.tabId, idNet);
    assert.equal(lastNav.loading, false);
    assert.equal(lastNav.canGoBack, false, "history resets on a tab switch");
    assert.equal(lastNav.canGoForward, false);
    assert.equal(await ref.current.goBack(), false, "no back history after a switch");
  }
  // Switch back: the old tab adopts the same way, with its own
  // reset history.
  const execsBeforeBack = execLines().length;
  renderer.update(webviewEl({ uri: "https://example.org" }, idOrg));
  await sleep(50);
  {
    const fresh = execLines().slice(execsBeforeBack);
    assert.ok(
      !fresh.some((l) => l.indexOf("sevyn browser open ") === 5),
      "adopt back issues no browser open: " + fresh.join(" | "),
    );
    const lastNav = navStates[navStates.length - 1];
    assert.equal(lastNav.url, "https://example.org", "adopted the old tab back");
    assert.equal(lastNav.tabId, idOrg);
    assert.equal(lastNav.canGoBack, false, "history resets on the way back too");
    assert.equal(
      await ref.current.goBack(),
      false,
      "no back history after switching back",
    );
  }
  passed++;
  console.log("ok - WebView: tabId switch adopts without a browser open, history resets");

  // A navigation from a blank tab seeds the history with the
  // blank tab's URL, so Back on the first navigation returns to
  // the Start Page instead of having nowhere to go (the Browser
  // app's fix 3). The e2e start-page test covers the navigation,
  // but its Back tap cannot run in a synchronous check: the
  // canGoBack state lands on the next macrotask tick, so the tap
  // would hit a stale closure with canGoBack=false. The WebView
  // session is synchronous, so the seed is proven here through
  // the ref.
  renderer.unmount();
  webviewCli.reset();
  const blankOut = webviewCli.handle("sevyn browser open-tab chrome://newtab/");
  const blankId = _parseTabLine(blankOut).id;
  assert.ok(blankId, "blank tab opened");
  renderer.render(webviewEl({ uri: "https://example.com" }, blankId), {
    width: 800,
    height: 500,
  });
  await sleep(50);
  {
    const lastNav = navStates[navStates.length - 1];
    assert.equal(lastNav.url, "https://example.com");
    assert.equal(lastNav.canGoBack, true, "seeded history can go back");
  }
  assert.equal(await ref.current.goBack(), true);
  await sleep(50);
  {
    const lastNav = navStates[navStates.length - 1];
    assert.equal(
      lastNav.url,
      "chrome://newtab/",
      "goBack reopens the seeded start-page entry",
    );
    assert.equal(lastNav.canGoBack, false);
    assert.ok(
      execLines().some((l) => l === "EXEC sevyn browser open chrome://newtab/"),
      "goBack opens the seed URL",
    );
  }
  passed++;
  console.log("ok - WebView: blank-tab navigation seeds history, Back returns to it");

  // Embed death raises the structured crash state: the embed
  // state reports crashed:true, the fallback (icon + diagnostic
  // + Retry) renders, and retry() re-opens the dead URL. The
  // Browser app's refresh path drives checkEmbedded() off the
  // `browser status` died transition; here the death is staged by
  // setting the fake host's dead mode and calling the same
  // synchronous check. The e2e crash test proves the same path
  // through the Browser's refresh + Reload (the fallback UI
  // itself cannot be read in a synchronous check — its render
  // lands on the next macrotask tick).
  renderer.unmount();
  webviewCli.reset();
  renderer.render(webviewEl({ uri: "https://example.com" }), {
    width: 800,
    height: 500,
  });
  await sleep(50);
  assert.equal(
    embedStates[embedStates.length - 1].embedded,
    "yes 0,0,800x500",
    "embedded before the death",
  );
  // Chromium dies: the host no longer reports the adoption, and
  // a dead Chromium refuses a re-embed (so the post-crash
  // re-embed attempt fails instead of clearing the crash).
  webviewCli.dead = true;
  ref.current.checkEmbedded();
  await sleep(50);
  {
    const lastEmbed = embedStates[embedStates.length - 1];
    assert.equal(lastEmbed.embedded, "no", "death reported as not-embedded");
    assert.equal(lastEmbed.crashed, true, "death raises the crash flag");
    const ops = lastPresent().ops;
    assert.ok(
      ops.some((o) => o.type === "text" && o.text === "The page closed unexpectedly"),
      "crash title rendered",
    );
    assert.ok(
      ops.some(
        (o) =>
          o.type === "text" &&
          o.text.indexOf("https://example.com") >= 0 &&
          o.text.indexOf("is gone") >= 0,
      ),
      "diagnostic names the dead URL",
    );
    assert.ok(
      ops.some((o) => o.type === "text" && o.text === "Retry"),
      "Retry rendered",
    );
  }
  // Retry re-opens the dead URL (close first, then open).
  // Chromium revives on the retry's relaunch.
  webviewCli.dead = false;
  const execsBeforeRetry = execLines().length;
  assert.equal(await ref.current.retry(), true);
  await sleep(50);
  {
    const fresh = execLines().slice(execsBeforeRetry);
    const closeIdx = fresh.findIndex((l) => l.indexOf("sevyn browser close ") === 5);
    const openIdx = fresh.findIndex(
      (l, i) => i > closeIdx && l === "EXEC sevyn browser open https://example.com",
    );
    assert.ok(closeIdx >= 0, "retry closes the dead tab first: " + fresh.join(" | "));
    assert.ok(openIdx > closeIdx, "retry reopens the dead URL after the close");
    const lastEmbed = embedStates[embedStates.length - 1];
    assert.equal(lastEmbed.crashed, false, "recovery clears the crash flag");
    assert.equal(lastEmbed.embedded, "yes 0,0,800x500", "recovery re-embeds");
  }
  passed++;
  console.log(
    "ok - WebView: embed death raises the crash fallback, retry re-opens the page",
  );

  // Unmount releases the adoption (never `browser quit`).
  const execsBeforeUnmount = execLines().length;
  renderer.unmount();
  {
    const execs = execLines();
    assert.ok(
      execs
        .slice(execsBeforeUnmount)
        .some((l) => l === "EXEC sevyn browser release-app shell"),
      "unmount releases the adoption",
    );
    assert.ok(
      !execs.slice(execsBeforeUnmount).some((l) => l.indexOf("browser quit") >= 0),
      "unmount never quits the shared Chromium",
    );
    assert.equal(webviewCli.embedded.shell, undefined, "fake host released");
  }
  passed++;
  console.log("ok - WebView: unmount releases, never quits");
  Sevyn._execHandler = null;

  // Backstop path: a fresh module, empty snapshot, then an event
  // arrives before the timer fires — the event re-LISTs immediately.
  delete require.cache[require.resolve("../sevyn-renderer")];
  Sevyn._reset();
  const renderer2 = require("../sevyn-renderer");
  renderer2.render(h(App), { width: 1024, height: 768 });
  try {
    Sevyn.listApps = () => [];
    const first2 = renderer2.getAppsSnapshot();
    assert.equal(first2.apps.length, 0, "empty while appd seeds (backstop)");
    Sevyn.listApps = realListApps;
    // Unknown event kind while empty: the backstop still re-LISTs.
    Sevyn._handlers.appEvent("EVENT SOMETHING terminal");
    const afterUnknown = renderer2.getAppsSnapshot();
    assert.equal(
      afterUnknown.apps.length,
      13,
      "unknown event backstop refilled the snapshot",
    );
    // Unknown event kind with a full snapshot: no re-render, the
    // snapshot object is untouched (pre-existing behaviour).
    Sevyn._handlers.appEvent("EVENT SOMETHING terminal");
    assert.strictEqual(
      renderer2.getAppsSnapshot(),
      afterUnknown,
      "unknown event left a full snapshot alone",
    );
    Sevyn._handlers.appEvent("EVENT LAUNCHED terminal");
    const afterEvent = renderer2.getAppsSnapshot();
    assert.equal(afterEvent.apps.length, 13, "event backstop refilled the snapshot");
    assert.ok(
      afterEvent.running.includes("terminal"),
      "the LAUNCHED event still processed normally",
    );
    passed++;
    console.log("ok - apps snapshot: event backstop re-LISTs while empty");
  } finally {
    Sevyn.listApps = realListApps;
  }

  // --- Image cover-fit (Photos/Camera edge-to-edge) ----------------------
  // resizeMode="cover" is opt-in: the renderer passes cover:true in
  // the op (the host crops the source to the target aspect instead of
  // stretching), and the default (no resizeMode) stays the legacy
  // stretch (cover:false) so dock icons and app art are unchanged.
  function CoverApp() {
    return h(
      "View",
      { style: { width: 1024, height: 768 } },
      h("Image", {
        source: "/data/photos/a.png",
        resizeMode: "cover",
        style: { width: 800, height: 600 },
      }),
      h("Image", {
        source: "/data/photos/b.png",
        style: { width: 100, height: 100 },
      }),
      h("Image", {
        source: "camera:live",
        resizeMode: "cover",
        style: { width: 800, height: 600 },
      }),
    );
  }

  renderer.update(h(CoverApp));

  check(
    "Image cover-fit: resizeMode=cover passes cover:true, default stays stretch",
    () => {
      const ops = lastPresent().ops;
      const coverImage = ops.find(
        (o) => o.type === "image" && o.asset === "/data/photos/a.png",
      );
      assert.ok(coverImage, "cover image op emitted");
      assert.equal(coverImage.cover, true, "cover image carries cover:true");
      assert.equal(coverImage.w, 800, "cover image keeps the target box");
      assert.equal(coverImage.h, 600, "cover image keeps the target box");
      const plainImage = ops.find(
        (o) => o.type === "image" && o.asset === "/data/photos/b.png",
      );
      assert.ok(plainImage, "plain image op emitted");
      assert.equal(plainImage.cover, false, "default image carries cover:false");
      const liveImage = ops.find((o) => o.type === "liveImage");
      assert.ok(liveImage, "live image op emitted");
      assert.equal(liveImage.cover, true, "cover live image carries cover:true");
    },
  );

  // --- Video live sources (videod + calls remote video) ------------------
  // source="video:live:<id>" emits a liveVideoImage op on the
  // /sevyn-video-<id> segment; source="video:remote" emits one on
  // /sevyn-remote-video. Cover comes from resizeMode="cover", same
  // as camera:live, which is untouched.
  function VideoApp() {
    return h(
      "View",
      { style: { width: 1024, height: 768 } },
      h("Image", {
        source: "video:live:2",
        resizeMode: "cover",
        style: { width: 800, height: 600 },
      }),
      h("Image", {
        source: "video:remote",
        style: { width: 400, height: 300 },
      }),
      h("Image", {
        source: "camera:live",
        resizeMode: "cover",
        style: { width: 100, height: 100 },
      }),
    );
  }

  renderer.update(h(VideoApp));

  check(
    "Video live sources: video:live:<id> and video:remote emit liveVideoImage ops",
    () => {
      const ops = lastPresent().ops;
      const video = ops.find(
        (o) => o.type === "liveVideoImage" && o.asset === "/sevyn-video-2",
      );
      assert.ok(video, "live video op emitted for video:live:2");
      assert.equal(video.cover, true, "cover video carries cover:true");
      assert.equal(video.w, 800, "live video keeps the target box");
      assert.equal(video.h, 600, "live video keeps the target box");
      const remote = ops.find(
        (o) => o.type === "liveVideoImage" && o.asset === "/sevyn-remote-video",
      );
      assert.ok(remote, "live video op emitted for video:remote");
      assert.equal(remote.cover, false, "default remote video carries cover:false");
      const liveImage = ops.find((o) => o.type === "liveImage");
      assert.ok(liveImage, "camera:live still emits a liveImage op");
      assert.equal(
        liveImage.asset,
        "/sevyn-camera-frame",
        "camera:live still targets the camera segment",
      );
    },
  );

  // --- static-subtree op cache (damage-limited present) ----------
  // A present with no tree change replays cached ops for static
  // subtrees (identical ops out, cache hits recorded); a changed
  // tree re-emits and never serves stale ops.
  function CacheApp(props) {
    return h(
      "View",
      {
        style: {
          width: 1024,
          height: 768,
          flexDirection: "column",
          backgroundColor: "#0b0b0f",
        },
      },
      h(
        "View",
        { style: { height: 48, backgroundColor: "#15151c" } },
        h("Text", { style: { fontSize: 16, color: "#ffffff" } }, props.label),
      ),
      h("TextInput", {
        value: props.value,
        style: { height: 32, fontSize: 14, color: "#fff" },
      }),
    );
  }
  renderer.update(h(CacheApp, { label: "static-label", value: "abc" }));
  const firstOps = JSON.stringify(lastPresent().ops);
  renderer._resetOpsCacheStats();
  renderer._presentRoot();
  check("op cache: unchanged present replays cached static ops", () => {
    assert.equal(JSON.stringify(lastPresent().ops), firstOps);
    const stats = renderer._opsCacheStats();
    assert.ok(stats.hits > 0, "static subtree cache hit, got " + JSON.stringify(stats));
  });
  renderer.update(h(CacheApp, { label: "changed-label", value: "abcd" }));
  check("op cache: changed tree re-emits, never stale", () => {
    const texts = lastPresent().ops.filter((o) => o.type === "text");
    assert.ok(texts.some((o) => o.text === "changed-label"));
    assert.ok(!texts.some((o) => o.text === "static-label"));
    assert.ok(texts.some((o) => o.text === "abcd"));
  });
  renderer._resetOpsCacheStats();
  renderer._presentRoot();
  check("op cache: volatile TextInput subtree still presents correctly", () => {
    const texts = lastPresent().ops.filter((o) => o.type === "text");
    assert.ok(texts.some((o) => o.text === "changed-label"));
    assert.ok(texts.some((o) => o.text === "abcd"));
  });

  // BlurView: real backdropBlur op, children after it (sharp).
  renderer.update(
    h(
      "View",
      { style: { width: 400, height: 300, backgroundColor: "#123456" } },
      h(
        "BlurView",
        {
          intensity: 60,
          tint: "dark",
          style: { height: 64, borderRadius: 20, backgroundColor: "#ffffff1f" },
        },
        h("Text", { style: { fontSize: 14, color: "#fff" } }, "glass"),
      ),
    ),
  );
  check("BlurView emits backdropBlur op before children", () => {
    const ops = lastPresent().ops;
    const blur = ops.find((o) => o.type === "backdropBlur");
    assert.ok(blur, "backdropBlur op present");
    assert.equal(blur.radius, 20);
    assert.ok(Math.abs(blur.blurRadius - 21.2) < 0.01, "radius from intensity");
    assert.equal(blur.color, "#ffffff1f");
    const textIdx = ops.findIndex((o) => o.type === "text" && o.text === "glass");
    assert.ok(ops.indexOf(blur) < textIdx, "blur paints before children");
  });

  // ---- P1 components: nested Text runs + textAlign ----------
  renderer.update(
    h(
      "View",
      { style: { width: 400, height: 300, backgroundColor: "#000000" } },
      h(
        "Text",
        { style: { width: 400, fontSize: 16, color: "#ffffff", textAlign: "center" } },
        "plain ",
        h("Text", { style: { fontWeight: "bold", color: "#ff0000" } }, "bold"),
        " tail",
      ),
    ),
  );
  check("P1 nested Text runs paint per-run with inherited size", () => {
    const texts = lastPresent().ops.filter((o) => o.type === "text");
    const bold = texts.find((o) => o.text.includes("bold"));
    const plain = texts.find((o) => o.text.includes("plain"));
    assert.ok(bold && plain, "both runs painted: " + JSON.stringify(texts));
    assert.equal(bold.bold, true);
    assert.equal(bold.color, "#ff0000");
    assert.equal(bold.fontSize, 16, "nested run inherits fontSize");
    assert.equal(plain.bold, false);
    assert.ok(bold.x > plain.x, "runs advance left to right");
    assert.ok(plain.x > 0, "centered paragraph starts inset, x=" + plain.x);
  });
  renderer.update(
    h(
      "View",
      { style: { width: 400, height: 300, backgroundColor: "#000000" } },
      h(
        "Text",
        { style: { width: 400, fontSize: 16, color: "#ffffff", textAlign: "right" } },
        "right",
      ),
      h(
        "Text",
        {
          style: {
            width: 400,
            fontSize: 16,
            color: "#ffffff",
            textDecorationLine: "underline",
          },
        },
        h("Text", { style: { color: "#00ff00" } }, "under"),
      ),
    ),
  );
  check("P1 textAlign right + underline decoration rect", () => {
    const ops = lastPresent().ops;
    const right = ops.find((o) => o.type === "text" && o.text === "right");
    assert.ok(right, "right text painted");
    assert.equal(right.align, "right");
    const under = ops.find((o) => o.type === "text" && o.text.includes("under"));
    assert.ok(under, "underlined run painted");
    assert.ok(
      ops.some((o) => o.type === "rect" && o.h === 1 && o.color === "#00ff00"),
      "underline rect in run colour",
    );
  });

  renderer.update(
    h(
      "View",
      { style: { width: 400, height: 300, backgroundColor: "#000000" } },
      h(
        "Text",
        { style: { width: 400, fontSize: 16, color: "#ffffff" } },
        "a ",
        h("Text", { style: { fontStyle: "italic" } }, "slant"),
        " ",
        h("Image", {
          source: { uri: "/tmp/inline.png" },
          style: { width: 20, height: 20 },
        }),
        " b ",
        h("View", {
          style: { width: 10, height: 10, backgroundColor: "#ff00ff" },
        }),
      ),
    ),
  );
  check("Text italic run + inline Image/View boxes lay out in line", () => {
    const ops = lastPresent().ops;
    const slant = ops.find((o) => o.type === "text" && o.text.includes("slant"));
    assert.ok(slant && slant.italic === true, "italic flag on run op");
    const img = ops.find((o) => o.type === "image" && o.asset === "/tmp/inline.png");
    assert.ok(img && img.w === 20 && img.h === 20, "inline image box painted");
    const box = ops.find((o) => o.type === "rect" && o.color === "#ff00ff");
    assert.ok(box && box.w === 10, "inline view box painted");
    assert.ok(img.x > slant.x, "box advances after italic run");
    assert.ok(box.x > img.x, "view box after image box");
  });

  // ---- P1 border / shadow / per-corner radii ----------------
  renderer.update(
    h(
      "View",
      { style: { width: 400, height: 300, backgroundColor: "#000000" } },
      h("View", {
        style: {
          width: 120,
          height: 60,
          backgroundColor: "#222222",
          borderWidth: 3,
          borderColor: "#ff8800",
          borderTopLeftRadius: 20,
          borderBottomRightRadius: 8,
          shadowColor: "#000000",
          shadowOffset: { width: 0, height: 4 },
          shadowOpacity: 0.4,
          shadowRadius: 8,
        },
      }),
      h("View", {
        style: {
          width: 100,
          height: 40,
          backgroundColor: "#333333",
          borderTopWidth: 2,
          borderTopColor: "#00ffff",
          borderBottomWidth: 4,
          borderBottomColor: "#ff00ff",
          borderStyle: "dashed",
        },
      }),
    ),
  );
  check("P1 uniform border stroke + per-corner radii + shadow layers", () => {
    const ops = lastPresent().ops;
    const card = ops.find((o) => o.type === "rect" && o.color === "#222222");
    assert.ok(card, "card rect");
    assert.equal(card.strokeWidth, 3);
    assert.equal(card.strokeColor, "#ff8800");
    assert.equal(card.radii.topLeft, 20);
    assert.equal(card.radii.topRight, 0);
    assert.equal(card.radii.bottomRight, 8);
    assert.equal(card.radius, 20, "legacy radius is max corner");
    const shadows = ops.filter(
      (o) => o.type === "rect" && /^#000000[0-9a-f]{2}$/.test(o.color) && o.w > 120,
    );
    assert.ok(shadows.length >= 2, "layered shadow rects: " + shadows.length);
    assert.ok(ops.indexOf(shadows[0]) < ops.indexOf(card), "shadow under card");
  });
  check("P1 per-side dashed border segments", () => {
    const ops = lastPresent().ops;
    const top = ops.filter((o) => o.type === "rect" && o.color === "#00ffff");
    const bottom = ops.filter((o) => o.type === "rect" && o.color === "#ff00ff");
    assert.ok(top.length > 3, "dashed top segments: " + top.length);
    assert.ok(bottom.length > 3, "dashed bottom segments: " + bottom.length);
    assert.ok(top.every((o) => o.h === 2) && bottom.every((o) => o.h === 4));
  });

  // ---- Tokrah header/tab-bar display (GF65 2026-12-28) -------
  // Feed header overlay: absolute, zIndex 20, elevation-only,
  // declared BEFORE the list in tree order — zIndex must still
  // paint it above the list. Tab pill: shadow-only wrapper
  // (Shadows.raised, no background) over a white pill rect.
  renderer.update(
    h(
      "View",
      { style: { width: 480, height: 800, backgroundColor: "#ffffff" } },
      h(
        "View",
        {
          style: {
            position: "absolute", left: 0, right: 0, top: 0,
            zIndex: 20, elevation: 20, height: 68,
          },
        },
        h("View", {
          style: {
            height: 58, marginHorizontal: 10, borderRadius: 20,
            backgroundColor: "rgba(255,255,255,0.97)",
            shadowColor: "#000000", shadowOffset: { width: 0, height: 5 },
            shadowOpacity: 0.1, shadowRadius: 14, elevation: 3,
          },
        }),
      ),
      h("View", {
        style: { width: 480, height: 800, backgroundColor: "#f5eedd" },
      }),
      h(
        "View",
        {
          style: {
            position: "absolute", left: 67, bottom: 12,
            width: 300, height: 58, borderRadius: 29,
            shadowColor: "#000000", shadowOffset: { width: 0, height: 4 },
            shadowOpacity: 0.35, shadowRadius: 10, elevation: 6,
          },
        },
        h("View", {
          style: { width: 300, height: 58, borderRadius: 29, backgroundColor: "#ffffff" },
        }),
      ),
    ),
  );
  check("zIndex overlay paints above later sibling + elevation/shadow layers", () => {
    const ops = lastPresent().ops;
    const feed = ops.find((o) => o.type === "rect" && o.color === "#f5eedd");
    const header = ops.find(
      (o) => o.type === "rect" && o.color === "rgba(255,255,255,0.97)",
    );
    assert.ok(feed && header, "feed + header rects");
    assert.ok(ops.indexOf(header) > ops.indexOf(feed), "header above feed");
    // Elevation-only overlay shadow: layered black rects wider
    // than the 480 surface, under the header pill.
    const elev = ops.filter(
      (o) => o.type === "rect" && /^#000000[0-9a-f]{2}$/.test(o.color) && o.w > 480,
    );
    assert.ok(elev.length >= 4, "elevation shadow layers: " + elev.length);
    assert.ok(ops.indexOf(elev[0]) < ops.indexOf(header), "elevation under header");
    // Tab pill raised shadow: 8 layers under the white pill.
    const pill = ops.filter(
      (o) => o.type === "rect" && o.color === "#ffffff" && o.w === 300 && o.h === 58,
    ).pop();
    const pillShadows = ops.filter(
      (o) => o.type === "rect" && /^#000000[0-9a-f]{2}$/.test(o.color) &&
        o.w > 300 && o.w < 340 && o.y > 600,
    );
    assert.ok(pill, "tab pill rect");
    assert.ok(pillShadows.length >= 8, "pill shadow layers: " + pillShadows.length);
    assert.ok(
      ops.indexOf(pillShadows[pillShadows.length - 1]) < ops.indexOf(pill),
      "pill shadow under pill",
    );
  });
  // ---- paint: inset boxShadow + Image tint/blur -------------
  renderer.update(
    h(
      "View",
      { style: { width: 400, height: 300, backgroundColor: "#000000" } },
      h("View", {
        style: {
          width: 120,
          height: 60,
          backgroundColor: "#222222",
          boxShadow: [
            {
              offsetX: 2,
              offsetY: 3,
              blurRadius: 6,
              spreadDistance: 1,
              color: "#ff0000",
              inset: true,
            },
          ],
        },
      }),
      h("Image", {
        source: { uri: "/tmp/x.png" },
        tintColor: "#00ff00",
        blurRadius: 4,
        style: { width: 40, height: 40 },
      }),
    ),
  );
  check("paint inset shadow rings + image tint/blur ops", () => {
    const ops = lastPresent().ops;
    const rings = ops.filter(
      (o) =>
        o.type === "rect" && o.strokeColor && String(o.strokeColor).startsWith("#ff0000"),
    );
    assert.ok(rings.length >= 2, "inset rings " + rings.length);
    const card = ops.find((o) => o.type === "rect" && o.color === "#222222");
    assert.ok(ops.indexOf(rings[0]) > ops.indexOf(card), "inset above bg");
    const img = ops.find((o) => o.type === "image");
    assert.equal(img.tintColor, "#00ff00");
    assert.equal(img.imageBlurRadius, 4);
  });

  // ---- P1 RefreshControl pull gesture -----------------------
  {
    let refreshes = 0;
    const rcElement = {
      type: function RefreshControl() {},
      props: {
        refreshing: false,
        title: "Pull",
        tintColor: "#123456",
        onRefresh: () => refreshes++,
      },
    };
    renderer.update(
      h(
        "ScrollView",
        {
          style: { width: 400, height: 300, backgroundColor: "#101014" },
          refreshControl: rcElement,
        },
        h("View", { style: { width: 400, height: 900, backgroundColor: "#202028" } }),
      ),
    );
    check("P1 RefreshControl pull past threshold fires onRefresh once", () => {
      Sevyn._handlers.scroll({ x: 200, y: 150, dx: 0, dy: -30 });
      assert.equal(refreshes, 0, "below threshold");
      const pulling = lastPresent().ops;
      assert.ok(
        pulling.some((o) => o.type === "text" && o.text === "Pull"),
        "header title paints while pulling",
      );
      Sevyn._handlers.scroll({ x: 200, y: 150, dx: 0, dy: -50 });
      assert.equal(refreshes, 1, "crossed threshold");
      Sevyn._handlers.scroll({ x: 200, y: 150, dx: 0, dy: -50 });
      assert.equal(refreshes, 1, "no refire within one pull");
      // Release/idle springs the pull closed (Track A physics).
      renderer._flushScrollPhysics();
      const settled = lastPresent().ops;
      assert.ok(
        !settled.some((o) => o.type === "text" && o.text === "Pull"),
        "header springs closed after release",
      );
    });
    renderer.update(
      h(
        "ScrollView",
        {
          style: { width: 400, height: 300, backgroundColor: "#101014" },
          refreshControl: {
            type: rcElement.type,
            props: { refreshing: true, title: "Loading", onRefresh: () => refreshes++ },
          },
        },
        h("View", { style: { width: 400, height: 900, backgroundColor: "#202028" } }),
      ),
    );
    check("P1 RefreshControl refreshing header paints + content shifts", () => {
      const ops = lastPresent().ops;
      assert.ok(ops.some((o) => o.type === "text" && o.text === "Loading"));
      const content = ops.find((o) => o.type === "rect" && o.color === "#202028");
      assert.ok(
        content && content.y >= 48,
        "content shifted by header, y=" + (content && content.y),
      );
    });
    // --- RN P3: a11y tree + focus, responder, FX paint, LayoutAnimation --
    {
      const focusEvents = [];
      const keyEvents = [];
      renderer.update(
        h(
          "View",
          { style: { width: 800, height: 600, backgroundColor: "#0b0b0f" } },
          h(
            "Pressable",
            {
              accessibilityRole: "button",
              accessibilityLabel: "Save",
              accessibilityHint: "Saves the file",
              onFocus: () => focusEvents.push("focus:save"),
              onPress: () => focusEvents.push("press:save"),
              onBlur: () => focusEvents.push("blur:save"),
              style: { width: 120, height: 44, backgroundColor: "#1f2937" },
            },
            h("Text", { style: { fontSize: 14, color: "#fff" } }, "Save"),
          ),
          h(
            "View",
            {
              accessible: true,
              accessibilityRole: "switch",
              accessibilityLabel: "Wi-Fi",
              accessibilityState: { checked: true },
              tabIndex: 0,
              onKeyDown: (e) => {
                keyEvents.push(e.nativeEvent.key);
                return true;
              },
              style: { width: 120, height: 44, backgroundColor: "#111827" },
            },
            h("Text", { style: { fontSize: 14, color: "#fff" } }, "Wi-Fi on"),
          ),
          h("View", {
            accessibilityElementsHidden: true,
            style: { width: 50, height: 20, backgroundColor: "#000000" },
          }),
        ),
      );
      check("P3 a11y tree: roles/labels/state, hidden pruned", () => {
        const tree = renderer.getAccessibilityTree();
        const flat = [];
        const walk = (nodes) =>
          nodes.forEach((n) => {
            flat.push(n);
            walk(n.children);
          });
        walk(tree);
        const save = flat.find((n) => n.label === "Save");
        const wifi = flat.find((n) => n.label === "Wi-Fi");
        assert.ok(
          save &&
            save.role === "button" &&
            save.hint === "Saves the file" &&
            save.focusable,
        );
        assert.ok(
          wifi && wifi.role === "switch" && wifi.state.checked === true && wifi.focusable,
        );
        assert.ok(!flat.some((n) => n.bounds.width === 50), "hidden node pruned");
        assert.ok(save.bounds.width === 120, "bounds absolute");
      });
      check("P3 focus traversal fires onFocus/onBlur, onKeyDown consumes", () => {
        focusEvents.length = 0;
        Sevyn._handlers.key({ key: 15, pressed: true }); // Tab -> Save
        assert.deepEqual(focusEvents, ["focus:save"]);
        Sevyn._handlers.key({ key: 15, pressed: true }); // Tab -> Wi-Fi
        assert.deepEqual(focusEvents, ["focus:save", "blur:save"]);
        Sevyn._handlers.key({ key: 57, pressed: true, char: " " }); // Space
        assert.deepEqual(keyEvents, ["Space"]);
      });
      check("P3 setAccessibilityFocus by tag", () => {
        const tree = renderer.getAccessibilityTree();
        const flat = [];
        const walk = (nodes) =>
          nodes.forEach((n) => {
            flat.push(n);
            walk(n.children);
          });
        walk(tree);
        const save = flat.find((n) => n.label === "Save");
        assert.equal(renderer.setAccessibilityFocus(save.tag), true);
        assert.equal(renderer._focusedInstance().yogaId, save.tag);
      });
      check("Track P reader traversal + activate in renderer", () => {
        assert.equal(renderer.getAccessibilityFocus().label, "Save");
        assert.equal(renderer.moveAccessibilityFocus(1).label, "Wi-Fi");
        assert.equal(renderer.moveAccessibilityFocus(-1).label, "Save");
        focusEvents.length = 0;
        assert.equal(renderer.activateAccessibilityFocus(), true);
        assert.deepEqual(focusEvents, ["press:save"]);
      });
      check("P3 Escape consults BackHandler before blur", () => {
        let backs = 0;
        renderer.setBackPressHandler(() => {
          backs++;
          return true;
        });
        Sevyn._handlers.key({ key: 1, pressed: true }); // Escape
        assert.equal(backs, 1);
        assert.ok(renderer._focusedInstance(), "focus kept when back consumed");
        renderer.setBackPressHandler(null);
      });
      // Responder routing + PanResponder-shaped props
      const responderEvents = [];
      renderer.update(
        h(
          "View",
          {
            style: { width: 800, height: 600, backgroundColor: "#0b0b0f" },
            onStartShouldSetResponder: () => {
              responderEvents.push("parent-should");
              return false;
            },
          },
          h("View", {
            onStartShouldSetResponder: () => true,
            onResponderGrant: (e) => responderEvents.push("grant:" + e.nativeEvent.pageX),
            onResponderMove: () => responderEvents.push("move"),
            onResponderRelease: () => responderEvents.push("release"),
            style: { width: 200, height: 200, backgroundColor: "#1f2937" },
          }),
        ),
      );
      check("P3 responder claim/grant/move/release", () => {
        const hit = lastPresent().ops.find(
          (o) => o.nodeId != null && o.nodeId >= 0 && o.w === 200,
        );
        assert.ok(hit, "responder hit rect emitted");
        Sevyn._handlers.pointer({
          type: "button",
          x: 50,
          y: 50,
          button: 1,
          pressed: true,
          nodeId: hit.nodeId,
        });
        Sevyn._handlers.pointer({
          type: "motion",
          x: 80,
          y: 60,
          button: 1,
          pressed: true,
        });
        Sevyn._handlers.pointer({
          type: "button",
          x: 80,
          y: 60,
          button: 1,
          pressed: false,
        });
        assert.deepEqual(responderEvents, ["grant:50", "move", "release"]);
      });
      // FX paint: opacity + translate + scale reach ops
      renderer.update(
        h(
          "View",
          { style: { width: 800, height: 600, backgroundColor: "#0b0b0f" } },
          h("View", {
            style: {
              width: 100,
              height: 100,
              backgroundColor: "#ff0000",
              opacity: 0.5,
              transform: [{ translateX: 30 }, { scale: 2 }],
            },
          }),
        ),
      );
      check("P3 opacity/translate/scale stamp ops", () => {
        const op = lastPresent().ops.find(
          (o) => o.type === "rect" && o.color === "#ff0000",
        );
        assert.ok(op, "rect present");
        assert.equal(op.opacity, 0.5);
        assert.equal(op.x, 30);
        assert.equal(op.scaleX, 2);
        assert.equal(op.scaleY, 2);
      });
      // LayoutAnimation glide
      const layoutTree = (left) =>
        h(
          "View",
          {
            style: {
              width: 800,
              height: 600,
              flexDirection: "row",
              backgroundColor: "#0b0b0f",
            },
          },
          h("View", { style: { width: left, height: 100 } }),
          h("View", {
            style: { width: 100, height: 100, backgroundColor: "#00ff00" },
          }),
        );
      renderer.update(layoutTree(0));
      let layoutDone = false;
      renderer.animateNextLayout(
        { duration: 120, update: { type: "linear", property: "opacity" } },
        () => {
          layoutDone = true;
        },
      );
      renderer.update(layoutTree(200));
      await new Promise((resolve) => setTimeout(resolve, 60));
      check("P3 LayoutAnimation glides moved view", () => {
        const op = lastPresent().ops.find(
          (o) => o.type === "rect" && o.color === "#00ff00",
        );
        assert.ok(op && op.x > 0 && op.x < 200, "mid-glide x=" + (op && op.x));
      });
      await new Promise((resolve) => setTimeout(resolve, 160));
      check("P3 LayoutAnimation completes at target", () => {
        const op = lastPresent().ops.find(
          (o) => o.type === "rect" && o.color === "#00ff00",
        );
        assert.equal(op.x, 200);
        assert.equal(layoutDone, true);
      });
    }
  }

  // Paper UIManager mount APIs paint through the real tree.
  renderer.paperCreateView(7001, "RCTView", 1, {
    style: { width: 200, height: 100, backgroundColor: "#123456" },
  });
  renderer.paperCreateView(7002, "RCTView", 1, {
    style: { width: 40, height: 30, backgroundColor: "#abcdef" },
  });
  renderer.paperSetChildren(999999, [7001]);
  renderer.paperSetChildren(7001, [7002]);
  check("paper UIManager create/setChildren paints", () => {
    assert.ok(lastPresent().ops.some((o) => o.type === "rect" && o.color === "#abcdef"));
  });
  let paperBox = null;
  renderer.measureInstance(7002, (x, y, w, h, px, py) => {
    paperBox = [x, y, w, h, px, py];
  });
  check("paper UIManager measure by tag", () =>
    assert.deepEqual(paperBox.slice(2), [40, 30, 0, 0]),
  );
  renderer.paperUpdateView(7002, "RCTView", {
    style: { width: 50, height: 30, backgroundColor: "#fedcba" },
  });
  check("paper UIManager updateView repaints", () => {
    assert.ok(lastPresent().ops.some((o) => o.type === "rect" && o.color === "#fedcba"));
  });
  renderer.paperManageChildren(7001, [], [], [], [], [0]);
  check("paper UIManager manageChildren remove", () => {
    assert.ok(!renderer._paperInstancesByTag.has(7002));
    assert.ok(!lastPresent().ops.some((o) => o.color === "#fedcba"));
  });
  // Paint-time dynamic/platform colours: same marker, scheme
  // flip recolours on re-present with no style change.
  {
    const dynTree = () =>
      h(
        "View",
        { style: { width: 200, height: 100 } },
        h("View", {
          style: {
            width: 50,
            height: 20,
            backgroundColor: { dynamic: { light: "#12ab34", dark: "#0000ff" } },
          },
        }),
        h("View", {
          style: {
            width: 50,
            height: 20,
            backgroundColor: { semantic: ["systemBlue"] },
          },
        }),
      );
    Sevyn.colorScheme = "light";
    renderer.update(dynTree());
    check("paint-time dynamic colour light", () => {
      assert.ok(
        lastPresent().ops.some((o) => o.color === "#12ab34"),
        "dynamic light painted",
      );
      assert.ok(
        lastPresent().ops.some((o) => o.color === "#007aff"),
        "platform systemBlue light painted",
      );
    });
    Sevyn.colorScheme = "dark";
    await new Promise((resolve) => setTimeout(resolve, 1100));
    renderer.update(dynTree());
    check("paint-time dynamic colour dark after flip", () => {
      assert.ok(
        lastPresent().ops.some((o) => o.color === "#0000ff"),
        "dynamic dark painted",
      );
      assert.ok(
        lastPresent().ops.some((o) => o.color === "#0a84ff"),
        "platform systemBlue dark painted",
      );
    });
    Sevyn.colorScheme = "light";
  }

    // Track R: LayoutAnimation delete ghost + create scale
    {
      const tree = (show) =>
        h(
          "View",
          { style: { width: 800, height: 600, backgroundColor: "#0b0b0f" } },
          show
            ? h("View", {
                style: { width: 100, height: 100, backgroundColor: "#123456" },
              })
            : null,
        );
      renderer.update(tree(true));
      let deleteDone = false;
      renderer.animateNextLayout(
        { duration: 160, delete: { type: "linear", property: "opacity" } },
        () => {
          deleteDone = true;
        },
      );
      renderer.update(tree(false));
      await new Promise((resolve) => setTimeout(resolve, 70));
      check("Track R LayoutAnimation delete ghost fades", () => {
        const op = lastPresent().ops.find(
          (o) => o.type === "rect" && o.color === "#123456",
        );
        assert.ok(op, "ghost rect present mid-delete");
        assert.ok(op.opacity < 1 && op.opacity > 0, "ghost opacity " + op.opacity);
        assert.equal(op.nodeId, -1);
      });
      await new Promise((resolve) => setTimeout(resolve, 220));
      check("Track R LayoutAnimation delete ghost completes", () => {
        const op = lastPresent().ops.find(
          (o) => o.type === "rect" && o.color === "#123456",
        );
        assert.equal(op, undefined);
        assert.equal(deleteDone, true);
      });
    }
    // Track R: dashed border clipped to corner radii
    {
      renderer.update(
        h(
          "View",
          { style: { width: 800, height: 600, backgroundColor: "#0b0b0f" } },
          h("View", {
            style: {
              width: 120,
              height: 80,
              borderWidth: 3,
              borderColor: "#ff00ff",
              borderStyle: "dashed",
              borderRadius: 20,
            },
          }),
        ),
      );
      check("Track R dashed border corners clipped to radii", () => {
        const ops = lastPresent().ops;
        const clipAt = ops.findIndex(
          (o) => o.type === "pushClip" && o.radius === 20 && o.w === 120,
        );
        const dashAt = ops.findIndex(
          (o) => o.type === "rect" && o.color === "#ff00ff",
        );
        assert.ok(clipAt >= 0 && dashAt > clipAt, "clip before dash segments");
        assert.ok(
          ops.slice(dashAt).some((o) => o.type === "popClip"),
          "popClip after dashes",
        );
      });
    }
    // Track R: I18nManager RTL reaches Yoga root direction
    {
      const dirs = [];
      const origCalc = Sevyn.yogaCalculateLayout;
      Sevyn.yogaCalculateLayout = function (id, w, hh, dir) {
        dirs.push(dir);
        return origCalc.call(Sevyn, id, w, hh);
      };
      Sevyn.setStatus("i18n.rtl", "1");
      renderer.update(
        h("View", { style: { width: 800, height: 600, backgroundColor: "#0b0b0f" } }),
      );
      Sevyn.setStatus("i18n.rtl", "0");
      renderer.update(
        h("View", { style: { width: 800, height: 600, backgroundColor: "#0b0b0f" } }),
      );
      Sevyn.yogaCalculateLayout = origCalc;
      check("Track R i18n.rtl drives Yoga direction", () => {
        assert.ok(dirs.includes("rtl"), "rtl passed: " + dirs.join(","));
        assert.equal(dirs[dirs.length - 1], "ltr");
      });
    }
  console.log(`\n${passed} renderer checks passed`);
})();
