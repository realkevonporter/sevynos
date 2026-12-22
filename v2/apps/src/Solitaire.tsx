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
import { VectorIcon } from "./vector-icon";
import {
  subscribePointerMove,
  subscribePointerUp,
  type PressEvent,
} from "../../rn/renderer/sevyn-renderer";
import {
  beginDrag,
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
} from "./solitaire.js";

export { tableauOverlap };

const GAP = TABLE_GAP;
const PAD_V = TABLE_PAD_V;
const PAD_H = TABLE_PAD_H;
const HEADER_H = TABLE_HEADER_H;
const STATUS_H = 24;

const FELT = "#14532d";
const CARD_BACK = "#1e40af";
const CARD_BACK_EDGE = "#3b82f6";
const CARD_BACK_INNER = "#172554";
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

export function Solitaire(): React.ReactElement {
  const width = Sevyn.width || 800;
  const height = Sevyn.height || 500;
  const [game, setGame] = React.useState<GameState>(() => newGame());
  const [moves, setMoves] = React.useState(0);
  const [selection, setSelection] = React.useState<Selection>(null);
  const [message, setMessage] = React.useState(
    "Drag a card, or tap it then tap where it goes",
  );
  const [drag, setDrag] = React.useState<DragSession | null>(null);
  const [snapBack, setSnapBack] = React.useState<SnapBack | null>(null);
  const [muted, setMuted] = React.useState(false);

  // The pointer listeners subscribe once and read the latest state
  // through refs (the drag.ts optionsRef pattern).
  const stateRef = React.useRef({ game, moves, selection, drag, muted, width, height });
  stateRef.current = { game, moves, selection, drag, muted, width, height };
  const snapTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const tableauAvail = tableauAvailableHeight(height);
  const won = isWon(game);
  const counts = pileCounts(game);
  const status = won
    ? `Moves: ${moves} · Stock: ${game.stock.length} · You win!`
    : `Moves: ${moves} · Stock: ${game.stock.length} · ${message}`;

  const dragging = drag && drag.dragging ? drag : null;
  const glowTargets = dragging ? validDropTargets(game, dragging.from) : [];
  const hoverTarget = dragging
    ? (resolveHover(game, dragging, width, height) as MoveTo | null)
    : null;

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
    setGame(newGame());
    setMoves(0);
    setSelection(null);
    setDrag(null);
    setSnapBack(null);
    setMessage("Drag a card, or tap it then tap where it goes");
    play("shuffle");
  }

  function drawPressed(): void {
    const next = drawFromStock(game);
    setGame(next);
    setMoves(moves + 1);
    setSelection(null);
    setMessage(game.stock.length > 0 ? "Drew a card" : "Stock recycled");
    play(game.stock.length > 0 ? "flip" : "shuffle");
  }

  /** Attempt the pending selection's move to `to`; true on success. */
  function tryMove(to: MoveTo): boolean {
    if (!selection) return false;
    const flipped = moveFlipsCard(game, selection.from, to);
    const next = moveCards(game, selection.from, to, selectionCount(selection, game));
    if (!next) {
      setMessage("Can't move there");
      play("snapback");
      return false;
    }
    setGame(next);
    setMoves(moves + 1);
    setSelection(null);
    announce(next, "Drag a card, or tap it then tap where it goes");
    play(flipped ? "flip" : "drop");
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
        setMessage("Drag a card, or tap it then tap where it goes");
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
      setMessage("Drag a card, or tap it then tap where it goes");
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
    if (from.kind === "tableau") tableauCardClicked(from.column, from.index);
    else if (from.kind === "waste") wasteClicked();
    else foundationClicked(from.index);
  }

  /** Arm a drag from a card press; false when the press is a plain
   *  click (keyboard activation has no position to drag from). */
  function armDrag(ev: PressEvent, from: MoveFrom): boolean {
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
          "Drag a card, or tap it then tap where it goes",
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

  /** A card back with layered inner edges, so a face-down stack
   *  reads as a stack, not a flat rectangle. */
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
          backgroundColor: CARD_BACK,
          borderWidth: opts.glow ? 3 : 1,
          borderColor: opts.glow ? GLOW_BORDER : "#ffffff",
          padding: 5,
        }}
      >
        <View
          style={{
            flex: 1,
            borderRadius: 6,
            borderWidth: 2,
            borderColor: CARD_BACK_EDGE,
            padding: 4,
          }}
        >
          <View
            style={{
              flex: 1,
              borderRadius: 4,
              backgroundColor: CARD_BACK_INNER,
              borderWidth: 1,
              borderColor: CARD_BACK_EDGE,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            {opts.label ? (
              <Text style={{ fontSize: 13, fontWeight: "bold", color: "#ffffff" }}>
                {opts.label}
              </Text>
            ) : null}
          </View>
        </View>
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
          : "#d1d5db";
    return (
      <View
        key={key}
        style={{
          width: CARD_W,
          height: CARD_H,
          borderRadius: 8,
          backgroundColor: opts.hover ? HOVER_FILL : opts.dimmed ? "#d1d5db" : "#ffffff",
          borderWidth: opts.selected || opts.glow || opts.hover ? 3 : 1,
          borderColor,
          padding: 6,
        }}
      >
        <Text style={{ fontSize: 15, fontWeight: "bold", color: cardColor(card) }}>
          {cardLabel(card)}
        </Text>
        <Text
          style={{
            fontSize: 32,
            color: cardColor(card),
            textAlign: "center",
            marginTop: 12,
          }}
        >
          {suitSymbol(card.suit)}
        </Text>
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
          backgroundColor: opts.hover ? HOVER_FILL : FELT,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ fontSize: 20, color: opts.hover ? "#14532d" : "#ffffff" }}>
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
  if (dragging) {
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
          <Pressable onPress={(ev: PressEvent) => cardPressed(ev, { kind: "waste" })}>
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
                      style={{ marginTop: index === 0 ? 0 : -(CARD_H - overlap) }}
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
