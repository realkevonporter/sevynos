// The same game written the way the on-device AI writes it — and the
// way any React Native developer writes it: `View`/`Text` from
// 'react-native', entered through AppRegistry. This is the exact
// import that failed on-device before P1-A (esbuild could not resolve
// 'react-native').
//
// P1-C: this is one of the two test apps the m9 check installs from
// test-bundles/ and runs headlessly (mount + one tap). It lives here,
// not as an inline string in app-build-test.js, so the host test and
// the image build prove the same source.
import * as React from "react";
import { AppRegistry, View, Text, Pressable } from "react-native";

type Mark = "X" | "O" | null;

const LINES = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6],
];

function winnerOf(squares: Mark[]): Mark {
  for (const [a, b, c] of LINES) {
    if (squares[a] && squares[a] === squares[b] && squares[a] === squares[c])
      return squares[a];
  }
  return null;
}

function App(): React.ReactElement {
  const [squares, setSquares] = React.useState<Mark[]>(Array(9).fill(null));
  const [turn, setTurn] = React.useState<"X" | "O">("X");
  const winner = winnerOf(squares);
  const full = squares.every(Boolean);
  const status = winner
    ? winner + " wins!"
    : full
      ? "Draw — tap New game"
      : turn + "'s turn";

  function tap(i: number): void {
    if (winner || squares[i]) return;
    const next = squares.slice();
    next[i] = turn;
    setSquares(next);
    setTurn(turn === "X" ? "O" : "X");
  }

  function reset(): void {
    setSquares(Array(9).fill(null));
    setTurn("X");
  }

  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: "#f9fafb" }}>
      <Text
        style={{
          fontSize: 20,
          fontWeight: "bold",
          color: "#111827",
          textAlign: "center",
        }}
      >
        Tic Tac Toe
      </Text>
      <Text style={{ fontSize: 15, color: "#6b7280", textAlign: "center", marginTop: 4 }}>
        {status}
      </Text>
      {[0, 1, 2].map((row) => (
        <View key={row} style={{ flexDirection: "row", marginTop: 8 }}>
          {[0, 1, 2].map((col) => {
            const i = row * 3 + col;
            return (
              <Pressable
                key={i}
                onPress={() => tap(i)}
                style={{
                  flex: 1,
                  height: 96,
                  margin: 4,
                  borderRadius: 8,
                  backgroundColor: "#ffffff",
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 36,
                    fontWeight: "bold",
                    color: "#111827",
                    textAlign: "center",
                  }}
                >
                  {squares[i] || ""}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ))}
      <Pressable
        onPress={reset}
        style={{
          height: 44,
          marginTop: 16,
          borderRadius: 8,
          backgroundColor: "#111827",
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ fontSize: 15, fontWeight: "bold", color: "#ffffff" }}>
          New game
        </Text>
      </Pressable>
    </View>
  );
}

AppRegistry.registerComponent("tictactoe-rn", () => App);
// On SevynOS there is no native side to call runApplication, so
// the entry calls it itself — and it must pass a rootTag: real
// react-native's renderApplication invariants on one. Tag 1 is the
// host's single root surface (the shim's AppRegistry returns
// { rootTag: 1 }); the v2 reconciler keeps one root.
AppRegistry.runApplication("tictactoe-rn", { rootTag: 1 });
