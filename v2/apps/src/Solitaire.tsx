// SevynOS v2 — Klondike Solitaire.
//
// Tap-to-move: tap a face-up card to select it (plus every card
// below it in its column), then tap where it goes — another
// tableau column, a foundation slot, or an empty column. Tap the
// selected card again to deselect. Tap the stock to draw.
//
// useState + event handlers only: NO effects, NO timers (the
// Fabric effects gap — effects don't reliably fire). The table is
// a fixed surface: felt-green background, white cards; no theme
// reads, no CLI, no permissions.

import * as React from "react";
import { View, Text, Pressable } from "./host";
import {
  cardColor,
  cardLabel,
  drawFromStock,
  isWon,
  moveCards,
  newGame,
  suitSymbol,
  SUITS,
  topCard,
  type Card,
  type GameState,
  type MoveFrom,
} from "./solitaire.js";

const CARD_W = 96;
const CARD_H = 112;
const HEADER_H = 36;
const STATUS_H = 24;
const GAP = 8;
const PAD_V = 8;
const PAD_H = 16;

const FELT = "#14532d";
const CARD_BACK = "#1e40af";
const SELECT_BORDER = "#7c3aed";
const SLOT_BORDER = "#86efac";

type Selection = { from: MoveFrom } | null;

/**
 * The visible strip of each card in a tableau column of
 * `columnLength` cards, so the whole column fits in
 * `availableHeight`: the top card is full-height, every card
 * below it shows at least this strip (clamped so a strip never
 * drops below 8px or grows past 30px).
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

function selectionCount(sel: Selection, game: GameState): number {
  if (!sel) return 0;
  if (sel.from.kind === "tableau") {
    return game.tableau[sel.from.column].length - sel.from.index;
  }
  return 1;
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

export function Solitaire(): React.ReactElement {
  const height = Sevyn.height || 500;
  const [game, setGame] = React.useState<GameState>(() => newGame());
  const [moves, setMoves] = React.useState(0);
  const [selection, setSelection] = React.useState<Selection>(null);
  const [message, setMessage] = React.useState("Tap a card, then tap where it goes");

  const tableauAvail =
    height - PAD_V - HEADER_H - GAP - CARD_H - GAP - GAP - STATUS_H - PAD_V;
  const won = isWon(game);
  const status = won
    ? `Moves: ${moves} · Stock: ${game.stock.length} · You win!`
    : `Moves: ${moves} · Stock: ${game.stock.length} · ${message}`;

  function newGamePressed(): void {
    setGame(newGame());
    setMoves(0);
    setSelection(null);
    setMessage("Tap a card, then tap where it goes");
  }

  function drawPressed(): void {
    setGame(drawFromStock(game));
    setMoves(moves + 1);
    setSelection(null);
    setMessage(game.stock.length > 0 ? "Drew a card" : "Stock recycled");
  }

  /** Attempt the pending selection's move to `to`; true on success. */
  function tryMove(
    to: { kind: "foundation"; index: number } | { kind: "tableau"; column: number },
  ): boolean {
    if (!selection) return false;
    const next = moveCards(game, selection.from, to, selectionCount(selection, game));
    if (!next) {
      setMessage("Can't move there");
      return false;
    }
    setGame(next);
    setMoves(moves + 1);
    setSelection(null);
    setMessage("Tap a card, then tap where it goes");
    return true;
  }

  function tableauCardPressed(column: number, index: number): void {
    const card = game.tableau[column][index];
    if (!card.faceUp) {
      setMessage("That card is face down");
      return;
    }
    // Same column as the selection: re-select from the tapped card
    // (tapping the selected card itself deselects).
    if (
      selection &&
      selection.from.kind === "tableau" &&
      selection.from.column === column
    ) {
      if (selection.from.index === index) {
        setSelection(null);
        setMessage("Tap a card, then tap where it goes");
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

  function tableauEmptyPressed(column: number): void {
    if (selection) tryMove({ kind: "tableau", column });
  }

  function wastePressed(): void {
    const card = topCard(game.waste);
    if (!card) return;
    if (selection && selection.from.kind === "waste") {
      setSelection(null);
      setMessage("Tap a card, then tap where it goes");
      return;
    }
    setSelection({ from: { kind: "waste" } });
    setMessage("Selected: " + cardLabel(card));
  }

  function foundationPressed(index: number): void {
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

  function renderCard(
    card: Card,
    selected: boolean,
    onPress: () => void,
    key: string,
  ): React.ReactElement {
    if (!card.faceUp) {
      return (
        <Pressable key={key} onPress={onPress}>
          <View
            style={{
              width: CARD_W,
              height: CARD_H,
              borderRadius: 8,
              backgroundColor: CARD_BACK,
              borderWidth: 1,
              borderColor: "#ffffff",
            }}
          />
        </Pressable>
      );
    }
    return (
      <Pressable key={key} onPress={onPress}>
        <View
          style={{
            width: CARD_W,
            height: CARD_H,
            borderRadius: 8,
            backgroundColor: "#ffffff",
            borderWidth: selected ? 3 : 1,
            borderColor: selected ? SELECT_BORDER : "#d1d5db",
            padding: 6,
          }}
        >
          <Text
            style={{
              fontSize: 15,
              fontWeight: "bold",
              color: cardColor(card),
            }}
          >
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
        </View>
      </Pressable>
    );
  }

  const wasteTop = topCard(game.waste);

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
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          height: HEADER_H,
        }}
      >
        <Text style={{ fontSize: 20, fontWeight: "bold", color: "#ffffff" }}>
          Solitaire
        </Text>
        <Text style={{ fontSize: 15, color: "#ffffff", marginLeft: 16 }}>
          Moves: {moves}
        </Text>
        <View style={{ flex: 1 }} />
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
            <View
              style={{
                width: CARD_W,
                height: CARD_H,
                borderRadius: 8,
                backgroundColor: CARD_BACK,
                borderWidth: 1,
                borderColor: "#ffffff",
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text style={{ fontSize: 13, color: "#ffffff" }}>Draw</Text>
            </View>
          ) : (
            <View
              style={{
                width: CARD_W,
                height: CARD_H,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: SLOT_BORDER,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text style={{ fontSize: 13, color: "#ffffff" }}>Draw</Text>
            </View>
          )}
        </Pressable>
        <View style={{ width: GAP }} />
        {wasteTop ? (
          renderCard(
            wasteTop,
            isSelected(selection, "waste", 0, 0),
            wastePressed,
            "waste",
          )
        ) : (
          <View
            style={{
              width: CARD_W,
              height: CARD_H,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: SLOT_BORDER,
            }}
          />
        )}
        <View style={{ flex: 1 }} />
        {game.foundations.map((pile, i) => {
          const top = topCard(pile);
          return (
            <View key={i} style={{ marginLeft: i === 0 ? 0 : GAP }}>
              {top ? (
                renderCard(
                  top,
                  isSelected(selection, "foundation", i, 0),
                  () => foundationPressed(i),
                  "foundation-" + i,
                )
              ) : (
                <Pressable onPress={() => foundationPressed(i)}>
                  <View
                    style={{
                      width: CARD_W,
                      height: CARD_H,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: SLOT_BORDER,
                      justifyContent: "center",
                      alignItems: "center",
                    }}
                  >
                    <Text style={{ fontSize: 20, color: "#ffffff" }}>
                      {suitSymbol(SUITS[i])}
                    </Text>
                  </View>
                </Pressable>
              )}
            </View>
          );
        })}
      </View>

      <View style={{ flexDirection: "row", marginTop: GAP }}>
        {game.tableau.map((pile, col) => {
          const overlap = tableauOverlap(pile.length, tableauAvail, CARD_H);
          return (
            <View
              key={col}
              style={{ width: CARD_W, marginRight: col === 6 ? 0 : GAP * 2 }}
            >
              {pile.length === 0 ? (
                <Pressable onPress={() => tableauEmptyPressed(col)}>
                  <View
                    style={{
                      width: CARD_W,
                      height: CARD_H,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: SLOT_BORDER,
                      justifyContent: "center",
                      alignItems: "center",
                    }}
                  >
                    <Text style={{ fontSize: 13, color: "#bbf7d0" }}>Empty</Text>
                  </View>
                </Pressable>
              ) : (
                pile.map((card, index) => (
                  <View
                    key={card.id}
                    style={{ marginTop: index === 0 ? 0 : -(CARD_H - overlap) }}
                  >
                    {renderCard(
                      card,
                      isSelected(selection, "tableau", col, index),
                      () => tableauCardPressed(col, index),
                      card.id,
                    )}
                  </View>
                ))
              )}
            </View>
          );
        })}
      </View>

      <View style={{ marginTop: GAP, height: STATUS_H, justifyContent: "center" }}>
        <Text style={{ fontSize: 15, color: "#ffffff" }}>{status}</Text>
      </View>
    </View>
  );
}
