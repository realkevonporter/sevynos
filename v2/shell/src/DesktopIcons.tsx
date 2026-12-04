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
//     model (v2/rn/renderer/selection.ts), shared. No operations
//     act on the selection yet; the marquee is the primitive the
//     later desktop units consume.
//   - right-click on empty desktop space opens a context menu
//     (M6: a Genesis-drawn menu via Sevyn.openMenu) with
//     "New folder" / "New text file" — those actions used to be
//     always-visible buttons at the top of the desktop (left
//     24/164, top 22) and moved into the menu here, per Kevon's
//     direction (2026-11-26): create actions belong in the
//     right-click popup, not on the surface. Both create through
//     the existing `sevyn files mkdir` / `sevyn files write`
//     verbs, with a numbered suffix when the name is taken. A
//     right-click on a desktop icon does nothing yet (no icon
//     actions exist — Open/Rename/Trash are later gap units) and
//     never fires the icon's tap.
//   - the listing is re-read on every shell render (app LAUNCHED /
//     STOPPED events re-render the shell), so a change made from
//     Files shows up the next time the shell re-renders — there is
//     no 1s live re-list in this port.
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
//
// NOT in this port: rename / delete / cut / copy / paste (no CLI
// verbs for them, and no icon menu trigger to hang them on).

import * as React from "react";
import { View, Text, Pressable, Image } from "./host";
import { openContextMenu } from "./context-menu";
import { tokens } from "../../rn/renderer/tokens";
import type {
  ContextMenuEvent,
  DragDropEvent,
  PressEvent,
} from "../../rn/renderer/sevyn-renderer";
import {
  desktopTargetIndex,
  moveItem,
  useReorderDrag,
} from "../../rn/renderer/icon-drag";
import { applyOrder, DESKTOP_ORDER_PATH, readOrder, writeOrder } from "./order-store";
import {
  fileIconPath,
  fileIconWidth,
  specialFolderFor,
  type FileIconAccent,
  type SpecialFolder,
} from "./icons";
import {
  subscribeDragDrop,
  subscribeSurfaceSize,
  getSurfaceSizeSnapshot,
} from "../../rn/renderer/sevyn-renderer";
import { EMPTY_SELECTION, type SelectionState } from "../../rn/renderer/selection";
import { DRAG_HOVER_FILL, FILE_DRAG_MIME } from "../../rn/renderer/drag";
import {
  baseName,
  isCutPasteNoop,
  isPasteIntoSelfOrDescendant,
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

export interface DesktopIconsProps {
  onLaunch(appId: string): void;
  /** The user's accent (Settings → Appearance), read by the shell. */
  accent: FileIconAccent;
}

export function DesktopIcons(props: DesktopIconsProps): React.ReactElement {
  const size = React.useSyncExternalStore(subscribeSurfaceSize, getSurfaceSizeSnapshot);
  // Re-render trigger only: the listing is read fresh on every
  // render, so bumping this after a create re-lists immediately.
  const [, setRefresh] = React.useState(0);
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
  const entries = listDesktopEntries();
  const taken = new Set(entries.map((e) => e.name));
  const columns = desktopColumns(size.width);
  const iconTop = ICON_TOP;

  // Icon order (gap unit 17, audit #20): the persisted order, read
  // from the file on every render — the file is the source of truth,
  // so a reorder survives a relaunch; new entries append in listing
  // order, stale names drop. The grid, the marquee, and the drag all
  // run off this ordered list, so they cannot drift apart.
  const ordered = applyOrder(entries, readOrder(DESKTOP_ORDER_PATH), (e) => e.name);
  // The pressed icon's name, captured at press time: the click and
  // the drop resolve through it, never through a possibly stale
  // index (the listing can only change on a re-list mid-drag).
  const pressedNameRef = React.useRef<string | null>(null);

  // Multi-selection (gap unit 14, audit #23): the selected desktop
  // entries, in listing order, plus the anchor a Shift-marquee
  // ranges from. No operations act on it yet — the marquee is the
  // primitive the later desktop units (icon drag, icon actions)
  // consume. A plain click on empty desktop space still does
  // nothing (no onClick), and a tap on an icon still opens Files.
  const [selection, setSelection] = React.useState<SelectionState>(EMPTY_SELECTION);
  const marquee = useMarqueeSelection({
    selection,
    onSelection: setSelection,
    names: ordered.map((e) => e.name),
    indicesForRect: (rect) => indicesInDesktopRect(rect, ordered, columns),
  });

  // Icon drag (gap unit 17, audit #20): the icon follows the
  // pointer, the others reflow to the preview order. The target is
  // the grid cell under the pointer (desktop coords — the pointer
  // is in window coords, the desktop starts DESKTOP_TOP below the
  // window top); a release over the top bar cancels. A drag never
  // starts while the context menu is open. Single icon only (v1):
  // a pressed icon in a multi-selection moves alone — see NOTES.
  const reorder = useReorderDrag({
    canDrag: () => !menuOpen,
    insertionIndexAt: (x, y) => {
      const desktopY = y - DESKTOP_TOP;
      if (desktopY < 0) return null;
      return desktopTargetIndex(x, desktopY, columns, ordered.length, {
        left: ICON_LEFT,
        top: ICON_TOP,
        cellWidth: ITEM_WIDTH + HORIZONTAL_GAP,
        cellHeight: ITEM_HEIGHT + VERTICAL_GAP,
      });
    },
    onDrop: (from, to) => {
      const name = pressedNameRef.current;
      if (!name || from === to) return;
      const next = moveItem(
        ordered.map((e) => e.name),
        from,
        to,
      );
      writeOrder(DESKTOP_ORDER_PATH, next);
      // The m9-check assertion line: one per reorder.
      Sevyn.log("DESKTOP reorder " + name + " to " + to);
      setRefresh((r) => r + 1);
    },
    onClick: () => {
      const name = pressedNameRef.current;
      const entry = ordered.find((e) => e.name === name);
      if (entry) openInFiles(entry);
    },
  });
  const dragging = reorder.dragging;
  const dragFrom = reorder.dragFrom;
  const liveIndex =
    dragging && dragFrom !== null ? (reorder.liveIndex ?? dragFrom) : null;
  // The preview order: the dragged icon moved to the live cell.
  // The grid renders from it, with the dragged icon's cell left
  // empty — the icon itself floats at the pointer.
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
    // The listing is re-read on every render, so this re-lists the
    // desktop at once (appd broadcasts EVENT INSTALLED, but an
    // install launches nothing, so no LAUNCHED event re-renders
    // the shell on its own).
    setRefresh((r) => r + 1);
  }

  function newFolder(): void {
    const name = unusedName(taken, "New folder", "");
    Sevyn.exec("sevyn files mkdir " + q(DESKTOP_DIR + "/" + name));
    setRefresh((r) => r + 1);
  }

  function newTextFile(): void {
    const name = unusedName(taken, "New text file", ".txt");
    Sevyn.exec("sevyn files write " + q(DESKTOP_DIR + "/" + name) + ' ""');
    setRefresh((r) => r + 1);
  }

  // Drop target (gap unit 15, audit #18): the whole desktop
  // surface accepts a file drag. Hover lights the surface; a drop
  // moves the files into /data/Desktop. The hover lives in a ref
  // as well as state — the shell re-lists on every render (a CLI
  // call), so the handler returns false on motion events that
  // change nothing, and the move runs only on a real drop.
  const [dropHover, setDropHover] = React.useState(false);
  const dropHoverRef = React.useRef(false);
  function setHover(next: boolean): boolean {
    if (dropHoverRef.current === next) return false;
    dropHoverRef.current = next;
    setDropHover(next);
    return true;
  }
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
        setRefresh((r) => r + 1);
        return;
      }
      moved += 1;
      // The m9-check assertion line: one per moved file.
      Sevyn.log("DESKTOP drop moved " + t.entry.sourceName + " to " + DESKTOP_DIR);
    }
    if (moved > 0) setRefresh((r) => r + 1);
  }
  // The desktop owns /data/Desktop: ensure it exists once per shell
  // start (see the header note). `sevyn files mkdir` on the folder
  // itself succeeds whenever /data exists — the parent is the data
  // partition root — so no recursive mkdir is needed here.
  React.useEffect(() => {
    Sevyn.exec("sevyn files mkdir " + q(DESKTOP_DIR));
  }, []);

  React.useEffect(() => {
    return subscribeDragDrop((ev: DragDropEvent) => {
      if (ev.type === "enter") {
        if (!ev.mimes || !ev.mimes.includes(FILE_DRAG_MIME)) return false;
        return setHover(true);
      }
      if (ev.type === "motion") return setHover(true);
      if (ev.type === "leave") return setHover(false);
      if (ev.type === "drop") {
        setHover(false);
        const paths = ev.paths ?? [];
        if (paths.length === 0) return true;
        moveDropped(paths);
        return true;
      }
      return false;
    });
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
      // on an icon hits the icon (which has no onContextMenu) and
      // does nothing, never launching Files, and a left-press on an
      // icon hits the icon's own onPress, never starting a marquee.
      onPress={marquee.begin}
      // Right-click on empty desktop space (M6): the menu is
      // Genesis-drawn — openMenu with inline items, the pick
      // routed back through Shell's onMenuPick (the context-menu
      // module's pending slot). The desktop offers only the two
      // create actions today — nothing is invented here.
      onContextMenu={(ev: ContextMenuEvent) => {
        const ok = openContextMenu(
          "desktop",
          ev.nativeEvent.x,
          ev.nativeEvent.y,
          [
            { id: "new-folder", label: "New folder" },
            { id: "new-text-file", label: "New text file" },
          ],
          (item) => {
            if (item === "new-folder") newFolder();
            else if (item === "new-text-file") newTextFile();
          },
          () => setMenuOpen(false),
        );
        if (ok) setMenuOpen(true);
      }}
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
            // A press arms the icon drag (gap unit 17): a drag
            // follows the pointer, a plain press opens Files at
            // release time through the hook's onClick, and a
            // keyboard press (no position) opens at once.
            onPress={(ev: PressEvent) => {
              pressedNameRef.current = entry.name;
              if (!reorder.beginDrag(ev, index)) openInFiles(entry);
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
      {dropHover ? (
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
          unit 17): a plain View, never a Pressable, so it cannot
          swallow a press — and mid-drag all pointer handling is
          host-level anyway, like the marquee band. Positioned in
          desktop coords (the pointer is in window coords, the
          desktop starts DESKTOP_TOP below the window top). */}
      {dragging && reorder.dragPoint && pressedNameRef.current
        ? (() => {
            const dragged = ordered.find((e) => e.name === pressedNameRef.current);
            if (!dragged) return null;
            return (
              <View
                style={{
                  position: "absolute",
                  left: reorder.dragPoint.x - ITEM_WIDTH / 2,
                  top: reorder.dragPoint.y - DESKTOP_TOP - ITEM_HEIGHT / 2,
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
      {/* The desktop's context menu is Genesis-drawn (M6) — no
          shell popup is rendered here. The two create actions
          open through Sevyn.openMenu (above); the pick runs
          newFolder / newTextFile through the context-menu
          module's pending slot. */}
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
    </View>
  );
}
