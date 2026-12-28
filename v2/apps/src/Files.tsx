// SevynOS v2 — the Files system app (File Explorer port of #122).
//
// Redesign (app-redesign program, REPORT.md §2): the flat
// sunken-soup layout is gone — the 48px toolbar is an elevated
// surface with clickable breadcrumb pills, live search, the
// list/grid toggle and the info drawer toggle; the 180px sidebar
// is a sunken surface with Favorites / Devices / Network sections;
// the list is the app body; the 28px status bar is elevated again
// and carries item + selection counts. Cut / Copy / Paste / Delete
// leave the persistent toolbar: they live on the selection-only
// action header (above the list, only while a selection exists),
// on keyboard shortcuts and on the context menus, wired to the
// existing cutOrCopy / paste / deleteSelected functions.
// Keyboard shortcuts (Ctrl+C copy, Ctrl+X cut, Ctrl+V paste) go
// through the renderer's app key handler slot (setAppKeyHandler):
// the host holds ONE onKey handler (the renderer's), so this app
// must NEVER call Sevyn.onKey itself. The slot runs after the
// focused TextInput had its chance, so Ctrl+C/X/V in the search
// field (or the rename field) still copy/cut/paste text; with no
// input focused they act on the selection / clipboard instead.
// Empty folders get a centered illustrated state instead of the bare
// "Empty directory." string.
//
// Opens a real directory: every listing comes from `sevyn files
// list <path>` through the host's Sevyn.exec bridge (cli.exec
// permission). Directories are pressables — tap to select, tap a
// selected directory again (or Tab + Enter on it) to navigate in;
// ".." goes up. Files open the same way: tap a selected file again
// (or Tab + Enter on it) to open it in the app for its extension
// (see file-associations.ts); a type with no app says so on the
// status line instead of guessing. The app logs FILES listed <path>
// (<n>) after every successful listing, which is what the harness
// asserts on.
//
// Right-click (M6) opens a Genesis-drawn context menu on the hit
// row — Cut / Copy / Paste / Delete, the selection's actions,
// operating on the right-clicked entry (it is selected first when
// it isn't already); Paste is disabled with an empty file
// clipboard. Right-click on empty list space offers Paste alone
// when the clipboard holds an item, and nothing when it doesn't.
// A right-click never fires the row's onPress, so it never
// selects-again-to-open a directory or a file. Rename is in the
// menu (single selection) and the action header; Trash is a later
// gap unit. The menu is opened with
// Sevyn.openMenu (inline items); Genesis reports the pick by id
// and this app dispatches it — no shell-drawn popup any more
// (the unit-9 ContextMenu primitive is deleted).
//
// Multi-select (gap unit 13, audit #22): plain click selects one
// item; Ctrl/Cmd-click toggles one item in/out (the anchor moves to
// it); Shift-click adds the contiguous range from the anchor to the
// clicked item. Clicking empty list space clears the selection.
// The toolbar and the context menu act on the WHOLE selection.
// Cut/copy/delete run one `sevyn files` command per selected file
// through the existing single-entry file clipboard (see cutOrCopy /
// paste): the clipboard file ends up holding the last entry, so a
// paste after an app restart pastes that one file, exactly like a
// single-file cut/copy; a multi-file paste pastes every entry while
// the app is still running.
//
// File drag (gap unit 15, audit #18): drag a row (or a selection)
// onto a folder row, the ".." row, or a sidebar volume to move it
// there. The drag stays in the renderer while the pointer is inside
// this window (a chip follows the pointer; the target highlights);
// leaving the window hands the drag to a Wayland DnD drag and the
// target client performs the move. A press that never crosses the
// threshold is a click, decided at release time, so dragging never
// selects-again-to-open a directory. The target performs the move
// in both paths — this app never deletes on drag end, it just
// refreshes. A drop into the folder the files already live in says
// "Already here."; a folder dropped into itself or a descendant
// says "Cannot move here.".
// `sevyn files clipboard` so it survives an app restart. Paste
// resolves collisions to `name (1)` and a cross-device move falls
// back to copy + delete in the CLI. The Devices sidebar lists the
// volumes from `sevyn files volumes` (internal drive first); a
// removable volume offers Eject.
//
// Grid view (macOS-look program): the toolbar's List | Grid toggle
// switches the listing to 96×108 icon cells (manifest §3b) — same
// entries, same selection, same marquee/drag/context-menu behaviour,
// the toggle is the only thing that changes the layout. The choice
// persists as the global `filesView` setting (list default;
// per-folder views are deferred). Trash (gap unit 39): Delete
// moves to /data/.Trash (`sevyn files trash`); the Trash sidebar
// row opens it, where Restore / Delete Permanently / Empty Trash
// act. Back/forward history (gap unit 41) rides the toolbar.
//
// Files update (2026-12-27): listings carry size + modified date
// (batched `sevyn files stat`), the toolbar Sort button cycles
// name/size/date, New Folder lives on the toolbar + empty-space
// menu + Ctrl+N, the info drawer shows size/date and an image or
// text preview, and the keyboard covers arrows/Home/End/PageUp/
// PageDown selection, Ctrl+A, Delete, F2 rename, Backspace up,
// and Alt+Left/Right history. Paste re-reads the shared clipboard
// before acting and a partial paste keeps only the un-pasted
// remainder, so a retry never duplicates what already landed.

import * as React from "react";
import { View, Text, Image, Pressable, ScrollView, TextInput } from "./host";
import { useWindowActive } from "./window-buttons";
import { tokens } from "../../rn/renderer/tokens";
import {
  getSurfaceSizeSnapshot,
  scrollTo,
  setAppKeyHandler,
  subscribeSurfaceSize,
} from "../../rn/renderer/sevyn-renderer";
import type {
  ContextMenuEvent,
  PressEvent,
  ScrollViewInstance,
} from "../../rn/renderer/sevyn-renderer";
import { runCli, parseField } from "./cli";
import { action, declareActions, param, ActionError } from "@sevynos/agent";
import {
  fileIconPath,
  fileIconWidth,
  normalizeAccent,
  type FileIconAccent,
} from "./icons";
import {
  applyPressSelection,
  clearSelection,
  type SelectionState,
} from "../../rn/renderer/selection";
import {
  indicesInRect,
  MARQUEE_FILL,
  useMarqueeSelection,
  type MarqueeRect,
} from "../../rn/renderer/marquee";
import {
  DRAG_HOVER_FILL,
  useFileDrag,
  type FileDragEntry,
  type FileDragTarget,
} from "../../rn/renderer/drag";
import { resolveMultiPasteTargets } from "../../rn/renderer/file-ops";
import {
  baseName,
  isCrossVolumeMove,
  isCutPasteNoop,
  isPasteIntoSelfOrDescendant,
  joinPath,
  type ClipboardEntry,
} from "../../rn/renderer/file-ops";
import {
  detectUnpluggedBrowsePath,
  formatBytes,
  formatVolumeCapacity,
  parseClipboardOutput,
  parseVolumesOutput,
  sortVolumesForSidebar,
  volumesForSidebar,
  type Volume,
} from "./volumes";
import { driveTile, fileTileForEntry, glyphForIcon } from "./file-icons";
import {
  filesGridCellRect,
  filesGridColumns,
  filesGridRows,
  filesGridSlotAt,
  filesGridWrapperHeight,
  GRID_PAD_TOP,
  GRID_PAD_X,
  normalizeFilesView,
  type FilesView,
} from "./files-grid";
import { appForPath, extensionOf } from "./file-associations";
import {
  DEFAULT_FILES_SORT,
  filesSortLabel,
  formatModified,
  freeFolderName,
  nextFilesSort,
  parseFilesStatOutput,
  previewKindForName,
  quoteCliArg,
  remainingAfterPartial,
  sortFileEntries,
  type FilesSort,
} from "./files-meta";
import { VectorIcon } from "./vector-icon";
import { getOpenFile } from "./open-file";
import { isArchiveName } from "./archive";
import {
  accentFill,
  resolveAccent,
  selectionTint,
  stateStyle,
  typeStyle,
  useTheme,
} from "./theme";
import {
  installBundle,
  isSevynBundle,
  verifyBundle,
  type VerifyInfo,
} from "../../rn/renderer/app-install";

type Entry = { type: string; name: string; size?: number; mtime?: number };

/** The user's accent (Settings → Appearance), violet default. */
function readAccent(): FileIconAccent {
  const { out } = runCli("sevyn settings get accent");
  return normalizeAccent(parseField(out, "accent"));
}

/** The Files view: the global `filesView` setting, list when unset or unreadable. */
function readFilesView(): FilesView {
  const { out } = runCli("sevyn settings get filesView");
  return normalizeFilesView(parseField(out, "filesView"));
}

/** The Files sort: the global `filesSort` setting ("size:-1"), name ↑ when unset. */
function readFilesSort(): FilesSort {
  const { out } = runCli("sevyn settings get filesSort");
  const raw = parseField(out, "filesSort") ?? "";
  const [key, dir] = raw.split(":");
  if (key === "name" || key === "size" || key === "date") {
    return { key, dir: dir === "-1" ? -1 : 1 };
  }
  return DEFAULT_FILES_SORT;
}

// Double-quote one CLI argument (files-meta quoteCliArg): the host
// tokenizer strips the quotes and unescapes \" / \\, so names with
// spaces pass through intact. Without it, a path with a space
// (e.g. "Artist - Title.mp3") splits into the wrong arg count and
// the CLI falls through to usage(). Every path/name argument below
// goes through q — no operation concatenates a raw user path.
const q = quoteCliArg;

function listDir(
  path: string,
  withMeta = false,
): { entries: Entry[]; error: string | null } {
  const { code, out } = runCli("sevyn files list " + q(path));
  if (code !== 0) return { entries: [], error: out.trim() || "could not list " + path };
  const entries: Entry[] = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    const type = line[0];
    const name = line.slice(2);
    // Dotfiles stay hidden — including the clipboard state file
    // /data/.files-clipboard.json, which lives in /data.
    if (name.startsWith(".")) continue;
    if (type === "d" || type === "f" || type === "l") entries.push({ type, name });
  }
  if (withMeta && entries.length > 0) {
    // Size + modified date from the existing stat verb, batched:
    // the host exec tokenizer caps a command at 64 tokens, so 40
    // quoted paths per call stays comfortably under it. A failed
    // batch leaves those entries without metadata (the row shows
    // blanks) rather than failing the whole listing.
    for (let i = 0; i < entries.length; i += 40) {
      const batch = entries.slice(i, i + 40);
      const stat = runCli(
        "sevyn files stat " + batch.map((e) => q(joinPath(path, e.name))).join(" "),
      );
      if (stat.code !== 0) continue;
      const meta = parseFilesStatOutput(stat.out);
      for (const e of batch) {
        const m = meta[joinPath(path, e.name)];
        if (m) {
          e.size = m.size;
          e.mtime = m.mtime;
        }
      }
    }
  }
  return { entries, error: null };
}

// --- Typed actions (A3) -------------------------------------------
// The one implementation of each file operation: the menus/dialogs
// below and the agent action handlers call these same helpers, so
// an agent invoke can never drift from what the user's tap does.
function filesRename(path: string, newName: string): { code: number; out: string } {
  return runCli("sevyn files rename " + q(path) + " " + q(newName));
}
function filesMove(source: string, target: string): { code: number; out: string } {
  return runCli("sevyn files move " + q(source) + " " + q(target));
}
function filesTrash(path: string): { code: number; out: string } {
  return runCli("sevyn files trash " + q(path));
}
function filesRestore(name: string): { code: number; out: string } {
  return runCli("sevyn files trash-restore " + q(name));
}

// The folder this window is showing, for the agent state snapshot.
// Updated on every navigation (and at mount); multi-instance Files
// windows each hold their own bundle state, so this is per-window.
let agentCurrentFolder = "/data";

function agentFail(out: string, fallback: string): never {
  throw new ActionError("failed", out.trim() || fallback);
}

declareActions({
  description: "Files — browse, rename, move, trash and restore your files.",
  state: () => ({ currentFolder: agentCurrentFolder }),
  actions: [
    action("list_files", {
      description: "List the files in a folder",
      risk: "routine",
      params: {
        path: param.path({ describe: "Folder to list; defaults to the open folder" }),
      },
      run: ({ path }) => {
        const folder = typeof path === "string" && path !== "" ? path : agentCurrentFolder;
        const r = listDir(folder, true);
        if (r.error) agentFail(r.error, "could not list " + folder);
        return {
          folder,
          entries: r.entries.map((e) => ({
            name: e.name,
            kind: e.type === "d" ? "folder" : "file",
            size: e.size ?? null,
            modified: formatModified(e.mtime) || null,
          })),
        };
      },
    }),
    action("search_files", {
      description: "Search file names in a folder",
      risk: "routine",
      params: {
        query: param.string({ required: true, maxLength: 200, describe: "Name to search for" }),
        path: param.path({ describe: "Folder to search; defaults to the open folder" }),
      },
      run: ({ query, path }) => {
        const folder = typeof path === "string" && path !== "" ? path : agentCurrentFolder;
        const r = listDir(folder);
        if (r.error) agentFail(r.error, "could not list " + folder);
        // Same filter as the toolbar live search.
        const needle = String(query).toLowerCase();
        return {
          folder,
          matches: r.entries
            .filter((e) => e.name.toLowerCase().includes(needle))
            .map((e) => ({ name: e.name, kind: e.type === "d" ? "folder" : "file" })),
        };
      },
    }),
    action("rename_file", {
      description: "Rename a file or folder",
      risk: "routine",
      params: {
        path: param.path({ required: true, describe: "The file or folder to rename" }),
        newName: param.string({ required: true, maxLength: 255, describe: "The new name" }),
      },
      undo: "rename_file",
      run: ({ path, newName }) => {
        const { code, out } = filesRename(String(path), String(newName));
        if (code !== 0) agentFail(out, "could not rename " + String(path));
        return { path: joinPath(parentOf(String(path)), String(newName)), name: String(newName) };
      },
    }),
    action("move_file", {
      description: "Move a file or folder into another folder",
      risk: "routine",
      params: {
        path: param.path({ required: true, describe: "The file or folder to move" }),
        destination: param.path({ required: true, describe: "The folder to move it into" }),
      },
      undo: "move_file",
      run: ({ path, destination }) => {
        const target = joinPath(String(destination), baseName(String(path)));
        if (isPasteIntoSelfOrDescendant(String(path), String(destination))) {
          agentFail("", "Cannot move a folder into itself.");
        }
        const { code, out } = filesMove(String(path), target);
        if (code !== 0) agentFail(out, "could not move " + String(path));
        return { path: target };
      },
    }),
    action("delete_file", {
      description: "Move a file or folder to the Trash",
      risk: "destructive",
      params: {
        path: param.path({ required: true, describe: "The file or folder to move to Trash" }),
      },
      undo: "restore_from_trash",
      run: ({ path }) => {
        const { code, out } = filesTrash(String(path));
        if (code !== 0) agentFail(out, "could not delete " + String(path));
        return { trashed: baseName(String(path)), from: String(path) };
      },
    }),
    action("restore_from_trash", {
      description: "Restore a file or folder from the Trash to where it came from",
      risk: "routine",
      params: {
        name: param.string({
          required: true,
          maxLength: 255,
          describe: "The name of the item in the Trash",
        }),
      },
      run: ({ name }) => {
        const { code, out } = filesRestore(String(name));
        if (code !== 0) agentFail(out, "could not restore " + String(name));
        return { restored: String(name) };
      },
    }),
  ],
});

function loadVolumes(): Volume[] {
  const { code, out } = runCli("sevyn files volumes");
  if (code !== 0) return [];
  // volumesForSidebar drops ESP/boot system mounts and clears the
  // removable flag on / and /data (booting from a stick must not
  // offer Eject on the running system).
  return sortVolumesForSidebar(volumesForSidebar(parseVolumesOutput(out)));
}

function loadClipboard(): ClipboardEntry | null {
  const { code, out } = runCli("sevyn files clipboard");
  if (code !== 0) return null;
  return parseClipboardOutput(out);
}

// Same clipboard entry, field by field: the per-open refresh below
// compares the freshly read file clipboard against what this
// window remembers, so a copy in another window invalidates the
// in-memory multi list. Null matches null — an empty clipboard
// equals an empty clipboard.
function sameClipboardEntry(a: ClipboardEntry | null, b: ClipboardEntry | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.kind === b.kind &&
    a.sourcePath === b.sourcePath &&
    a.sourceName === b.sourceName &&
    a.sourceKind === b.sourceKind
  );
}

function parentOf(p: string): string {
  if (p === "/") return "/";
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

/** The Trash folder (gap unit 39): Delete moves items here. */
const TRASH_DIR = "/data/.Trash";

/** The sidebar's Favorites (the redesign): the standard folders, shown only when they exist on disk. */
const FAVORITE_DIRS: { label: string; path: string }[] = [
  { label: "Home", path: "/data" },
  { label: "Desktop", path: "/data/Desktop" },
  { label: "Documents", path: "/data/Documents" },
  { label: "Downloads", path: "/data/Downloads" },
  { label: "Pictures", path: "/data/Pictures" },
  { label: "Music", path: "/data/Music" },
  { label: "Trash", path: TRASH_DIR },
];

/** The breadcrumb pills for a path: root first, then one pill per segment. */
function segmentsOf(p: string): { label: string; path: string }[] {
  const segs: { label: string; path: string }[] = [{ label: "/", path: "/" }];
  if (p === "/") return segs;
  let acc = "";
  for (const part of p.split("/")) {
    if (!part) continue;
    acc += "/" + part;
    segs.push({ label: part, path: acc });
  }
  return segs;
}

/** The Favorites that exist on disk right now (a missing folder simply has no row). */
function readFavorites(): { label: string; path: string }[] {
  return FAVORITE_DIRS.filter((f) => f.path === TRASH_DIR || !listDir(f.path).error);
}

/**
 * The layout, as the marquee math depends on it. The styles
 * below use these same constants, so the math and the render cannot
 * drift apart. The toolbar is 48px; the list sits under it, next
 * to the sidebar; rows are 36px tall in a list padded 8px top,
 * 12px sides; the status bar is 28px tall. The selection-only
 * action header (40px) appears above the list while a selection
 * exists, so the list's window-top is dynamic — see `listTop`
 * inside the component (the sidebar never shifts, so its
 * hit-test still uses TOOLBAR_HEIGHT).
 */
const TOOLBAR_HEIGHT = 48;
const LIST_TOP = TOOLBAR_HEIGHT;
const SIDEBAR_WIDTH = 180;
const ROW_HEIGHT = 36;
const LIST_PAD_TOP = 8;
const LIST_PAD_X = 12;
const STATUS_HEIGHT = 28;
// The selection-only action header: Cut / Copy / Paste / Delete
// above the list, only while a selection exists (the redesign).
const ACTION_HEADER_HEIGHT = 40;
// The info drawer (the redesign): the right-hand details column.
const INFO_DRAWER_WIDTH = 240;
// Toolbar: breadcrumb pills 32px tall, radius 6; the live-search
// field 200px wide, 32px tall.
const BREADCRUMB_HEIGHT = 32;
const SEARCH_WIDTH = 200;
// Sidebar layout (redesign): three sections — Favorites, Devices,
// Network. A section header is one 10px line in a 20px row; a
// favorite row is 28px; sections are 12px apart; a volume block
// is an 8px gap + a 32px tile + (when removable) a 2px gap + a
// 24px Eject row. The same constants drive the styles and the
// drop-target hit-test (targetAt), so the math and the render
// cannot drift apart.
const SIDEBAR_PAD_TOP = 8;
const SECTION_HEADER_HEIGHT = 20;
const FAVORITE_ROW_HEIGHT = 28;
const SECTION_GAP = 12;
const VOLUME_BLOCK_GAP = 8;
const VOLUME_TILE_HEIGHT = 32;
const EJECT_GAP = 2;
const EJECT_HEIGHT = 24;
// Grid (icon) view: the icon height and label size for the cells
// (the cell geometry itself lives in files-grid.ts, shared by the
// render and the hit-tests below).
const GRID_ICON_HEIGHT = tokens.files.gridIcon;

/** The status line for a selection, in pressEntry's wording. */
function statusForSelection(next: SelectionState): string {
  return next.selected.length === 0
    ? "Selection cleared."
    : next.selected.length === 1
      ? "Selected " + next.selected[0]
      : "Selected " + next.selected.length + " items";
}

/**
 * The entry indices a marquee rect touches. `rect` is in window
 * (pointer) coords; the list's content starts `listTop` below the
 * window top (the toolbar plus the selection header while one is
 * shown) and SIDEBAR_WIDTH in from the left, and scrolls, so
 * the scroll offset comes off the live ScrollView instance. Entry
 * j's band is its row in content coords — rows span the full list
 * width — and the ".." row (when the path is not the root) takes
 * the first row slot and is navigation, never selected. A rect
 * outside the content band intersects no row; rows scrolled below
 * the fold are still touched when the rect reaches them (the
 * marquee selects what it touches — it does not scroll).
 * In grid view the bands are the icon cells (filesGridCellRect):
 * the ".." cell takes slot 0 when the path is not the root — it
 * is navigation, never selected — so the rects cover the entries
 * only, offset by one slot.
 */
function indicesInListRect(
  rect: MarqueeRect,
  entries: Entry[],
  path: string,
  list: ScrollViewInstance | null,
  view: FilesView,
  columns: number,
  listTop: number,
): number[] {
  const scrollY = list ? list.scrollY : 0;
  const contentRect: MarqueeRect = {
    x: rect.x - SIDEBAR_WIDTH,
    y: rect.y - listTop + scrollY,
    width: rect.width,
    height: rect.height,
  };
  if (view === "grid") {
    const offset = path !== "/" ? 1 : 0;
    const rects: MarqueeRect[] = entries.map((_, j) =>
      filesGridCellRect(offset + j, columns),
    );
    return indicesInRect(rects, contentRect);
  }
  const rows: MarqueeRect[] = entries.map((_, j) => ({
    x: 0,
    y: LIST_PAD_TOP + (path !== "/" ? ROW_HEIGHT : 0) + j * ROW_HEIGHT,
    width: Number.POSITIVE_INFINITY,
    height: ROW_HEIGHT,
  }));
  return indicesInRect(rows, contentRect);
}

// The Genesis id for an ad-hoc popup (menu-open with inline
// items): the host refuses "inline" as a registered menu id, and
// the pick/dismiss events for an inline popup carry it (M4).
const INLINE_MENU_ID = "inline";

export function Files(): React.ReactElement {
  const [path, setPath] = React.useState("/data");
  // Back/forward history (gap unit 41): folder paths visited, most
  // recent last. A fresh navigation clears the forward stack; a
  // refresh of the current folder records nothing.
  const [backStack, setBackStack] = React.useState<string[]>([]);
  const [forwardStack, setForwardStack] = React.useState<string[]>([]);
  // Accent (folder/file icon colour): re-read on every render, so a
  // choice picked in Settings applies on the next navigation.
  const accent = readAccent();
  // P2 facelift: the mode + palette, read once on mount — the bodies,
  // rows and selection below all come from here, never a hardcoded
  // light fill. A mode change applies on the app's next launch.
  const { mode, colors } = useTheme();
  const [entries, setEntries] = React.useState<Entry[]>(() => {
    const r = listDir("/data", true);
    if (!r.error) Sevyn.log("FILES listed /data (" + r.entries.length + ")");
    return r.entries;
  });
  const [volumes, setVolumes] = React.useState<Volume[]>(() => loadVolumes());
  const [clipboard, setClipboard] = React.useState<ClipboardEntry | null>(() =>
    loadClipboard(),
  );
  // Multi-selection (gap unit 13): the selected entry names, in
  // listing order, plus the anchor index a Shift-click ranges from.
  const [selection, setSelection] = React.useState<SelectionState>({
    selected: [],
    anchor: null,
  });
  // The in-memory multi-file clipboard: every entry a multi cut/copy
  // staged, in selection order. The file clipboard above holds only
  // the last one (single-entry protocol — see cutOrCopy), so a paste
  // after an app restart falls back to that one entry.
  const [clipboardItems, setClipboardItems] = React.useState<ClipboardEntry[] | null>(
    null,
  );
  const [status, setStatus] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  // Grid/list view (macOS-look program): the global filesView
  // setting — list until the user picks grid in the toolbar.
  const [view, setView] = React.useState<FilesView>(() => readFilesView());
  // Favorites (the redesign): the standard folders that exist on
  // disk right now — Home is always there, the rest appear when
  // the folder does. Refreshed on every navigation, so a folder
  // created elsewhere shows up without reopening Files.
  const [favorites, setFavorites] = React.useState<{ label: string; path: string }[]>(
    () => readFavorites(),
  );
  // Live search (the redesign): filters the current listing by
  // name as the user types; empty means no filter. Cleared on
  // every navigation, so a stale query never follows the user.
  const [query, setQuery] = React.useState("");
  // Info drawer (the redesign): the right-hand details column.
  const [infoOpen, setInfoOpen] = React.useState(false);
  // Listing sort (Files update): name/size/date, persisted as the
  // global filesSort setting like filesView.
  const [sort, setSort] = React.useState<FilesSort>(() => readFilesSort());
  // Text preview cache for the info drawer, keyed by path so a
  // re-render never re-reads the file.
  const [previewText, setPreviewText] = React.useState<{
    path: string;
    text: string;
  } | null>(null);
  // Open context menu (M6): Genesis draws it, so the app keeps
  // only an open-flag (the drag gate — no drag may start under a
  // context menu) and the pending menu's install target in a ref.
  // The pick itself dispatches through the CURRENT render's
  // functions (the effect below re-registers after every render):
  // the right-click selects the row in the same handler that opens
  // the menu, so an open-time closure would still see the
  // pre-click selection — the old render-time menuItems had the
  // post-click selection, and the pick must too.
  const [menuOpen, setMenuOpen] = React.useState(false);
  const menuPendingRef = React.useRef<{
    install: Entry | null;
    extract: Entry | null;
  } | null>(null);

  // The Genesis menu pick/dismiss subscription (M6): one slot, so
  // this effect re-registers after every render (no deps) — the
  // handler always closes over the current render's selection /
  // clipboard. A pick with nothing pending is stale (Genesis
  // dismissed first) and is ignored; a dismiss clears the pending
  // target so a later pick cannot run a dead menu's action.
  React.useEffect(() => {
    Sevyn.onMenuPick((ev) => {
      if (ev.menu !== INLINE_MENU_ID) return;
      const pending = menuPendingRef.current;
      menuPendingRef.current = null;
      if (!pending) return;
      Sevyn.log("MENU pick inline " + ev.item);
      dispatchFilesMenuPick(ev.item, pending.install, pending.extract);
      setMenuOpen(false);
    });
    Sevyn.onMenuDismiss((ev) => {
      if (ev.menu !== INLINE_MENU_ID) return;
      menuPendingRef.current = null;
      setMenuOpen(false);
    });
  });

  // Open a Genesis inline context menu at (x, y). The open attempt
  // is logged (the app e2e test asserts the call); on false the
  // compositor refused the open and nothing is pending.
  function openFilesMenu(
    x: number,
    y: number,
    items: SevynMenuItem[],
    pending: { install: Entry | null; extract: Entry | null },
  ): void {
    const ok = Sevyn.openMenu({ items, x, y });
    Sevyn.log("MENU open files " + (ok ? "ok" : "failed"));
    if (ok) {
      menuPendingRef.current = pending;
      setMenuOpen(true);
    }
  }
  // .sevyn double-click install (Option B): the verified bundle
  // awaiting the user's Install/Cancel — null when no dialog is open.
  const [installDialog, setInstallDialog] = React.useState<{
    path: string;
    info: VerifyInfo;
  } | null>(null);
  // Rename (fix 2): the entry awaiting the user's new name — null
  // when no dialog is open. The dialog pre-fills the current name;
  // Rename runs `sevyn files rename` on confirm.
  const [renameDialog, setRenameDialog] = React.useState<{
    path: string;
    name: string;
  } | null>(null);
  const [renameName, setRenameName] = React.useState("");
  const seenMounts = React.useRef<Set<string>>(new Set(volumes.map((v) => v.mountPoint)));
  // The volume-refresh interval reads the path through a ref, so the
  // effect below can run once with an empty dep list (see Camera.tsx).
  const pathRef = React.useRef(path);
  pathRef.current = path;
  // Grid columns follow the live surface width (the Dock's
  // useSyncExternalStore pattern): the list is the surface minus
  // the sidebar, and the grid re-flows when the window resizes.
  const surfaceSize = React.useSyncExternalStore(
    subscribeSurfaceSize,
    getSurfaceSizeSnapshot,
  );
  // The live-search view of the listing: the full listing when the
  // query is empty, the name-filtered one while searching. Row
  // interactions (press, marquee, drag) work on the shown entries;
  // paste / drop collision checks still use the full `entries`.
  const shown = sortFileEntries(
    query === ""
      ? entries
      : entries.filter((e) => e.name.toLowerCase().includes(query.toLowerCase())),
    sort,
  );
  // The list's window-top: the 48px toolbar plus the 40px
  // selection header while a selection exists (the sidebar never
  // shifts — its hit-test still uses LIST_TOP).
  const listTop =
    TOOLBAR_HEIGHT + (selection.selected.length > 0 ? ACTION_HEADER_HEIGHT : 0);
  const gridColumns = filesGridColumns(
    surfaceSize.width - SIDEBAR_WIDTH - (infoOpen ? INFO_DRAWER_WIDTH : 0),
  );
  // Slots in the grid: the ".." cell first when the path is not
  // the root, then one cell per shown entry.
  const gridSlots = (path !== "/" ? 1 : 0) + shown.length;
  const inTrash = path === TRASH_DIR;
  // The breadcrumb pills for the current path (the redesign).
  const crumbs = segmentsOf(path);
  // The selection tint, list + grid: the accent fill at the
  // manifest's files alpha for the mode (selectionTint, theme.ts).
  const gridSelectionFill = selectionTint(
    accent,
    mode,
    tokens.files.selectionAlpha[mode],
  );
  // Polish surface (b): the title bar dims when the window loses
  // keyboard focus.
  const windowActive = useWindowActive();

  // Keyboard (2A + Files update): through the renderer's app key
  // handler slot (see the header comment), re-registered after
  // every render so it closes over the current selection/clipboard.
  // The focused TextInput (search, rename) is offered each key
  // first and consumes typing/editing keys, so Delete/Backspace/
  // arrows in a field never reach here; what arrives is a genuine
  // file-manager shortcut. Enter/Space/Tab stay with the renderer's
  // focus model (Tab + Enter still activates buttons and rows).
  React.useEffect(() => {
    setAppKeyHandler((ev) => {
      if (!ev.pressed) return false;
      // A dialog owns the keyboard: Escape closes it, everything
      // else falls through (the rename field, Tab/Enter on the
      // install buttons).
      if (renameDialog || installDialog) {
        if (ev.key === 1) {
          setRenameDialog(null);
          setInstallDialog(null);
          return true;
        }
        return false;
      }
      if (ev.ctrl && !ev.alt && !ev.super && !ev.meta) {
        switch (ev.key) {
          case 45: // X — cut the selection.
            if (!ev.shift) cutOrCopy("cut");
            return true;
          case 46: // C — copy the selection.
            if (!ev.shift) cutOrCopy("copy");
            return true;
          case 47: // V — paste into the current folder.
            if (!ev.shift) paste();
            return true;
          case 30: // A — select everything shown.
            if (!ev.shift && shown.length > 0) {
              setSelection({ selected: namesOf(shown), anchor: 0 });
              setStatus(statusForSelection({ selected: namesOf(shown), anchor: 0 }));
            }
            return true;
          case 49: // N — new folder (Ctrl+N and Ctrl+Shift+N).
            newFolder();
            return true;
          default:
            return false;
        }
      }
      if (ev.alt && !ev.ctrl && !ev.super && !ev.meta) {
        if (ev.key === 105) {
          goBack();
          return true;
        }
        if (ev.key === 106) {
          goForward();
          return true;
        }
        return false;
      }
      if (ev.ctrl || ev.alt || ev.super || ev.meta) return false;
      switch (ev.key) {
        case 111: // Delete — move the selection to Trash.
          if (selection.selected.length === 0) return false;
          deleteSelected();
          return true;
        case 14: // Backspace — up one folder.
          if (path === "/") return false;
          navigate(parentOf(path));
          return true;
        case 60: // F2 — rename the single selection.
          if (selection.selected.length !== 1) return false;
          startRename();
          return true;
        case 103: // Up
          return moveSelectionBy(view === "grid" ? -gridColumns : -1, !!ev.shift);
        case 108: // Down
          return moveSelectionBy(view === "grid" ? gridColumns : 1, !!ev.shift);
        case 105: // Left (grid only; list keeps focus movement)
          return view === "grid" ? moveSelectionBy(-1, !!ev.shift) : false;
        case 106: // Right (grid only)
          return view === "grid" ? moveSelectionBy(1, !!ev.shift) : false;
        case 102: // Home — first entry.
          return moveSelectionTo(0, !!ev.shift);
        case 107: // End — last entry.
          return moveSelectionTo(shown.length - 1, !!ev.shift);
        case 104: // PageUp
          return moveSelectionBy(view === "grid" ? -gridColumns * 4 : -10, !!ev.shift);
        case 109: // PageDown
          return moveSelectionBy(view === "grid" ? gridColumns * 4 : 10, !!ev.shift);
        default:
          return false;
      }
    });
    return () => setAppKeyHandler(null);
  });

  // Arrow/Home/End selection movement over the shown (sorted,
  // filtered) entries. Shift extends the range from the anchor,
  // like Shift-click. The newly selected row is scrolled into
  // view so keyboard navigation never walks off-screen.
  function moveSelectionTo(index: number, extend: boolean): boolean {
    if (shown.length === 0) return false;
    const clamped = Math.max(0, Math.min(shown.length - 1, index));
    let next: SelectionState;
    if (extend && selection.anchor !== null) {
      const lo = Math.min(selection.anchor, clamped);
      const hi = Math.max(selection.anchor, clamped);
      next = {
        selected: namesOf(shown.slice(lo, hi + 1)),
        anchor: selection.anchor,
      };
    } else {
      next = { selected: [shown[clamped].name], anchor: clamped };
    }
    setSelection(next);
    setStatus(statusForSelection(next));
    scrollEntryIntoView(clamped);
    return true;
  }

  function moveSelectionBy(delta: number, extend: boolean): boolean {
    if (shown.length === 0) return false;
    const current =
      selection.anchor ??
      shown.findIndex((e) => selection.selected.includes(e.name));
    if (current < 0) return moveSelectionTo(delta < 0 ? shown.length - 1 : 0, extend);
    return moveSelectionTo(current + delta, extend);
  }

  function scrollEntryIntoView(index: number): void {
    const list = listRef.current;
    if (!list) return;
    const viewportH = Math.max(
      ROW_HEIGHT,
      surfaceSize.height - listTop - STATUS_HEIGHT,
    );
    let top: number;
    let height: number;
    if (view === "grid") {
      const rect = filesGridCellRect((path !== "/" ? 1 : 0) + index, gridColumns);
      top = rect.y;
      height = rect.height;
    } else {
      top = LIST_PAD_TOP + (path !== "/" ? ROW_HEIGHT : 0) + index * ROW_HEIGHT;
      height = ROW_HEIGHT;
    }
    if (top < list.scrollY) scrollTo(list, 0, top);
    else if (top + height > list.scrollY + viewportH) {
      scrollTo(list, 0, top + height - viewportH);
    }
  }

  // The listing ScrollView, for marquee/drag hit-tests and for
  // resetting the scroll offset on navigation.
  const listRef = React.useRef<ScrollViewInstance>(null);

  function refreshVolumes(currentPath: string): void {
    const next = loadVolumes();
    for (const v of next) seenMounts.current.add(v.mountPoint);
    setVolumes(next);
    const unplugged = detectUnpluggedBrowsePath(currentPath, seenMounts.current, next);
    if (unplugged) {
      setStatus("Device unplugged: " + unplugged);
      navigate("/data");
    }
  }

  // Navigate to a folder; returns whether the listing succeeded.
  // Callers that mutate state around a navigation (back/forward
  // stacks) must wait for this — a folder that vanished or cannot
  // be read leaves path, entries, and history untouched.
  function navigate(next: string, record = true): boolean {
    let r = listDir(next, true);
    if (r.error && next === TRASH_DIR) {
      // First use: /data/.Trash does not exist until the first
      // Delete creates it, but the Trash sidebar row is always
      // shown — opening it must show an empty Trash, not an error.
      runCli("sevyn files mkdir " + q(TRASH_DIR));
      r = listDir(next, true);
    }
    if (r.error) {
      setError(r.error);
      return false;
    }
    if (record && next !== path) {
      setBackStack((s) => [...s.slice(-49), path]);
      setForwardStack([]);
    }
    setError(null);
    // Navigating away closes the install dialog (Install/Cancel
    // close it too — it never survives a listing change).
    setInstallDialog(null);
    if (next !== path && listRef.current) {
      // A new folder starts at the top: the ScrollView instance
      // (and its offset) survives the re-render, so without this
      // the new listing opens scrolled to wherever the old one
      // was — blank when the new folder is shorter. A refresh of
      // the same folder (paste/delete/rename) keeps its offset.
      scrollTo(listRef.current, 0, 0);
    }
    setPath(next);
    agentCurrentFolder = next;
    setEntries(r.entries);
    setSelection(clearSelection());
    // A navigation clears the live search and refreshes the
    // Favorites (a folder created elsewhere appears now).
    setQuery("");
    setFavorites(readFavorites());
    Sevyn.log("FILES listed " + next + " (" + r.entries.length + ")");
    refreshVolumes(next);
    return true;
  }

  // Back/forward: the stacks move only after the target listing
  // succeeds, so a dead history entry (folder deleted since)
  // stays put and the other direction is not corrupted.
  function goBack(): void {
    const target = backStack[backStack.length - 1];
    if (target === undefined) return;
    if (!navigate(target, false)) return;
    setBackStack((s) => s.slice(0, -1));
    setForwardStack((s) => [...s, path]);
  }

  function goForward(): void {
    const target = forwardStack[forwardStack.length - 1];
    if (target === undefined) return;
    if (!navigate(target, false)) return;
    setForwardStack((s) => s.slice(0, -1));
    setBackStack((s) => [...s, path]);
  }

  // Cycle the listing sort (toolbar button + empty-space menu) and
  // persist it like the view choice. The sort applies even if the
  // write fails — it just will not survive a restart, and the
  // status line says so.
  function cycleSort(): void {
    const next = nextFilesSort(sort);
    setSort(next);
    const { code } = runCli(
      "sevyn settings set filesSort " + next.key + ":" + next.dir,
    );
    setStatus(
      code === 0
        ? "Sorted by " + filesSortLabel(next)
        : "Sorted by " + filesSortLabel(next) + " (could not save the choice)",
    );
  }

  // P3 Launcher: a file launch (Sevyn.openFile, the --open <path>
  // the host passes) opens Files at the file's parent directory.
  // Files is multi-instance, so a file launch always starts a fresh
  // host — there is no EVENT OPEN handling here, the launch path is
  // read once, on mount. A path with no parent (or "/data" itself)
  // leaves the initial "/data".
  React.useEffect(() => {
    const open = getOpenFile();
    if (open === null) return;
    const slash = open.lastIndexOf("/");
    if (slash <= 0) return;
    navigate(open.slice(0, slash));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The view toggle: the choice persists as the global filesView
  // setting (manifest §3b — per-folder views are deferred), so it
  // survives an app restart. The state only moves when the write
  // lands; a failed write says so on the status line instead of
  // switching to a view that would revert on the next launch.
  function switchView(next: FilesView): void {
    if (next === view) return;
    const { code } = runCli("sevyn settings set filesView " + next);
    if (code !== 0) {
      setStatus("Could not save the view choice.");
      return;
    }
    setView(next);
  }

  // A newly inserted stick must appear without reopening Files:
  // refresh the volume list on a timer while this window is the
  // active one (the mount daemon polls the same way; 3 s keeps
  // insert-to-sidebar latency under ~5 s). Polling only while active
  // matches the Camera preview / Music position pattern — no work
  // while the window sits in the background — and the effect re-run
  // on focus change clears the timer.
  // The appId guard stops a stale poll: the e2e harness runs several
  // apps in one process and unmount does not flush effect cleanups
  // there, so a replaced app's timer would otherwise survive and
  // keep the process alive (the mock's own _reset note records the
  // same leak for the Terminal's setTimeout). On-device each app is
  // its own process, so appId never changes while Files runs.
  // refreshVolumes already handles the unplug case (it navigates back
  // to /data with a "Device unplugged" status when the browsed path
  // vanishes), so the timer also covers eject-while-browsing.
  // A self-rescheduling setTimeout, not setInterval: the host
  // (v2/rn/host/sevyn-rn-host.cc) installs setTimeout /
  // clearTimeout only — there is no setInterval in the app's
  // runtime. (Same shape as the shell's hourly sync in Shell.tsx.)
  React.useEffect(() => {
    if (!windowActive) return undefined;
    const myId = Sevyn.appId;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = (): void => {
      if (stopped || Sevyn.appId !== myId) return;
      refreshVolumes(pathRef.current);
      if (!stopped && Sevyn.appId === myId) {
        timer = setTimeout(tick, 3000);
      }
    };
    timer = setTimeout(tick, 3000);
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
    // refreshVolumes is stable by construction (it only touches refs
    // and stable setters); the effect re-runs only when the window's
    // active state changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [windowActive]);

  function selectedEntries(): Entry[] {
    const picked = new Set(selection.selected);
    return entries.filter((e) => picked.has(e.name));
  }

  function namesOf(es: Entry[]): string[] {
    return es.map((e) => e.name);
  }

  // .sevyn double-click install (Option B): verify first, then ask.
  // A failed verify says so in the error line and offers nothing; a
  // verified bundle opens the confirm dialog — Install runs only
  // from there, never on open.
  function startBundleInstall(fullPath: string): void {
    const result = verifyBundle(runCli, fullPath);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setError(null);
    setInstallDialog({
      path: fullPath,
      info: {
        id: result.id,
        name: result.name,
        version: result.version,
        system: result.system,
        signature: result.signature,
        permissions: result.permissions,
      },
    });
  }

  function confirmBundleInstall(): void {
    if (!installDialog) return;
    const { path: bundlePath, info } = installDialog;
    const result = installBundle(runCli, bundlePath, info.id);
    setInstallDialog(null);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setStatus("Installed " + info.name);
    Sevyn.log("FILES installed " + info.id);
    navigate(path);
  }

  // Open a file in the app for its extension (file-associations.ts):
  // launch the app with the file, so it opens there. A type with no
  // app says so on the status line; a launch that fails says so in
  // the error line.
  function openFileEntry(e: Entry): void {
    const fullPath = joinPath(path, e.name);
    // A .sevyn bundle installs (verify → confirm dialog), it never
    // opens in an app — file-associations has no entry for it.
    if (e.type !== "d" && isSevynBundle(fullPath)) {
      startBundleInstall(fullPath);
      return;
    }
    const appId = appForPath(fullPath);
    if (appId === null) {
      const ext = extensionOf(fullPath);
      setStatus(
        ext === ""
          ? "No app can open " + e.name + "."
          : "No app can open ." + ext + " files.",
      );
      return;
    }
    if (Sevyn.launchApp(appId, fullPath)) {
      Sevyn.log("FILES open " + fullPath + " in " + appId);
      return;
    }
    setError("Could not open " + e.name + " in " + appId + ".");
  }

  // Plain click selects one item; Ctrl/Cmd-click toggles it (the
  // anchor moves to it); Shift-click adds the range from the anchor.
  // The select-again-to-open rule is unchanged for the single case:
  // a plain click on the SOLE selected entry opens it — a directory
  // navigates in, a file opens in the app for its extension.
  // A plain click on an entry that is one of several selected only
  // collapses the selection to it — otherwise a multi-selection
  // could never be collapsed by clicking one of its members.
  function pressEntry(e: Entry, ev?: PressEvent): void {
    const index = shown.findIndex((entry) => entry.name === e.name);
    if (index < 0) return;
    const modifiers = ev
      ? ev.nativeEvent
      : { shiftKey: false, ctrlKey: false, metaKey: false };
    if (
      !modifiers.shiftKey &&
      !modifiers.ctrlKey &&
      !modifiers.metaKey &&
      selection.selected.length === 1 &&
      selection.selected[0] === e.name
    ) {
      if (e.type === "d") {
        navigate(joinPath(path, e.name));
      } else {
        openFileEntry(e);
      }
      return;
    }
    const next = applyPressSelection(namesOf(shown), selection, index, modifiers);
    setSelection(next);
    setStatus(statusForSelection(next));
  }

  // Clicking empty list space clears the selection. The ScrollView's
  // background is hit-testable (its onPress), and rows are emitted
  // after it, so a row still wins the hit-test where it overlaps
  // the surface — only a genuinely empty click reaches here.
  function pressEmptySpace(): void {
    if (selection.selected.length === 0) return;
    setSelection(clearSelection());
    setStatus("Selection cleared.");
  }

  // Rubber-band / marquee select (gap unit 14, audit #23): drag a
  // rectangle over empty list space to multi-select what it
  // touches. The ScrollView's onPress starts the drag (it is
  // hit-testable through its background rect, and rows win where
  // they overlap); a press released without dragging is a click on
  // empty space and clears the selection, as before — at release
  // time now, not at press time. The band draws in content coords
  // inside the ScrollView, so it scrolls with the list and is
  // clipped to the list viewport.
  const marquee = useMarqueeSelection({
    selection,
    onSelection: (next) => {
      setSelection(next);
      setStatus(statusForSelection(next));
    },
    names: namesOf(shown),
    indicesForRect: (rect) =>
      indicesInListRect(rect, shown, path, listRef.current, view, gridColumns, listTop),
    onClick: () => pressEmptySpace(),
  });

  // File drag (gap unit 15, audit #18): drag a row (or a
  // selection) onto a folder row, the ".." row, a sidebar volume,
  // or the list's empty space — the empty space is the open folder
  // itself — to move it there. The payload is the selection when
  // the pressed row is in it, else the pressed row alone. The
  // target performs the move in both paths (local and Wayland
  // handoff) — this side only resolves the target and runs the
  // moves.
  function payloadForPress(name: string): FileDragEntry[] | null {
    const picked = selection.selected.includes(name)
      ? selectedEntries()
      : shown.filter((e) => e.name === name);
    if (picked.length === 0) return null;
    return picked.map((e) => ({
      name: e.name,
      kind: e.type === "d" ? "directory" : "file",
      sourceDir: path,
    }));
  }

  // Where a drop at window position (x, y) would land. Sidebar
  // volumes first (x inside the sidebar column), then the list
  // rows — content coords, the same mapping as indicesInListRect.
  // Only folders are targets: a file row is never a drop target,
  // and the list's empty space is the open folder itself.
  function targetAt(x: number, y: number): FileDragTarget | null {
    if (x < SIDEBAR_WIDTH) {
      // Sidebar content coords (the sidebar never shifts with the
      // selection header): the Favorites header + favorite rows,
      // then the Devices header + volume blocks. Favorites are
      // folder targets; volumes are volume targets.
      const sy = y - LIST_TOP - SIDEBAR_PAD_TOP;
      let cursor = SECTION_HEADER_HEIGHT;
      for (const f of favorites) {
        if (sy >= cursor && sy < cursor + FAVORITE_ROW_HEIGHT)
          return { dir: f.path, label: f.label, kind: "folder" };
        cursor += FAVORITE_ROW_HEIGHT;
      }
      cursor += SECTION_GAP + SECTION_HEADER_HEIGHT;
      for (const v of volumes) {
        const tileTop = cursor + VOLUME_BLOCK_GAP;
        if (sy >= tileTop && sy < tileTop + VOLUME_TILE_HEIGHT)
          return { dir: v.mountPoint, label: v.label, kind: "volume" };
        cursor =
          tileTop + VOLUME_TILE_HEIGHT + (v.removable ? EJECT_GAP + EJECT_HEIGHT : 0);
      }
      return null;
    }
    const scrollY = listRef.current ? listRef.current.scrollY : 0;
    const cy = y - listTop + scrollY;
    if (view === "grid") {
      // The cell under the pointer (content coords): the ".." cell
      // is the parent, a folder cell its directory, a file cell is
      // no target, and the pitch gutter / past the last cell is the
      // open folder itself.
      const cx = x - SIDEBAR_WIDTH;
      const slot = filesGridSlotAt(cx, cy, gridColumns, gridSlots);
      if (slot === null) {
        // Empty grid space — a gutter between cells or past the
        // last cell — is the open folder itself. The pointer must
        // be over the list (at or below listTop), not the toolbar
        // or the selection header above it.
        if (y >= listTop)
          return { dir: path, label: baseName(path) || path, kind: "folder" };
        return null;
      }
      if (path !== "/" && slot === 0)
        return { dir: parentOf(path), label: parentOf(path), kind: "folder" };
      const e = shown[slot - (path !== "/" ? 1 : 0)];
      if (e && e.type === "d")
        return { dir: joinPath(path, e.name), label: e.name, kind: "folder" };
      return null;
    }
    if (path !== "/" && cy >= LIST_PAD_TOP && cy < LIST_PAD_TOP + ROW_HEIGHT)
      return { dir: parentOf(path), label: parentOf(path), kind: "folder" };
    const base = LIST_PAD_TOP + (path !== "/" ? ROW_HEIGHT : 0);
    const j = Math.floor((cy - base) / ROW_HEIGHT);
    if (j >= 0 && j < shown.length) {
      const e = shown[j];
      if (e.type === "d")
        return { dir: joinPath(path, e.name), label: e.name, kind: "folder" };
      // A file row is never a drop target.
      return null;
    }
    // Empty list space — the top padding or below the last row —
    // is the open folder itself. The pointer must be over the list
    // (at or below listTop), not the toolbar or the selection
    // header above it.
    if (y >= listTop) return { dir: path, label: baseName(path) || path, kind: "folder" };
    return null;
  }

  // Commit a drop: move the entries into the target directory,
  // one `sevyn files move` per entry. All-or-nothing on
  // resolution (like paste): the targets are resolved before
  // anything moves, a folder into itself or a descendant is
  // refused, and a drop into the folder the files already live
  // in says "Already here.". The target folder is listed live
  // for the collision check — the app only knows the current
  // directory's names, not the target's.
  function commitDrop(dragEntries: FileDragEntry[], target: FileDragTarget): void {
    const items: ClipboardEntry[] = dragEntries.map((e) => ({
      kind: "cut",
      sourcePath: joinPath(e.sourceDir, e.name),
      sourceName: e.name,
      sourceKind: e.kind,
    }));
    if (items.every((entry) => isCutPasteNoop(entry, target.dir))) {
      setStatus("Already here.");
      return;
    }
    if (
      items.some((entry) => isPasteIntoSelfOrDescendant(entry.sourcePath, target.dir))
    ) {
      setStatus("Cannot move here.");
      return;
    }
    const listed = listDir(target.dir);
    if (listed.error) {
      setStatus("Cannot move here.");
      return;
    }
    const existing = new Set(listed.entries.map((e) => e.name));
    const targets = resolveMultiPasteTargets(items, target.dir, existing);
    if (!targets) {
      setStatus("Cannot move here.");
      return;
    }
    const vols = volumes.map((v) => ({ mountPoint: v.mountPoint }));
    const cross = items.some((entry) =>
      isCrossVolumeMove(entry.sourcePath, target.dir, vols),
    );
    let moved = 0;
    for (const t of targets) {
      const { code, out } = filesMove(t.entry.sourcePath, t.targetPath);
      if (code !== 0) {
        setError(out.trim() || "could not move " + t.entry.sourceName);
        if (moved > 0) setStatus("Moved " + moved + " of " + targets.length + " items");
        navigate(path);
        return;
      }
      moved += 1;
    }
    setStatus(
      "Moved " +
        (targets.length === 1 ? targets[0].targetName : targets.length + " items") +
        (cross ? " (copied across devices)" : ""),
    );
    navigate(path);
  }

  const fileDrag = useFileDrag({
    payloadForPress,
    targetAt,
    onDrop: (dragEntries, target) => commitDrop(dragEntries, target),
    // The row's click, at release time: the press never became a
    // drag, so the click behaviour runs now (with the press's
    // modifiers), exactly as pressEntry would have at press time.
    onClick: (ev, name) => {
      const e = shown.find((entry) => entry.name === name);
      if (e) pressEntry(e, ev);
    },
    // A drag this window started ended on an accepting target:
    // the target performed the move, this side just refreshes.
    // The 150 ms delay is the race window — the dragend arrives
    // when the target finishes the transfer, which is before its
    // JS runs the moves, so a refresh at once can re-list before
    // the files land.
    onDragEnd: (dropped) => {
      if (dropped) setTimeout(() => navigate(path), 150);
    },
    // No drag may start under a context menu.
    canDrag: () => !menuOpen,
  });

  // Right-click on a row: when the entry is already in the
  // selection the whole selection stays (the menu actions operate on
  // all of it); when it isn't, it becomes the sole selection. This
  // never navigates: a right-click dispatches onContextMenu, not
  // onPress, so the select-again-to-open rule in pressEntry cannot
  // fire. The menu is Genesis-drawn (M6): the items are sent with
  // the open, and the pick dispatches by id through the effect
  // above (current render's functions). The effective selection is
  // computed here, not read from render state below: setSelection
  // only flushes on the next render, but the items (Install, the
  // count suffix) must already reflect the post-click selection,
  // like the old render-time menuItems did.
  function contextMenuForEntry(e: Entry, ev: ContextMenuEvent): void {
    const index = shown.findIndex((entry) => entry.name === e.name);
    const effectiveSelected = selection.selected.includes(e.name)
      ? selection.selected
      : [e.name];
    if (!selection.selected.includes(e.name)) {
      const next = { selected: [e.name], anchor: index < 0 ? null : index };
      setSelection(next);
      setStatus("Selected " + e.name);
    }
    const install = installTargetFor(e.name, effectiveSelected);
    const extract = extractTargetFor(e.name, effectiveSelected);
    // Fresh clipboard for the menu: a cut/copy in another window
    // since this one opened must show up in Paste now, not on the
    // next launch — see refreshClipboard.
    const freshEntries = refreshClipboard();
    openFilesMenu(
      ev.nativeEvent.x,
      ev.nativeEvent.y,
      menuItemsForTarget(
        e.name,
        install,
        extract,
        effectiveSelected,
        freshEntries.length > 0,
      ),
      { install, extract },
    );
  }

  // Right-click on empty list space: only Paste makes sense here, and
  // only when the file clipboard holds an item. With an empty
  // clipboard there is nothing to offer, so no menu opens at all.
  function contextMenuForEmptySpace(ev: ContextMenuEvent): void {
    const canPaste = refreshClipboard().length > 0;
    openFilesMenu(
      ev.nativeEvent.x,
      ev.nativeEvent.y,
      [
        { id: "new-folder", label: "New Folder", disabled: inTrash },
        { id: "paste", label: "Paste", disabled: !canPaste },
        { id: "sort", label: "Sort: " + filesSortLabel(sort) },
      ],
      { install: null, extract: null },
    );
  }

  // The pick dispatch for a row menu (M6): the item id from the
  // Genesis menu-picked event, for the install target captured at
  // open time (null unless the menu offered Install).
  function dispatchFilesMenuPick(
    item: string,
    install: Entry | null,
    extract: Entry | null,
  ): void {
    switch (item) {
      case "cut":
        cutOrCopy("cut");
        break;
      case "copy":
        cutOrCopy("copy");
        break;
      case "paste":
        paste();
        break;
      case "delete":
        deleteSelected();
        break;
      case "restore":
        restoreSelected();
        break;
      case "empty-trash":
        emptyTrash();
        break;
      case "rename":
        startRename();
        break;
      case "install":
        if (install) startBundleInstall(joinPath(path, install.name));
        break;
      case "extract":
        if (extract) extractArchive(extract);
        break;
      case "new-folder":
        newFolder();
        break;
      case "sort":
        cycleSort();
        break;
      default:
        break;
    }
  }

  function cutOrCopy(kind: "cut" | "copy"): void {
    const picked = selectedEntries();
    if (picked.length === 0) {
      setStatus(kind === "cut" ? "Select an item to cut." : "Select an item to copy.");
      return;
    }
    // One `clipboard set` per file through the existing single-entry
    // protocol: the file ends up holding the last entry, so a paste
    // after an app restart pastes that one file, exactly like a
    // single-file cut/copy. The full list lives in clipboardItems
    // for a paste while the app is still running.
    const items: ClipboardEntry[] = [];
    for (const e of picked) {
      const srcKind = e.type === "d" ? "directory" : "file";
      const srcPath = joinPath(path, e.name);
      const { code, out } = runCli(
        "sevyn files clipboard set " +
          kind +
          " " +
          q(srcPath) +
          " " +
          q(e.name) +
          " " +
          srcKind,
      );
      if (code !== 0) {
        setError(out.trim() || "could not set the clipboard");
        // The file clipboard already holds the entries staged so
        // far (the last one set) — mirror exactly those in state,
        // so Paste never acts on a stale pre-cut clipboard.
        if (items.length > 0) {
          setClipboard(items[items.length - 1]);
          setClipboardItems(items);
          setStatus(
            (kind === "cut" ? "Cut " : "Copied ") +
              items.length +
              " of " +
              picked.length +
              " items",
          );
        }
        return;
      }
      items.push({ kind, sourcePath: srcPath, sourceName: e.name, sourceKind: srcKind });
    }
    const last = items[items.length - 1];
    setClipboard(last);
    setClipboardItems(items);
    setStatus(
      (kind === "cut" ? "Cut " : "Copied ") +
        (items.length === 1 ? items[0].sourceName : items.length + " items"),
    );
  }

  // The entries a paste draws on: the in-memory multi list when the
  // cut/copy happened in this run, else the single file-backed entry.
  function pasteEntries(): ClipboardEntry[] {
    if (clipboardItems !== null) return clipboardItems;
    return clipboard !== null ? [clipboard] : [];
  }

  // Per-open clipboard refresh (2B): the file clipboard is shared
  // across windows, but this window's state was read once at mount.
  // Re-read it when a context menu opens, so Paste reflects a
  // cut/copy made in another window since this one opened — the
  // desktop does the same on every menu open (DesktopIcons
  // snapshotRef invalidation). The in-memory multi list survives
  // only while its last entry still matches the file clipboard;
  // another window's copy (or a clear) replaces it with the single
  // file-backed entry, or nothing. Returns the entries a paste
  // would draw on right now.
  function refreshClipboard(): ClipboardEntry[] {
    const fresh = loadClipboard();
    const last =
      clipboardItems !== null && clipboardItems.length > 0
        ? clipboardItems[clipboardItems.length - 1]
        : clipboard;
    if (!sameClipboardEntry(fresh, last)) {
      setClipboard(fresh);
      setClipboardItems(null);
      return fresh !== null ? [fresh] : [];
    }
    return pasteEntries();
  }

  // Point the clipboard (state + shared file) at exactly `items`:
  // the file holds the last entry (single-entry protocol), an
  // empty list clears it. Used after a partial paste so a retry
  // draws on the remainder only.
  function setClipboardTo(items: ClipboardEntry[]): void {
    if (items.length === 0) {
      runCli("sevyn files clipboard clear");
      setClipboard(null);
      setClipboardItems(null);
      return;
    }
    const last = items[items.length - 1];
    runCli(
      "sevyn files clipboard set " +
        last.kind +
        " " +
        q(last.sourcePath) +
        " " +
        q(last.sourceName) +
        " " +
        last.sourceKind,
    );
    setClipboard(last);
    setClipboardItems(items);
  }

  function paste(): void {
    // Re-read the shared file clipboard first: a cut/copy (or
    // clear) in another window since this one opened must win
    // over this window's mount-time state — the context menu
    // already refreshed, but Ctrl+V and the action header drew
    // on the stale copy.
    const items = refreshClipboard();
    if (items.length === 0) {
      setStatus("Clipboard is empty.");
      return;
    }
    const kind = items[0].kind;
    if (kind === "cut" && items.every((entry) => isCutPasteNoop(entry, path))) {
      setStatus("Already here.");
      return;
    }
    // Collision names resolve against a live listing, not this
    // window's possibly stale one — a file that arrived since the
    // listing must suffix the paste, not be overwritten by it.
    const live = listDir(path);
    const existing = new Set(
      (live.error ? entries : live.entries).map((e) => e.name),
    );
    const targets = resolveMultiPasteTargets(items, path, existing);
    if (!targets) {
      const refused = items.find((entry) =>
        isPasteIntoSelfOrDescendant(entry.sourcePath, path),
      );
      setStatus("Cannot paste " + (refused ? refused.sourceName : "here") + " here.");
      return;
    }
    // Resolve every target BEFORE moving anything: a paste is
    // all-or-nothing on resolution, so a refused entry aborts the
    // whole paste instead of leaving half of it done.
    const verb = kind === "cut" ? "move" : "copy";
    const vols = volumes.map((v) => ({ mountPoint: v.mountPoint }));
    const cross = items.some((entry) => isCrossVolumeMove(entry.sourcePath, path, vols));
    let pasted = 0;
    for (const target of targets) {
      const { code, out } =
        verb === "move"
          ? filesMove(target.entry.sourcePath, target.targetPath)
          : runCli(
              "sevyn files copy " +
                q(target.entry.sourcePath) +
                " " +
                q(target.targetPath),
            );
      if (code !== 0) {
        setError(out.trim() || "could not paste " + target.entry.sourceName);
        // Partial paste: the clipboard keeps only what did not
        // land, so pressing Paste again finishes the job instead
        // of duplicating the items that already pasted. The
        // listing refreshes either way so the landed items show.
        setClipboardTo(remainingAfterPartial(items, pasted));
        if (pasted > 0) {
          setStatus(
            "Pasted " +
              pasted +
              " of " +
              targets.length +
              " items — Paste again for the rest",
          );
        }
        navigate(path);
        return;
      }
      pasted += 1;
    }
    if (kind === "cut") {
      runCli("sevyn files clipboard clear");
      setClipboard(null);
      setClipboardItems(null);
    }
    setStatus(
      "Pasted " +
        (targets.length === 1 ? targets[0].targetName : targets.length + " items") +
        (cross ? " (copied across devices)" : ""),
    );
    navigate(path);
  }

  // New Folder (toolbar, empty-space menu, Ctrl+N): create
  // "untitled folder" (suffixed on collision) in the open folder
  // and open Rename on it, Finder-style, so the name is typed
  // straight away. The mkdir verb is quoted like every other op,
  // so a parent path with spaces works.
  function newFolder(): void {
    if (inTrash) {
      setStatus("Cannot create a folder in the Trash.");
      return;
    }
    const live = listDir(path);
    const existing = new Set(
      (live.error ? entries : live.entries).map((e) => e.name),
    );
    const name = freeFolderName(existing);
    const target = joinPath(path, name);
    const { code, out } = runCli("sevyn files mkdir " + q(target));
    if (code !== 0) {
      setError(out.trim() || "could not create a folder here");
      return;
    }
    setStatus("Created " + name);
    navigate(path);
    setSelection({ selected: [name], anchor: null });
    setRenameName(name);
    setRenameDialog({ path: target, name });
  }

  // Delete (gap unit 39): outside the Trash this moves the
  // selection to /data/.Trash (recoverable); inside the Trash it
  // deletes permanently — the label says which (menu + header).
  function deleteSelected(): void {
    const picked = selectedEntries();
    if (picked.length === 0) {
      setStatus("Select an item to delete.");
      return;
    }
    let deleted = 0;
    for (const e of picked) {
      const target = joinPath(path, e.name);
      const { code, out } = inTrash
        ? runCli("sevyn files delete " + q(target))
        : filesTrash(target);
      if (code !== 0) {
        setError(out.trim() || "could not delete " + e.name);
        if (deleted > 0)
          setStatus("Deleted " + deleted + " of " + picked.length + " items");
        navigate(path);
        return;
      }
      deleted += 1;
    }
    setStatus(
      inTrash
        ? "Deleted " + (deleted === 1 ? picked[0].name : deleted + " items")
        : "Moved " + (deleted === 1 ? picked[0].name : deleted + " items") + " to Trash",
    );
    navigate(path);
  }

  // Restore the selection from the Trash to where it came from
  // (`sevyn files trash-restore` knows the origin).
  function restoreSelected(): void {
    const picked = selectedEntries();
    if (picked.length === 0) {
      setStatus("Select an item to restore.");
      return;
    }
    let restored = 0;
    for (const e of picked) {
      const { code, out } = filesRestore(e.name);
      if (code !== 0) {
        setError(out.trim() || "could not restore " + e.name);
        if (restored > 0) {
          setStatus("Restored " + restored + " of " + picked.length + " items");
        }
        navigate(path);
        return;
      }
      restored += 1;
    }
    setStatus("Restored " + (restored === 1 ? picked[0].name : restored + " items"));
    navigate(path);
  }

  function emptyTrash(): void {
    const { code, out } = runCli("sevyn files trash-empty");
    if (code !== 0) {
      setError(out.trim() || "could not empty the Trash");
      return;
    }
    setStatus("Trash emptied");
    navigate(path);
  }

  // Open the rename dialog for the single selected entry; a
  // multi-selection (or none) has nothing to rename.
  function startRename(): void {
    const picked = selectedEntries();
    if (picked.length !== 1) {
      setStatus("Select one item to rename.");
      return;
    }
    const e = picked[0];
    setRenameName(e.name);
    setRenameDialog({ path: joinPath(path, e.name), name: e.name });
  }

  // Confirm the rename dialog: `sevyn files rename <path> <new-name>`
  // (the verb from fix 2, part 2). A no-op (same name) or an empty
  // name just closes the dialog; the CLI refuses existing targets,
  // bad names, and protected paths, and the refusal lands on the
  // status line.
  function confirmRename(): void {
    if (!renameDialog) return;
    const newName = renameName.trim();
    if (newName === "" || newName === renameDialog.name) {
      setRenameDialog(null);
      return;
    }
    const { code, out } = filesRename(renameDialog.path, newName);
    setRenameDialog(null);
    if (code !== 0) {
      setError(out.trim() || "could not rename");
      return;
    }
    setStatus("Renamed " + renameDialog.name + " to " + newName);
    navigate(path);
  }

  // Extract Here (gap unit 41): `sevyn files extract <archive>`
  // unpacks into a new folder named after the archive, right here;
  // the CLI refuses unsafe archives (traversal, links) and cleans
  // up after itself, so a failure just lands on the error line.
  function extractArchive(e: Entry): void {
    const { code, out } = runCli("sevyn files extract " + q(joinPath(path, e.name)));
    if (code !== 0) {
      setError(out.trim() || "could not extract " + e.name);
      return;
    }
    const count = parseField(out, "entries");
    setStatus("Extracted " + e.name + (count ? " (" + count + " entries)" : ""));
    navigate(path);
  }

  function eject(mountPoint: string, label: string): void {
    const { code, out } = runCli("sevyn files eject " + q(mountPoint));
    if (code !== 0) {
      setError(out.trim() || "could not eject " + label);
      return;
    }
    // Browsing the ejected volume: land on Home with the Ejected
    // status, not on the unplug detector's "Device unplugged".
    if (path === mountPoint || path.startsWith(mountPoint + "/")) {
      navigate("/data");
    }
    refreshVolumes(path === mountPoint || path.startsWith(mountPoint + "/") ? "/data" : path);
    setStatus("Ejected " + label + " — safe to remove");
  }

  // Info-drawer text preview: read the first 40 lines of a text
  // file when the drawer is open on a single selection. Cached by
  // path in previewText, so re-renders do not re-read; a failed
  // read previews as empty rather than erroring the drawer.
  const previewEntry =
    infoOpen && selection.selected.length === 1 ? selectedEntries()[0] : undefined;
  const previewPath =
    previewEntry && previewEntry.type !== "d"
      ? joinPath(path, previewEntry.name)
      : null;
  const previewKind = previewEntry ? previewKindForName(previewEntry.name) : null;
  React.useEffect(() => {
    if (!previewPath || previewKind !== "text") return;
    if (previewText && previewText.path === previewPath) return;
    const { code, out } = runCli("sevyn files cat " + q(previewPath) + " 1 40");
    setPreviewText({ path: previewPath, text: code === 0 ? out.slice(0, 2000) : "" });
  });

  const hasClipboard = pasteEntries().length > 0;
  const clipboardLabel =
    clipboardItems !== null && clipboardItems.length > 1
      ? "Clipboard: " + clipboardItems[0].kind + " " + clipboardItems.length + " items"
      : clipboard
        ? "Clipboard: " + clipboard.kind + " " + clipboard.sourceName
        : "Clipboard empty";

  // The status bar (the redesign): item count + selection count
  // first, then the clipboard, then the transient status. While a
  // drag is active the drag line replaces the clipboard/status
  // tail, as before — the count stays, so the line always starts
  // with "N items".
  const itemCount = query === "" ? entries.length : shown.length;
  const countText = itemCount + (itemCount === 1 ? " item" : " items");
  const statusBarText = fileDrag.dragLabel
    ? countText +
      " — " +
      (fileDrag.hoverTarget
        ? "Drop to move " +
          (fileDrag.hoverTarget.kind === "volume" ? "to " : "into ") +
          fileDrag.hoverTarget.label
        : "Dragging " + fileDrag.dragLabel)
    : countText +
      (selection.selected.length > 0
        ? " · " +
          (selection.selected.length === 1
            ? "1 selected"
            : selection.selected.length + " selected")
        : "") +
      (hasClipboard ? " · " + clipboardLabel : "") +
      (status ? " — " + status : "");

  // The open menu's items (M6): the selection header's actions
  // (Paste disabled with an empty file clipboard), Paste alone on
  // empty space. Labels count the selection when it holds
  // more than one item. In the Trash the menu offers Restore /
  // Delete Permanently / Empty Trash (gap unit 39). Rename is offered for a single selection only
  // (a multi-selection has no one name to rename to). Genesis
  // reports the pick by id — no onSelect here
  // (the M4 wire model) — so dispatchFilesMenuPick maps the id
  // back to the action. `selected` is the post-click selection
  // (see contextMenuForEntry): the items are built at open time,
  // before the setSelection re-render lands.
  // The Install item: only when the selection is exactly one .sevyn
  // file (the menu's target). A directory named *.sevyn is not a
  // bundle, and multi-selections never offer Install.
  function installTargetFor(target: string | null, selected: string[]): Entry | null {
    if (target === null || selected.length !== 1 || selected[0] !== target) {
      return null;
    }
    return (
      shown.find((e) => e.name === target && e.type !== "d" && isSevynBundle(e.name)) ??
      null
    );
  }
  // The Extract Here item (gap unit 41): only when the selection is
  // exactly one archive file (the menu's target), never in the
  // Trash. A directory named *.zip is not an archive.
  function extractTargetFor(target: string | null, selected: string[]): Entry | null {
    if (target === null || selected.length !== 1 || selected[0] !== target) {
      return null;
    }
    if (inTrash) return null;
    return (
      shown.find((e) => e.name === target && e.type === "f" && isArchiveName(e.name)) ??
      null
    );
  }
  function menuItemsForTarget(
    target: string | null,
    install: Entry | null,
    extract: Entry | null,
    selected: string[],
    canPaste: boolean,
  ): SevynMenuItem[] {
    if (target === null) return [{ id: "paste", label: "Paste" }];
    const countSuffix = selected.length > 1 ? " (" + selected.length + " items)" : "";
    return [
      {
        id: "cut",
        label: "Cut" + countSuffix,
      },
      {
        id: "copy",
        label: "Copy" + countSuffix,
      },
      {
        id: "paste",
        label: "Paste",
        disabled: !canPaste,
      },
      ...(inTrash
        ? [
            {
              id: "restore",
              label: "Restore" + countSuffix,
            },
          ]
        : []),
      {
        id: "delete",
        label: (inTrash ? "Delete Permanently" : "Move to Trash") + countSuffix,
      },
      ...(inTrash
        ? [
            {
              id: "empty-trash",
              label: "Empty Trash",
            },
          ]
        : []),
      ...(selected.length === 1
        ? [
            {
              id: "rename",
              label: "Rename",
            },
          ]
        : []),
      ...(install
        ? [
            {
              id: "install",
              label: "Install",
            },
          ]
        : []),
      ...(extract
        ? [
            {
              id: "extract",
              label: "Extract Here",
            },
          ]
        : []),
    ];
  }

  // One action-header button (the redesign): Cut / Copy / Paste /
  // Delete live here, above the list, only while a selection
  // exists. The active fill is the hover fill — the header itself
  // is elevated, so the old elevated fill would vanish into it.
  function actionButton(label: string, onPress: () => void, active: boolean) {
    return (
      <Pressable
        onPress={onPress}
        style={{
          height: 28,
          paddingLeft: 12,
          paddingRight: 12,
          marginRight: 8,
          borderRadius: 6,
          backgroundColor: colors.hover,
          justifyContent: "center",
          alignItems: "center",
          ...(active ? {} : stateStyle(mode, "disabled")),
        }}
      >
        <Text
          style={{
            ...typeStyle("body"),
            color: active ? colors.textPrimary : colors.textMuted,
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  // One half of the view toggle: the active segment is raised
  // (white), the inactive one is flat; the vector icon follows.
  function viewToggleSegment(kind: FilesView) {
    const active = view === kind;
    const iconColor = active ? colors.textPrimary : colors.textMuted;
    return (
      <View
        style={{
          width: 30,
          height: 24,
          borderRadius: 4,
          backgroundColor: active ? colors.elevated : "#00000000",
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <VectorIcon
          name={kind === "list" ? "list" : "grid-outline"}
          size={16}
          color={iconColor}
        />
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
      {/* Toolbar (the redesign, 48px, elevated): breadcrumb pills,
          live search, list/grid toggle, info drawer toggle. The
          pills navigate — the last one is the current folder. */}
      <View
        style={{
          flexDirection: "row",
          height: TOOLBAR_HEIGHT,
          backgroundColor: colors.elevated,
          borderBottomWidth: 1,
          borderBottomColor: colors.borderHairline,
          alignItems: "center",
          paddingLeft: 12,
          paddingRight: 12,
        }}
      >
        <View
          style={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            marginRight: 8,
          }}
        >
          {(
            [
              ["chevron-back", goBack, backStack.length > 0],
              ["chevron-forward", goForward, forwardStack.length > 0],
            ] as [string, () => void, boolean][]
          ).map(([glyph, go, enabled]) => (
            <Pressable
              key={glyph}
              onPress={enabled ? go : undefined}
              style={{
                width: 28,
                height: BREADCRUMB_HEIGHT,
                justifyContent: "center",
                alignItems: "center",
                marginRight: 2,
                borderRadius: 6,
                backgroundColor: colors.hover,
                opacity: enabled ? 1 : 0.35,
              }}
            >
<VectorIcon name={glyph} size={16} color={colors.textPrimary} />
            </Pressable>
          ))}
          {crumbs.map((seg, i) => (
            <React.Fragment key={seg.path}>
              {i > 0 ? (
                <VectorIcon name="chevron-forward" size={13} color={colors.textMuted} />
              ) : null}
              <Pressable
                onPress={() => navigate(seg.path)}
                style={{
                  height: BREADCRUMB_HEIGHT,
                  justifyContent: "center",
                  paddingLeft: 10,
                  paddingRight: 10,
                  marginLeft: i > 0 ? 2 : 0,
                  marginRight: 2,
                  borderRadius: 6,
                  backgroundColor:
                    i === crumbs.length - 1 ? gridSelectionFill : colors.hover,
                }}
              >
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    fontWeight: i === crumbs.length - 1 ? "bold" : "normal",
                  }}
                  numberOfLines={1}
                >
                  {seg.label}
                </Text>
              </Pressable>
            </React.Fragment>
          ))}
        </View>
        {/* Live search (the redesign): filters the current listing
            by name as the user types; empty means no filter. */}
        <View
          style={{
            width: SEARCH_WIDTH,
            height: BREADCRUMB_HEIGHT,
            backgroundColor: colors.sunken,
            borderRadius: 6,
            paddingLeft: 10,
            paddingRight: 10,
            marginRight: 8,
            flexDirection: "row",
            alignItems: "center",
          }}
        >
          <VectorIcon name="search" size={14} color={colors.textSecondary} style={{ marginRight: 6 }} />
          <TextInput
            style={{ flex: 1, height: BREADCRUMB_HEIGHT, color: colors.textPrimary }}
            placeholder="Search"
            value={query}
            onChangeText={setQuery}
          />
        </View>
        {/* View toggle (macOS-look program): one 64×28 segmented
            control — List | Grid vector icons. One Pressable, so
            it is one Tab stop; Enter
            flips the view. The choice persists as the global
            filesView setting. */}
        <Pressable
          onPress={() => switchView(view === "grid" ? "list" : "grid")}
          style={{
            width: tokens.files.toggleWidth,
            height: tokens.files.toggleHeight,
            borderRadius: 6,
            backgroundColor: colors.hover,
            flexDirection: "row",
            alignItems: "center",
            padding: 2,
          }}
        >
          {viewToggleSegment("list")}
          {viewToggleSegment("grid")}
        </Pressable>
        {/* Sort (Files update): cycles name/size/date, both
            directions; the label always says the current order. */}
        <Pressable
          onPress={cycleSort}
          style={{
            height: 28,
            marginLeft: 8,
            paddingLeft: 10,
            paddingRight: 10,
            borderRadius: 6,
            backgroundColor: colors.hover,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
            {"Sort: " + filesSortLabel(sort)}
          </Text>
        </Pressable>
        {/* New Folder (Files update): creates and opens Rename. */}
        <Pressable
          onPress={newFolder}
          style={{
            height: 28,
            marginLeft: 8,
            paddingLeft: 10,
            paddingRight: 10,
            borderRadius: 6,
            backgroundColor: colors.hover,
            justifyContent: "center",
            alignItems: "center",
            ...(inTrash ? stateStyle(mode, "disabled") : {}),
          }}
        >
          <Text
            style={{
              ...typeStyle("body"),
              color: inTrash ? colors.textMuted : colors.textPrimary,
            }}
          >
            New Folder
          </Text>
        </Pressable>
        {/* Info drawer toggle (the redesign): a bordered info icon,
            accent-tinted while the drawer is open. */}
        <Pressable
          onPress={() => setInfoOpen(!infoOpen)}
          style={{
            width: 28,
            height: 28,
            marginLeft: 8,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: infoOpen ? accentFill(accent, mode) : colors.border,
            backgroundColor: infoOpen ? gridSelectionFill : colors.elevated,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <VectorIcon
            name="information-circle-outline"
            size={18}
            color={infoOpen ? resolveAccent(accent, mode).text : colors.textPrimary}
          />
        </Pressable>
      </View>
      <View style={{ flex: 1, flexDirection: "row" }}>
        <View
          style={{
            width: SIDEBAR_WIDTH,
            backgroundColor: colors.sunken,
            borderRightWidth: 1,
            borderRightColor: colors.borderHairline,
            paddingLeft: 12,
            paddingRight: 8,
            paddingTop: SIDEBAR_PAD_TOP,
          }}
        >
          {/* Favorites (the redesign): the standard folders that
              exist on disk. A favorite is a folder drop target too
              (targetAt walks this same layout). */}
          <View style={{ height: SECTION_HEADER_HEIGHT, justifyContent: "center" }}>
            <Text style={{ ...typeStyle("caption"), color: colors.textMuted }}>
              Favorites
            </Text>
          </View>
          {favorites.map((f) => {
            const tile = fileTileForEntry(f.label, "directory");
            const iconWidth = fileIconWidth(tile.kind, 24);
            return (
              <Pressable
                key={f.path}
                onPress={() => navigate(f.path)}
                style={{
                  height: FAVORITE_ROW_HEIGHT,
                  flexDirection: "row",
                  alignItems: "center",
                  backgroundColor:
                    fileDrag.hoverTarget !== null &&
                    fileDrag.hoverTarget.kind === "folder" &&
                    fileDrag.hoverTarget.dir === f.path
                      ? DRAG_HOVER_FILL
                      : path === f.path
                        ? gridSelectionFill
                        : colors.sunken,
                  borderRadius: 6,
                  paddingLeft: 4,
                }}
              >
                <View
                  style={{
                    width: iconWidth,
                    height: 24,
                    justifyContent: "center",
                    alignItems: "center",
                    marginRight: 8,
                  }}
                >
                  {/* The type glyph under the staged PNG — the
                      same Yaru folder the list rows draw. */}
                  <Text style={{ ...typeStyle("body"), color: tile.tileColor }}>
                    {glyphForIcon(tile.icon)}
                  </Text>
                  <Image
                    source={fileIconPath(tile.kind, accent, mode, tile.special)}
                    style={{
                      position: "absolute",
                      left: 0,
                      top: 0,
                      width: iconWidth,
                      height: 24,
                    }}
                  />
                </View>
                <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                  {f.label}
                </Text>
              </Pressable>
            );
          })}
          <View style={{ height: SECTION_GAP }} />
          <View style={{ height: SECTION_HEADER_HEIGHT, justifyContent: "center" }}>
            <Text style={{ ...typeStyle("caption"), color: colors.textMuted }}>
              Devices
            </Text>
          </View>
          {volumes.map((v) => {
            const tile = driveTile();
            return (
              <View key={v.mountPoint} style={{ marginTop: VOLUME_BLOCK_GAP }}>
                <Pressable
                  onPress={() => navigate(v.mountPoint)}
                  style={{
                    height: VOLUME_TILE_HEIGHT,
                    flexDirection: "row",
                    alignItems: "center",
                    backgroundColor:
                      fileDrag.hoverTarget !== null &&
                      fileDrag.hoverTarget.kind === "volume" &&
                      fileDrag.hoverTarget.dir === v.mountPoint
                        ? DRAG_HOVER_FILL
                        : path === v.mountPoint
                          ? gridSelectionFill
                          : colors.sunken,
                    borderRadius: 6,
                    paddingTop: 4,
                    paddingBottom: 4,
                    paddingLeft: 4,
                    paddingRight: 4,
                  }}
                >
                  <View
                    style={{
                      width: 24,
                      height: 24,
                      borderRadius: 6,
                      backgroundColor: tile.tileColor,
                      justifyContent: "center",
                      alignItems: "center",
                      marginRight: 8,
                    }}
                  >
                    {/* White glyph on the drive's brand tile —
                        a deliberate pictogram, not themed text. */}
                    <Text style={{ ...typeStyle("body"), color: "#ffffff" }}>
                      {glyphForIcon(tile.icon)}
                    </Text>
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                      {v.label}
                    </Text>
                    <Text
                      style={{ ...typeStyle("subhead"), color: colors.textSecondary }}
                    >
                      {formatVolumeCapacity(v.sizeBytes, v.availableBytes, formatBytes)}
                    </Text>
                  </View>
                </Pressable>
                {v.removable ? (
                  <Pressable
                    onPress={() => eject(v.mountPoint, v.label)}
                    style={{
                      height: EJECT_HEIGHT,
                      marginTop: EJECT_GAP,
                      marginLeft: 36,
                      justifyContent: "center",
                    }}
                  >
                    <Text
                      style={{
                        ...typeStyle("callout"),
                        color: resolveAccent(accent, mode).text,
                      }}
                    >
                      Eject
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })}
          {/* Network (the redesign): no network browsing exists
              yet, so the section states that honestly instead of
              offering a dead row. */}
          <View style={{ height: SECTION_GAP }} />
          <View style={{ height: SECTION_HEADER_HEIGHT, justifyContent: "center" }}>
            <Text style={{ ...typeStyle("caption"), color: colors.textMuted }}>
              Network
            </Text>
          </View>
          <Text
            style={{
              ...typeStyle("body"),
              color: colors.textMuted,
              paddingLeft: 4,
            }}
          >
            No network locations
          </Text>
        </View>
        {/* The list column: the selection-only action header above
            the scrolling listing (the redesign). */}
        <View style={{ flex: 1, flexDirection: "column" }}>
          {selection.selected.length > 0 ? (
            <View
              style={{
                height: ACTION_HEADER_HEIGHT,
                flexDirection: "row",
                alignItems: "center",
                backgroundColor: colors.elevated,
                borderBottomWidth: 1,
                borderBottomColor: colors.borderHairline,
                paddingLeft: 12,
                paddingRight: 12,
              }}
            >
              <Text
                style={{
                  ...typeStyle("headline"),
                  color: colors.textPrimary,
                  marginRight: 12,
                }}
              >
                {selection.selected.length === 1
                  ? selection.selected[0]
                  : selection.selected.length + " selected"}
              </Text>
              {actionButton("Cut", () => cutOrCopy("cut"), true)}
              {actionButton("Copy", () => cutOrCopy("copy"), true)}
              {actionButton("Paste", paste, hasClipboard)}
              {inTrash ? actionButton("Restore", restoreSelected, true) : null}
              {actionButton(
                inTrash ? "Delete Permanently" : "Move to Trash",
                deleteSelected,
                true,
              )}
              {inTrash ? actionButton("Empty Trash", emptyTrash, true) : null}
              {actionButton("Rename", startRename, selection.selected.length === 1)}
            </View>
          ) : null}
          {/* GF65 scroll fix: the listing scrolls when it outgrows
            the window. Toolbar + sidebar stay fixed; only entries
            scroll. The list surface carries the background color so
            the renderer's hit-test sees it (a ScrollView with
            onContextMenu is hit-testable through its background
            rect) — right-click on empty list space opens the Paste
            menu, and a left-click there clears the selection
            (gap unit 13: the ScrollView's onPress is hit-testable
            the same way). */}
          <ScrollView
            ref={listRef}
            onPress={marquee.begin}
            onContextMenu={(ev: ContextMenuEvent) => contextMenuForEmptySpace(ev)}
            style={{
              flex: 1,
              // The open folder is a drop target: while a drag
              // hovers its empty space, tint the list background
              // so the target is visible. Rows paint their own
              // hover fill, so the tint shows through the empty
              // space — which is the target here.
              backgroundColor:
                fileDrag.hoverTarget !== null &&
                fileDrag.hoverTarget.kind === "folder" &&
                fileDrag.hoverTarget.dir === path
                  ? DRAG_HOVER_FILL
                  : colors.appBody,
              paddingLeft: LIST_PAD_X,
              paddingRight: LIST_PAD_X,
              paddingTop: LIST_PAD_TOP,
            }}
          >
            {view === "list" ? (
              <React.Fragment>
                {path !== "/" ? (
                  <Pressable
                    onPress={() => navigate(parentOf(path))}
                    style={{
                      height: ROW_HEIGHT,
                      justifyContent: "center",
                      backgroundColor:
                        fileDrag.hoverTarget !== null &&
                        fileDrag.hoverTarget.dir === parentOf(path)
                          ? DRAG_HOVER_FILL
                          : colors.appBody,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center" }}>
                      <VectorIcon
                        name="arrow-up"
                        size={16}
                        color={colors.textPrimary}
                        style={{ marginRight: 4 }}
                      />
                      <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                        ..
                      </Text>
                    </View>
                  </Pressable>
                ) : null}
                {shown.map((e) => {
                  const tile = fileTileForEntry(
                    e.name,
                    e.type === "d" ? "directory" : "file",
                  );
                  const isSelected = selection.selected.includes(e.name);
                  // Yaru icon (24px): the staged PNG over the type glyph —
                  // a missing file draws nothing, so the glyph shows (the
                  // Dock's contract). Folders and files share the height.
                  const iconHeight = 24;
                  const iconWidth = fileIconWidth(tile.kind, iconHeight);
                  return (
                    <Pressable
                      key={e.name}
                      onPress={(ev: PressEvent) => {
                        // A drag start swallows the press — the click
                        // runs at release time through the hook's onClick
                        // instead, so dragging never selects-again-to-open.
                        if (!fileDrag.beginDrag(ev, e.name)) pressEntry(e, ev);
                      }}
                      onContextMenu={(ev: ContextMenuEvent) => contextMenuForEntry(e, ev)}
                      style={{
                        height: ROW_HEIGHT,
                        justifyContent: "center",
                        backgroundColor:
                          fileDrag.hoverTarget !== null &&
                          fileDrag.hoverTarget.kind === "folder" &&
                          fileDrag.hoverTarget.dir === joinPath(path, e.name)
                            ? DRAG_HOVER_FILL
                            : isSelected
                              ? gridSelectionFill
                              : colors.appBody,
                        borderRadius: 6,
                        paddingLeft: 4,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center" }}>
                        <View
                          style={{
                            width: iconWidth,
                            height: iconHeight,
                            justifyContent: "center",
                            alignItems: "center",
                            marginRight: 8,
                          }}
                        >
                          {/* The type glyph under the staged PNG —
                          a brand-colour pictogram, not themed text. */}
                          <Text style={{ ...typeStyle("body"), color: tile.tileColor }}>
                            {glyphForIcon(tile.icon)}
                          </Text>
                          <Image
                            source={fileIconPath(tile.kind, accent, mode, tile.special)}
                            style={{
                              position: "absolute",
                              left: 0,
                              top: 0,
                              width: iconWidth,
                              height: iconHeight,
                            }}
                          />
                        </View>
                        <Text
                          style={{
                            ...typeStyle("body"),
                            flex: 1,
                            color:
                              e.type === "d" ? colors.textPrimary : colors.textSecondary,
                          }}
                          numberOfLines={1}
                        >
                          {e.name}
                        </Text>
                        <Text
                          style={{
                            ...typeStyle("callout"),
                            width: 84,
                            textAlign: "right",
                            color: colors.textMuted,
                          }}
                          numberOfLines={1}
                        >
                          {e.type === "d" || e.size === undefined
                            ? ""
                            : formatBytes(e.size)}
                        </Text>
                        <Text
                          style={{
                            ...typeStyle("callout"),
                            width: 132,
                            textAlign: "right",
                            color: colors.textMuted,
                          }}
                          numberOfLines={1}
                        >
                          {formatModified(e.mtime)}
                        </Text>
                      </View>
                    </Pressable>
                  );
                })}
              </React.Fragment>
            ) : (
              // Grid (icon) view: the cells are absolutely positioned
              // in a wrapper whose explicit height carries the content
              // height (rows × 120 − 12), so the list scrolls exactly
              // like the list view. A cell's wrapper-local left/top is
              // its filesGridCellRect minus the content pads — the
              // rects themselves stay in ScrollView coords, the frame
              // the marquee and drag hit-tests use.
              <View
                style={{
                  height: filesGridWrapperHeight(filesGridRows(gridSlots, gridColumns)),
                }}
              >
                {path !== "/" ? (
                  <Pressable
                    onPress={() => navigate(parentOf(path))}
                    style={{
                      position: "absolute",
                      left: filesGridCellRect(0, gridColumns).x - GRID_PAD_X,
                      top: filesGridCellRect(0, gridColumns).y - GRID_PAD_TOP,
                      width: tokens.files.gridCellWidth,
                      height: tokens.files.gridCellHeight,
                      borderRadius: 8,
                      backgroundColor:
                        fileDrag.hoverTarget !== null &&
                        fileDrag.hoverTarget.dir === parentOf(path)
                          ? DRAG_HOVER_FILL
                          : "#00000000",
                      alignItems: "center",
                      paddingTop: 8,
                    }}
                  >
                    <View
                      style={{
                        width: GRID_ICON_HEIGHT,
                        height: GRID_ICON_HEIGHT,
                        borderRadius: tokens.files.gridIconRadius,
                        backgroundColor: colors.hover,
                        justifyContent: "center",
                        alignItems: "center",
                      }}
                    >
<VectorIcon name="arrow-up" size={32} color={colors.textPrimary} />
                    </View>
                    <Text
                      style={{
                        ...typeStyle("body"),
                        color: colors.textPrimary,
                        textAlign: "center",
                        marginTop: 6,
                      }}
                      numberOfLines={2}
                    >
                      ..
                    </Text>
                  </Pressable>
                ) : null}
                {shown.map((e, j) => {
                  const tile = fileTileForEntry(
                    e.name,
                    e.type === "d" ? "directory" : "file",
                  );
                  const isSelected = selection.selected.includes(e.name);
                  // Yaru icon (64px): the staged PNG over the type
                  // glyph — a missing file draws nothing, so the glyph
                  // shows (the Dock's contract). Folders are wider
                  // than files at the same height.
                  const iconWidth = fileIconWidth(tile.kind, GRID_ICON_HEIGHT);
                  const rect = filesGridCellRect((path !== "/" ? 1 : 0) + j, gridColumns);
                  return (
                    <Pressable
                      key={e.name}
                      onPress={(ev: PressEvent) => {
                        // A drag start swallows the press — the click
                        // runs at release time through the hook's
                        // onClick instead, so dragging never
                        // selects-again-to-open.
                        if (!fileDrag.beginDrag(ev, e.name)) pressEntry(e, ev);
                      }}
                      onContextMenu={(ev: ContextMenuEvent) => contextMenuForEntry(e, ev)}
                      style={{
                        position: "absolute",
                        left: rect.x - GRID_PAD_X,
                        top: rect.y - GRID_PAD_TOP,
                        width: tokens.files.gridCellWidth,
                        height: tokens.files.gridCellHeight,
                        borderRadius: 8,
                        backgroundColor:
                          fileDrag.hoverTarget !== null &&
                          fileDrag.hoverTarget.kind === "folder" &&
                          fileDrag.hoverTarget.dir === joinPath(path, e.name)
                            ? DRAG_HOVER_FILL
                            : isSelected
                              ? gridSelectionFill
                              : "#00000000",
                        alignItems: "center",
                        paddingTop: 8,
                      }}
                    >
                      <View
                        style={{
                          width: iconWidth,
                          height: GRID_ICON_HEIGHT,
                          justifyContent: "center",
                          alignItems: "center",
                        }}
                      >
                        {/* The type glyph under the staged PNG —
                        a brand-colour pictogram, not themed text. */}
                        <Text style={{ fontSize: 28, color: tile.tileColor }}>
                          {glyphForIcon(tile.icon)}
                        </Text>
                        <Image
                          source={fileIconPath(tile.kind, accent, mode, tile.special)}
                          style={{
                            position: "absolute",
                            left: 0,
                            top: 0,
                            width: iconWidth,
                            height: GRID_ICON_HEIGHT,
                          }}
                        />
                      </View>
                      <Text
                        style={{
                          ...typeStyle("body"),
                          color:
                            e.type === "d" ? colors.textPrimary : colors.textSecondary,
                          textAlign: "center",
                          marginTop: 6,
                        }}
                        numberOfLines={2}
                      >
                        {e.name}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            )}
            {/* Empty state (the redesign): a centered illustrated
                state, not the bare "Empty directory." string. A
                search with no match says so instead. */}
            {shown.length === 0 && !error ? (
              <View style={{ alignItems: "center", marginTop: 96 }}>
                <View
                  style={{
                    width: fileIconWidth("folder", 64),
                    height: 64,
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <Text style={{ fontSize: 28, color: "#F5A623" }}>
                    {glyphForIcon("folder")}
                  </Text>
                  <Image
                    source={fileIconPath("folder", accent, mode, null)}
                    style={{
                      position: "absolute",
                      left: 0,
                      top: 0,
                      width: fileIconWidth("folder", 64),
                      height: 64,
                    }}
                  />
                </View>
                <Text
                  style={{
                    ...typeStyle("headline"),
                    color: colors.textPrimary,
                    marginTop: 12,
                  }}
                >
                  {query !== "" ? "No results" : "This folder is empty"}
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textSecondary,
                    marginTop: 4,
                  }}
                >
                  {query !== ""
                    ? "Nothing matches \u201c" + query + "\u201d."
                    : "Drag files here or use Paste"}
                </Text>
              </View>
            ) : null}
            {error ? (
              <Text
                style={{
                  ...typeStyle("body"),
                  color: tokens.color.danger[mode],
                  marginTop: 8,
                }}
              >
                {error}
              </Text>
            ) : null}
            {/* The rubber band (gap unit 14): the drag rect in content
                coords — the ScrollView clips it to the list viewport
                and scrolls it with the list. Last child so it draws
                above the rows. */}
            {marquee.dragRect ? (
              <View
                style={{
                  position: "absolute",
                  left:
                    marquee.dragRect.x - SIDEBAR_WIDTH + (listRef.current?.scrollX ?? 0),
                  top: marquee.dragRect.y - listTop + (listRef.current?.scrollY ?? 0),
                  width: marquee.dragRect.width,
                  height: marquee.dragRect.height,
                  backgroundColor: MARQUEE_FILL,
                }}
              />
            ) : null}
          </ScrollView>
        </View>
        {/* Info drawer (the redesign): details of the selection, or
            of the current folder when nothing is selected. */}
        {infoOpen ? (
          <View
            style={{
              width: INFO_DRAWER_WIDTH,
              backgroundColor: colors.sunken,
              borderLeftWidth: 1,
              borderLeftColor: colors.borderHairline,
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 12,
            }}
          >
            <Text style={{ ...typeStyle("headline"), color: colors.textPrimary }}>
              Info
            </Text>
            {selection.selected.length === 1 ? (
              <React.Fragment>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 12,
                  }}
                  numberOfLines={2}
                >
                  {selection.selected[0]}
                </Text>
                <Text
                  style={{
                    ...typeStyle("callout"),
                    color: colors.textSecondary,
                    marginTop: 4,
                  }}
                >
                  {selectedEntries()[0]?.type === "d" ? "Folder" : "File"}
                </Text>
                <Text
                  style={{
                    ...typeStyle("callout"),
                    color: colors.textSecondary,
                    marginTop: 4,
                  }}
                  numberOfLines={2}
                >
                  {joinPath(path, selection.selected[0])}
                </Text>
                {selectedEntries()[0]?.type !== "d" &&
                selectedEntries()[0]?.size !== undefined ? (
                  <Text
                    style={{
                      ...typeStyle("callout"),
                      color: colors.textSecondary,
                      marginTop: 4,
                    }}
                  >
                    {"Size: " + formatBytes(selectedEntries()[0]?.size ?? 0)}
                  </Text>
                ) : null}
                {formatModified(selectedEntries()[0]?.mtime) !== "" ? (
                  <Text
                    style={{
                      ...typeStyle("callout"),
                      color: colors.textSecondary,
                      marginTop: 4,
                    }}
                  >
                    {"Modified: " + formatModified(selectedEntries()[0]?.mtime)}
                  </Text>
                ) : null}
                {previewKind === "image" && previewPath ? (
                  <Image
                    source={previewPath}
                    resizeMode="cover"
                    style={{
                      width: INFO_DRAWER_WIDTH - 24,
                      height: 140,
                      borderRadius: 8,
                      marginTop: 12,
                    }}
                  />
                ) : null}
                {previewKind === "text" &&
                previewText &&
                previewText.path === previewPath &&
                previewText.text !== "" ? (
                  <Text
                    style={{
                      ...typeStyle("callout"),
                      color: colors.textSecondary,
                      marginTop: 12,
                    }}
                    numberOfLines={12}
                  >
                    {previewText.text}
                  </Text>
                ) : null}
              </React.Fragment>
            ) : selection.selected.length > 1 ? (
              <React.Fragment>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 12,
                  }}
                >
                  {selection.selected.length + " items selected"}
                </Text>
                <Text
                  style={{
                    ...typeStyle("callout"),
                    color: colors.textSecondary,
                    marginTop: 4,
                  }}
                >
                  {"Total size: " +
                    formatBytes(
                      selectedEntries().reduce(
                        (sum, e) => sum + (e.type === "d" ? 0 : (e.size ?? 0)),
                        0,
                      ),
                    )}
                </Text>
              </React.Fragment>
            ) : (
              <React.Fragment>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    marginTop: 12,
                  }}
                  numberOfLines={2}
                >
                  {path}
                </Text>
                <Text
                  style={{
                    ...typeStyle("callout"),
                    color: colors.textSecondary,
                    marginTop: 4,
                  }}
                >
                  {entries.length + (entries.length === 1 ? " item" : " items")}
                </Text>
                <Text
                  style={{
                    ...typeStyle("callout"),
                    color: colors.textSecondary,
                    marginTop: 4,
                  }}
                >
                  Select a file or folder to see details.
                </Text>
              </React.Fragment>
            )}
          </View>
        ) : null}
      </View>
      <View
        style={{
          height: STATUS_HEIGHT,
          backgroundColor: colors.elevated,
          borderTopWidth: 1,
          borderTopColor: colors.borderHairline,
          justifyContent: "center",
          paddingLeft: 12,
          paddingRight: 12,
        }}
      >
        <Text style={{ ...typeStyle("callout"), color: colors.textSecondary }}>
          {statusBarText}
        </Text>
      </View>
      {/* The drag chip (gap unit 15): follows the pointer while a
          local drag is active, at the root level so it draws above
          the list and the sidebar. After the handoff to the
          compositor there is no chip — the target's hover highlight
          is the feedback. */}
      {fileDrag.dragChip ? (
        <View
          style={{
            position: "absolute",
            left: fileDrag.dragChip.x + 12,
            top: fileDrag.dragChip.y + 12,
            backgroundColor: colors.textPrimary,
            borderRadius: 6,
            paddingLeft: 8,
            paddingRight: 8,
            paddingTop: 4,
            paddingBottom: 4,
          }}
        >
          <Text style={{ ...typeStyle("callout"), color: colors.appBody }}>
            {fileDrag.dragChip.label}
          </Text>
        </View>
      ) : null}
      {/* The context menu is Genesis-drawn (M6) — no shell popup
          is rendered here. Right-click opens it through
          Sevyn.openMenu (contextMenuForEntry /
          contextMenuForEmptySpace above); the pick dispatches
          through the pending ref. */}
      {/* .sevyn install confirm (Option B): only while a verified
          bundle awaits Install/Cancel. Alert tokens (manifest):
          360 wide, radius 12, Cancel leading / Install trailing.
          The buttons exist only while it is open, so they never
          shift the focus order. */}
      {installDialog ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            backgroundColor: "#00000066",
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <View
            style={{
              width: tokens.dialog.alertWidth,
              borderRadius: tokens.dialog.alertRadius,
              backgroundColor: colors.elevated,
              padding: tokens.dialog.alertPadding,
            }}
          >
            <Text style={{ ...typeStyle("dialogTitle"), color: colors.textPrimary }}>
              Install {installDialog.info.name}?
            </Text>
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
            >
              Version {installDialog.info.version}
            </Text>
            {installDialog.info.system ? (
              <Text
                style={{
                  ...typeStyle("body"),
                  color: colors.textSecondary,
                  marginTop: 4,
                }}
              >
                This is a system app.
              </Text>
            ) : null}
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
            >
              {installDialog.info.permissions.length === 0
                ? "No permissions requested."
                : "This app requests:"}
            </Text>
            {installDialog.info.permissions.map((p) => (
              <Text
                key={p}
                style={{
                  ...typeStyle("body"),
                  color: colors.textSecondary,
                  marginTop: 4,
                }}
              >
                - {p}
              </Text>
            ))}
            {installDialog.info.signature === "self-signed" ? (
              <Text
                style={{
                  ...typeStyle("body"),
                  color: colors.textSecondary,
                  marginTop: 8,
                }}
              >
                This app is self-signed — it was not signed with a trusted SevynOS key.
              </Text>
            ) : null}
            <View style={{ flexDirection: "row", marginTop: 12 }}>
              <Pressable
                onPress={() => setInstallDialog(null)}
                style={{
                  width: tokens.dialog.buttonMinWidth,
                  height: tokens.dialog.buttonHeight,
                  borderRadius: tokens.dialog.buttonRadius,
                  backgroundColor: colors.hover,
                  justifyContent: "center",
                  alignItems: "center",
                  marginRight: tokens.dialog.buttonGap,
                }}
              >
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    textAlign: "center",
                  }}
                >
                  Cancel
                </Text>
              </Pressable>
              <Pressable
                onPress={confirmBundleInstall}
                style={{
                  width: tokens.dialog.buttonMinWidth,
                  height: tokens.dialog.buttonHeight,
                  borderRadius: tokens.dialog.buttonRadius,
                  backgroundColor: accentFill(accent, mode),
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text
                  style={{
                    ...typeStyle("body"),
                    fontWeight: "bold",
                    color: resolveAccent(accent, mode).onFill,
                    textAlign: "center",
                  }}
                >
                  Install
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}
      {renameDialog ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            backgroundColor: "#00000066",
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <View
            style={{
              width: tokens.dialog.alertWidth,
              borderRadius: tokens.dialog.alertRadius,
              backgroundColor: colors.elevated,
              padding: tokens.dialog.alertPadding,
            }}
          >
            <Text style={{ ...typeStyle("dialogTitle"), color: colors.textPrimary }}>
              Rename {renameDialog.name}
            </Text>
            <TextInput
              style={{
                height: BREADCRUMB_HEIGHT,
                backgroundColor: colors.sunken,
                borderRadius: 6,
                paddingLeft: 10,
                paddingRight: 10,
                marginTop: 12,
                color: colors.textPrimary,
              }}
              autoFocus
              value={renameName}
              onChangeText={setRenameName}
            />
            <View style={{ flexDirection: "row", marginTop: 12 }}>
              <Pressable
                onPress={() => setRenameDialog(null)}
                style={{
                  width: tokens.dialog.buttonMinWidth,
                  height: tokens.dialog.buttonHeight,
                  borderRadius: tokens.dialog.buttonRadius,
                  backgroundColor: colors.hover,
                  justifyContent: "center",
                  alignItems: "center",
                  marginRight: tokens.dialog.buttonGap,
                }}
              >
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textPrimary,
                    textAlign: "center",
                  }}
                >
                  Cancel
                </Text>
              </Pressable>
              <Pressable
                onPress={confirmRename}
                style={{
                  width: tokens.dialog.buttonMinWidth,
                  height: tokens.dialog.buttonHeight,
                  borderRadius: tokens.dialog.buttonRadius,
                  backgroundColor: accentFill(accent, mode),
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text
                  style={{
                    ...typeStyle("body"),
                    fontWeight: "bold",
                    color: resolveAccent(accent, mode).onFill,
                    textAlign: "center",
                  }}
                >
                  Rename
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}
