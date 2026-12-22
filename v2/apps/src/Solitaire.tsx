// SevynOS v2 — Klondike Solitaire.
//
// Drag-and-drop primary (2026-12-11 upgrade), tap-to-move fallback:
// press a face-up card (or a valid tableau run, the waste top, a
// foundation top) and drag it — legal targets glow while dragging,
// the hovered target glows stronger, release on a target moves,
// release anywhere else snaps back with a stepped ease-out
// animation. A press that never crosses the drag threshold is a
// click: tap a card to select it, tap where it goes. Tap the stock
// to draw. The drag pattern mirrors the shell renderer's file drag
// (v2/rn/renderer/drag.ts): onPress arms, subscribePointerMove
// follows, subscribePointerUp resolves. Mouse is the path today
// (nothing subscribes to wl_touch yet); when touch lands it arrives
// through the same pointer events, so no change is needed here.
//
// Stack depth is visible at a glance: the stock, waste and
// foundations carry count badges, face-down tableau piles badge
// their face-down count, and card backs show layered inner edges.
//
// Sounds (pickup/drop/flip/snap-back/shuffle/win) are WAVs bundled
// in the .sevyn package (assets/sounds/) and played through
// Sevyn.audioPlay — audiod, the same path Music uses. No permission
// gates it and the hardware mixer level applies, so system
// volume/mute are respected; the header toggle mutes in-app.

import * as React from "react";
import { View, Text, Pressable } from "./host";
import Svg, {
  Circle,
  Defs,
  Line,
  LinearGradient,
  Path,
  Rect as SvgRect,
  Stop,
} from "react-native-svg";
import { VectorIcon } from "./vector-icon";
import {
  subscribePointerMove,
  subscribePointerUp,
  type PressEvent,
} from "../../rn/renderer/sevyn-renderer";
import {
  beginDrag,
  celebrationPosition,
  flyPosition,
  foundationTargetFor,
  isLost,
  originRect,
  pipLayout,
  rankLabel,
  shakeOffset,
  tableLayout,
  CARD_H,
  CARD_W,
  cardColor,
  cardLabel,
  dragRect,
  drawFromStock,
  isWon,
  moveCards,
  moveFlipsCard,
  movingCards,
  newGame,
  pileCounts,
  resolveDrop,
  snapBackPosition,
  soundAssetPath,
  suitSymbol,
  SUITS,
  TABLE_GAP,
  TABLE_HEADER_H,
  TABLE_PAD_H,
  TABLE_PAD_V,
  tableauAvailableHeight,
  tableauOverlap,
  topCard,
  updateDrag,
  validDropTargets,
  type Card,
  type DragSession,
  type GameState,
  type MoveFrom,
  type MoveTo,
  type Rect,
  type SolitaireSound,
  type Suit,
} from "./solitaire.js";

export { tableauOverlap };

const GAP = TABLE_GAP;
const PAD_V = TABLE_PAD_V;
const PAD_H = TABLE_PAD_H;
const HEADER_H = TABLE_HEADER_H;
const STATUS_H = 24;

const FELT = "#14532d";
const SELECT_BORDER = "#7c3aed";
const SLOT_BORDER = "#86efac";
const GLOW_BORDER = "#facc15";
const HOVER_FILL = "#fef9c3";
const BADGE_BG = "#111827";

type Selection = { from: MoveFrom } | null;

interface SnapBack {
  cards: Card[];
  from: Rect;
  to: Rect;
  startedAt: number;
}

interface Fly {
  cards: Card[];
  from: Rect;
  to: Rect;
  startedAt: number;
  duration: number;
  sourceKey: string;
  commit: () => void;
}

interface Shake {
  cardId: string;
  startedAt: number;
}

function selectionCount(sel: Selection, game: GameState): number {
  if (!sel) return 0;
  return movingCards(game, sel.from)?.length ?? 0;
}

function isSelected(
  sel: Selection,
  kind: "tableau" | "waste" | "foundation",
  column: number,
  index: number,
): boolean {
  if (!sel) return false;
  if (kind === "tableau" && sel.from.kind === "tableau") {
    return sel.from.column === column && index >= sel.from.index;
  }
  if (kind === "waste" && sel.from.kind === "waste") return true;
  if (kind === "foundation" && sel.from.kind === "foundation") {
    return sel.from.index === column;
  }
  return false;
}

function sameTarget(a: MoveTo | null, b: MoveTo): boolean {
  if (!a || a.kind !== b.kind) return false;
  return a.kind === "foundation"
    ? a.index === (b as { index: number }).index
    : a.column === (b as { column: number }).column;
}

// --- Realistic card art (SVG, ships in the bundle) -----------------
// Ivory gradient faces with linen texture, traditional pip layouts,
// illustrated court cards (mirrored top/bottom), patterned backs
// with a medallion, and soft shadows — no image assets needed.

const SUIT_PATHS: Record<Suit, string> = {
  S: "M50 4 C64 28 90 44 90 64 C90 81 76 90 62 84 C64 92 68 97 75 100 L25 100 C32 97 36 92 38 84 C24 90 10 81 10 64 C10 44 36 28 50 4 Z",
  H: "M50 94 C20 67 5 49 5 30 C5 14 18 5 32 5 C42 5 48 11 50 18 C52 11 58 5 68 5 C82 5 95 14 95 30 C95 49 80 67 50 94 Z",
  D: "M50 2 L88 50 L50 98 L12 50 Z",
  C: "M50 4 C62 4 70 14 70 25 C70 32 66 38 60 41 C72 38 84 46 84 59 C84 72 73 80 61 77 C63 86 68 94 75 100 L25 100 C32 94 37 86 39 77 C27 80 16 72 16 59 C16 46 28 38 40 41 C34 38 30 32 30 25 C30 14 38 4 50 4 Z",
};

/** Map a path's coordinate pairs through fn (M/L/C/Z pairs only). */
function mapPath(d: string, fn: (x: number, y: number) => [number, number]): string {
  let pair: number[] = [];
  return d
    .replace(/-?\d+(?:\.\d+)?/g, (tok) => {
      pair.push(parseFloat(tok));
      if (pair.length < 2) return "\u0001";
      const [x, y] = fn(pair[0], pair[1]);
      pair = [];
      return x.toFixed(1) + " " + y.toFixed(1);
    })
    .replace(/ ?\u0001 ?/g, " ");
}

function pipPath(
  suit: Suit,
  cx: number,
  cy: number,
  size: number,
  flipped: boolean,
): string {
  const k = size / 100;
  return mapPath(SUIT_PATHS[suit], (x, y) => [
    cx + (flipped ? 50 - x : x - 50) * k,
    cy + (flipped ? 50 - y : y - 50) * k,
  ]);
}

function Pip(props: {
  suit: Suit;
  cx: number;
  cy: number;
  size: number;
  color: string;
  flipped?: boolean;
}): React.ReactElement {
  return (
    <Path
      d={pipPath(props.suit, props.cx, props.cy, props.size, !!props.flipped)}
      fill={props.color}
    />
  );
}

/** Illustrated court figure (J/Q/K), drawn once and mirrored. */
function courtFigure(card: Card, mirrored: boolean): React.ReactElement[] {
  const red = card.suit === "H" || card.suit === "D";
  const robe = red ? "#b91c1c" : "#1e3a8a";
  const robe2 = red ? "#7f1d1d" : "#172554";
  const gold = "#d4a017";
  const skin = "#f2c79b";
  const hair = card.rank === 12 ? "#5b3413" : card.rank === 13 ? "#e5e7eb" : "#2f2118";
  const flip = (d: string) => (mirrored ? mapPath(d, (x, y) => [96 - x, 112 - y]) : d);
  const cy = (y: number) => (mirrored ? 112 - y : y);
  const els: React.ReactElement[] = [
    // Robe / gown
    <Path
      key="robe"
      d={flip("M48 44 C34 48 26 62 24 84 L72 84 C70 62 62 48 48 44 Z")}
      fill={robe}
    />,
    <Path
      key="robe2"
      d={flip("M48 44 C42 58 40 70 40 84 L56 84 C56 70 54 58 48 44 Z")}
      fill={robe2}
      opacity={0.55}
    />,
    // Sash + collar
    <Path
      key="sash"
      d={flip("M30 82 L66 52 L70 58 L36 86 Z")}
      fill={gold}
      opacity={0.9}
    />,
    <Path
      key="collar"
      d={flip("M38 46 L48 56 L58 46 L54 42 L48 48 L42 42 Z")}
      fill="#fff7e0"
    />,
    // Head + hair
    <Circle
      key="head"
      cx={48}
      cy={cy(34)}
      r={11}
      fill={skin}
      stroke="#c98d5e"
      strokeWidth={0.8}
    />,
    <Path
      key="hair"
      d={flip(
        "M37 34 C36 22 42 16 48 16 C54 16 60 22 59 34 C56 27 52 24 48 24 C44 24 40 27 37 34 Z",
      )}
      fill={hair}
    />,
  ];
  if (card.rank === 13) {
    // King: crown + beard
    els.push(
      <Path
        key="crown"
        d={flip("M36 20 L38 8 L44 15 L48 6 L52 15 L58 8 L60 20 Z")}
        fill={gold}
        stroke="#92680a"
        strokeWidth={0.8}
      />,
      <Path
        key="beard"
        d={flip("M40 38 C42 48 45 52 48 52 C51 52 54 48 56 38 C52 43 44 43 40 38 Z")}
        fill={hair}
      />,
    );
  } else if (card.rank === 12) {
    // Queen: coronet + long hair + jewel
    els.push(
      <Path
        key="coronet"
        d={flip("M38 18 L42 9 L48 15 L54 9 L58 18 C52 21 44 21 38 18 Z")}
        fill={gold}
        stroke="#92680a"
        strokeWidth={0.8}
      />,
      <Path
        key="locks"
        d={flip(
          "M37 30 C34 42 34 52 37 60 L42 60 C40 48 40 38 41 30 Z M59 30 C62 42 62 52 59 60 L54 60 C56 48 56 38 55 30 Z",
        )}
        fill={hair}
      />,
      <Circle
        key="jewel"
        cx={48}
        cy={cy(58)}
        r={3.4}
        fill="#38bdf8"
        stroke={gold}
        strokeWidth={1}
      />,
    );
  } else {
    // Jack: feather cap
    els.push(
      <Path
        key="cap"
        d={flip("M36 22 C40 12 56 12 60 22 C52 18 44 18 36 22 Z")}
        fill={robe2}
      />,
      <Path
        key="feather"
        d={flip("M57 16 C64 6 70 4 74 5 C70 12 64 16 58 18 Z")}
        fill="#16a34a"
      />,
    );
  }
  // Scepter / sword at the side + suit emblem on the robe
  els.push(
    <Line
      key="scepter"
      x1={mirrored ? 96 - 68 : 68}
      y1={cy(30)}
      x2={mirrored ? 96 - 64 : 64}
      y2={cy(78)}
      stroke={gold}
      strokeWidth={2.4}
    />,
    <Circle
      key="orb"
      cx={mirrored ? 96 - 68 : 68}
      cy={cy(27)}
      r={4}
      fill={gold}
      stroke="#92680a"
      strokeWidth={0.8}
    />,
    <Pip
      key="emblem"
      suit={card.suit}
      cx={48}
      cy={cy(72)}
      size={17}
      color="#fff7e0"
      flipped={mirrored}
    />,
  );
  return els;
}

function CardFaceArt(props: { card: Card; dimmed?: boolean }): React.ReactElement {
  const { card } = props;
  const color = cardColor(card);
  const gid = "face-" + card.id;
  const pips = pipLayout(card.rank);
  const dots: React.ReactElement[] = [];
  for (let i = 0; i < 7; i++)
    for (let j = 0; j < 9; j++)
      dots.push(
        <Circle
          key={i + "-" + j}
          cx={10 + i * 13}
          cy={9 + j * 12}
          r={0.7}
          fill="#000000"
          opacity={0.05}
        />,
      );
  return (
    <Svg width={CARD_W} height={CARD_H} viewBox={"0 0 " + CARD_W + " " + CARD_H}>
      <Defs>
        <LinearGradient id={gid} x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor={props.dimmed ? "#d6d3cb" : "#fffdf4"} />
          <Stop offset="0.55" stopColor={props.dimmed ? "#c9c6bd" : "#f7f1de"} />
          <Stop offset="1" stopColor={props.dimmed ? "#b8b4aa" : "#ece2c8"} />
        </LinearGradient>
      </Defs>
      <SvgRect
        x={0}
        y={0}
        width={CARD_W}
        height={CARD_H}
        rx={8}
        fill={"url(#" + gid + ")"}
      />
      {dots}
      <SvgRect
        x={3}
        y={3}
        width={CARD_W - 6}
        height={CARD_H - 6}
        rx={6}
        fill="none"
        stroke="#d8cfae"
        strokeWidth={1}
      />
      {card.rank === 1 ? (
        <>
          <Pip suit={card.suit} cx={48} cy={56} size={62} color={color} />
          <Circle
            cx={48}
            cy={56}
            r={40}
            fill="none"
            stroke={color}
            strokeWidth={1}
            opacity={0.35}
          />
          <Circle
            cx={48}
            cy={56}
            r={35}
            fill="none"
            stroke="#d4a017"
            strokeWidth={1}
            opacity={0.6}
          />
        </>
      ) : card.rank >= 11 ? (
        <>
          <SvgRect
            x={17}
            y={7}
            width={62}
            height={98}
            rx={5}
            fill={card.suit === "H" || card.suit === "D" ? "#fdf0e3" : "#e8edf7"}
            stroke="#d4a017"
            strokeWidth={1.4}
          />
          {courtFigure(card, false)}
          {courtFigure(card, true)}
          <Line
            x1={17}
            y1={56}
            x2={79}
            y2={56}
            stroke="#d4a017"
            strokeWidth={1}
            opacity={0.7}
          />
        </>
      ) : (
        pips.map((pip, i) => (
          <Pip
            key={i}
            suit={card.suit}
            cx={17 + pip.x * 62}
            cy={9 + pip.y * 94}
            size={19}
            color={color}
            flipped={pip.flipped}
          />
        ))
      )}
      <Path d="M0 26 L58 0 L96 0 L96 14 L30 62 L0 78 Z" fill="#ffffff" opacity={0.16} />
    </Svg>
  );
}

function CardBackArt(): React.ReactElement {
  const lines: React.ReactElement[] = [];
  for (let i = -6; i < 14; i++) {
    lines.push(
      <Line
        key={"a" + i}
        x1={i * 12}
        y1={0}
        x2={i * 12 + 56}
        y2={112}
        stroke="#93c5fd"
        strokeWidth={1}
        opacity={0.35}
      />,
    );
    lines.push(
      <Line
        key={"b" + i}
        x1={i * 12 + 56}
        y1={0}
        x2={i * 12}
        y2={112}
        stroke="#93c5fd"
        strokeWidth={1}
        opacity={0.35}
      />,
    );
  }
  return (
    <Svg width={CARD_W} height={CARD_H} viewBox={"0 0 " + CARD_W + " " + CARD_H}>
      <Defs>
        <LinearGradient id="card-back" x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor="#2563eb" />
          <Stop offset="0.5" stopColor="#1e40af" />
          <Stop offset="1" stopColor="#172554" />
        </LinearGradient>
      </Defs>
      <SvgRect x={0} y={0} width={CARD_W} height={CARD_H} rx={8} fill="url(#card-back)" />
      {lines}
      <SvgRect
        x={5}
        y={5}
        width={CARD_W - 10}
        height={CARD_H - 10}
        rx={6}
        fill="none"
        stroke="#f8fafc"
        strokeWidth={2}
      />
      <SvgRect
        x={10}
        y={10}
        width={CARD_W - 20}
        height={CARD_H - 20}
        rx={5}
        fill="none"
        stroke="#d4a017"
        strokeWidth={1.2}
      />
      <Circle cx={48} cy={56} r={25} fill="#172554" stroke="#d4a017" strokeWidth={2} />
      <Circle cx={48} cy={56} r={20} fill="none" stroke="#93c5fd" strokeWidth={1} />
      <Pip suit="S" cx={48} cy={56} size={30} color="#f8fafc" />
      <Path d="M0 26 L58 0 L96 0 L96 14 L30 62 L0 78 Z" fill="#ffffff" opacity={0.14} />
    </Svg>
  );
}

const CARD_SHADOW = {
  shadowColor: "#000000",
  shadowOffset: { width: 2, height: 3 },
  shadowOpacity: 0.35,
  shadowRadius: 4,
  elevation: 4,
};

export function Solitaire(): React.ReactElement {
  const width = Sevyn.width || 800;
  const height = Sevyn.height || 500;
  const [game, setGame] = React.useState<GameState>(() => newGame());
  const [moves, setMoves] = React.useState(0);
  const [selection, setSelection] = React.useState<Selection>(null);
  const [message, setMessage] = React.useState(
    "Drag, tap-to-move, or double-click a card to its foundation",
  );
  const [drag, setDrag] = React.useState<DragSession | null>(null);
  const [snapBack, setSnapBack] = React.useState<SnapBack | null>(null);
  const [fly, setFly] = React.useState<Fly | null>(null);
  const [shake, setShake] = React.useState<Shake | null>(null);
  const [dealStep, setDealStep] = React.useState(0);
  const [celebT, setCelebT] = React.useState(0);
  const [loseDismissedFor, setLoseDismissedFor] = React.useState(-1);
  const [muted, setMuted] = React.useState(false);
  const lastClickRef = React.useRef<{ key: string; at: number }>({ key: "", at: 0 });
  const flyTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const shakeTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  // The pointer listeners subscribe once and read the latest state
  // through refs (the drag.ts optionsRef pattern).
  const stateRef = React.useRef({ game, moves, selection, drag, muted, width, height });
  stateRef.current = { game, moves, selection, drag, muted, width, height };
  const snapTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const tableauAvail = tableauAvailableHeight(height);
  const won = isWon(game);
  const lost = !won && isLost(game) && loseDismissedFor !== moves;
  const inputLocked = fly !== null;
  const counts = pileCounts(game);
  const status = won
    ? `Moves: ${moves} · Stock: ${game.stock.length} · You win!`
    : `Moves: ${moves} · Stock: ${game.stock.length} · ${message}`;

  const dragging = drag && drag.dragging ? drag : null;
  const glowTargets = dragging ? validDropTargets(game, dragging.from) : [];
  const hoverTarget = dragging
    ? (resolveHover(game, dragging, width, height) as MoveTo | null)
    : null;

  // Deal-in stagger: tableau cards appear column by column.
  React.useEffect(() => {
    if (dealStep >= 28) return;
    const t = setTimeout(() => setDealStep(dealStep + 1), 40);
    return () => clearTimeout(t);
  }, [dealStep]);

  // Win cascade clock.
  React.useEffect(() => {
    if (!won) return;
    // Self-rescheduling setTimeout: no setInterval in this runtime.
    let t: ReturnType<typeof setTimeout>;
    const tick = () => {
      setCelebT((v) => (v + 0.02) % 1.4);
      t = setTimeout(tick, 50);
    };
    t = setTimeout(tick, 50);
    return () => clearTimeout(t);
  }, [won]);

  function startFly(f: Fly): void {
    if (flyTimer.current) clearTimeout(flyTimer.current);
    setFly(f);
    const step = () => {
      if (Date.now() - f.startedAt >= f.duration) {
        flyTimer.current = null;
        setFly(null);
        f.commit();
        return;
      }
      setFly({ ...f });
      flyTimer.current = setTimeout(step, 16);
    };
    flyTimer.current = setTimeout(step, 16);
  }

  function startShake(cardId: string): void {
    if (shakeTimer.current) clearTimeout(shakeTimer.current);
    const startedAt = Date.now();
    setShake({ cardId, startedAt });
    const step = () => {
      if (Date.now() - startedAt >= 320) {
        shakeTimer.current = null;
        setShake(null);
        return;
      }
      setShake({ cardId, startedAt });
      shakeTimer.current = setTimeout(step, 16);
    };
    shakeTimer.current = setTimeout(step, 16);
  }

  function play(sound: SolitaireSound): void {
    if (stateRef.current.muted) return;
    try {
      const result = Sevyn.audioPlay(soundAssetPath(sound));
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch {
      // No audiod on this host — the game stays silent, never broken.
    }
  }

  function announce(next: GameState, fallback: string): void {
    if (isWon(next)) {
      setMessage("You win!");
      play("win");
    } else {
      setMessage(fallback);
    }
  }

  function newGamePressed(): void {
    if (flyTimer.current) clearTimeout(flyTimer.current);
    setFly(null);
    setShake(null);
    setDealStep(0);
    setCelebT(0);
    setLoseDismissedFor(-1);
    lastClickRef.current = { key: "", at: 0 };
    setGame(newGame());
    setMoves(0);
    setSelection(null);
    setDrag(null);
    setSnapBack(null);
    setMessage("Drag, tap-to-move, or double-click a card to its foundation");
    play("shuffle");
  }

  function drawPressed(): void {
    if (inputLocked || won) return;
    const layout = tableLayout(game, width, height);
    const drawn = topCard(game.stock);
    const next = drawFromStock(game);
    const commit = () => {
      setGame(next);
      setMoves(moves + 1);
      setSelection(null);
      setMessage(game.stock.length > 0 ? "Drew a card" : "Stock recycled");
    };
    if (drawn) {
      play("flip");
      startFly({
        cards: [{ ...drawn, faceUp: true }],
        from: layout.stock,
        to: layout.waste,
        startedAt: Date.now(),
        duration: 220,
        sourceKey: "stock",
        commit,
      });
    } else {
      commit();
      play("shuffle");
    }
  }

  /** Attempt the pending selection's move to `to`; true on success. */
  function tryMove(to: MoveTo): boolean {
    if (!selection || inputLocked) return false;
    const from = selection.from;
    const run = movingCards(game, from) ?? [];
    const flipped = moveFlipsCard(game, from, to);
    const next = moveCards(game, from, to, selectionCount(selection, game));
    if (!next) {
      setMessage("Can't move there");
      play("snapback");
      if (run.length === 1) startShake(run[0].id);
      return false;
    }
    const layout = tableLayout(game, width, height);
    const dest =
      to.kind === "foundation"
        ? layout.foundations[to.index]
        : {
            ...layout.tableau[to.column],
            y:
              layout.tableau[to.column].y +
              game.tableau[to.column].length *
                tableauOverlap(game.tableau[to.column].length + 1, tableauAvail, CARD_H),
          };
    play("pickup");
    startFly({
      cards: run,
      from: originRect(game, from, width, height),
      to: dest,
      startedAt: Date.now(),
      duration: 260,
      sourceKey: sourceKeyFor(from),
      commit: () => {
        setGame(next);
        setMoves(moves + 1);
        setSelection(null);
        announce(next, "Drag, tap-to-move, or double-click a card to its foundation");
        play(flipped ? "flip" : "drop");
      },
    });
    return true;
  }

  function sourceKeyFor(from: MoveFrom): string {
    if (from.kind === "waste") return "waste";
    if (from.kind === "foundation") return "foundation-" + from.index;
    return "tableau-" + from.column + "-" + from.index;
  }

  /** Double-click: an eligible top card flies to its foundation;
   *  an ineligible one shakes. Returns true when handled. */
  function doubleClicked(from: MoveFrom): boolean {
    const run = movingCards(game, from);
    if (!run || run.length !== 1) return false;
    const target = foundationTargetFor(game, from);
    if (target === null) {
      setMessage(cardLabel(run[0]) + " can't go to a foundation yet");
      play("snapback");
      startShake(run[0].id);
      return true;
    }
    const next = moveCards(game, from, { kind: "foundation", index: target }, 1);
    if (!next) return false;
    const flipped = moveFlipsCard(game, from, { kind: "foundation", index: target });
    const layout = tableLayout(game, width, height);
    play("pickup");
    startFly({
      cards: run,
      from: originRect(game, from, width, height),
      to: layout.foundations[target],
      startedAt: Date.now(),
      duration: 280,
      sourceKey: sourceKeyFor(from),
      commit: () => {
        setGame(next);
        setMoves(moves + 1);
        setSelection(null);
        announce(next, cardLabel(run[0]) + " to the foundation");
        play(flipped ? "flip" : "drop");
      },
    });
    return true;
  }

  // --- click (tap-to-move) behaviours, run on release when the
  // press never became a drag, or immediately for keyboard presses
  // (no pointer position) and non-draggable targets. ---

  function tableauCardClicked(column: number, index: number): void {
    const card = game.tableau[column][index];
    if (!card.faceUp) {
      setMessage("That card is face down");
      return;
    }
    if (
      selection &&
      selection.from.kind === "tableau" &&
      selection.from.column === column
    ) {
      if (selection.from.index === index) {
        setSelection(null);
        setMessage("Drag, tap-to-move, or double-click a card to its foundation");
      } else {
        setSelection({ from: { kind: "tableau", column, index } });
        setMessage("Selected: " + cardLabel(card));
      }
      return;
    }
    if (selection) {
      tryMove({ kind: "tableau", column });
      return;
    }
    setSelection({ from: { kind: "tableau", column, index } });
    setMessage("Selected: " + cardLabel(card));
  }

  function wasteClicked(): void {
    const card = topCard(game.waste);
    if (!card) return;
    if (selection && selection.from.kind === "waste") {
      setSelection(null);
      setMessage("Drag, tap-to-move, or double-click a card to its foundation");
      return;
    }
    setSelection({ from: { kind: "waste" } });
    setMessage("Selected: " + cardLabel(card));
  }

  function foundationClicked(index: number): void {
    if (selection) {
      tryMove({ kind: "foundation", index });
      return;
    }
    const card = topCard(game.foundations[index]);
    if (card) {
      setSelection({ from: { kind: "foundation", index } });
      setMessage("Selected: " + cardLabel(card));
    }
  }

  function clickFor(from: MoveFrom): void {
    if (inputLocked || won) return;
    const key = sourceKeyFor(from);
    const now = Date.now();
    const isDouble =
      lastClickRef.current.key === key && now - lastClickRef.current.at < 380;
    lastClickRef.current = { key: isDouble ? "" : key, at: now };
    if (isDouble && doubleClicked(from)) return;
    if (from.kind === "tableau") tableauCardClicked(from.column, from.index);
    else if (from.kind === "waste") wasteClicked();
    else foundationClicked(from.index);
  }

  /** Arm a drag from a card press; false when the press is a plain
   *  click (keyboard activation has no position to drag from). */
  function armDrag(ev: PressEvent, from: MoveFrom): boolean {
    if (inputLocked || won) return true;
    const x = ev.nativeEvent.x;
    const y = ev.nativeEvent.y;
    if (x === undefined || y === undefined) return false;
    const session = beginDrag(game, from, x, y, width, height);
    if (!session) return false;
    setSnapBack(null);
    setDrag(session);
    return true;
  }

  function cardPressed(ev: PressEvent, from: MoveFrom): void {
    if (!armDrag(ev, from)) clickFor(from);
  }

  // The once-subscribed listeners call the LATEST handlers through
  // a ref — the closures capture game/selection, so calling the
  // first render's copies would act on the opening deal forever.
  const handlersRef = React.useRef({ clickFor, announce, play, startSnapBack });
  handlersRef.current = { clickFor, announce, play, startSnapBack };

  // Pointer follow + release, subscribed once (drag.ts pattern).
  React.useEffect(() => {
    const unsubMove = subscribePointerMove((ev) => {
      const current = stateRef.current.drag;
      if (!current) return false;
      const next = updateDrag(current, ev.x, ev.y);
      if (next.dragging && !current.dragging) {
        // Picked up: clear any tap selection so the glow is the
        // only highlight, and play the pickup swish.
        setSelection(null);
        handlersRef.current.play("pickup");
        setMessage(
          "Dragging " +
            (next.cards.length === 1
              ? cardLabel(next.cards[0])
              : next.cards.length + " cards"),
        );
      }
      setDrag(next);
      return true;
    });
    const unsubUp = subscribePointerUp((ev) => {
      const s = stateRef.current;
      const current = s.drag;
      if (!current) return false;
      const session = ev.left ? current : updateDrag(current, ev.x, ev.y);
      setDrag(null);
      const outcome = resolveDrop(s.game, session, s.width, s.height);
      if (outcome.kind === "click") {
        handlersRef.current.clickFor(session.from);
        return true;
      }
      if (outcome.kind === "moved") {
        setGame(outcome.state);
        setMoves(s.moves + 1);
        setSelection(null);
        handlersRef.current.announce(
          outcome.state,
          "Drag, tap-to-move, or double-click a card to its foundation",
        );
        handlersRef.current.play(outcome.flipped ? "flip" : "drop");
        return true;
      }
      // Invalid drop: snap back with a stepped ease-out animation.
      setMessage("Can't move there");
      handlersRef.current.play("snapback");
      handlersRef.current.startSnapBack({
        cards: session.cards,
        from: outcome.from,
        to: outcome.to,
        startedAt: Date.now(),
      });
      return true;
    });
    return () => {
      unsubMove();
      unsubUp();
      if (snapTimer.current) clearTimeout(snapTimer.current);
      if (flyTimer.current) clearTimeout(flyTimer.current);
      if (shakeTimer.current) clearTimeout(shakeTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function startSnapBack(snap: SnapBack): void {
    if (snapTimer.current) clearTimeout(snapTimer.current);
    setSnapBack(snap);
    const step = () => {
      const t = (Date.now() - snap.startedAt) / 180;
      if (t >= 1) {
        setSnapBack(null);
        snapTimer.current = null;
        return;
      }
      // Re-render at the eased position; the overlay reads
      // snapBackPosition from the same clock.
      setSnapBack({ ...snap });
      snapTimer.current = setTimeout(step, 16);
    };
    snapTimer.current = setTimeout(step, 16);
  }

  // --- rendering helpers ---

  function badge(count: number, key: string): React.ReactElement {
    return (
      <View
        key={key}
        style={{
          position: "absolute",
          left: CARD_W - 36,
          top: 4,
          width: 32,
          height: 20,
          borderRadius: 10,
          backgroundColor: BADGE_BG,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ fontSize: 12, fontWeight: "bold", color: "#ffffff" }}>
          {String(count)}
        </Text>
      </View>
    );
  }

  /** A realistic patterned card back with medallion + shadow. */
  function cardBack(
    key: string,
    opts: { badgeCount?: number; label?: string; glow?: boolean },
  ): React.ReactElement {
    return (
      <View
        key={key}
        style={{
          width: CARD_W,
          height: CARD_H,
          borderRadius: 8,
          borderWidth: opts.glow ? 3 : 1,
          borderColor: opts.glow ? GLOW_BORDER : "#e5e7eb",
          overflow: "hidden",
          ...CARD_SHADOW,
        }}
      >
        <CardBackArt />
        {opts.label ? (
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 8,
              alignItems: "center",
            }}
          >
            <Text style={{ fontSize: 13, fontWeight: "bold", color: "#ffffff" }}>
              {opts.label}
            </Text>
          </View>
        ) : null}
        {opts.badgeCount !== undefined ? badge(opts.badgeCount, key + "-badge") : null}
      </View>
    );
  }

  function faceCard(
    card: Card,
    key: string,
    opts: {
      selected?: boolean;
      glow?: boolean;
      hover?: boolean;
      dimmed?: boolean;
      badgeCount?: number;
    },
  ): React.ReactElement {
    const borderColor = opts.hover
      ? GLOW_BORDER
      : opts.glow
        ? GLOW_BORDER
        : opts.selected
          ? SELECT_BORDER
          : "#cbbf9d";
    const corner = (bottom: boolean) => (
      <View
        style={{
          position: "absolute",
          ...(bottom ? { right: 4, bottom: 3 } : { left: 4, top: 3 }),
          alignItems: "center",
          transform: bottom ? [{ rotate: "180deg" }] : undefined,
        }}
      >
        <Text
          style={{
            fontSize: card.rank === 10 ? 13 : 15,
            fontWeight: "bold",
            color: cardColor(card),
            lineHeight: 15,
          }}
        >
          {rankLabel(card.rank)}
        </Text>
        <Text style={{ fontSize: 12, color: cardColor(card), lineHeight: 13 }}>
          {suitSymbol(card.suit)}
        </Text>
      </View>
    );
    return (
      <View
        key={key}
        style={{
          width: CARD_W,
          height: CARD_H,
          borderRadius: 8,
          borderWidth: opts.selected || opts.glow || opts.hover ? 3 : 1,
          borderColor,
          overflow: "hidden",
          backgroundColor: "#fffdf4",
          ...CARD_SHADOW,
        }}
      >
        <CardFaceArt card={card} dimmed={opts.dimmed} />
        {corner(false)}
        {corner(true)}
        {opts.hover ? (
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: 0,
              bottom: 0,
              backgroundColor: HOVER_FILL,
              opacity: 0.35,
            }}
          />
        ) : null}
        {opts.badgeCount !== undefined ? badge(opts.badgeCount, key + "-badge") : null}
      </View>
    );
  }

  function emptySlot(
    key: string,
    label: string,
    opts: { glow?: boolean; hover?: boolean },
  ): React.ReactElement {
    return (
      <View
        key={key}
        style={{
          width: CARD_W,
          height: CARD_H,
          borderRadius: 8,
          borderWidth: opts.glow || opts.hover ? 3 : 1,
          borderColor: opts.glow || opts.hover ? GLOW_BORDER : SLOT_BORDER,
          backgroundColor: opts.hover ? HOVER_FILL : "#0f4023",
          justifyContent: "center",
          alignItems: "center",
          opacity: 0.92,
        }}
      >
        <Text
          style={{
            fontSize: 30,
            color: opts.hover ? "#14532d" : "#ffffff",
            opacity: 0.55,
          }}
        >
          {label}
        </Text>
      </View>
    );
  }

  function glowFor(to: MoveTo): { glow: boolean; hover: boolean } {
    return {
      glow: glowTargets.some((t) => sameTarget(t, to)),
      hover: sameTarget(hoverTarget, to),
    };
  }

  function inDragSource(
    kind: "tableau" | "waste" | "foundation",
    column: number,
    index: number,
  ): boolean {
    if (fly) {
      const key =
        kind === "waste"
          ? "waste"
          : kind === "foundation"
            ? "foundation-" + column
            : "tableau-" + column + "-" + index;
      if (fly.sourceKey === key) return true;
      if (kind === "tableau" && fly.sourceKey.startsWith("tableau-" + column + "-")) {
        const start = parseInt(fly.sourceKey.split("-")[2], 10);
        if (index >= start) return true;
      }
    }
    if (!dragging) return false;
    const from = dragging.from;
    if (kind === "tableau" && from.kind === "tableau") {
      return from.column === column && index >= from.index;
    }
    if (kind === "waste" && from.kind === "waste") return true;
    if (kind === "foundation" && from.kind === "foundation") {
      return from.index === column;
    }
    return false;
  }

  const wasteTop = topCard(game.waste);

  // The floating run: the dragged cards following the pointer, or
  // the snap-back run easing home.
  let overlay: React.ReactElement | null = null;
  if (fly) {
    const t = (Date.now() - fly.startedAt) / fly.duration;
    const pos = flyPosition(fly.from, fly.to, t);
    const lift = Math.sin(Math.max(0, Math.min(1, t)) * Math.PI) * 10;
    overlay = (
      <View
        style={{
          position: "absolute",
          left: pos.x,
          top: pos.y - lift,
          width: CARD_W,
          shadowColor: "#000000",
          shadowOffset: { width: 4, height: 8 },
          shadowOpacity: 0.45,
          shadowRadius: 8,
          elevation: 8,
        }}
      >
        {fly.cards.map((card, i) => (
          <View key={card.id} style={{ marginTop: i === 0 ? 0 : -(CARD_H - 30) }}>
            {faceCard(card, "fly-" + card.id, { selected: true })}
          </View>
        ))}
      </View>
    );
  } else if (dragging) {
    const rect = dragRect(dragging);
    overlay = (
      <View style={{ position: "absolute", left: rect.x, top: rect.y, width: CARD_W }}>
        {dragging.cards.map((card, i) => (
          <View key={card.id} style={{ marginTop: i === 0 ? 0 : -(CARD_H - 30) }}>
            {faceCard(card, "drag-" + card.id, { selected: true })}
          </View>
        ))}
      </View>
    );
  } else if (snapBack) {
    const t = (Date.now() - snapBack.startedAt) / 180;
    const pos = snapBackPosition(snapBack.from, snapBack.to, t);
    overlay = (
      <View style={{ position: "absolute", left: pos.x, top: pos.y, width: CARD_W }}>
        {snapBack.cards.map((card, i) => (
          <View key={card.id} style={{ marginTop: i === 0 ? 0 : -(CARD_H - 30) }}>
            {faceCard(card, "snap-" + card.id, {})}
          </View>
        ))}
      </View>
    );
  }

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: FELT,
        paddingTop: PAD_V,
        paddingBottom: PAD_V,
        paddingLeft: PAD_H,
        paddingRight: PAD_H,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", height: HEADER_H }}>
        <Text style={{ fontSize: 20, fontWeight: "bold", color: "#ffffff" }}>
          Solitaire
        </Text>
        <Text style={{ fontSize: 15, color: "#ffffff", marginLeft: 16 }}>
          Moves: {moves}
        </Text>
        <View style={{ flex: 1 }} />
        <Pressable onPress={() => setMuted(!muted)}>
          <View
            style={{
              borderRadius: 8,
              backgroundColor: muted ? "#374151" : "#ffffff",
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 6,
              paddingBottom: 6,
              marginRight: GAP,
              flexDirection: "row",
              alignItems: "center",
            }}
          >
            <VectorIcon
              name={muted ? "volume-mute" : "volume-high"}
              size={16}
              color={muted ? "#ffffff" : "#14532d"}
              style={{ marginRight: 6 }}
            />
            <Text
              style={{
                fontSize: 15,
                fontWeight: "bold",
                color: muted ? "#ffffff" : "#14532d",
              }}
            >
              {muted ? "Sound: Off" : "Sound: On"}
            </Text>
          </View>
        </Pressable>
        <Pressable onPress={newGamePressed}>
          <View
            style={{
              borderRadius: 8,
              backgroundColor: "#ffffff",
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 6,
              paddingBottom: 6,
            }}
          >
            <Text style={{ fontSize: 15, fontWeight: "bold", color: "#14532d" }}>
              New game
            </Text>
          </View>
        </Pressable>
      </View>

      <View style={{ flexDirection: "row", marginTop: GAP, height: CARD_H }}>
        <Pressable onPress={drawPressed}>
          {game.stock.length > 0
            ? cardBack("stock", { badgeCount: counts.stock, label: "Draw" })
            : emptySlot("stock-empty", "Draw", {})}
        </Pressable>
        <View style={{ width: GAP }} />
        {wasteTop ? (
          <Pressable
            onPress={(ev: PressEvent) => cardPressed(ev, { kind: "waste" })}
            style={{
              marginLeft:
                shake && shake.cardId === wasteTop.id
                  ? shakeOffset((Date.now() - shake.startedAt) / 320)
                  : 0,
            }}
          >
            {faceCard(wasteTop, "waste", {
              selected: isSelected(selection, "waste", 0, 0),
              dimmed: inDragSource("waste", 0, 0),
              badgeCount: counts.waste,
            })}
          </Pressable>
        ) : (
          emptySlot("waste-empty", "", {})
        )}
        <View style={{ flex: 1 }} />
        {game.foundations.map((pile, i) => {
          const top = topCard(pile);
          const glow = glowFor({ kind: "foundation", index: i });
          return (
            <View key={i} style={{ marginLeft: i === 0 ? 0 : GAP }}>
              <Pressable
                onPress={(ev: PressEvent) => {
                  // With a selection pending (or an empty slot) the
                  // press is a tap-to-move destination; otherwise
                  // it arms a drag of the foundation top.
                  if (selection || !top) foundationClicked(i);
                  else cardPressed(ev, { kind: "foundation", index: i });
                }}
              >
                {top
                  ? faceCard(top, "foundation-" + i, {
                      selected: isSelected(selection, "foundation", i, 0),
                      dimmed: inDragSource("foundation", i, 0),
                      badgeCount: counts.foundations[i],
                      ...glow,
                    })
                  : emptySlot("foundation-empty-" + i, suitSymbol(SUITS[i]), glow)}
              </Pressable>
            </View>
          );
        })}
      </View>

      <View style={{ flexDirection: "row", marginTop: GAP }}>
        {game.tableau.map((pile, col) => {
          const overlap = tableauOverlap(pile.length, tableauAvail, CARD_H);
          const glow = glowFor({ kind: "tableau", column: col });
          const down = counts.tableauFaceDown[col];
          return (
            <View
              key={col}
              style={{ width: CARD_W, marginRight: col === 6 ? 0 : GAP * 2 }}
            >
              {pile.length === 0 ? (
                <Pressable
                  onPress={() => {
                    if (selection) tryMove({ kind: "tableau", column: col });
                  }}
                >
                  {emptySlot("tableau-empty-" + col, "Empty", glow)}
                </Pressable>
              ) : (
                pile.map((card, index) => {
                  const isTop = index === pile.length - 1;
                  const topGlow = isTop ? glow : { glow: false, hover: false };
                  // The topmost face-down card badges how many
                  // face-down cards the column still hides.
                  const badgeHere =
                    !card.faceUp && index === down - 1 && down > 0 ? down : undefined;
                  return (
                    <View
                      key={card.id}
                      style={{
                        marginTop: index === 0 ? 0 : -(CARD_H - overlap),
                        marginLeft:
                          shake && shake.cardId === card.id
                            ? shakeOffset((Date.now() - shake.startedAt) / 320)
                            : 0,
                        opacity: index * 7 + col < dealStep ? 1 : 0.12,
                      }}
                    >
                      <Pressable
                        onPress={(ev: PressEvent) => {
                          if (!card.faceUp) {
                            setMessage(
                              down +
                                (down === 1 ? " card" : " cards") +
                                " face down in this column",
                            );
                            return;
                          }
                          cardPressed(ev, { kind: "tableau", column: col, index });
                        }}
                      >
                        {card.faceUp
                          ? faceCard(card, card.id, {
                              selected: isSelected(selection, "tableau", col, index),
                              dimmed: inDragSource("tableau", col, index),
                              ...topGlow,
                            })
                          : cardBack(card.id, { badgeCount: badgeHere })}
                      </Pressable>
                    </View>
                  );
                })
              )}
            </View>
          );
        })}
      </View>

      <View style={{ marginTop: GAP, height: STATUS_H, justifyContent: "center" }}>
        <Text style={{ fontSize: 15, color: "#ffffff" }}>{status}</Text>
      </View>

      {overlay}

      {won ? (
        <View style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0 }}>
          {Array.from({ length: 16 }, (_, i) => {
            const pos = celebrationPosition(i, celebT, width, height);
            const suit = SUITS[i % 4];
            const rank = 13 - (i % 4);
            const card: Card = {
              id: "celeb-" + i,
              suit,
              rank,
              faceUp: true,
            };
            return (
              <View
                key={i}
                style={{
                  position: "absolute",
                  left: pos.x,
                  top: pos.y,
                  width: CARD_W,
                  transform: [{ rotate: pos.rotate + "deg" }],
                }}
              >
                {faceCard(card, "celeb-card-" + i, {})}
              </View>
            );
          })}
          <View
            style={{
              position: "absolute",
              left: width / 2 - 170,
              top: height / 2 - 84,
              width: 340,
              borderRadius: 16,
              backgroundColor: "#052e16",
              borderWidth: 2,
              borderColor: "#d4a017",
              padding: 20,
              alignItems: "center",
              ...CARD_SHADOW,
            }}
          >
            <Text style={{ fontSize: 34, fontWeight: "bold", color: "#facc15" }}>
              You win!
            </Text>
            <Text style={{ fontSize: 16, color: "#ffffff", marginTop: 6 }}>
              Finished in {moves} moves
            </Text>
            <Pressable onPress={newGamePressed}>
              <View
                style={{
                  marginTop: 14,
                  borderRadius: 10,
                  backgroundColor: "#ffffff",
                  paddingLeft: 18,
                  paddingRight: 18,
                  paddingTop: 9,
                  paddingBottom: 9,
                }}
              >
                <Text style={{ fontSize: 16, fontWeight: "bold", color: "#14532d" }}>
                  New game
                </Text>
              </View>
            </Pressable>
          </View>
        </View>
      ) : null}

      {lost ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            backgroundColor: "#000000",
            opacity: 0.45,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <View
            style={{
              width: 340,
              borderRadius: 16,
              backgroundColor: "#111827",
              borderWidth: 2,
              borderColor: "#86efac",
              padding: 20,
              alignItems: "center",
            }}
          >
            <Text style={{ fontSize: 28, fontWeight: "bold", color: "#ffffff" }}>
              No moves left
            </Text>
            <Text
              style={{
                fontSize: 15,
                color: "#d1d5db",
                marginTop: 6,
                textAlign: "center",
              }}
            >
              This game is stuck after {moves} moves.
            </Text>
            <View style={{ flexDirection: "row", marginTop: 14 }}>
              <Pressable onPress={newGamePressed}>
                <View
                  style={{
                    borderRadius: 10,
                    backgroundColor: "#ffffff",
                    paddingLeft: 16,
                    paddingRight: 16,
                    paddingTop: 9,
                    paddingBottom: 9,
                    marginRight: GAP,
                  }}
                >
                  <Text style={{ fontSize: 15, fontWeight: "bold", color: "#14532d" }}>
                    New game
                  </Text>
                </View>
              </Pressable>
              <Pressable onPress={() => setLoseDismissedFor(moves)}>
                <View
                  style={{
                    borderRadius: 10,
                    backgroundColor: "#374151",
                    paddingLeft: 16,
                    paddingRight: 16,
                    paddingTop: 9,
                    paddingBottom: 9,
                  }}
                >
                  <Text style={{ fontSize: 15, fontWeight: "bold", color: "#ffffff" }}>
                    Keep looking
                  </Text>
                </View>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}

// The legal target currently hovered by the dragged run, if any —
// resolveDrop's target without committing the move.
function resolveHover(
  game: GameState,
  session: DragSession,
  width: number,
  height: number,
): MoveTo | null {
  const outcome = resolveDrop(game, session, width, height);
  return outcome.kind === "moved" ? outcome.to : null;
}
