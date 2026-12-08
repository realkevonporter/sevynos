// SevynOS v2 — Klondike Solitaire: pure game logic (no React).
//
// Every function is pure: it takes a GameState and returns a NEW
// GameState, never mutating its input. The UI (Solitaire.tsx) holds
// the state in useState and calls these from event handlers only.

export type Suit = "S" | "H" | "D" | "C";

export interface Card {
  id: string;
  suit: Suit;
  /** 1 = Ace, 11 = Jack, 12 = Queen, 13 = King. */
  rank: number;
  faceUp: boolean;
}

export interface GameState {
  stock: Card[];
  waste: Card[];
  /** Four foundations, by suit order S, H, D, C. */
  foundations: Card[][];
  /** Seven tableau columns. */
  tableau: Card[][];
}

export const SUITS: Suit[] = ["S", "H", "D", "C"];

/** Seeded PRNG (mulberry32) so a deal is reproducible from a seed. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function cardId(suit: Suit, rank: number): string {
  return rankLabel(rank) + suit;
}

export function rankLabel(rank: number): string {
  if (rank === 1) return "A";
  if (rank === 11) return "J";
  if (rank === 12) return "Q";
  if (rank === 13) return "K";
  return String(rank);
}

export function suitSymbol(suit: Suit): string {
  if (suit === "S") return "♠";
  if (suit === "H") return "♥";
  if (suit === "D") return "♦";
  return "♣";
}

export function isRed(card: Card): boolean {
  return card.suit === "H" || card.suit === "D";
}

export function cardColor(card: Card): string {
  return isRed(card) ? "#dc2626" : "#111827";
}

/** "A♠", "10♥" — the label the UI renders and the e2e harness taps. */
export function cardLabel(card: Card): string {
  return rankLabel(card.rank) + suitSymbol(card.suit);
}

function fullDeck(): Card[] {
  const deck: Card[] = [];
  for (const suit of SUITS) {
    for (let rank = 1; rank <= 13; rank++) {
      deck.push({ id: cardId(suit, rank), suit, rank, faceUp: false });
    }
  }
  return deck;
}

function shuffle<T>(items: T[], rand: () => number): T[] {
  const arr = items.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

/**
 * A fresh Klondike deal: 28 cards in the tableau (column i holds
 * i+1 cards, only the top one face-up), 24 in the stock, empty
 * waste and foundations. `seed` defaults to a time-based seed; pass
 * one for a reproducible deal.
 */
export function newGame(seed?: number): GameState {
  const rand = mulberry32(seed === undefined ? (Date.now() % 2147483647) + 1 : seed);
  const deck = shuffle(fullDeck(), rand);
  const tableau: Card[][] = [[], [], [], [], [], [], []];
  let at = 0;
  for (let col = 0; col < 7; col++) {
    for (let row = 0; row <= col; row++) {
      const card = deck[at++];
      tableau[col].push({ ...card, faceUp: row === col });
    }
  }
  const stock = deck.slice(at).map((card) => ({ ...card, faceUp: false }));
  return {
    stock,
    waste: [],
    foundations: [[], [], [], []],
    tableau,
  };
}

/** The top card of a pile, or undefined when the pile is empty. */
export function topCard(pile: Card[]): Card | undefined {
  return pile[pile.length - 1];
}

/** A card may start a foundation only as an Ace, on its own suit. */
export function canMoveToFoundation(card: Card, pile: Card[]): boolean {
  const top = topCard(pile);
  if (!top) return card.rank === 1;
  return card.suit === top.suit && card.rank === top.rank + 1;
}

/**
 * A run of cards may land on a tableau pile when its first card is
 * a King onto an empty column, or one rank below the pile's top
 * card and of the opposite colour.
 */
export function canMoveToTableau(cards: Card[], pile: Card[]): boolean {
  if (cards.length === 0) return false;
  const first = cards[0];
  const top = topCard(pile);
  if (!top) return first.rank === 13;
  return first.rank === top.rank - 1 && isRed(first) !== isRed(top);
}

export type MoveFrom =
  | { kind: "waste" }
  | { kind: "tableau"; column: number; index: number }
  | { kind: "foundation"; index: number };

export type MoveTo =
  { kind: "foundation"; index: number } | { kind: "tableau"; column: number };

/**
 * Move `count` cards from `from` to `to`, returning a NEW state, or
 * null when the move is illegal. The moved run is taken from the
 * top of a tableau column (starting at `index`), the top of the
 * waste, or the top of a foundation. A tableau column that loses
 * its top card flips the newly exposed card face-up.
 */
export function moveCards(
  state: GameState,
  from: MoveFrom,
  to: MoveTo,
  count: number,
): GameState | null {
  if (count < 1) return null;

  // Take the moving run (a copy — never the state's own cards).
  let moving: Card[];
  if (from.kind === "waste") {
    if (count !== 1 || state.waste.length < 1) return null;
    moving = [state.waste[state.waste.length - 1]];
  } else if (from.kind === "foundation") {
    if (count !== 1) return null;
    const pile = state.foundations[from.index];
    if (!pile || pile.length < 1) return null;
    moving = [pile[pile.length - 1]];
  } else {
    const pile = state.tableau[from.column];
    if (!pile || from.index < 0 || from.index >= pile.length) return null;
    if (pile.length - from.index !== count) return null;
    // Every moved card must be face-up.
    for (let i = from.index; i < pile.length; i++) {
      if (!pile[i].faceUp) return null;
    }
    moving = pile.slice(from.index);
  }

  // Legality: foundations take one card of the matching suit in
  // sequence; tableau takes a run descending in alternating colour
  // (a King alone onto an empty column).
  if (to.kind === "foundation") {
    if (count !== 1) return null;
    const pile = state.foundations[to.index];
    if (!pile) return null;
    if (moving[0].suit !== SUITS[to.index]) return null;
    if (!canMoveToFoundation(moving[0], pile)) return null;
  } else {
    const pile = state.tableau[to.column];
    if (!pile) return null;
    if (from.kind === "tableau" && from.column === to.column) return null;
    if (!canMoveToTableau(moving, pile)) return null;
  }

  // Build the new state: copy every pile, remove the run, append it.
  const next: GameState = {
    stock: state.stock.slice(),
    waste: state.waste.slice(),
    foundations: state.foundations.map((pile) => pile.slice()),
    tableau: state.tableau.map((pile) => pile.slice()),
  };
  if (from.kind === "waste") {
    next.waste.pop();
  } else if (from.kind === "foundation") {
    next.foundations[from.index].pop();
  } else {
    const pile = next.tableau[from.column];
    pile.length = from.index;
    const exposed = topCard(pile);
    if (exposed && !exposed.faceUp) {
      pile[pile.length - 1] = { ...exposed, faceUp: true };
    }
  }
  if (to.kind === "foundation") {
    next.foundations[to.index].push(moving[0]);
  } else {
    next.tableau[to.column].push(...moving);
  }
  return next;
}

/**
 * Draw one card from the stock onto the waste (face-up). When the
 * stock is empty, recycle the waste back into the stock face-down
 * (the waste's top card becomes the stock's bottom card, so the
 * draw order repeats).
 */
export function drawFromStock(state: GameState): GameState {
  if (state.stock.length > 0) {
    const card = state.stock[state.stock.length - 1];
    return {
      stock: state.stock.slice(0, -1),
      waste: [...state.waste, { ...card, faceUp: true }],
      foundations: state.foundations.map((pile) => pile.slice()),
      tableau: state.tableau.map((pile) => pile.slice()),
    };
  }
  if (state.waste.length === 0) return state;
  const stock = state.waste
    .slice()
    .reverse()
    .map((card) => ({ ...card, faceUp: false }));
  return {
    stock,
    waste: [],
    foundations: state.foundations.map((pile) => pile.slice()),
    tableau: state.tableau.map((pile) => pile.slice()),
  };
}

/** Won when all four foundations hold a full suit (13 cards each). */
export function isWon(state: GameState): boolean {
  return state.foundations.every((pile) => pile.length === 13);
}

/** Total cards in play — 52 in any legal state. */
export function cardCount(state: GameState): number {
  return (
    state.stock.length +
    state.waste.length +
    state.foundations.reduce((n, pile) => n + pile.length, 0) +
    state.tableau.reduce((n, pile) => n + pile.length, 0)
  );
}
