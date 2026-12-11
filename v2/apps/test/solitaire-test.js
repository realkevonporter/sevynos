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

console.log(`\nsolitaire units: ${passed} checks passed`);
