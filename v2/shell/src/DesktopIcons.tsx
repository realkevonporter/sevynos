// SevynOS v2 — desktop icons (port of #123).
//
// Lists /data/Desktop through the existing `sevyn files list` verb
// and shows one Yaru file/folder icon per entry (the staged PNG
// from v2/shell/icons/file-icons/, coloured by the user's accent).
// The first-letter monogram stays rendered underneath as a fallback
// for a missing file, the Dock's convention.
//
// Behaviour:
//   - folder tap launches Files (it opens at /data root — a
//     deep-link channel that opens a folder directly is a
//     follow-up, not this port); a file tap opens its parent in
//     Files, which is /data for anything on the desktop.
//   - drag a rectangle over empty desktop space to multi-select
//     the icons it touches (gap unit 14, audit #23): the surface's
//     onPress starts the marquee, a press released without dragging
//     does nothing, and selected icons get a white 16% tint. Shift
//     adds, Ctrl/Cmd toggles, plain replaces — the Files selection
//     model (v2/rn/renderer/selection.ts), shared. The icon menu
//     (Cut / Copy / Delete, clipboard fix 3) acts on the selection;
//     the marquee stays the primitive the later desktop units
//     consume.
//   - right-click on empty desktop space opens a context menu
//     (M6: a Genesis-drawn menu via Sevyn.openMenu) with
//     "Paste" / "New folder" / "New text file" — the create
//     actions used to be always-visible buttons at the top of the
//     desktop (left 24/164, top 22) and moved into the menu here,
//     per Kevon's direction (2026-11-26): create actions belong
//     in the right-click popup, not on the surface. Both create
//     through the existing `sevyn files mkdir` / `sevyn files
//     write` verbs, with a numbered suffix when the name is
//     taken. Paste is disabled with an empty file clipboard; it
//     pastes whatever the file clipboard holds — a Cut/Copy
//     staged in Files shows up here, because the clipboard is
//     re-read on every render (see below).
//   - right-click on a desktop icon opens its own menu (clipboard
//     fix 3): Cut / Copy / Paste / Rename / Delete on the
//     right-clicked icon's selection — the icon is selected first
//     when it isn't already (the Files rule). Cut/Copy stage
//     through the same `sevyn files clipboard set` verb Files
//     uses; Rename opens a dialog and runs `sevyn files rename`;
//     Delete runs `sevyn files delete` with no Trash, as in
//     Files. A right-click never fires the icon's tap.
//   - the listing AND the file clipboard are cached across
//     renders and re-read on explicit change (readDesktop /
//     refreshDesktop below — mutations here, a context menu
//     opening, and app LAUNCHED / STOPPED events, the shell's
//     re-render trigger), so a change made from Files shows up
//     the next time the shell re-renders — there is no 1s live
//     re-list in this port. (The clipboard re-read is what makes
//     a Cut/Copy staged in Files pasteable from the desktop.)
//     Re-reading them on EVERY render used to cost 3 synchronous
//     CLI spawns per render — a drag/marquee commit re-renders
//     per motion, so every motion paid 3 spawns on top of the
//     present: the drag-lag amplifier. The cache keeps the
//     freshness contract and drops the per-motion cost to zero.
//   - the folder itself is ensured here, on mount: nothing seeds
//     /data/Desktop (the image builds only /slots + seed content;
//     the installer builds the data partition itself), so without
//     this the desktop shows nothing and New folder / New text file
//     fail silently (GF65, 2026-11-30: `sevyn files list
//     /data/Desktop` → "No such file or directory"). The ensure runs
//     once per shell start, before the listing and the creates —
//     the folder is empty when created, so there is nothing to
//     show until a create or a drop lands in it.
//   - the desktop is a drop target (gap unit 15, audit #18): a file
//     drag from Files (or another app) hovering the desktop lights
//     the whole surface with the violet hover tint, and a drop moves
//     the files into /data/Desktop — one `sevyn files move` per
//     file, logged as `DESKTOP drop moved <name> to /data/Desktop`.
//     A file already on the desktop is a no-op; the Desktop folder
//     itself dropped here is refused. The shell re-lists on every
//     render, so the drop handler returns false on motion events
//     that change nothing — a re-render per motion would re-list
//     the desktop (a CLI call) dozens of times a second.
//   - the desktop is a drag source too (PR 4, root cause 1A): an
//     icon press arms the file drag (useFileDrag, the Files hook),
//     so a desktop icon drags across windows — over the Files
//     window the pointer leaves the shell surface, the drag hands
//     off to the compositor, and Genesis draws the drag icon the
//     host paints (PR 7) at the pointer. A drag released back on
//     the desktop reorders the icons instead of moving (the old
//     gap-unit-17 reorder, re-expressed through the file drag's
//     local path: the chip position is the live cell, the release
//     cell is the commit). A multi-selection drags every selected
//     entry; a multi-drag released on the desktop moves nothing
//     (reorder stays single-icon). The file-drag hook owns the
//     incoming side as well (the old subscribeDragDrop effect is
//     gone — one listener, no double move).
//
// NOT in this port: trash (delete is immediate, as in Files —
// no Trash exists anywhere yet).

import * as React from "react";
import { View, Text, Pressable, Image, TextInput } from "./host";
import { openContextMenu } from "./context-menu";
import { tokens } from "../../rn/renderer/tokens";
import type { ContextMenuEvent, PressEvent } from "../../rn/renderer/sevyn-renderer";
import { desktopTargetIndex, moveItem } from "../../rn/renderer/icon-drag";
import { applyOrder, DESKTOP_ORDER_PATH, readOrder, writeOrder } from "./order-store";
import {
  fileIconPath,
  fileIconWidth,
  specialFolderFor,
  type FileIconAccent,
  type SpecialFolder,
} from "./icons";
import {
  subscribeApps,
  getAppsSnapshot,
  subscribeSurfaceSize,
  getSurfaceSizeSnapshot,
} from "../../rn/renderer/sevyn-renderer";
import { EMPTY_SELECTION, type SelectionState } from "../../rn/renderer/selection";
import {
  DRAG_HOVER_FILL,
  useFileDrag,
  type FileDragEntry,
  type FileDragTarget,
} from "../../rn/renderer/drag";
import {
  baseName,
  isCutPasteNoop,
  isPasteIntoSelfOrDescendant,
  parseClipboardOutput,
  resolveMultiPasteTargets,
  type ClipboardEntry,
} from "../../rn/renderer/file-ops";
import {
  indicesInRect,
  MARQUEE_FILL,
  useMarqueeSelection,
  type MarqueeRect,
} from "../../rn/renderer/marquee";
import {
  installBundle,
  isSevynBundle,
  verifyBundle,
  type VerifyInfo,
} from "../../rn/renderer/app-install";

export const DESKTOP_DIR = "/data/Desktop";

// The desktop as a drop target: the whole surface drops into
// /data/Desktop. One shared object — the hook compares targets by
// value, and a stable reference keeps a motion over the desktop
// from re-rendering.
const DESKTOP_TARGET: FileDragTarget = {
  dir: DESKTOP_DIR,
  label: "Desktop",
  kind: "folder",
};

const ITEM_WIDTH = 104;
const ITEM_HEIGHT = 92;
const HORIZONTAL_GAP = 18;
const VERTICAL_GAP = 16;
// Icons start 22px from the top — the old always-visible action
// buttons used to sit here (top 22, 34 tall); they moved into the
// right-click menu (gap unit 11), so the grid takes their place.
const ICON_TOP = 22;
const ICON_LEFT = 24;
// The desktop starts below the shell's top bar (see Shell.tsx):
// pointer coords are window coords, so the marquee math subtracts
// this to reach desktop coords. It follows the bar's token
// (polish surface (c) shrank the bar 48 → 32).
const DESKTOP_TOP = tokens.topbar.height;

export type DesktopTileKind =
  "folder" | "image" | "video" | "audio" | "code" | "document" | "archive" | "file";

export interface DesktopTile {
  /** The type's brand color — the monogram fallback under the icon. */
  readonly tileColor: string;
  readonly kind: DesktopTileKind;
  /** Standard-folder emblem, for directories named like one. */
  readonly special: SpecialFolder | null;
}

const TILE_COLORS: Readonly<Record<DesktopTileKind, string>> = {
  folder: "#F5A623",
  image: "#E0448C",
  video: "#8B5CF6",
  audio: "#10B981",
  code: "#0EA5C9",
  document: "#3B82F6",
  archive: "#E8930C",
  file: "#64748B",
};

function tileKindFor(name: string, kind: "file" | "directory"): DesktopTileKind {
  if (kind === "directory") return "folder";
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (["png", "jpg", "jpeg", "svg", "bmp", "webp", "gif"].includes(ext)) return "image";
  if (["mp3", "wav", "flac", "ogg"].includes(ext)) return "audio";
  if (["mp4", "mkv", "webm", "mov"].includes(ext)) return "video";
  if (["ts", "tsx", "js", "jsx", "json", "py", "rs", "cpp", "c", "h", "sh"].includes(ext))
    return "code";
  if (["zip", "tar", "gz", "tgz", "sevyn"].includes(ext)) return "archive";
  if (["txt", "md", "log", "pdf", "doc", "docx"].includes(ext)) return "document";
  return "file";
}

/** Yaru icon (kind + emblem) for a desktop entry; the tile color
    survives as the monogram fallback under the staged PNG. */
export function desktopTileForEntry(
  name: string,
  kind: "file" | "directory",
): DesktopTile {
  const tileKind = tileKindFor(name, kind);
  return {
    tileColor: TILE_COLORS[tileKind],
    kind: tileKind,
    special: kind === "directory" ? specialFolderFor(name) : null,
  };
}

/** Yaru file/folder icon (M=48): the staged PNG over the first-letter
    monogram — a missing file draws nothing, so the monogram shows
    (the Dock's contract). Folders and files share the height. */
function DesktopFileIcon(props: {
  entry: DesktopEntry;
  accent: FileIconAccent;
}): React.ReactElement {
  const tile = desktopTileForEntry(props.entry.name, props.entry.kind);
  const height = 48;
  const width = fileIconWidth(tile.kind, height);
  return (
    <View
      style={{
        width,
        height,
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <Text
        style={{
          fontSize: 24,
          fontWeight: "bold",
          color: "#ffffff",
          textAlign: "center",
        }}
      >
        {props.entry.name.slice(0, 1).toUpperCase()}
      </Text>
      <Image
        source={fileIconPath(tile.kind, props.accent, "dark", tile.special)}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width,
          height,
        }}
      />
    </View>
  );
}

export interface DesktopEntry {
  readonly name: string;
  readonly kind: "file" | "directory";
}

/** Columns in the icon grid for a surface of width surfaceWidth. */
export function desktopColumns(surfaceWidth: number): number {
  return Math.max(1, Math.floor((surfaceWidth - 48) / (ITEM_WIDTH + HORIZONTAL_GAP)));
}

/**
 * The desktop entries a marquee rect touches. `rect` is in window
 * (pointer) coords; the desktop starts DESKTOP_TOP below the window
 * top, so the rect is translated into desktop coords first. The
 * grid math is the render's math (same constants), so the band and
 * the icons cannot drift apart. (When the manifest's resizable
 * icon grid lands — S/M/L sizes, decided 2026-11-28 — this follows
 * the same size setting the render uses.)
 */
function indicesInDesktopRect(
  rect: MarqueeRect,
  entries: DesktopEntry[],
  columns: number,
): number[] {
  const desktopRect: MarqueeRect = {
    x: rect.x,
    y: rect.y - DESKTOP_TOP,
    width: rect.width,
    height: rect.height,
  };
  const icons: MarqueeRect[] = entries.map((_, index) => {
    const row = Math.floor(index / columns);
    const column = index % columns;
    return {
      x: ICON_LEFT + column * (ITEM_WIDTH + HORIZONTAL_GAP),
      y: ICON_TOP + row * (ITEM_HEIGHT + VERTICAL_GAP),
      width: ITEM_WIDTH,
      height: ITEM_HEIGHT,
    };
  });
  return indicesInRect(icons, desktopRect);
}

// Parse one `sevyn files list` line ("d name" / "f name"); null for
// anything else (symlinks and unknowns are not shown as icons).
function parseListLine(line: string): DesktopEntry | null {
  if (line.length < 3 || line[1] !== " ") return null;
  const name = line.slice(2);
  if (!name) return null;
  if (line[0] === "d") return { name, kind: "directory" };
  if (line[0] === "f") return { name, kind: "file" };
  return null;
}

/** List the desktop directory (empty when it is missing or unreadable). */
export function listDesktopEntries(): DesktopEntry[] {
  const raw = Sevyn.exec("sevyn files list " + DESKTOP_DIR);
  const nl = raw.indexOf("\n");
  if (nl < 0) return [];
  const code = parseInt(raw.slice(0, nl), 10);
  if (code !== 0) return [];
  const entries: DesktopEntry[] = [];
  for (const line of raw.slice(nl + 1).split("\n")) {
    const entry = parseListLine(line);
    if (entry) entries.push(entry);
  }
  return entries;
}

// Double-quote one CLI argument (the host's tokenizer strips the
// quotes and unescapes \" / \\, so names with spaces pass through
// intact — same helper as the Settings app).
function q(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

// Sevyn.exec returns "<exit-code>\n<output>" (or an "ERR ..." string
// with no newline when the call is refused) — the runCli shape from
// the apps' cli.ts, local here because the shell cannot import from
// v2/apps/src.
function shellExec(cmdline: string): { code: number; out: string } {
  const raw = Sevyn.exec(cmdline);
  const nl = raw.indexOf("\n");
  if (nl < 0) return { code: -1, out: raw };
  const code = parseInt(raw.slice(0, nl), 10);
  return { code: Number.isNaN(code) ? -1 : code, out: raw.slice(nl + 1) };
}

// Read the file clipboard (`sevyn files clipboard`): the single
// file-backed entry, or null when empty / unreadable — Files'
// loadClipboard, local here because the shell cannot import from
// v2/apps/src. Read through the snapshot cache (readDesktop),
// not per render — see the header note.
function loadClipboard(): ClipboardEntry | null {
  const { code, out } = shellExec("sevyn files clipboard");
  if (code !== 0) return null;
  return parseClipboardOutput(out);
}

// First unused name: "New folder", "New folder 2", ... (same for
// "New text file.txt").
function unusedName(taken: Set<string>, base: string, suffix: string): string {
  let name = base + suffix;
  let n = 2;
  while (taken.has(name)) {
    name = base + " " + n + suffix;
    n++;
  }
  return name;
}

// The cached desktop snapshot (see readDesktop in the
// component): the listing, the file clipboard, the persisted
// order, and the order applied to the listing. All three reads
// are synchronous CLI spawns, so they are cached, not re-run
// per render.
interface DesktopSnapshot {
  entries: DesktopEntry[];
  clipboard: ClipboardEntry | null;
  order: readonly string[] | null;
  ordered: DesktopEntry[];
}

export interface DesktopIconsProps {
  onLaunch(appId: string): void;
  /** The user's accent (Settings → Appearance), read by the shell. */
  accent: FileIconAccent;
}

export function DesktopIcons(props: DesktopIconsProps): React.ReactElement {
  const size = React.useSyncExternalStore(subscribeSurfaceSize, getSurfaceSizeSnapshot);
  // The desktop snapshot — listing, file clipboard, persisted
  // order — cached across renders (readDesktop, below) and
  // re-read only on explicit change (refreshDesktop): a
  // drag/marquee commit re-renders per motion, and these three
  // synchronous CLI reads per render are the drag-lag amplifier.
  // The cache is invalidated on every mutation below, when a
  // context menu opens (the pick acts on fresh data), and when
  // the app set changes (the shell's re-render trigger — a change
  // made from Files shows up the next time the shell re-renders,
  // as before, just not mid-drag).
  const snapshotRef = React.useRef<DesktopSnapshot | null>(null);
  const [, setRefresh] = React.useState(0);

  // Read the desktop snapshot, cached: the first read after an
  // invalidation runs the 3 CLI reads; later renders reuse it.
  // Always correct — a null cache re-reads synchronously — so
  // menu picks and drops can call this at use time and get fresh
  // data even when no re-render has run since the invalidation.
  function readDesktop(): DesktopSnapshot {
    if (!snapshotRef.current) {
      const entries = listDesktopEntries();
      const order = readOrder(DESKTOP_ORDER_PATH);
      snapshotRef.current = {
        entries,
        clipboard: loadClipboard(),
        order,
        ordered: applyOrder(entries, order, (e) => e.name),
      };
    }
    return snapshotRef.current;
  }
  // Invalidate the snapshot and re-render: the next render
  // re-reads. Call after every mutation below (create, paste,
  // delete, rename, drop, install, reorder).
  function refreshDesktop(): void {
    snapshotRef.current = null;
    setRefresh((r) => r + 1);
  }
  // Cross-app freshness: refresh when the app set changes
  // (LAUNCHED / STOPPED / INSTALLED / UNINSTALLED) — the same
  // trigger that re-renders the shell. Skipped on mount (the
  // initial render already read).
  const appsSnap = React.useSyncExternalStore(subscribeApps, getAppsSnapshot);
  const appsSeqRef = React.useRef(appsSnap.seq);
  React.useEffect(() => {
    if (appsSeqRef.current === appsSnap.seq) return;
    appsSeqRef.current = appsSnap.seq;
    refreshDesktop();
  }, [appsSnap.seq]);
  // Right-click menu (M6): a Genesis menu is open, so the icon
  // drag stays off until it settles (pick or dismiss — the
  // context-menu module calls the onSettled below on both paths).
  const [menuOpen, setMenuOpen] = React.useState(false);
  // .sevyn double-click install (Option B): the verified bundle
  // awaiting the user's Install/Cancel — null when no dialog is open.
  const [installDialog, setInstallDialog] = React.useState<{
    path: string;
    info: VerifyInfo;
  } | null>(null);
  // Rename dialog (clipboard fix 3): the entry being renamed, plus
  // the editable name — null when the dialog is closed.
  const [renameTarget, setRenameTarget] = React.useState<DesktopEntry | null>(null);
  const [renameValue, setRenameValue] = React.useState("");
  // The listing, file clipboard and persisted order, cached across
  // renders (readDesktop above): a drag/marquee commit re-renders
  // per motion, and these three synchronous CLI reads per render
  // are the drag-lag amplifier. The file is still the source of
  // truth for the order — it is re-read on every refresh, so a
  // reorder survives a relaunch; new entries append in listing
  // order, stale names drop. The grid, the marquee, and the drag
  // all run off this ordered list, so they cannot drift apart.
  const { ordered } = readDesktop();
  const columns = desktopColumns(size.width);
  const iconTop = ICON_TOP;
  // The pressed icon's name, captured at press time: the click and
  // the drop resolve through it, never through a possibly stale
  // index (the listing can only change on a re-list mid-drag).
  const pressedNameRef = React.useRef<string | null>(null);

  // Multi-selection (gap unit 14, audit #23): the selected desktop
  // entries, in listing order, plus the anchor a Shift-marquee
  // ranges from. The icon menu's Cut / Copy / Delete act on it
  // (clipboard fix 3); a plain click on empty desktop space still
  // does nothing (no onClick), and a tap on an icon still opens
  // Files.
  const [selection, setSelection] = React.useState<SelectionState>(EMPTY_SELECTION);
  // The in-memory multi-file clipboard: every entry a multi
  // cut/copy staged, in selection order. The file clipboard above
  // holds only the last one (single-entry protocol — see
  // cutOrCopy), so a paste after a shell restart falls back to
  // that one entry. (Files' clipboardItems, ported.)
  const [clipboardItems, setClipboardItems] = React.useState<ClipboardEntry[] | null>(
    null,
  );
  const marquee = useMarqueeSelection({
    selection,
    onSelection: setSelection,
    names: ordered.map((e) => e.name),
    indicesForRect: (rect) => indicesInDesktopRect(rect, ordered, columns),
  });

  // Icon drag (gap unit 17 as reorder, PR 4 as file drag): the
  // icon press arms the file drag (useFileDrag, the Files hook).
  // While the pointer stays on the desktop the chip position is
  // the live reorder cell — the icon follows the pointer, the
  // others reflow to the preview order, and a release back on the
  // desktop reorders (the old gap-unit-17 behaviour, re-expressed
  // through the file drag's local path). When the pointer leaves
  // the shell surface mid-drag — Genesis re-focuses onto the
  // window under the pointer and the source gets wl_pointer.leave
  // — the hook hands the drag to the compositor, which draws the
  // host-painted drag icon (PR 7) at the pointer until the drop.
  // A drag never starts while the context menu is open. A
  // multi-selection drags every selected entry; a multi-drag
  // released on the desktop moves nothing (reorder stays
  // single-icon).
  //
  // Two flags track the drag's ownership, with different
  // lifetimes: localFileDrag (state) is true only while the drag
  // is local — the drop tint stays off then, and shows again once
  // the drag is the compositor's (a handed-off drag re-entering
  // the desktop is an incoming drop like any other). ownDragRef
  // stays true until the session fully ends (drop, click, or
  // dragend) — it routes the drop: a desktop-originated drop
  // reorders, anything else moves through moveDropped.
  const [localFileDrag, setLocalFileDrag] = React.useState(false);
  const ownDragRef = React.useRef(false);
  // The release position of the last targetAt call (window
  // coords): the hook calls targetAt with the release position
  // just before onDrop, so the reorder commit reads the cell
  // from here — onDrop itself receives no position.
  const lastDropPosRef = React.useRef<{ x: number; y: number } | null>(null);

  // The whole desktop surface is one drop target (the Desktop
  // folder itself) — for incoming drops and for drops back onto
  // it. One shared object: the hook compares targets by value,
  // and a stable reference also keeps a motion over the desktop
  // from re-rendering.
  function desktopTargetAt(x: number, y: number): FileDragTarget {
    lastDropPosRef.current = { x, y };
    return DESKTOP_TARGET;
  }

  // Commit a drop: a desktop-originated drop reorders (or is a
  // no-op when the cell did not change); anything else moves
  // into /data/Desktop through moveDropped.
  function commitFileDrop(entries: FileDragEntry[]): void {
    const ours = ownDragRef.current;
    ownDragRef.current = false;
    setLocalFileDrag(false);
    if (entries.length === 0) return;
    if (ours && entries.every((e) => e.sourceDir === DESKTOP_DIR)) {
      // Ours — but only a single icon reorders; a multi-drag
      // released on the desktop moves nothing (reorder stays
      // single-icon), and a release over the top bar cancels.
      const pos = lastDropPosRef.current;
      if (!pos || entries.length !== 1) return;
      const desktopY = pos.y - DESKTOP_TOP;
      if (desktopY < 0) return;
      const from = ordered.findIndex((e) => e.name === entries[0].name);
      if (from < 0) return;
      const to = desktopTargetIndex(pos.x, desktopY, columns, ordered.length, {
        left: ICON_LEFT,
        top: ICON_TOP,
        cellWidth: ITEM_WIDTH + HORIZONTAL_GAP,
        cellHeight: ITEM_HEIGHT + VERTICAL_GAP,
      });
      if (from === to) return;
      const next = moveItem(
        ordered.map((e) => e.name),
        from,
        to,
      );
      writeOrder(DESKTOP_ORDER_PATH, next);
      // The m9-check assertion line: one per reorder.
      Sevyn.log("DESKTOP reorder " + entries[0].name + " to " + to);
      refreshDesktop();
      return;
    }
    moveDropped(entries.map((e) => e.sourceDir + "/" + e.name));
  }

  const fileDrag = useFileDrag({
    // The payload for the pressed icon: the selection when the
    // pressed icon is in it (Files' rule), else the pressed icon
    // alone. Null when the icon is gone (a re-list mid-press).
    payloadForPress: (name) => {
      const picked = selection.selected.includes(name)
        ? ordered.filter((e) => selection.selected.includes(e.name))
        : ordered.filter((e) => e.name === name);
      if (picked.length === 0) return null;
      return picked.map((e) => ({
        name: e.name,
        kind: e.kind,
        sourceDir: DESKTOP_DIR,
      }));
    },
    targetAt: desktopTargetAt,
    onDrop: (dragEntries) => commitFileDrop(dragEntries),
    // The press turned out to be a click (released without
    // dragging): open the icon, at release time, as before.
    onClick: (_ev, name) => {
      ownDragRef.current = false;
      setLocalFileDrag(false);
      const entry = ordered.find((e) => e.name === name);
      if (entry) openInFiles(entry);
    },
    // A drag this desktop started ended on an accepting target:
    // the target performed the move, this side just refreshes.
    // The 150 ms delay is the race window — the dragend arrives
    // when the target finishes the transfer, which is before its
    // JS runs the moves, so a refresh at once can re-list before
    // the files land (Files' onDragEnd, same reason).
    onDragEnd: (dropped) => {
      ownDragRef.current = false;
      setLocalFileDrag(false);
      if (dropped) setTimeout(() => refreshDesktop(), 150);
    },
    // The drag handed off to the compositor: the local phase is
    // over, so the drop tint shows again if the drag re-enters
    // the desktop — but the session is still ours until dragend.
    onHandOff: () => {
      setLocalFileDrag(false);
    },
    // No drag may start under a context menu.
    canDrag: () => !menuOpen,
  });
  // The live drag, from the file drag's chip (null until the
  // pointer crosses the threshold, null again after the handoff
  // — the compositor owns the drag then). The chip position is
  // the live reorder cell: the grid renders from the preview
  // order, with the dragged icon's cell left empty — the icon
  // itself floats at the pointer. A drag over the top bar holds
  // the last live cell (the old reorder hook's rule); the commit
  // still cancels there.
  const dragChip = fileDrag.dragChip;
  const dragFrom =
    dragChip !== null && pressedNameRef.current
      ? ordered.findIndex((e) => e.name === pressedNameRef.current)
      : null;
  const lastLiveCellRef = React.useRef<{ from: number; index: number } | null>(null);
  let liveIndex: number | null = null;
  if (dragChip !== null && dragFrom !== null && dragFrom >= 0) {
    const desktopY = dragChip.y - DESKTOP_TOP;
    if (desktopY >= 0) {
      liveIndex = desktopTargetIndex(dragChip.x, desktopY, columns, ordered.length, {
        left: ICON_LEFT,
        top: ICON_TOP,
        cellWidth: ITEM_WIDTH + HORIZONTAL_GAP,
        cellHeight: ITEM_HEIGHT + VERTICAL_GAP,
      });
      lastLiveCellRef.current = { from: dragFrom, index: liveIndex };
    } else if (
      lastLiveCellRef.current !== null &&
      lastLiveCellRef.current.from === dragFrom
    ) {
      liveIndex = lastLiveCellRef.current.index;
    } else {
      liveIndex = dragFrom;
    }
  }
  const dragging = dragChip !== null;
  // The preview order: the dragged icon moved to the live cell.
  const preview =
    liveIndex !== null && dragFrom !== null
      ? moveItem(ordered, dragFrom, liveIndex)
      : ordered;
  // The drag rect in desktop coords, for the band overlay. The top
  // is clamped at the surface edge (display only — the selection
  // rect is unclamped, and a drag into the top bar touches no icon)
  // so a drag upward never paints over the top bar.
  const band = marquee.dragRect
    ? {
        x: marquee.dragRect.x,
        y: Math.max(0, marquee.dragRect.y - DESKTOP_TOP),
        width: marquee.dragRect.width,
        height: marquee.dragRect.height - Math.max(0, DESKTOP_TOP - marquee.dragRect.y),
      }
    : null;

  function openInFiles(entry: DesktopEntry): void {
    const fullPath = DESKTOP_DIR + "/" + entry.name;
    // A .sevyn bundle installs (verify → confirm dialog), it never
    // opens in Files — the same flow as Files' double-click.
    if (entry.kind === "file" && isSevynBundle(fullPath)) {
      const result = verifyBundle(shellExec, fullPath);
      if (!result.ok) {
        // The desktop has no error surface (other failures here log
        // and move on too) — the reason goes to the log.
        Sevyn.log("DESKTOP install failed " + entry.name + ": " + result.error);
        return;
      }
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
      return;
    }
    // Files always opens at /data root — the parent of any desktop
    // entry — so launching it is the open, for folders and files.
    // Through the shell's launch path, so a tap gets the same
    // "Starting…" feedback (and focus behaviour) as a dock tap.
    Sevyn.log("DESKTOP open " + DESKTOP_DIR + "/" + entry.name);
    props.onLaunch("files");
  }

  function confirmBundleInstall(): void {
    if (!installDialog) return;
    const { path: bundlePath, info } = installDialog;
    const result = installBundle(shellExec, bundlePath, info.id);
    setInstallDialog(null);
    if (!result.ok) {
      Sevyn.log("DESKTOP install failed " + info.name + ": " + result.error);
      return;
    }
    Sevyn.log("DESKTOP installed " + info.id);
    // refreshDesktop re-lists the desktop at once (appd broadcasts
    // EVENT INSTALLED, but an install launches nothing, so no
    // LAUNCHED event re-renders the shell on its own).
    refreshDesktop();
  }

  function newFolder(): void {
    // Fresh names at use time (see readDesktop): the menu pick runs
    // after the open-time invalidation, so the cache holds the
    // current listing.
    const taken = new Set(readDesktop().entries.map((e) => e.name));
    const name = unusedName(taken, "New folder", "");
    Sevyn.exec("sevyn files mkdir " + q(DESKTOP_DIR + "/" + name));
    refreshDesktop();
  }

  function newTextFile(): void {
    const taken = new Set(readDesktop().entries.map((e) => e.name));
    const name = unusedName(taken, "New text file", ".txt");
    Sevyn.exec("sevyn files write " + q(DESKTOP_DIR + "/" + name) + ' ""');
    refreshDesktop();
  }

  // The desktop entries for a list of selected names, in listing
  // order — the clipboard actions resolve the menu's captured
  // selection through this, never through render state (the pick
  // must act on the selection the menu was opened on — see
  // Files' menu-effect comment). The listing is read at use time
  // (readDesktop), so a pick after the open-time invalidation
  // resolves against the fresh listing.
  function entriesForNames(names: string[]): DesktopEntry[] {
    const picked = new Set(names);
    return readDesktop().ordered.filter((e) => picked.has(e.name));
  }

  // The entries a paste draws on: the in-memory multi list when the
  // cut/copy happened in this run, else the single file-backed entry.
  // The file clipboard is read at use time (readDesktop), so a
  // Cut/Copy staged in Files is visible to a menu opened after it.
  function pasteEntries(): ClipboardEntry[] {
    if (clipboardItems !== null) return clipboardItems;
    const clipboard = readDesktop().clipboard;
    return clipboard !== null ? [clipboard] : [];
  }

  // Cut / copy the picked desktop entries (Files' cutOrCopy,
  // ported): one `sevyn files clipboard set` per entry — the file
  // clipboard holds the last one, the full list lives in
  // clipboardItems for a paste while the shell is still running.
  // Every path/name arg is quoted with q() (spaced names pass
  // through intact — the unquoted bug fix 2 fixes in Files).
  function cutOrCopy(kind: "cut" | "copy", picked: DesktopEntry[]): void {
    if (picked.length === 0) {
      Sevyn.log("DESKTOP " + kind + " with nothing selected");
      return;
    }
    const items: ClipboardEntry[] = [];
    for (const e of picked) {
      const srcPath = DESKTOP_DIR + "/" + e.name;
      const { code, out } = shellExec(
        "sevyn files clipboard set " +
          kind +
          " " +
          q(srcPath) +
          " " +
          q(e.name) +
          " " +
          e.kind,
      );
      if (code !== 0) {
        Sevyn.log("DESKTOP " + kind + " failed " + e.name + ": " + out.trim());
        return;
      }
      items.push({
        kind,
        sourcePath: srcPath,
        sourceName: e.name,
        sourceKind: e.kind,
      });
    }
    setClipboardItems(items);
    Sevyn.log(
      "DESKTOP " +
        (kind === "cut" ? "cut " : "copied ") +
        (items.length === 1 ? items[0].sourceName : items.length + " items"),
    );
  }

  // Paste the file clipboard into /data/Desktop (Files' paste,
  // ported; the destination is always DESKTOP_DIR): resolve every
  // target before moving anything, then one `sevyn files copy` /
  // `move` per target. A cut pasted back into its own folder is a
  // no-op; a folder pasted into itself or a descendant is refused.
  // The desktop has no status line, so outcomes go to the log.
  function paste(): void {
    const items = pasteEntries();
    if (items.length === 0) {
      Sevyn.log("DESKTOP paste with an empty clipboard");
      return;
    }
    const kind = items[0].kind;
    if (kind === "cut" && items.every((entry) => isCutPasteNoop(entry, DESKTOP_DIR))) {
      Sevyn.log("DESKTOP paste already here");
      return;
    }
    const existing = new Set(readDesktop().entries.map((e) => e.name));
    const targets = resolveMultiPasteTargets(items, DESKTOP_DIR, existing);
    if (!targets) {
      const refused = items.find((entry) =>
        isPasteIntoSelfOrDescendant(entry.sourcePath, DESKTOP_DIR),
      );
      Sevyn.log("DESKTOP paste refused " + (refused ? refused.sourceName : "here"));
      return;
    }
    const verb = kind === "cut" ? "move" : "copy";
    let pasted = 0;
    for (const target of targets) {
      const { code, out } = shellExec(
        "sevyn files " +
          verb +
          " " +
          q(target.entry.sourcePath) +
          " " +
          q(target.targetPath),
      );
      if (code !== 0) {
        Sevyn.log("DESKTOP paste failed " + target.entry.sourceName + ": " + out.trim());
        if (pasted > 0) refreshDesktop();
        return;
      }
      pasted += 1;
      Sevyn.log("DESKTOP pasted " + target.targetName + " to " + DESKTOP_DIR);
    }
    if (kind === "cut") {
      shellExec("sevyn files clipboard clear");
      setClipboardItems(null);
    }
    if (pasted > 0) refreshDesktop();
  }

  // Delete the picked desktop entries (Files' deleteSelected,
  // ported): one `sevyn files delete` per entry, no Trash — the
  // same no-confirm delete Files has.
  function deleteSelected(picked: DesktopEntry[]): void {
    if (picked.length === 0) {
      Sevyn.log("DESKTOP delete with nothing selected");
      return;
    }
    let deleted = 0;
    for (const e of picked) {
      const { code, out } = shellExec(
        "sevyn files delete " + q(DESKTOP_DIR + "/" + e.name),
      );
      if (code !== 0) {
        Sevyn.log("DESKTOP delete failed " + e.name + ": " + out.trim());
        if (deleted > 0) refreshDesktop();
        return;
      }
      deleted += 1;
      Sevyn.log("DESKTOP deleted " + e.name);
    }
    if (deleted > 0) refreshDesktop();
  }

  // Rename the rename dialog's entry through the `sevyn files
  // rename` verb. The verb lives with fix 2 (clipboard fix 2 owns
  // it): until it lands the CLI reports usage, the failure is
  // logged, and the dialog stays open so the name can be fixed.
  // The name is quoted, so spaced names rename.
  function commitRename(): void {
    if (!renameTarget) return;
    const newName = renameValue;
    if (!newName || newName === renameTarget.name) return;
    const oldPath = DESKTOP_DIR + "/" + renameTarget.name;
    const { code, out } = shellExec(
      "sevyn files rename " + q(oldPath) + " " + q(newName),
    );
    if (code !== 0) {
      Sevyn.log("DESKTOP rename failed " + renameTarget.name + ": " + out.trim());
      return;
    }
    Sevyn.log("DESKTOP renamed " + renameTarget.name + " to " + newName);
    setRenameTarget(null);
    refreshDesktop();
  }

  // The desktop's menus (M6): the empty-space menu is Paste
  // (disabled with an empty file clipboard) over the two create
  // actions; the icon menu is Cut / Copy / Paste / Rename / Delete
  // on the right-clicked icon's selection (Files'
  // menuItemsForTarget, ported). Labels count the selection when
  // it holds more than one item; Rename needs exactly one. The
  // Paste item carries the `disabled` key only when disabled —
  // the e2e test asserts the items with strict deepEqual, and a
  // `disabled: false` key would fail it.
  function pasteMenuItem(): SevynMenuItem {
    return pasteEntries().length > 0
      ? { id: "paste", label: "Paste" }
      : { id: "paste", label: "Paste", disabled: true };
  }
  function menuItemsForEmptySpace(): SevynMenuItem[] {
    return [
      pasteMenuItem(),
      { id: "separator", label: "", separator: true },
      { id: "new-folder", label: "New folder" },
      { id: "new-text-file", label: "New text file" },
    ];
  }
  function menuItemsForIcon(selected: string[]): SevynMenuItem[] {
    const countSuffix = selected.length > 1 ? " (" + selected.length + " items)" : "";
    const renameItem: SevynMenuItem =
      selected.length === 1
        ? { id: "rename", label: "Rename" }
        : { id: "rename", label: "Rename", disabled: true };
    return [
      { id: "cut", label: "Cut" + countSuffix },
      { id: "copy", label: "Copy" + countSuffix },
      pasteMenuItem(),
      { id: "separator", label: "", separator: true },
      renameItem,
      { id: "delete", label: "Delete" + countSuffix },
    ];
  }

  // The pick dispatch for an icon menu, for the selection the menu
  // was opened on (captured at open time — see entriesForNames).
  function dispatchIconMenuPick(item: string, selected: string[]): void {
    const picked = entriesForNames(selected);
    switch (item) {
      case "cut":
        cutOrCopy("cut", picked);
        break;
      case "copy":
        cutOrCopy("copy", picked);
        break;
      case "paste":
        paste();
        break;
      case "rename":
        if (picked.length === 1) {
          setRenameTarget(picked[0]);
          setRenameValue(picked[0].name);
        }
        break;
      case "delete":
        deleteSelected(picked);
        break;
      default:
        break;
    }
  }

  // Right-click on a desktop icon: when the icon is already in the
  // selection the whole selection stays (the menu actions operate
  // on all of it); when it isn't, it becomes the sole selection
  // (Files' contextMenuForEntry, ported). A right-click never
  // fires the icon's onPress, so it never opens Files.
  function contextMenuForIcon(entry: DesktopEntry, ev: ContextMenuEvent): void {
    // Fresh data for the menu: the clipboard/listing may have
    // changed since the last render (e.g. a Cut staged in Files) —
    // invalidate so the items below (and the pick) read current
    // values. One sync re-read per menu open, never per motion.
    snapshotRef.current = null;
    const effectiveSelected = selection.selected.includes(entry.name)
      ? selection.selected
      : [entry.name];
    if (!selection.selected.includes(entry.name)) {
      const index = readDesktop().ordered.findIndex((e) => e.name === entry.name);
      setSelection({ selected: [entry.name], anchor: index < 0 ? null : index });
    }
    const ok = openContextMenu(
      "desktop-icon",
      ev.nativeEvent.x,
      ev.nativeEvent.y,
      menuItemsForIcon(effectiveSelected),
      (item) => dispatchIconMenuPick(item, effectiveSelected),
      () => setMenuOpen(false),
    );
    if (ok) setMenuOpen(true);
  }

  // Right-click on empty desktop space: Paste over the two create
  // actions (the pick dispatches by id through the context-menu
  // module's pending slot).
  function contextMenuForEmptySpace(ev: ContextMenuEvent): void {
    // Fresh data for the menu — see contextMenuForIcon.
    snapshotRef.current = null;
    const ok = openContextMenu(
      "desktop",
      ev.nativeEvent.x,
      ev.nativeEvent.y,
      menuItemsForEmptySpace(),
      (item) => {
        if (item === "new-folder") newFolder();
        else if (item === "new-text-file") newTextFile();
        else if (item === "paste") paste();
      },
      () => setMenuOpen(false),
    );
    if (ok) setMenuOpen(true);
  }

  // Drop target (gap unit 15, audit #18): the whole desktop
  // surface accepts a file drag. The file-drag hook owns the
  // incoming side (its hoverTarget lights the surface; its onDrop
  // commits through commitFileDrop, above) — the old
  // subscribeDragDrop effect is gone, so a drop can never run
  // twice. The tint shows only for an incoming drag: while this
  // desktop's own drag is local, its hover target is the desktop
  // itself, and lighting the whole surface under the dragged icon
  // would be noise.
  const showDropHover = fileDrag.hoverTarget !== null && !localFileDrag;
  function moveDropped(paths: string[]): void {
    const items: ClipboardEntry[] = paths.map((p) => ({
      kind: "cut",
      sourcePath: p,
      sourceName: baseName(p),
      sourceKind: "file",
    }));
    // A file already on the desktop is a no-op; the Desktop
    // folder itself (or a descendant) is refused — the same
    // rules as a paste into the folder.
    if (items.every((entry) => isCutPasteNoop(entry, DESKTOP_DIR))) return;
    if (items.some((entry) => isPasteIntoSelfOrDescendant(entry.sourcePath, DESKTOP_DIR)))
      return;
    const existing = new Set(listDesktopEntries().map((e) => e.name));
    const targets = resolveMultiPasteTargets(items, DESKTOP_DIR, existing);
    if (!targets) return;
    let moved = 0;
    for (const t of targets) {
      const raw = Sevyn.exec(
        "sevyn files move " + q(t.entry.sourcePath) + " " + q(t.targetPath),
      );
      const nl = raw.indexOf("\n");
      if (nl < 0 || parseInt(raw.slice(0, nl), 10) !== 0) {
        refreshDesktop();
        return;
      }
      moved += 1;
      // The m9-check assertion line: one per moved file.
      Sevyn.log("DESKTOP drop moved " + t.entry.sourceName + " to " + DESKTOP_DIR);
    }
    if (moved > 0) refreshDesktop();
  }
  // The desktop owns /data/Desktop: ensure it exists once per shell
  // start (see the header note). `sevyn files mkdir` on the folder
  // itself succeeds whenever /data exists — the parent is the data
  // partition root — so no recursive mkdir is needed here.
  React.useEffect(() => {
    Sevyn.exec("sevyn files mkdir " + q(DESKTOP_DIR));
  }, []);

  return (
    <View
      // The desktop surface is a plain View: the renderer (gap unit
      // 11) emits a hit rect for a View that declares onContextMenu,
      // so a right-click on empty desktop space reaches this
      // handler — and (gap unit 14) a View with onPress is pressable
      // the same way, so a left-press on empty space starts the
      // marquee. Icons are emitted after the surface rect, so they
      // still win the hit-test where they overlap it — a right-click
      // on an icon hits the icon's own onContextMenu (clipboard
      // fix 3), never the surface menu and never launching Files,
      // and a left-press on an icon hits the icon's own onPress,
      // never starting a marquee.
      onPress={marquee.begin}
      // Right-click on empty desktop space (M6): the menu is
      // Genesis-drawn — openMenu with inline items, the pick
      // routed back through Shell's onMenuPick (the context-menu
      // module's pending slot). Paste over the two create actions
      // (contextMenuForEmptySpace, above).
      onContextMenu={contextMenuForEmptySpace}
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
      }}
    >
      {/* The preview order mid-drag: the others reflowed around the
          dragged icon's live cell, left empty — the icon itself
          floats at the pointer. Outside a drag this is the order. */}
      {preview.map((entry, index) => {
        const row = Math.floor(index / columns);
        const column = index % columns;
        const x = ICON_LEFT + column * (ITEM_WIDTH + HORIZONTAL_GAP);
        const y = iconTop + row * (ITEM_HEIGHT + VERTICAL_GAP);
        const isSelected = selection.selected.includes(entry.name);
        // The dragged icon's cell, held open mid-drag.
        if (liveIndex !== null && index === liveIndex) return null;
        return (
          <Pressable
            key={entry.name}
            // A press arms the file drag (PR 4): a drag follows
            // the pointer (and hands off to the compositor when it
            // leaves the surface), a plain press opens Files at
            // release time through the hook's onClick, and a
            // keyboard press (no position) opens at once.
            onPress={(ev: PressEvent) => {
              pressedNameRef.current = entry.name;
              if (fileDrag.beginDrag(ev, entry.name)) {
                ownDragRef.current = true;
                setLocalFileDrag(true);
              } else {
                openInFiles(entry);
              }
            }}
            // Right-click on an icon (clipboard fix 3): the icon
            // menu — Cut / Copy / Paste / Rename / Delete — via
            // contextMenuForIcon, above. A right-click never fires
            // the onPress above, so it never opens Files.
            onContextMenu={(ev: ContextMenuEvent) => {
              contextMenuForIcon(entry, ev);
            }}
            style={{
              position: "absolute",
              left: x,
              top: y,
              width: ITEM_WIDTH,
              height: ITEM_HEIGHT,
              borderRadius: 8,
              alignItems: "center",
              paddingTop: 8,
              backgroundColor: isSelected ? "#FFFFFF29" : "#00000000",
            }}
          >
            <DesktopFileIcon entry={entry} accent={props.accent} />
            <Text
              style={{
                fontSize: 12,
                color: "#ffffff",
                marginTop: 6,
                textAlign: "center",
              }}
            >
              {entry.name}
            </Text>
          </Pressable>
        );
      })}
      {/* The rubber band (gap unit 14): the drag rect in desktop
          coords. It is present only mid-drag, when all pointer
          handling is host-level (motion/release never hit-test), so
          it cannot swallow a press. Drawn above the icons, below
          the Genesis menu (the compositor draws menus above
          everything). */}
      {band ? (
        <View
          style={{
            position: "absolute",
            left: band.x,
            top: band.y,
            width: band.width,
            height: band.height,
            backgroundColor: MARQUEE_FILL,
          }}
        />
      ) : null}
      {/* The drop hover (gap unit 15): the whole desktop surface
          lights while a file drag hovers it. Above the icons, below
          the Genesis menu; pointer-transparent in effect — a View
          with no handlers never wins a hit-test. */}
      {showDropHover ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            backgroundColor: DRAG_HOVER_FILL,
          }}
        />
      ) : null}
      {/* The dragged icon, floating at the pointer mid-drag (gap
          unit 17, PR 4): a plain View, never a Pressable, so it cannot
          swallow a press — and mid-drag all pointer handling is
          host-level anyway, like the marquee band. Positioned in
          desktop coords (the pointer is in window coords, the
          desktop starts DESKTOP_TOP below the window top). */}
      {dragging && dragChip && pressedNameRef.current
        ? (() => {
            const dragged = ordered.find((e) => e.name === pressedNameRef.current);
            if (!dragged) return null;
            return (
              <View
                style={{
                  position: "absolute",
                  left: dragChip.x - ITEM_WIDTH / 2,
                  top: dragChip.y - DESKTOP_TOP - ITEM_HEIGHT / 2,
                  width: ITEM_WIDTH,
                  height: ITEM_HEIGHT,
                  borderRadius: 8,
                  alignItems: "center",
                  paddingTop: 8,
                }}
              >
                <DesktopFileIcon entry={dragged} accent={props.accent} />
                <Text
                  style={{
                    fontSize: 12,
                    color: "#ffffff",
                    marginTop: 6,
                    textAlign: "center",
                  }}
                >
                  {dragged.name}
                </Text>
              </View>
            );
          })()
        : null}
      {/* The desktop's context menus are Genesis-drawn (M6) — no
          shell popup is rendered here. The empty-space menu
          (Paste + the two create actions) and the icon menu (Cut /
          Copy / Paste / Rename / Delete) open through
          Sevyn.openMenu (above); the pick runs through the
          context-menu module's pending slot. */}
      {/* .sevyn install confirm (Option B): the same dialog as
          Files — alert tokens, Cancel leading / Install trailing.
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
              backgroundColor: "#ffffff",
              padding: tokens.dialog.alertPadding,
            }}
          >
            <Text style={{ fontSize: 16, fontWeight: "bold", color: "#111827" }}>
              Install {installDialog.info.name}?
            </Text>
            <Text style={{ fontSize: 14, color: "#374151", marginTop: 8 }}>
              Version {installDialog.info.version}
            </Text>
            {installDialog.info.system ? (
              <Text style={{ fontSize: 14, color: "#374151", marginTop: 4 }}>
                This is a system app.
              </Text>
            ) : null}
            <Text style={{ fontSize: 14, color: "#374151", marginTop: 8 }}>
              {installDialog.info.permissions.length === 0
                ? "No permissions requested."
                : "This app requests:"}
            </Text>
            {installDialog.info.permissions.map((p) => (
              <Text key={p} style={{ fontSize: 14, color: "#374151", marginTop: 4 }}>
                - {p}
              </Text>
            ))}
            {installDialog.info.signature === "self-signed" ? (
              <Text style={{ fontSize: 14, color: "#374151", marginTop: 8 }}>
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
                  backgroundColor: "#e5e7eb",
                  justifyContent: "center",
                  alignItems: "center",
                  marginRight: tokens.dialog.buttonGap,
                }}
              >
                <Text style={{ fontSize: 15, color: "#111827", textAlign: "center" }}>
                  Cancel
                </Text>
              </Pressable>
              <Pressable
                onPress={confirmBundleInstall}
                style={{
                  width: tokens.dialog.buttonMinWidth,
                  height: tokens.dialog.buttonHeight,
                  borderRadius: tokens.dialog.buttonRadius,
                  backgroundColor: "#5B5BD6",
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 15,
                    fontWeight: "bold",
                    color: "#ffffff",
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
      {/* Rename dialog (clipboard fix 3): the same hand-rolled
          alert as the install confirm above — 360 wide, Cancel
          leading / Rename trailing. The name is prefilled; Rename
          is a no-op until the name changes (an empty or unchanged
          name must never reach the CLI). A failed rename leaves
          the dialog open (commitRename, above). */}
      {renameTarget ? (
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
              backgroundColor: "#ffffff",
              padding: tokens.dialog.alertPadding,
            }}
          >
            <Text style={{ fontSize: 16, fontWeight: "bold", color: "#111827" }}>
              Rename {renameTarget.name}
            </Text>
            <TextInput
              value={renameValue}
              onChangeText={setRenameValue}
              placeholder="Name"
              autoFocus
              style={{
                height: 36,
                backgroundColor: "#f3f4f6",
                borderRadius: 6,
                paddingLeft: 12,
                paddingRight: 12,
                marginTop: 12,
                fontSize: 15,
                color: "#111827",
              }}
            />
            <View style={{ flexDirection: "row", marginTop: 12 }}>
              <Pressable
                onPress={() => setRenameTarget(null)}
                style={{
                  width: tokens.dialog.buttonMinWidth,
                  height: tokens.dialog.buttonHeight,
                  borderRadius: tokens.dialog.buttonRadius,
                  backgroundColor: "#e5e7eb",
                  justifyContent: "center",
                  alignItems: "center",
                  marginRight: tokens.dialog.buttonGap,
                }}
              >
                <Text style={{ fontSize: 15, color: "#111827", textAlign: "center" }}>
                  Cancel
                </Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  if (renameValue && renameValue !== renameTarget.name) commitRename();
                }}
                style={{
                  width: tokens.dialog.buttonMinWidth,
                  height: tokens.dialog.buttonHeight,
                  borderRadius: tokens.dialog.buttonRadius,
                  backgroundColor: "#5B5BD6",
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 15,
                    fontWeight: "bold",
                    color: "#ffffff",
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
