// SevynOS v2 M3 — the generic stock-app screen.
//
// One template serves every stock app: the host passes the app's
// identity (Sevyn.appId / appName / appColor, from the manifest via
// appd) and the app renders its own window — body with real content
// for that app. The window frame (title bar + buttons) is drawn by
// the compositor (S2 removed the app's own header); the app fills
// the whole client surface.
//
// M9 gives each stock app a real first screen instead of the empty
// glyph tile: a working calculator, a real month calendar, notes
// backed by /data/notes via `sevyn files`, the store listing the
// actually installed apps, and honest designed states (no fake
// content) for photos, camera, and messages. Music is a real app
// with its own bundle (src/Music.tsx) — it no longer renders here.
//
// The close X calls Sevyn.closeApp(): the host exits 0 and appd
// reports STOPPED. (The compositor's window close button does the
// same through the host's close handler.)

import * as React from "react";
import { View, Text, Image, Pressable, ScrollView, TextInput } from "./host";
import {
  subscribeStatus,
  getStatusSnapshot,
  subscribeApps,
  getAppsSnapshot,
  subscribeSurfaceSize,
  getSurfaceSizeSnapshot,
} from "../../rn/renderer/sevyn-renderer";
import { runCli } from "./cli";
import { getOpenFile, subscribeOpenFile } from "./open-file";
import { appIconHeroPath, appIconLargePath, appIconSmallPath } from "./icons";
import { typeStyle, useTheme } from "./theme";

function statusText(status: { [key: string]: string }): string {
  const battery = status.battery ?? "—";
  const volume = status.volume ?? "—";
  const wifi = status.wifi === "on" ? "Wi-Fi" : "offline";
  return `Status: ${wifi} · ${battery}% · Vol ${volume}`;
}

// Shared card: the elevated surface on the app body (the old
// light-only comment above is retired — the palette is the theme).
function Card(props: { children: React.ReactNode }): React.ReactElement {
  const { colors } = useTheme();
  return (
    <View
      style={{
        backgroundColor: colors.elevated,
        borderRadius: 12,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 12,
        paddingBottom: 12,
      }}
    >
      {props.children}
    </View>
  );
}

function EmptyState(props: {
  glyph: string;
  color: string;
  title: string;
  body: string;
  footer?: string;
}): React.ReactElement {
  const { colors } = useTheme();
  return (
    <View
      style={{
        flex: 1,
        justifyContent: "center",
        alignItems: "center",
        paddingLeft: 24,
        paddingRight: 24,
      }}
    >
      <View
        style={{
          width: 72,
          height: 72,
          backgroundColor: props.color,
          borderRadius: 18,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text
          style={{
            fontSize: 36,
            fontWeight: "bold",
            color: "#ffffff",
            textAlign: "center",
          }}
        >
          {props.glyph}
        </Text>
        <Image
          source={appIconLargePath(Sevyn.appId)}
          style={{
            width: 72,
            height: 72,
            position: "absolute",
            left: 0,
            top: 0,
          }}
        />
      </View>
      <Text
        style={{
          ...typeStyle("title2"),
          fontWeight: "bold",
          color: colors.textPrimary,
          textAlign: "center",
          marginTop: 16,
        }}
      >
        {props.title}
      </Text>
      <Text
        style={{
          ...typeStyle("body"),
          color: colors.textSecondary,
          textAlign: "center",
          marginTop: 8,
        }}
      >
        {props.body}
      </Text>
      {props.footer ? (
        <Text
          style={{
            ...typeStyle("body"),
            color: colors.textSecondary,
            textAlign: "center",
            marginTop: 16,
          }}
        >
          {props.footer}
        </Text>
      ) : null}
    </View>
  );
}

// --- Calculator: real arithmetic in React state. -------------------
function applyOp(acc: number, input: number, op: string): number | null {
  if (op === "+") return acc + input;
  if (op === "−") return acc - input;
  if (op === "×") return acc * input;
  if (op === "÷") return input === 0 ? null : acc / input;
  return null;
}

function formatNum(n: number): string {
  if (!Number.isFinite(n)) return "Error";
  const s = String(Math.round(n * 1e10) / 1e10);
  return s;
}

function Calculator(): React.ReactElement {
  const { colors } = useTheme();
  const [display, setDisplay] = React.useState<string>("0");
  const [acc, setAcc] = React.useState<number | null>(null);
  const [op, setOp] = React.useState<string | null>(null);
  const [fresh, setFresh] = React.useState<boolean>(true);

  function digit(d: string): void {
    if (fresh) {
      setDisplay(d);
      setFresh(false);
    } else {
      setDisplay(display === "0" ? d : display + d);
    }
  }
  function dot(): void {
    if (fresh) {
      setDisplay("0.");
      setFresh(false);
    } else if (!display.includes(".")) {
      setDisplay(display + ".");
    }
  }
  function clearAll(): void {
    setDisplay("0");
    setAcc(null);
    setOp(null);
    setFresh(true);
  }
  function backspace(): void {
    if (fresh) return;
    const next = display.slice(0, -1);
    setDisplay(next === "" || next === "-" ? "0" : next);
  }
  function percent(): void {
    const v = parseFloat(display);
    if (Number.isNaN(v)) return;
    setDisplay(formatNum(v / 100));
    setFresh(true);
  }
  function operator(nextOp: string): void {
    const input = parseFloat(display);
    if (acc !== null && op !== null && !fresh) {
      const result = applyOp(acc, input, op);
      if (result === null) {
        setDisplay("Error");
        setAcc(null);
        setOp(null);
        setFresh(true);
        return;
      }
      setAcc(result);
      setDisplay(formatNum(result));
    } else if (!Number.isNaN(input)) {
      setAcc(input);
    }
    setOp(nextOp);
    setFresh(true);
  }
  function equals(): void {
    if (acc === null || op === null) return;
    const input = parseFloat(display);
    const result = applyOp(acc, input, op);
    setDisplay(result === null ? "Error" : formatNum(result));
    setAcc(null);
    setOp(null);
    setFresh(true);
  }

  function key(
    label: string,
    onPress: () => void,
    flex = 1,
    dark = false,
  ): React.ReactElement {
    return (
      <Pressable
        key={label + String(flex)}
        onPress={onPress}
        style={{
          flex,
          height: 52,
          borderRadius: 8,
          backgroundColor: dark ? colors.textPrimary : colors.elevated,
          justifyContent: "center",
          alignItems: "center",
          margin: 4,
        }}
      >
        <Text
          style={{
            // Keys stay 20px: the e2e taps calculator keys by fontSize.
            fontSize: 20,
            color: dark ? colors.appBody : colors.textPrimary,
            textAlign: "center",
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  return (
    <View style={{ flex: 1, padding: 16 }}>
      <View
        style={{
          backgroundColor: colors.elevated,
          borderRadius: 12,
          paddingLeft: 16,
          paddingRight: 16,
          paddingTop: 16,
          paddingBottom: 16,
          alignItems: "flex-end",
        }}
      >
        {/* The display stays 32px: the e2e asserts the result at 32px. */}
        <Text style={{ fontSize: 32, color: colors.textPrimary, textAlign: "right" }}>
          {display}
        </Text>
      </View>
      <View style={{ flexDirection: "row", marginTop: 12 }}>
        {key("C", clearAll)}
        {key("⌫", backspace)}
        {key("%", percent)}
        {key("÷", () => operator("÷"), 1, true)}
      </View>
      <View style={{ flexDirection: "row" }}>
        {key("7", () => digit("7"))}
        {key("8", () => digit("8"))}
        {key("9", () => digit("9"))}
        {key("×", () => operator("×"), 1, true)}
      </View>
      <View style={{ flexDirection: "row" }}>
        {key("4", () => digit("4"))}
        {key("5", () => digit("5"))}
        {key("6", () => digit("6"))}
        {key("−", () => operator("−"), 1, true)}
      </View>
      <View style={{ flexDirection: "row" }}>
        {key("1", () => digit("1"))}
        {key("2", () => digit("2"))}
        {key("3", () => digit("3"))}
        {key("+", () => operator("+"), 1, true)}
      </View>
      <View style={{ flexDirection: "row" }}>
        {key("0", () => digit("0"), 2)}
        {key(".", dot)}
        {key("=", equals, 1, true)}
      </View>
    </View>
  );
}

// --- Calendar: the real current month from Date. -------------------
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const WEEKDAYS = ["S", "M", "T", "W", "T", "F", "S"];

function Calendar(): React.ReactElement {
  const { colors } = useTheme();
  const now = new Date();
  const [cursor, setCursor] = React.useState({ y: now.getFullYear(), m: now.getMonth() });
  const first = new Date(cursor.y, cursor.m, 1);
  const startDay = first.getDay();
  const daysInMonth = new Date(cursor.y, cursor.m + 1, 0).getDate();
  const isThisMonth = cursor.y === now.getFullYear() && cursor.m === now.getMonth();
  const cells: (number | null)[] = [];
  for (let i = 0; i < startDay; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);
  const weeks: (number | null)[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));

  function step(delta: number): void {
    let m = cursor.m + delta;
    let y = cursor.y;
    if (m < 0) {
      m = 11;
      y -= 1;
    } else if (m > 11) {
      m = 0;
      y += 1;
    }
    setCursor({ y, m });
  }

  return (
    <View style={{ flex: 1, padding: 16 }}>
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <Pressable
          onPress={() => step(-1)}
          style={{
            width: 36,
            height: 36,
            borderRadius: 8,
            backgroundColor: colors.elevated,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text
            style={{
              ...typeStyle("title2"),
              color: colors.textPrimary,
              textAlign: "center",
            }}
          >
            {"<"}
          </Text>
        </Pressable>
        <Text
          style={{
            ...typeStyle("title2"),
            fontWeight: "bold",
            color: colors.textPrimary,
            flex: 1,
            textAlign: "center",
          }}
        >
          {MONTHS[cursor.m]} {cursor.y}
        </Text>
        <Pressable
          onPress={() => step(1)}
          style={{
            width: 36,
            height: 36,
            borderRadius: 8,
            backgroundColor: colors.elevated,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text
            style={{
              ...typeStyle("title2"),
              color: colors.textPrimary,
              textAlign: "center",
            }}
          >
            {">"}
          </Text>
        </Pressable>
      </View>
      <View style={{ flexDirection: "row", marginTop: 16 }}>
        {WEEKDAYS.map((d, i) => (
          <Text
            key={i}
            style={{
              flex: 1,
              ...typeStyle("body"),
              fontWeight: "bold",
              color: colors.textSecondary,
              textAlign: "center",
            }}
          >
            {d}
          </Text>
        ))}
      </View>
      {weeks.map((week, wi) => (
        <View key={wi} style={{ flexDirection: "row", marginTop: 4 }}>
          {week.map((d, di) => {
            const isToday = isThisMonth && d === now.getDate();
            return (
              <View key={di} style={{ flex: 1, alignItems: "center" }}>
                {d === null ? null : (
                  <View
                    style={{
                      width: 32,
                      height: 32,
                      borderRadius: 16,
                      backgroundColor: isToday ? colors.textPrimary : "#00000000",
                      justifyContent: "center",
                      alignItems: "center",
                    }}
                  >
                    <Text
                      style={{
                        ...typeStyle("body"),
                        fontWeight: isToday ? "bold" : "normal",
                        color: isToday ? colors.appBody : colors.textPrimary,
                        textAlign: "center",
                      }}
                    >
                      {String(d)}
                    </Text>
                  </View>
                )}
              </View>
            );
          })}
        </View>
      ))}
    </View>
  );
}

// --- Notes: real notes in /data/notes via `sevyn files`. -----------
function listNotes(): string[] {
  const { code, out } = runCli("sevyn files list /data/notes");
  if (code !== 0) return [];
  const names: string[] = [];
  for (const line of out.split("\n")) {
    if (line.startsWith("f ")) names.push(line.slice(2));
  }
  return names;
}

/** The file name of a path ("/data/notes/Note 1" -> "Note 1"). */
function baseName(path: string): string {
  const i = path.lastIndexOf("/");
  return i >= 0 ? path.slice(i + 1) : path;
}

/** The parent directory of a path ("/data/notes/Note 1" -> "/data/notes"). */
function parentDir(path: string): string {
  const i = path.lastIndexOf("/");
  return i > 0 ? path.slice(0, i) : "/";
}

/**
 * Double-quote a path for a `sevyn files` command line, so a name
 * with a space stays one argument (the host's exec honours quotes).
 */
function quotePath(path: string): string {
  return '"' + path.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

// Find in note (gap unit 5, audit #6): all case-insensitive,
// non-overlapping occurrences of the query, in order. An empty query
// has no matches — the caller clears the match instead.
function findMatches(text: string, query: string): Array<{ start: number; end: number }> {
  if (query === "") return [];
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  const out: Array<{ start: number; end: number }> = [];
  let i = lower.indexOf(q);
  while (i >= 0) {
    out.push({ start: i, end: i + q.length });
    i = lower.indexOf(q, i + q.length);
  }
  return out;
}

function Notes(): React.ReactElement {
  const { colors } = useTheme();
  const [names, setNames] = React.useState<string[]>(() => listNotes());
  // The open file, as a FULL path ("/data/notes/Note 1" for a note
  // from the list, or any path Files opened — a .txt from anywhere
  // keeps its location, and save writes back to it).
  const [open, setOpen] = React.useState<string | null>(null);
  const [body, setBody] = React.useState<string>("");
  const [saved, setSaved] = React.useState<string>("");

  // Open-with: a file launched from Files (Sevyn.openFile at
  // launch, or an EVENT OPEN while already running) opens here.
  // openPath is a hoisted function declaration, so the mount effect
  // below may reference it before its definition in the source.
  React.useEffect(() => {
    const initial = getOpenFile();
    if (initial !== null) openPath(initial);
    subscribeOpenFile((p) => openPath(p));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // --- Find in note (gap unit 5, audit #6). -------------------------
  // Ctrl+F (or the Find button) opens the bar; typing selects the
  // first match, Enter goes to the next (wrapping), Shift+Enter to
  // the previous (wrapping), Esc closes the bar and returns focus to
  // the note. The match is shown by selecting it through the
  // renderer's controlled `selection` prop (unit-3 model), so a match
  // can be copied with Ctrl+C like any selection.
  const [findOpen, setFindOpen] = React.useState(false);
  const [findQuery, setFindQuery] = React.useState("");
  const [findIndex, setFindIndex] = React.useState(-1);
  const [findSel, setFindSel] = React.useState<{
    start: number;
    end: number;
  } | null>(null);

  function resetFind(): void {
    setFindOpen(false);
    setFindQuery("");
    setFindIndex(-1);
    setFindSel(null);
  }

  function openFind(): void {
    setFindOpen(true);
    setFindQuery("");
    setFindIndex(-1);
    setFindSel(null);
  }

  function onFindQueryChange(q: string): void {
    setFindQuery(q);
    if (q === "") {
      // Empty query clears the match: collapse the selection to the
      // start of the last match (or the start of the note).
      setFindIndex(-1);
      const at = findSel ? findSel.start : 0;
      setFindSel({ start: at, end: at });
      return;
    }
    const m = findMatches(body, q);
    if (m.length === 0) {
      // No match: report honestly and change nothing — the previous
      // selection (if any) stays where it was, and nothing crashes.
      setFindIndex(-1);
      return;
    }
    setFindIndex(0);
    setFindSel(m[0]);
  }

  function jumpFind(dir: 1 | -1): void {
    const m = findMatches(body, findQuery);
    if (m.length === 0) return;
    const next =
      findIndex < 0
        ? dir === 1
          ? 0
          : m.length - 1
        : (findIndex + dir + m.length) % m.length;
    setFindIndex(next);
    setFindSel(m[next]);
  }

  function onNoteSelectionChange(e: {
    nativeEvent: { selection: { start: number; end: number } };
  }): void {
    const s = e.nativeEvent.selection;
    // The user moved the caret by other means (arrows, click,
    // typing): the find match is no longer the selection, so drop
    // it — otherwise the bar would show an "i of N" that no longer
    // points anywhere, and the renderer contract asks the app to
    // clear the prop when the selection diverges.
    if (findSel && (s.start !== findSel.start || s.end !== findSel.end)) {
      setFindSel(null);
      setFindIndex(-1);
    }
  }

  // Open a file by full path — a note from the list, or a text file
  // Files opened from anywhere. Save writes back to this path.
  function openPath(path: string): void {
    const { code, out } = runCli("sevyn files cat " + quotePath(path));
    resetFind();
    setOpen(path);
    setBody(code === 0 ? out : "");
    // A failed read must not blank silently (GF65: a missing cli.exec
    // grant showed an empty editor with no error). Surface it on the
    // same status line saveNote uses.
    setSaved(code === 0 ? "" : "Could not open file.");
  }

  function openNote(name: string): void {
    openPath("/data/notes/" + name);
  }

  function newNote(): void {
    const path = "/data/notes/Note " + (names.length + 1);
    resetFind();
    setOpen(path);
    setBody("");
    setSaved("");
  }

  function saveNote(): void {
    if (!open) return;
    // The open file may live anywhere (a .txt from Files), so make
    // its parent directory, not just /data/notes.
    runCli("sevyn files mkdir " + quotePath(parentDir(open)));
    // `files write` joins its arguments with spaces; quote the
    // path so a name with a space stays one argument. Long notes
    // hit the host's 64-token CLI cap — v1 keeps notes short.
    const { code } = runCli("sevyn files write " + quotePath(open) + " " + body);
    if (code !== 0) {
      setSaved("Could not save.");
      return;
    }
    setNames(listNotes());
    setSaved("Saved.");
    Sevyn.log("NOTES saved=" + open);
  }

  // Save (gap unit 6, audit #7): Ctrl+S is the explicit save
  // gesture — it calls saveNote above, which writes the current
  // note to its backing file in /data/notes (Notes has no
  // auto-save; the Save button is the same call). Editing after a
  // save clears the "Saved." line, so the feedback only ever means
  // the file on disk matches what is on screen.
  function onNoteBodyChange(t: string): void {
    setBody(t);
    setSaved("");
  }

  const matches = findQuery === "" ? [] : findMatches(body, findQuery);
  const findCountText =
    findQuery === ""
      ? ""
      : matches.length === 0
        ? "No matches"
        : findIndex >= 0
          ? findIndex + 1 + " of " + matches.length
          : matches.length + " matches";

  if (open !== null) {
    return (
      <View style={{ flex: 1, padding: 16 }}>
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Pressable
            onPress={() => {
              resetFind();
              setOpen(null);
              setNames(listNotes());
            }}
            style={{
              height: 36,
              borderRadius: 8,
              backgroundColor: colors.hover,
              justifyContent: "center",
              alignItems: "center",
              paddingLeft: 12,
              paddingRight: 12,
              marginRight: 12,
            }}
          >
            <Text style={{ ...typeStyle("title3"), color: colors.textPrimary }}>
              {"< Notes"}
            </Text>
          </Pressable>
          <Text
            style={{
              ...typeStyle("title2"),
              fontWeight: "bold",
              color: colors.textPrimary,
              flex: 1,
            }}
          >
            {baseName(open)}
          </Text>
          <Pressable
            onPress={openFind}
            style={{
              height: 36,
              borderRadius: 8,
              backgroundColor: colors.hover,
              justifyContent: "center",
              alignItems: "center",
              paddingLeft: 16,
              paddingRight: 16,
              marginRight: 12,
            }}
          >
            <Text style={{ ...typeStyle("title3"), color: colors.textPrimary }}>
              Find
            </Text>
          </Pressable>
          <Pressable
            onPress={saveNote}
            style={{
              height: 36,
              borderRadius: 8,
              backgroundColor: colors.textPrimary,
              justifyContent: "center",
              alignItems: "center",
              paddingLeft: 16,
              paddingRight: 16,
            }}
          >
            <Text
              style={{
                ...typeStyle("title3"),
                fontWeight: "bold",
                color: colors.appBody,
              }}
            >
              Save
            </Text>
          </Pressable>
        </View>
        {findOpen ? (
          <View style={{ flexDirection: "row", alignItems: "center", marginTop: 12 }}>
            <TextInput
              value={findQuery}
              onChangeText={onFindQueryChange}
              onSubmitEditing={(e: { nativeEvent: { shiftKey: boolean } }) => {
                if (e && e.nativeEvent && e.nativeEvent.shiftKey) jumpFind(-1);
                else jumpFind(1);
              }}
              onEscape={resetFind}
              onSaveRequest={saveNote}
              placeholder="Find in note"
              autoFocus
              style={{
                flex: 1,
                height: 36,
                backgroundColor: colors.elevated,
                borderRadius: 8,
                paddingLeft: 12,
                paddingRight: 12,
                ...typeStyle("body"),
                color: colors.textPrimary,
              }}
            />
            {findCountText ? (
              <Text
                style={{
                  ...typeStyle("body"),
                  color: colors.textSecondary,
                  marginLeft: 8,
                }}
              >
                {findCountText}
              </Text>
            ) : null}
            <Pressable
              onPress={() => jumpFind(-1)}
              style={{
                height: 36,
                width: 36,
                borderRadius: 8,
                backgroundColor: colors.hover,
                justifyContent: "center",
                alignItems: "center",
                marginLeft: 8,
              }}
            >
              <Text style={{ ...typeStyle("title3"), color: colors.textPrimary }}>↑</Text>
            </Pressable>
            <Pressable
              onPress={() => jumpFind(1)}
              style={{
                height: 36,
                width: 36,
                borderRadius: 8,
                backgroundColor: colors.hover,
                justifyContent: "center",
                alignItems: "center",
                marginLeft: 8,
              }}
            >
              <Text style={{ ...typeStyle("title3"), color: colors.textPrimary }}>↓</Text>
            </Pressable>
            <Pressable
              onPress={resetFind}
              style={{
                height: 36,
                width: 36,
                borderRadius: 8,
                backgroundColor: colors.hover,
                justifyContent: "center",
                alignItems: "center",
                marginLeft: 8,
              }}
            >
              <Text style={{ ...typeStyle("title3"), color: colors.textPrimary }}>✕</Text>
            </Pressable>
          </View>
        ) : null}
        <TextInput
          value={body}
          onChangeText={onNoteBodyChange}
          placeholder="Write a note…"
          multiline
          autoFocus
          selection={findSel ?? undefined}
          onSelectionChange={onNoteSelectionChange}
          onFindRequest={openFind}
          onSaveRequest={saveNote}
          onEscape={findOpen ? resetFind : undefined}
          style={{
            flex: 1,
            backgroundColor: colors.elevated,
            borderRadius: 12,
            paddingLeft: 16,
            paddingRight: 16,
            paddingTop: 12,
            marginTop: 12,
            ...typeStyle("body"),
            color: colors.textPrimary,
          }}
        />
        {saved ? (
          <Text
            style={{
              ...typeStyle("body"),
              color: colors.textSecondary,
              marginTop: 8,
            }}
          >
            {saved}
          </Text>
        ) : null}
      </View>
    );
  }

  return (
    <View style={{ flex: 1, padding: 16 }}>
      <Pressable
        onPress={newNote}
        style={{
          height: 40,
          borderRadius: 8,
          backgroundColor: colors.textPrimary,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text
          style={{
            ...typeStyle("title3"),
            fontWeight: "bold",
            color: colors.appBody,
          }}
        >
          New note
        </Text>
      </Pressable>
      {names.length === 0 ? (
        <Text
          style={{
            ...typeStyle("body"),
            color: colors.textSecondary,
            marginTop: 16,
            textAlign: "center",
          }}
        >
          No notes yet. Tap New note to write one.
        </Text>
      ) : (
        names.map((n) => (
          <Pressable
            key={n}
            onPress={() => openNote(n)}
            style={{
              backgroundColor: colors.elevated,
              borderRadius: 8,
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 12,
              paddingBottom: 12,
              marginTop: 8,
            }}
          >
            <Text style={{ ...typeStyle("title3"), color: colors.textPrimary }}>{n}</Text>
          </Pressable>
        ))
      )}
    </View>
  );
}

// --- Store: the actually installed apps, from the same source as
// the dock (Sevyn.listApps via appd). -------------------------------
function Store(): React.ReactElement {
  const { colors } = useTheme();
  const snap = React.useSyncExternalStore(subscribeApps, getAppsSnapshot);
  return (
    <View style={{ flex: 1, padding: 16 }}>
      <Text
        style={{
          ...typeStyle("title2"),
          fontWeight: "bold",
          color: colors.textPrimary,
        }}
      >
        Installed apps
      </Text>
      <Text style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 4 }}>
        {snap.apps.length} apps on this system
      </Text>
      {snap.apps.map((a) => (
        <View
          key={a.id}
          style={{
            flexDirection: "row",
            alignItems: "center",
            backgroundColor: colors.elevated,
            borderRadius: 8,
            paddingLeft: 12,
            paddingRight: 12,
            paddingTop: 10,
            paddingBottom: 10,
            marginTop: 8,
          }}
        >
          <View
            style={{
              width: 40,
              height: 40,
              backgroundColor: a.color,
              borderRadius: 8,
              justifyContent: "center",
              alignItems: "center",
              marginRight: 12,
            }}
          >
            <Text
              style={{
                ...typeStyle("title1"),
                fontWeight: "bold",
                color: "#ffffff",
                textAlign: "center",
              }}
            >
              {a.glyph}
            </Text>
            <Image
              source={appIconSmallPath(a.id)}
              style={{
                width: 40,
                height: 40,
                position: "absolute",
                left: 0,
                top: 0,
              }}
            />
          </View>
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary, flex: 1 }}>
            {a.name}
          </Text>
          <Text
            style={{
              ...typeStyle("body"),
              color: colors.textSecondary,
              marginRight: 8,
            }}
          >
            {a.version}
          </Text>
          {snap.running.includes(a.id) ? (
            <Text style={{ ...typeStyle("body"), color: "#059669" }}>Running</Text>
          ) : null}
        </View>
      ))}
    </View>
  );
}

function countPhotos(): number {
  const { code, out } = runCli("sevyn files list /data");
  if (code !== 0) return 0;
  let n = 0;
  for (const line of out.split("\n")) {
    if (!line.startsWith("f ")) continue;
    const name = line.slice(2).toLowerCase();
    if (
      name.endsWith(".png") ||
      name.endsWith(".jpg") ||
      name.endsWith(".jpeg") ||
      name.endsWith(".webp")
    )
      n++;
  }
  return n;
}

// --- Photos: the image an open-with delivery named, or the honest
// empty state. The host Image loads a PNG from any path, so a .png
// opened from Files displays here. JPEGs open in the Browser (the
// host has no JPEG decoder yet), so this viewer only ever receives
// PNGs through the association. The image fills the window edge to
// edge with cover-fit (the painter crops the source to the window
// aspect, so the photo keeps its aspect instead of stretching), and
// the box follows the live surface size (the Files.tsx
// useSyncExternalStore pattern) so a resize re-renders it.
function PhotosViewer(): React.ReactElement {
  const [open, setOpen] = React.useState<string | null>(() => getOpenFile());
  const surfaceSize = React.useSyncExternalStore(
    subscribeSurfaceSize,
    getSurfaceSizeSnapshot,
  );
  React.useEffect(() => {
    subscribeOpenFile((p) => setOpen(p));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (open === null) {
    const n = countPhotos();
    return (
      <EmptyState
        glyph={Sevyn.appGlyph}
        color={Sevyn.appColor}
        title={n === 0 ? "No photos yet" : n + (n === 1 ? " photo" : " photos")}
        body={
          n === 0
            ? "Photos saved on this device will appear here."
            : "Photos found on this device."
        }
      />
    );
  }
  return (
    <Image
      source={open}
      resizeMode="cover"
      style={{
        width: surfaceSize.width,
        height: surfaceSize.height,
      }}
    />
  );
}

export function App(): React.ReactElement {
  const { colors } = useTheme();
  const permitted = Sevyn.hasPermission("status.read");
  const status = React.useSyncExternalStore(subscribeStatus, getStatusSnapshot);
  const name = Sevyn.appName;
  const color = Sevyn.appColor;
  const id = Sevyn.appId;

  let body: React.ReactElement;
  if (id === "calculator") {
    body = <Calculator />;
  } else if (id === "calendar") {
    body = <Calendar />;
  } else if (id === "notes") {
    body = <Notes />;
  } else if (id === "store") {
    body = <Store />;
  } else if (id === "photos") {
    body = <PhotosViewer />;
  } else if (id === "messages") {
    body = (
      <EmptyState
        glyph={Sevyn.appGlyph}
        color={color}
        title="No conversations yet"
        body="Direct messages aren't available yet."
      />
    );
  } else {
    body = (
      <View
        style={{
          flex: 1,
          justifyContent: "center",
          alignItems: "center",
          backgroundColor: colors.appBody,
        }}
      >
        <View
          style={{
            width: 96,
            height: 96,
            backgroundColor: color,
            borderRadius: 20,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text
            style={{
              fontSize: 48,
              fontWeight: "bold",
              color: "#ffffff",
              textAlign: "center",
            }}
          >
            {Sevyn.appGlyph}
          </Text>
          <Image
            source={appIconHeroPath(Sevyn.appId)}
            style={{
              width: 96,
              height: 96,
              position: "absolute",
              left: 0,
              top: 0,
            }}
          />
        </View>
        <Text
          style={{
            ...typeStyle("title1"),
            fontWeight: "bold",
            color: colors.textPrimary,
            textAlign: "center",
            marginTop: 16,
          }}
        >
          {name}
        </Text>
        <Text
          style={{
            ...typeStyle("body"),
            color: colors.textSecondary,
            textAlign: "center",
            marginTop: 8,
          }}
        >
          Running sandboxed in its own window.
        </Text>
        <Text
          style={{
            ...typeStyle("body"),
            color: colors.textSecondary,
            textAlign: "center",
            marginTop: 16,
          }}
        >
          {permitted ? statusText(status) : "Status: not permitted"}
        </Text>
      </View>
    );
  }

  return (
    <View
      style={{
        flex: 1,
        flexDirection: "column",
        backgroundColor: colors.appBody,
      }}
    >
      {/* GF65 scroll fix: the stock-app body scrolls when its content
          outgrows the window (notes list, store list). One wrap here
          serves every stock app; a flex:1 child fills the viewport
          inside a ScrollView, so fitting screens render unchanged. */}
      <ScrollView style={{ flex: 1 }}>{body}</ScrollView>
    </View>
  );
}
