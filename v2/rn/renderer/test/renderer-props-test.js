"use strict";
// Wave A renderer prop-parity behavior tests (GAP-AUDIT §2/§9.4):
// onLayout, pointerEvents, hitSlop, scrollEnabled,
// keyboardShouldPersistTaps/DismissMode, Text numberOfLines/
// ellipsizeMode/textTransform, TextInput keyboardType/inputMode/
// maxLength/editable/autoCapitalize/autoCorrect/returnKeyType/
// defaultValue/onEndEditing/onKeyPress/blurOnSubmit + ref
// focus/blur/clear/isFocused, Pressable disabled/pressed/hover/
// delayLongPress, warn-once unknown documented props.
// Run: node test/renderer-props-test.js (from v2/rn/renderer)
const assert = require("node:assert/strict");

global.Sevyn = require("./mock-sevyn");
const React = require("react");
const renderer = require("../sevyn-renderer");
const { createElement: h } = React;

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lastPresent = () => Sevyn._presents[Sevyn._presents.length - 1];
// Simulate the host hit test: topmost op with a nodeId at (x,y).
function hitNodeId(x, y) {
  const ops = lastPresent().ops;
  for (let i = ops.length - 1; i >= 0; i--) {
    const o = ops[i];
    if (o.nodeId == null || o.nodeId < 0) continue;
    if (x >= o.x && x < o.x + o.w && y >= o.y && y < o.y + o.h) return o.nodeId;
  }
  return -1;
}
function pressAt(x, y) {
  Sevyn._handlers.pointer({
    type: "button",
    x,
    y,
    button: 1,
    pressed: true,
    nodeId: hitNodeId(x, y),
  });
}
function releaseAt(x, y) {
  Sevyn._handlers.pointer({ type: "button", x, y, button: 1, pressed: false });
}
function moveAt(x, y) {
  Sevyn._handlers.pointer({ type: "move", x, y });
}
function key(code, opts) {
  Sevyn._handlers.key(Object.assign({ key: code, pressed: true }, opts || {}));
}
const KEY = { enter: 28, backspace: 14, tab: 15, escape: 1, space: 57 };
const LETTER = {};
"qwertyuiop".split("").forEach((c, i) => (LETTER[c] = 16 + i));
"asdfghjkl".split("").forEach((c, i) => (LETTER[c] = 30 + i));
"zxcvbnm".split("").forEach((c, i) => (LETTER[c] = 44 + i));
"1234567890".split("").forEach((c, i) => (LETTER[c] = 2 + i));
LETTER["."] = 52;
LETTER["-"] = 12;
function typeText(text) {
  for (const ch of text) {
    if (ch === " ") key(KEY.space);
    else if (ch === "!") key(LETTER["1"], { shift: true });
    else if (LETTER[ch.toLowerCase()] != null)
      key(LETTER[ch.toLowerCase()], { shift: ch !== ch.toLowerCase() });
    else throw new Error("no keycode for " + ch);
  }
}
function root(children) {
  return h(
    "View",
    { style: { width: 800, height: 600, backgroundColor: "#000000" } },
    children,
  );
}
renderer.render(root(null), { width: 800, height: 600 });

async function main() {
  // ---------------------------------------------------------- onLayout
  {
    const layouts = [];
    const tree = (w) =>
      root(
        h("View", {
          testID: "box",
          onLayout: (e) => layouts.push(e.nativeEvent.layout),
          style: { width: w, height: 40, backgroundColor: "#111111" },
        }),
      );
    renderer.update(tree(100));
    check("onLayout fires on mount with RN layout shape", () => {
      assert.equal(layouts.length, 1);
      assert.deepEqual(layouts[0], { x: 0, y: 0, width: 100, height: 40 });
    });
    renderer.update(tree(100));
    check("onLayout does not refire for an unchanged box", () => {
      assert.equal(layouts.length, 1);
    });
    renderer.update(tree(160));
    check("onLayout refires when the box changes", () => {
      assert.equal(layouts.length, 2);
      assert.equal(layouts[1].width, 160);
    });
  }

  // ----------------------------------------------------- pointerEvents
  {
    const presses = [];
    renderer.update(
      root([
        h(
          "View",
          { key: "a", pointerEvents: "none", style: { width: 200, height: 60 } },
          h("Pressable", {
            onPress: () => presses.push("none-child"),
            style: { width: 100, height: 50, backgroundColor: "#222222" },
          }),
        ),
        h(
          "View",
          {
            key: "b",
            pointerEvents: "box-none",
            onPress: () => presses.push("box-none-self"),
            style: { width: 200, height: 60, backgroundColor: "#333333" },
          },
          h("Pressable", {
            onPress: () => presses.push("box-none-child"),
            style: { width: 100, height: 50, backgroundColor: "#444444" },
          }),
        ),
        h(
          "View",
          {
            key: "c",
            pointerEvents: "box-only",
            onPress: () => presses.push("box-only-self"),
            style: { width: 200, height: 60, backgroundColor: "#555555" },
          },
          h("Pressable", {
            onPress: () => presses.push("box-only-child"),
            style: { width: 100, height: 50, backgroundColor: "#666666" },
          }),
        ),
      ]),
    );
    pressAt(50, 25); // inside pointerEvents=none child
    releaseAt(50, 25);
    pressAt(50, 85); // box-none child (second row y=60..120)
    releaseAt(50, 85);
    pressAt(150, 85); // box-none self area
    releaseAt(150, 85);
    pressAt(50, 145); // box-only child area -> self wins
    releaseAt(50, 145);
    check("pointerEvents none/box-none/box-only gate hits", () => {
      assert.deepEqual(presses, ["box-none-child", "box-only-self"]);
    });
  }

  // ------------------------------------------------------------ hitSlop
  {
    const presses = [];
    renderer.update(
      root(
        h("Pressable", {
          onPress: () => presses.push("hit"),
          hitSlop: { top: 20, left: 20, bottom: 20, right: 20 },
          style: {
            width: 40,
            height: 40,
            position: "absolute",
            left: 100,
            top: 100,
            backgroundColor: "#222222",
          },
        }),
      ),
    );
    pressAt(90, 90); // 10px outside the box, inside hitSlop
    releaseAt(90, 90);
    pressAt(70, 70); // outside hitSlop
    releaseAt(70, 70);
    check("hitSlop expands the press area, not beyond", () => {
      assert.deepEqual(presses, ["hit"]);
    });
  }

  // ------------------------------------------- Pressable state machine
  {
    const events = [];
    renderer.update(
      root(
        h("Pressable", {
          onPressIn: () => events.push("in"),
          onPress: () => events.push("press"),
          onPressOut: () => events.push("out"),
          onHoverIn: () => events.push("hoverIn"),
          onHoverOut: () => events.push("hoverOut"),
          style: ({ pressed, hovered }) => ({
            width: 100,
            height: 50,
            backgroundColor: pressed ? "#ff0000" : hovered ? "#00ff00" : "#0000ff",
          }),
        }),
      ),
    );
    const bg = () =>
      lastPresent().ops.find((o) => o.type === "rect" && o.w === 100).color;
    check("Pressable style function: resting colour", () =>
      assert.equal(bg(), "#0000ff"),
    );
    moveAt(50, 25);
    check("hover fires onHoverIn + hovered style", () => {
      assert.deepEqual(events, ["hoverIn"]);
      assert.equal(bg(), "#00ff00");
    });
    pressAt(50, 25);
    check("press fires onPressIn then onPress, pressed style", () => {
      assert.deepEqual(events, ["hoverIn", "in", "press"]);
      assert.equal(bg(), "#ff0000");
    });
    releaseAt(50, 25);
    check("release fires onPressOut, pressed style clears", () => {
      assert.deepEqual(events, ["hoverIn", "in", "press", "out"]);
      assert.equal(bg(), "#00ff00");
    });
    moveAt(400, 400);
    check("leaving fires onHoverOut", () => {
      assert.equal(events[events.length - 1], "hoverOut");
      assert.equal(bg(), "#0000ff");
    });
  }
  {
    const events = [];
    renderer.update(
      root(
        h("Pressable", {
          disabled: true,
          onPressIn: () => events.push("in"),
          onPress: () => events.push("press"),
          style: { width: 100, height: 50, backgroundColor: "#222222" },
        }),
      ),
    );
    pressAt(50, 25);
    releaseAt(50, 25);
    key(KEY.tab);
    key(KEY.enter);
    check("disabled Pressable: no press, no keyboard activation", () => {
      assert.deepEqual(events, []);
    });
  }
  {
    const events = [];
    renderer.update(
      root(
        h("Pressable", {
          delayLongPress: 30,
          onLongPress: () => events.push("long"),
          onPress: () => events.push("press"),
          style: { width: 100, height: 50, backgroundColor: "#222222" },
        }),
      ),
    );
    pressAt(50, 25);
    await sleep(70);
    releaseAt(50, 25);
    check("delayLongPress fires onLongPress while held", () => {
      assert.deepEqual(events, ["press", "long"]);
    });
    events.length = 0;
    pressAt(50, 25);
    releaseAt(50, 25); // released before the delay
    await sleep(70);
    check("quick release cancels the long press", () => {
      assert.deepEqual(events, ["press"]);
    });
  }

  // --------------------------------------------------------------- Text
  {
    const textOps = () =>
      lastPresent()
        .ops.filter((o) => o.type === "text")
        .map((o) => o.text);
    const tree = (props, text) =>
      root(
        h(
          "View",
          { style: { width: 62, height: 100 } },
          h(
            "Text",
            Object.assign({ style: { fontSize: 10, color: "#fff", width: 62 } }, props),
            text,
          ),
        ),
      );
    renderer.update(tree({ numberOfLines: 1 }, "alpha beta gamma delta"));
    check("Text numberOfLines=1 ellipsizes tail", () => {
      const t = textOps().join("");
      assert.ok(t.endsWith("…") && t.startsWith("alpha"), t);
    });
    renderer.update(
      tree({ numberOfLines: 1, ellipsizeMode: "head" }, "alpha beta gamma delta"),
    );
    check("Text ellipsizeMode=head keeps the end", () => {
      const t = textOps().join("");
      assert.ok(t.startsWith("…") && t.endsWith("delta"), t);
    });
    renderer.update(
      tree({ numberOfLines: 1, ellipsizeMode: "middle" }, "alpha beta gamma delta"),
    );
    check("Text ellipsizeMode=middle keeps both ends", () => {
      const t = textOps().join("");
      assert.ok(t.includes("…") && t.startsWith("alp") && t.endsWith("lta"), t);
    });
    renderer.update(
      tree({ numberOfLines: 1, ellipsizeMode: "clip" }, "alpha beta gamma delta"),
    );
    check("Text ellipsizeMode=clip cuts without ellipsis", () => {
      const t = textOps().join("");
      assert.ok(!t.includes("…") && t.length < 22, t);
    });
    renderer.update(
      tree({ numberOfLines: 2 }, "one two three four five six seven eight"),
    );
    check("Text numberOfLines=2 caps at two lines with ellipsis", () => {
      const ops = textOps();
      assert.ok(ops.join("").endsWith("…"), ops.join("|"));
    });
    renderer.update(
      root(
        h(
          "Text",
          { style: { fontSize: 12, color: "#fff", textTransform: "uppercase" } },
          "hello sevyn",
        ),
      ),
    );
    check("Text textTransform uppercase paints transformed", () => {
      assert.ok(textOps().join("").includes("HELLO SEVYN"), textOps().join(""));
    });
    renderer.update(
      root(
        h(
          "Text",
          { style: { fontSize: 12, color: "#fff", textTransform: "capitalize" } },
          "hello sevyn os",
        ),
      ),
    );
    check("Text textTransform capitalize", () => {
      assert.ok(textOps().join("").includes("Hello Sevyn Os"), textOps().join(""));
    });
  }

  // ---------------------------------------------------------- TextInput
  function inputTree(props, ref) {
    return root(
      h(
        "TextInput",
        Object.assign(
          {
            ref,
            style: { width: 300, height: 40, fontSize: 14, color: "#fff" },
          },
          props,
        ),
      ),
    );
  }
  {
    // Uncontrolled defaultValue + ref handle + onChange/onKeyPress.
    const ref = React.createRef();
    const changes = [];
    const keys = [];
    renderer.update(
      inputTree(
        {
          defaultValue: "hi",
          onChangeText: (t) => changes.push(t),
          onChange: (e) => changes.push("change:" + e.nativeEvent.text),
          onKeyPress: (e) => keys.push(e.nativeEvent.key),
        },
        ref,
      ),
    );
    check("TextInput defaultValue paints uncontrolled", () => {
      assert.ok(lastPresent().ops.some((o) => o.type === "text" && o.text === "hi"));
    });
    ref.current.focus();
    check("TextInput ref focus/isFocused", () => {
      assert.equal(ref.current.isFocused(), true);
    });
    typeText("!");
    check("uncontrolled typing edits internal value + onChange", () => {
      assert.deepEqual(changes, ["hi!", "change:hi!"]);
      assert.deepEqual(keys, ["!"]);
      assert.ok(lastPresent().ops.some((o) => o.type === "text" && o.text === "hi!"));
    });
    ref.current.clear();
    check("TextInput ref clear empties + notifies", () => {
      assert.equal(changes[changes.length - 2], "");
    });
    const ended = [];
    renderer.update(
      inputTree(
        { defaultValue: "x", onEndEditing: (e) => ended.push(e.nativeEvent.text) },
        ref,
      ),
    );
    ref.current.focus();
    ref.current.blur();
    check("onEndEditing fires on blur with text; ref blur/isFocused", () => {
      assert.deepEqual(ended, [""]);
      assert.equal(ref.current.isFocused(), false);
    });
  }
  {
    // Controlled: keyboardType/maxLength/autoCapitalize/editable.
    let value = "";
    const set = (t) => {
      value = t;
      renderer.update(tree());
    };
    const tree = () =>
      inputTree({
        value,
        onChangeText: set,
        keyboardType: "number-pad",
        maxLength: 3,
        autoFocus: true,
      });
    renderer.update(tree());
    typeText("a1b2c34");
    check("keyboardType number-pad filters letters, maxLength caps", () => {
      assert.equal(value, "123");
    });
  }
  {
    let value = "";
    const tree = () =>
      inputTree({
        value,
        onChangeText: (t) => {
          value = t;
          renderer.update(tree());
        },
        inputMode: "decimal",
        autoFocus: true,
      });
    renderer.update(tree());
    typeText("1.2.3a");
    check("inputMode decimal allows one dot, filters letters", () => {
      assert.equal(value, "1.23");
    });
  }
  {
    let value = "";
    const tree = () =>
      inputTree({
        value,
        onChangeText: (t) => {
          value = t;
          renderer.update(tree());
        },
        autoCapitalize: "words",
        autoFocus: true,
      });
    renderer.update(tree());
    typeText("hello sevyn");
    check("autoCapitalize words capitalizes word starts", () => {
      assert.equal(value, "Hello Sevyn");
    });
  }
  {
    let value = "keep";
    renderer.update(
      inputTree({
        value,
        onChangeText: (t) => (value = t),
        editable: false,
        autoFocus: true,
      }),
    );
    typeText("x");
    key(KEY.backspace);
    check("editable=false blocks typing and backspace", () => {
      assert.equal(value, "keep");
    });
  }
  {
    const submits = [];
    const ref = React.createRef();
    renderer.update(
      inputTree(
        {
          value: "go",
          onChangeText: () => {},
          returnKeyType: "search",
          blurOnSubmit: true,
          onSubmitEditing: (e) => submits.push(e.nativeEvent),
        },
        ref,
      ),
    );
    ref.current.focus();
    key(KEY.enter);
    check("returnKeyType rides submit event; blurOnSubmit blurs", () => {
      assert.equal(submits.length, 1);
      assert.equal(submits[0].returnKeyType, "search");
      assert.equal(submits[0].text, "go");
      assert.equal(ref.current.isFocused(), false);
    });
  }
  {
    // Multiline submitBehavior + onContentSizeChange.
    const submits = [];
    const sizes = [];
    const ref = React.createRef();
    let value = "line";
    const tree = () =>
      root(
        h("TextInput", {
          ref,
          value,
          multiline: true,
          submitBehavior: "submit",
          onChangeText: (t) => {
            value = t;
            renderer.update(tree());
          },
          onSubmitEditing: () => submits.push("submit"),
          onContentSizeChange: (e) => sizes.push(e.nativeEvent.contentSize),
          style: { width: 200, height: 80, fontSize: 14, color: "#fff" },
        }),
      );
    renderer.update(tree());
    ref.current.focus();
    key(KEY.enter);
    check("multiline submitBehavior=submit submits instead of newline", () => {
      assert.deepEqual(submits, ["submit"]);
      assert.equal(value, "line");
      assert.ok(sizes.length >= 1 && sizes[0].height > 0);
    });
  }
  {
    renderer.update(
      inputTree({
        value: "",
        placeholder: "Search",
        placeholderTextColor: "#ff00ff",
        onChangeText: () => {},
      }),
    );
    check("placeholderTextColor paints the placeholder", () => {
      const op = lastPresent().ops.find((o) => o.type === "text" && o.text === "Search");
      assert.ok(op && op.color === "#ff00ff", JSON.stringify(op));
    });
  }

  // ---------------------------------------------------------- ScrollView
  {
    const scrolls = [];
    const ref = React.createRef();
    renderer.update(
      root(
        h(
          "ScrollView",
          {
            ref,
            scrollEnabled: false,
            onScroll: (e) => scrolls.push(e.nativeEvent.contentOffset.y),
            style: { width: 200, height: 100, backgroundColor: "#111111" },
          },
          h("View", { style: { width: 200, height: 400, backgroundColor: "#222222" } }),
        ),
      ),
    );
    Sevyn._handlers.scroll({ x: 50, y: 50, dx: 0, dy: 60 });
    check("scrollEnabled=false blocks the user scroll gesture", () => {
      assert.deepEqual(scrolls, []);
    });
    ref.current.scrollTo({ y: 120 });
    check("programmatic ref scrollTo still works when disabled", () => {
      assert.deepEqual(scrolls, [120]);
    });
    ref.current.scrollToEnd();
    check("ref scrollToEnd reaches the content end", () => {
      assert.equal(scrolls[scrolls.length - 1], 300);
    });
    // flashScrollIndicators shows the thumb even when hidden.
    renderer.update(
      root(
        h(
          "ScrollView",
          {
            ref,
            showsVerticalScrollIndicator: false,
            style: { width: 200, height: 100, backgroundColor: "#111111" },
          },
          h("View", { style: { width: 200, height: 400, backgroundColor: "#222222" } }),
        ),
      ),
    );
    const thumbOps = () =>
      lastPresent().ops.filter((o) => o.type === "rect" && o.color === "#8e8e9388");
    assert.equal(thumbOps().length, 0);
    ref.current.flashScrollIndicators();
    check("flashScrollIndicators paints the hidden thumb", () => {
      assert.equal(thumbOps().length, 1);
    });
  }
  {
    // keyboardShouldPersistTaps + keyboardDismissMode.
    const setup = (mode, dismiss) => {
      const ref = React.createRef();
      const presses = [];
      renderer.update(
        root([
          h("TextInput", {
            key: "in",
            ref,
            value: "q",
            onChangeText: () => {},
            style: { width: 200, height: 40, fontSize: 14, color: "#fff" },
          }),
          h(
            "ScrollView",
            {
              key: "sv",
              keyboardShouldPersistTaps: mode,
              keyboardDismissMode: dismiss,
              style: { width: 200, height: 100, backgroundColor: "#111111" },
            },
            h("Pressable", {
              onPress: () => presses.push("row"),
              style: { width: 200, height: 50, backgroundColor: "#222222" },
            }),
            h("View", { style: { width: 200, height: 300, backgroundColor: "#333333" } }),
          ),
        ]),
      );
      ref.current.focus();
      return { ref, presses };
    };
    let s = setup("always");
    pressAt(50, 65); // row inside ScrollView (input 40 + row)
    releaseAt(50, 65);
    check("keyboardShouldPersistTaps=always: tap lands, field keeps focus", () => {
      assert.deepEqual(s.presses, ["row"]);
      assert.equal(s.ref.current.isFocused(), true);
    });
    s = setup("never");
    pressAt(50, 65);
    releaseAt(50, 65);
    check("keyboardShouldPersistTaps=never: tap swallowed, field blurs", () => {
      assert.deepEqual(s.presses, []);
      assert.equal(s.ref.current.isFocused(), false);
    });
    s = setup("handled");
    pressAt(50, 65);
    releaseAt(50, 65);
    check("keyboardShouldPersistTaps=handled: handled tap keeps focus", () => {
      assert.deepEqual(s.presses, ["row"]);
      assert.equal(s.ref.current.isFocused(), true);
    });
    s = setup(undefined, "on-drag");
    Sevyn._handlers.scroll({ x: 50, y: 80, dx: 0, dy: 40 });
    check("keyboardDismissMode=on-drag blurs on scroll gesture", () => {
      assert.equal(s.ref.current.isFocused(), false);
    });
  }

  // ------------------------------------------------- warn-once unknown
  {
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (m) => warnings.push(String(m));
    renderer._resetPropWarnings();
    try {
      const tree = () =>
        root([
          h(
            "Text",
            { key: "t", adjustsFontSizeToFit: true, style: { fontSize: 12 } },
            "x",
          ),
          h(
            "ScrollView",
            { key: "s", zoomScale: 2, style: { width: 100, height: 100 } },
            h("View", { style: { width: 100, height: 200 } }),
          ),
          h("TextInput", {
            key: "i",
            value: "",
            autoCorrect: true,
            onChangeText: () => {},
            style: { width: 100, height: 30 },
          }),
        ]);
      renderer.update(tree());
      renderer.update(tree());
    } finally {
      console.warn = origWarn;
    }
    check("unknown documented props warn once in dev", () => {
      const joined = warnings.join("\n");
      assert.equal(
        warnings.filter((w) => w.includes("adjustsFontSizeToFit")).length,
        1,
        joined,
      );
      assert.equal(warnings.filter((w) => w.includes("zoomScale")).length, 1, joined);
      assert.equal(warnings.filter((w) => w.includes("autoCorrect")).length, 1, joined);
    });
  }

  console.log("\n" + passed + " Wave A renderer prop checks passed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
