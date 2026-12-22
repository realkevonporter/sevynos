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

// --- Drag-and-drop, stack depth, sounds (2026-12-11 upgrade) ------
//
// Everything below is pure and node-testable: the UI (Solitaire.tsx)
// owns the pointer subscriptions and the stepped snap-back timer,
// and drives this state machine from them. The drag pattern mirrors
// the shell renderer's file drag (v2/rn/renderer/drag.ts): a press
// arms the session, movement past a small threshold turns it into a
// drag (below that it is still a click, so tap-to-move keeps
// working), and release resolves the drop.

/** Table geometry, shared by the UI layout and the drop hit-test. */
export const CARD_W = 96;
export const CARD_H = 112;
export const TABLE_PAD_H = 16;
export const TABLE_PAD_V = 8;
export const TABLE_HEADER_H = 36;
export const TABLE_GAP = 8;
/** Horizontal pitch of tableau columns (card + 16px gutter). */
export const TABLEAU_PITCH = CARD_W + 16;
/** A press becomes a drag after moving this far (px), matching
 *  DRAG_THRESHOLD_PX in v2/rn/renderer/drag.ts. */
export const DRAG_THRESHOLD_PX = 4;

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The visible strip of each card in a tableau column of
 * `columnLength` cards, so the whole column fits in
 * `availableHeight`: the top card is full-height, every card
 * below it shows at least this strip (clamped 8..30px).
 */
export function tableauOverlap(
  columnLength: number,
  availableHeight: number,
  cardHeight: number,
): number {
  if (columnLength <= 1) return 0;
  const overlap = Math.floor((availableHeight - cardHeight) / (columnLength - 1));
  return Math.max(8, Math.min(30, overlap));
}

/** Height available to a tableau column in a window of `height`. */
export function tableauAvailableHeight(height: number): number {
  // header, top row, gaps, status line (24), vertical padding.
  return (
    height -
    TABLE_PAD_V -
    TABLE_HEADER_H -
    TABLE_GAP -
    CARD_H -
    TABLE_GAP * 2 -
    24 -
    TABLE_PAD_V
  );
}

export interface TableLayout {
  stock: Rect;
  waste: Rect;
  foundations: Rect[];
  tableau: Rect[];
}

/** Where every pile sits in a window of `width` x `height`. The
 *  foundations are right-aligned (the top row's flex spacer), the
 *  tableau columns start under the stock. A tableau rect covers
 *  the whole column (empty columns are one card tall). */
export function tableLayout(
  state: GameState,
  width: number,
  height: number,
): TableLayout {
  const topY = TABLE_PAD_V + TABLE_HEADER_H + TABLE_GAP;
  const tableauY = topY + CARD_H + TABLE_GAP;
  const avail = tableauAvailableHeight(height);
  const foundationX = width - TABLE_PAD_H - (4 * CARD_W + 3 * TABLE_GAP);
  return {
    stock: { x: TABLE_PAD_H, y: topY, width: CARD_W, height: CARD_H },
    waste: {
      x: TABLE_PAD_H + CARD_W + TABLE_GAP,
      y: topY,
      width: CARD_W,
      height: CARD_H,
    },
    foundations: [0, 1, 2, 3].map((i) => ({
      x: foundationX + i * (CARD_W + TABLE_GAP),
      y: topY,
      width: CARD_W,
      height: CARD_H,
    })),
    tableau: state.tableau.map((pile, col) => {
      const overlap = tableauOverlap(pile.length, avail, CARD_H);
      return {
        x: TABLE_PAD_H + col * TABLEAU_PITCH,
        y: tableauY,
        width: CARD_W,
        height: pile.length === 0 ? CARD_H : CARD_H + (pile.length - 1) * overlap,
      };
    }),
  };
}

/** The rect a run picked up from `from` starts at (its first card). */
export function originRect(
  state: GameState,
  from: MoveFrom,
  width: number,
  height: number,
): Rect {
  const layout = tableLayout(state, width, height);
  if (from.kind === "waste") return layout.waste;
  if (from.kind === "foundation") return layout.foundations[from.index];
  const col = layout.tableau[from.column];
  const overlap = tableauOverlap(
    state.tableau[from.column].length,
    tableauAvailableHeight(height),
    CARD_H,
  );
  return { x: col.x, y: col.y + from.index * overlap, width: CARD_W, height: CARD_H };
}

/**
 * The run of cards a move from `from` would carry, or null when
 * nothing there can move (empty pile, face-down card, bad index).
 * A tableau run is the face-up sequence from `index` to the top.
 */
export function movingCards(state: GameState, from: MoveFrom): Card[] | null {
  if (from.kind === "waste") {
    const top = topCard(state.waste);
    return top ? [top] : null;
  }
  if (from.kind === "foundation") {
    const pile = state.foundations[from.index];
    const top = pile ? topCard(pile) : undefined;
    return top ? [top] : null;
  }
  const pile = state.tableau[from.column];
  if (!pile || from.index < 0 || from.index >= pile.length) return null;
  for (let i = from.index; i < pile.length; i++) {
    if (!pile[i].faceUp) return null;
  }
  return pile.slice(from.index);
}

/** True when the run from `from` may legally land on `to`. */
export function canDrop(state: GameState, from: MoveFrom, to: MoveTo): boolean {
  const run = movingCards(state, from);
  if (!run) return false;
  return moveCards(state, from, to, run.length) !== null;
}

/** Every legal drop target for the run from `from` (the UI glows
 *  these while the run is being dragged). */
export function validDropTargets(state: GameState, from: MoveFrom): MoveTo[] {
  const targets: MoveTo[] = [];
  for (let i = 0; i < 4; i++) {
    const to: MoveTo = { kind: "foundation", index: i };
    if (canDrop(state, from, to)) targets.push(to);
  }
  for (let col = 0; col < 7; col++) {
    const to: MoveTo = { kind: "tableau", column: col };
    if (canDrop(state, from, to)) targets.push(to);
  }
  return targets;
}

function overlapArea(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/**
 * The pile a dragged card rect would drop on: the legal target it
 * overlaps most, provided the overlap is at least a fifth of a
 * card (a corner brushing a pile is not a drop). Null when no
 * legal target is under the card — the snap-back case.
 */
export function dropTargetAt(
  state: GameState,
  from: MoveFrom,
  dragRect: Rect,
  width: number,
  height: number,
): MoveTo | null {
  const layout = tableLayout(state, width, height);
  let best: MoveTo | null = null;
  let bestArea = (CARD_W * CARD_H) / 5;
  for (const to of validDropTargets(state, from)) {
    const rect =
      to.kind === "foundation" ? layout.foundations[to.index] : layout.tableau[to.column];
    const area = overlapArea(dragRect, rect);
    if (area > bestArea) {
      bestArea = area;
      best = to;
    }
  }
  return best;
}

/** True when moving `from` -> `to` flips a face-down tableau card. */
export function moveFlipsCard(state: GameState, from: MoveFrom, to: MoveTo): boolean {
  if (from.kind !== "tableau") return false;
  const next = moveCards(state, from, to, movingCards(state, from)?.length ?? 0);
  if (!next) return false;
  return (
    faceDownCount(next.tableau[from.column]) < faceDownCount(state.tableau[from.column])
  );
}

/** How many cards in a pile are face down. */
export function faceDownCount(pile: Card[]): number {
  return pile.reduce((n, card) => n + (card.faceUp ? 0 : 1), 0);
}

export interface PileCounts {
  stock: number;
  waste: number;
  foundations: number[];
  /** Face-down cards per tableau column. */
  tableauFaceDown: number[];
  tableauTotal: number[];
}

/** Stack depths at a glance — the counts the UI badges show. */
export function pileCounts(state: GameState): PileCounts {
  return {
    stock: state.stock.length,
    waste: state.waste.length,
    foundations: state.foundations.map((pile) => pile.length),
    tableauFaceDown: state.tableau.map(faceDownCount),
    tableauTotal: state.tableau.map((pile) => pile.length),
  };
}

/** One armed/active card drag. `dragging` is false until the
 *  pointer crosses the threshold — until then it is a click. */
export interface DragSession {
  from: MoveFrom;
  cards: Card[];
  /** Where the run started (snap-back destination). */
  origin: Rect;
  pressX: number;
  pressY: number;
  /** Pointer offset inside the first card, so the run does not
   *  jump to centre itself on the pointer when picked up. */
  offsetX: number;
  offsetY: number;
  x: number;
  y: number;
  dragging: boolean;
}

/** Arm a drag from a press at (x, y); null when nothing can move. */
export function beginDrag(
  state: GameState,
  from: MoveFrom,
  x: number,
  y: number,
  width: number,
  height: number,
): DragSession | null {
  const cards = movingCards(state, from);
  if (!cards) return null;
  const origin = originRect(state, from, width, height);
  return {
    from,
    cards,
    origin,
    pressX: x,
    pressY: y,
    offsetX: x - origin.x,
    offsetY: y - origin.y,
    x,
    y,
    dragging: false,
  };
}

/** Follow the pointer; crosses into `dragging` past the threshold. */
export function updateDrag(session: DragSession, x: number, y: number): DragSession {
  const dragging =
    session.dragging ||
    Math.abs(x - session.pressX) > DRAG_THRESHOLD_PX ||
    Math.abs(y - session.pressY) > DRAG_THRESHOLD_PX;
  return { ...session, x, y, dragging };
}

/** The rect the dragged run's first card currently occupies. */
export function dragRect(session: DragSession): Rect {
  return {
    x: session.x - session.offsetX,
    y: session.y - session.offsetY,
    width: CARD_W,
    height: CARD_H,
  };
}

export type DropOutcome =
  | { kind: "click" }
  | { kind: "moved"; to: MoveTo; state: GameState; flipped: boolean }
  | { kind: "snapback"; from: Rect; to: Rect };

/**
 * Resolve a release: a press that never became a drag is a click
 * (tap-to-move runs); a drag over a legal target moves; anything
 * else snaps back to the origin rect.
 */
export function resolveDrop(
  state: GameState,
  session: DragSession,
  width: number,
  height: number,
): DropOutcome {
  if (!session.dragging) return { kind: "click" };
  const rect = dragRect(session);
  const to = dropTargetAt(state, session.from, rect, width, height);
  if (to) {
    const next = moveCards(state, session.from, to, session.cards.length);
    if (next) {
      return {
        kind: "moved",
        to,
        state: next,
        flipped: moveFlipsCard(state, session.from, to),
      };
    }
  }
  return { kind: "snapback", from: rect, to: session.origin };
}

/** Ease-out cubic position between two rects at t in [0, 1] — the
 *  snap-back animation curve (the UI steps t with a timer). */
export function snapBackPosition(
  from: Rect,
  to: Rect,
  t: number,
): { x: number; y: number } {
  const clamped = Math.max(0, Math.min(1, t));
  const eased = 1 - Math.pow(1 - clamped, 3);
  return {
    x: from.x + (to.x - from.x) * eased,
    y: from.y + (to.y - from.y) * eased,
  };
}

// --- Sounds --------------------------------------------------------
//
// Short WAVs bundled in the .sevyn package under assets/sounds/
// (make-bundles.py stages v2/apps/assets/solitaire/). The loader
// extracts the whole bundle to /var/lib/sevyn/apps/solitaire/, and
// the UI plays them through Sevyn.audioPlay (audiod — the same
// path Music uses; no permission gates it, and the hardware mixer
// level applies, so system volume/mute are respected).

export type SolitaireSound = "pickup" | "drop" | "flip" | "snapback" | "shuffle" | "win";

export const SOUND_FILES: Record<SolitaireSound, string> = {
  pickup: "pickup.wav",
  drop: "drop.wav",
  flip: "flip.wav",
  snapback: "snapback.wav",
  shuffle: "shuffle.wav",
  win: "win.wav",
};

export function soundAssetPath(sound: SolitaireSound): string {
  return "/var/lib/sevyn/apps/solitaire/assets/sounds/" + SOUND_FILES[sound];
}

// --- Card art ------------------------------------------------------
// Realistic faces/backs are pre-rendered PNGs (52 faces + back @3x,
// generate-card-assets.py) bundled under assets/cards/ — one host
// Image per card. Rendering the art as live SVG cost 250-400 Fabric
// Views per card through the SevynOS-side SVG renderer and froze
// the board on every animation frame (1.2.0 build6 regression).

export function cardImagePath(card: Card): string {
  return "/var/lib/sevyn/apps/solitaire/assets/cards/" + card.id + ".png";
}

export function cardBackImagePath(): string {
  return "/var/lib/sevyn/apps/solitaire/assets/cards/back.png";
}

/** Fabric nodes one rendered card may cost (render-budget guard). */
export const CARD_RENDER_NODE_BUDGET = 4;

// --- Animation, double-click, win/lose (2026-12-22 upgrade) ------

/**
 * Foundation index a single top card may fly to on double-click,
 * or null. Only the waste top and a tableau column's top card are
 * eligible (a run buried under other cards never is).
 */
export function foundationTargetFor(state: GameState, from: MoveFrom): number | null {
  let card: Card | undefined;
  if (from.kind === "waste") {
    card = topCard(state.waste);
  } else if (from.kind === "tableau") {
    const pile = state.tableau[from.column];
    if (!pile || from.index !== pile.length - 1) return null;
    card = topCard(pile);
    if (!card || !card.faceUp) return null;
  } else {
    return null;
  }
  if (!card) return null;
  const index = SUITS.indexOf(card.suit);
  return canMoveToFoundation(card, state.foundations[index]) ? index : null;
}

/**
 * True when any useful move remains. Waste cards are all counted
 * (draw-1 recycling surfaces every one), tableau runs and
 * foundation tops may move, and a King run that is already a whole
 * column does not count as progress onto an empty column.
 */
export function hasAnyMove(state: GameState): boolean {
  if (isWon(state)) return false;
  const foundations = state.foundations;
  const tableau = state.tableau;
  const toFoundation = (card: Card): boolean =>
    canMoveToFoundation(card, foundations[SUITS.indexOf(card.suit)]);
  const toTableau = (cards: Card[], fromColumn: number): boolean =>
    tableau.some((pile, col) => {
      if (col === fromColumn) return false;
      if (pile.length === 0 && cards[0].rank === 13 && fromColumn >= 0) {
        // King already heading its own column: sliding it sideways
        // changes nothing unless it uncovers a face-down card.
        const src = tableau[fromColumn];
        const runStart = src.length - cards.length;
        if (runStart === 0) return false;
      }
      return canMoveToTableau(cards, pile);
    });

  for (const card of [...state.waste, ...state.stock]) {
    if (toFoundation(card) || toTableau([card], -1)) return true;
  }
  for (let col = 0; col < tableau.length; col++) {
    const pile = tableau[col];
    for (let i = 0; i < pile.length; i++) {
      if (!pile[i].faceUp) continue;
      const run = pile.slice(i);
      if (i === pile.length - 1 && toFoundation(pile[i])) return true;
      if (toTableau(run, col)) return true;
    }
  }
  for (const pile of foundations) {
    const top = topCard(pile);
    if (top && toTableau([top], -1)) return true;
  }
  return false;
}

/** Lost when the game is not won and no useful move remains. */
export function isLost(state: GameState): boolean {
  return !isWon(state) && !hasAnyMove(state);
}

/** Fly-to-foundation / move animation position (ease-out cubic,
 *  same curve as the snap-back so every card motion feels alike). */
export function flyPosition(from: Rect, to: Rect, t: number): { x: number; y: number } {
  return snapBackPosition(from, to, t);
}

/** Horizontal shake offset for an ineligible double-click. */
export function shakeOffset(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return Math.sin(clamped * Math.PI * 4) * 6 * (1 - clamped) + 0;
}

/**
 * Pip centres (normalised 0..1 across the card's pip field) for
 * number cards, in the traditional playing-card arrangement.
 * Bottom-half pips are flagged flipped (drawn upside down).
 */
export interface PipSpot {
  x: number;
  y: number;
  flipped: boolean;
}

export function pipLayout(rank: number): PipSpot[] {
  const L = 0.28;
  const C = 0.5;
  const R = 0.72;
  const rows: Record<number, Array<[number, number]>> = {
    2: [
      [C, 0.14],
      [C, 0.86],
    ],
    3: [
      [C, 0.14],
      [C, 0.5],
      [C, 0.86],
    ],
    4: [
      [L, 0.14],
      [R, 0.14],
      [L, 0.86],
      [R, 0.86],
    ],
    5: [
      [L, 0.14],
      [R, 0.14],
      [C, 0.5],
      [L, 0.86],
      [R, 0.86],
    ],
    6: [
      [L, 0.14],
      [R, 0.14],
      [L, 0.5],
      [R, 0.5],
      [L, 0.86],
      [R, 0.86],
    ],
    7: [
      [L, 0.14],
      [R, 0.14],
      [C, 0.32],
      [L, 0.5],
      [R, 0.5],
      [L, 0.86],
      [R, 0.86],
    ],
    8: [
      [L, 0.14],
      [R, 0.14],
      [C, 0.32],
      [L, 0.5],
      [R, 0.5],
      [C, 0.68],
      [L, 0.86],
      [R, 0.86],
    ],
    9: [
      [L, 0.12],
      [R, 0.12],
      [L, 0.38],
      [R, 0.38],
      [C, 0.5],
      [L, 0.62],
      [R, 0.62],
      [L, 0.88],
      [R, 0.88],
    ],
    10: [
      [L, 0.12],
      [R, 0.12],
      [C, 0.25],
      [L, 0.38],
      [R, 0.38],
      [L, 0.62],
      [R, 0.62],
      [C, 0.75],
      [L, 0.88],
      [R, 0.88],
    ],
  };
  return (rows[rank] ?? []).map(([x, y]) => ({ x, y, flipped: y > 0.55 }));
}

/** Win-cascade card position: foundations rain down and bounce. */
export function celebrationPosition(
  index: number,
  t: number,
  width: number,
  height: number,
): { x: number; y: number; rotate: number } {
  const lane = (index % 8) / 7;
  const startX = 24 + lane * Math.max(0, width - CARD_W - 48);
  const drift = Math.sin(t * Math.PI * 2 + index * 1.7) * 26;
  const fall = Math.min(1, Math.max(0, t * 1.15 - (index % 4) * 0.06));
  const bounce = Math.abs(Math.sin(fall * Math.PI * 3)) * 18 * (1 - fall);
  return {
    x: startX + drift * fall,
    y: -CARD_H + fall * (height - CARD_H * 0.4) - bounce,
    rotate: Math.sin(t * Math.PI * 2 + index) * 14,
  };
}
