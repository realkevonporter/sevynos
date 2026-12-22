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
import { View, Text, Pressable, Image } from "./host";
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
  shakeOffset,
  tableLayout,
  CARD_H,
  CARD_W,
  cardBackImagePath,
  cardImagePath,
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
  card: Card;
  rect: Rect;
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

// --- Card rendering (pre-rendered PNG art, 1.2.1) ------------------
// One host Image per card. The 1.2.0 live-SVG art cost 250-400
// Fabric Views per card through the SevynOS-side SVG renderer and
// froze the board on every animation frame; the same art is now
// PNG assets (generate-card-assets.py, assets/cards/ in the bundle).
// Card components are memoized so animation/drag re-renders of the
// root never re-render the board's cards.

const Badge = React.memo(function Badge(props: { count: number }): React.ReactElement {
  return (
    <View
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
        {String(props.count)}
      </Text>
    </View>
  );
});

const CardBackView = React.memo(function CardBackView(props: {
  badgeCount?: number;
  label?: string;
  glow?: boolean;
}): React.ReactElement {
  return (
    <View
      style={{
        width: CARD_W,
        height: CARD_H,
        borderRadius: 8,
        borderWidth: props.glow ? 3 : 1,
        borderColor: props.glow ? GLOW_BORDER : "#e5e7eb",
        overflow: "hidden",
        ...CARD_SHADOW,
      }}
    >
      <Image
        source={cardBackImagePath()}
        resizeMode="cover"
        style={{ width: CARD_W, height: CARD_H }}
      />
      {props.label ? (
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
            {props.label}
          </Text>
        </View>
      ) : null}
      {props.badgeCount !== undefined ? <Badge count={props.badgeCount} /> : null}
    </View>
  );
});

const CardFaceView = React.memo(function CardFaceView(props: {
  card: Card;
  selected?: boolean;
  glow?: boolean;
  hover?: boolean;
  dimmed?: boolean;
  badgeCount?: number;
}): React.ReactElement {
  const borderColor =
    props.hover || props.glow ? GLOW_BORDER : props.selected ? SELECT_BORDER : "#cbbf9d";
  return (
    <View
      style={{
        width: CARD_W,
        height: CARD_H,
        borderRadius: 8,
        borderWidth: props.selected || props.glow || props.hover ? 3 : 1,
        borderColor,
        overflow: "hidden",
        backgroundColor: "#fffdf4",
        opacity: props.dimmed ? 0.45 : 1,
        ...CARD_SHADOW,
      }}
    >
      <Image
        source={cardImagePath(props.card)}
        resizeMode="cover"
        style={{ width: CARD_W, height: CARD_H }}
      />
      {props.hover ? (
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
      {props.badgeCount !== undefined ? <Badge count={props.badgeCount} /> : null}
    </View>
  );
});

const EmptySlotView = React.memo(function EmptySlotView(props: {
  label: string;
  glow?: boolean;
  hover?: boolean;
}): React.ReactElement {
  return (
    <View
      style={{
        width: CARD_W,
        height: CARD_H,
        borderRadius: 8,
        borderWidth: props.glow || props.hover ? 3 : 1,
        borderColor: props.glow || props.hover ? GLOW_BORDER : SLOT_BORDER,
        backgroundColor: props.hover ? HOVER_FILL : "#0f4023",
        justifyContent: "center",
        alignItems: "center",
        opacity: 0.92,
      }}
    >
      <Text
        style={{
          fontSize: 30,
          color: props.hover ? "#14532d" : "#ffffff",
          opacity: 0.55,
        }}
      >
        {props.label}
      </Text>
    </View>
  );
});

/** A run of cards stacked with the tableau overlap, for overlays. */
function CardRun(props: { cards: Card[]; selected?: boolean }): React.ReactElement {
  return (
    <>
      {props.cards.map((card, i) => (
        <View key={card.id} style={{ marginTop: i === 0 ? 0 : -(CARD_H - 30) }}>
          <CardFaceView card={card} selected={props.selected} />
        </View>
      ))}
    </>
  );
}

// Animation overlays own their frame clocks: a 16ms tick re-renders
// only the overlay subtree, never the board (1.2.0 ticked root
// state, re-rendering 5,000+ SVG Views per frame).

function useFrameClock(duration: number, onDone: () => void): number {
  const [now, setNow] = React.useState(() => Date.now());
  const startedAt = React.useRef(Date.now());
  const doneRef = React.useRef(false);
  const onDoneRef = React.useRef(onDone);
  onDoneRef.current = onDone;
  React.useEffect(() => {
    let t: ReturnType<typeof setTimeout>;
    const step = () => {
      if (Date.now() - startedAt.current >= duration) {
        if (!doneRef.current) {
          doneRef.current = true;
          onDoneRef.current();
        }
        return;
      }
      setNow(Date.now());
      t = setTimeout(step, 16);
    };
    t = setTimeout(step, 16);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [duration]);
  return (now - startedAt.current) / duration;
}

function FlyOverlay(props: { fly: Fly; onDone: () => void }): React.ReactElement {
  const t = useFrameClock(props.fly.duration, props.onDone);
  const pos = flyPosition(props.fly.from, props.fly.to, t);
  const lift = Math.sin(Math.max(0, Math.min(1, t)) * Math.PI) * 10;
  return (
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
      <CardRun cards={props.fly.cards} selected />
    </View>
  );
}

function SnapOverlay(props: { snap: SnapBack; onDone: () => void }): React.ReactElement {
  const t = useFrameClock(180, props.onDone);
  const pos = snapBackPosition(props.snap.from, props.snap.to, t);
  return (
    <View style={{ position: "absolute", left: pos.x, top: pos.y, width: CARD_W }}>
      <CardRun cards={props.snap.cards} />
    </View>
  );
}

function ShakeOverlay(props: { shake: Shake; onDone: () => void }): React.ReactElement {
  const t = useFrameClock(320, props.onDone);
  return (
    <View
      style={{
        position: "absolute",
        left: props.shake.rect.x + shakeOffset(t),
        top: props.shake.rect.y,
        width: CARD_W,
      }}
    >
      <CardFaceView card={props.shake.card} />
    </View>
  );
}

function Celebration(props: {
  width: number;
  height: number;
  moves: number;
  onNewGame: () => void;
}): React.ReactElement {
  const [celebT, setCelebT] = React.useState(0);
  React.useEffect(() => {
    // Self-rescheduling setTimeout: no setInterval in this runtime.
    let t: ReturnType<typeof setTimeout>;
    const tick = () => {
      setCelebT((v) => (v + 0.02) % 1.4);
      t = setTimeout(tick, 50);
    };
    t = setTimeout(tick, 50);
    return () => clearTimeout(t);
  }, []);
  return (
    <View style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0 }}>
      {Array.from({ length: 16 }, (_, i) => {
        const pos = celebrationPosition(i, celebT, props.width, props.height);
        const card: Card = {
          id: "celeb-" + i,
          suit: SUITS[i % 4],
          rank: 13 - (i % 4),
          faceUp: true,
        };
        // Celebration cards need real ids for their PNG art.
        card.id =
          (card.rank === 13
            ? "K"
            : card.rank === 12
              ? "Q"
              : card.rank === 11
                ? "J"
                : "10") + card.suit;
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
            <CardFaceView card={card} />
          </View>
        );
      })}
      <View
        style={{
          position: "absolute",
          left: props.width / 2 - 170,
          top: props.height / 2 - 84,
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
          Finished in {props.moves} moves
        </Text>
        <Pressable onPress={props.onNewGame}>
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
  const [loseDismissedFor, setLoseDismissedFor] = React.useState(-1);
  const [muted, setMuted] = React.useState(false);
  const lastClickRef = React.useRef<{ key: string; at: number }>({ key: "", at: 0 });

  // The pointer listeners subscribe once and read the latest state
  // through refs (the drag.ts optionsRef pattern).
  const stateRef = React.useRef({ game, moves, selection, drag, muted, width, height });
  stateRef.current = { game, moves, selection, drag, muted, width, height };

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

  // Overlays own their frame clocks; root state changes once at
  // animation start and once at commit — never per frame.
  function startFly(f: Fly): void {
    setFly(f);
  }

  function flyDone(): void {
    const f = fly;
    setFly(null);
    if (f) f.commit();
  }

  function startShake(card: Card, from: MoveFrom): void {
    setShake({
      card,
      rect: originRect(game, from, width, height),
      startedAt: Date.now(),
    });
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
    setFly(null);
    setShake(null);
    setDealStep(0);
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
      if (run.length === 1) startShake(run[0], from);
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
      startShake(run[0], from);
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
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function startSnapBack(snap: SnapBack): void {
    setSnapBack(snap);
  }

  // --- rendering helpers ---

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

  // The floating run: fly/snap/shake overlays own their clocks;
  // the drag run follows the pointer (memoized cards, so a pointer
  // move re-renders only this overlay + cheap board wrappers).
  let overlay: React.ReactElement | null = null;
  if (fly) {
    overlay = <FlyOverlay fly={fly} onDone={flyDone} />;
  } else if (dragging) {
    const rect = dragRect(dragging);
    overlay = (
      <View style={{ position: "absolute", left: rect.x, top: rect.y, width: CARD_W }}>
        <CardRun cards={dragging.cards} selected />
      </View>
    );
  } else if (snapBack) {
    overlay = <SnapOverlay snap={snapBack} onDone={() => setSnapBack(null)} />;
  } else if (shake) {
    overlay = <ShakeOverlay shake={shake} onDone={() => setShake(null)} />;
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
          {game.stock.length > 0 ? (
            <CardBackView badgeCount={counts.stock} label="Draw" />
          ) : (
            <EmptySlotView label="Draw" />
          )}
        </Pressable>
        <View style={{ width: GAP }} />
        {wasteTop ? (
          <Pressable onPress={(ev: PressEvent) => cardPressed(ev, { kind: "waste" })}>
            <CardFaceView
              card={wasteTop}
              selected={isSelected(selection, "waste", 0, 0)}
              dimmed={inDragSource("waste", 0, 0) || shake?.card.id === wasteTop.id}
              badgeCount={counts.waste}
            />
          </Pressable>
        ) : (
          <EmptySlotView label="" />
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
                {top ? (
                  <CardFaceView
                    card={top}
                    selected={isSelected(selection, "foundation", i, 0)}
                    dimmed={inDragSource("foundation", i, 0)}
                    badgeCount={counts.foundations[i]}
                    glow={glow.glow}
                    hover={glow.hover}
                  />
                ) : (
                  <EmptySlotView
                    label={suitSymbol(SUITS[i])}
                    glow={glow.glow}
                    hover={glow.hover}
                  />
                )}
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
                  <EmptySlotView label="Empty" glow={glow.glow} hover={glow.hover} />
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
                        {card.faceUp ? (
                          <CardFaceView
                            card={card}
                            selected={isSelected(selection, "tableau", col, index)}
                            dimmed={
                              inDragSource("tableau", col, index) ||
                              shake?.card.id === card.id
                            }
                            glow={topGlow.glow}
                            hover={topGlow.hover}
                          />
                        ) : (
                          <CardBackView badgeCount={badgeHere} />
                        )}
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
        <Celebration
          width={width}
          height={height}
          moves={moves}
          onNewGame={newGamePressed}
        />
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
