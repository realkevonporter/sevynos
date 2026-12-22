"use strict";
// Unit tests for the Solitaire pure game logic (v2/apps/src/solitaire.ts).
//
// The module is bundled with esbuild (zero new deps) into a temp
// CommonJS file and driven with node:assert.
//
// Run: node test/solitaire-test.js   (from v2/apps, after install)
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-solitaire-test-"));
const entry = path.join(tmpDir, "entry.mjs");
const bundle = path.join(tmpDir, "bundle.cjs");
fs.writeFileSync(
  entry,
  "export * as sol from " +
    JSON.stringify(path.join(__dirname, "..", "src", "solitaire.ts")) +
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
const { sol } = require(bundle);

function card(suit, rank, faceUp = true) {
  return { id: sol.cardId(suit, rank), suit, rank, faceUp };
}

// A fixed state for move tests: 3♠ on the waste, K♥ on top of
// column 0 (over Q♠), Q♦ on column 1, empty column 2, and the
// spade foundation holding A♠ 2♠.
function fixedState() {
  return {
    stock: [],
    waste: [card("S", 3)],
    foundations: [[card("S", 1), card("S", 2)], [], [], []],
    tableau: [[card("S", 12, false), card("H", 13)], [card("D", 12)], [], [], [], [], []],
  };
}

check("newGame: 28 tableau / 24 stock, all 52 unique", () => {
  const game = sol.newGame(42);
  assert.equal(
    game.tableau.reduce((n, pile) => n + pile.length, 0),
    28,
  );
  assert.equal(game.stock.length, 24);
  assert.equal(game.waste.length, 0);
  assert.deepEqual(
    game.tableau.map((pile) => pile.length),
    [1, 2, 3, 4, 5, 6, 7],
  );
  assert.deepEqual(
    game.foundations.map((pile) => pile.length),
    [0, 0, 0, 0],
  );
  const ids = new Set();
  for (const pile of game.tableau) for (const c of pile) ids.add(c.id);
  for (const c of game.stock) ids.add(c.id);
  assert.equal(ids.size, 52);
  // Only the top card of each column is face-up.
  for (const pile of game.tableau) {
    for (let i = 0; i < pile.length - 1; i++) assert.equal(pile[i].faceUp, false);
    assert.equal(pile[pile.length - 1].faceUp, true);
  }
  for (const c of game.stock) assert.equal(c.faceUp, false);
});

check("newGame: same seed deals the same game", () => {
  assert.deepEqual(sol.newGame(7), sol.newGame(7));
  assert.notDeepEqual(sol.newGame(7), sol.newGame(8));
});

check("labels: rankLabel / suitSymbol / cardLabel / cardColor", () => {
  assert.equal(sol.rankLabel(1), "A");
  assert.equal(sol.rankLabel(10), "10");
  assert.equal(sol.rankLabel(11), "J");
  assert.equal(sol.rankLabel(12), "Q");
  assert.equal(sol.rankLabel(13), "K");
  assert.equal(sol.suitSymbol("S"), "♠");
  assert.equal(sol.suitSymbol("H"), "♥");
  assert.equal(sol.suitSymbol("D"), "♦");
  assert.equal(sol.suitSymbol("C"), "♣");
  assert.equal(sol.cardLabel(card("H", 10)), "10♥");
  assert.equal(sol.cardLabel(card("S", 1)), "A♠");
  assert.equal(sol.cardColor(card("H", 5)), "#dc2626");
  assert.equal(sol.cardColor(card("D", 5)), "#dc2626");
  assert.equal(sol.cardColor(card("S", 5)), "#111827");
  assert.equal(sol.cardColor(card("C", 5)), "#111827");
  assert.equal(sol.isRed(card("H", 5)), true);
  assert.equal(sol.isRed(card("C", 5)), false);
});

check("foundation: A starts, then same suit ascending only", () => {
  assert.equal(sol.canMoveToFoundation(card("S", 1), []), true);
  assert.equal(sol.canMoveToFoundation(card("H", 1), []), true);
  assert.equal(sol.canMoveToFoundation(card("S", 2), []), false);
  const pile = [card("S", 1), card("S", 2)];
  assert.equal(sol.canMoveToFoundation(card("S", 3), pile), true);
  assert.equal(sol.canMoveToFoundation(card("H", 3), pile), false);
  assert.equal(sol.canMoveToFoundation(card("S", 4), pile), false);
  assert.equal(sol.canMoveToFoundation(card("S", 2), pile), false);
});

check("tableau: alternating colours descending, K to empty only", () => {
  assert.equal(sol.canMoveToTableau([card("H", 13)], []), true);
  assert.equal(sol.canMoveToTableau([card("S", 12)], []), false);
  assert.equal(sol.canMoveToTableau([], []), false);
  assert.equal(sol.canMoveToTableau([card("H", 12)], [card("S", 13)]), true);
  assert.equal(sol.canMoveToTableau([card("S", 12)], [card("S", 13)]), false);
  assert.equal(sol.canMoveToTableau([card("H", 11)], [card("S", 13)]), false);
  assert.equal(sol.canMoveToTableau([card("H", 13)], [card("S", 13)]), false);
});

check("moveCards: waste 3♠ to its foundation", () => {
  const game = fixedState();
  const next = sol.moveCards(
    game,
    { kind: "waste" },
    { kind: "foundation", index: 0 },
    1,
  );
  assert.ok(next);
  assert.equal(next.waste.length, 0);
  assert.equal(next.foundations[0].length, 3);
  assert.equal(next.foundations[0][2].id, "3S");
  assert.equal(sol.cardCount(next), sol.cardCount(game));
});

check("moveCards: wrong suit / wrong rank to a foundation refused", () => {
  // 4♠ on the waste, spade foundation holding A♠ 2♠.
  const game = {
    stock: [],
    waste: [card("S", 4)],
    foundations: [[card("S", 1), card("S", 2)], [], [], []],
    tableau: [[], [], [], [], [], [], []],
  };
  // 4♠ onto the empty hearts foundation: wrong suit.
  assert.equal(
    sol.moveCards(game, { kind: "waste" }, { kind: "foundation", index: 1 }, 1),
    null,
  );
  // 4♠ onto the spade foundation holding A♠ 2♠: needs 3♠.
  assert.equal(
    sol.moveCards(game, { kind: "waste" }, { kind: "foundation", index: 0 }, 1),
    null,
  );
});

check("moveCards: tableau run moves and flips the exposed card", () => {
  const game = fixedState();
  // K♥ (column 0, over face-down Q♠) onto empty column 2.
  const next = sol.moveCards(
    game,
    { kind: "tableau", column: 0, index: 1 },
    { kind: "tableau", column: 2 },
    1,
  );
  assert.ok(next);
  assert.equal(next.tableau[2].length, 1);
  assert.equal(next.tableau[2][0].id, "KH");
  assert.equal(next.tableau[0].length, 1);
  assert.equal(next.tableau[0][0].faceUp, true);
  assert.equal(next.tableau[0][0].id, "QS");
});

check("moveCards: non-K to an empty column refused", () => {
  const game = fixedState();
  assert.equal(
    sol.moveCards(
      game,
      { kind: "tableau", column: 1, index: 0 },
      { kind: "tableau", column: 2 },
      1,
    ),
    null,
  );
});

check("moveCards: same-colour / wrong-rank tableau moves refused", () => {
  const game = fixedState();
  // Q♦ (red) onto K♥ (red): same colour.
  assert.equal(
    sol.moveCards(
      game,
      { kind: "tableau", column: 1, index: 0 },
      { kind: "tableau", column: 0 },
      1,
    ),
    null,
  );
  // K♥ onto Q♦: ascending, not descending.
  assert.equal(
    sol.moveCards(
      game,
      { kind: "tableau", column: 0, index: 1 },
      { kind: "tableau", column: 1 },
      1,
    ),
    null,
  );
});

check("moveCards: returns a new state and does not mutate the input", () => {
  const game = fixedState();
  const before = JSON.stringify(game);
  const next = sol.moveCards(
    game,
    { kind: "waste" },
    { kind: "foundation", index: 0 },
    1,
  );
  assert.ok(next);
  assert.notEqual(next, game);
  assert.notEqual(next.foundations[0], game.foundations[0]);
  assert.equal(JSON.stringify(game), before);
  // A refused move leaves the input untouched too.
  assert.equal(
    sol.moveCards(game, { kind: "waste" }, { kind: "foundation", index: 1 }, 1),
    null,
  );
  assert.equal(JSON.stringify(game), before);
});

check("moveCards: face-down cards cannot move", () => {
  const game = fixedState();
  assert.equal(
    sol.moveCards(
      game,
      { kind: "tableau", column: 0, index: 0 },
      { kind: "tableau", column: 2 },
      2,
    ),
    null,
  );
});

check("drawFromStock: draws one face-up, then recycles the waste", () => {
  let game = {
    stock: [card("C", 5, false), card("D", 7, false)],
    waste: [],
    foundations: [[], [], [], []],
    tableau: [[], [], [], [], [], [], []],
  };
  game = sol.drawFromStock(game);
  assert.equal(game.stock.length, 1);
  assert.equal(game.waste.length, 1);
  assert.equal(game.waste[0].id, "7D");
  assert.equal(game.waste[0].faceUp, true);
  game = sol.drawFromStock(game);
  assert.equal(game.stock.length, 0);
  assert.deepEqual(
    game.waste.map((c) => c.id),
    ["7D", "5C"],
  );
  // Stock empty: the waste recycles face-down, draw order repeats.
  game = sol.drawFromStock(game);
  assert.equal(game.waste.length, 0);
  assert.equal(game.stock.length, 2);
  assert.equal(game.stock[0].faceUp, false);
  game = sol.drawFromStock(game);
  assert.equal(game.waste[0].id, "7D");
});

check("isWon: only a full set of foundations wins", () => {
  const full = (suit) => {
    const pile = [];
    for (let rank = 1; rank <= 13; rank++) pile.push(card(suit, rank));
    return pile;
  };
  const won = {
    stock: [],
    waste: [],
    foundations: [full("S"), full("H"), full("D"), full("C")],
    tableau: [[], [], [], [], [], [], []],
  };
  assert.equal(sol.isWon(won), true);
  const near = {
    ...won,
    foundations: [full("S"), full("H"), full("D"), full("C").slice(0, 12)],
  };
  assert.equal(sol.isWon(near), false);
  assert.equal(sol.isWon(sol.newGame(1)), false);
});

// --- Drag-and-drop / stack depth / sounds (2026-12-11 upgrade) ---
// Window 800x500 (the app default): stock at x16, waste x120,
// foundations right-aligned from x376, tableau columns pitch 112
// from x16, top row y52, tableau y172.

check("movingCards: waste/foundation/tableau runs, face-down refused", () => {
  const game = fixedState();
  assert.deepEqual(
    sol.movingCards(game, { kind: "waste" }).map((c) => c.id),
    ["3S"],
  );
  assert.deepEqual(
    sol.movingCards(game, { kind: "foundation", index: 0 }).map((c) => c.id),
    ["2S"],
  );
  assert.deepEqual(
    sol.movingCards(game, { kind: "tableau", column: 0, index: 1 }).map((c) => c.id),
    ["KH"],
  );
  assert.equal(sol.movingCards(game, { kind: "tableau", column: 0, index: 0 }), null);
  assert.equal(sol.movingCards(game, { kind: "tableau", column: 2, index: 0 }), null);
  assert.equal(sol.movingCards(game, { kind: "foundation", index: 1 }), null);
});

check("validDropTargets: only legal piles glow", () => {
  const game = fixedState();
  // Waste 3S: onto the spade foundation (A,2) and onto Q♦? No —
  // 3 needs a red 4. Only the foundation.
  assert.deepEqual(sol.validDropTargets(game, { kind: "waste" }), [
    { kind: "foundation", index: 0 },
  ]);
  // K♥: every empty column (2-6).
  assert.deepEqual(
    sol.validDropTargets(game, { kind: "tableau", column: 0, index: 1 }),
    [2, 3, 4, 5, 6].map((column) => ({ kind: "tableau", column })),
  );
  // Q♦: nowhere — K♥ is the same colour, empty columns need a King.
  assert.deepEqual(
    sol.validDropTargets(game, { kind: "tableau", column: 1, index: 0 }),
    [],
  );
  assert.equal(
    sol.canDrop(game, { kind: "waste" }, { kind: "tableau", column: 1 }),
    false,
  );
});

check("pileCounts: stock/waste/foundation/face-down depths", () => {
  const game = sol.newGame(42);
  const counts = sol.pileCounts(game);
  assert.equal(counts.stock, 24);
  assert.equal(counts.waste, 0);
  assert.deepEqual(counts.foundations, [0, 0, 0, 0]);
  assert.deepEqual(counts.tableauFaceDown, [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(counts.tableauTotal, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(sol.faceDownCount(fixedState().tableau[0]), 1);
});

check("tableLayout: stock/waste/foundations/tableau rects", () => {
  const layout = sol.tableLayout(fixedState(), 800, 500);
  assert.deepEqual(layout.stock, { x: 16, y: 52, width: 96, height: 112 });
  assert.equal(layout.waste.x, 120);
  assert.equal(layout.foundations[0].x, 376);
  assert.equal(layout.foundations[3].x, 688);
  assert.equal(layout.tableau[0].x, 16);
  assert.equal(layout.tableau[0].y, 172);
  assert.equal(layout.tableau[6].x, 688);
  assert.equal(layout.tableau[2].height, 112);
});

check("drag: press below threshold is a click, past it a drag", () => {
  const game = fixedState();
  let session = sol.beginDrag(game, { kind: "waste" }, 150, 100, 800, 500);
  assert.ok(session);
  assert.equal(session.dragging, false);
  session = sol.updateDrag(session, 152, 102);
  assert.equal(session.dragging, false);
  assert.deepEqual(sol.resolveDrop(game, session, 800, 500), { kind: "click" });
  session = sol.updateDrag(session, 200, 100);
  assert.equal(session.dragging, true);
  // Offset preserved: the card does not jump to the pointer.
  assert.deepEqual(sol.dragRect(session), { x: 170, y: 52, width: 96, height: 112 });
  assert.equal(
    sol.beginDrag(game, { kind: "tableau", column: 0, index: 0 }, 20, 180, 800, 500),
    null,
  );
});

check("drag: waste card dropped on its foundation moves", () => {
  const game = fixedState();
  let session = sol.beginDrag(game, { kind: "waste" }, 168, 108, 800, 500);
  // Drag to the spade foundation centre (424, 108).
  session = sol.updateDrag(session, 424, 108);
  const outcome = sol.resolveDrop(game, session, 800, 500);
  assert.equal(outcome.kind, "moved");
  assert.deepEqual(outcome.to, { kind: "foundation", index: 0 });
  assert.equal(outcome.state.foundations[0].length, 3);
  assert.equal(outcome.state.waste.length, 0);
  assert.equal(outcome.flipped, false);
  assert.equal(sol.cardCount(outcome.state), sol.cardCount(game));
});

check("drag: tableau stack moves as a run and flips the exposed card", () => {
  const game = {
    stock: [],
    waste: [],
    foundations: [[], [], [], []],
    tableau: [
      [card("C", 9, false), card("H", 12), card("S", 11)],
      [card("S", 13)],
      [],
      [],
      [],
      [],
      [],
    ],
  };
  let session = sol.beginDrag(
    game,
    { kind: "tableau", column: 0, index: 1 },
    64,
    220,
    800,
    500,
  );
  assert.deepEqual(
    session.cards.map((c) => c.id),
    ["QH", "JS"],
  );
  session = sol.updateDrag(session, 176, 228);
  const outcome = sol.resolveDrop(game, session, 800, 500);
  assert.equal(outcome.kind, "moved");
  assert.deepEqual(outcome.to, { kind: "tableau", column: 1 });
  assert.deepEqual(
    outcome.state.tableau[1].map((c) => c.id),
    ["KS", "QH", "JS"],
  );
  assert.equal(outcome.state.tableau[0][0].faceUp, true);
  assert.equal(outcome.flipped, true);
});

check("drag: invalid drop snaps back to the origin", () => {
  const game = fixedState();
  let session = sol.beginDrag(game, { kind: "waste" }, 168, 108, 800, 500);
  // Over Q♦ (column 1) — 3S cannot land there.
  session = sol.updateDrag(session, 176, 228);
  const outcome = sol.resolveDrop(game, session, 800, 500);
  assert.equal(outcome.kind, "snapback");
  assert.deepEqual(outcome.to, { x: 120, y: 52, width: 96, height: 112 });
  // A corner brush (< 1/5 card overlap) is not a drop either.
  let brush = sol.beginDrag(game, { kind: "waste" }, 168, 108, 800, 500);
  brush = sol.updateDrag(brush, 340, 108);
  assert.equal(sol.resolveDrop(game, brush, 800, 500).kind, "snapback");
});

check("snapBackPosition: eases out from drop point to origin", () => {
  const from = { x: 400, y: 300, width: 96, height: 112 };
  const to = { x: 120, y: 52, width: 96, height: 112 };
  assert.deepEqual(sol.snapBackPosition(from, to, 0), { x: 400, y: 300 });
  assert.deepEqual(sol.snapBackPosition(from, to, 1), { x: 120, y: 52 });
  const mid = sol.snapBackPosition(from, to, 0.5);
  assert.ok(mid.x < 260 && mid.x > 120, "ease-out covers most distance early");
  assert.deepEqual(sol.snapBackPosition(from, to, 2), { x: 120, y: 52 });
});

check("sounds: bundled asset paths for every effect", () => {
  for (const name of ["pickup", "drop", "flip", "snapback", "shuffle", "win"]) {
    assert.equal(
      sol.soundAssetPath(name),
      "/var/lib/sevyn/apps/solitaire/assets/sounds/" + name + ".wav",
    );
  }
});

check("foundationTargetFor: eligible top cards only", () => {
  const game = fixedState(); // waste 3S, spade foundation A,2 ; tableau KH top, QD top
  assert.equal(sol.foundationTargetFor(game, { kind: "waste" }), 0);
  assert.equal(
    sol.foundationTargetFor(game, { kind: "tableau", column: 0, index: 1 }),
    null,
  ); // KH needs QH first
  assert.equal(
    sol.foundationTargetFor(game, { kind: "tableau", column: 0, index: 0 }),
    null,
  ); // not top
  assert.equal(sol.foundationTargetFor(game, { kind: "foundation", index: 0 }), null);
  const ace = {
    stock: [],
    waste: [card("H", 1)],
    foundations: [[], [], [], []],
    tableau: [[], [], [], [], [], [], []],
  };
  assert.equal(sol.foundationTargetFor(ace, { kind: "waste" }), 1);
});

check("hasAnyMove/isLost: dead game detected, live game not", () => {
  const dead = {
    stock: [],
    waste: [card("S", 5)],
    foundations: [[], [], [], []],
    tableau: [[card("H", 5)], [card("D", 5)], [], [], [], [], []],
  };
  // 5S waste cannot move (needs 6 red / 4S foundation); 5H/5D need 6 black; empty cols need Kings.
  assert.equal(sol.hasAnyMove(dead), false);
  assert.equal(sol.isLost(dead), true);
  assert.equal(sol.isLost(fixedState()), false);
  const stockSaves = { ...dead, stock: [card("S", 1, false)] };
  assert.equal(sol.hasAnyMove(stockSaves), true); // AS surfaces and goes to its foundation
  const won = {
    stock: [],
    waste: [],
    foundations: [1, 2, 3, 4].map(() =>
      Array.from({ length: 13 }, (_, i) => card("S", i + 1)),
    ),
    tableau: [[], [], [], [], [], [], []],
  };
  assert.equal(sol.isLost(won), false);
});

check("pipLayout: traditional counts and flipped bottom pips", () => {
  for (let r = 2; r <= 10; r++) assert.equal(sol.pipLayout(r).length, r);
  assert.equal(sol.pipLayout(1).length, 0);
  assert.ok(sol.pipLayout(10).some((p) => p.flipped));
  assert.ok(sol.pipLayout(7).every((p) => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1));
});

check("fly/shake/celebration animation helpers", () => {
  const from = { x: 0, y: 0, width: 96, height: 112 };
  const to = { x: 300, y: 0, width: 96, height: 112 };
  assert.deepEqual(sol.flyPosition(from, to, 1), { x: 300, y: 0 });
  assert.equal(sol.shakeOffset(0), 0);
  assert.equal(sol.shakeOffset(1), 0);
  assert.ok(Math.abs(sol.shakeOffset(0.25)) > 0);
  const c = sol.celebrationPosition(3, 0.5, 800, 500);
  assert.ok(c.x >= 0 && c.x <= 800 && c.y > -112 && c.y < 500);
});

check("card art: PNG assets, one Image per card, render budget", () => {
  // 52 faces + back pre-rendered @3x; the app must never go back
  // to live SVG card art (250-400 Fabric Views/card = freeze).
  const cardsDir = path.join(__dirname, "..", "assets", "solitaire", "cards");
  const pngs = fs.readdirSync(cardsDir).filter((n) => n.endsWith(".png"));
  assert.equal(pngs.length, 53);
  for (const suit of ["S", "H", "D", "C"])
    for (let r = 1; r <= 13; r++)
      assert.ok(pngs.includes(sol.cardId(suit, r) + ".png"), sol.cardId(suit, r));
  assert.ok(pngs.includes("back.png"));
  for (const name of pngs) {
    const buf = fs.readFileSync(path.join(cardsDir, name));
    assert.equal(buf.readUInt32BE(16), 288, name + " width @3x");
    assert.equal(buf.readUInt32BE(20), 336, name + " height @3x");
  }
  assert.equal(
    sol.cardImagePath(card("S", 13)),
    "/var/lib/sevyn/apps/solitaire/assets/cards/KS.png",
  );
  assert.equal(
    sol.cardBackImagePath(),
    "/var/lib/sevyn/apps/solitaire/assets/cards/back.png",
  );
  assert.ok(sol.CARD_RENDER_NODE_BUDGET <= 4);
  const ui = fs.readFileSync(path.join(__dirname, "..", "src", "Solitaire.tsx"), "utf8");
  assert.ok(!ui.includes("react-native-svg"), "no live SVG card art");
  assert.ok(ui.includes("React.memo"), "memoized card/board components");
  assert.ok(ui.includes("useFrameClock"), "overlays own their frame clocks");
  // Opening board node estimate: 29 visible cards x budget + chrome
  // must stay two orders of magnitude under the 5,000+ SVG board.
  assert.ok(29 * sol.CARD_RENDER_NODE_BUDGET + 60 < 200);
});

console.log(`\nsolitaire units: ${passed} checks passed`);
