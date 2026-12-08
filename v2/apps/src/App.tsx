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
import { resolveAccent, selectionTint, tokens, typeStyle, useTheme } from "./theme";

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

// --- Notes: Apple Notes-style master-detail (redesign 2026-12-07).
//
// REPORT.md §6 + the approved mockup (sevynos-app-redesign-mockups):
// a persistent 240px sidebar (search + note rows) beside a full
// editor (inline title, save-status chip, formatting toolbar, 16px
// canvas). Below 680px wide — covering the 480x320 minimum — it
// collapses to a single pane with a "< Notes" back button.
//
// The three fixes from the report, in this file:
//   1. A failed read is never an empty note: openPath records the
//      failure (readError) and the editor shows an explicit banner
//      naming the file, with a Retry button — and autosave stays
//      off while the read has failed, so a save can never write
//      the empty body back over the unreadable file. (The
//      permission half of the live bug is PR #396, separate.)
//   2. Persistent autosave: edits schedule a 1000ms debounced
//      write; the metadata bar carries a save-status chip
//      (Autosaved / Unsaved / Save failed) plus a "Saved … ago ·
//      N words" caption. Ctrl+S still flushes immediately.
//   3. Master-detail split view: the old two-screen swap is gone;
//      the sidebar is always present in wide mode.
//
// What this build deliberately does NOT do (no backing in the
// template bundle — see the PR description):
//   - Row modified dates: `sevyn files list` prints names only.
//   - A Share button: no share sheet exists for template apps.
//   - Rendered checklist boxes in the canvas: the host TextInput
//     is plain text, so the toolbar inserts Markdown (- [ ] /
//     **bold** / *italic* / - bullets) instead.
//   - Row right-click menus: the ops (rename via the title field,
//     Delete in the toolbar, Duplicate in the ⋯ menu) are covered.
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

/** The first non-empty line of a note, for the sidebar snippet. */
function firstLine(text: string): string {
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (t !== "") return t;
  }
  return "";
}

/** Word count for the metadata caption ("84 words"). */
function wordCount(text: string): number {
  const t = text.trim();
  return t === "" ? 0 : t.split(/\s+/).length;
}

/** "Saved just now" / "Saved 2m ago" / "Saved 1h ago", or "" when
 *  the open note has not been saved in this session. */
function relativeSavedLabel(savedAt: number | null, now: number): string {
  if (savedAt === null) return "";
  const mins = Math.max(0, Math.floor((now - savedAt) / 60000));
  if (mins < 1) return "Saved just now";
  if (mins < 60) return "Saved " + mins + "m ago";
  return "Saved " + Math.floor(mins / 60) + "h ago";
}

/**
 * A collision-free new-note name ("Note YYYY-MM-DD-NN") — the old
 * `names.length + 1` naming overwrote a note after a deletion.
 */
function nextNoteName(names: string[]): string {
  const d = new Date();
  const pad = (n: number): string => (n < 10 ? "0" + n : String(n));
  const stem =
    "Note " +
    d.getFullYear() +
    "-" +
    pad(d.getMonth() + 1) +
    "-" +
    pad(d.getDate()) +
    "-";
  let n = 1;
  while (names.includes(stem + pad(n))) n += 1;
  return stem + pad(n);
}

/** A collision-free duplicate name inside /data/notes. */
function nextCopyName(title: string, names: string[]): string {
  const base = "Copy of " + title;
  if (!names.includes(base)) return base;
  let n = 2;
  while (names.includes("Copy " + n + " of " + title)) n += 1;
  return "Copy " + n + " of " + title;
}

/** A title safe as one path segment: no slashes, non-empty. */
function sanitizeTitle(title: string): string {
  return title.replace(/\//g, "-").trim();
}

type NotesSaveStatus = "saved" | "unsaved" | "error";

const NOTES_DIR = "/data/notes";
const SIDEBAR_WIDTH = 240;
const NARROW_WIDTH = 680;
const AUTOSAVE_MS = 1000;
const SAVED_LABEL_TICK_MS = 30000;

function Notes(): React.ReactElement {
  const { colors, mode, accent, accentFill } = useTheme();
  const accentOnFill = resolveAccent(accent, mode).onFill;
  const dangerText =
    mode === "light" ? tokens.color.danger.textLight : tokens.color.danger.textDark;
  // The error banner fills, as specced in the Gemini response
  // (no banner token exists): red-50 light, red-900 dark.
  const bannerBg = mode === "light" ? "#FEF2F2" : "#7F1D1D";
  const [names, setNames] = React.useState<string[]>(() => listNotes());
  // Full text of every listed note, for the row snippets and the
  // sidebar search (title + body). The ref is the store; the state
  // is only the re-render trigger when the effect loads a batch.
  const noteTextRef = React.useRef<Record<string, string>>({});
  const [noteText, setNoteText] = React.useState<Record<string, string>>({});
  const [query, setQuery] = React.useState("");
  // The open file, as a FULL path ("/data/notes/Note 1" for a note
  // from the list, or any path Files opened — a .txt from anywhere
  // keeps its location, and save writes back to it).
  const [open, setOpen] = React.useState<string | null>(null);
  const [body, setBody] = React.useState<string>("");
  const [title, setTitle] = React.useState<string>("");
  const [savedAt, setSavedAt] = React.useState<number | null>(null);
  const [saveStatus, setSaveStatus] = React.useState<NotesSaveStatus>("saved");
  const [saveError, setSaveError] = React.useState<string | null>(null);
  // The failed-read report, or null when the open file read cleanly:
  // "<path> could not be opened — this is an error, not an empty
  // note." plus the CLI's detail in parens when there is one. The
  // banner renders "Could not read file stream. " + this.
  const [readError, setReadError] = React.useState<string | null>(null);
  // Single-pane mode: which pane is showing (wide mode shows both).
  const [showingList, setShowingList] = React.useState(true);
  // "Now" for the relative saved label, refreshed every 30s.
  const [now, setNow] = React.useState(() => Date.now());
  const surfaceSize = React.useSyncExternalStore(
    subscribeSurfaceSize,
    getSurfaceSizeSnapshot,
  );
  // The mockup collapses below 680px; that covers the 480x320
  // minimum window, where the single pane + "< Notes" back button
  // is the whole UI.
  const narrow = surfaceSize.width < NARROW_WIDTH;
  // The latest open/body/title/readError, mirrored into a ref on
  // every render (Files' pathRef pattern): the autosave timer and
  // the unmount cleanup must act on the newest values, not the ones
  // their closures were created with.
  const latestRef = React.useRef({
    open,
    body,
    title,
    readError,
  });
  latestRef.current = { open, body, title, readError };
  const saveTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const tickTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  // The caret/selection most recently reported by the body input,
  // for the toolbar's Markdown insertions.
  const selRef = React.useRef<{ start: number; end: number }>({
    start: 0,
    end: 0,
  });
  const menuPendingRef = React.useRef(false);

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

  // Row snippets + search bodies: cat every listed note we have
  // not read yet. A failure leaves "" (an unreadable note shows
  // no snippet — the banner only ever belongs to the open file).
  React.useEffect(() => {
    let changed = false;
    const next = { ...noteTextRef.current };
    for (const name of names) {
      const path = NOTES_DIR + "/" + name;
      if (!(path in next)) {
        const { code, out } = runCli("sevyn files cat " + quotePath(path));
        next[path] = code === 0 ? out : "";
        changed = true;
      }
    }
    if (changed) {
      noteTextRef.current = next;
      setNoteText(next);
    }
  }, [names]);

  // The Genesis menu pick/dismiss subscription (Files' M6 pattern):
  // one slot, so this effect re-registers after every render (no
  // deps) — the handler always closes over the current render's
  // open file. A pick with nothing pending is stale (Genesis
  // dismissed first) and is ignored.
  React.useEffect(() => {
    Sevyn.onMenuPick((ev) => {
      if (ev.menu !== "inline") return;
      if (!menuPendingRef.current) return;
      menuPendingRef.current = false;
      Sevyn.log("MENU pick inline " + ev.item);
      if (ev.item === "duplicate") duplicateNote();
      else if (ev.item === "delete") deleteNote();
    });
    Sevyn.onMenuDismiss((ev) => {
      if (ev.menu !== "inline") return;
      menuPendingRef.current = false;
    });
  });

  // The saved-label clock (Music's self-rescheduling setTimeout
  // pattern — the host installs setTimeout/clearTimeout only, no
  // setInterval). On unmount, a pending autosave is flushed from
  // the ref first — closing the app within a second of typing must
  // not lose the keystrokes — then both timers are cleared, so a
  // pending autosave can never fire into a replaced bundle.
  //
  // Harness gap (MiniPlayer/Files precedent): unmount does not
  // flush the passive-effect cleanup in the e2e harness (each
  // bundle carries its own renderer copy), so the tick captures
  // the app id at mount and stops when it changes, and the timer
  // is unref'd where the runtime offers it (Node) so a pending
  // tick never keeps a test process alive. On-device the app id
  // never changes while Notes is open, so the label keeps
  // ticking every 30s.
  const appIdAtMount = React.useRef(Sevyn.appId);
  React.useEffect(() => {
    let stopped = false;
    const unref = (t: ReturnType<typeof setTimeout> | null): void => {
      if (typeof t === "object" && t !== null && "unref" in t) {
        (t as { unref: () => void }).unref();
      }
    };
    function tick(): void {
      if (stopped || Sevyn.appId !== appIdAtMount.current) return;
      setNow(Date.now());
      if (!stopped && Sevyn.appId === appIdAtMount.current) {
        tickTimerRef.current = setTimeout(tick, SAVED_LABEL_TICK_MS);
        unref(tickTimerRef.current);
      }
    }
    tickTimerRef.current = setTimeout(tick, SAVED_LABEL_TICK_MS);
    unref(tickTimerRef.current);
    return () => {
      stopped = true;
      if (saveTimerRef.current !== null) flushSave();
      if (tickTimerRef.current !== null) clearTimeout(tickTimerRef.current);
      tickTimerRef.current = null;
      if (saveTimerRef.current !== null) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    };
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
    // The toolbar's Markdown insertions act on the last reported
    // caret/selection.
    selRef.current = s;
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
  // Switching notes flushes the current note's pending autosave
  // first: leaving within the debounce must not lose the edit, and
  // must not let the timer fire later against the new note.
  function openPath(path: string): void {
    flushSave();
    const { code, out } = runCli("sevyn files cat " + quotePath(path));
    resetFind();
    setOpen(path);
    setTitle(baseName(path));
    setSavedAt(null);
    setSaveError(null);
    setShowingList(false);
    if (code !== 0) {
      // A failed read is never an empty note. The banner (below)
      // names the file and the failure; the body stays empty AND
      // autosave stays off (flushSave refuses while readError is
      // set), so no later save can write the empty body back over
      // the unreadable file. The detail is the CLI's own message —
      // for the live bug that is the cli.exec refusal.
      const detail = out.trim();
      setBody("");
      setReadError(
        path +
          " could not be opened — this is an error, not an empty note." +
          (detail === "" ? "" : " (" + detail.slice(0, 120) + ")"),
      );
      setSaveStatus("saved");
      Sevyn.log("NOTES read failed code=" + code + " path=" + path);
      return;
    }
    setBody(out);
    setReadError(null);
    setSaveStatus("saved");
  }

  function retryOpen(): void {
    if (open !== null) openPath(open);
  }

  function newNote(): void {
    flushSave();
    const name = nextNoteName(names);
    resetFind();
    setOpen(NOTES_DIR + "/" + name);
    setBody("");
    setTitle(name);
    setSavedAt(null);
    setSaveError(null);
    setReadError(null);
    // A new note does not exist on disk yet: there are unsaved
    // changes from the moment it opens, and the first keystroke's
    // autosave creates the file.
    setSaveStatus("unsaved");
    setShowingList(false);
  }

  function cancelPendingSave(): void {
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
  }

  function scheduleAutosave(path: string, nextBody: string, nextTitle: string): void {
    cancelPendingSave();
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      // Same harness gap as the tick above: a stale timer must
      // never write into a later load's exec handler.
      if (Sevyn.appId !== appIdAtMount.current) return;
      flushSave(path, nextBody, nextTitle);
    }, AUTOSAVE_MS);
  }

  /**
   * Write the note to disk now. The path is an explicit argument
   * (never the render closure's `open`): the autosave timer fires
   * with the path that was current when the edit happened, and
   * refuses when the user has since opened another note — so a
   * late timer can never write one note's body over another's. A
   * rename rides along: when the title field no longer matches
   * the file name, the file is moved first (refused when the name
   * is taken, so a rename can never overwrite another note).
   * Never writes while the open file failed to read. Ctrl+S calls
   * this with no arguments — the latest values from latestRef —
   * so it must always be invoked as `() => flushSave()`, never
   * passed the host's event object.
   */
  function flushSave(
    path: string = latestRef.current.open ?? "",
    nextBody: string = latestRef.current.body,
    nextTitle: string = latestRef.current.title,
  ): void {
    const currentOpen = latestRef.current.open;
    if (currentOpen === null || currentOpen !== path) return;
    // Never write back over a file we could not read: the body on
    // screen is empty because the read failed, not because the
    // file is empty.
    if (latestRef.current.readError !== null) return;
    cancelPendingSave();
    let target = currentOpen;
    const clean = sanitizeTitle(nextTitle);
    if (clean !== "" && clean !== baseName(currentOpen)) {
      if (listNotes().includes(clean) && NOTES_DIR + "/" + clean !== currentOpen) {
        setSaveStatus("error");
        setSaveError('A note named "' + clean + '" already exists.');
        setTitle(baseName(currentOpen));
        Sevyn.log("NOTES rename refused (taken) " + clean);
        return;
      }
      const next = parentDir(currentOpen) + "/" + clean;
      const moved = runCli(
        "sevyn files move " + quotePath(currentOpen) + " " + quotePath(next),
      );
      if (moved.code !== 0) {
        setSaveStatus("error");
        setSaveError("Could not rename: " + (moved.out.trim() || "move failed"));
        Sevyn.log("NOTES rename failed " + currentOpen);
        return;
      }
      target = next;
      setOpen(next);
    }
    // The open file may live anywhere (a .txt from Files), so make
    // its parent directory, not just /data/notes.
    runCli("sevyn files mkdir " + quotePath(parentDir(target)));
    // `files write` joins its arguments with spaces; quote the
    // path so a name with a space stays one argument. Long notes
    // hit the host's 64-token CLI cap — v1 keeps notes short.
    const { code, out } = runCli(
      "sevyn files write " + quotePath(target) + " " + nextBody,
    );
    if (code !== 0) {
      setSaveStatus("error");
      setSaveError("Could not save: " + (out.trim() || "write failed"));
      Sevyn.log("NOTES save failed " + target);
      return;
    }
    setSaveError(null);
    setSavedAt(Date.now());
    setSaveStatus("saved");
    setTitle(baseName(target));
    setNames(listNotes());
    Sevyn.log("NOTES saved=" + target);
  }

  function deleteNote(): void {
    if (open === null) return;
    cancelPendingSave();
    // Files deletes with no confirm (its deleteSelected); Notes
    // matches: a failure is reported, the note stays open.
    const { code, out } = runCli("sevyn files delete " + quotePath(open));
    if (code !== 0) {
      setSaveStatus("error");
      setSaveError("Could not delete: " + (out.trim() || "delete failed"));
      Sevyn.log("NOTES delete failed " + open);
      return;
    }
    const wasInList = open.startsWith(NOTES_DIR + "/");
    Sevyn.log("NOTES deleted=" + open);
    setOpen(null);
    setBody("");
    setTitle("");
    setSavedAt(null);
    setSaveError(null);
    setReadError(null);
    setSaveStatus("saved");
    setShowingList(true);
    if (wasInList) setNames(listNotes());
  }

  function duplicateNote(): void {
    if (open === null || readError !== null) return;
    const sourceTitle = title;
    const sourceBody = body;
    // Persist any pending edits to the original first, so the
    // copy is made from the saved content, not a stale disk read.
    flushSave();
    // The copy always lands in /data/notes, so it is list-backed
    // even when the original was opened from elsewhere.
    const name = nextCopyName(sourceTitle, listNotes());
    const target = NOTES_DIR + "/" + name;
    runCli("sevyn files mkdir " + quotePath(NOTES_DIR));
    const { code, out } = runCli(
      "sevyn files write " + quotePath(target) + " " + sourceBody,
    );
    if (code !== 0) {
      setSaveStatus("error");
      setSaveError("Could not duplicate: " + (out.trim() || "write failed"));
      Sevyn.log("NOTES duplicate failed " + open);
      return;
    }
    setNames(listNotes());
    openPath(target);
    Sevyn.log("NOTES duplicated=" + target);
  }

  function openNoteMenu(ev: { x?: number; y?: number }): void {
    if (open === null) return;
    // The ⋯ button has no right-click coordinates of its own; the
    // press carries the pointer position, and the fallback anchors
    // the menu at the top-right of the window.
    const ok = Sevyn.openMenu({
      items: [
        { id: "duplicate", label: "Duplicate" },
        { id: "delete", label: "Delete" },
      ],
      x: ev.x ?? Math.max(0, surfaceSize.width - 200),
      y: ev.y ?? 48,
    });
    Sevyn.log("MENU open notes " + (ok ? "ok" : "failed"));
    if (ok) menuPendingRef.current = true;
  }

  // --- Formatting toolbar (Markdown — the host canvas is plain
  // text, so Bold/Italic wrap the selection and Checklist/Bullets
  // prefix the current line). No caret control after an insertion:
  // the caret stays where the host leaves it.
  function wrapSelection(before: string, after: string): void {
    if (open === null || readError !== null) return;
    const sel = selRef.current;
    const start = Math.max(0, Math.min(sel.start, body.length));
    const end = Math.max(start, Math.min(sel.end, body.length));
    onNoteBodyChange(
      body.slice(0, start) + before + body.slice(start, end) + after + body.slice(end),
    );
  }

  function insertAtLineStart(prefix: string): void {
    if (open === null || readError !== null) return;
    const sel = selRef.current;
    const caret = Math.max(0, Math.min(sel.start, body.length));
    const lineStart = body.lastIndexOf("\n", caret - 1) + 1;
    onNoteBodyChange(body.slice(0, lineStart) + prefix + body.slice(lineStart));
  }

  // Save (gap unit 6, audit #7, now autosave): an edit schedules
  // a debounced write; Ctrl+S (onSaveRequest) flushes immediately.
  // Editing after a save moves the chip to Unsaved, so the chip
  // only ever claims "Autosaved" when the file on disk matches
  // what is on screen.
  function onNoteBodyChange(t: string): void {
    if (open === null) return;
    setBody(t);
    setSaveError(null);
    setSaveStatus("unsaved");
    noteTextRef.current[open] = t;
    scheduleAutosave(open, t, title);
  }

  function onTitleChange(t: string): void {
    // The title is frozen while the file failed to read: a rename
    // of an unreadable file would be a guess, not an edit.
    if (open === null || readError !== null) return;
    setTitle(t);
    setSaveError(null);
    setSaveStatus("unsaved");
    scheduleAutosave(open, body, t);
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

  // --- Sidebar search + rows. --------------------------------------
  const q = query.trim().toLowerCase();
  const visibleNames = names.filter((n) => {
    if (q === "") return true;
    const path = NOTES_DIR + "/" + n;
    const text = path === open ? body : (noteText[path] ?? "");
    return n.toLowerCase().includes(q) || text.toLowerCase().includes(q);
  });
  // A file opened from outside /data/notes is not in the list, so
  // it gets a transient selected row of its own at the top.
  const externalOpen = open !== null && !open.startsWith(NOTES_DIR + "/");
  const words = wordCount(body);
  const savedLabel = relativeSavedLabel(savedAt, now);
  const caption =
    (savedLabel === "" ? "" : savedLabel + " · ") +
    words +
    (words === 1 ? " word" : " words");
  // The saved green is the value Store uses for "Running" in this
  // file (no success token exists in the theme).
  const chipText =
    saveStatus === "saved"
      ? "✓ Autosaved"
      : saveStatus === "unsaved"
        ? "● Unsaved"
        : "● Save failed";
  const chipColor =
    saveStatus === "saved"
      ? "#059669"
      : saveStatus === "unsaved"
        ? accentFill
        : dangerText;

  function rowFor(path: string): React.ReactElement {
    const selected = open === path;
    const snippet = path === open ? firstLine(body) : firstLine(noteText[path] ?? "");
    return (
      <Pressable
        key={path}
        onPress={() => openPath(path)}
        style={{
          minHeight: 56,
          paddingTop: 10,
          paddingBottom: 10,
          paddingLeft: 14,
          paddingRight: 14,
          borderBottomWidth: 1,
          borderBottomColor: colors.borderHairline,
          backgroundColor: selected
            ? selectionTint(accent, mode, tokens.files.selectionAlpha[mode])
            : "#00000000",
        }}
      >
        <Text
          style={{ ...typeStyle("headline"), color: colors.textPrimary }}
          numberOfLines={1}
        >
          {baseName(path)}
        </Text>
        <Text
          style={{
            ...typeStyle("caption"),
            color: colors.textSecondary,
            marginTop: 2,
          }}
          numberOfLines={1}
        >
          {snippet}
        </Text>
      </Pressable>
    );
  }

  function toolButton(
    label: string,
    onPress: () => void,
    bold = false,
  ): React.ReactElement {
    return (
      <Pressable
        onPress={onPress}
        style={{
          minWidth: 28,
          height: 28,
          borderRadius: 6,
          justifyContent: "center",
          alignItems: "center",
          paddingLeft: 8,
          paddingRight: 8,
        }}
      >
        <Text
          style={{
            ...typeStyle("body"),
            fontWeight: bold ? "bold" : "normal",
            color: colors.textSecondary,
            textAlign: "center",
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  function findButton(label: string, onPress: () => void): React.ReactElement {
    return (
      <Pressable
        onPress={onPress}
        style={{
          height: 28,
          width: 28,
          borderRadius: 6,
          backgroundColor: colors.hover,
          justifyContent: "center",
          alignItems: "center",
          marginLeft: 8,
        }}
      >
        <Text style={{ ...typeStyle("title3"), color: colors.textPrimary }}>{label}</Text>
      </Pressable>
    );
  }

  const showList = !narrow || showingList || open === null;
  const showEditor = !narrow || (open !== null && !showingList);

  return (
    <View
      style={{
        flex: 1,
        flexDirection: "row",
        backgroundColor: colors.surface,
      }}
    >
      {showList ? (
        <View
          style={
            narrow
              ? { flex: 1, backgroundColor: colors.surface }
              : {
                  width: SIDEBAR_WIDTH,
                  backgroundColor: colors.surface,
                  borderRightWidth: 1,
                  borderRightColor: colors.border,
                }
          }
        >
          <View
            style={{
              height: 48,
              flexDirection: "row",
              alignItems: "center",
              paddingLeft: 16,
              paddingRight: 14,
            }}
          >
            <Text
              style={{
                ...typeStyle("title2"),
                fontWeight: "bold",
                color: colors.textPrimary,
                flex: 1,
              }}
            >
              Notes
            </Text>
            <Pressable
              onPress={newNote}
              style={{
                width: 28,
                height: 28,
                borderRadius: 6,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text
                style={{
                  fontSize: 20,
                  fontWeight: "bold",
                  color: accentFill,
                  textAlign: "center",
                }}
              >
                +
              </Text>
            </Pressable>
          </View>
          <TextInput
            value={query}
            onChangeText={setQuery}
            onEscape={() => setQuery("")}
            onSaveRequest={() => flushSave()}
            placeholder="Search notes"
            style={{
              height: 32,
              backgroundColor: colors.elevated,
              borderRadius: 6,
              paddingLeft: 8,
              paddingRight: 8,
              marginLeft: 12,
              marginRight: 12,
              marginTop: 8,
              marginBottom: 8,
              ...typeStyle("subhead"),
              color: colors.textPrimary,
            }}
          />
          {names.length === 0 && query === "" && open === null ? (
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
                  width: 40,
                  height: 40,
                  borderRadius: 10,
                  backgroundColor: colors.hover,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 20,
                    fontWeight: "bold",
                    color: colors.textSecondary,
                    textAlign: "center",
                  }}
                >
                  {Sevyn.appGlyph}
                </Text>
              </View>
              <Text
                style={{
                  ...typeStyle("headline"),
                  color: colors.textPrimary,
                  textAlign: "center",
                  marginTop: 12,
                }}
              >
                No Notes
              </Text>
              <Text
                style={{
                  ...typeStyle("callout"),
                  color: colors.textSecondary,
                  textAlign: "center",
                  marginTop: 4,
                }}
              >
                Create your first note to get started
              </Text>
              <Pressable
                onPress={newNote}
                style={{
                  height: 36,
                  minWidth: 96,
                  borderRadius: 6,
                  backgroundColor: accentFill,
                  justifyContent: "center",
                  alignItems: "center",
                  paddingLeft: 16,
                  paddingRight: 16,
                  marginTop: 16,
                }}
              >
                <Text
                  style={{
                    ...typeStyle("headline"),
                    color: accentOnFill,
                    textAlign: "center",
                  }}
                >
                  New Note
                </Text>
              </Pressable>
            </View>
          ) : (
            <ScrollView style={{ flex: 1 }}>
              {externalOpen && open !== null ? rowFor(open) : null}
              {visibleNames.map((n) => rowFor(NOTES_DIR + "/" + n))}
              {names.length > 0 && visibleNames.length === 0 && !externalOpen ? (
                <Text
                  style={{
                    ...typeStyle("callout"),
                    color: colors.textSecondary,
                    textAlign: "center",
                    padding: 16,
                  }}
                >
                  {'No results for "' + query + '"'}
                </Text>
              ) : null}
            </ScrollView>
          )}
        </View>
      ) : null}
      {showEditor ? (
        <View
          style={{
            flex: 1,
            minWidth: 0,
            backgroundColor: colors.surface,
          }}
        >
          {open === null ? (
            <View
              style={{
                flex: 1,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  color: colors.textSecondary,
                  textAlign: "center",
                }}
              >
                Select a note or create a new one
              </Text>
            </View>
          ) : (
            <View style={{ flex: 1 }}>
              <View
                style={{
                  minHeight: 40,
                  flexDirection: "row",
                  alignItems: "center",
                  flexWrap: "wrap",
                  paddingLeft: 16,
                  paddingRight: 16,
                  paddingTop: 6,
                  paddingBottom: 6,
                  borderBottomWidth: 1,
                  borderBottomColor: colors.border,
                }}
              >
                {narrow ? (
                  <Pressable
                    onPress={() => setShowingList(true)}
                    style={{
                      height: 28,
                      borderRadius: 6,
                      backgroundColor: colors.hover,
                      justifyContent: "center",
                      alignItems: "center",
                      paddingLeft: 10,
                      paddingRight: 10,
                      marginRight: 12,
                    }}
                  >
                    <Text
                      style={{
                        ...typeStyle("title3"),
                        color: colors.textPrimary,
                      }}
                    >
                      {"< Notes"}
                    </Text>
                  </Pressable>
                ) : null}
                <TextInput
                  value={title}
                  onChangeText={onTitleChange}
                  onSaveRequest={() => flushSave()}
                  placeholder="Title"
                  style={{
                    flex: 1,
                    ...typeStyle("title1"),
                    fontWeight: "bold",
                    color: colors.textPrimary,
                  }}
                />
                <Text
                  style={{
                    ...typeStyle("caption"),
                    color: colors.textSecondary,
                    marginLeft: 10,
                  }}
                >
                  {caption}
                </Text>
                {readError === null ? (
                  <View
                    style={{
                      backgroundColor: colors.elevated,
                      borderRadius: 999,
                      paddingTop: 3,
                      paddingBottom: 3,
                      paddingLeft: 9,
                      paddingRight: 9,
                      marginLeft: 8,
                    }}
                  >
                    <Text
                      style={{
                        ...typeStyle("caption"),
                        fontWeight: "bold",
                        color: chipColor,
                      }}
                    >
                      {chipText}
                    </Text>
                  </View>
                ) : null}
                <Pressable
                  onPress={openNoteMenu}
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: 6,
                    backgroundColor: colors.hover,
                    justifyContent: "center",
                    alignItems: "center",
                    marginLeft: 8,
                  }}
                >
                  <Text
                    style={{
                      ...typeStyle("title2"),
                      color: colors.textPrimary,
                      textAlign: "center",
                    }}
                  >
                    ⋯
                  </Text>
                </Pressable>
              </View>
              <View
                style={{
                  minHeight: 32,
                  flexDirection: "row",
                  alignItems: "center",
                  flexWrap: "wrap",
                  paddingLeft: 12,
                  paddingRight: 12,
                  paddingTop: 2,
                  paddingBottom: 2,
                  backgroundColor: colors.appBody,
                  borderBottomWidth: 1,
                  borderBottomColor: colors.border,
                }}
              >
                {toolButton("B", () => wrapSelection("**", "**"), true)}
                {toolButton("I", () => wrapSelection("*", "*"))}
                <View
                  style={{
                    width: 1,
                    height: 18,
                    backgroundColor: colors.border,
                    marginLeft: 6,
                    marginRight: 6,
                  }}
                />
                {toolButton("✓ Checklist", () => insertAtLineStart("- [ ] "))}
                {toolButton("• Bullets", () => insertAtLineStart("- "))}
                <View
                  style={{
                    width: 1,
                    height: 18,
                    backgroundColor: colors.border,
                    marginLeft: 6,
                    marginRight: 6,
                  }}
                />
                {toolButton("Find", openFind)}
                {toolButton("Delete", deleteNote)}
              </View>
              {readError !== null ? (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    marginLeft: 16,
                    marginRight: 16,
                    marginTop: 12,
                    backgroundColor: bannerBg,
                    borderRadius: 6,
                    padding: 8,
                  }}
                >
                  <Text
                    style={{
                      ...typeStyle("callout"),
                      color: dangerText,
                      flex: 1,
                    }}
                  >
                    {"⚠ Could not read file stream. " + readError}
                  </Text>
                </View>
              ) : null}
              {saveError !== null ? (
                <Text
                  style={{
                    ...typeStyle("callout"),
                    color: dangerText,
                    marginLeft: 16,
                    marginRight: 16,
                    marginTop: 8,
                  }}
                >
                  {saveError}
                </Text>
              ) : null}
              {findOpen ? (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    height: 36,
                    backgroundColor: colors.elevated,
                    borderRadius: 6,
                    paddingLeft: 12,
                    paddingRight: 12,
                    marginLeft: 16,
                    marginRight: 16,
                    marginTop: 8,
                  }}
                >
                  <TextInput
                    value={findQuery}
                    onChangeText={onFindQueryChange}
                    onSubmitEditing={(e: { nativeEvent: { shiftKey: boolean } }) => {
                      if (e && e.nativeEvent && e.nativeEvent.shiftKey) jumpFind(-1);
                      else jumpFind(1);
                    }}
                    onEscape={resetFind}
                    onSaveRequest={() => flushSave()}
                    placeholder="Find in note"
                    autoFocus
                    style={{
                      flex: 1,
                      height: 36,
                      ...typeStyle("body"),
                      color: colors.textPrimary,
                    }}
                  />
                  {findCountText ? (
                    <Text
                      style={{
                        ...typeStyle("callout"),
                        color: colors.textSecondary,
                        marginLeft: 8,
                      }}
                    >
                      {findCountText}
                    </Text>
                  ) : null}
                  {findButton("↑", () => jumpFind(-1))}
                  {findButton("↓", () => jumpFind(1))}
                  {findButton("✕", resetFind)}
                </View>
              ) : null}
              {readError !== null ? (
                <View
                  style={{
                    flex: 1,
                    justifyContent: "center",
                    alignItems: "center",
                    paddingLeft: 24,
                    paddingRight: 24,
                  }}
                >
                  <Text
                    style={{
                      ...typeStyle("body"),
                      color: colors.textSecondary,
                      textAlign: "center",
                    }}
                  >
                    The file could not be read, so there is nothing to edit.
                  </Text>
                  <Pressable
                    onPress={retryOpen}
                    style={{
                      height: 36,
                      minWidth: 96,
                      borderRadius: 6,
                      backgroundColor: accentFill,
                      justifyContent: "center",
                      alignItems: "center",
                      paddingLeft: 16,
                      paddingRight: 16,
                      marginTop: 16,
                    }}
                  >
                    <Text
                      style={{
                        ...typeStyle("headline"),
                        color: accentOnFill,
                        textAlign: "center",
                      }}
                    >
                      Retry
                    </Text>
                  </Pressable>
                </View>
              ) : (
                <TextInput
                  value={body}
                  onChangeText={onNoteBodyChange}
                  placeholder="Start writing..."
                  multiline
                  autoFocus
                  selection={findSel ?? undefined}
                  onSelectionChange={onNoteSelectionChange}
                  onFindRequest={openFind}
                  onSaveRequest={() => flushSave()}
                  onEscape={findOpen ? resetFind : undefined}
                  style={{
                    flex: 1,
                    padding: 16,
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                  }}
                />
              )}
            </View>
          )}
        </View>
      ) : null}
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
